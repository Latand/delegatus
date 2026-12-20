import { useEffect, useRef, useState } from "react";
import { useLocale } from "@/lib/i18n";
import type { Chart, Portrait } from "./yearStory";

const teal = "--mark-supervised", violet = "--mark-you", track = "--mark-track";
const width = 600, height = 180;

// Shared plot coordinates for the live SVG and the portrait.
function geometry(chart: Chart) {
  const bars: { x: number; y: number; width: number; height: number; color: string }[] = [];
  function bar(x: number, y: number, width: number, height: number, color: string) {
    if (height && width) bars.push({ x, y, width, height, color });
  }
  if (chart.kind === "columns") {
    const { values, upper, highlight } = chart;
    const step = width / values.length;
    const w = values.length === 1 ? 144 : Math.min(54, step * (values.length > 40 ? .84 : .7));
    const max = Math.max(...values.map((v, i) => v + (upper?.[i] ?? 0)));
    values.forEach((v, i) => {
      const x = step * (i + .5) - w / 2;
      const base = height * v / max, top = height * (upper?.[i] ?? 0) / max;
      if (!base && !top) bar(x, height - 12, w, 12, "unread");
      bar(x, height - base, w, base, i === highlight ? violet : teal);
      bar(x, height - base - top, w, top, violet);
    });
  } else if (chart.kind === "calendar") {
    const cols = Math.max(7, Math.ceil(chart.count / Math.ceil(Math.sqrt(chart.count / 3.5))));
    const rows = Math.ceil(chart.count / cols);
    const step = Math.min(width / cols, height / rows);
    for (let i = 0; i < chart.count; i++) {
      const x = (width - step * Math.min(chart.count, cols)) / 2 + i % cols * step;
      bar(x + step * .08, (height - step * rows) / 2 + Math.floor(i / cols) * step + step * .08,
        step * .84, step * .84, !i || i === chart.count - 1 ? violet : teal);
    }
  } else if (chart.kind === "ruler") {
    bar(0, 87, width, 6, teal);
    // Five-minute marks for short turns, then hours. Bound the tick
    // count even when the longest turn spans many days.
    const step = chart.minutes < 60 ? 5 : 60 * Math.ceil(chart.minutes / (24 * 60));
    for (let minute = step; minute < chart.minutes; minute += step) {
      const x = minute / chart.minutes * (width - 6);
      if (x > width - 16) break;
      const h = minute % (step * 3) === 0 ? 72 : 40;
      bar(x, (height - h) / 2, 6, h, teal);
    }
    for (const x of [0, width - 6]) bar(x, 32, 6, 116, violet);
  } else if (chart.kind === "split" || chart.kind === "bar") {
    const split = chart.kind === "split";
    bar(0, 65, width, 50, split ? "--color-codex-mark" : track);
    bar(0, 65, width * chart.fraction, 50, split ? "--color-claude-mark" : violet);
  }
  return bars;
}

function TokenLegend({ bars }: { bars: ReturnType<typeof geometry> }) {
  const { t } = useLocale();
  const legend = useRef<HTMLDivElement>(null);
  const [scale, setScale] = useState(0);
  useEffect(() => {
    const observer = new ResizeObserver(([entry]) => setScale(entry.contentRect.width / (width + 2)));
    observer.observe(legend.current!);
    return () => observer.disconnect();
  }, []);
  return <div ref={legend} className="mt-3 flex flex-wrap justify-center gap-x-4 text-body">
    {[[teal, t("year.input")], [violet, t("activity.tokens.kind.output")]].map(([color, label]) =>
      bars.some(bar => bar.color === color && bar.height * scale >= 1) &&
      <span key={color}><i className="inline-block w-3 h-3 mr-1" style={{ background: `var(${color})` }} />{label}</span>)}
  </div>;
}

