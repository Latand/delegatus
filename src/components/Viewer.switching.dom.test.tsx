/**
 * Switching profile and regression pins for issue #1432: switching between
 * conversations and between projects must be smooth and fast, measured.
 *
 * The real Viewer mounts here under fake timers over an invented corpus of
 * three conversation shapes (short, long, tool-heavy) in two projects (see
 * `switchingFixtures`). Every step records three things:
 *
 *   - virtual ms: how much fake time had to pass before the milestone showed
 *     (0 = it was on screen in the same synchronous flush as the gesture);
 *   - real ms: wall time since the gesture, read from the OS clock through a
 *     subprocess (every in-process clock is fake here) — nothing sleeps for
 *     real, so this is the work React, the parser and the layout did;
 *   - render counts: mounts and re-renders per component from the DevTools
 *     commit hook, so a switch that rebuilds the dashboard or re-renders every
 *     card is caught even when it is fast on this machine.
 *
 * The table is printed at the end so the same file produces the before and
 * after rows of the PR profile.
 */
import { afterAll, afterEach, beforeEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import { installRenderProbe } from "@/test-helpers/renderProbe";
import { appendedLine, fileEntryFor, switchingCorpus, transcriptText } from "@/test-helpers/switchingFixtures";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import { en } from "@/lib/i18n/en";
import type { FileEntry, LogChunk } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { kanbanCardsOpenByDefault, setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
const previousCardsOpenByDefault = kanbanCardsOpenByDefault();
setKanbanCardsOpenByDefault(true);

installActEnv();
/* Before react-dom loads: the renderer reads the DevTools hook once. */
const probe = installRenderProbe();

const dom = new Window({ url: "http://localhost/" });
let mobile = false;
const matchMedia = (query: string) => ({
  matches: mobile && (String(query) === MOBILE_LAYOUT_QUERY || String(query).includes("pointer: coarse")),
  media: String(query),
  onchange: null,
  addListener() {},
  removeListener() {},
  addEventListener() {},
  removeEventListener() {},
  dispatchEvent() { return false; },
});
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  location: dom.location,
  history: dom.history,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  TouchEvent: dom.TouchEvent,
  MutationObserver: dom.MutationObserver,
  /* The board camera reads its viewport size from the first ResizeObserver
     callback; without one it fits the world into a 0×0 box, zooms out to the
     floor and puts every pane to sleep (dormant), so no feed ever subscribes. */
  ResizeObserver: class {
    constructor(private readonly callback: (entries: Array<{ target: Element; contentRect: DOMRect }>) => void) {}
    observe(target: Element) { this.callback([{ target, contentRect: target.getBoundingClientRect() }]); }
    unobserve() {}
    disconnect() {}
  },
  /* Every pane is on screen: BranchPane pauses the feed of a pane its observer
     has not reported visible. Deliver the target after observe returns, as the
     browser does, so the observer has registered its callback first. */
  IntersectionObserver: class {
    private targets = new Set<Element>();
    constructor(private readonly callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {}
    observe(target: Element) {
      this.targets.add(target);
      queueMicrotask(() => {
        if (this.targets.has(target)) this.callback([{ target, isIntersecting: true }]);
      });
    }
    unobserve(target: Element) { this.targets.delete(target); }
    disconnect() { this.targets.clear(); }
    takeRecords() { return []; }
  },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  matchMedia,
});
Object.assign(dom, { matchMedia });
(dom.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({ cancel() {}, addEventListener() {} });
(dom.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
/* happy-dom lays nothing out: every rect is 0×0. The board viewport is the one
   element whose size decides behaviour (the camera's fit and the dormant
   threshold), so it alone reports a desktop-sized box. */
const BOARD_RECT = { x: 0, y: 0, left: 0, top: 0, right: 1200, bottom: 800, width: 1200, height: 800, toJSON() {} };
const elementPrototype = dom.HTMLElement.prototype as unknown as { getBoundingClientRect(this: HTMLElement): unknown };
const realRect = elementPrototype.getBoundingClientRect;
elementPrototype.getBoundingClientRect = function (this: HTMLElement) {
  if ((this.getAttribute("aria-label") ?? "").startsWith("Agent board")) return BOARD_RECT;
  return realRect.call(this);
};

const { setRuntimeUiEnabledForTests } = await import("@/hooks/runtimeBus");

const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { Viewer } = await import("./Viewer");
const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
const { resetLogTailCacheForTests } = await import("@/hooks/useLogTail");
const { resetFeedSessionPoolForTests } = await import("./feed/sessionPool");
const { resetPendingOpensForTest, resetSelectionSessionsForTest } = await import("@/hooks/useBoardState");
const { OPEN_KEY } = await import("./orchestrator/OrchestratorDock");
const { getMobileNav, resetMobileNavForTests } = await import("./mobile/mobileNav");

/* ── corpus ─────────────────────────────────────────────────────────────── */

const corpus = switchingCorpus();
const byShape = (project: string, shape: string) => corpus.find((entry) => entry.project === project && entry.shape === shape)!;
const SHORT = byShape("alpha", "short");
const LONG = byShape("alpha", "long");
const TOOLS = byShape("alpha", "toolheavy");
const BETA_A = byShape("beta", "short");
const BETA_B = byShape("beta", "long");
/* Beyond the capped feed: served only to a pinned request, the way a deep link
   to an old conversation reaches the client. */
const GAMMA = { ...byShape("alpha", "short"), conversationId: "conv-alpha-gamma", path: "/sessions/alpha/gamma.jsonl", title: "Gamma archive" };

/** Live transcript bytes per path; a pushed tail record appends here. */
let transcripts = new Map<string, string>();
const bytes = (text: string) => new TextEncoder().encode(text).length;

function seedTranscripts(): void {
  transcripts = new Map([...corpus, GAMMA].map((entry) => [entry.path, transcriptText(entry.lines)]));
}

function tailChunk(path: string, offset: number): LogChunk | null {
  const text = transcripts.get(path) ?? "";
  const size = bytes(text);
  if (offset >= size) return null;
  return { data: text.slice(offset), offset: size, size, start: offset };
}

let appended = 0;
function appendRecord(path: string, project: string): void {
  appended += 1;
  transcripts.set(path, (transcripts.get(path) ?? "") + appendedLine(project, 5_000 + appended, String(appended)) + "\n");
}

/** Extra payload the badge test seeds: rows that need the operator, in both
    projects, and this project's pipelines. Reset before every test. */
let waiting: FileEntry[] = [];
let pipelines: unknown[] = [];

function allFiles(): FileEntry[] {
  return [
    ...waiting,
    fileEntryFor(SHORT),
    /* The long conversation continues the short one: its card carries the
       lineage chip, which is one of the `#c=` deep links the addendum names. */
    fileEntryFor(LONG, { continues: { conversationId: SHORT.conversationId, path: SHORT.path, round: 1 } }),
    fileEntryFor(TOOLS),
    fileEntryFor(BETA_A),
    /* A cross-project link: a beta card that continues the alpha tool run. */
    fileEntryFor(BETA_B, { continues: { conversationId: TOOLS.conversationId, path: TOOLS.path, round: 2 } }),
  ];
}

const projectCatalog = [
  { project: "alpha", smt: 4_102_488_000, conversations: 4 },
  { project: "beta", smt: 4_102_487_000, conversations: 2 },
];

/* ── transport doubles ──────────────────────────────────────────────────── */

/** Server-side latency the fake transport charges every response. */
const RTT_MS = 20;
/** The log bus reconnects its stream on a short window for a subscriber that
    arrives on a settled stream (a switch), the long one for churn. */
const PROMPT_RECONNECT_MS = 40;

let boards: Record<string, BoardProjectStateV1> = {};
const emptyBoard = (): BoardProjectStateV1 => ({
  schemaVersion: 1,
  revision: 0,
  updatedAt: new Date(0).toISOString(),
  pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: null, taskPanelOpen: false },
});
function seededBoard(manual: string[]): BoardProjectStateV1 {
  return { ...emptyBoard(), revision: 1, explicitManual: manual, prefs: { ...emptyBoard().prefs, manual } };
}

const requests: string[] = [];
const presenceRequests: string[] = [];
let presentationWrite: (() => Promise<Response>) | null = null;
const delayed = <T,>(value: T): Promise<T> => new Promise((resolve) => setTimeout(() => resolve(value), RTT_MS));

globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.startsWith("/api/files") && method === "HEAD") {
    presenceRequests.push(url);
    return delayed(new Response(null, { status: 200 }));
  }
  requests.push(url);
  if (url === "/api/projects/settings" && method === "PUT" && presentationWrite) return presentationWrite();
  if (url.startsWith("/api/files")) {
    const pin = new URL(url, "http://localhost").searchParams.get("path") ?? "";
    const files = pin === GAMMA.conversationId || pin === GAMMA.path ? [...allFiles(), fileEntryFor(GAMMA)] : allFiles();
    return delayed(Response.json({ files, projectCatalog, flows: [], pipelines, workflows: [], tasks: [], systemHealth: {} }));
  }
  if (url.startsWith("/api/board")) {
    if (method === "GET") {
      const project = new URL(url, "http://localhost").searchParams.get("project") ?? "";
      return delayed(Response.json({ ok: true, board: boards[project] ?? emptyBoard() }));
    }
    const body = JSON.parse(String(init?.body)) as { project: string; mutations?: BoardMutationV1[] };
    const current = boards[body.project] ?? emptyBoard();
    const reduced = applyBoardMutations(current, body.mutations ?? []);
    const next = { ...reduced, schemaVersion: 1 as const, revision: current.revision + 1, updatedAt: new Date(0).toISOString(), pathAliases: reduced.pathAliases ?? {} };
    boards[body.project] = next;
    return delayed(Response.json({ ok: true, applied: true, board: next }));
  }
  if (url === "/api/logs" && method === "POST") {
    const { reqs } = JSON.parse(String(init?.body)) as { reqs: Array<{ id: string; path: string; offset: number }> };
    const chunks: Record<string, LogChunk> = {};
    for (const req of reqs) {
      const size = bytes(transcripts.get(req.path) ?? "");
      chunks[req.id] = tailChunk(req.path, req.offset) ?? { data: "", offset: size, size, start: req.offset };
    }
    return delayed(Response.json({ chunks }));
  }
  if (url.startsWith("/api/log?")) return delayed(Response.json({ data: "", offset: 0, start: 0, size: 0 }));
  return delayed(new Response("not found", { status: 404 }));
}) as unknown as typeof fetch;

