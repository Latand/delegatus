"use client";

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useLocale, type Locale } from "@/lib/i18n";

import { AXIS_TITLE_ROOM, layoutChart, scatterRadius, textWidth, type CategoricalLayout, type ChartFormat, type ChartSpec, type ScatterLayout } from "./chartModel";
import { VISUAL_CONTROL, VisualButton } from "./controls";
import { currencyCode } from "./currency";
import { RESERVED_HEIGHT } from "./reserved";

/*
 * A chart drawn from a validated `chart` block: line, bar (grouped or
 * stacked), area and scatter, in first-party SVG. Every string is a text
 * node, colours come from the series palette by index, and the component
 * makes no request and reads no storage. Its interactivity is local state: a
 * hidden series, the active category, the table view.
 *
 * The card is exactly as tall as the row reserved for it while its block was
 * open: the plot takes what the title and the legend leave, so drawing the
 * chart moves nothing in the feed.
 */

const SERIES = Array.from({ length: 8 }, (_, i) => `var(--mark-series-${i + 1})`);
const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** Whether a label already names its unit as a word of its own ("Lane duration in hours", "Тривалість, год"), also with another ending ("Раунди" and "раундів"). */
function names(label: string, unit: string): boolean {
  const own = unit.trim().toLowerCase();
  const escaped = own.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!escaped) return false;
  if (new RegExp(`(^|[^\\p{L}\\p{N}])${escaped}($|[^\\p{L}\\p{N}])`, "iu").test(label)) return true;
  return (label.toLowerCase().match(/\p{L}+/gu) ?? []).some((word) => {
    let same = 0;
    while (same < word.length && word[same] === own[same]) same++;
    return same >= 4 && word.length - same <= 3 && own.length - same <= 3;
  });
}

/** What an axis says it measures: its label and a unit the ticks or the label do not already carry (a currency sign is on every tick). */
export function axisTitle(label: string | undefined, unit: string | undefined): string | null {
  const own = unit && !currencyCode(unit) && !(label && names(label, unit)) ? unit : null;
  return [label, own].filter(Boolean).join(", ") || null;
}

function formats(locale: Locale, chart: ChartSpec) {
  /* Dates read day first in both languages; English numbers use the compact forms 750M and 1B. */
  const tag = locale === "uk" ? "uk-UA" : "en-GB";
  const numberTag = locale === "uk" ? "uk-UA" : "en-US";
  const currencyOf = (unit: string | undefined) => { const code = currencyCode(unit); return code ? { style: "currency" as const, currency: code, currencyDisplay: "narrowSymbol" as const } : null; };
  const number = (unit: string | undefined) => {
    const currency = currencyOf(unit);
    const full = new Intl.NumberFormat(numberTag, currency ?? { maximumFractionDigits: 2 });
    const value = (v: number) => (currency || !unit ? full.format(v) : `${full.format(v)} ${unit}`);
    const axis = (v: number, ticks: readonly number[]) => {
      const compact = Math.max(...ticks.map(Math.abs)) >= 10_000;
      const whole = ticks.every((tick) => Number.isInteger(tick));
      return new Intl.NumberFormat(numberTag, {
        ...(currency ?? {}),
        ...(compact ? { notation: "compact" as const, maximumFractionDigits: 1 } : { maximumFractionDigits: whole ? 0 : 2, minimumFractionDigits: 0 }),
      }).format(v);
    };
    return { value, axis };
  };
  const dates = chart.type !== "scatter" && chart.x.every((label) => ISO_DAY.test(label) && !Number.isNaN(Date.parse(label)));
  const short = new Intl.DateTimeFormat(tag, { day: "numeric", month: "short", timeZone: "UTC" });
  const long = new Intl.DateTimeFormat(tag, { day: "numeric", month: "long", timeZone: "UTC" });
  const day = new Intl.DateTimeFormat(tag, { day: "numeric", timeZone: "UTC" });
  const y = number(chart.unit);
  const x = number(chart.type === "scatter" ? chart.xUnit : undefined);
  /* Beside its own name a value needs no unit the name already says: "Review rounds 1", not "1 rounds". */
  const bare = number(chart.type === "scatter" && !(chart.xLabel && chart.xUnit && names(chart.xLabel, chart.xUnit)) ? chart.xUnit : undefined);
  const category = (label: string) => (dates ? short.format(new Date(label)) : label);
  return {
    value: y.value,
    xValue: chart.type === "scatter" && chart.xLabel ? bare.value : x.value,
    category,
    categoryLong: (label: string) => (dates ? long.format(new Date(label)) : label),
    yTitle: axisTitle(chart.type === "scatter" ? chart.yLabel : undefined, chart.unit),
    xTitle: chart.type === "scatter" ? axisTitle(chart.xLabel, chart.xUnit) : null,
    layout: {
      axis: y.axis,
      xAxis: x.axis,
      category,
      /* A day of a month the axis has already named is its number alone. */
      ...(dates ? { brief: (label: string, previous: string) => (label.slice(0, 7) === previous.slice(0, 7) ? day.format(new Date(label)) : null) } : {}),
    } satisfies ChartFormat,
  };
}

