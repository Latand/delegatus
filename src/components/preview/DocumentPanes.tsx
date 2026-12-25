"use client";

import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";

import { MarkdownDocument } from "@/components/feed/markdownDocument";
import { directoryOf } from "@/lib/artifact/linkTarget";
import { useLocale } from "@/lib/i18n";

import { artifactContentUrl, failureOf, formatBytes, type ArtifactFailure, type ArtifactMeta } from "./artifactResource";
import { useAwake, ViewPill, Waiting, type PaneZoom } from "./previewControls";
import { useDocumentHand } from "./useDocumentHand";

/** A document is read whole up to this bound; past it this view shows the head
    and the source view pages through the rest. */
export const MARKDOWN_RENDER_BYTES = 2 * 1024 * 1024;

/** How much larger a document's type is over the whole window. */
const WIDE_TYPE = 1.15;

/** The sandbox the report frame runs in. Scripts yes, the viewer's origin no:
    without `allow-same-origin` the page gets an opaque origin, so it cannot
    read the viewer's DOM, storage or cookies, and its API calls arrive
    cross-origin and are refused. The frame route sends the same sandbox as a
    CSP, so the page stays origin-less when opened in its own tab. */
/** Project reports retain the interactions supported before evidence previews. */
export const FRAME_SANDBOX = "allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms allow-modals";
export const EVIDENCE_FRAME_SANDBOX = "allow-scripts";

/** How a document that has two faces is shown. */
export type DocumentMode = "rendered" | "source";

/** A Markdown file as a document. */
export function MarkdownPane({
  path,
  meta,
  anchor,
  mobile,
  wide,
  onFailure,
  onStep,
  onZoom,
  contentUrl = artifactContentUrl(path),
}: {
  path: string;
  meta: ArtifactMeta;
  anchor: string | null;
  mobile: boolean;
  /** It has the whole window, read from further away than a column beside a conversation. */
  wide: boolean;
  onFailure: (failure: ArtifactFailure) => void;
  onStep: (direction: -1 | 1) => void;
  onZoom: (zoom: PaneZoom | null) => void;
  /** Where the bytes come from; a local link reads `/api/artifact`. */
  contentUrl?: string;
}) {
  const { t } = useLocale();
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const { scale, zoom } = useDocumentHand(scrollRef, { min: 0.6, max: 4, onStep });
  const awake = useAwake(paneRef, scale);
  const [text, setText] = useState<string | null>(null);
  const truncated = meta.size > MARKDOWN_RENDER_BYTES;

  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);

  useEffect(() => {
    const controller = new AbortController();
    const headers: Record<string, string> = { "if-match": meta.etag };
    if (meta.size > 0) headers.range = `bytes=0-${Math.min(meta.size, MARKDOWN_RENDER_BYTES) - 1}`;
    void fetch(contentUrl, { signal: controller.signal, headers })
      .then(async (response) => {
        if (!response.ok) {
          onFailure(await failureOf(response));
          return;
        }
        setText(new TextDecoder("utf-8", { fatal: false }).decode(await response.arrayBuffer()));
      })
      .catch(() => {
        if (!controller.signal.aborted) onFailure("error");
      });
    return () => controller.abort();
  }, [contentUrl, meta, onFailure]);

  return (
    <div ref={paneRef} className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} data-md-scroll data-preview-scroll="" className="flex min-h-0 flex-1 touch-pan-x touch-pan-y flex-col overflow-auto">
        {text === null ? <Waiting /> : (
          <div className={`mx-auto w-full max-w-[820px] [&_[data-md-document]_img]:max-h-[min(70vh,720px)] ${mobile ? "px-4 pb-[calc(2rem+var(--sheet-foot,0px))] pt-3" : "px-8 pb-12 pt-5"}`} style={{ zoom: scale * (wide ? WIDE_TYPE : 1) }}>
            {truncated ? <p className="mb-4 text-ui text-secondary">{t("preview.renderedPrefix", { size: formatBytes(MARKDOWN_RENDER_BYTES) })}</p> : null}
            {text.trim() ? <MarkdownDocument text={text} baseDir={meta.baseDir ?? directoryOf(path)} anchor={anchor} /> : <p className="text-body text-secondary" data-preview-empty="">{t("preview.empty")}</p>}
          </div>
        )}
      </div>
      {scale === 1 ? null : <ViewPill zoom={zoom} scale={scale} zoomed awake={awake} mobile={mobile} />}
    </div>
  );
}

/** The report frame's URL with the in-file anchor the link carried. */
export function frameSource(frame: string, anchor: string | null): string {
  return anchor ? `${frame}#${encodeURIComponent(anchor)}` : frame;
}

/** How much of a page's source is read to learn what it does with the keyboard. */
const SOURCE_BYTES = 256 * 1024;

/** Whether a page has a use for the keyboard: fields to type in, a script that
    listens for keys, or a script of its own beside it that may do either. */
