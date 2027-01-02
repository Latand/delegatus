"use client";

import type { LogTailStreamResult } from "@/lib/logTailStream";
import { onStreamsResume, openEventStream, type EventStream } from "@/lib/streamMux/client";
import type { LogChunk } from "@/lib/types";

const POLL_MS = 1200;
const MAX_REQS = 64;
/* Subscription churn (panes scrolling in and out of view, a board relayout)
   coalesces into one stream reconnect on the long window. A subscriber
   arriving on a SETTLED stream — nothing reconnected for a full window — is
   the operator switching conversations (#1432): its pane is on screen now,
   blank or showing cached rows, and every millisecond before the stream
   carries it is a pane that is not live. That first arrival reconnects on
   the short window; anything arriving while a reconnect is still fresh
   coalesces on the long one, so churn can never exceed one prompt reconnect
   per long window. */
const RECONNECT_DEBOUNCE_MS = 300;
const PROMPT_RECONNECT_DEBOUNCE_MS = 40;
const SSE_RETRY_MS = 60_000;

export type LogBusResult = LogChunk | { error: string } | { transportError: true };

export interface LogSubscriber {
  path: string;
  /** Read at send time, so transport changes continue from the live offset. */
  getOffset(): number;
  getRevision?(): string | undefined;
  onChunk(result: LogBusResult): void;
}

const subs = new Set<LogSubscriber>();

function logRequest(sub: LogSubscriber, i: number) {
  return { id: String(i), path: sub.path, offset: sub.getOffset(), revision: sub.getRevision?.() };
}

let pollTimer: ReturnType<typeof setInterval> | null = null;
let sseRetryTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
/** When the pending reconnect fires; a shorter request moves it earlier. */
let reconnectDueAt = Number.POSITIVE_INFINITY;
/** When the stream last (re)connected — what "settled" is measured from. */
let streamStartedAt = Number.NEGATIVE_INFINITY;
let source: EventStream | null = null;
let inFlight = false;
let kickPending = false;
let kickScheduled = false;
let usingFallback = false;
let sseGeneration = 0;
let connectedSubs = new Map<string, LogSubscriber>();

function clearTimer<T extends ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>>(timer: T | null, clear: (timer: T) => void): null {
  if (timer) clear(timer);
  return null;
}

function closeSource(): void {
  sseGeneration += 1;
  source?.close();
  source = null;
  connectedSubs = new Map();
}

function stopPolling(): void {
  pollTimer = clearTimer(pollTimer, clearInterval);
}

function stopAllTransports(): void {
  closeSource();
  stopPolling();
  sseRetryTimer = clearTimer(sseRetryTimer, clearTimeout);
  reconnectTimer = clearTimer(reconnectTimer, clearTimeout);
  reconnectDueAt = Number.POSITIVE_INFINITY;
  streamStartedAt = Number.NEGATIVE_INFINITY;
  usingFallback = false;
  inFlight = false;
  kickPending = false;
  kickScheduled = false;
}

async function pollTick(): Promise<void> {
  if (subs.size === 0) return;
  if (inFlight) {
    kickPending = true;
    return;
  }
  inFlight = true;
  try {
    const batch = [...subs];
    for (let base = 0; base < batch.length; base += MAX_REQS) {
      const slice = batch.slice(base, base + MAX_REQS);
      const reqs = slice.map(logRequest);
      let chunks: Record<string, LogBusResult> = {};
      let transportError = false;
      try {
        const res = await fetch("/api/logs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ reqs }),
        });
        /* The route answers every read with 200; anything else (an access
           refusal, the update handoff, a crash) carries no chunk, and a feed
           with no rows would wait in its loading state forever. */
        if (!res.ok) throw new Error(`/api/logs answered ${res.status}`);
        const json = (await res.json()) as { chunks?: Record<string, LogBusResult> };
        chunks = json.chunks ?? {};
      } catch {
        transportError = true;
      }
      for (let i = 0; i < slice.length; i += 1) {
        const sub = slice[i];
        if (!subs.has(sub)) continue;
        if (transportError) sub.onChunk({ transportError: true });
        else {
          const chunk = chunks[String(i)];
          if (chunk) sub.onChunk(chunk);
        }
      }
    }
  } finally {
    inFlight = false;
    if (kickPending) {
      kickPending = false;
      void pollTick();
    }
  }
}

function kickPoll(): void {
  if (kickScheduled) return;
  kickScheduled = true;
  setTimeout(() => {
    kickScheduled = false;
    if (usingFallback) void pollTick();
  }, 0);
}