/** The legend's key mirrors the mark: a stroke for a line, a block for a fill. */
function Key({ index, line }: { index: number; line: boolean }) {
  return line
    ? <span aria-hidden className="inline-block h-0.5 w-3 shrink-0 rounded-full" style={{ background: SERIES[index] }} />
    : <span aria-hidden className="inline-block h-2.5 w-2.5 shrink-0 rounded-[3px]" style={{ background: SERIES[index] }} />;
}

function topRounded(x: number, y: number, width: number, height: number): string {
  const r = Math.min(4, width / 2, height);
  return `M${x},${y + height} L${x},${y + r} Q${x},${y} ${x + r},${y} L${x + width - r},${y} Q${x + width},${y} ${x + width},${y + r} L${x + width},${y + height} Z`;
}

/** The plot's height before layout: what the value axis's title has to fit along. */
function plotHeight(height: number, xTitle: boolean): number {
  return height - 8 - 22 - (xTitle ? AXIS_TITLE_ROOM : 0);
}

/** A title in two lines, broken at the space nearest its middle; null when it has no space. */
export function splitTitle(text: string): [string, string] | null {
  const middle = text.length / 2;
  let at = -1;
  for (let i = text.indexOf(" "); i !== -1; i = text.indexOf(" ", i + 1)) if (at === -1 || Math.abs(i - middle) < Math.abs(at - middle)) at = i;
  return at === -1 ? null : [text.slice(0, at), text.slice(at + 1)];
}

/** An axis title cut to the room its axis has; the table view carries it whole. */
function fitted(text: string, room: number): string {
  if (textWidth(text) <= room) return text;
  return `${text.slice(0, Math.max(1, Math.floor(room / (textWidth("x"))) - 1)).trimEnd()}…`;
}

function Axes({ layout, width, xTitle = null, yTitle = null }: { layout: CategoricalLayout | ScatterLayout; width: number; xTitle?: string | null; yTitle?: string | null }) {
  const { plot } = layout;
  return (
    <g aria-hidden data-chart-axes>
      {layout.yTicks.map((tick, i) => (
        <g key={`y${i}`}>
          <line x1={plot.left} x2={plot.right} y1={tick.at} y2={tick.at} className="stroke-border" strokeWidth={1} />
          <text x={plot.left - 6} y={tick.at + 3.5} textAnchor="end" className="fill-muted text-[11px] tabular-nums">{tick.text}</text>
        </g>
      ))}
      {layout.xTicks.map((tick, i) => (
        <text key={`x${i}`} x={Math.min(tick.at, width - 2)} y={plot.bottom + 15} textAnchor="middle" className="fill-muted text-[11px] tabular-nums">{tick.text}</text>
      ))}
      {/* Each title sits beside the axis it names: read upwards along the value axis, centred under the other. */}
      {yTitle ? (() => {
        /* Read upwards; a title longer than the axis wraps onto a second line, the plot having left room for it. */
        const room = plot.bottom - plot.top;
        const lines = textWidth(yTitle) > room ? splitTitle(yTitle) : null;
        return (
          <text data-chart-axis-title="y" transform={`translate(11 ${(plot.top + plot.bottom) / 2}) rotate(-90)`} textAnchor="middle" className="fill-secondary text-[11px]">
            {lines ? lines.map((line, i) => <tspan key={i} x={0} dy={i ? 12 : 0}>{fitted(line, room)}</tspan>) : fitted(yTitle, room)}
          </text>
        );
      })() : null}
      {xTitle ? <text data-chart-axis-title="x" x={(plot.left + plot.right) / 2} y={plot.bottom + 15 + AXIS_TITLE_ROOM} textAnchor="middle" className="fill-secondary text-[11px]">{fitted(xTitle, plot.right - plot.left)}</text> : null}
    </g>
  );
}