/**
 * The tail stream as the browser sees it: one EventSource per subscription
 * set, answering each subscription from its offset after RTT_MS, and pushing
 * whatever `appendRecord` added when the test says the tail moved.
 */
class FakeEventSource {
  static open: FakeEventSource[] = [];
  static connects = 0;
  private listeners = new Map<string, Set<(event: { data: string }) => void>>();
  private closed = false;
  readonly subs: Array<{ id: string; path: string; offset: number }>;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    FakeEventSource.connects += 1;
    this.subs = JSON.parse(new URL(url, "http://localhost").searchParams.get("subs") ?? "[]") as FakeEventSource["subs"];
    FakeEventSource.open.push(this);
    setTimeout(() => {
      if (this.closed) return;
      for (const sub of this.subs) this.deliver(sub);
    }, RTT_MS);
  }
  addEventListener(type: string, listener: (event: { data: string }) => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(listener);
    this.listeners.set(type, set);
  }
  removeEventListener(type: string, listener: (event: { data: string }) => void): void {
    this.listeners.get(type)?.delete(listener);
  }
  close(): void {
    this.closed = true;
    FakeEventSource.open = FakeEventSource.open.filter((source) => source !== this);
  }
  private deliver(sub: { id: string; path: string; offset: number }): void {
    const chunk = tailChunk(sub.path, sub.offset);
    if (!chunk) return;
    sub.offset = chunk.offset;
    for (const listener of this.listeners.get("chunk") ?? []) listener({ data: JSON.stringify({ id: sub.id, chunk }) });
  }
  /** The tail of `path` grew: every open subscription for it gets the delta after RTT_MS. */
  static push(path: string): void {
    for (const source of [...FakeEventSource.open]) {
      for (const sub of source.subs) {
        if (sub.path !== path) continue;
        setTimeout(() => { if (!source.closed) source.deliver(sub); }, RTT_MS);
      }
    }
  }
}
(globalThis as { EventSource?: unknown }).EventSource = FakeEventSource;

/* ── clock, settling, measurement ───────────────────────────────────────── */

/* Under bun's fake timers EVERY in-process clock — Date, performance,
   process.hrtime, Bun.nanoseconds — advances only with the fake time, so real
   CPU cost is unmeasurable from JS. A subprocess reads the OS clock (~1 ms per
   read); it is read once at the start of a step and once at each milestone,
   never inside the settle loop. Nothing here sleeps for real, so the elapsed
   real time of a step is the work React, the parser and the layout did. */
function realNowMs(): number {
  return Number(Buffer.from(Bun.spawnSync(["date", "+%s%N"]).stdout).toString().trim()) / 1e6;
}
let stepStartedAt = realNowMs();
/** Start a measured step: render counts and the real clock both restart. */
function beginStep(): void {
  probe.reset();
  stepStartedAt = realNowMs();
}
async function flush(): Promise<void> {
  await act(async () => {
    for (let round = 0; round < 12; round += 1) await Promise.resolve();
  });
}
/** Let `ms` of fake time pass, then settle. */
async function advance(ms: number): Promise<void> {
  await act(async () => {
    jest.advanceTimersByTime(ms);
    for (let round = 0; round < 12; round += 1) await Promise.resolve();
  });
  await flush();
}

