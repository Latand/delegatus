"use client";

import { ArrowLeft, ArrowRight, Download, RotateCw, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { Year } from "@/lib/activity/year";
import { useLocale } from "@/lib/i18n";
import { EngineMark } from "../EngineMark";
import { StageGlyph } from "../kanban/StageGlyph";
import { MarkPatterns } from "./marks";
import { type Beat, yearStory } from "./yearStory";
import { downloadYear, YearChart, YearPortrait } from "./YearChart";

const button = "inline-flex min-h-11 min-w-11 items-center justify-center gap-2 rounded-control px-3 text-body font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent";
const card = "m-auto w-full h-full max-h-[clamp(480px,calc(125vw-30px),650px)] rounded-surface border border-border bg-card";
const primary = button + " bg-brand text-on-brand hover:opacity-90";
const quiet = button + " text-primary hover:bg-sunken";

function Fact({ beat }: { beat: Beat }) {
  const { line, hero } = beat;
  const start = line.lastIndexOf(hero);
  const large = "font-mono font-bold text-primary leading-tight tracking-tight tabular-nums";
  return (
    <div className="text-[clamp(17px,3vw,26px)] leading-snug text-secondary text-balance">
      {beat.full && <span className="sr-only">{beat.full}</span>}
      {beat.model && <span className="mb-3 block"><StageGlyph state="passed" model={beat.model} fallback="mark" badge={false} className="!w-14 !h-14" /></span>}
      {beat.kind === "derby" ? <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2 mx-auto max-w-[560px]">
        {line.split(/((?:Claude|Codex) [^%]+%)/).filter(Boolean).map(part => {
          if (!part.endsWith("%")) return <span key={part}>{part}</span>;
          const [name, percent] = part.split(" ");
          return <div key={name}>
            <span className="inline-flex items-center gap-1"><EngineMark engine={name.toLowerCase()} size={24} />{name}</span>
            <strong className={large + " block text-[clamp(21px,6.6vw,48px)]"}>{percent}</strong>
          </div>;
        })}
      </div> : <div aria-hidden={beat.full ? true : undefined}>
        {line.slice(0, start).replace(/ · $/, "")}
        <strong className={large + (hero.length > 12 ? " text-[clamp(22px,6.1vw,48px)]" : " text-[clamp(26px,8vw,68px)]") + " block my-1 break-words"}>{hero}</strong>
        {line.slice(start + hero.length).replace(/^ · /, "")}
      </div>}
    </div>
  );
}

function close() {
  window.location.assign("/");
}

export function YearDeck() {
  const { t, locale } = useLocale();
  const [year, setYear] = useState<Year | null>(null);
  const [failed, setFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const [index, setIndex] = useState(0);
  const [pngFailed, setPngFailed] = useState(false);
  const touch = useRef<{ x: number; y: number } | null>(null);
  const story = useMemo(() => year && yearStory(year, locale, t), [year, locale, t]);
  const last = story?.cards.length ?? 0;
  const beat = story?.cards[index];
  const portrait = story?.portrait;
  const final = !!last && index === last;
  const step = (delta: number) => setIndex(i => Math.max(0, Math.min(last, i + delta)));
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    // A strict-mode probe can unmount before this request starts.
    queueMicrotask(async () => {
      if (signal.aborted) return;
      try {
        const response = await fetch("/api/activity/year", { signal, cache: "no-store" });
        if (!response.ok) throw new Error();
        const result: Year = await response.json();
        if (!signal.aborted) setYear(result);
      } catch {
        if (!signal.aborted) setFailed(true);
      }
    });
    return () => controller.abort();
  }, [retry]);
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      if (e.key === "Escape") close();
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        setIndex(i => Math.max(0, Math.min(last, i + (e.key === "ArrowRight" ? 1 : -1))));
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [last]);

  const partial = beat?.partial || (!last && (year?.partial || year?.fleet?.partial || year?.usage?.partial));
  // An excluded source cannot confirm that nothing was counted.
  const empty = year?.partial || year?.fleet?.total || year?.usage?.hasRequests || year?.usage?.total
    ? "year.small" : "activity.tokens.coverage.none";
  const label = failed ? t("activity.failed") : year ? t(empty) : t("common.loadingCap");
  return <main data-year="" className="grid h-dvh grid-rows-[auto_minmax(0,1fr)_auto] bg-board text-primary pl-[max(12px,env(safe-area-inset-left))] pr-[max(12px,env(safe-area-inset-right))] pt-[max(8px,env(safe-area-inset-top))] pb-[max(8px,env(safe-area-inset-bottom))]">
    <MarkPatterns />
    <header className="mx-auto w-full max-w-[760px] pb-3">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-body">{final ? "" : portrait?.heading ?? t("year.title")}</span>
        {!!last && <span className="ml-auto font-mono text-body text-secondary">{index + 1} / {last + 1}</span>}
        <button type="button" className={quiet} onClick={close} aria-label={t("common.close")}><X size={20} /></button>
      </div>
      {!!last && <div aria-hidden className="flex gap-1">
        {Array.from({ length: last + 1 }, (_, i) => <span key={i} className={`h-1 flex-1 ${i <= index ? "bg-accent" : "bg-border"}`} />)}
      </div>}
    </header>
    <div key={index} data-year-step={beat?.kind ?? (final ? "portrait" : failed ? "failed" : year ? "empty" : "loading")}
      className="flex flex-col overflow-y-auto overscroll-contain touch-pan-y touch-pinch-zoom text-center"
      onTouchStart={e => { const p = e.touches[0]!; touch.current = e.touches.length === 1 ? { x: p.clientX, y: p.clientY } : null; }}
      onTouchCancel={() => { touch.current = null; }}
      onTouchEnd={e => {
        if (!touch.current) return;
        const p = e.changedTouches[0]!, dx = p.clientX - touch.current.x;
        if (Math.abs(dx) >= 48 && Math.abs(dx) > Math.abs(p.clientY - touch.current.y) * 1.5) step(dx < 0 ? 1 : -1);
        touch.current = null;
      }}>
      {final && portrait ? <YearPortrait portrait={portrait} className={card + " max-w-[520px] object-contain"} /> :
        <article className={card + " flex flex-col justify-between min-h-min max-w-[760px] px-4 sm:px-10 py-[clamp(16px,3dvh,32px)]" + (beat ? "" : " !h-auto")}>
          {beat ? <>
            <h1 className="text-balance text-[clamp(22px,4vw,36px)] leading-tight font-bold">{beat.title}</h1>
            <div className="my-auto py-3"><Fact beat={beat} /></div>
            <figure className="m-auto w-full max-w-[560px]">
              <YearChart chart={beat.chart} />
              {beat.caption && <figcaption className="mt-2 text-body font-medium tabular-nums text-balance">{beat.caption}</figcaption>}
            </figure>
          </> : <h1 className="text-balance text-xl font-semibold">{label}</h1>}
          {portrait && <div className="mt-[clamp(12px,2.5dvh,26px)] flex flex-wrap items-center justify-center gap-x-4 gap-y-1 text-body text-secondary">
            <span>{portrait.scope}</span><span>{portrait.through}</span>
            {partial && <span className="inline-flex items-center gap-1.5"><i className="h-2 w-2 rounded-full bg-warning" />{t("year.partial")}</span>}
          </div>}
        </article>}
    </div>
    <footer className="mx-auto flex flex-wrap justify-between max-w-[760px] w-full pt-3 gap-y-1">
      <span className="sr-only" role="status">{last ? `${index + 1} / ${last + 1} · ${beat?.title ?? portrait?.heading}` : label}</span>
      {final && pngFailed && <p role="alert" className="w-full text-right text-body">{t("year.pngFailed")}</p>}
      {!!last && <button className={quiet + " disabled:invisible"} disabled={!index} onClick={() => step(-1)}><ArrowLeft size={18} />{t("headerMenu.back")}</button>}
      {failed && <button className={primary + " mx-auto"} onClick={() => { setFailed(false); setRetry(r => r + 1); }}>{t("activity.retry")}</button>}
      {beat && <button className={primary} onClick={() => step(1)}>{t("onboarding.walk.next")}<ArrowRight size={18} /></button>}
      {final && portrait && <button className={primary} onClick={async () => {
        try { await downloadYear(portrait); setPngFailed(false); } catch { setPngFailed(true); }
      }}>{pngFailed ? <RotateCw size={18} /> : <Download size={18} />}{t(pngFailed ? "year.retryDownload" : "year.download")}</button>}
    </footer>
  </main>;
}
