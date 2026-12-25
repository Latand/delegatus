"use client";

import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";

import { artifactContentUrl, failureFromStatus, type ArtifactFailure } from "./artifactResource";
import { useAwake, ViewPill, Waiting, type PaneZoom } from "./previewControls";
import { useDocumentHand } from "./useDocumentHand";
import { useRoom } from "./useRoom";

/** pdf.js range chunk: small enough that byte-range loading engages for any
    real document instead of one full-body fetch. */
const RANGE_CHUNK = 64 * 1024;
const MIN_ZOOM = 0.25;
const MAX_ZOOM = 6;
/** Space between two pages, and around them. */
const GAP = 12;
/** A page this many rooms tall still reads as a page; a wide window stops there. */
const TALLEST = 1.35;
const NARROWEST = 640;
/** The most pixels one page's canvas holds, whatever the zoom. */
const MAX_PIXELS = 16_000_000;

type Pdfjs = typeof import("pdfjs-dist");
type PageSize = { width: number; height: number };

let pdfjsPromise: Promise<Pdfjs> | null = null;

function loadPdfjs(): Promise<Pdfjs> {
  pdfjsPromise ??= import("pdfjs-dist").then((pdfjs) => {
    /* Official webpack recipe: the worker ships as its own emitted asset. */
    pdfjs.GlobalWorkerOptions.workerSrc = new URL("pdfjs-dist/build/pdf.worker.min.mjs", import.meta.url).toString();
    return pdfjs;
  });
  return pdfjsPromise;
}

function failureOfError(error: unknown): ArtifactFailure {
  const status = (error as { status?: number } | null)?.status;
  return typeof status === "number" ? failureFromStatus(status) : "error";
}

/** The width a page takes at rest: the whole room, or less where that would
    make one page taller than a reader can take in. */
export function restingWidth(room: { width: number; height: number }, page: PageSize): number {
  const free = Math.max(room.width - GAP * 2, 40);
  if (!room.height || !page.height) return free;
  return Math.min(free, Math.max(NARROWEST, (room.height * TALLEST * page.width) / page.height));
}

/**
 * A PDF as one column of pages that scrolls, on pdf.js: byte-range loading
 * against /api/artifact, and only the pages near the view are drawn. Pinch and
 * ctrl+wheel change the size. Destroying the loading task on unmount aborts
 * any in-flight range requests, which the route answers by closing its
 * descriptor.
 */
export default function PdfPane({
  path,
  etag,
  mobile,
  onFailure,
  onStep,
  onZoom,
  onFacts,
  contentUrl = artifactContentUrl(path),
}: {
  path: string;
  /** Meta validator: every pdf.js range request carries it as If-Match, so a
      file replaced mid-load answers 412 → the explicit "changed" state instead
      of splicing bytes from two inodes into a corrupted parse. */
  etag: string;
  mobile: boolean;
  onFailure: (failure: ArtifactFailure) => void;
  onStep: (direction: -1 | 1) => void;
  onZoom: (zoom: PaneZoom | null) => void;
  /** How many pages it has, once it is open. */
  onFacts: (facts: { pages: number }) => void;
  /** Where the bytes come from; a local link reads `/api/artifact`. */
  contentUrl?: string;
}) {
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { scale, zoom } = useDocumentHand(scrollRef, { min: MIN_ZOOM, max: MAX_ZOOM, onStep });
  const awake = useAwake(paneRef, scale);
  const room = useRoom(scrollRef);
  const [loaded, setLoaded] = useState<{ doc: PDFDocumentProxy; first: PageSize } | null>(null);
  const [page, setPage] = useState(1);

  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);

  useEffect(() => {
    let task: { promise: Promise<PDFDocumentProxy>; destroy: () => Promise<void> } | null = null;
    let cancelled = false;
    void loadPdfjs()
      .then((pdfjs) => {
        task = pdfjs.getDocument({ url: contentUrl, httpHeaders: { "if-match": etag }, rangeChunkSize: RANGE_CHUNK, disableAutoFetch: true });
        return task.promise;
      })
      .then(async (doc) => {
        /* The first page's size stands in for the others until each is drawn. */
        const { width, height } = (await doc.getPage(1)).getViewport({ scale: 1 });
        if (cancelled) return;
        setLoaded({ doc, first: { width, height } });
        onFacts({ pages: doc.numPages });
      })
      .catch((error: unknown) => {
        if (!cancelled) onFailure(failureOfError(error));
      });
    return () => {
      cancelled = true;
      void task?.destroy().catch(() => {});
    };
  }, [contentUrl, etag, onFailure, onFacts]);

  /* The page across the middle of the view is the page the reader is at. */
  const onScroll = () => {
    const node = scrollRef.current;
    if (!node) return;
    const middle = node.getBoundingClientRect().top + node.clientHeight / 2;
    let at = 1;
    for (const sheet of node.querySelectorAll<HTMLElement>("[data-pdf-page]")) {
      if (sheet.getBoundingClientRect().top > middle) break;
      at = Number(sheet.dataset.pdfPage);
    }
    setPage(at);
  };

  const pages = loaded?.doc.numPages ?? 0;
  const numbers = useMemo(() => Array.from({ length: pages }, (_, at) => at + 1), [pages]);

  return (
    <div ref={paneRef} className="relative flex min-h-0 flex-1 flex-col" data-pdf-pane data-pdf-pages={pages || undefined}>
      <div ref={scrollRef} data-preview-scroll="" onScroll={onScroll} className="flex min-h-0 flex-1 touch-pan-x touch-pan-y flex-col overflow-auto bg-sunken">
        {loaded && room.width ? (
          <div className="mx-auto flex w-max min-w-full flex-col items-center" style={{ gap: GAP, padding: GAP, paddingBottom: `calc(${GAP}px + var(--sheet-foot, 0px))` }}>
            {numbers.map((number) => (
              <PdfPage key={number} doc={loaded.doc} number={number} first={loaded.first} room={room} scale={scale} scrollRef={scrollRef} onFailure={onFailure} />
            ))}
          </div>
        ) : <Waiting />}
      </div>
      {pages ? <ViewPill zoom={zoom} scale={scale} zoomed={scale !== 1} awake={awake} page={{ at: page, of: pages }} mobile={mobile} /> : null}
    </div>
  );
}