/** Below this card width a scatter tooltip drops the axis names it repeats. */
const NARROW_PLOT = 480;
/** Under this width a plot has no room for a tooltip with names beside a mark in its middle. */
const TIGHT_PLOT = 300;

/** Ink the tooltip keeps off: a point, or a mark of radius `r` around it. */
interface Spot { x: number; y: number; r?: number }

/** The clearance a tooltip keeps from ink it does not describe, so its edge never touches a mark. */
const TIP_CLEARANCE = 4;

/** Whether a box at (left, top) of size w by h reaches a spot's ink, clearance included. */
function reaches(spot: Spot, left: number, top: number, w: number, h: number): boolean {
  const dx = Math.max(left - spot.x, 0, spot.x - (left + w));
  const dy = Math.max(top - spot.y, 0, spot.y - (top + h));
  const reach = (spot.r ?? 2) + TIP_CLEARANCE;
  return dx * dx + dy * dy <= reach * reach;
}

/**
 * The plot's tooltip, placed inside the plot's own box: beside what it
 * describes, on the side and at the height where it covers the fewest marks,
 * and when every place beside it covers one, at the clear place nearest to it.
 * It never reaches the axis labels under the plot or leaves the card. It is
 * positioned against the plot, because a feed row is a
 * containment box, in which a window-fixed position is read from the row.
 */