interface Milestone {
  virtualMs: number;
  /** Real milliseconds since `beginStep`, cumulative within the step. */
  workMs: number;
}
let currentHost: HTMLElement | null = null;
/** What the harness can see when a milestone never arrives. */
function describeHost(): string {
  const host = currentHost;
  if (!host) return "no host";
  const nodes = Array.from(host.querySelectorAll("[data-scheme-node]")).map((element) => element.getAttribute("data-scheme-node"));
  const tails = Array.from(host.querySelectorAll("[data-tail-line-count]")).map((element) => element.getAttribute("data-tail-line-count"));
  return [
    `nodes=${JSON.stringify(nodes)}`,
    `skeleton=${host.querySelector('[role="status"][aria-busy="true"]') !== null}`,
    `feedRows=${host.querySelectorAll("[data-feed-kind]").length}`,
    `tailLineCounts=${JSON.stringify(tails)}`,
    `streams=${FakeEventSource.connects} open=${FakeEventSource.open.length}`,
    `requests=${JSON.stringify(requests.slice(-8))}`,
    `text=${(host.textContent ?? "").slice(0, 300)}`,
  ].join("\n");
}

/** Fake ms (in 5 ms steps) until `check` holds; throws after `maxMs`. */
async function until(check: () => boolean, maxMs = 5_000): Promise<Milestone> {
  await flush();
  let virtualMs = 0;
  while (!check()) {
    if (virtualMs >= maxMs) throw new Error(`milestone not reached within ${maxMs} virtual ms\n${describeHost()}`);
    await advance(5);
    virtualMs += 5;
  }
  return { virtualMs, workMs: realNowMs() - stepStartedAt };
}

interface Row {
  surface: string;
  step: string;
  virtualMs: number | string;
  workMs: number | string;
  renders: string;
}
const rows: Row[] = [];
const record = (surface: string, step: string, milestone: Milestone, renders = ""): void => {
  rows.push({ surface, step, virtualMs: milestone.virtualMs, workMs: Math.round(milestone.workMs), renders });
};

afterAll(() => {
  const header = "| surface | step | fake ms until on screen | real ms since gesture | renders / mounts |\n|---|---|---:|---:|---|";
  const body = rows.map((row) => `| ${row.surface} | ${row.step} | ${row.virtualMs} | ${row.workMs} | ${row.renders} |`).join("\n");
  console.log(`\n#1432 switching profile (bun DOM, fake timers)\n${header}\n${body}\n`);
  probe.uninstall();
  setKanbanCardsOpenByDefault(previousCardsOpenByDefault);
});

/* ── harness ────────────────────────────────────────────────────────────── */

let mounted: { unmount: () => void } | null = null;

beforeEach(() => {
  setRuntimeUiEnabledForTests(false);
  jest.useFakeTimers();
  mobile = false;
  seedTranscripts();
  waiting = [];
  pipelines = [];
  appended = 0;
  requests.length = 0;
  presenceRequests.length = 0;
  presentationWrite = null;
  FakeEventSource.open = [];
  FakeEventSource.connects = 0;
  boards = {
    alpha: seededBoard([SHORT.path, LONG.path, TOOLS.path]),
    beta: seededBoard([BETA_A.path, BETA_B.path]),
  };
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  dom.location.hash = "";
  document.body.replaceChildren();
  /* The phone shell's navigation store is one per tab and outlives a mount
     (mobile v2 lane 1), so a test that left a conversation screen on the stack
     would hand the next mount that screen instead of the board. */
  resetMobileNavForTests();
  resetFilesClientCacheForTests();
  resetLogTailCacheForTests();
  resetFeedSessionPoolForTests();
  resetPendingOpensForTest();
  resetSelectionSessionsForTest();
  beginStep();
});

afterEach(() => {
  if (mounted) {
    const root = mounted;
    mounted = null;
    act(() => { root.unmount(); });
  }
  document.body.replaceChildren();
  dom.location.hash = "";
  /* happy-dom delivers hashchange on a window timer. Under fake timers that
     timer only fires when advanced; leaving it pending across useRealTimers
     wedges every later hashchange in this process, so drain it now with no
     listeners left. */
  jest.advanceTimersByTime(50);
  jest.useRealTimers();
  setRuntimeUiEnabledForTests(null);
});

async function mountViewer(project: string): Promise<HTMLElement> {
  dom.localStorage.setItem("llvProject", project);
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await flush();
  currentHost = host as unknown as HTMLElement;
  return currentHost;
}

/* The desktop board is the kanban (#1695): each conversation has a card, and its transcript shows in the reader
   opened on it. The desktop profile opens, as remembered readers, the three conversations the scheme drew as
   panes, so every step below measures the same transcripts. */
const readerOf = (host: HTMLElement, path: string) => Array.from(host.querySelectorAll("[data-kanban-reader]"))
  .find((reader) => reader.matches(`[data-link-path="${path}"]`) || reader.querySelector(`[data-link-path="${path}"]`) !== null) ?? null;
/** The focus the Board moves: into the conversation's reader. */
const focusedOn = (host: HTMLElement, path: string) => {
  const reader = readerOf(host, path);
  return Boolean(reader && document.activeElement && reader.contains(document.activeElement as unknown as Node));
};
/* The card that holds the conversation's tile; its reader stands in the agent window, never in the card. */
const cardOf = (host: HTMLElement, path: string) => host.querySelector(`[data-member="${path}"]`)?.closest<HTMLElement>("[data-kanban-card]") ?? null;
function rememberReaders(project: string, entries: ReadonlyArray<{ path: string; conversationId?: string | null }>): void {
  dom.localStorage.setItem(`llv:kanban-readers:v1:${project}`, JSON.stringify(entries.map((entry) => ({ key: entry.conversationId ?? entry.path, path: entry.path, folded: false }))));
}
/* A conversation pane on either surface: the board card's section and the
   phone's focused pane both carry the transcript path as their link target. */
const pane = (host: HTMLElement, path: string) => host.querySelector(`[data-link-path="${path}"]`);
const feedRows = (host: HTMLElement, path: string) => pane(host, path)?.querySelectorAll("[data-feed-kind]").length ?? 0;
const tailLines = (scope: Element | null) => Number(scope?.querySelector("[data-tail-line-count]")?.getAttribute("data-tail-line-count") ?? "0");
const skeleton = (host: HTMLElement) => host.querySelector('[role="status"][aria-busy="true"]') !== null;
const railButton = (host: HTMLElement, label: string) =>
  host.querySelector<HTMLButtonElement>(`[data-rail-project="${label}"]`)!;
const currentRail = (host: HTMLElement) => host.querySelector('[data-rail-project][aria-current="page"]')?.getAttribute("data-rail-project") ?? "";

