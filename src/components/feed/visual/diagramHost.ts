import {
  DIAGRAM_FRAME_BASE, DIAGRAM_FRAME_ENTRY, DIAGRAM_FRAME_SANDBOX, DIAGRAM_LIMITS, diagramNodeTooLarge, diagramRepeatsByName,
  type DiagramBox, type DiagramReply, type DiagramRequest, type DiagramTheme,
} from "@/diagram-frame/protocol";

import { checkDiagramSvg, withDiagramGround } from "./diagramSvg";
import { readBoxes } from "./diagramView";

/*
 * The Viewer's side of diagram rendering
 * (docs/investigations/intelligent-ui.md, section 3, "Diagrams" and "The
 * budget for a diagram"). One hidden, sandboxed render frame per conversation
 * view; text in, text out over one MessageChannel port; one render at a time,
 * started only while the feed is at rest; a 2 s deadline the host measures;
 * a bounded cache of drawn SVG.
 */

export type DiagramOutcome =
  /** `room` is the width the drawing was laid out for; `refitted` says the usual layout was too wide for it and this is a closer one. */
  | { state: "drawn"; svg: string; width: number; height: number; title: string; type: string; cached: boolean; boxes: DiagramBox[]; room: number; refitted: boolean }
  | { state: "raw"; reason: string }
  /** Automatic rendering stopped after two expiries: the row offers a "draw" control. */
  | { state: "manual" };

export interface DiagramTraceEntry {
  at: number;
  event: "frame-mounted" | "frame-ready" | "queued" | "held" | "start" | "drawn" | "refused" | "expired" | "frame-removed" | "cache-hit" | "auto-stopped";
  source: number;
  ms?: number;
  detail?: string;
}

/** What the host did, newest last and bounded: read by monitoring and by the rendered-evidence driver. */
export const diagramTrace: DiagramTraceEntry[] = [];
/** When the view last scrolled or took input, on the trace's clock: a render starts no sooner than 200 ms after it. */
export const diagramActivity = { at: 0 };
function trace(entry: Omit<DiagramTraceEntry, "at">): void {
  diagramTrace.push({ at: Math.round(performance.now()), ...entry });
  if (diagramTrace.length > 400) diagramTrace.splice(0, diagramTrace.length - 400);
}

/** A short stable number for a source, for the trace only. */
function sourceId(source: string): number {
  let hash = 2166136261;
  for (let i = 0; i < source.length; i++) hash = Math.imul(hash ^ source.charCodeAt(i), 16777619);
  return hash >>> 0;
}

/** Why the host refuses a source before anything is sent, or null. */
export function diagramInputRefusal(source: string): string | null {
  if (new TextEncoder().encode(source).length > DIAGRAM_LIMITS.sourceBytes) return "source_bytes";
  if (source.split("\n").length > DIAGRAM_LIMITS.sourceLines) return "source_lines";
  if (diagramRepeatsByName(source)) return "source_names";
  if (diagramNodeTooLarge(source)) return "node_size";
  return null;
}

/* ---------- the cache: by source and theme, 64 entries and 8 MiB, least recently used first out ---------- */

export const DIAGRAM_CACHE = { entries: 64, bytes: 8 * 1024 * 1024 } as const;
const CACHE_ENTRIES = DIAGRAM_CACHE.entries;
const CACHE_BYTES = DIAGRAM_CACHE.bytes;
export type Drawn = Extract<DiagramOutcome, { state: "drawn" }>;

/** Whether another layout could show this drawing better in `room`: it no longer fits, or was drawn close for a room that has since grown. */
export function outgrown(drawn: Drawn, room: number): boolean {
  if (Math.abs(room - drawn.room) <= ROOM_SLACK) return false;
  if (room > drawn.room) return drawn.refitted;
  return drawn.width > room;
}
/** A pane a few px wider or narrower is the same room: the drawing is only scaled. */
const ROOM_SLACK = 12;
const cache = new Map<string, Drawn>();
let cacheBytes = 0;

function cacheKey(themeKey: string, source: string): string {
  return `${themeKey}\0${source}`;
}

export function cachedDiagram(themeKey: string, source: string): Drawn | null {
  const key = cacheKey(themeKey, source);
  const found = cache.get(key);
  if (!found) return null;
  cache.delete(key);
  cache.set(key, found);
  return { ...found, cached: true };
}

