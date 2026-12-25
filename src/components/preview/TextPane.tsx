"use client";

import { ChevronDown, ChevronUp, X } from "lucide-react";
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { useOverlayEscape } from "@/hooks/useOverlayEscape";
import { useLocale } from "@/lib/i18n";

import { useHighlighted } from "../feed/highlight";
import { artifactContentUrl, failureOf, formatBytes, type ArtifactFailure, type ArtifactMeta } from "./artifactResource";
import { splitHighlightedLines } from "./highlightLines";
import { FOCUS, QuietButton, useAwake, ViewPill, Waiting, type PaneZoom } from "./previewControls";
import { useDocumentHand } from "./useDocumentHand";

/** One bounded read; a preview never pulls the whole of a large file at once. */
const TEXT_CHUNK = 256 * 1024;
/** How far a `:line` link or a search may pull the file in. */
const SEEK_BYTES = 8 * TEXT_CHUNK;

/** Case-insensitive occurrences of `query` inside `line`. */
function matchesIn(line: string, query: string): number[] {
  const hits: number[] = [];
  const haystack = line.toLowerCase();
  const needle = query.toLowerCase();
  let at = haystack.indexOf(needle);
  while (at !== -1) {
    hits.push(at);
    at = haystack.indexOf(needle, at + Math.max(needle.length, 1));
  }
  return hits;
}

function MarkedLine({ line, query, current }: { line: string; query: string; current: number | null }) {
  const hits = matchesIn(line, query);
  if (!hits.length) return <>{line}</>;
  const parts: React.ReactNode[] = [];
  let from = 0;
  hits.forEach((hit, i) => {
    parts.push(<Fragment key={`t${i}`}>{line.slice(from, hit)}</Fragment>);
    parts.push(
      <mark key={`m${i}`} data-current={hit === current ? "" : undefined} className={`rounded-[3px] text-primary ${hit === current ? "bg-warning/60 outline outline-1 outline-warning" : "bg-warning/30"}`}>
        {line.slice(hit, hit + query.length)}
      </mark>,
    );
    from = hit + query.length;
  });
  parts.push(<Fragment key="tail">{line.slice(from)}</Fragment>);
  return <>{parts}</>;
}

/**
 * Text with its line numbers. It is read in bounded pieces pinned to the meta
 * validator, and the next piece arrives as the reader nears the end of the
 * last. Known languages are highlighted. A link that named a line
 * (`file.ts:42`) marks that line and brings it into view.
 */
