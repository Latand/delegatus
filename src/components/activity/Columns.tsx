"use client";

import { useLayoutEffect, useRef, useState } from "react";

/*
 * The page's chart: a pair of columns, a person's hours and their agents', per
 * day, week or month, and under them the tokens on the same dates. Where the
 * hours of every column fit its slot they stand under it as a small table, a
 * row per measure, so two of them never meet; narrower, they give way to an
 * axis. The tokens print theirs the same way, or name the highest one. A band
 * with nothing to draw is left out: hours with none leave their dates over the
 * tokens, and no tokens leave the hours alone.
 */

export interface ChartColumn {
  key: string;
  /** Under the column. */
  tick: string;
  /** Today is in it: its tick is the strong one. */
  now: boolean;
  bars: ReadonlyArray<{ value: number; text: string }>;
  /** The person's hours were not read here: named as such, never a zero. */
  unread: boolean;
}

/** The tokens of a stretch of the chart, measured in its columns: one, or a
    week's part of a month. */
export interface TokenBar { from: number; to: number; value: number; text: string; unread: boolean }

const FONT = 12;
/** The least room between two figures or two ticks that stand beside each other. */
const APART = 6;
const ROW = 17;

let pen: CanvasRenderingContext2D | null | undefined;
/** How wide a text of the chart is, in the page's own type. */
function wide(text: string, family: string, weight = 500): number {
  if (pen === undefined) pen = document.createElement("canvas").getContext("2d");
  if (!pen) return text.length * 7;
  pen.font = `${weight} ${FONT}px ${family}`;
  return pen.measureText(text).width;
}

