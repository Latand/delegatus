"use client";

/* eslint-disable react-hooks/exhaustive-deps */

import { useCallback, useEffect, useRef, useState } from "react";

import { getLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import type { LogChunk } from "@/lib/types";

import { subscribeLog } from "./logBus";
import { forgetTailSnapshot, persistTailSnapshot, restoreTailSnapshot, resumableSnapshot, type TailSnapshot } from "./logTailStore";

/** Longest single jsonl line we are willing to chase across history chunks. */
const OLDER_CHUNK_HOPS = 4;
/** What one older-history read asks for. The server caps it; a transcript of
    screenshots then comes back in a handful of reads rather than dozens. */
const OLDER_PAGE_BYTES = 4 * 1024 * 1024;
const TAIL_CACHE_PATHS = 24;
const TAIL_CACHE_LINES = 6000;

const utf8len = (text: string) => new TextEncoder().encode(text).length;

/* Browser-wide tail snapshots keep revisited projects useful on their first
   paint. Entries retain the transport offset and partial-line decoder state,
   so the live subscription continues forward without duplicating cached rows.
   A NEW document starts with this map empty — a reload, a phone tab the
   browser evicted, the Viewer reopened after a respawn — and then the bounded
   persistent store behind it answers instead (#1821). */
const tailCache = new Map<string, TailSnapshot>();

export function resetLogTailCacheForTests(): void {
  tailCache.clear();
}

function boundedSnapshot(snapshot: TailSnapshot, cap: number): TailSnapshot {
  const limit = cap > 0 ? Math.min(cap, TAIL_CACHE_LINES) : TAIL_CACHE_LINES;
  if (snapshot.win.lines.length <= limit) return snapshot;
  const removed = snapshot.win.lines.slice(0, snapshot.win.lines.length - limit);
  const removedBytes = removed.reduce((total, line) => total + utf8len(line + "\n"), 0);
  return {
    ...snapshot,
    win: {
      lines: snapshot.win.lines.slice(-limit),
      start: snapshot.win.start + removed.length,
    },
    historyStart: snapshot.historyStart + removedBytes,
    hasMore: true,
  };
}

/** The tail this document can paint for `path` right now: what this tab still
    holds, or — on the first mount of a new document — what the previous one
    persisted. Either one is validated the same way (#1821): refused when the
    catalog reports a shorter file, and otherwise resumed at the window's
    first byte, so the forward chunks replay every cached row and prove each
    one is still this file's — a matching suffix alone proves nothing about
    the rows above it.
    A snapshot a reopen already armed is held to the same catalog checks on
    every later read, and keeps the anchor it has.
    A tab's memory is not proof — the transcript can be replaced while the
    pane is away — it only saves the paint the wait. */
function readTailCache(path: string, cap: number, fileSize: number | null = null): TailSnapshot | null {
  const held = tailCache.get(path);
  tailCache.delete(path);
  const cached = held
    ? resumableSnapshot(held, fileSize, held.catalogSize ?? held.size)
    : restoreTailSnapshot(path, fileSize);
  if (!cached) {
    if (held) forgetTailSnapshot(path);
    return null;
  }
  const bounded = boundedSnapshot(cached, cap);
  tailCache.set(path, bounded);
  return bounded;
}

function writeTailCache(path: string, snapshot: TailSnapshot): void {
  tailCache.delete(path);
  const bounded = boundedSnapshot(snapshot, TAIL_CACHE_LINES);
  tailCache.set(path, bounded);
  /* Throttled inside the store: the tail moves on every poll tick, and the
     moments that must not be lost — the page hidden or going away — flush. */
  persistTailSnapshot(path, bounded);
  while (tailCache.size > TAIL_CACHE_PATHS) {
    const oldest = tailCache.keys().next().value as string | undefined;
    if (!oldest) break;
    tailCache.delete(oldest);
  }
}

/** Drops what this browser kept of one transcript, for a reader who may no
    longer read it. */
export function forgetLogTail(path: string): void {
  tailCache.delete(path);
  forgetTailSnapshot(path);
}

export interface LogTailState {
  lines: string[];
  /** Absolute index of `lines[0]` in the tail stream: grows as the cap trims
      the front, goes negative when history is prepended. Feed sessions use it
      to parse only lines they have not seen. */
  linesStart: number;
  size: number;
  loading: boolean;
  error: string | null;
  tickTime: Date | null;
  paused: boolean;
  setPaused: (paused: boolean) => void;
  clear: () => void;
  /** Bytes of history exist before the loaded window. */
  hasMore: boolean;
  loadingOlder: boolean;
  /** Prepend one older chunk of complete lines; resolves to the line count added. */
  loadOlder: () => Promise<number>;
  /** Increments on every prepend, for scroll anchoring. */
  prependGen: number;
  /** For supplied lines: changes when lines already given say something else at the same place, so the feed parses them anew. */
  wording?: string;
}

/** What the hook renders for one transcript, tagged with that transcript's
    path so a switch can never show one conversation's lines under another's
    title (#1432). */
interface TailView {
  path: string | null;
  win: { lines: string[]; start: number };
  size: number;
  loading: boolean;
  error: string | null;
  tickTime: Date | null;
  hasMore: boolean;
}

function viewFor(file: FileEntry | null, cap: number): TailView {
  const cached = file ? readTailCache(file.path, cap, file.size ?? null) : null;
  return {
    path: file?.path ?? null,
    win: cached?.win ?? { lines: [], start: 0 },
    size: cached?.size ?? file?.size ?? 0,
    loading: Boolean(file && !cached),
    error: null,
    tickTime: cached?.tickTime ?? null,
    hasMore: cached?.hasMore ?? false,
  };
}

/**
 * Forward tail polling plus on-demand backward history: `lines` always hold a
 * contiguous window ending at the live tail; `loadOlder` extends the window
 * toward the file start one chunk at a time. `cap` trims old lines on append
 * (dashboard columns); 0 keeps everything. The value may change between
 * renders — the caller drops the cap while the reader scrolled up, so
 * trimming never shifts what is being read.
 */
export function useLogTail(file: FileEntry | null, pausedInput = false, cap = 2500): LogTailState {
  const path = file?.path ?? null;
  const capRef = useRef(cap);
  const [view, setView] = useState<TailView>(() => viewFor(file, cap));
  /* The window follows the path IN THE SAME RENDER (#1432). Re-seating it from
     an effect painted the previous conversation's lines under the new file for
     a frame — and parsed them for nothing — before the cached window (or the
     empty loading state) replaced them. Set-state-in-render on the hook's own
     state is React's sanctioned form of this: the render restarts at once with
     the switched window and nothing below ever sees the mismatch. */
  if (view.path !== path) setView(viewFor(file, capRef.current));
  const [paused, setPaused] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const [prependGen, setPrependGen] = useState(0);
  /* Transport state lives in refs, re-seated by the path effect below from
     the same cached snapshot the render switched to. */
  const winRef = useRef(view.win);
  const sizeRef = useRef(view.size);
  const revisionRef = useRef<string | undefined>(undefined);
  const tickTimeRef = useRef<Date | null>(view.tickTime);
  const hasMoreRef = useRef(view.hasMore);
  const offsetRef = useRef(0);
  const startRef = useRef(0);
  const tailRef = useRef("");
  const firstRef = useRef(true);
  /* Bytes a resumed window — from the store or from this tab's memory — must
     see replayed before it is believed; empty once they were, and for a
     window this mount read itself. */
  const anchorRef = useRef("");
  /* Where the window a failed anchor discarded ended, until its replacement
     is read: see `discardRestored`. */
  const rebaseRef = useRef<number | null>(null);
  /* The size the catalog last reported, stored with the window. */
  const catalogSizeRef = useRef<number | null>(file?.size ?? null);
  const genRef = useRef(0);
  const healthyChunk = useRef(false);
  const olderBusyRef = useRef(false);

  useEffect(() => {
    capRef.current = cap;
  }, [cap]);

  useEffect(() => {
    catalogSizeRef.current = file?.size ?? null;
  }, [file?.size]);

  /* Every state write names the transcript it is for: a chunk or a history
     page that lands after the pane switched away is dropped, never merged
     into the newer conversation's window. */
  const patch = (target: string | null, next: Partial<Omit<TailView, "path">>) => {
    setView((prev) => (prev.path === target ? { ...prev, ...next } : prev));
  };

  const updateWin = (target: string | null, next: { lines: string[]; start: number }) => {
    winRef.current = next;
    patch(target, { win: next });
  };

  const updateHasMore = (target: string | null, next: boolean) => {
    hasMoreRef.current = next;
    patch(target, { hasMore: next });
  };

  const saveSnapshot = (target: string) => {
    /* A restored window whose anchor has not been replayed yet is not known to
       belong to this file: writing it back would persist an offset rewound a
       second time and make the next document's check meaningless. */
    if (anchorRef.current) return;
    writeTailCache(target, {
      win: winRef.current,
      size: sizeRef.current,
      offset: offsetRef.current,
      historyStart: startRef.current,
      partial: tailRef.current,
      first: firstRef.current,
      hasMore: hasMoreRef.current,
      tickTime: tickTimeRef.current,
      catalogSize: catalogSizeRef.current,
    });
  };

  const resetWindow = (target: string | null) => {
    offsetRef.current = 0;
    startRef.current = 0;
    tailRef.current = "";
    firstRef.current = true;
    anchorRef.current = "";
    rebaseRef.current = null;
    updateHasMore(target, false);
  };

  /** The restored window did not hold: forget it everywhere and let the chunk
      that disproved it be read as a first chunk, so the rows the operator ends
      up with are this transcript's own.

      The replacement is placed so it ENDS where the discarded window ended.
      Everything downstream tells an appended row from a known one by its
      index in the tail stream — the tool cues ring for an index at or past
      the end they last heard — and rows that replaced others are not news:
      only what the file grows by after them is. */
  const discardRestored = (target: string) => {
    const end = winRef.current.start + winRef.current.lines.length;
    anchorRef.current = "";
    forgetLogTail(target);
    rebaseRef.current = end;
    updateWin(target, { lines: [], start: end });
    offsetRef.current = 0;
    startRef.current = 0;
    tailRef.current = "";
    firstRef.current = true;
    updateHasMore(target, false);
  };

  const clear = useCallback(() => {
    if (path) forgetLogTail(path);
    updateWin(path, { lines: [], start: 0 });
    resetWindow(path);
  }, [path]);

  useEffect(() => {
    genRef.current += 1;
    healthyChunk.current = false;
    /* The rendered window already switched (see the render above); the
       transport state — offset, history start, decoder partial — is re-seated
       here from the same snapshot, so the live subscription continues forward
       from where the cached window ends instead of re-reading it. */
    const cached = path ? readTailCache(path, capRef.current, file?.size ?? null) : null;
    winRef.current = cached?.win ?? { lines: [], start: 0 };
    offsetRef.current = cached?.offset ?? 0;
    revisionRef.current = undefined;
    startRef.current = cached?.historyStart ?? 0;
    tailRef.current = cached?.partial ?? "";
    firstRef.current = cached?.first ?? true;
    anchorRef.current = cached?.resumeAnchor ?? "";
    rebaseRef.current = null;
    hasMoreRef.current = cached?.hasMore ?? false;
    sizeRef.current = cached?.size ?? file?.size ?? 0;
    tickTimeRef.current = cached?.tickTime ?? null;
    /* Another pane on this transcript can store its tail between the render
       above and this effect: a seat moving onto the loaded board does. The
       replay of those rows appends none, so they are shown here. */
    if (cached && path) {
      setView((prev) => (prev.path !== path || prev.win === cached.win ? prev
        : { ...prev, win: cached.win, size: cached.size, hasMore: cached.hasMore, tickTime: cached.tickTime, loading: false }));
    }
  }, [path]);

  /* Forward polling rides the shared log bus: one batched request per tick
     for every mounted pane. A paused pane unsubscribes entirely — the server
     must not keep re-reading bytes nobody consumes — and resuming triggers
     the bus's immediate tick, so catch-up beats the old fixed interval. */
  useEffect(() => {
    if (!path || paused || pausedInput) return;
    const target = path;
    let alive = true;
    const gen = genRef.current;
    const unsubscribe = subscribeLog({
      path: target,
      getOffset: () => offsetRef.current,
      getRevision: () => revisionRef.current,
      onChunk: (result) => {
        if (!alive || gen !== genRef.current) return;
        if ("transportError" in result) {
          healthyChunk.current = false;
          patch(target, { error: translate(getLocale(), "common.serverUnavailable"), loading: false });
          return;
        }
        if ("error" in result && result.error) {
          healthyChunk.current = false;
          patch(target, { error: result.error, loading: false });
          return;
        }
        const chunk = result as LogChunk;
        revisionRef.current = chunk.revision;
        // A healthy idle heartbeat changes neither the transcript nor status.
        // The first answer and recovery from an error must still clear loading/error.
        // The snapshot is still saved: it carries the catalog size, which can
        // move while the transcript is idle and later rejects a truncated file.
        if (!chunk.reset && healthyChunk.current && !anchorRef.current && !chunk.data
          && chunk.offset === offsetRef.current && chunk.size === sizeRef.current) {
          saveSnapshot(target);
          return;
        }
        if (chunk.reset || offsetRef.current > chunk.size) {
          if (anchorRef.current) discardRestored(target);
          else {
            resetWindow(target);
            updateWin(target, { lines: [], start: 0 });
          }
        }
        /* A resumed window — from the store or from this tab's memory — is
           re-read from its first byte, and this chunk replays it. Those bytes
           are this file's own — the window is the tail it claims to be, and
           the rest of the chunk appends to it — or the transcript at this path was
           rewritten, compacted or replaced at the same length, and the cached
           rows are dropped for a fresh read rather than painted over (#1821).
           A chunk that carries only PART of the anchor (a batch that ran out
           of byte budget) settles nothing: it is matched as far as it goes and
           the rest of the anchor waits for the next one. */
        let data = chunk.data;
        if (anchorRef.current) {
          const anchor = anchorRef.current;
          const short = chunk.size < offsetRef.current + utf8len(anchor);
          if (short || (data && chunk.start !== offsetRef.current)) {
            discardRestored(target);
          } else if (!data) {
            /* Nothing delivered yet: the anchor stays pending. */
          } else if (data.startsWith(anchor)) {
            offsetRef.current += utf8len(anchor);
            anchorRef.current = "";
            data = data.slice(anchor.length);
          } else if (anchor.startsWith(data)) {
            offsetRef.current += utf8len(data);
            anchorRef.current = anchor.slice(data.length);
            data = "";
          } else {
            discardRestored(target);
          }
        }
        if (data) {
          /* A chunk that begins past where this window left off — the first
             read of a large file, or the bounded catch-up jumping a stale
             subscriber forward — starts inside a record whose head was never
             delivered. Drop through its first newline, and drop whatever
             partial the previous chunk left behind, so no half record ever
             reaches the parser as a line (#1498). */
          const resumed = firstRef.current || chunk.start > offsetRef.current;
          data = (resumed ? "" : tailRef.current) + data;
          tailRef.current = "";
          if (firstRef.current) startRef.current = chunk.start;
          if (resumed && chunk.start > 0) {
            const nl = data.indexOf("\n");
            const skipped = nl >= 0 ? data.slice(0, nl + 1) : data;
            if (firstRef.current) startRef.current = chunk.start + utf8len(skipped);
            data = nl >= 0 ? data.slice(nl + 1) : "";
          }
          if (firstRef.current) updateHasMore(target, startRef.current > 0);
          const parts = data.split("\n");
          tailRef.current = parts.pop() ?? "";
          const complete = parts.map((line) => line.trim()).filter(Boolean);
          if (offsetRef.current === 0) {
            const rebase = rebaseRef.current;
            rebaseRef.current = null;
            updateWin(target, { lines: complete, start: rebase === null ? 0 : rebase - complete.length });
          }
          else if (complete.length) {
            const prev = winRef.current;
            const merged = prev.lines.concat(complete);
            const capNow = capRef.current;
            updateWin(target, capNow > 0 && merged.length > capNow
              ? { lines: merged.slice(-capNow), start: prev.start + (merged.length - capNow) }
              : { lines: merged, start: prev.start });
          }
          firstRef.current = false;
        }
        offsetRef.current = chunk.offset;
        sizeRef.current = chunk.size;
        const next: Partial<Omit<TailView, "path">> = { size: chunk.size, error: null, loading: false };
        /* Idle polls must not re-render every pane every 1.2s: the tick time
           moves only when bytes actually arrived (status reads "last data"). */
        if (data) {
          tickTimeRef.current = new Date();
          next.tickTime = tickTimeRef.current;
        }
        healthyChunk.current = true;
        patch(target, next);
        saveSnapshot(target);
      },
    });
    return () => {
      alive = false;
      unsubscribe();
    };
  }, [path, paused, pausedInput]);

  const loadOlder = useCallback(async (): Promise<number> => {
    if (!path || olderBusyRef.current || startRef.current <= 0) return 0;
    const target = path;
    olderBusyRef.current = true;
    setLoadingOlder(true);
    const gen = genRef.current;
    const revision = revisionRef.current;
    try {
      let text = "";
      let start = startRef.current;
      // A chunk may end mid-line; hop further back until the first newline shows up.
      for (let hop = 0; hop < OLDER_CHUNK_HOPS; hop += 1) {
        const snapshot = revision ? `&revision=${encodeURIComponent(revision)}` : "";
        const res = await fetch(`/api/log?path=${encodeURIComponent(target)}&before=${start}&bytes=${OLDER_PAGE_BYTES}${snapshot}`);
        const json = (await res.json()) as LogChunk | { error?: string };
        if (gen !== genRef.current || revision !== revisionRef.current) return 0;
        if ("error" in json && json.error) return 0;
        const chunk = json as LogChunk;
        text = chunk.data + text;
        start = chunk.start;
        /* The chunk ends at a known line boundary, so the trailing newline is
           always there; progress needs one that CLOSES a line inside the chunk. */
        if (start === 0 || text.slice(0, -1).includes("\n")) break;
      }
      let newStart = start;
      if (start > 0) {
        const nl = text.indexOf("\n");
        if (nl < 0 || nl === text.length - 1) return 0;
        newStart = start + utf8len(text.slice(0, nl + 1));
        text = text.slice(nl + 1);
      }
      const parts = text.split("\n");
      if (parts.at(-1) === "") parts.pop();
      const complete = parts.map((line) => line.trim()).filter(Boolean);
      startRef.current = newStart;
      updateHasMore(target, newStart > 0);
      if (complete.length) {
        const prev = winRef.current;
        updateWin(target, { lines: complete.concat(prev.lines), start: prev.start - complete.length });
        setPrependGen((value) => value + 1);
      }
      saveSnapshot(target);
      return complete.length;
    } catch {
      return 0;
    } finally {
      olderBusyRef.current = false;
      setLoadingOlder(false);
    }
  }, [path]);

  return {
    lines: view.win.lines,
    linesStart: view.win.start,
    size: view.size,
    loading: view.loading,
    error: view.error,
    tickTime: view.tickTime,
    paused,
    setPaused,
    clear,
    hasMore: view.hasMore,
    loadingOlder,
    loadOlder,
    prependGen,
  };
}