export function TextPane({
  path,
  meta,
  mobile,
  wrap,
  finding,
  onFindClose,
  line: targetLine = null,
  onFailure,
  onStep,
  onZoom,
  contentUrl = artifactContentUrl(path),
}: {
  path: string;
  meta: ArtifactMeta;
  mobile: boolean;
  wrap: boolean;
  /** The search bar is open. */
  finding: boolean;
  onFindClose: () => void;
  /** 1-based line the link named. */
  line?: number | null;
  onFailure: (failure: ArtifactFailure) => void;
  onStep: (direction: -1 | 1) => void;
  onZoom: (zoom: PaneZoom | null) => void;
  /** Where the bytes come from; a local link reads `/api/artifact`. */
  contentUrl?: string;
}) {
  const { t } = useLocale();
  const [chunks, setChunks] = useState<Uint8Array[]>([]);
  const [loadedBytes, setLoadedBytes] = useState(0);
  const [loading, setLoading] = useState(false);
  const [typed, setTyped] = useState("");
  const [cursor, setCursor] = useState(0);
  const abortRef = useRef<AbortController | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const tailRef = useRef<HTMLDivElement | null>(null);
  const { scale, zoom } = useDocumentHand(scrollRef, { min: 0.6, max: 4, onStep });
  const awake = useAwake(paneRef, scale);
  /* Escape leaves the search before it leaves the file. */
  useOverlayEscape(onFindClose, finding);
  const query = finding ? typed : "";
  const complete = loadedBytes >= meta.size;
  /* A search reads this far without being asked. */
  const searching = !complete && loadedBytes < SEEK_BYTES;

  useEffect(() => {
    onZoom(zoom);
    return () => onZoom(null);
  }, [zoom, onZoom]);

  const loadMore = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const end = Math.min(loadedBytes + TEXT_CHUNK, meta.size) - 1;
      const response = await fetch(contentUrl, {
        signal: controller.signal,
        headers: { range: `bytes=${loadedBytes}-${end}`, "if-match": meta.etag },
      });
      if (!response.ok) {
        onFailure(await failureOf(response));
        return;
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      setChunks((previous) => [...previous, bytes]);
      setLoadedBytes((previous) => previous + bytes.byteLength);
    } catch {
      if (!controller.signal.aborted) onFailure("error");
    } finally {
      setLoading(false);
    }
  }, [loading, loadedBytes, meta, contentUrl, onFailure]);

  /* First bounded piece on mount; closing the preview aborts the in-flight
     read, which the route answers by closing its file descriptor. */
  useEffect(() => {
    /* eslint-disable-next-line react-hooks/set-state-in-effect -- the ranged
       fetch is the external system this pane synchronizes with; the sync
       setLoading(true) is its re-entrancy latch. */
    if (meta.size > 0) void loadMore();
    return () => abortRef.current?.abort();
    // Mount-only: later pieces follow the reader.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const text = useMemo(() => {
    if (!chunks.length) return "";
    const merged = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
    let at = 0;
    for (const chunk of chunks) {
      merged.set(chunk, at);
      at += chunk.byteLength;
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(merged);
  }, [chunks]);

  /* The newline that ends the file is not one more line. */
  const lines = useMemo(() => (complete && text.endsWith("\n") ? text.slice(0, -1) : text).split("\n"), [text, complete]);
  const langHint = useMemo(() => meta.name.split(".").pop() ?? null, [meta.name]);
  const highlighted = useHighlighted(text, query ? null : langHint);
  const highlightedLines = useMemo(() => (highlighted ? splitHighlightedLines(highlighted) : null), [highlighted]);

  /* Every occurrence, flat: the counter counts and the arrows walk this one
     list, so a line holding the query twice contributes two stops. */
  const matches = useMemo(() => {
    if (!query) return [];
    return lines.flatMap((line, index) => matchesIn(line, query).map((offset) => ({ line: index, offset })));
  }, [lines, query]);
  const current = matches.length ? matches[Math.min(cursor, matches.length - 1)]! : null;
  const jump = (direction: 1 | -1) => {
    if (matches.length) setCursor((previous) => (Math.min(previous, matches.length - 1) + direction + matches.length) % matches.length);
  };
  const currentLine = current?.line ?? null;
  const currentOffset = current?.offset ?? null;
  useEffect(() => {
    if (currentLine === null) return;
    const row = scrollRef.current?.querySelector(`[data-preview-line="${currentLine}"]`);
    (row?.querySelector("mark[data-current]") ?? row)?.scrollIntoView({ block: "center", inline: "nearest" });
  }, [query, currentLine, currentOffset]);

  /* The linked line, and what a search is after, may sit past the first piece:
     keep reading, within a bound, until it is loaded. */
  const targetIndex = targetLine ? targetLine - 1 : null;
  const reachedTarget = targetIndex !== null && targetIndex < lines.length - (complete ? 0 : 1);
  const seeking = (targetIndex !== null && !reachedTarget) || query !== "";
  useEffect(() => {
    if (!seeking || complete || loading || loadedBytes === 0 || loadedBytes >= SEEK_BYTES) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the next ranged read of the same external file.
    void loadMore();
  }, [seeking, complete, loading, loadedBytes, loadMore]);
  const scrolledToTarget = useRef(false);
  useEffect(() => {
    if (!reachedTarget || scrolledToTarget.current) return;
    scrolledToTarget.current = true;
    scrollRef.current?.querySelector(`[data-preview-line="${targetIndex}"]`)?.scrollIntoView({ block: "center" });
  }, [reachedTarget, targetIndex, highlightedLines]);

  /* The next piece is asked for a screen before the reader runs out. */
  const more = useRef(loadMore);
  useEffect(() => { more.current = loadMore; });
  useEffect(() => {
    const tail = tailRef.current;
    if (!tail || loadedBytes === 0 || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver((entries) => { if (entries.some((entry) => entry.isIntersecting)) void more.current(); }, { root: scrollRef.current, rootMargin: "800px 0px" });
    observer.observe(tail);
    return () => observer.disconnect();
  }, [loadedBytes, complete]);

  /* The digits plus the gutter's own padding. */
  const gutterWidth = `calc(${Math.max(String(lines.length).length, 2)}ch + ${mobile ? "1rem" : "1.75rem"})`;

  return (
    <div ref={paneRef} className="relative flex min-h-0 flex-1 flex-col">
      {finding ? (
        <div className={`flex shrink-0 items-center gap-1 border-b border-border bg-card ${mobile ? "h-12 px-2" : "h-10 px-2"}`} data-preview-find="">
          <input
            autoFocus
            type="search"
            value={typed}
            onInput={(event) => {
              setTyped((event.target as HTMLInputElement).value);
              setCursor(0);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              jump(event.shiftKey ? -1 : 1);
            }}
            placeholder={t("preview.searchPlaceholder")}
            aria-label={t("preview.searchPlaceholder")}
            className={`${mobile ? "h-11" : "h-8"} min-w-0 max-w-[420px] flex-1 rounded-control bg-sunken px-2.5 text-body text-primary placeholder:text-muted ${FOCUS} [&::-webkit-search-cancel-button]:hidden`}
          />
          {query ? (
            <span className={`shrink-0 px-1 text-ui leading-tight tabular-nums text-secondary ${mobile ? "max-w-28" : ""}`} data-preview-matches role="status">
              {matches.length ? `${Math.min(cursor + 1, matches.length)} / ${matches.length}${complete ? "" : "+"}`
                : loading || searching ? "…" : complete ? t("preview.noMatches") : t("preview.noMatchesYet", { size: formatBytes(loadedBytes).replace(" ", "\u00a0") })}
            </span>
          ) : null}
          <QuietButton label={t("preview.prevMatch")} mobile={mobile} disabled={!matches.length} onClick={() => jump(-1)}><ChevronUp aria-hidden /></QuietButton>
          <QuietButton label={t("preview.nextMatch")} mobile={mobile} disabled={!matches.length} onClick={() => jump(1)}><ChevronDown aria-hidden /></QuietButton>
          <QuietButton label={t("preview.closeFind")} mobile={mobile} onClick={onFindClose}><X aria-hidden /></QuietButton>
        </div>
      ) : null}
      <div ref={scrollRef} data-preview-scroll="" className="flex min-h-0 flex-1 touch-pan-x touch-pan-y flex-col overflow-auto bg-card">
        {loadedBytes === 0 && meta.size > 0 ? <Waiting /> : (
          <div className={`pb-[calc(0.5rem+var(--sheet-foot,0px))] pt-2 font-mono text-ui leading-[1.65] ${wrap ? "" : "w-max min-w-full"}`} style={{ zoom: scale }}>
            {meta.size === 0 ? <p className="px-4 py-2 font-sans text-body text-secondary" data-preview-empty="">{t("preview.empty")}</p> : lines.map((line, index) => {
              const cell = `min-w-0 pr-3 ${wrap ? "whitespace-pre-wrap [overflow-wrap:anywhere]" : "whitespace-pre"}`;
              const target = index === targetIndex;
              return (
                <div
                  key={index}
                  data-preview-line={index}
                  data-preview-target={target ? "" : undefined}
                  className={target ? "flex bg-warning/15" : "flex"}
                >
                  <span
                    data-line-number
                    aria-hidden
                    className={`sticky left-0 shrink-0 select-none text-right ${mobile ? "pr-2" : "pr-3.5"} ${target ? "font-semibold text-primary" : "bg-card text-muted"}`}
                    style={{ width: gutterWidth, minWidth: gutterWidth }}
                  >
                    {index + 1}
                  </span>
                  {query ? (
                    <span className={cell}><MarkedLine line={line} query={query} current={current?.line === index ? current.offset : null} /></span>
                  ) : highlightedLines && highlightedLines[index] !== undefined ? (
                    <span className={`hljs bg-transparent ${cell}`} dangerouslySetInnerHTML={{ __html: highlightedLines[index] }} />
                  ) : (
                    <span className={cell}>{line}</span>
                  )}
                </div>
              );
            })}
            {complete ? null : <div ref={tailRef} data-preview-tail="" className="px-4 py-3 font-sans text-ui text-secondary">{t("preview.loading")}</div>}
          </div>
        )}
      </div>
      {scale === 1 ? null : <ViewPill zoom={zoom} scale={scale} zoomed awake={awake} mobile={mobile} />}
    </div>
  );
}