function PlotTip({ clear, y, plot, width, marks, onCrowded, children }: {
  /** The span the tooltip stays beside: the cursor line, or a mark with its count. */
  clear: { left: number; right: number };
  /** The mark's own height when the tooltip belongs to one mark; null lets it take the freest height. */
  y: number | null;
  plot: { left: number; top: number; bottom: number };
  width: number;
  marks: readonly Spot[];
  /** Told whether no place in the plot is clear of other marks; while it is, the tooltip stays unseen and the
      chart shows the same words in a row of its own. Without it the tooltip takes the place that covers least. */
  onCrowded?: (crowded: boolean) => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<{ left: number; top: number; unseen?: boolean } | null>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) return;
    const [w, h] = [box.offsetWidth, box.offsetHeight];
    const lowest = Math.max(plot.top, plot.bottom - 2 - h);
    /* Beside one mark: level with it first, then stepped up and down while that uncovers other marks. */
    const level = y !== null ? Math.max(plot.top, Math.min(y - h / 2, lowest)) : 0;
    /* Every height the plot allows, in 6 px steps; beside one mark, the heights nearest to it are tried first. */
    const sweep = Array.from({ length: Math.floor((lowest - plot.top) / 6) + 1 }, (_, i) => plot.top + i * 6);
    const tops = y !== null
      ? [...new Set([...[0, -24, 24, -48, 48, -72, 72].map((step) => Math.max(plot.top, Math.min(level + step, lowest))), ...[...sweep].sort((a, b) => Math.abs(a - level) - Math.abs(b - level))])]
      : sweep;
    /* Right of the span first, then left of it, between the value axis and the card's edge; a side with no room is used only when neither has any. */
    const sides = [clear.right + 12, clear.left - 12 - w].filter((left) => left >= plot.left + 2 && left + w <= width - 2);
    if (!sides.length) sides.push(Math.max(plot.left + 2, Math.min(clear.right + 12, width - 2 - w)));
    let best = { left: sides[0]!, top: tops[0]!, covered: Infinity };
    search: for (const left of sides) for (const top of tops) {
      const covered = marks.filter((mark) => reaches(mark, left, top, w, h)).length;
      if (covered < best.covered) best = { left, top, covered };
      if (covered === 0) break search;
    }
    /* Beside the mark every height covers ink (a short plot on a phone): anywhere in the plot clear of every mark
       and of the mark it describes, the place nearest to that mark. */
    if (best.covered > 0 && y !== null) {
      const own: Spot = { x: (clear.left + clear.right) / 2, y, r: Math.max(4, (clear.right - clear.left) / 2) };
      const centre = { x: own.x, y };
      let nearest = Infinity;
      for (let left = plot.left + 2; left + w <= width - 2; left += 6) for (const top of sweep) {
        if (reaches(own, left, top, w, h) || marks.some((mark) => reaches(mark, left, top, w, h))) continue;
        const distance = Math.hypot(left + w / 2 - centre.x, top + h / 2 - centre.y);
        if (distance < nearest) { nearest = distance; best = { left, top, covered: 0 }; }
      }
    }
    const unseen = Boolean(onCrowded) && best.covered > 0;
    onCrowded?.(unseen);
    setPlace((current) => (current && current.left === best.left && current.top === best.top && Boolean(current.unseen) === unseen ? current : { left: best.left, top: best.top, unseen }));
  }, [clear.left, clear.right, y, plot.left, plot.top, plot.bottom, width, marks, children, onCrowded]);
  return (
    <div
      ref={ref}
      role="tooltip"
      data-chart-tooltip-box={place?.unseen ? undefined : ""}
      aria-hidden={place?.unseen ? true : undefined}
      className="pointer-events-none absolute z-[1] w-max rounded-control border border-border bg-raised px-[11px] py-[9px] text-ui leading-[1.45] shadow-2"
      style={{ maxWidth: Math.max(120, width - 4), ...(place && !place.unseen ? { left: place.left, top: place.top } : { left: place?.left ?? 0, top: place?.top ?? 0, visibility: "hidden" as const }) }}
    >
      {children}
    </div>
  );
}

/** Where a categorical plot has ink: each point, each bar, and the middle of each line segment. */
function inkOf(layout: CategoricalLayout): Spot[] {
  const spots: Spot[] = [];
  for (const series of layout.series) {
    series.points.forEach((point, i) => {
      spots.push({ ...point, r: 4 });
      const next = series.points[i + 1];
      if (next && series.line) for (const part of [0.25, 0.5, 0.75]) spots.push({ x: point.x + (next.x - point.x) * part, y: point.y + (next.y - point.y) * part });
    });
    for (const bar of series.bars ?? []) if (bar.height > 0) spots.push({ x: bar.x + bar.width / 2, y: bar.y }, { x: bar.x + bar.width / 2, y: bar.y + bar.height / 2 });
  }
  return spots;
}