export function readsKeyboard(source: string): boolean {
  return /<(?:input|textarea|select)\b|contenteditable|key(?:down|up|press)|createElement\(\s*["'](?:input|textarea|select)/i.test(source)
    || /<script\b[^>]*\ssrc\s*=\s*["']?(?!["']|https?:|\/\/)/i.test(source);
}

/** Ctrl lends the page the keyboard for the letter that follows it. */
const LENT_MS = 1000;

/**
 * Keeps the sheet's keys working over a sandboxed page. Its frame tells the
 * sheet nothing, so a press inside it took the keyboard away, and with it the
 * arrows and Escape. The press still does what it does in the page; then the
 * sheet takes the keyboard back. The page keeps it where it has a use for it,
 * and where the person walked in with Tab.
 */
function useSheetKeepsKeyboard(frameRef: RefObject<HTMLIFrameElement | null>, free: boolean): void {
  useEffect(() => {
    const frame = frameRef.current;
    const sheet = frame?.closest<HTMLElement>('[role="dialog"]');
    if (!frame || !sheet || !free) return;
    let walked = false;
    let lent: ReturnType<typeof setTimeout> | null = null;
    const takeBack = () => { if (document.activeElement === frame) sheet.focus({ preventScroll: true }); };
    const onKey = (event: KeyboardEvent) => {
      walked = event.key === "Tab";
      if ((event.key !== "Control" && event.key !== "Meta") || document.activeElement !== sheet) return;
      /* What is marked in the page can only be copied by the page. */
      if (lent) clearTimeout(lent);
      lent = setTimeout(() => { lent = null; takeBack(); }, LENT_MS);
      frame.focus({ preventScroll: true });
    };
    /* The frame is the active element only once the window has lost its focus. */
    const onBlur = () => { setTimeout(() => { if (!walked && !lent) takeBack(); }, 0); };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("blur", onBlur);
    return () => {
      if (lent) clearTimeout(lent);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [frameRef, free]);
}

/** Px of the strip on each side of a page on a phone. */
const STRIP = 104;
/** A scroll this long at rest has settled. */
const SETTLED_MS = 90;

/**
 * An HTML report as a browser shows it: white, because reports are written for
 * a light page. It stays in its sandbox, which hears every finger and key put
 * on it, so nothing here listens to the page itself. On a phone the page stands
 * between two empty strips in a row that scrolls sideways: a finger drawn
 * sideways over a page that cannot follow it moves the row, and a strip that
 * comes into view is a step to the next file. Up and down stay the page's own.
 */
export function HtmlPane({ meta, anchor, mobile, onStep, contentUrl }: {
  meta: ArtifactMeta & { frame: string };
  anchor: string | null;
  mobile: boolean;
  onStep: (direction: -1 | 1) => void;
  contentUrl: string;
}) {
  const { t } = useLocale();
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  /* A page served without its bytes is evidence: its scripts never run. */
  const [free, setFree] = useState(Boolean(meta.frameOnly));
  useEffect(() => {
    if (mobile || meta.frameOnly) return;
    const controller = new AbortController();
    void fetch(contentUrl, { signal: controller.signal, headers: { range: `bytes=0-${Math.max(Math.min(meta.size, SOURCE_BYTES) - 1, 0)}`, "if-match": meta.etag } })
      .then(async (response) => { if (response.ok) setFree(!readsKeyboard(await response.text())); })
      .catch(() => { /* the page keeps the keyboard, as any page does */ });
    return () => controller.abort();
  }, [mobile, meta.frameOnly, meta.size, meta.etag, contentUrl]);
  useSheetKeepsKeyboard(frameRef, free && !mobile);

  const step = useRef(onStep);
  useEffect(() => { step.current = onStep; });
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (!row) return;
    let settling: ReturnType<typeof setTimeout> | null = null;
    row.scrollLeft = STRIP;
    const onScroll = () => {
      if (settling) clearTimeout(settling);
      settling = setTimeout(() => {
        const drawn = row.scrollLeft - STRIP;
        if (Math.abs(drawn) < STRIP / 2) return;
        /* Past the last file nothing opens, and the page comes back. */
        row.scrollTo({ left: STRIP, behavior: "smooth" });
        step.current(drawn > 0 ? 1 : -1);
      }, SETTLED_MS);
    };
    row.addEventListener("scroll", onScroll);
    return () => {
      if (settling) clearTimeout(settling);
      row.removeEventListener("scroll", onScroll);
    };
  }, []);

  const page = (
    <iframe
      ref={frameRef}
      key={anchor ?? ""}
      src={frameSource(meta.frame, anchor)}
      sandbox={meta.frameOnly ? EVIDENCE_FRAME_SANDBOX : FRAME_SANDBOX}
      referrerPolicy="no-referrer"
      title={t("preview.frameTitle", { name: meta.name })}
      data-preview-frame
      className={mobile ? "h-full w-full shrink-0 snap-center border-0 bg-white" : "min-h-0 w-full flex-1 border-0 bg-white"}
    />
  );
  if (!mobile) return page;
  return (
    <div ref={rowRef} data-preview-row="" className="flex min-h-0 flex-1 snap-x snap-mandatory overflow-x-auto overflow-y-hidden overscroll-x-contain bg-canvas pb-[var(--sheet-foot,0px)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      <span aria-hidden className="shrink-0 snap-start" style={{ width: STRIP }} />
      {page}
      <span aria-hidden className="shrink-0 snap-end" style={{ width: STRIP }} />
    </div>
  );
}
