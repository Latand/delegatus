"use client";

import { Maximize2 } from "lucide-react";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties, type ReactNode } from "react";

import { Lightbox } from "@/components/feed/Lightbox";
import { useLocale } from "@/lib/i18n";

import type { ComponentFailure } from "@/lib/visual/componentSpans";
import { VisualButton } from "./controls";
import { estimateDiagramSize } from "./diagramEstimate";
import { cachedDiagram, DiagramHost, diagramInputRefusal, diagramThemeKey, outgrown, readDiagramTheme, type DiagramOutcome } from "./diagramHost";
import { DiagramHostContext, sharedDiagramHost } from "./diagramScope";
import { drawingRoom, openingLeft, shownScale } from "./diagramView";
import { edgeFade, useScrollEdges } from "./scrollEdges";

/*
 * A `mermaid` block drawn as an inert image. The layout runs in the
 * conversation view's sandboxed render frame (see diagramHost.ts); this
 * component only asks for it when its row is near the visible area and shows
 * the reply as `<img src="blob:…">`, which a browser processes with no script,
 * no external reference and no interactivity.
 */

/* A theme change repaints a diagram through a new request: an image inherits nothing. */
const themeListeners = new Set<() => void>();
let themeWatch: (() => void) | null = null;
function subscribeTheme(listener: () => void): () => void {
  themeListeners.add(listener);
  if (!themeWatch) {
    const notify = () => { for (const each of themeListeners) each(); };
    const observer = new MutationObserver(notify);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", notify);
    themeWatch = () => { observer.disconnect(); media.removeEventListener("change", notify); };
  }
  return () => {
    themeListeners.delete(listener);
    if (!themeListeners.size) { themeWatch?.(); themeWatch = null; }
  };
}
const themeSnapshot = diagramThemeKey;

function scrollRoot(element: Element): Element | null {
  for (let at = element.parentElement; at; at = at.parentElement) {
    const overflow = getComputedStyle(at).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && at.scrollHeight > at.clientHeight) return at;
  }
  return null;
}

/** A queued row keeps this much over the estimate, and a drawing keeps the row's height while it is short of it by no more than twice as much: the text below a diagram stays where it was when the drawing lands. */
const SPARE = 26;
/** The line under a drawing that scrolls sideways. */
const HINT = 18;
/** How far a drawing fades out at an edge that hides more of it. */
const FADE = 24;
/** The card's own padding at a side. A drawing carries its margin with it, so it takes this too. */
const PAD = 12;
/** What the pane keeps clear beside a drawing that takes its free width. */
const BESIDE = 24;

/** Why a diagram the frame refused is shown as its source. */
function failureOf(reason: string): ComponentFailure {
  if (reason === "source_bytes" || reason === "source_lines" || reason === "node_size" || reason === "over_limit") return "too-large";
  if (reason === "type_refused") return "unsupported";
  if (reason === "source_names" || reason === "not_a_diagram" || reason === "parse_error") return "invalid";
  if (reason === "expired" || reason === "over_budget") return "slow";
  return "failed";
}

/* One header row in every state, so a diagram's controls never move when it is drawn. */
const HEAD = "tl-fig-head";

