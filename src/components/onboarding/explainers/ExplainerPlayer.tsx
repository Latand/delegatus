"use client";

import { ChevronLeft, ChevronRight, Pause, Play, RotateCcw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";

import { useLocale } from "@/lib/i18n";

import { LEGATUS_MOVEMENT, legatusScene } from "./legatusShow";
import { ORCHESTRATOR_MOVEMENT, orchestratorScene } from "./orchestratorShow";
import type { Layout, Scene, StageContext } from "./scene";
import { Stage } from "./Stage";
import { showWords, type ShowWord } from "./words";

/*
 * The player of both shows (design §9). Caption and controls stand over the
 * stage on a wide step; caption, stage, position and controls are stacked on a
 * narrow one. The position is the film's segmented line, one segment per
 * slide, the current one filling while the show plays by itself. A show plays
 * once by itself and is then paged by hand: Back and Next, the segments, the
 * arrow keys with Home and End, a swipe on touch. It stops at its last slide
 * and at the first press, and waits while hovered, focused or hidden. Under
 * reduced motion nothing plays and every slide shows its final picture.
 */

export type Show = "orchestrator" | "legatus";

const SHOWS: Record<Show, { slides: number; scene: (slide: number, ctx: StageContext) => Scene; wideHeight: number }> = {
  orchestrator: { slides: ORCHESTRATOR_MOVEMENT.length, scene: orchestratorScene, wideHeight: 232 },
  legatus: { slides: LEGATUS_MOVEMENT.length, scene: legatusScene, wideHeight: 256 },
};

/** How long a slide stays after its movement while the show plays by itself. */
export const HOLD_MS = 3000;
const WIDE_FROM = 600;
const NARROW_STAGE = 334;

const REDUCED = "(prefers-reduced-motion: reduce)";
/* A document that cannot animate reads as reduced: every slide is then whole at once. */
const reduced = () => typeof window.matchMedia !== "function" || typeof document.documentElement.animate !== "function" || window.matchMedia(REDUCED).matches;
function onReducedChange(changed: () => void) {
  const query = typeof window.matchMedia === "function" ? window.matchMedia(REDUCED) : null;
  query?.addEventListener?.("change", changed);
  return () => query?.removeEventListener?.("change", changed);
}

export function ExplainerPlayer({ show, autoplay, onAutoplayed }: {
  show: Show;
  /** "view": plays once when 60 % of it is in view; "now": plays at once (the person opened it); "off": waits for Play. */
  autoplay: "view" | "now" | "off";
  /** The show has had its one start by itself, or the person paged it first. */
  onAutoplayed?: () => void;
}) {
  const { locale, t } = useLocale();
  const L = useMemo(() => showWords(locale, t), [locale, t]);
  const motion = !useSyncExternalStore(onReducedChange, reduced, () => true);
  const total = SHOWS[show].slides;
  const root = useRef<HTMLElement>(null);
  const nextRef = useRef<HTMLButtonElement>(null);
  const [width, setWidth] = useState(0);
  const [slide, setSlide] = useState(1);
  const [playing, setPlaying] = useState(false);
  const [settled, setSettled] = useState<string | null>(null);
  /* Each start from slide 1 is a new take: its first slide is drawn from an empty stage. */
  const [take, setTake] = useState(0);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [hidden, setHidden] = useState(false);
  const held = hovered || focused || hidden;
  /* The slide Play was pressed on after its movement had ended: only its hold is left to fill. */
  const [resumed, setResumed] = useState<string | null>(null);
  /* Reduced motion switched on ends the show where it is; switching it off again does not resume it. */
  if (playing && !motion) setPlaying(false);

  /* Before the first paint, so the stage takes its height at once and moves nothing under it. */
  useLayoutEffect(() => {
    const node = root.current!;
    const measure = () => setWidth(Math.floor(node.getBoundingClientRect().width));
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const layout: Layout = width >= WIDE_FROM ? "wide" : "narrow";
  const wide = layout === "wide";
  const stageWidth = wide ? width : NARROW_STAGE;
  /* A phone under 390 px gets the narrow stage whole, a little smaller. */
  const scale = wide ? 1 : Math.min(1, width / NARROW_STAGE);
  const move = `${show}-${slide}-${take}`;
  const slideKey = `${move}-${layout}-${stageWidth}`;
  /* The one embedded file: two crops of the shared 02-tasks diagram in the shown language (design §7.2). */
  const image = `/brand/schemes/${locale}/02-tasks.svg`;
  const [scene, before] = useMemo((): [Scene | null, Scene | null] => {
    if (!width) return [null, null];
    const ctx: StageContext = { L, layout, W: stageWidth, image };
    const draw = SHOWS[show].scene;
    return [draw(slide, ctx), slide > 1 ? draw(slide - 1, ctx) : null];
  }, [show, slide, L, layout, stageWidth, width, image]);
  /* It loads when slide 3 is first drawn, so slide 4 finds it in the cache; under reduced motion when slide 4 is shown. */
  const loaded = useRef<string | null>(null);
  useEffect(() => {
    if (show !== "orchestrator" || loaded.current === image || slide < (motion ? 3 : 4) || typeof Image === "undefined") return;
    loaded.current = image;
    new Image().src = image;
  }, [show, slide, motion, image]);

  /* One start by itself per player, and none once the person has paged it. */
  const started = useRef(false);
  const spend = useCallback(() => {
    if (started.current) return false;
    started.current = true;
    onAutoplayed?.();
    return true;
  }, [onAutoplayed]);
  const playFromStart = useCallback(() => {
    setSlide(1);
    setTake((value) => value + 1);
    setPlaying(true);
  }, []);
  /* The view is measured on the drawn stage: the space kept for it is shorter than the phone's, and 60 % of that can
     show while most of the stage is below the fold. */
  const drawn = width > 0;
  useLayoutEffect(() => {
    if (autoplay === "off" || !motion || started.current || (autoplay === "view" && !drawn)) return;
    const node = root.current!;
    let inView = autoplay === "now";
    const start = () => { if (inView && document.visibilityState !== "hidden" && spend()) playFromStart(); };
    document.addEventListener("visibilitychange", start);
    const observer = autoplay === "view" && typeof IntersectionObserver !== "undefined"
      ? new IntersectionObserver((entries) => { inView = (entries.at(-1)?.intersectionRatio ?? 0) >= 0.6; start(); }, { threshold: [0.6] })
      : null;
    observer?.observe(node);
    start();
    return () => {
      document.removeEventListener("visibilitychange", start);
      observer?.disconnect();
    };
  }, [autoplay, motion, drawn, spend, playFromStart]);

  useEffect(() => {
    const visibility = () => setHidden(document.visibilityState === "hidden");
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  useEffect(() => {
    if (!playing || held || settled !== slideKey || slide >= total) return;
    const timer = setTimeout(() => setSlide((value) => Math.min(total, value + 1)), HOLD_MS);
    return () => clearTimeout(timer);
  }, [playing, held, settled, slideKey, slide, total]);

  const lastSlide = slide >= total;
  /* Playing by itself ends once the last slide has drawn. */
  const running = playing && motion && !(lastSlide && settled === slideKey);
  /* Pause / Play leaves on the last slide and under reduced motion. Focus that stood on it goes to the control that
     stays, so the keys keep working. The button is already gone in the effect, so its own focus and blur tell; a blur
     of the whole window leaves it the document's focused element. */
  const hasToggle = motion && (running || !lastSlide);
  const toggleFocused = useRef(false);
  useLayoutEffect(() => {
    if (hasToggle || !toggleFocused.current) return;
    toggleFocused.current = false;
    nextRef.current?.focus();
  }, [hasToggle]);

  /* Until a start or a page the show rests on slide 1, drawn whole (design §9.3). */
  const rested = useRef(true);
  const page = (target: number) => {
    const to = Math.min(total, Math.max(1, target));
    if (to !== slide) rested.current = false;
    spend();
    setPlaying(false);
    setSlide(to);
  };
  /* Play is the person's own word: the pointer and the focus that pressed it hold nothing until they leave and return. */
  const release = () => { setHovered(false); setFocused(false); };
  const toggle = () => {
    spend();
    if (running) { setPlaying(false); return; }
    release();
    /* Play on the resting slide 1 plays its movement too. */
    if (rested.current && take === 0) { playFromStart(); return; }
    setResumed(settled === slideKey ? slideKey : null);
    setPlaying(true);
  };
  const again = () => {
    spend();
    if (!motion) { setSlide(1); return; }
    release();
    playFromStart();
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const targets: Partial<Record<string, number>> = { ArrowLeft: slide - 1, ArrowRight: slide + 1, Home: 1, End: total };
    const target = targets[event.key];
    if (target === undefined) return;
    event.preventDefault();
    page(target);
  };
  /* A horizontal swipe on the stage pages; it locks to an axis after 10 px, so the sheet still scrolls. */
  const swipe = useRef<{ x: number; y: number; axis: "x" | "y" | null } | null>(null);
  const onPointerDown = (event: PointerEvent) => { swipe.current = event.pointerType === "mouse" ? null : { x: event.clientX, y: event.clientY, axis: null }; };
  const onPointerMove = (event: PointerEvent) => {
    const at = swipe.current;
    if (!at || at.axis) return;
    const dx = event.clientX - at.x, dy = event.clientY - at.y;
    if (Math.hypot(dx, dy) >= 10) at.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
  };
  const onPointerUp = (event: PointerEvent) => {
    const at = swipe.current;
    swipe.current = null;
    if (at?.axis !== "x" || Math.abs(event.clientX - at.x) < 40) return;
    page(event.clientX < at.x ? slide + 1 : slide - 1);
  };

  const button = "flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-secondary hover:bg-well hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40 aria-disabled:opacity-40 aria-disabled:hover:bg-transparent pointer-coarse:h-11 pointer-coarse:w-11";
  const controls = (
    <div data-xp-controls="" className={`flex items-center ${wide ? "gap-0.5" : "justify-between gap-1"}`}>
      {hasToggle ? (
        <button type="button" data-xp-toggle={running ? "pause" : "play"} className={button} aria-label={L.w(running ? "pause" : "play")} onClick={toggle}
          onFocus={() => { toggleFocused.current = true; }} onBlur={(event) => { toggleFocused.current = document.activeElement === event.currentTarget; }}>
          {running ? <Pause aria-hidden className="h-4 w-4" /> : <Play aria-hidden className="h-4 w-4" />}
        </button>
      ) : null}
      {/* aria-disabled keeps the focus, and with it the arrow keys, on slide 1. */}
      <button type="button" data-xp-back="" className={button} aria-label={L.w("back")} aria-disabled={slide <= 1 || undefined} onClick={() => page(slide - 1)}>
        <ChevronLeft aria-hidden className="h-4 w-4" />
      </button>
      <button ref={nextRef} type="button" data-xp-next="" className={button} aria-label={L.w(lastSlide ? "again" : "next")} onClick={() => (lastSlide ? again() : page(slide + 1))}>
        {lastSlide ? <RotateCcw aria-hidden className="h-4 w-4" /> : <ChevronRight aria-hidden className="h-4 w-4" />}
      </button>
    </div>
  );

  /* The film's segmented line. Wide: each segment is a button with a 24 px target. Segments ahead take the muted
     text tone, which keeps 3:1 against the band in both themes. */
  const fill = (resumed === slideKey ? 0 : scene?.dur ?? 0) + HOLD_MS;
  const segments = (
    <div data-xp-segments="" aria-hidden={wide ? undefined : true} className={`mx-auto flex max-w-full items-center gap-1 ${wide ? "-mb-2 -mt-2" : ""}`} style={{ width: stageWidth * scale }}>
      {Array.from({ length: total }, (_, i) => {
        const n = i + 1;
        const line = (
          <span className="relative block h-[3px] w-full overflow-hidden rounded-full bg-muted">
            {n < slide ? <span className="absolute inset-0 bg-accent" /> : null}
            {n === slide ? (
              <span key={`${slideKey}-${running}`} data-xp-fill="" className={`absolute inset-0 origin-left bg-accent ${running ? "xp-fill" : ""}`}
                style={running ? { animationDuration: `${fill}ms`, animationPlayState: held ? "paused" : "running" } : undefined} />
            ) : null}
          </span>
        );
        return wide ? (
          <button key={n} type="button" data-xp-segment={n} aria-label={L.w("goto", { n })} aria-current={n === slide ? "step" : undefined}
            className="flex h-6 min-w-0 flex-1 items-center rounded-control focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40"
            onClick={() => page(n)}>
            {line}
          </button>
        ) : <span key={n} data-xp-segment={n} className="flex h-3 min-w-0 flex-1 items-center">{line}</span>;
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
      aria-label={L.w(`${show}.title`)}
      className="flex min-w-0 flex-1 flex-col gap-2"
      onKeyDown={onKeyDown}
      /* Hover holds the show for a mouse only: a touch has no hover, and its tap ends where it began. */
      onPointerEnter={(event) => { if (event.pointerType === "mouse") setHovered(true); }}
      onPointerLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}
    >
      <div role="group" aria-roledescription={L.w("slide")} aria-label={L.w("of", { n: slide, total })} className={wide ? "flex items-center gap-3" : "flex flex-col gap-2"}>
        {/* Silent while the show plays by itself; a page turned by hand is read. */}
        <p data-xp-caption="" aria-live={running ? "off" : "polite"} className={`min-w-0 flex-1 text-title font-semibold leading-[20px] text-primary ${wide ? "" : "min-h-[40px]"}`}>
          {L.w(`${show}.${slide}` as ShowWord)}
          <span className="sr-only"> {L.w(`${show}.${slide}.sr` as ShowWord)}</span>
        </p>
        {wide ? controls : null}
      </div>
      {scene ? (
        <div data-xp-swipe="" className="touch-pan-y" onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={onPointerUp} onPointerCancel={() => { swipe.current = null; }}>
          <Stage scene={scene} before={before} width={stageWidth} scale={scale} motion={motion} rest={take === 0} move={move} slideKey={slideKey} onSettled={setSettled} />
        </div>
      ) : <div style={{ height: SHOWS[show].wideHeight }} />}
      {segments}
      {wide ? null : controls}
    </section>
  );
}