export function Chart({ chart, fallback }: { chart: ChartSpec; fallback: ReactNode }) {
  const { locale, t } = useLocale();
  const host = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set());
  const [active, setActive] = useState<{ series: number; index: number } | null>(null);
  const [table, setTable] = useState(false);
  /* No place in the plot is clear of the marks the active one does not describe. */
  const [crowded, setCrowded] = useState(false);
  const legendRow = useRef<HTMLDivElement | null>(null);
  /* The legend row's own height, read while it shows the legend, so a readout in its place keeps it. */
  const [legendHeight, setLegendHeight] = useState(0);
  useLayoutEffect(() => {
    if (crowded && active) return;
    const height = legendRow.current?.offsetHeight ?? 0;
    setLegendHeight((current) => (current === height ? current : height));
  });
  useLayoutEffect(() => {
    const element = host.current;
    if (!element || table) return;
    const read = () => setSize((current) => {
      const next = { width: Math.floor(element.clientWidth), height: Math.floor(element.clientHeight) };
      return current && current.width === next.width && current.height === next.height ? current : next;
    });
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, [table]);
  const format = useMemo(() => formats(locale, chart), [locale, chart]);
  const drawable = size !== null && size.width >= 120 && size.height >= 80;
  const layout = useMemo(
    () => (size && drawable ? layoutChart(chart, { width: size.width, height: size.height, xTitle: Boolean(format.xTitle), yTitle: Boolean(format.yTitle),
      yTitleLines: format.yTitle && textWidth(format.yTitle) > plotHeight(size.height, Boolean(format.xTitle)) && splitTitle(format.yTitle) ? 2 : 1 }, hidden, format.layout) : null),
    [chart, drawable, size, hidden, format],
  );
  const ink = useMemo(() => (layout?.kind === "categorical" ? inkOf(layout) : []), [layout]);
  /* A coordinate that is not finite abandons the chart: the block is shown as its source. */
  if (drawable && layout === null) return fallback;

  const toggle = (index: number) => setHidden((current) => {
    const next = new Set(current);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  });
  const lineKey = chart.type === "line";
  const count = chart.type === "scatter" ? 0 : chart.x.length;
  const [width, height] = [size?.width ?? 0, size?.height ?? 0];
  const name = chart.title ?? t("visual.chart.name");

  let plot: ReactNode = null;
  let tip: ReactNode = null;
  /* The tooltip's words in the legend's row, for a scatter mark with no clear ground around it in the plot. */
  let readout: ReactNode = null;
  if (layout?.kind === "categorical" && chart.type !== "scatter") {
    /* With several series the legend names each key right above the plot, so the tooltip can leave the names out
       where it would otherwise have no room beside the day it reads and cover its marks. */
    const tight = width < TIGHT_PLOT && chart.series.length > 1;
    const at = active && active.index < count ? active.index : null;
    const pick = (clientX: number, element: SVGSVGElement) => {
      const box = element.getBoundingClientRect();
      setActive({ series: 0, index: Math.max(0, Math.min(count - 1, Math.floor((clientX - box.left - layout.plot.left) / layout.band))) });
    };
    plot = (
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={name}
        className="absolute inset-0 block touch-pan-y select-none"
        onPointerMove={(event) => pick(event.clientX, event.currentTarget)}
        onPointerDown={(event) => pick(event.clientX, event.currentTarget)}
        onPointerLeave={(event) => { if (event.pointerType === "mouse") setActive(null); }}
      >
        <Axes layout={layout} width={width} yTitle={format.yTitle} />
        {at !== null && chart.type !== "bar" ? <line x1={layout.centers[at]} x2={layout.centers[at]} y1={layout.plot.top} y2={layout.plot.bottom} className="stroke-strong" strokeWidth={1} /> : null}
        {at !== null && chart.type === "bar" ? <rect x={layout.centers[at] - layout.band / 2} y={layout.plot.top} width={layout.band} height={layout.plot.bottom - layout.plot.top} className="fill-sunken" opacity={0.7} /> : null}
        {chart.type === "bar" ? <Axes layout={{ ...layout, xTicks: [] }} width={width} /> : null}
        {layout.series.map((series) => (
          <g key={series.index} data-chart-series={series.index}>
            {/* Stacked bands never cover each other, so each is filled enough to read as its legend key; overlapping areas stay light. */}
            {series.area ? <path d={series.area} fill={SERIES[series.index]} opacity={chart.stacked ? 0.65 : 0.12} /> : null}
            {series.line ? <path d={series.line} fill="none" stroke={SERIES[series.index]} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" /> : null}
            {series.bars?.map((bar, i) => (bar.height <= 0 ? null : bar.top
              ? <path key={i} d={topRounded(bar.x, bar.y, bar.width, bar.height)} fill={SERIES[series.index]} />
              : <rect key={i} x={bar.x} y={bar.y} width={bar.width} height={bar.height} fill={SERIES[series.index]} />))}
            {series.end && at === null ? <circle cx={series.end.x} cy={series.end.y} r={4} fill={SERIES[series.index]} stroke="var(--surface-card)" strokeWidth={2} /> : null}
            {series.line && at !== null ? <circle cx={series.points[at].x} cy={series.points[at].y} r={4} fill={SERIES[series.index]} stroke="var(--surface-card)" strokeWidth={2} /> : null}
          </g>
        ))}
        <line x1={layout.plot.left} x2={layout.plot.right} y1={layout.zero} y2={layout.zero} className="stroke-strong" strokeWidth={1} aria-hidden />
      </svg>
    );
    if (at !== null) {
      tip = (
        <PlotTip clear={{ left: layout.centers[at], right: layout.centers[at] }} y={null} plot={layout.plot} width={width} marks={ink}>
          <div data-chart-tooltip className="mb-1 font-semibold text-primary">{(tight ? format.category : format.categoryLong)(chart.x[at])}</div>
          <div className={`grid items-center gap-x-2 gap-y-px ${tight ? "grid-cols-[12px_max-content]" : "grid-cols-[12px_max-content_1fr]"}`}>
            {chart.series.map((series, index) => (hidden.has(index) ? null : (
              <div key={index} className="contents">
                <Key index={index} line />
                <span className="text-right font-semibold tabular-nums whitespace-nowrap text-primary">{format.value(series.data[at])}</span>
                {tight ? null : <span className="whitespace-nowrap text-secondary">{series.name}</span>}
              </div>
            )))}
          </div>
        </PlotTip>
      );
    }
  } else if (layout?.kind === "scatter" && chart.type === "scatter") {
    const nearest = (clientX: number, clientY: number, element: SVGSVGElement) => {
      const box = element.getBoundingClientRect();
      const [x, y] = [clientX - box.left, clientY - box.top];
      let best: { series: number; index: number } | null = null;
      let distance = 28 * 28;
      for (const series of layout.series) series.points.forEach((point, index) => {
        const d = (point.x - x) ** 2 + (point.y - y) ** 2;
        if (d < distance) { distance = d; best = { series: series.index, index }; }
      });
      setActive(best);
    };
    const hit = active ? layout.series.find((series) => series.index === active.series)?.points[active.index] ?? null : null;
    /* A value, or the run of values a merged mark stands for. */
    const span = (from: number, to: number, write: (value: number) => string) => (from === to ? write(from) : `${write(from)} – ${write(to)}`);
    const xRead = (label: string | undefined, mark: { vx: number; vxMax: number }) => [label, span(mark.vx, mark.vxMax, format.xValue)].filter(Boolean).join(" ");
    plot = (
      <svg
        width={width}
        height={height}
        role="img"
        aria-label={name}
        className="absolute inset-0 block touch-pan-y select-none"
        onPointerMove={(event) => nearest(event.clientX, event.clientY, event.currentTarget)}
        onPointerDown={(event) => nearest(event.clientX, event.clientY, event.currentTarget)}
        onPointerLeave={(event) => { if (event.pointerType === "mouse") setActive(null); }}
      >
        <Axes layout={layout} width={width} xTitle={format.xTitle} yTitle={format.yTitle} />
        <line x1={layout.plot.left} x2={layout.plot.right} y1={layout.plot.bottom} y2={layout.plot.bottom} className="stroke-strong" strokeWidth={1} aria-hidden />
        {layout.series.map((series) => (
          <g key={series.index} data-chart-series={series.index}>
            {series.points.map((point, i) => {
              const on = point === hit;
              /* One point is a dot. Points drawn on one place are one ring with their count inside it, never a pile
                 of discs. The active mark is outlined in the text ink itself; nothing is drawn over it. */
              return point.count < 2 ? (
                <circle key={i} data-chart-mark={1} data-chart-active={on ? "" : undefined} cx={point.x} cy={point.y} r={scatterRadius(1)}
                  fill={SERIES[series.index]} stroke={on ? "var(--color-primary)" : "var(--surface-card)"} strokeWidth={on ? 2 : 1.5} />
              ) : (
                <g key={i} data-chart-mark={point.count} data-chart-active={on ? "" : undefined}>
                  <circle cx={point.x} cy={point.y} r={scatterRadius(point.count)} fill="var(--surface-card)" stroke={on ? "var(--color-primary)" : SERIES[series.index]} strokeWidth={on ? 2.5 : 1.75} />
                  <circle cx={point.x} cy={point.y} r={scatterRadius(point.count) - 1} fill={SERIES[series.index]} fillOpacity={0.16} />
                  <text data-chart-count={point.count} x={point.x} y={point.y + 3.9} textAnchor="middle" className="fill-primary text-[11px] font-semibold tabular-nums">{`×${point.count}`}</text>
                </g>
              );
            })}
          </g>
        ))}
      </svg>
    );
    /* Every other mark, as drawn, so the tooltip keeps clear ground from each of them. */
    const scatterInk: Spot[] = layout.series.flatMap((series) => series.points.filter((point) => point !== hit).map((point) => ({ x: point.x, y: point.y, r: scatterRadius(point.count) })));
    if (hit && active) {
      const reach = scatterRadius(hit.count);
      const clear = { left: hit.x - reach, right: hit.x + reach };
      if (crowded && chart.series.length > 1) readout = (
        <div data-chart-readout className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0 text-ui leading-tight">
          <span data-chart-tooltip className="flex min-w-0 items-center gap-1.5 font-semibold text-primary">
            <Key index={active.series} line={false} />
            <span className="[overflow-wrap:anywhere]">{chart.series[active.series].name}</span>
            {hit.count > 1 ? <span className="tabular-nums text-secondary">{`×${hit.count}`}</span> : null}
          </span>
          <span className="font-semibold tabular-nums text-primary">{`${xRead(chart.xLabel, hit)} · ${span(hit.vy, hit.vyMax, format.value)}`}</span>
        </div>
      );
      tip = (
        <PlotTip clear={clear} y={hit.y} plot={layout.plot} width={width} marks={scatterInk} onCrowded={chart.series.length > 1 ? setCrowded : undefined}>
          <div data-chart-tooltip className="mb-1 flex items-center gap-2 font-semibold text-primary">
            <Key index={active.series} line={false} />
            {chart.series[active.series].name}
            {hit.count > 1 ? <span className="tabular-nums text-secondary">{`×${hit.count}`}</span> : null}
          </div>
          {/* On a narrow plot the axis names stay on the axes and the tooltip carries the two values alone, so it is
              small enough to find ground clear of every other mark. */}
          {width < NARROW_PLOT ? (
            <div data-chart-tooltip-compact className="font-semibold tabular-nums text-primary">{`${xRead(chart.xLabel, hit)} · ${span(hit.vy, hit.vyMax, format.value)}`}</div>
          ) : (
            <div className="grid grid-cols-[max-content_1fr] gap-x-2 gap-y-px">
              <span className="text-right font-semibold tabular-nums whitespace-nowrap text-primary">{span(hit.vx, hit.vxMax, format.xValue)}</span>
              <span className="whitespace-nowrap text-secondary">{chart.xLabel ?? "x"}</span>
              <span className="text-right font-semibold tabular-nums whitespace-nowrap text-primary">{span(hit.vy, hit.vyMax, format.value)}</span>
              <span className="whitespace-nowrap text-secondary">{chart.yLabel ?? "y"}</span>
            </div>
          )}
        </PlotTip>
      );
    }
  }

  const move = (step: number) => {
    if (layout?.kind === "scatter") {
      const flat = layout.series.flatMap((series) => series.points.map((_, index) => ({ series: series.index, index })));
      if (!flat.length) return;
      const now = active ? flat.findIndex((entry) => entry.series === active.series && entry.index === active.index) : -1;
      setActive(flat[(now + step + flat.length) % flat.length]);
    } else {
      setActive((current) => ({ series: 0, index: Math.max(0, Math.min(count - 1, (current?.index ?? (step > 0 ? -1 : count)) + step)) }));
    }
  };

  const tableSwitch = (
    <VisualButton data-chart-table-toggle aria-pressed={table} onClick={() => setTable((on) => !on)}>
      {table ? t("visual.chart.showChart") : t("visual.chart.showTable")}
    </VisualButton>
  );
  /* The table names every series in its heading row, so the legend is the plot's alone. */
  const legend = chart.series.length > 1 && !table;

  return (
    <figure
      data-feed-component="chart"
      data-chart-type={chart.type}
      className="tl-fig tl-fig-card flex flex-col"
      style={table ? undefined : { minHeight: RESERVED_HEIGHT.chart }}
    >
      <figcaption className="flex min-w-0 items-center gap-2">
        <span data-chart-title className="tl-fig-title min-w-0 flex-1">{name}</span>
        {tableSwitch}
      </figcaption>
      {legend ? (
        /* The legend has the card's whole width, so on a phone its series wrap less and the plot keeps its height;
           the table switch stays on the title's row. */
        <div
          ref={legendRow}
          className="mt-1 flex min-w-0 items-start overflow-hidden"
          /* The readout takes the legend's row at the legend's own height, so the plot under it does not move. */
          style={readout && legendHeight ? { height: legendHeight, alignItems: "center" } : undefined}
        >
          {readout ?? <div data-chart-legend className="-ml-2 flex min-w-0 flex-1 flex-wrap gap-x-0.5 gap-y-0.5">
            {chart.series.map((series, index) => (
              <button
                key={index}
                type="button"
                aria-pressed={!hidden.has(index)}
                title={hidden.has(index) ? t("visual.chart.showSeries", { name: series.name }) : t("visual.chart.hideSeries", { name: series.name })}
                onClick={() => toggle(index)}
                className={VISUAL_CONTROL}
              >
                <Key index={index} line={lineKey} />
                <span className="[overflow-wrap:anywhere]">{series.name}</span>
              </button>
            ))}
          </div>}
        </div>
      ) : null}
      {table ? (
        <div data-chart-plot className="mt-1.5 w-full min-w-0"><ChartTable chart={chart} format={format} /></div>
      ) : (
        <div
          ref={host}
          data-chart-plot
          tabIndex={0}
          onKeyDown={(event) => {
            if (event.key === "ArrowRight") { event.preventDefault(); move(1); }
            else if (event.key === "ArrowLeft") { event.preventDefault(); move(-1); }
            else if (event.key === "Escape") setActive(null);
          }}
          onBlur={() => setActive(null)}
          className="relative mt-1.5 min-h-[130px] w-full min-w-0 flex-1 basis-0 rounded-[6px]"
        >
          {plot}
          {tip}
        </div>
      )}
    </figure>
  );
}

/** The table view: every value the plot shows, at its own height, readable without a hover. */
function ChartTable({ chart, format }: { chart: ChartSpec; format: ReturnType<typeof formats> }) {
  const cell = "border-border align-top";
  const head = `${cell} text-left`;
  const number = `${cell} text-right tabular-nums whitespace-nowrap`;
  if (chart.type === "scatter") {
    return (
      <div className="max-w-full overflow-x-auto">
        <table data-chart-table className="w-full border-collapse">
          <thead><tr><th className={head} /><th className={`${head} text-right`}>{chart.xLabel ?? "x"}</th><th className={`${head} text-right`}>{chart.yLabel ?? "y"}</th></tr></thead>
          <tbody>
            {chart.series.flatMap((series, s) => series.data.map(([x, y], i) => (
              <tr key={`${s}:${i}`}><td className={cell}>{series.name}</td><td className={number}>{format.xValue(x)}</td><td className={number}>{format.value(y)}</td></tr>
            )))}
          </tbody>
        </table>
      </div>
    );
  }
  return (
    <div className="max-w-full overflow-x-auto">
      <table data-chart-table className="w-full border-collapse">
        <thead><tr><th className={head} />{chart.series.map((series, i) => <th key={i} className={`${head} text-right`}>{series.name}</th>)}</tr></thead>
        <tbody>
          {chart.x.map((label, row) => (
            <tr key={row}>
              <td className={`${cell} whitespace-nowrap`}>{format.categoryLong(label)}</td>
              {chart.series.map((series, i) => <td key={i} className={number}>{format.value(series.data[row])}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