export function YearChart({ chart }: { chart: Chart }) {
  const arc = chart.kind === "arc";
  if (arc || chart.kind === "ring") return (
    <svg aria-hidden className="w-full h-[clamp(112px,min(21dvh,42vw),220px)]" viewBox={arc ? "0 0 220 124" : "0 0 220 220"}>
      {[1, chart.fraction].map((share, i) => <circle key={i} cx="110" cy="110" r="95" pathLength="1" fill="none"
        transform={`rotate(${arc ? 180 : -90} 110 110)`} strokeWidth="26" strokeDasharray={`${share * (arc ? .5 : 1)} 1`}
        stroke={i ? "var(--mark-you)" : "var(--mark-track)"} />)}
    </svg>
  );
  const bars = geometry(chart);
  const axis = chart.kind === "columns" && chart.axis;
  const position = chart.kind === "columns" ? ((chart.highlight ?? 0) + .5) / chart.values.length : 0;
  const narrow = chart.kind === "bar" || chart.kind === "split";
  return <>
    <svg aria-hidden className="w-full" viewBox={narrow ? "0 50 600 80" : "-1 -20 602 202"}>
      {bars.map(({ color, ...rect }, i) => <rect key={i} {...rect} fill={color === "unread" ? "url(#activity-hatch-unread)" : `var(${color})`} />)}
    </svg>
    {chart.kind === "ruler" && <figcaption className="flex justify-between gap-3 text-body font-medium tabular-nums">
      {[chart.from, chart.to].map((stamp, i) => {
        // Only the date may wrap away from the time and its UTC offset.
        const split = stamp.lastIndexOf(" ") + 1;
        return <span key={i} className={i ? "text-right" : "text-left"}>
          {stamp.slice(0, split)}<bdi className="whitespace-nowrap">{stamp.slice(split)}</bdi>
        </span>;
      })}
    </figcaption>}
    {chart.kind === "columns" && chart.labels && <div aria-hidden={chart.labels.length > 1} className="mt-2 flex text-ui font-mono text-secondary">
      {chart.labels.map((label, i) => <span className="flex-1" key={i}>{label}</span>)}
    </div>}
    {axis && <div aria-hidden className="relative mt-2 text-ui font-mono text-secondary">
      {position > .34 && <span className="absolute left-0">{axis.start}</span>}
      <span className="block relative w-max -translate-x-1/2 font-bold text-primary"
        style={{ left: `clamp(4ch, ${position * 100}%, 100% - 4ch)` }}>{axis.date}</span>
      {position < .66 && <span className="absolute top-0 right-0">{axis.end}</span>}
    </div>}
    {chart.kind === "columns" && chart.upper && <TokenLegend bars={bars} />}
  </>;
}

