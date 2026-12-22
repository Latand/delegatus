"use client";

import { Maximize2 } from "lucide-react";
import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";

import { Lightbox } from "@/components/feed/Lightbox";
import { useLocale } from "@/lib/i18n";

import type { ComponentFailure } from "@/lib/visual/componentSpans";
import { VisualButton } from "./controls";
import { estimateDiagramSize } from "./diagramEstimate";
import { cachedDiagram, DiagramHost, diagramInputRefusal, diagramThemeKey, readDiagramTheme, type DiagramOutcome } from "./diagramHost";
import { DiagramHostContext, sharedDiagramHost } from "./diagramScope";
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

/** A diagram's labels are drawn at 13 px and are never shown under 11 px: a drawing that would need more shrinking keeps this scale and scrolls sideways instead. */
export const DIAGRAM_LABEL_FLOOR = 11 / 13;

/**
 * The scale a drawing of this width is shown at in this room: whole when that
 * keeps its labels at the floor or above, and at the floor, scrolling
 * sideways, when it would not.
 */
function shownScale(width: number, room: number | null): { scale: number; fits: boolean } {
  if (room === null) return { scale: 1, fits: true };
  const fits = width * DIAGRAM_LABEL_FLOOR <= room;
  return { scale: fits ? Math.min(1, room / width) : DIAGRAM_LABEL_FLOOR, fits };
}

/** A queued row keeps this much over the estimate, and a drawing keeps the row's height while it is short of it by no more than twice as much: the text below a diagram stays where it was when the drawing lands. */
const SPARE = 26;
/** The line under a drawing that scrolls sideways. */
const HINT = 18;

/** Why a diagram the frame refused is shown as its source. */
function failureOf(reason: string): ComponentFailure {
  if (reason === "source_bytes" || reason === "source_lines" || reason === "over_limit") return "too-large";
  if (reason === "type_refused") return "unsupported";
  if (reason === "not_a_diagram" || reason === "parse_error") return "invalid";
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
  const guess = useMemo(() => estimateDiagramSize(source), [source]);
  const [near, setNear] = useState(false);
  const [asked, setAsked] = useState(0);
  const [result, setResult] = useState<{ key: string; outcome: DiagramOutcome } | null>(null);
  const [asText, setAsText] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [room, setRoom] = useState<number | null>(null);
  const key = `${themeKey}\0${source}`;
  /* A diagram already drawn in this theme (a live row that settled, a row scrolled back) costs no second layout. */
  const cached = useMemo(() => (refused || !themeKey ? null : cachedDiagram(themeKey, source)), [refused, themeKey, source]);
  const outcome = result?.key === key ? result.outcome : cached;
  const drawn = outcome?.state === "drawn" ? outcome : null;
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
    if (refused || !themeKey || outcome?.state === "drawn" || outcome?.state === "raw") return;
    const manual = asked > 0;
    if (!near && !manual) return;
    if (outcome?.state === "manual" && !manual) return;
    const { theme } = readDiagramTheme();
    const request = getHost(() => new DiagramHost()).request(source, theme, themeKey, manual);
    let live = true;
    void request.outcome.then((next) => { if (live) setResult({ key, outcome: next }); });
    return () => { live = false; request.cancel(); };
  }, [refused, themeKey, near, asked, source, key, getHost, outcome?.state]);

  const url = useMemo(() => (drawn ? URL.createObjectURL(new Blob([drawn.svg], { type: "image/svg+xml" })) : null), [drawn]);
  useEffect(() => () => { if (url) URL.revokeObjectURL(url); }, [url]);

  /* The room the drawing has: the card's own width less its padding, read while the row is still queued. */
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const read = () => setRoom(Math.floor(element.clientWidth - 24));
    read();
    const observer = new ResizeObserver(read);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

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
    const { scale, fits } = shownScale(drawn.width, room);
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
            className={`flex max-w-full items-center pt-1 ${fits ? "overflow-hidden" : "overflow-x-auto"}`}
            style={{ minHeight: kept, ...(fits ? {} : edgeFade(edges, 40)) }}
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
              style={{ width, height }}
            />
          </div>
        )}
        {!asText && !fits ? <p data-diagram-hint className="tl-fig-note">{t("visual.diagram.scrolls")}</p> : null}
        {expanded ? <Lightbox src={url} alt={name} openScale={scale} onClose={() => setExpanded(false)} /> : null}
      </>
    );
  } else {
    /* Queued, or waiting for the reader to ask: the source at the height the drawing is expected to take. */
    const manual = outcome?.state === "manual" && asked === 0;
    state = manual ? "manual" : "queued";
    content = (
      <>
        <div className={HEAD}>
          <span className="tl-fig-note min-w-0 flex-1">{manual ? `${t("visual.notDrawn.mermaid")}: ${t("visual.cause.slow")}` : t("visual.diagram.waiting")}</span>
          {manual ? <VisualButton data-diagram-draw onClick={() => setAsked((n) => n + 1)}>{t("visual.diagram.draw")}</VisualButton> : null}
        </div>
        {/* Waiting for the reader, the source is shown whole; queued, it holds the estimated height. */}
        <pre className="overflow-hidden whitespace-pre-wrap pt-1 font-mono text-ui text-secondary [overflow-wrap:anywhere]" style={manual ? undefined : { height: queuedHeight, boxSizing: "border-box" }}>{source}</pre>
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
      className="tl-fig tl-fig-card tl-fig-diagram"
    >
      {content}
    </figure>
  );
}