function PdfPage({ doc, number, first, room, scale, scrollRef, onFailure }: {
  doc: PDFDocumentProxy;
  number: number;
  first: PageSize;
  room: { width: number; height: number };
  scale: number;
  scrollRef: RefObject<HTMLDivElement | null>;
  onFailure: (failure: ArtifactFailure) => void;
}) {
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [size, setSize] = useState(first);
  const [near, setNear] = useState(number === 1);
  const width = Math.floor(restingWidth(room, size) * scale);
  /* The drawing follows a pinch once it rests; until then the last one stretches. */
  const [drawn, setDrawn] = useState(width);
  useEffect(() => {
    const timer = setTimeout(() => setDrawn(width), 140);
    return () => clearTimeout(timer);
  }, [width]);

  useEffect(() => {
    const sheet = sheetRef.current;
    if (!sheet || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => setNear(entries[entries.length - 1]!.isIntersecting), { root: scrollRef.current, rootMargin: "100% 0px" });
    observer.observe(sheet);
    return () => observer.disconnect();
  }, [scrollRef]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!near || !canvas) return;
    let disposed = false;
    let task: { promise: Promise<void>; cancel: () => void } | null = null;
    void (async () => {
      try {
        const page = await doc.getPage(number);
        /* A pending page read can outlive a scroll, a resize or the close. */
        if (disposed) return;
        const base = page.getViewport({ scale: 1 });
        setSize((was) => (was.width === base.width && was.height === base.height ? was : { width: base.width, height: base.height }));
        const viewport = page.getViewport({ scale: drawn / base.width });
        const ratio = Math.min(window.devicePixelRatio || 1, Math.sqrt(MAX_PIXELS / (viewport.width * viewport.height)));
        canvas.width = Math.floor(viewport.width * ratio);
        canvas.height = Math.floor(viewport.height * ratio);
        const context = canvas.getContext("2d");
        if (!context) return;
        task = page.render({ canvas, canvasContext: context, viewport, transform: ratio !== 1 ? [ratio, 0, 0, ratio, 0, 0] : undefined });
        await task.promise;
      } catch (error: unknown) {
        if (!disposed) onFailure(failureOfError(error));
      }
    })();
    return () => {
      disposed = true;
      task?.cancel();
    };
  }, [doc, number, near, drawn, onFailure]);

  return (
    <div ref={sheetRef} data-pdf-page={number} className="shrink-0 overflow-hidden bg-white shadow-1" style={{ width, height: Math.floor((width * size.height) / size.width) }}>
      {near ? <canvas ref={canvasRef} className="block h-full w-full" /> : null}
    </div>
  );
}