/** The room a chart has, and the type it is set in. */
function useRoom<T extends HTMLElement>(): [React.RefObject<T | null>, { width: number; family: string }] {
  const ref = useRef<T | null>(null);
  const [room, setRoom] = useState({ width: 0, family: "sans-serif" });
  useLayoutEffect(() => {
    const node = ref.current;
    if (!node) return;
    const read = () => {
      const width = Math.floor(node.clientWidth);
      setRoom((current) => current.width === width ? current : { width, family: getComputedStyle(node).fontFamily || "sans-serif" });
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return [ref, room];
}

/** The first number above a value that is round and whose half is round too: both are printed. */
export function niceMax(value: number): number {
  if (value <= 0) return 1;
  const power = 10 ** Math.floor(Math.log10(value));
  for (const step of power === 1 ? [1, 2, 3, 4, 5, 6, 8, 10] : [1, 1.5, 2, 3, 4, 5, 6, 8, 10]) if (step * power >= value) return step * power;
  return 10 * power;
}

/** The stretches of neighbours that were not read, as places in the list. */
export function unreadRuns(marks: ReadonlyArray<{ unread: boolean }>): Array<{ from: number; to: number }> {
  const runs: Array<{ from: number; to: number }> = [];
  marks.forEach((mark, index) => {
    if (!mark.unread) return;
    const last = runs.at(-1);
    if (last && last.to === index - 1) last.to = index;
    else runs.push({ from: index, to: index });
  });
  return runs;
}

const Text = ({ x, y, anchor = "middle", strong = false, mark, children }: { x: number; y: number; anchor?: "start" | "middle" | "end"; strong?: boolean; mark: string; children: string }) => (
  <text x={x} y={y} textAnchor={anchor} fontSize={FONT} fontWeight={strong ? 650 : 500} fill={strong ? "var(--color-primary)" : "var(--color-secondary)"} className="tabular-nums" {...{ [`data-activity-${mark}`]: "" }}>{children}</text>
);

/** A stretch that was not read: hatched, with its name in the hatch. */
function Unread({ x, across, y, base, line, label, half }: { x: number; across: number; y: number; base: number; line: number; label: string; half: number }) {
  const middle = x + across / 2;
  return (
    <g>
      <rect x={x + 1} y={y} width={across - 2} height={base - y} rx={4} fill="url(#activity-hatch-unread)" data-activity-unread="" />
      <rect x={middle - half - 6} y={line - 13} width={half * 2 + 12} height={18} rx={4} fill="var(--color-canvas)" />
      <Text x={middle} y={line} strong mark="unread-name">{label}</Text>
    </g>
  );
}

export function Columns({ columns, fills, tickGap, unreadLabel, axis, tokens, tokensFill }: {
  columns: readonly ChartColumn[];
  fills: readonly [string, string];
  /** The least room between two ticks. */
  tickGap: number;
  /** The words inside a stretch that was not read. */
  unreadLabel: string;
  /** A number on the axis; the top one names the unit. */
  axis(value: number, top: boolean): string;
  /** Null while they are not known. */
  tokens: readonly TokenBar[] | null;
  tokensFill: string;
}) {
  const [box, { width, family }] = useRoom<HTMLDivElement>();
  const count = columns.length;
  const small = width < 480;

  /* A row of figures starts with its colour. */
  const KEY = 18;
  const fits = (texts: string[], weight: number) => width > 0 && Math.max(0, ...texts.map((text) => wide(text, family, weight))) + APART <= (width - KEY) / count;
  const figures = fits(columns.map((column) => column.bars[0]!.text), 650) && fits(columns.map((column) => column.bars[1]!.text), 500);
  const peak = Math.max(0, ...columns.flatMap((column) => column.bars.map((bar) => bar.value)));
  const max = figures ? Math.max(peak, 1e-9) : niceMax(peak);
  const lines = figures || peak === 0 ? [] : [{ value: max, label: axis(max, true) }, { value: max / 2, label: axis(max / 2, false) }];
  const gutter = lines.length ? Math.ceil(Math.max(...lines.map(({ label }) => wide(label, family)))) + 8 : KEY;
  const slot = count ? (width - gutter) / count : 0;
  const centre = (index: number) => gutter + slot * (index + 0.5);

  /* The hours. A stretch with room for its name is hatched and named; a
     shorter one is a question mark, in the figures' row or over the column. */
  const half = width > 0 ? wide(unreadLabel, family, 650) / 2 : 0;
  const runs = unreadRuns(columns).map((run) => {
    const across = slot * (run.to - run.from + 1);
    return { ...run, across, x: gutter + slot * run.from, named: 2 * half + 16 <= across, bare: columns.slice(run.from, run.to + 1).every((column) => column.bars.every((bar) => bar.value === 0)) };
  });
  const inNamed = (index: number) => runs.some((run) => run.named && index >= run.from && index <= run.to);
  const drawn = peak > 0 || runs.length > 0;
  const top = !drawn ? 0 : runs.some((run) => run.named && !run.bare) ? 24 : !figures && runs.some((run) => !run.named) ? 20 : figures ? 4 : 10;
  const base = !drawn ? 0 : top + (small ? 104 : 136);
  const y = (value: number) => base - (value / max) * (base - top);
  const bar = Math.max(1.5, Math.min(26, (slot * 0.72 - 2) / 2));
  const tickY = base + 16;
  /* A measure with no figure at all has no row. */
  const printed = (which: number, index: number) => figures && columns[index]!.bars[which]!.text !== "" && !(which === 0 && inNamed(index));
  const rows = [0, 1].filter((which) => columns.some((_, index) => printed(which, index)));
  const rowY = (which: number) => tickY + (rows.indexOf(which) + 1) * ROW;
  const hoursEnd = tickY + 6 + rows.length * ROW;

  /* The last tick always stands and is never cut: at the edge a tick is held by
     its end. Where two would touch, fewer of them stand, evenly apart. Today's
     strong one is wider and grows away from its neighbour. */
  const widths = columns.map((column) => wide(column.tick, family, column.now ? 650 : 500));
  const tickX = (index: number) => Math.max(0, Math.min(width - widths[index]!, centre(index) - wide(columns[index]!.tick, family) / 2));
  const everyNth = (step: number) => columns.flatMap((_, index) => (count - 1 - index) % step ? [] : [{ index, x: tickX(index) }]);
  let step = Math.max(1, Math.ceil((Math.max(0, ...widths) + tickGap) / Math.max(1, slot)));
  while (step < count && everyNth(step).some(({ x }, at, all) => at > 0 && all[at - 1]!.x + widths[all[at - 1]!.index]! + APART > x)) step += 1;
  const ticks = width > 0 ? everyNth(step) : [];

  /* The tokens, a lower band on the same dates, when there are any. */
  const whole = tokens?.every((entry) => entry.to - entry.from === 1) ?? false;
  const highest = tokens?.reduce<TokenBar | null>((best, entry) => entry.value > (best?.value ?? 0) ? entry : best, null) ?? null;
  const counted = whole && figures && highest !== null && fits(tokens!.map((entry) => entry.text), 500);
  const tokenTop = hoursEnd + (counted ? 14 : 28);
  const tokenBase = tokenTop + (small ? 40 : 52);
  const height = highest ? tokenBase + (counted ? ROW + 5 : 2) : hoursEnd;
  const tokenRuns = unreadRuns(tokens ?? []).map((run) => {
    const x = gutter + slot * tokens![run.from]!.from;
    const across = gutter + slot * tokens![run.to]!.to - x;
    return { ...run, x, across, named: 2 * half + 16 <= across };
  });

  return (
    <div ref={box} className="w-full" data-activity-chart={count}>
      {width > 0 ? (
        <svg width={width} height={height} className="block" aria-hidden>
          {lines.map(({ value, label }) => (
            <g key={value}>
              <line x1={gutter} x2={width} y1={Math.round(y(value)) + 0.5} y2={Math.round(y(value)) + 0.5} stroke="var(--border-default)" />
              <Text x={gutter - 8} y={y(value) + 4} anchor="end" mark="axis">{label}</Text>
            </g>
          ))}
          {runs.filter((run) => run.named).map((run) => <Unread key={run.from} x={run.x} across={run.across} y={0} base={base} line={run.bare ? base / 2 + 4 : 16} label={unreadLabel} half={half} />)}
          {drawn ? <line x1={gutter} x2={width} y1={base + 0.5} y2={base + 0.5} stroke="var(--border-strong)" /> : null}
          {columns.map((column, index) => column.bars.map((entry, which) => (
            <g key={`${column.key}${which}`}>
              {entry.value > 0 ? <path d={rounded(centre(index) - bar - 1 + which * (bar + 2), base, bar, Math.max(1.5, base - y(entry.value)))} fill={fills[which]} /> : null}
              {printed(which, index) ? <Text x={centre(index)} y={rowY(which)} strong={which === 0} mark="figure">{entry.text}</Text> : null}
            </g>
          )))}
          {figures ? null : runs.filter((run) => !run.named).map((run) => (
            <Text key={run.from} x={run.x + run.across / 2} y={Math.min(...columns.slice(run.from, run.to + 1).flatMap((column) => column.bars.map((entry) => y(entry.value)))) - 6} strong mark="unread-name">?</Text>
          ))}
          {rows.map((which) => <Key key={which} y={rowY(which)} fill={fills[which]!} />)}
          {ticks.map(({ index, x }) => <Text key={index} x={x} y={tickY} anchor="start" strong={columns[index]!.now} mark="tick">{columns[index]!.tick}</Text>)}

          {tokens && highest ? (
            <g data-activity-token-chart={tokens.length}>
              {tokenRuns.filter((run) => run.named).map((run) => <Unread key={run.from} x={run.x} across={run.across} y={tokenTop} base={tokenBase} line={(tokenTop + tokenBase) / 2 + 4} label={unreadLabel} half={half} />)}
              <line x1={gutter} x2={width} y1={tokenBase + 0.5} y2={tokenBase + 0.5} stroke="var(--border-strong)" />
              {tokens.map((entry, index) => {
                const room = slot * (entry.to - entry.from);
                const across = Math.max(1.5, Math.min(54, room * 0.72));
                const middle = gutter + slot * entry.from + room / 2;
                const tall = Math.max(1.5, (entry.value / highest.value) * (tokenBase - tokenTop));
                const reach = wide(entry.text, family, 500) / 2;
                return (
                  <g key={index}>
                    {entry.value > 0 ? <path d={rounded(middle - across / 2, tokenBase, across, tall)} fill={tokensFill} /> : null}
                    {counted ? (entry.text && !tokenRuns.some((run) => run.named && index >= run.from && index <= run.to) ? <Text x={middle} y={tokenBase + ROW} mark="figure">{entry.text}</Text> : null)
                      : entry === highest ? <Text x={Math.max(gutter + reach, Math.min(width - reach, middle))} y={tokenTop - 6} mark="figure">{entry.text}</Text> : null}
                  </g>
                );
              })}
              {counted ? <Key y={tokenBase + ROW} fill={tokensFill} /> : tokenRuns.filter((run) => !run.named).map((run) => <Text key={run.from} x={run.x + run.across / 2} y={tokenBase - 6} strong mark="unread-name">?</Text>)}
            </g>
          ) : null}
        </svg>
      ) : null}
    </div>
  );
}

const Key = ({ y, fill }: { y: number; fill: string }) => <rect x={0} y={y - 10} width={10} height={10} rx={3} fill={fill} />;

/** A column with a rounded top and a flat foot. */
function rounded(x: number, base: number, width: number, height: number): string {
  const r = Math.min(3, height, width / 2);
  const top = base - height;
  return `M${x} ${base} V${top + r} Q${x} ${top} ${x + r} ${top} H${x + width - r} Q${x + width} ${top} ${x + width} ${top + r} V${base} Z`;
}