/** Keeps a drawn diagram; the least recently used entries leave once the cache is over either bound. */
export function rememberDiagram(themeKey: string, source: string, drawn: Drawn): void {
  const key = cacheKey(themeKey, source);
  const old = cache.get(key);
  if (old) { cacheBytes -= old.svg.length; cache.delete(key); }
  cache.set(key, drawn);
  cacheBytes += drawn.svg.length;
  for (const [oldest, entry] of cache) {
    if (cache.size <= CACHE_ENTRIES && cacheBytes <= CACHE_BYTES) break;
    cache.delete(oldest);
    cacheBytes -= entry.svg.length;
  }
}

/** What the cache holds now: read by the unit cases and by monitoring. */
export function diagramCacheSize(): { entries: number; bytes: number } {
  return { entries: cache.size, bytes: cacheBytes };
}

export function clearDiagramCacheForTests(): void {
  cache.clear();
  cacheBytes = 0;
}

/* ---------- the frame ---------- */

/** The frame document: no image, font, connection or frame source; scripts only from the renderer's own path. */
export function diagramFrameDocument(assetOrigin: string): string {
  const base = `${assetOrigin}${DIAGRAM_FRAME_BASE}`;
  return "<!doctype html><html><head><meta charset=\"utf-8\">"
    + `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src ${base}; style-src 'unsafe-inline'">`
    + "</head><body>"
    /* An ES module fetched anonymously: no cookie and no Authorization leave with it or with its imports. */
    + `<script type="module" crossorigin="anonymous" src="${base}${DIAGRAM_FRAME_ENTRY}"></script>`
    + "</body></html>";
}

interface Job {
  source: string;
  room: number;
  theme: DiagramTheme;
  themeKey: string;
  manual: boolean;
  settle: (outcome: DiagramOutcome) => void;
  cancelled: boolean;
}

const QUIET_MS = 200;
const FRAME_START_MS = 15_000;
const ACTIVITY = ["scroll", "wheel", "touchmove", "pointerdown", "keydown"] as const;

export class DiagramHost {
  private frame: HTMLIFrameElement | null = null;
  private port: Promise<MessagePort | null> | null = null;
  private queue: Job[] = [];
  private running = false;
  private timer: number | null = null;
  private lastActivity = 0;
  private nextId = 1;
  private expiries = 0;
  private overBudget = new Set<string>();
  private disposed = false;
  private held = 0;
  private lastActivityType = "";
  private readonly onActivity = (event: Event) => { this.lastActivity = performance.now(); this.lastActivityType = event.type; diagramActivity.at = Math.round(this.lastActivity); };

  constructor(private readonly assetOrigin: string = window.location.origin) {
    for (const type of ACTIVITY) window.addEventListener(type, this.onActivity, { capture: true, passive: true });
  }

  /** Automatic rendering has stopped in this view: two renders expired. */
  get stopped(): boolean {
    return this.expiries >= 2;
  }

