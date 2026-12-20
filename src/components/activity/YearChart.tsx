import { useEffect, useRef } from "react";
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
    const w = Math.min(54, step * (values.length > 40 ? .84 : .7));
    const max = Math.max(...values.map((v, i) => v + (upper?.[i] ?? 0)));
    values.forEach((v, i) => {
      const x = step * (i + .5) - w / 2;
      const base = height * v / max, top = height * (upper?.[i] ?? 0) / max;
      if (!base && !top) bar(x, height - 12, w, 12, "unread");
      bar(x, height - base, w, base, i === highlight ? violet : teal);
      bar(x, height - base - top, w, top, violet);
      if (i === highlight) bar(Math.max(0, Math.min(width - 12, x + w / 2 - 6)), -18, 12, 8, violet);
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
    for (let i = 0; i <= 40; i++) {
      const h = i % 40 === 0 ? 116 : i % 5 === 0 ? 62 : 24;
      bar(i * (width - 4) / 40, (height - h) / 2, 4, h, h === 116 ? violet : teal);
    }
  } else if (chart.kind === "split" || chart.kind === "bar") {
    const split = chart.kind === "split";
    bar(0, 65, width, 50, split ? "--color-codex-mark" : track);
    bar(0, 65, width * chart.fraction, 50, split ? "--color-claude-mark" : violet);
  }
  return bars;
}

export function YearChart({ chart }: { chart: Chart }) {
  const { t } = useLocale();
  const arc = chart.kind === "arc";
  if (arc || chart.kind === "ring") return (
    <svg aria-hidden className="w-full h-[clamp(112px,23dvh,220px)]" viewBox={arc ? "0 0 220 124" : "0 0 220 220"}>
      {[1, chart.fraction].map((share, i) => <circle key={i} cx="110" cy="110" r="95" pathLength="1" fill="none"
        transform={`rotate(${arc ? 180 : -90} 110 110)`} strokeWidth="26" strokeDasharray={`${share * (arc ? .5 : 1)} 1`}
        stroke={i ? "var(--mark-you)" : "var(--mark-track)"} />)}
    </svg>
  );
  const narrow = chart.kind === "bar" || chart.kind === "split";
  return <div className="w-full">
    <svg aria-hidden className="w-full" viewBox={narrow ? "0 50 600 80" : "-1 -20 602 202"}>
      {geometry(chart).map(({ color, ...rect }, i) => <rect key={i} {...rect} fill={color === "unread" ? "url(#activity-hatch-unread)" : `var(${color})`} />)}
    </svg>
    {chart.kind === "columns" && chart.labels && <div aria-hidden className="mt-2 flex text-ui font-mono text-secondary">
      {chart.labels.map((label, i) => <span className="flex-1" key={i}>{label}</span>)}
    </div>}
    {chart.kind === "columns" && chart.upper && <div className="mt-3 flex flex-wrap justify-center gap-x-4 text-body">
      {[t("year.input"), t("activity.tokens.kind.output")].map((label, i) =>
        <span key={label}><i className="inline-block w-3 h-3 mr-1" style={{ background: i ? "var(--mark-you)" : "var(--mark-supervised)" }} />{label}</span>)}
    </div>}
  </div>;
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
  line(portrait.heading, 92, 54);
  const { award, chart, tiles } = portrait;
  if (award.length) {
    line(award[0]!, 210, 41, secondary);
    line(award[1]!, 296, 92, "--color-accent", 750);
    line(award[2]!, 390, 40);
  }
  if (chart) {
    ctx.save();
    ctx.translate(90, award.length ? 462 : 225);
    ctx.scale(1.5, 1.5);
    for (const rect of geometry(chart)) {
      if (rect.color === "unread") continue;
      ctx.fillStyle = ink(rect.color);
      ctx.fillRect(rect.x, rect.y, rect.width, rect.height);
    }
    ctx.restore();
  }
  tiles.forEach(({ text }, i) => {
    const gap = award.length ? 100 : 148;
    const y = (award.length ? 934 : 816) + (i - (tiles.length - 1) / 2) * gap;
    line(text, y, text.length <= 32 ? 58 : 44);
  });
  line(portrait.scope, 1165, 42, secondary);
  line(portrait.through, 1222, 42, secondary);
  if (portrait.partial) {
    line(portrait.partial, 1290, 42, secondary);
    ctx.beginPath();
    ctx.fillStyle = ink("--color-warning");
    ctx.arc(510 - Math.min(500, ctx.measureText(portrait.partial).width / 2), 1290, 10, 0, 2 * Math.PI);
    ctx.fill();
  }
}

export function YearPortrait({ portrait }: { portrait: Portrait }) {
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
  return <canvas ref={ref} width={1080} height={1350} role="img"
    aria-label={[portrait.heading, ...portrait.award, ...portrait.tiles.map(tile => tile.label), portrait.scope, portrait.through, portrait.partial].join(" ")}
    className="block mx-auto rounded-surface border border-border w-full max-w-[clamp(280px,calc(80dvh-120px),520px)]" />;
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
