"use client";

/*
 * The player (design §9): one component for both shows. Caption and controls
 * over the stage on a wide step, caption / stage / position / controls
 * stacked on a narrow one. The position is the film's segmented line, one
 * segment per slide, the current one filling while the show plays by itself.
 * Back and Next, Pause while it plays by itself, Play again on the last slide,
 * arrow keys and Home/End, swipe on touch. Autoplay stops at the last slide
 * and at the first interaction, holds while hovered, focused or hidden. Under
 * reduced motion nothing plays and every slide shows its final picture.
 */

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from "lucide-react";

import type { Locale } from "@/lib/i18n";

import { Stage } from "./engine";
import { sceneFor, type Layout } from "./scenes";
import { SLIDES, words, type Show } from "./strings";

const HOLD_MS = 3000;
const WIDE_FROM = 600;
const NARROW_STAGE = 334;

export type PlayerApi = { go: (slide: number) => void; play: () => void; pause: () => void };

/** The one embedded file: two crops of the shared 02-tasks diagram, an SVG, in the shown language (design §7.2). */
export const schemeImage = (lang: Locale) => `/brand/schemes/${lang === "uk" ? "uk" : "en"}/02-tasks.svg`;

export function Player({ show, lang, motion, film, autoplay, initialSlide = 1, register }: {
  show: Show; lang: Locale; motion: boolean;
  /** The film's dark screen in both themes (design §8.1); false: the stage follows the page (question 1, option 2). */
  film: boolean;
  /** "view": starts once when 60% of it is in view (Show A); "now": starts at once (Show B, opened by the person); "off". */
  autoplay: "view" | "now" | "off";
  initialSlide?: number;
  register?: (api: PlayerApi) => void;
}) {
  const L = useMemo(() => words(lang), [lang]);
  const total = SLIDES[show];
  const root = useRef<HTMLElement>(null);
  const [width, setWidth] = useState(0);
  const [index, setIndex] = useState(Math.min(total, Math.max(1, initialSlide)) - 1);
  const [playing, setPlaying] = useState(false);
  const [manual, setManual] = useState(false);
  const [settled, setSettled] = useState<string | null>(null);
  const [held, setHeld] = useState(false);
  /* Each start from slide 1 is a new take: its first slide plays from an empty stage. */
  const [take, setTake] = useState(0);
  const started = useRef(false);
  const [begun, setBegun] = useState(false);

  useEffect(() => {
    const node = root.current!;
    const observer = new ResizeObserver(() => setWidth(Math.floor(node.getBoundingClientRect().width)));
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const layout: Layout = width >= WIDE_FROM ? "wide" : "narrow";
  const stageW = layout === "wide" ? width : Math.min(NARROW_STAGE, width);
  const slide = index + 1;
  const slideKey = `${show}-${slide}-${layout}-${stageW}-${take}`;
  const image = schemeImage(lang);
  const scene = useMemo(() => (width ? sceneFor(show, slide, { L, layout, W: stageW, image }) : null), [show, slide, L, layout, stageW, width, image]);
  /* The file loads when the player first draws A3, so A4 finds it in the cache; under reduced motion when A4 is shown. */
  const loaded = useRef(false);
  useEffect(() => {
    if (show !== "a" || loaded.current || slide < (motion ? 3 : 4)) return;
    loaded.current = true;
    const img = new Image();
    img.src = image;
  }, [show, slide, motion, image]);

  /* Autoplay: once per mount, never under reduced motion. */
  const start = useCallback(() => {
    if (started.current || !motion) return;
    started.current = true;
    setBegun(true);
    setIndex(0);
    setTake((value) => value + 1);
    setPlaying(true);
  }, [motion]);
  useEffect(() => {
    if (autoplay === "off" || !motion) return;
    if (autoplay === "now") { start(); return; }
    const node = root.current!;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.intersectionRatio >= 0.6) && document.visibilityState === "visible") start();
    }, { threshold: [0.6] });
    observer.observe(node);
    return () => observer.disconnect();
  }, [autoplay, motion, start]);
  useEffect(() => {
    const visibility = () => setHeld(document.visibilityState !== "visible");
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!playing || held || settled !== slideKey || slide >= total) return;
    const timer = setTimeout(() => setIndex((value) => Math.min(total - 1, value + 1)), HOLD_MS);
    return () => clearTimeout(timer);
  }, [playing, held, settled, slideKey, slide, total]);

  /* Playing by itself ends once the last slide has drawn. */
  const running = playing && !(slide >= total && settled === slideKey);
  const interact = () => { setPlaying(false); setManual(true); };
  const go = useCallback((target: number) => setIndex(Math.min(total, Math.max(1, target)) - 1), [total]);
  useEffect(() => {
    register?.({ go: (n) => { setPlaying(false); go(n); }, play: () => { started.current = false; start(); }, pause: () => setPlaying(false) });
  }, [register, go, start]);
  const onSettled = useCallback((key: string) => setSettled(key), []);

  const back = () => { interact(); go(slide - 1); };
  /* Play again: from slide 1 on an empty stage, playing by itself. */
  const next = () => {
    if (slide >= total) { setManual(true); setIndex(0); setTake((value) => value + 1); setPlaying(motion); return; }
    interact();
    go(slide + 1);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    const keys: Record<string, () => void> = { ArrowLeft: back, ArrowRight: next, Home: () => { interact(); go(1); }, End: () => { interact(); go(total); } };
    const action = keys[event.key];
    if (!action) return;
    event.preventDefault();
    action();
  };
  /* A horizontal swipe on the stage pages; it locks to an axis after 10 px, so the sheet still scrolls. */
  const swipe = useRef<{ x: number; y: number; axis: "x" | "y" | null } | null>(null);
  const onPointerDown = (event: PointerEvent) => { if (event.pointerType !== "mouse") swipe.current = { x: event.clientX, y: event.clientY, axis: null }; };
  const onPointerMove = (event: PointerEvent) => {
    const at = swipe.current;
    if (!at || at.axis) return;
    const dx = event.clientX - at.x, dy = event.clientY - at.y;
    if (Math.hypot(dx, dy) >= 10) at.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
  };
  const onPointerUp = (event: PointerEvent) => {
    const at = swipe.current;
    swipe.current = null;
    if (!at || at.axis !== "x") return;
    const dx = event.clientX - at.x;
    if (Math.abs(dx) < 40) return;
    if (dx < 0) next(); else back();
  };

  const wide = layout === "wide";
  const button = "flex shrink-0 items-center justify-center rounded-control text-secondary hover:bg-well hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 disabled:opacity-40 disabled:hover:bg-transparent h-8 w-8 pointer-coarse:h-11 pointer-coarse:w-11";
  const caption = L.w(`${show}.${slide}` as never);
  const lastSlide = slide >= total;
  const controls = (
    <div data-xp-controls="" className={`flex items-center ${wide ? "gap-0.5" : "justify-between gap-1"}`} onKeyDown={onKeyDown}>
      {running ? (
        <button type="button" data-xp-pause="" className={button} aria-label={L.w("pause")} onClick={() => { setPlaying(false); setManual(true); }}>
          <Pause aria-hidden className="h-4 w-4" />
        </button>
      ) : begun && !lastSlide && motion ? (
        <button type="button" data-xp-play="" className={button} aria-label={L.w("play")} onClick={() => { setManual(false); setPlaying(true); }}>
          <Play aria-hidden className="h-4 w-4" />
        </button>
      ) : null}
      <button type="button" data-xp-back="" className={button} aria-label={L.w("back")} disabled={slide <= 1} onClick={back}>
        <ChevronLeft aria-hidden className="h-4 w-4" />
      </button>
      <button type="button" data-xp-next="" className={button} aria-label={lastSlide ? L.w("again") : L.w("next")} onClick={next}>
        {lastSlide ? <RotateCcw aria-hidden className="h-4 w-4" /> : <ChevronRight aria-hidden className="h-4 w-4" />}
      </button>
    </div>
  );

  /* The film's segmented line: passed segments in the accent; the current one fills over movement and hold while
     the show plays by itself (at once under reduced motion). Wide: each segment is a button with a 24 px target.
     Segments ahead take the muted text tone, which keeps 3:1 against the band in both themes. */
  const fill = scene ? scene.dur + HOLD_MS : 0;
  const segments = (
    <div data-xp-segments="" aria-hidden={wide ? undefined : true} className="flex w-full items-center gap-1" style={{ width: stageW }}>
      {Array.from({ length: total }, (_, i) => {
        const state = i < index ? "passed" : i === index ? "current" : "ahead";
        const bar = (
          <span className="relative block h-[3px] w-full overflow-hidden rounded-full bg-muted">
            {state === "passed" ? <span className="absolute inset-0 bg-accent" /> : null}
            {state === "current" ? (
              <span key={`${slideKey}-${running}`} data-xp-fill="" className={`absolute inset-0 origin-left bg-accent ${running && motion ? "xp-fill" : ""}`}
                style={running && motion ? { animationDuration: `${fill}ms`, animationPlayState: held ? "paused" : "running" } : undefined} />
            ) : null}
          </span>
        );
        return wide ? (
          <button key={i} type="button" data-xp-segment={i + 1} aria-label={L.w("goto", { n: i + 1 })} aria-current={i === index ? "step" : undefined}
            className="flex h-6 min-w-0 flex-1 items-center rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={() => { interact(); go(i + 1); }}>
            {bar}
          </button>
        ) : <span key={i} data-xp-segment={i + 1} className="flex h-3 min-w-0 flex-1 items-center">{bar}</span>;
      })}
    </div>
  );

  return (
    <section
      ref={root}
      data-xp-player={show}
      data-xp-slide={slide}
      data-xp-layout={layout}
      data-xp-playing={running ? "" : undefined}
      data-xp-held={held ? "" : undefined}
      data-xp-settled={settled === slideKey ? "" : undefined}
      aria-roledescription={L.w("slideshow")}
      aria-label={L.w(`${show}.title` as never)}
      className="flex min-w-0 flex-col gap-2"
      /* Hover holds the show for a mouse only: a touch has no hover, and its tap ends where it began. */
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setHeld(true); }}
      onPointerLeave={(event) => { if (event.pointerType === "mouse") setHeld(document.visibilityState !== "visible"); }}
      onFocus={() => setHeld(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node)) setHeld(false); }}
    >
      <div role="group" aria-roledescription={L.w("slide")} aria-label={L.w("of", { n: slide, total })} className={wide ? "flex items-start gap-3" : "flex flex-col gap-2"}>
        <p data-xp-caption="" aria-live={manual ? "polite" : "off"} className="min-h-[40px] min-w-0 flex-1 text-title font-semibold leading-[20px] text-primary">
          {caption}
          <span className="sr-only"> {L.w(`${show}.${slide}.sr` as never)}</span>
        </p>
        {wide ? controls : null}
      </div>
      {scene ? (
        <div onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { swipe.current = null; }} className="touch-pan-y">
          <Stage scene={scene} width={stageW} motion={motion} film={film} slideKey={slideKey} restart={take} onSettled={onSettled} />
        </div>
      ) : <div style={{ height: show === "a" ? 232 : 256 }} />}
      <div className="mx-auto">{segments}</div>
      {wide ? null : controls}
    </section>
  );
}