  /**
   * Draws `source`, or says why not. The promise always settles; `cancel`
   * withdraws a request that has not started (the row left the view).
   */
  request(source: string, theme: DiagramTheme, themeKey: string, room: number, manual = false): { outcome: Promise<DiagramOutcome>; cancel: () => void } {
    const refusal = diagramInputRefusal(source);
    if (refusal) return { outcome: Promise.resolve({ state: "raw", reason: refusal }), cancel() {} };
    const hit = cachedDiagram(themeKey, source);
    if (hit && !outgrown(hit, room)) {
      trace({ event: "cache-hit", source: sourceId(source) });
      return { outcome: Promise.resolve(hit), cancel() {} };
    }
    if (this.overBudget.has(source)) return { outcome: Promise.resolve({ state: "raw", reason: "over_budget" }), cancel() {} };
    if (this.stopped && !manual) return { outcome: Promise.resolve({ state: "manual" }), cancel() {} };
    let job!: Job;
    const outcome = new Promise<DiagramOutcome>((settle) => {
      job = { source, room, theme, themeKey, manual, settle, cancelled: false };
    });
    if (manual) this.queue.unshift(job); else this.queue.push(job);
    trace({ event: "queued", source: sourceId(source) });
    this.pump();
    return {
      outcome,
      cancel: () => {
        job.cancelled = true;
        this.queue = this.queue.filter((queued) => queued !== job);
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const type of ACTIVITY) window.removeEventListener(type, this.onActivity, { capture: true });
    if (this.timer !== null) window.clearTimeout(this.timer);
    for (const job of this.queue.splice(0)) job.settle({ state: "raw", reason: "view_closed" });
    this.removeFrame();
  }

  /** Starts the next render once nothing runs and the feed has seen no scroll or input for 200 ms. */
  private pump(): void {
    if (this.disposed || this.running || !this.queue.length || this.timer !== null) return;
    const wait = QUIET_MS - (performance.now() - this.lastActivity);
    if (wait > 0) {
      /* Slow or blocked work says so: a queue the reader's scrolling has held for five seconds is on the record. */
      if (++this.held % 25 === 0) trace({ event: "held", source: 0, detail: `${this.held} waits, last activity ${this.lastActivityType}` });
      this.timer = window.setTimeout(() => { this.timer = null; this.pump(); }, wait + 1);
      return;
    }
    this.held = 0;
    const job = this.queue.shift()!;
    this.running = true;
    void this.run(job).then((outcome) => {
      this.running = false;
      if (!job.cancelled || outcome.state === "drawn") job.settle(outcome);
      if (this.stopped) {
        /* The remaining diagrams show their source with a "draw" control. */
        const waiting = this.queue.filter((queued) => !queued.manual);
        this.queue = this.queue.filter((queued) => queued.manual);
        if (waiting.length) trace({ event: "auto-stopped", source: 0, detail: String(waiting.length) });
        for (const queued of waiting) queued.settle({ state: "manual" });
      }
      this.pump();
    });
  }

  private async run(job: Job): Promise<DiagramOutcome> {
    const id = sourceId(job.source);
    const port = await this.ensureFrame();
    if (!port) return { state: "raw", reason: "frame_unavailable" };
    const request: DiagramRequest = { id: this.nextId++, source: job.source, theme: job.theme, room: job.room };
    const started = performance.now();
    trace({ event: "start", source: id });
    const reply = await new Promise<DiagramReply | null>((resolve) => {
      const deadline = window.setTimeout(() => {
        port.removeEventListener("message", listen);
        resolve(null);
      }, DIAGRAM_LIMITS.deadlineMs);
      const listen = (event: MessageEvent<DiagramReply>) => {
        if (event.data?.id !== request.id) return;
        port.removeEventListener("message", listen);
        window.clearTimeout(deadline);
        /* A reply the event loop delivered after the deadline is late all the same. */
        resolve(performance.now() - started > DIAGRAM_LIMITS.deadlineMs ? null : event.data);
      };
      port.addEventListener("message", listen);
      port.postMessage(request);
    });
    const ms = Math.round(performance.now() - started);
    if (reply === null) {
      /* Expired: the result is dropped, the source is not tried again on this
         page, and the frame goes, which also empties whatever Mermaid queued. */
      this.expiries++;
      this.overBudget.add(job.source);
      trace({ event: "expired", source: id, ms });
      this.removeFrame();
      return { state: "raw", reason: "expired" };
    }
    if (!reply.ok) {
      trace({ event: "refused", source: id, ms, detail: reply.error });
      return { state: "raw", reason: reply.error };
    }
    if (typeof reply.svg !== "string") return { state: "raw", reason: "render_error" };
    const checked = checkDiagramSvg(reply.svg);
    if (!checked.ok) {
      trace({ event: "refused", source: id, ms, detail: `svg_${checked.reason}${checked.detail ? `:${checked.detail}` : ""}` });
      return { state: "raw", reason: `svg_${checked.reason}` };
    }
    const drawn: Drawn = {
      state: "drawn", svg: withDiagramGround(checked, job.theme.card), width: checked.width, height: checked.height,
      title: (typeof reply.title === "string" && reply.title) || checked.title, type: String(reply.type), cached: false,
      boxes: readBoxes(reply.boxes, checked.width, checked.height), room: job.room, refitted: reply.refitted === true,
    };
    rememberDiagram(job.themeKey, job.source, drawn);
    trace({ event: "drawn", source: id, ms, detail: `${reply.type} parse ${reply.parseMs} render ${reply.renderMs} ${JSON.stringify(reply.counts)}` });
    return drawn;
  }

  private ensureFrame(): Promise<MessagePort | null> {
    if (this.port) return this.port;
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", DIAGRAM_FRAME_SANDBOX);
    frame.setAttribute("aria-hidden", "true");
    frame.setAttribute("data-diagram-frame", "");
    frame.tabIndex = -1;
    /* Laid out (Mermaid measures text) and never seen. */
    frame.style.cssText = "position:fixed;left:-10000px;top:0;width:1024px;height:768px;border:0;opacity:0;pointer-events:none";
    frame.srcdoc = diagramFrameDocument(this.assetOrigin);
    const mounted = performance.now();
    this.frame = frame;
    this.port = new Promise<MessagePort | null>((resolve) => {
      const giveUp = window.setTimeout(() => {
        window.removeEventListener("message", onReady);
        if (this.frame === frame) this.removeFrame();
        resolve(null);
      }, FRAME_START_MS);
      const onReady = (event: MessageEvent) => {
        /* Nothing from the frame is evaluated: only its identity and one fixed word are read. */
        if (event.source !== frame.contentWindow || event.data !== "llv-diagram-ready") return;
        window.removeEventListener("message", onReady);
        window.clearTimeout(giveUp);
        const channel = new MessageChannel();
        channel.port1.start();
        frame.contentWindow!.postMessage("llv-diagram-port", "*", [channel.port2]);
        trace({ event: "frame-ready", source: 0, ms: Math.round(performance.now() - mounted) });
        resolve(channel.port1);
      };
      window.addEventListener("message", onReady);
    });
    document.body.appendChild(frame);
    trace({ event: "frame-mounted", source: 0 });
    return this.port;
  }

  private removeFrame(): void {
    const port = this.port;
    this.port = null;
    void port?.then((open) => open?.close());
    if (this.frame) {
      this.frame.remove();
      this.frame = null;
      trace({ event: "frame-removed", source: 0 });
    }
  }
}

/* ---------- theme ---------- */

let probe: CanvasRenderingContext2D | null = null;

/** Any CSS colour as #rrggbb: Mermaid's colour maths reads hex, and tokens may be written in any colour space. */
function hex(value: string, fallback: string): string {
  probe ??= document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (!probe || !value) return fallback;
  probe.clearRect(0, 0, 1, 1);
  probe.fillStyle = "#000";
  probe.fillStyle = value;
  probe.fillRect(0, 0, 1, 1);
  const [r, g, b] = probe.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * What says which theme the document is in, read without touching layout or
 * a canvas: it is asked on every render of every diagram.
 */
export function diagramThemeKey(): string {
  const root = document.documentElement;
  return `${root.dataset.theme ?? ""}|${root.className}|${root.getAttribute("style") ?? ""}|${window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"}`;
}

let themeMemo: { key: string; theme: DiagramTheme } | null = null;

/** The computed token colours and the system font stack a diagram is drawn with, resolved once per theme. */
export function readDiagramTheme(): { theme: DiagramTheme; key: string } {
  const key = diagramThemeKey();
  if (themeMemo?.key === key) return themeMemo;
  const style = getComputedStyle(document.documentElement);
  const token = (name: string, fallback: string) => hex(style.getPropertyValue(name).trim(), fallback);
  const card = token("--surface-card", "#ffffff");
  const [r, g, b] = [1, 3, 5].map((at) => Number.parseInt(card.slice(at, at + 2), 16));
  const theme: DiagramTheme = {
    dark: 0.2126 * r + 0.7152 * g + 0.0722 * b < 128,
    font: style.getPropertyValue("--font-sans").trim() || "system-ui, sans-serif",
    canvas: token("--surface-canvas", "#f4f4f4"),
    card,
    sunken: token("--surface-sunken", "#eeeeee"),
    border: token("--border-default", "#cccccc"),
    strong: token("--border-strong", "#999999"),
    text: token("--color-primary", "#111111"),
    secondary: token("--color-secondary", "#555555"),
    accentSoft: token("--color-accent-soft", "#ececfb"),
  };
  return (themeMemo = { theme, key });
}