function dispatch(target: EventTarget, event: unknown): boolean {
  return target.dispatchEvent(event as Event);
}
async function click(element: Element): Promise<void> {
  await act(async () => {
    dispatch(element, new dom.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}
async function keydown(key: string): Promise<void> {
  await act(async () => {
    dispatch(window, new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}
/** A browser's default action on an in-document `#…` link: change the hash,
    unless the click was handled in-app. */
async function clickAnchor(anchor: HTMLAnchorElement): Promise<{ handledInApp: boolean }> {
  let handledInApp = false;
  await act(async () => {
    const event = new dom.MouseEvent("click", { bubbles: true, cancelable: true });
    const notPrevented = dispatch(anchor, event);
    handledInApp = !notPrevented;
    const href = anchor.getAttribute("href") ?? "";
    if (notPrevented && href.startsWith("#") && dom.location.hash !== href) dom.location.hash = href;
  });
  return { handledInApp };
}

/** Whether the cold feeds of every path have painted: rows in each card. */
const painted = (host: HTMLElement, paths: string[]) => paths.every((path) => feedRows(host, path) > 0);

async function mountAlphaDesktop(): Promise<{ host: HTMLElement; paint: Milestone }> {
  rememberReaders("alpha", [SHORT, LONG, TOOLS]);
  rememberReaders("beta", [BETA_A, BETA_B]);
  const host = await mountViewer("alpha");
  const paint = await until(() => painted(host, [SHORT.path, LONG.path, TOOLS.path]));
  /* Each feed still settles on its own timers for a moment after its first
     rows paint. Let that finish so a step counts only the renders it causes. */
  await advance(1_000);
  // 97aa4ac7c adds the own-message navigator on an animation frame; the
  // progressive initial window also finishes after the first rows paint.
  // Measure gestures only after those initial commits have finished.
  let quietFrames = 0;
  for (let frame = 0; frame < 20 && quietFrames < 2; frame += 1) {
    const commits = probe.snapshot().commits;
    await advance(16);
    quietFrames = probe.snapshot().commits === commits ? quietFrames + 1 : 0;
  }
  expect(quietFrames).toBe(2);
  return { host, paint };
}

/* ── desktop ────────────────────────────────────────────────────────────── */

test("desktop: an in-app «Open conversation» link focuses the target's reader without rebuilding the board", async () => {
  dom.localStorage.setItem(`${OPEN_KEY}:alpha`, "1");
  const { host, paint } = await mountAlphaDesktop();
  const boot = probe.snapshot();
  expect(boot.mounts.ProjectDashboardView ?? 0).toBe(1);
  /* On the Board the orchestrator is the seat above the columns: its panel mounts once, there, and the dock,
     which would give the same conversation a second composer, never mounts. */
  expect(boot.mounts.KanbanSeat ?? 0).toBe(1);
  expect(boot.mounts.OrchestratorPanel ?? 0).toBe(1);
  expect(boot.mounts.OrchestratorDock ?? 0).toBe(0);
  record("desktop", "mount → three readers painted (cold)", paint, `KanbanReader mounts ${boot.mounts.KanbanReader ?? 0}, LogFeed renders ${boot.renders.LogFeed ?? 0}`);

  /* The lineage chip in the long conversation deep-links the short one. */
  const chip = readerOf(host, LONG.path)?.querySelector("a[data-continues-chip]") as HTMLAnchorElement | null;
  expect(chip).not.toBeNull();
  beginStep();
  let sawSkeleton = false;
  const { handledInApp } = await clickAnchor(chip!);
  sawSkeleton ||= skeleton(host);
  const highlight = await until(() => {
    sawSkeleton ||= skeleton(host);
    return focusedOn(host, SHORT.path);
  });
  const after = probe.snapshot();
  const otherFeedRenders = [LONG.path, TOOLS.path].reduce((sum, path) => sum + probe.rendersFor("LogFeed", path), 0);
  record("desktop", "«Open conversation» link → target reader focused", highlight,
    `in-app ${handledInApp ? "yes" : "no (hash navigation)"}; skeleton ${sawSkeleton ? "shown" : "never"}; dashboard mounts +${after.mounts.ProjectDashboardView ?? 0}; seat mounts +${after.mounts.KanbanSeat ?? 0}; dock mounts +${after.mounts.OrchestratorDock ?? 0}; orchestrator panel mounts +${after.mounts.OrchestratorPanel ?? 0}; KanbanReader mounts +${after.mounts.KanbanReader ?? 0}; other readers' LogFeed renders ${otherFeedRenders}; /api/files requests ${requests.filter((url) => url.startsWith("/api/files")).length}`);

  /* Issue #1432 acceptance on the Board: no dashboard remount, no orchestrator panel reload, no reader rebuilt,
     and the focus lands in the same flush. */
  expect(handledInApp).toBe(true);
  expect(sawSkeleton).toBe(false);
  expect(after.mounts.ProjectDashboardView ?? 0).toBe(0);
  expect(after.mounts.KanbanSeat ?? 0).toBe(0);
  expect(after.mounts.OrchestratorDock ?? 0).toBe(0);
  expect(after.mounts.OrchestratorPanel ?? 0).toBe(0);
  expect(after.mounts.KanbanReader ?? 0).toBe(0);
  expect(highlight.virtualMs).toBe(0);
  /* The URL still carries the deep link, so reload and share keep working. */
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(SHORT.conversationId)}`);
  /* Focusing one conversation must not re-render the feeds of the others. */
  expect(otherFeedRenders).toBe(0);
});

test("desktop: a cross-project link switches the project, then focuses — from the last known catalog", async () => {
  const { host } = await mountAlphaDesktop();
  /* A focus has already happened in this session: the lineage chip in the long conversation focused the short
     one. The cross-project open below must still move, which it did not while the request nonce restarted after
     the project switch cleared the request (the real-browser profile's sequence). */
  await clickAnchor(readerOf(host, LONG.path)?.querySelector("a[data-continues-chip]") as HTMLAnchorElement);
  await until(() => focusedOn(host, SHORT.path));
  /* Visit beta once so its board is known, then come back. */
  await click(railButton(host, "beta")!);
  await until(() => painted(host, [BETA_A.path, BETA_B.path]));
  beginStep();
  const filesBefore = requests.filter((url) => url.startsWith("/api/files")).length;

  const chip = readerOf(host, BETA_B.path)?.querySelector("a[data-continues-chip]") as HTMLAnchorElement | null;
  expect(chip).not.toBeNull();
  let sawSkeleton = false;
  const { handledInApp } = await clickAnchor(chip!);
  const switched = await until(() => {
    sawSkeleton ||= skeleton(host);
    return currentRail(host).startsWith("alpha");
  });
  const boardPaint = await until(() => {
    sawSkeleton ||= skeleton(host);
    return painted(host, [SHORT.path, LONG.path, TOOLS.path]);
  });
  const highlight = await until(() => focusedOn(host, TOOLS.path));
  const after = probe.snapshot();
  record("desktop", "cross-project link → rail switched", switched, `in-app ${handledInApp ? "yes" : "no"}`);
  record("desktop", "cross-project link → alpha readers painted from cache", { virtualMs: switched.virtualMs + boardPaint.virtualMs, workMs: boardPaint.workMs }, `skeleton ${sawSkeleton ? "shown" : "never"}; dashboard mounts +${after.mounts.ProjectDashboardView ?? 0}; LogFeed renders ${after.renders.LogFeed ?? 0}; /api/files requests +${requests.filter((url) => url.startsWith("/api/files")).length - filesBefore}`);
  record("desktop", "cross-project link → target reader focused", { virtualMs: switched.virtualMs + boardPaint.virtualMs + highlight.virtualMs, workMs: highlight.workMs });

  expect(handledInApp).toBe(true);
  expect(sawSkeleton).toBe(false);
  expect(after.mounts.ProjectDashboardView ?? 0).toBe(0);
  expect(switched.virtualMs).toBe(0);
  expect(boardPaint.virtualMs).toBe(0);
  expect(highlight.virtualMs).toBe(0);
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(TOOLS.conversationId)}`);
});

test("desktop: a project switch paints the revisited board synchronously and never remounts the dashboard", async () => {
  const { host } = await mountAlphaDesktop();
  beginStep();

  /* First visit: the board GET is the only thing that can gate the paint. */
  let sawSkeleton = false;
  await click(railButton(host, "beta")!);
  const railFirst = await until(() => currentRail(host).startsWith("beta"));
  const firstPaint = await until(() => {
    sawSkeleton ||= skeleton(host);
    return painted(host, [BETA_A.path, BETA_B.path]);
  });
  const firstVisit = probe.snapshot();
  record("desktop", "project switch (first visit) → rail highlight", railFirst);
  record("desktop", "project switch (first visit) → readers painted (cold)", firstPaint, `skeleton ${sawSkeleton ? "shown while /api/board loads" : "never"}; dashboard mounts +${firstVisit.mounts.ProjectDashboardView ?? 0}; KanbanReader mounts ${firstVisit.mounts.KanbanReader ?? 0}`);

  /* Revisit: everything is known — the board, the tails, the parsed feeds. */
  beginStep();
  sawSkeleton = false;
  await click(railButton(host, "alpha")!);
  const railBack = await until(() => currentRail(host).startsWith("alpha"));
  const revisitPaint = await until(() => {
    sawSkeleton ||= skeleton(host);
    return painted(host, [SHORT.path, LONG.path, TOOLS.path]);
  });
  const revisit = probe.snapshot();
  record("desktop", "project switch (revisit) → rail highlight", railBack);
  record("desktop", "project switch (revisit) → readers painted from cache", revisitPaint, `skeleton ${sawSkeleton ? "shown" : "never"}; dashboard mounts +${revisit.mounts.ProjectDashboardView ?? 0}; KanbanReader mounts ${revisit.mounts.KanbanReader ?? 0}; LogFeed renders ${revisit.renders.LogFeed ?? 0}`);
  /* The global catalog stays cached; per-project HEAD heartbeats only report
     board presence (#2372) and carry no catalog body. */
  const catalogRequests = requests.filter((url) => url.startsWith("/api/files")).length;

  expect(railFirst.virtualMs).toBe(0);
  expect(railBack.virtualMs).toBe(0);
  expect(firstVisit.mounts.ProjectDashboardView ?? 0).toBe(0);
  expect(revisit.mounts.ProjectDashboardView ?? 0).toBe(0);
  expect(sawSkeleton).toBe(false);
  expect(revisitPaint.virtualMs).toBe(0);
  expect(catalogRequests).toBe(1);
  expect(presenceRequests).toEqual([
    "/api/files?project=alpha", "/api/files?project=beta", "/api/files?project=alpha",
  ]);
});

test("desktop: moving the focus between readers re-renders only the readers whose focus changed", async () => {
  const { host } = await mountAlphaDesktop();
  /* First move through the in-app link channel (the long conversation's chip focuses the short one), second move
     by clicking into another reader on the board. Both are gestures the board answers without a network round trip. */
  const chip = readerOf(host, LONG.path)?.querySelector("a[data-continues-chip]") as HTMLAnchorElement;
  await clickAnchor(chip);
  await until(() => focusedOn(host, SHORT.path));
  beginStep();
  const toolsReader = readerOf(host, TOOLS.path) as HTMLElement;
  await act(async () => {
    dispatch(toolsReader, new dom.MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    dispatch(toolsReader, new dom.MouseEvent("click", { bubbles: true, cancelable: true }));
    toolsReader.focus();
  });
  await flush();
  const after = probe.snapshot();
  record("desktop", "focus moves short → tool-heavy (click into its reader)", { virtualMs: 0, workMs: realNowMs() - stepStartedAt },
    `KanbanCard renders ${after.renders.KanbanCard ?? 0}; KanbanReader renders ${after.renders.KanbanReader ?? 0}; LogFeed renders ${after.renders.LogFeed ?? 0}; BranchPane renders ${after.renders.BranchPane ?? 0}; dashboard renders ${after.renders.ProjectDashboardView ?? 0}`);
  expect(focusedOn(host, TOOLS.path)).toBe(true);
  /* The long conversation is neither the previous nor the new focus: nothing about it changed on screen, so it
     must not have rendered. */
  expect(probe.rendersFor("KanbanReader", LONG.path)).toBe(0);
  expect(probe.rendersFor("LogFeed", LONG.path)).toBe(0);
  /* Nothing about any card changed: the board's model is not rebuilt, and no card re-renders. */
  expect(after.renders.KanbanCard ?? 0).toBe(0);
});

test("desktop: a fresh tail record in one reader leaves the other readers' panes untouched", async () => {
  const { host } = await mountAlphaDesktop();
  const rowsBefore = feedRows(host, SHORT.path);
  const firstRow = pane(host, SHORT.path)!.querySelector("[data-feed-key]");
  beginStep();
  appendRecord(SHORT.path, "alpha");
  FakeEventSource.push(SHORT.path);
  const fresh = await until(() => feedRows(host, SHORT.path) > rowsBefore);
  const after = probe.snapshot();
  const otherFeedRenders = [LONG.path, TOOLS.path].reduce((sum, path) => sum + probe.rendersFor("LogFeed", path), 0);
  record("desktop", "fresh tail record → appended to the short reader", fresh,
    `LogFeed renders ${after.renders.LogFeed ?? 0}; other readers' LogFeed renders ${otherFeedRenders}; KanbanReader renders ${after.renders.KanbanReader ?? 0}; first row node preserved ${pane(host, SHORT.path)!.querySelector("[data-feed-key]") === firstRow ? "yes" : "no"}`);
  expect(fresh.virtualMs).toBeLessThanOrEqual(PROMPT_RECONNECT_MS + RTT_MS + 5);
  expect(pane(host, SHORT.path)!.querySelector("[data-feed-key]") === firstRow).toBe(true);
  expect(otherFeedRenders).toBe(0);
});

test("desktop: an Arrow key moves the focus to the neighbour card and re-renders nothing else", async () => {
  const { host } = await mountAlphaDesktop();
  const shortCard = cardOf(host, SHORT.path)!;
  expect(shortCard).not.toBeNull();
  await act(async () => { shortCard.focus(); });
  beginStep();
  await act(async () => {
    dispatch(shortCard, new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true }));
  });
  await flush();
  const focusedCard = (document.activeElement as unknown as HTMLElement | null)?.closest?.("[data-kanban-card]") ?? null;
  const moved = focusedCard !== null && focusedCard !== shortCard;
  const after = probe.snapshot();
  const targetPath = [LONG.path, TOOLS.path].find((path) => cardOf(host, path) === focusedCard) ?? null;
  const untouched = [LONG.path, TOOLS.path].find((path) => path !== targetPath)!;
  record("desktop", "ArrowDown → focus moves to the neighbour card", { virtualMs: 0, workMs: realNowMs() - stepStartedAt },
    `moved ${moved ? "yes" : "no"}; KanbanReader renders ${after.renders.KanbanReader ?? 0}; LogFeed renders ${after.renders.LogFeed ?? 0}; untouched reader LogFeed renders ${probe.rendersFor("LogFeed", untouched)}; dashboard renders ${after.renders.ProjectDashboardView ?? 0}`);
  expect(moved).toBe(true);
  expect(targetPath).not.toBeNull();
  expect(probe.rendersFor("KanbanReader", untouched)).toBe(0);
  expect(probe.rendersFor("LogFeed", untouched)).toBe(0);
  expect(probe.rendersFor("LogFeed", SHORT.path)).toBe(0);
});

test("desktop: a cold deep link from the URL still resolves a beyond-cap conversation", async () => {
  dom.location.hash = `#c=${encodeURIComponent(GAMMA.conversationId)}`;
  const host = await mountViewer("beta");
  /* The desktop board is the kanban (#1695): the conversation opens as a reader in its card. */
  const resolved = await until(() => host.querySelector("[data-kanban-board]") !== null && pane(host, GAMMA.path) !== null);
  record("desktop", "cold URL deep link (beyond cap) → reader on the board", resolved, `/api/files requests ${requests.filter((url) => url.startsWith("/api/files")).length}`);
  expect(currentRail(host).startsWith("alpha")).toBe(true);
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(GAMMA.conversationId)}`);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
});

/* ── phone (390px) ──────────────────────────────────────────────────────── */

/*
 * The phone's switching gesture is the BOARD (mobile v2 lane 2, README §4.1,
 * §3.3; the status columns since #2072 slice 4): the leaf with no
 * conversation on top of the navigation stack is the board, a row opens its
 * conversation over it, and ‹ pops back onto the board that is still there
 * underneath. The retired shape — a focused pane the
 * viewport opens on, with a scrolling chip strip for switching — is what these
 * three tests used to drive; what they measure is unchanged and is the point:
 * a REVISIT paints from cache, in the same synchronous flush as the gesture,
 * with no skeleton, no refetch and no dashboard remount.
 */
const focusedPane = (host: HTMLElement) => host.querySelector('[data-testid="mobile-focused-pane"]');
/* Mobile v2 lane 3: the conversation names itself in the bar's title cell — the
   pane it opens carries no header of its own — and a sibling switch is a
   switcher row or a swipe across the bar, never a chip in a strip. */
const focusedTitle = (host: HTMLElement) => host.querySelector("[data-mobile2-title-text]")?.textContent ?? "";
const focusedIs = (host: HTMLElement, title: string) => focusedTitle(host).includes(title);
const bar = (host: HTMLElement) => host.querySelector("[data-mobile2-bar]") as HTMLElement;
/** Open the switcher and return the row for `title`. */
async function switchRow(host: HTMLElement, title: string): Promise<HTMLButtonElement> {
  if (!host.querySelector('[data-mobile2-sheet="switch"]')) {
    await click(host.querySelector('[data-mobile2-open="switch"]')!);
  }
  const row = [...host.querySelectorAll('[data-mobile2-sheet="switch"] [data-mobile2-go="chat"]')]
    .find((node) => (node.textContent ?? "").includes(title)) as HTMLButtonElement | undefined;
  if (!row) throw new Error(`no switcher row for ${title}`);
  return row;
}
/** The board leaf (the status columns since #2072 slice 4), and the row that
    opens one of its conversations. */
const onBoard = (host: HTMLElement) => host.querySelector("[data-phone-kanban]") !== null;
const boardRow = (host: HTMLElement, path: string) =>
  host.querySelector(`[data-phone-kanban] [data-phone-card-agent="${path}"]`) as HTMLButtonElement | null;
/** The bar's ‹: the same pop the platform back gesture performs. */
async function popToBoard(host: HTMLElement): Promise<void> {
  await click(host.querySelector("[data-mobile2-back]")!);
  await until(() => onBoard(host));
}
/** How many times the client has asked for the file list so far. */
const fileRequests = () => requests.filter((url) => url.startsWith("/api/files")).length;

function swipe(zone: HTMLElement, dx: number): void {
  const start = { clientX: 200, clientY: 40 };
  const end = { clientX: 200 + dx, clientY: 40 };
  dispatch(zone, new dom.TouchEvent("touchstart", { bubbles: true, touches: [start] } as never));
  dispatch(zone, new dom.TouchEvent("touchend", { bubbles: true, changedTouches: [end] } as never));
}

test("phone: A → B → A through the board shows A's previous rows synchronously, then the fresh tail lands without a flash", async () => {
  mobile = true;
  const host = await mountViewer("alpha");
  /* The phone opens on the BOARD, not on a conversation: the leaf is the
     triage list, and every row on it is the open gesture. */
  const boardPaint = await until(() => onBoard(host) && boardRow(host, SHORT.path) !== null && boardRow(host, LONG.path) !== null);
  record("phone", "mount → board rows painted (cold)", boardPaint, `/api/files requests ${fileRequests()}`);
  expect(focusedPane(host)).toBeNull();

  /* A: the short conversation, cold. */
  beginStep();
  await click(boardRow(host, SHORT.path)!);
  const aRows = await until(() => focusedTitle(host).includes(SHORT.title) && tailLines(focusedPane(host)) === SHORT.lines.length);
  record("phone", "board row A (cold) → A rows painted", aRows, `LogFeed renders ${probe.renders("LogFeed")}`);

  /* ‹ back onto the board — which is still there, underneath — and into B, cold. */
  beginStep();
  await popToBoard(host);
  await click(boardRow(host, LONG.path)!);
  const bRows = await until(() => focusedTitle(host).includes(LONG.title) && tailLines(focusedPane(host)) === LONG.lines.length);
  record("phone", "‹ board → row B (cold, long) → B rows painted", bRows, `LogFeed renders ${probe.renders("LogFeed")}`);

  /* Back to A the same way: cached. The rows must be there in the same flush
     as the tap — no skeleton between them, and nothing re-fetched. */
  await popToBoard(host);
  const filesBefore = fileRequests();
  beginStep();
  let sawSkeleton = false;
  await click(boardRow(host, SHORT.path)!);
  const cachedRows = await until(() => {
    sawSkeleton ||= skeleton(host);
    return focusedTitle(host).includes(SHORT.title) && feedRows(host, SHORT.path) > 0;
  });
  const cached = probe.snapshot();
  record("phone", "board row A again (cached) → A's previous rows on screen", cachedRows,
    `skeleton ${sawSkeleton ? "shown" : "never"}; LogFeed renders ${cached.renders.LogFeed ?? 0}; dashboard mounts +${cached.mounts.ProjectDashboardView ?? 0}; BranchPane mounts ${cached.mounts.BranchPane ?? 0}; /api/files requests +${fileRequests() - filesBefore}`);
  expect(cachedRows.virtualMs).toBe(0);
  expect(sawSkeleton).toBe(false);
  /* The board is the leaf, so the conversation screen mounts over it — but the
     dashboard around both never does, and the transcript is not re-read: the
     cached tail paints in the first commit of the new pane. */
  expect(cached.mounts.ProjectDashboardView ?? 0).toBe(0);
  expect(fileRequests() - filesBefore).toBe(0);
  expect(feedRows(host, SHORT.path)).toBeGreaterThan(0);
  expect(tailLines(focusedPane(host))).toBe(SHORT.lines.length);
  /* Exactly one pane: the row that was tapped, not a wrong first guess torn
     down a frame later. */
  expect(cached.mounts.BranchPane ?? 0).toBe(1);

  /* Let the harness's own late navigation land before measuring the tail.
     `recordFocusNavigation` writes the conversation's `#c=` entry with
     pushState, which fires no hashchange in a browser; happy-dom fires one
     anyway, on a window timer, and the Viewer resolves it as a deep link and
     lands again. Draining it here keeps the artifact out of the measurement
     below instead of letting it read as churn the product has. */
  await advance(60);

  /* The tail moves: the new record appends; the rows already on screen keep
     their DOM nodes (no flash, no remount). */
  const firstRow = focusedPane(host)!.querySelector("[data-feed-key]");
  const rowsBefore = feedRows(host, SHORT.path);
  beginStep();
  appendRecord(SHORT.path, "alpha");
  FakeEventSource.push(SHORT.path);
  const fresh = await until(() => feedRows(host, SHORT.path) > rowsBefore);
  record("phone", "fresh tail record → appended to A", fresh, `first row node preserved ${focusedPane(host)!.querySelector("[data-feed-key]") === firstRow ? "yes" : "no"}`);
  expect(focusedPane(host)!.querySelector("[data-feed-key]")).toBe(firstRow);
  expect(probe.snapshot().mounts.BranchPane ?? 0).toBe(0);
  expect(fresh.virtualMs).toBeLessThanOrEqual(PROMPT_RECONNECT_MS + RTT_MS + 5);
});

test("phone: a bar swipe never walks Recent — it bumps, and the switcher row is the hop", async () => {
  mobile = true;
  const host = await mountViewer("alpha");
  await until(() => onBoard(host) && boardRow(host, SHORT.path) !== null);
  /* Visit each conversation from the board once, so its feed is cached. */
  for (const entry of [SHORT, LONG, TOOLS]) {
    await click(boardRow(host, entry.path)!);
    await until(() => focusedIs(host, entry.title) && tailLines(focusedPane(host)) > 0);
    if (entry !== TOOLS) await popToBoard(host);
  }

  /* These three finished their turns, so the switcher files them under Recent —
     the one section the swipe deliberately never walks (README §3.3). The bar
     bumps at the end of the list instead of stepping through finished work. */
  await act(async () => { swipe(bar(host), -120); });
  expect(focusedIs(host, TOOLS.title)).toBe(true);
  expect(host.querySelector("[data-mobile2-title]")?.getAttribute("data-mobile2-bump")).toBe("right");

  /* The hop is the switcher row, and a revisited conversation paints from
     cache in the same flush as the tap. */
  beginStep();
  await click(await switchRow(host, LONG.title));
  const hop = await until(() => focusedIs(host, LONG.title));
  const rowsOnScreen = await until(() => feedRows(host, LONG.path) > 0);
  record("phone", "switcher row → neighbour named in the bar", hop);
  record("phone", "switcher row → neighbour rows (cached) on screen", { virtualMs: hop.virtualMs + rowsOnScreen.virtualMs, workMs: rowsOnScreen.workMs }, `LogFeed renders ${probe.renders("LogFeed")}`);
  expect(hop.virtualMs).toBe(0);
  expect(rowsOnScreen.virtualMs).toBe(0);
  /* A sibling hop stays on the conversation screen: it replaces what that one
     screen shows and never drops the operator back onto the board. */
  expect(onBoard(host)).toBe(false);
  expect(probe.snapshot().mounts.MobileFocusView ?? 0).toBe(0);
});

test("phone: switching project through the project sheet paints the revisited board from cache", async () => {
  mobile = true;
  const host = await mountViewer("alpha");
  await until(() => onBoard(host) && boardRow(host, SHORT.path) !== null);
  /* The bar's title cell is the project switcher (mobile v2 lane 1): it opens
     the project sheet over the board, and a row replaces the board. */
  const openProjects = () => host.querySelector(`[data-mobile2-open="projects"]`) as HTMLButtonElement;
  const projectRow = (project: string) => host.querySelector(`[data-mobile2-project="${project}"]`) as HTMLButtonElement;

  /* Read one of alpha's conversations before leaving, so the revisit can be
     asked for both caches: the board's rows and that conversation's feed. */
  await click(boardRow(host, SHORT.path)!);
  await until(() => focusedTitle(host).includes(SHORT.title) && tailLines(focusedPane(host)) > 0);
  await popToBoard(host);

  await click(openProjects());
  await click(projectRow("beta"));
  await until(() => onBoard(host) && boardRow(host, BETA_A.path) !== null);
  /* A project switch lands on the new project's board, never on a conversation
     of the one just left. */
  expect(focusedPane(host)).toBeNull();
  expect(boardRow(host, SHORT.path)).toBeNull();

  beginStep();
  let sawSkeleton = false;
  await click(openProjects());
  await click(projectRow("alpha"));
  const paint = await until(() => {
    sawSkeleton ||= skeleton(host);
    return onBoard(host) && boardRow(host, SHORT.path) !== null && boardRow(host, LONG.path) !== null && boardRow(host, TOOLS.path) !== null;
  });
  const after = probe.snapshot();
  record("phone", "project switch (revisit) → board rows painted from cache", paint,
    `skeleton ${sawSkeleton ? "shown" : "never"}; dashboard mounts +${after.mounts.ProjectDashboardView ?? 0}; MobileKanban mounts ${after.mounts.MobileKanban ?? 0}; BranchPane mounts ${after.mounts.BranchPane ?? 0}`);
  expect(sawSkeleton).toBe(false);
  expect(paint.virtualMs).toBe(0);
  expect(after.mounts.ProjectDashboardView ?? 0).toBe(0);
  /* The revisited board is a list, not a world: no conversation pane is
     mounted behind it. */
  expect(after.mounts.BranchPane ?? 0).toBe(0);

  /* And the feed cache survived the round trip too: the row the operator read
     before leaving paints its previous rows in the same flush as the tap. */
  const filesBefore = fileRequests();
  beginStep();
  await click(boardRow(host, SHORT.path)!);
  const cached = await until(() => focusedTitle(host).includes(SHORT.title) && feedRows(host, SHORT.path) > 0);
  record("phone", "project switch (revisit) → row A's rows (cached) on screen", cached,
    `BranchPane mounts ${probe.snapshot().mounts.BranchPane ?? 0}; /api/files requests +${fileRequests() - filesBefore}`);
  expect(cached.virtualMs).toBe(0);
  expect(fileRequests() - filesBefore).toBe(0);
  /* Exactly one pane mounts: the row that was tapped, not a wrong first guess
     that is torn down a frame later. */
  expect(probe.snapshot().mounts.BranchPane ?? 0).toBe(1);
});

test("phone: the bar's badge counts every project's waits, the one list the Legatus sheet behind it holds", async () => {
  /* Since slice 4 of docs/design/legatus/build-plan.md the ⚠ counts what the
     desktop's «Needs you» counts, every project's, and opens the Legatus
     column as a sheet that lists each of them: a wait in another project is
     reached from there, not from the board under the bar. A pipeline waiting
     on a decision is a wait like any other. */
  mobile = true;
  /* Workers that ask in projects with no seat: «Needs you» holds their
     questions (docs/design/legatus/build-plan.md, slice 1). */
  const worker = { kind: "spawn", role: "builder", depth: 1, parentConversationId: null, reviewsConversationId: null, memberships: [] } as unknown as NonNullable<FileEntry["durableLineage"]>;
  const asked = (path: string) => ({ kind: "question", toolUseId: `tool-${path}`, transcriptPath: path, pid: 1, askedAt: new Date(4_102_487_400_000).toISOString(), questions: [{ question: "Which layout stays?", header: "Layout", multiSelect: false, options: [] }] }) as unknown as FileEntry["pendingQuestion"];
  waiting = [
    fileEntryFor(SHORT, { path: "/sessions/alpha/waiting.jsonl", conversationId: "conv-alpha-waiting", title: "Alpha needs a decision", durableLineage: worker, pendingQuestion: asked("/sessions/alpha/waiting.jsonl") }),
    fileEntryFor(BETA_A, { path: "/sessions/beta/waiting.jsonl", conversationId: "conv-beta-waiting", title: "Beta needs a decision", durableLineage: worker, pendingQuestion: asked("/sessions/beta/waiting.jsonl") }),
  ];
  pipelines = [{
    id: "pipeline_alpha_lane", task: "Rebuild the board status projection", taskIds: [], project: "alpha",
    repoDir: "/repos/alpha", worktreeDir: "/repos/alpha-lane", branch: "lane", baseBranch: "main", baseRef: "main",
    /* Every stage and attempt carries the role it runs under, as the engine
       records it: the task projection the columns read relies on it. */
    lastPassedCommit: "", stages: [
      { id: "implement", kind: "run", effectiveRole: { roleId: "builder", access: "read-write", promptScaffold: null } },
      { id: "review", kind: "review-loop", effectiveRole: { roleId: "reviewer", access: "read-only", promptScaffold: null } },
    ],
    runs: [{ stageId: "review", attempts: [{ n: 2, state: "failed", effectiveRole: { roleId: "reviewer", access: "read-only", promptScaffold: null }, verdict: { status: "fail", findings: ["one"] }, completedAt: "2100-01-01T00:00:00.000Z" }] }],
    cursor: { stageId: "review", state: "reviewing", input: null, activatedBy: null },
    state: "needs_decision", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
    createdAt: "2100-01-01T00:00:00.000Z", closedAt: null,
  }];

  const host = await mountViewer("alpha");
  await until(() => onBoard(host) && boardRow(host, "/sessions/alpha/waiting.jsonl") !== null);
  const badge = () => host.querySelector("[data-mobile2-attention-count]");
  await until(() => badge() !== null);

  /* This project's queued conversation, the other project's and this project's lane: three. */
  expect(badge()!.getAttribute("data-mobile2-attention-count")).toBe("3");
  /* The board under the bar still shows its own project's two. */
  const queuedRows = Array.from(host.querySelectorAll('[data-phone-kanban] [data-phone-card][data-needs="1"]'));
  expect(queuedRows).toHaveLength(2);
  expect(host.querySelector('[data-phone-card-agent="/sessions/beta/waiting.jsonl"]')).toBeNull();

  /* The sheet the badge opens lists all three, in the same words. */
  await click(badge()!);
  const sheet = host.querySelector('[data-mobile2-sheet="attention"]')!;
  expect(sheet).not.toBeNull();
  expect(sheet.querySelector("[data-legatus-sheet]")).not.toBeNull();
  expect(sheet.textContent).toContain("Alpha needs a decision");
  expect(sheet.textContent).toContain("Beta needs a decision");
  expect(sheet.querySelectorAll('[data-legatus-wait="conversation"]')).toHaveLength(2);
  expect(sheet.querySelectorAll('[data-legatus-wait="pipeline"]')).toHaveLength(1);
  /* A stopped lane is a short card; its name stands under «Details». */
  await click(sheet.querySelector('[data-legatus-wait="pipeline"] [data-wait-details]')!);
  expect(sheet.querySelector('[data-legatus-wait="pipeline"] [data-wait-open]')!.textContent).toContain("Rebuild the board status projection");
  /* Each waiting conversation says how long it has waited, as the panel these rows replace did. */
  expect(sheet.querySelectorAll('[data-legatus-wait="conversation"] [data-attention-age]')).toHaveLength(2);
  expect(sheet.querySelector('[data-decision-tab="decisions"] [data-decision-tab-count]')!.textContent).toBe("3");
});


test("an archive answer arriving after navigation preserves the newly selected project", async () => {
  const host = await mountViewer("alpha");
  await until(() => Boolean(railButton(host, "alpha")));
  let release!: (response: Response) => void;
  let sent = false;
  presentationWrite = () => { sent = true; return new Promise<Response>((resolve) => { release = resolve; }); };
  await click(host.querySelector("[data-rail-row-menu='alpha']")!);
  await click(document.querySelector("[data-row-menu-item='archive']")!);
  await click(document.querySelector("[data-row-menu-confirm='archive']")!);
  expect(sent).toBe(true);
  await click(railButton(host, "beta"));
  expect(currentRail(host)).toBe("beta");
  await act(async () => { release(Response.json({ ok: true })); });
  await flush();
  expect(currentRail(host)).toBe("beta");
});