export function Diagram({ source, raw, failed }: { source: string; raw: ReactNode; failed: (cause: ComponentFailure) => ReactNode }) {
  const { t } = useLocale();
  const getHost = useContext(DiagramHostContext) ?? sharedDiagramHost;
  const themeKey = useSyncExternalStore(subscribeTheme, themeSnapshot, () => "");
  const box = useRef<HTMLElement | null>(null);
  const refused = useMemo(() => diagramInputRefusal(source), [source]);
  const [near, setNear] = useState(false);
  const [asked, setAsked] = useState(0);
  const [result, setResult] = useState<{ key: string; outcome: DiagramOutcome } | null>(null);
  const [asText, setAsText] = useState(false);
  const [expanded, setExpanded] = useState(false);
  /* The room in the card, and what the pane has free to the right of it. */
  const [{ room, free }, setPlace] = useState<{ room: number | null; free: number }>({ room: null, free: 0 });
  const guess = useMemo(() => estimateDiagramSize(source, room === null ? Infinity : drawingRoom(room)), [source, room]);
  const key = `${themeKey}\0${source}`;
  /* A diagram already drawn in this theme (a live row that settled, a row scrolled back) costs no second layout. */
  const cached = useMemo(() => (refused || !themeKey ? null : cachedDiagram(themeKey, source)), [refused, themeKey, source]);
  const outcome = result?.key === key ? result.outcome : cached;
  const drawn = outcome?.state === "drawn" ? outcome : null;
  const stale = drawn !== null && room !== null && outgrown(drawn, drawingRoom(room));
  const { ref: scroller, edges } = useScrollEdges<HTMLDivElement>(`${drawn ? key : ""}|${asText}|${room}`);

  /* The diagram joins the queue when its row comes within one viewport of the visible area. */
  useEffect(() => {
    const element = box.current;
    if (!element || refused || near) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setNear(true);
    }, { root: scrollRoot(element), rootMargin: "100% 0px 100% 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, [refused, near]);

  useEffect(() => {
    if (refused || !themeKey || room === null || (outcome?.state === "drawn" && !stale) || outcome?.state === "raw") return;
    const manual = asked > 0;
    if (!near && !manual) return;
    if (outcome?.state === "manual" && !manual) return;
    const { theme } = readDiagramTheme();
    const request = getHost(() => new DiagramHost()).request(source, theme, themeKey, drawingRoom(room), manual);
    let live = true;
    /* A drawing asked for again because its room changed stays until the new one is there. */
    void request.outcome.then((next) => { if (live && (next.state === "drawn" || !stale)) setResult({ key, outcome: next }); });
    return () => { live = false; request.cancel(); };
  }, [refused, themeKey, near, asked, source, key, getHost, outcome?.state, room, stale]);

  const url = useMemo(() => (drawn ? URL.createObjectURL(new Blob([drawn.svg], { type: "image/svg+xml" })) : null), [drawn]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  /* Read while the row is still queued. What the card takes of the free width is given back. */
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const pane = scrollRoot(element);
    const read = () => {
      const column = element.clientWidth - (parseFloat(element.style.getPropertyValue("--tl-more")) || 0);
      /* A refused diagram gives its place to one line; the card that left measures nothing more. */
      if (column <= 0 || !element.isConnected) return;
      const right = element.getBoundingClientRect().left + column;
      const next = { room: Math.floor(column), free: pane ? Math.max(0, Math.floor(pane.getBoundingClientRect().left + pane.clientWidth - right - BESIDE)) : 0 };
      setPlace((now) => (now.room === next.room && now.free === next.free ? now : next));
    };
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    if (pane) observer.observe(pane);
    return () => observer.disconnect();
  }, []);

  /* A drawing wider than the card takes the pane's free width, and what is still hidden is cut between boxes. */
  const layout = drawn && room !== null ? shownScale(drawn.width, room) : null;
  const wide = layout && !layout.fits && !asText ? Math.min(free, Math.ceil(drawn!.width * layout.scale) - room!) : 0;
  const { scale, fits } = drawn && room !== null ? shownScale(drawn.width, room + wide) : { scale: 1, fits: true };
  /* Where it opens, and how far that goes past the drawing's end: room the scroller is given. */
  const opening = useMemo(() => {
    if (!drawn || fits || room === null) return { left: 0, past: 0 };
    const view = (room + wide) / scale;
    const left = openingLeft(drawn.boxes, drawn.width, view, FADE / scale, view / 5);
    return { left: Math.round(left * scale), past: Math.max(0, Math.round((left + view - drawn.width) * scale)) };
  }, [drawn, fits, room, wide, scale]);
  useLayoutEffect(() => {
    if (!fits && !asText) scroller.current?.scrollTo({ left: opening.left, behavior: "instant" });
  }, [scroller, fits, asText, opening, url]);

  if (refused) return failed(failureOf(refused));
  if (outcome?.state === "raw") return failed(failureOf(outcome.reason));

  /* What the queued row holds: the estimated drawing at the scale it would be shown at here. */
  const expected = shownScale(guess.width, room);
  const estimate = Math.round(guess.height * expected.scale) + SPARE;
  const queuedHeight = estimate + 4 + (expected.fits ? 0 : HINT);
  /* One figure through every state: the row that waited is the row that is drawn. */
  let state: "drawn" | "manual" | "queued" = "queued";
  let content: ReactNode;
  if (drawn && url) {
    state = "drawn";
    /* Shown whole when that keeps its labels at 11 px or more; otherwise at
       that size in a box that scrolls sideways, fades at the edge it hides
       content behind and says so under it, with the whole drawing one press away. */
    const [width, height] = [Math.round(drawn.width * scale), Math.round(drawn.height * scale)];
    const kept = estimate >= height && estimate - height <= 2 * SPARE ? queuedHeight - (fits ? 0 : HINT) : undefined;
    const name = drawn.title || t("visual.diagram.alt");
    content = (
      <>
        <div className={HEAD}>
          <span className="flex-1" />
          {asText ? null : (
            <VisualButton data-diagram-expand onClick={() => setExpanded(true)}>
              <Maximize2 aria-hidden className="h-3 w-3 shrink-0" />
              {t("visual.diagram.expand")}
            </VisualButton>
          )}
          <VisualButton data-diagram-text-toggle aria-pressed={asText} onClick={() => setAsText((on) => !on)}>
            {asText ? t("visual.diagram.showDiagram") : t("visual.diagram.showText")}
          </VisualButton>
        </div>
        {asText ? <div className="whitespace-pre-wrap">{raw}</div> : (
          <div
            ref={scroller}
            data-diagram-scroll
            data-diagram-scale={scale}
            data-diagram-fits={fits ? "" : undefined}
            className={`flex items-start ${fits ? "overflow-hidden" : "overflow-x-auto"}`}
            style={{ minHeight: kept, marginInline: -PAD, ...(fits ? {} : edgeFade(edges, FADE)) }}
            tabIndex={fits ? undefined : 0}
          >
            {/* eslint-disable-next-line @next/next/no-img-element -- an inert blob: SVG image; next/image cannot serve it */}
            <img
              src={url}
              alt={name}
              width={width}
              height={height}
              draggable={false}
              onClick={() => setExpanded(true)}
              className={`block max-w-none shrink-0 cursor-zoom-in select-none ${fits ? "mx-auto" : ""}`}
              style={{ width, height, marginRight: opening.past || undefined }}
            />
          </div>
        )}
        {!asText && !fits ? <p data-diagram-hint className="tl-fig-note">{t("visual.diagram.scrolls")}</p> : null}
        {expanded ? <Lightbox src={url} alt={name} openScale={scale} openLeft={(view) => openingLeft(drawn.boxes, drawn.width, view)} explained onClose={() => setExpanded(false)} /> : null}
      </>
    );
  } else {
    /* Queued, one line at the height the drawing is expected to take; waiting for the reader to ask, the line alone. */
    const manual = outcome?.state === "manual" && asked === 0;
    state = manual ? "manual" : "queued";
    content = (
      <>
        <div className={HEAD} data-says={manual ? "" : undefined}>
          <span className="tl-fig-note min-w-0 flex-1">{manual ? `${t("visual.notDrawn.mermaid")}: ${t("visual.cause.slow")}` : t("visual.diagram.waiting")}</span>
          <span className="tl-fig-acts">
            {manual ? <VisualButton data-diagram-draw onClick={() => setAsked((n) => n + 1)}>{t("visual.diagram.draw")}</VisualButton> : null}
            <VisualButton data-diagram-text-toggle aria-expanded={asText} onClick={() => setAsText((on) => !on)}>{t(asText ? "visual.hideText" : "visual.diagram.showText")}</VisualButton>
          </span>
        </div>
        {asText ? <div className="whitespace-pre-wrap">{raw}</div> : manual ? null : <div style={{ height: queuedHeight }} />}
      </>
    );
  }
  return (
    <figure
      ref={box}
      data-feed-component="diagram"
      data-diagram-state={state}
      data-diagram-type={drawn?.type}
      data-diagram-estimate={estimate}
      data-diagram-wide={wide > 0 ? "" : undefined}
      className="tl-fig tl-fig-card tl-fig-diagram"
      style={wide > 0 ? { "--tl-more": `${wide}px` } as CSSProperties : undefined}
    >
      {content}
    </figure>
  );
}
