"use client";

import { useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { useLocale, type Locale } from "@/lib/i18n";

import { AXIS_TITLE_ROOM, countText, layoutChart, SCATTER_RADIUS, textWidth, type CategoricalLayout, type ChartFormat, type ChartSpec, type ScatterLayout, type ScatterMark } from "./chartModel";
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

const KEYS = { line: "h-0.5 w-3 rounded-full", block: "h-2.5 w-2.5 rounded-[3px]", dot: "h-[9px] w-[9px] rounded-full" };
type KeyShape = keyof typeof KEYS;
const KEY_OF: Record<ChartSpec["type"], KeyShape> = { line: "line", bar: "block", area: "block", scatter: "dot" };

/** The legend's key mirrors the mark: a stroke for a line, a block for a fill, a dot for a point. */
const Key = ({ index, shape }: { index: number; shape: KeyShape }) =>
  <span aria-hidden className={`inline-block shrink-0 ${KEYS[shape]}`} style={{ background: SERIES[index] }} />;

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

/** Part `at` of `of` equal parts of a mark's disc, from its top. */
function slice({ x, y }: ScatterMark, at: number, of: number): string {
  const edge = (part: number) => { const angle = (part / of) * 2 * Math.PI - Math.PI / 2; return `${x + SCATTER_RADIUS * Math.cos(angle)},${y + SCATTER_RADIUS * Math.sin(angle)}`; };
  return `M${x},${y} L${edge(at)} A${SCATTER_RADIUS},${SCATTER_RADIUS} 0 0 1 ${edge(at + 1)} Z`;
}

/**
 * What the pointer is at, in words, in a box over the plot: it stands in the
 * row above, as near to the cursor as the card's edges allow, and grows
 * upwards. So it never lies on a mark, a line or an axis, at any width.
 */
function Readout({ at, children }: { at: number; children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [left, setLeft] = useState<number | null>(null);
  useLayoutEffect(() => {
    const box = ref.current;
    const row = box?.offsetParent as HTMLElement | null;
    if (box && row) setLeft(Math.round(Math.max(0, Math.min(at - box.offsetWidth / 2, row.clientWidth - box.offsetWidth))));
  }, [at, children]);
  return (
    <div ref={ref} role="tooltip" data-chart-tooltip-box=""
      className="pointer-events-none absolute bottom-0 z-[1] flex w-max max-w-full flex-wrap items-center gap-x-3 rounded-control border border-border bg-raised px-2.5 py-1 text-ui leading-[18px] text-secondary shadow-1"
      style={{ left: left ?? 0, visibility: left === null ? "hidden" : undefined }}>
      {children}
    </div>
  );
}

export function Chart({ chart, fallback }: { chart: ChartSpec; fallback: ReactNode }) {
  const { locale, t } = useLocale();
  const host = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ width: number; height: number } | null>(null);
  const [hidden, setHidden] = useState<ReadonlySet<number>>(() => new Set());
  /* The category, or the scatter mark, the pointer or the arrow keys are at. */
  const [active, setActive] = useState<number | null>(null);
  const [table, setTable] = useState(false);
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
  /* A coordinate that is not finite abandons the chart: the block is shown as its source. */
  if (drawable && layout === null) return fallback;

  const toggle = (index: number) => {
    setActive(null);
    setHidden((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index); else next.add(index);
      return next;
    });
  };
  const keyShape = KEY_OF[chart.type];
  const count = chart.type === "scatter" ? 0 : chart.x.length;
  const [width, height] = [size?.width ?? 0, size?.height ?? 0];
  const name = chart.title ?? t("visual.chart.name");

  let plot: ReactNode = null;
  /* What the pointer is at, for the row above the plot. */
  let readout: ReactNode = null;
  if (layout?.kind === "categorical" && chart.type !== "scatter") {
    const at = active !== null && active < count ? active : null;
    const pick = (clientX: number, element: SVGSVGElement) => {
      const box = element.getBoundingClientRect();
      setActive(Math.max(0, Math.min(count - 1, Math.floor((clientX - box.left - layout.plot.left) / layout.band))));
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
    if (at !== null) readout = (
      <Readout at={layout.centers[at]!}>
        <span data-chart-tooltip className="whitespace-nowrap font-semibold text-primary">{format.categoryLong(chart.x[at]!)}</span>
        {chart.series.map((series, index) => (hidden.has(index) ? null : (
          <span key={index} className="inline-flex min-w-0 items-center gap-1.5">
            <Key index={index} shape={keyShape} />
            {chart.series.length > 1 ? <span className="[overflow-wrap:anywhere]">{series.name}</span> : null}
            <span className="whitespace-nowrap font-semibold tabular-nums text-primary">{format.value(series.data[at]!)}</span>
          </span>
        )))}
      </Readout>
    );
  } else if (layout?.kind === "scatter" && chart.type === "scatter") {
    const nearest = (clientX: number, clientY: number, element: SVGSVGElement) => {
      const box = element.getBoundingClientRect();
      const [x, y] = [clientX - box.left, clientY - box.top];
      let best: number | null = null;
      let distance = 28 * 28;
      layout.marks.forEach((mark, index) => {
        const d = (mark.x - x) ** 2 + (mark.y - y) ** 2;
        if (d < distance) { distance = d; best = index; }
      });
      setActive(best);
    };
    const hit = active === null ? null : layout.marks[active] ?? null;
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
        {layout.marks.map((mark, i) => {
          const on = mark === hit;
          /* One place is one dot, of every series with points there, and never a pile of discs. The active one is outlined in the text's own ink. */
          return (
            <g key={i} data-chart-mark={mark.count} data-chart-mark-series={mark.parts.map((part) => part.series).join(" ")} data-chart-active={on ? "" : undefined}>
              {mark.parts.length > 1 ? mark.parts.map((part, at) => <path key={part.series} d={slice(mark, at, mark.parts.length)} fill={SERIES[part.series]} />) : null}
              <circle cx={mark.x} cy={mark.y} r={SCATTER_RADIUS} fill={mark.parts.length > 1 ? "none" : SERIES[mark.parts[0]!.series]} stroke={on ? "var(--color-primary)" : "none"} strokeWidth={2} />
              {mark.label ? <text data-chart-count={mark.count} x={mark.label.x} y={mark.label.y + 4} textAnchor="middle" stroke="var(--surface-card)" strokeWidth={3} strokeLinejoin="round" paintOrder="stroke"
                className="fill-primary text-[11px] font-semibold tabular-nums">{countText(mark.count)}</text> : null}
            </g>
          );
        })}
      </svg>
    );
    if (hit) readout = (
      <Readout at={hit.x}>
        {hit.parts.map((part) => (
          <span key={part.series} data-chart-tooltip className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5">
            <Key index={part.series} shape={keyShape} />
            <span className="[overflow-wrap:anywhere]">{chart.series[part.series]!.name}</span>
            {part.count > 1 ? <span className="tabular-nums">{countText(part.count)}</span> : null}
            <span className="font-semibold tabular-nums text-primary">{`${xRead(chart.xLabel, part)} · ${span(part.vy, part.vyMax, format.value)}`}</span>
          </span>
        ))}
      </Readout>
    );
  }

  const move = (step: number) => {
    const stops = layout?.kind === "scatter" ? layout.marks.length : count;
    if (!stops) return;
    const from = active ?? (step > 0 ? -1 : stops);
    setActive(layout?.kind === "scatter" ? (from + step + stops) % stops : Math.max(0, Math.min(stops - 1, from + step)));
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
        {/* With no legend under it, the title's row is the one above the plot. */}
        <span className="relative flex min-w-0 flex-1 items-center self-stretch">
          <span data-chart-title className="tl-fig-title min-w-0" style={!legend && readout ? { visibility: "hidden" } : undefined}>{name}</span>
          {legend ? null : readout}
        </span>
        {tableSwitch}
      </figcaption>
      {legend ? (
        /* The legend has the card's whole width, so on a phone its series wrap less and the plot keeps its height;
           the table switch stays on the title's row. What the pointer is at takes this row, at this row's own height; a press on it brings the legend back. */
        <div className="relative mt-1 min-w-0" onPointerDown={readout ? () => setActive(null) : undefined}>
          <div data-chart-legend className="-ml-2 flex min-w-0 flex-wrap gap-x-0.5 gap-y-0.5" style={readout ? { visibility: "hidden" } : undefined}>
            {chart.series.map((series, index) => (
              <button
                key={index}
                type="button"
                aria-pressed={!hidden.has(index)}
                title={hidden.has(index) ? t("visual.chart.showSeries", { name: series.name }) : t("visual.chart.hideSeries", { name: series.name })}
                onClick={() => toggle(index)}
                className={VISUAL_CONTROL}
              >
                <Key index={index} shape={keyShape} />
                <span className="[overflow-wrap:anywhere]">{series.name}</span>
              </button>
            ))}
          </div>
          {readout}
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