function paint(canvas: HTMLCanvasElement, portrait: Portrait) {
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("canvas");
  const style = getComputedStyle(canvas);
  const ink = (key: string) => style.getPropertyValue(key).trim();
  ctx.fillStyle = ink("--surface-card");
  ctx.fillRect(0, 0, 1080, 1350);
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  const primary = "--color-primary", secondary = "--color-secondary";
  const line = (text: string, y: number, size: number, color = primary, weight = 600) => {
    ctx.fillStyle = ink(color);
    ctx.font = `${weight} ${size}px ${style.fontFamily}`;
    if (ctx.measureText(text).width > 1000 && text.length > 38) {
      const centre = Math.floor(text.length / 2);
      const left = text.lastIndexOf(" ", centre), right = text.indexOf(" ", centre);
      const split = right > 0 && right - centre < centre - left ? right : left;
      if (split > 0) {
        ctx.fillText(text.slice(0, split), 540, y - size * .54, 1000);
        ctx.fillText(text.slice(split + 1), 540, y + size * .54, 1000);
        return;
      }
    }
    ctx.fillText(text, 540, y, 1000);
  };
  const { award, chart, tiles } = portrait;
  const single = !award.length && tiles.length === 1 ? tiles[0] : undefined;
  const months = chart?.kind === "columns" ? chart.labels : undefined;
  line(portrait.heading, 92, 56);
  if (award.length) {
    line(award[0]!, 200, 46, secondary);
    line(award[1]!, 286, 92, "--color-accent", 750);
    line(award[2]!, 380, 46);
  }
  if (single) {
    const [before, after] = single.text.split(single.hero);
    const label = (before || after || "").replace(/ · $/, "").trim();
    line(label, 305, 62);
    line(single.hero, 475, 146, "--color-accent", 750);
  }
  if (chart) {
    const start = single ? 635 : award.length ? 455 : 220;
    const top = start + (portrait.measure ? 54 : 0);
    const bottom = single ? 955 : award.length ? (months ? 675 : 715) : 530;
    const plotHeight = bottom - top;
    if (portrait.measure) line(portrait.measure, start, 46, secondary);
    ctx.save();
    ctx.translate(90, top);
    ctx.scale(900 / width, plotHeight / height);
    for (const rect of geometry(chart)) {
      if (rect.color === "unread") continue;
      ctx.fillStyle = ink(rect.color);
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.restore();
    if (months) {
      ctx.font = `600 48px ${style.fontFamily}`;
      ctx.fillStyle = ink(secondary);
      months.forEach((month, i) => ctx.fillText(month, 90 + (i + .5) * 900 / months.length, bottom + 48));
    }
    if (chart.kind === "ruler") {
      ctx.font = `600 46px ${style.fontFamily}`;
      ctx.fillStyle = ink(secondary);
      ctx.textAlign = "left";
      ctx.fillText(chart.from, 90, top + plotHeight, 430);
      ctx.textAlign = "right";
      ctx.fillText(chart.to, 990, top + plotHeight, 430);
      ctx.textAlign = "center";
    }
  }
  if (!single) tiles.forEach(({ text }, i) => {
    const gap = award.length ? 106 : 155;
    const y = (award.length ? 922 : 845) + (i - (tiles.length - 1) / 2) * gap;
    line(text, y, text.length <= 32 ? 58 : 46);
  });
  line(portrait.scope, 1160, 46, secondary);
  line(portrait.through, 1222, 46, secondary);
  if (portrait.partial) {
    line(portrait.partial, 1290, 46, secondary);
    ctx.beginPath();
    ctx.fillStyle = ink("--color-warning");
    ctx.arc(510 - Math.min(500, ctx.measureText(portrait.partial).width / 2), 1290, 10, 0, 2 * Math.PI);
    ctx.fill();
  }
}

export function YearPortrait({ portrait, className }: { portrait: Portrait; className: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current!;
    const draw = () => { if (ref.current) paint(canvas, portrait); };
    draw();
    void document.fonts.ready.then(draw);
    const theme = new MutationObserver(draw);
    theme.observe(document.documentElement, { attributes: true });
    const media = matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", draw);
    return () => { theme.disconnect(); media.removeEventListener("change", draw); };
  }, [portrait]);
  const chart = portrait.chart;
  const labels = chart?.kind === "ruler" ? [chart.from, chart.to]
    : chart?.kind === "columns" ? chart.labels ?? [] : [];
  return <canvas ref={ref} width={1080} height={1350} role="img"
    aria-label={[portrait.heading, ...portrait.award, ...portrait.tiles.map(tile => tile.label), portrait.measure, ...labels, portrait.scope, portrait.through, portrait.partial].join(" ")}
    className={className} />;
}

export async function downloadYear(portrait: Portrait) {
  await document.fonts.ready;
  const canvas = document.createElement("canvas");
  canvas.width = 1080;
  canvas.height = 1350;
  // Resolve theme tokens on a connected, private drawing surface.
  canvas.hidden = true;
  document.body.append(canvas);
  try {
    paint(canvas, portrait);
    const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/png"));
    if (!blob) throw new Error("png");
    const link = document.createElement("a");
    link.href = URL.createObjectURL(blob);
    link.download = "Delegatus.png";
    try { link.click(); } finally { setTimeout(() => URL.revokeObjectURL(link.href), 1000); }
  } finally { canvas.remove(); }
}