function startFallback(): void {
  if (subs.size === 0) return;
  closeSource();
  usingFallback = true;
  if (pollTimer === null) pollTimer = setInterval(() => void pollTick(), POLL_MS);
  kickPoll();
  sseRetryTimer = clearTimer(sseRetryTimer, clearTimeout);
  sseRetryTimer = setTimeout(() => {
    sseRetryTimer = null;
    if (subs.size === 0) return;
    usingFallback = false;
    stopPolling();
    scheduleSseReconnect(0);
  }, SSE_RETRY_MS);
}

function notifyTransportError(): void {
  for (const sub of subs) sub.onChunk({ transportError: true });
}

function deliverStreamChunk(id: string, chunk: LogTailStreamResult): void {
  const sub = connectedSubs.get(id);
  if (!sub || !subs.has(sub)) return;
  sub.onChunk(chunk);
}

function startSse(): void {
  reconnectTimer = clearTimer(reconnectTimer, clearTimeout);
  if (subs.size === 0) return;
  if (typeof EventSource === "undefined" || subs.size > MAX_REQS) {
    startFallback();
    return;
  }

  usingFallback = false;
  stopPolling();
  sseRetryTimer = clearTimer(sseRetryTimer, clearTimeout);
  reconnectDueAt = Number.POSITIVE_INFINITY;
  closeSource();

  streamStartedAt = Date.now();
  const generation = sseGeneration;
  const active = [...subs];
  const reqs = active.map(logRequest);
  connectedSubs = new Map(reqs.map((req, i) => [req.id, active[i]]));
  const url = `/api/logs/stream?subs=${encodeURIComponent(JSON.stringify(reqs))}`;
  const nextSource = openEventStream(url);
  source = nextSource;
  let opened = false;
  nextSource.addEventListener("open", () => { opened = true; });

  nextSource.addEventListener("chunk", (event) => {
    if (generation !== sseGeneration || nextSource !== source) return;
    let payload: { id?: unknown; chunk?: unknown };
    try {
      payload = JSON.parse(event.data) as { id?: unknown; chunk?: unknown };
    } catch {
      return;
    }
    if (typeof payload.id !== "string" || !payload.chunk || typeof payload.chunk !== "object") return;
    deliverStreamChunk(payload.id, payload.chunk as LogTailStreamResult);
  });

  /* A stream that never opened has told the feeds nothing yet: the polled
     route answers at once, and its own failure is what they hear. A feed
     with no rows would otherwise draw the error for the frame before. */
  nextSource.onerror = () => {
    if (generation !== sseGeneration || nextSource !== source) return;
    if (opened) notifyTransportError();
    startFallback();
  };
}

/* A page back from the back/forward cache let its stream go while it was away (src/lib/streamMux/client.ts).
   The stream it had was opened at the offsets of that moment, and the panes have read past them since; it
   is opened afresh from where each pane is, at once, rather than reported as a server that went away. */
onStreamsResume(() => {
  if (!source || usingFallback) return;
  closeSource();
  scheduleSseReconnect(0);
});

function scheduleSseReconnect(delay = RECONNECT_DEBOUNCE_MS): void {
  if (usingFallback) {
    kickPoll();
    return;
  }
  const dueAt = Date.now() + delay;
  /* A pending reconnect that already fires no later than this request keeps
     its slot: a burst of subscribers still produces exactly one connection. */
  if (reconnectTimer !== null && reconnectDueAt <= dueAt) return;
  reconnectTimer = clearTimer(reconnectTimer, clearTimeout);
  reconnectDueAt = dueAt;
  reconnectTimer = setTimeout(() => {
    reconnectDueAt = Number.POSITIVE_INFINITY;
    startSse();
  }, delay);
}

export function subscribeLog(sub: LogSubscriber): () => void {
  subs.add(sub);
  if (usingFallback) {
    if (pollTimer === null) pollTimer = setInterval(() => void pollTick(), POLL_MS);
    kickPoll();
  } else {
    const settled = Date.now() - streamStartedAt >= RECONNECT_DEBOUNCE_MS;
    // The first pane has no transport to interrupt. Batch the mounts of
    // this turn, keeping both debounce windows for an existing stream.
    scheduleSseReconnect(!source ? 0 : settled ? PROMPT_RECONNECT_DEBOUNCE_MS : RECONNECT_DEBOUNCE_MS);
  }
  return () => {
    subs.delete(sub);
    if (subs.size === 0) {
      stopAllTransports();
      return;
    }
    if (usingFallback) kickPoll();
    else scheduleSseReconnect();
  };
}
