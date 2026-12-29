import { afterEach, beforeEach, expect, jest, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { en } from "@/lib/i18n/en";
import type { BoardTask } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";

/*
 * P1 — the canonical `#c=<conversationId>` deep link silently bounced instead
 * of opening the conversation. Two client-side defects, both against the same
 * invariant (resolution is level-triggered against arriving data, and failure
 * is VISIBLE, never a silent landing on the default view):
 *
 * 1. When the only generation of the conversation in the payload is an
 *    archived predecessor (`migratedTo` set; the successor transcript sits
 *    beyond the capped feed — 44 of 52 migrated rows on the machine that
 *    reproduced this), the resolver correctly picked that row, but
 *    `withoutArchivedPredecessors` then folded it out of every rendering
 *    surface: the board had no node for the focused path, nothing opened, no
 *    error anywhere.
 *
 * 2. The catalog-pin release effect read the EMPTY scope-transition
 *    placeholder (`loaded: false`) as evidence the pinned transcript was gone
 *    and released a freshly hydrated pin, so even a healthy beyond-cap deep
 *    link lost its pinned row and its focus request right after resolving.
 *
 * These mount the real Viewer with the hash pre-set — the row arriving only
 * via the pinned fetch, exactly like a pasted deep link on a fresh tab.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = new Window({ url: "http://localhost/" });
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
  MutationObserver: dom.MutationObserver,
  ResizeObserver: dom.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

const matchMedia = (query: string) => ({
  matches: false,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});
Object.assign(globalThis, { matchMedia });
Object.assign(dom, { matchMedia });

/* happy-dom has no Web Animations API; useFlip animates board children. */
(dom.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({
  cancel() {},
  addEventListener() {},
});

mock.module("@/hooks/runtimeBus", () => ({
  SNAPSHOT_URL: "/api/runtime/snapshot",
  STREAM_URL: "/api/runtime/stream",
  STREAM_RECONNECTED_EVENT: "llv:stream-reconnected",
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({
    getState: () => ({ connection: "offline" }),
    subscribe: () => () => {},
    subscribeFilesRevision: () => () => {},
  }),
}));

const { Viewer } = await import("./Viewer");
const { readFilesBoardWindow, resetFilesClientCacheForTests } = await import("@/hooks/useFiles");

const CONVERSATION_ID = "conversation_deeplink-target";
const TARGET_PATH = "/sessions/deep-link-target.jsonl";
const TARGET_PROJECT = "deep-link-project";

function fileEntry(overrides: Partial<FileEntry>): FileEntry {
  return {
    path: "/sessions/a.jsonl",
    root: "claude-projects",
    name: "a.jsonl",
    project: "other-project",
    title: "Session",
    engine: "claude",
    kind: "session",
    fmt: "claude",
    parent: null,
    mtime: 1_000,
    size: 1,
    activity: "idle",
    proc: null,
    pid: null,
    model: null,
    pendingQuestion: null,
    waitingInput: null,
    ...overrides,
  } as FileEntry;
}

const otherRow = fileEntry({ path: "/sessions/other.jsonl", title: "Other" });
const targetRow = fileEntry({
  path: TARGET_PATH,
  name: "deep-link-target.jsonl",
  project: TARGET_PROJECT,
  title: "The deep-linked conversation",
  conversationId: CONVERSATION_ID,
});
/* The production shape of the P1: the conversation's ONLY row in the payload is
   an archived predecessor — its account migration recorded a successor path the
   capped feed does not carry. */
const predecessorRow = fileEntry({
  ...targetRow,
  migratedTo: "/beyond-cap/successor-generation.jsonl",
});

/* Issue #1054: a conversation with no stable id, so its history entry — and
   therefore the tab's hash — stays the `#f=<path>` form the search palette
   produces for every result. */
const PATH_ONLY_PATH = "/sessions/path-only-conversation.jsonl";

/** What `/api/search/transcripts` answers. Empty unless a test sets it, so the
    palette exists for every test here but only this one's traffic is served. */
let searchHits: string[] = [];

function searchPage() {
  return {
    items: searchHits.map((transcriptPath, index) => ({
      snippet: "the \u0001heliotrope\u0002 rollout",
      speaker: "user" as const,
      timestamp: 1_000,
      transcriptPath,
      byteOffset: index * 40,
      lineNumber: index + 1,
      project: TARGET_PROJECT,
      engine: "claude" as const,
      title: "The conversation the operator went looking for",
    })),
    nextCursor: null,
    total: searchHits.length,
    stats: { conversationsIndexed: 9, messagesIndexed: 900, fieldsSearched: ["message.body"], tokenizer: "unicode61" },
  };
}

const originalFetch = globalThis.fetch;
const requestLog: string[] = [];
/** Non-empty only where a test needs «Список» to be an available face: the
    dashboard offers the catalog list when the project is in this catalog. */
let projectCatalog: Array<{ project: string; smt: number; conversations: number }> = [];
let boardTasks: BoardTask[] = [];
let historyWrites: string[] = [];
let boards: Record<string, BoardProjectStateV1> = {};

const emptyBoard = (): BoardProjectStateV1 => ({
  schemaVersion: 1,
  revision: 0,
  updatedAt: new Date(0).toISOString(),
  pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: null, taskPanelOpen: false },
});

/* Wrapped ONCE at module scope: re-wrapping per test would stack the loggers
   and double-count every write in later tests. */
const origPush = dom.history.pushState.bind(dom.history);
const origReplace = dom.history.replaceState.bind(dom.history);
dom.history.pushState = (s: unknown, t: string, u?: string | URL) => { historyWrites.push(`push:${u}`); return origPush(s, t, u); };
dom.history.replaceState = (s: unknown, t: string, u?: string | URL) => { historyWrites.push(`replace:${u}`); return origReplace(s, t, u); };

beforeEach(() => {
  resetFilesClientCacheForTests();
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  document.body.replaceChildren();
  requestLog.length = 0;
  historyWrites = [];
  boards = {};
  searchHits = [];
  projectCatalog = [];
  boardTasks = [];
});

afterEach(() => {
  unmountViewer();
  scrollOwner.scrollIntoView = pageScrollIntoView;
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
  dom.location.hash = "";
});

/** `/api/files` serves `filesByPin` keyed by the request's `path` param
    (`""` = the unpinned global scope); `/api/board` is a real in-memory board
    so the focus request can actually place its card. Everything else 404s. */
function stubFetch(
  filesByPin: (pin: string) => FileEntry[],
  delayByPin?: (pin: string) => number,
  /** `unavailable`: the server's controlled 503 for a scope it cannot build
      right now. `overlay`: the rows only a pin admitted, as production names
      them in `pinOverlayPaths`. */
  scopes: {
    entry?: () => Promise<Response> | Response;
    unavailable?: (pin: string) => boolean;
    overlay?: (pin: string) => string[];
    /** Holds a scope's answer until the returned promise settles, so a test
        decides when the answer arrives instead of racing a real delay. */
    hold?: (pin: string) => Promise<void> | undefined;
  } = {},
) {
  globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    requestLog.push(url);
    if (scopes.entry && url.startsWith("/api/conversations/entry?")) return scopes.entry();
    if (url.startsWith("/api/files")) {
      const pin = new URL(url, "http://localhost").searchParams.get("path") ?? "";
      /* A per-scope delay models a pinned fetch slower than the global one. */
      const delay = delayByPin?.(pin) ?? 0;
      if (delay > 0) await Bun.sleep(delay);
      const held = scopes.hold?.(pin);
      if (held) {
        /* A real fetch ends with an AbortError when its signal fires, so a held
           answer must too: the client's requests run one after another, and a
           held one that ignored its signal would block every later link. */
        const signal = init?.signal;
        await Promise.race([
          held,
          new Promise<never>((_, reject) => {
            const abort = () => reject(new DOMException("aborted", "AbortError"));
            if (signal?.aborted) abort();
            else signal?.addEventListener("abort", abort, { once: true });
          }),
        ]);
      }
      /* Decided when the answer is given, so a held request can turn from
         unavailable to available while it waits. */
      const down = scopes.unavailable?.(pin) ?? false;
      if (down) {
        return Response.json(
          { error: "files projection unavailable", code: "files_projection_unavailable", reason: "expired" },
          { status: 503, headers: { "cache-control": "no-store" } },
        );
      }
      return new Response(
        JSON.stringify({ files: filesByPin(pin), projectCatalog, tasks: boardTasks, pinOverlayPaths: scopes.overlay?.(pin) ?? [] }),
        { headers: { "content-type": "application/json" } },
      );
    }
    if (url.startsWith("/api/search/transcripts")) return Response.json(searchPage());
    if (url.startsWith("/api/board")) {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET") {
        const project = new URL(url, "http://localhost").searchParams.get("project") ?? "";
        return Response.json({ ok: true, board: boards[project] ?? emptyBoard() });
      }
      const body = JSON.parse(String(init?.body)) as { project: string; mutations?: BoardMutationV1[] };
      const current = boards[body.project] ?? emptyBoard();
      const reduced = applyBoardMutations(current, body.mutations ?? []);
      const next = { ...reduced, schemaVersion: 1 as const, revision: current.revision + 1, updatedAt: new Date(0).toISOString(), pathAliases: reduced.pathAliases ?? {} };
      boards[body.project] = next;
      return Response.json({ ok: true, applied: true, board: next });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

let mounted: { unmount: () => void } | null = null;

for (const [hash, conversation] of [
  [`#c=${CONVERSATION_ID}`, true],
  [`#f=${encodeURIComponent(TARGET_PATH)}`, true],
  ["#f=%2Freports%2Findex.html", false],
  ["#p=atlas", false],
  ["", false],
] as const) {
  test(`${hash || "the board"} ${conversation ? "loads" : "skips"} the conversation view before catalog requests`, async () => {
    dom.location.hash = hash;
    // Let happy-dom deliver the fixture's hashchange before the Viewer
    // subscribes. A pasted URL has no navigation event at mount.
    await new Promise<void>(resolve => dom.setTimeout(resolve, 0));
    const held = new Promise<void>(() => {}); // Aborted on unmount.
    stubFetch(() => [], undefined, { hold: () => held });
    const download = spyOn(await import("./onDemand/conversation"), "openConversationView")
      .mockImplementation(() => { requestLog.push("conversation view"); });
    try {
      await mountViewer();
      const catalog = requestLog.findIndex(url => url.startsWith("/api/files"));
      expect(catalog).toBeGreaterThanOrEqual(0);
      if (conversation) expect(requestLog.slice(0, catalog)).toContain("conversation view");
      else expect(download).not.toHaveBeenCalled();
    } finally {
      download.mockRestore();
    }
  });
}

test("a pasted task link opens the card on the desktop board of its owning project", async () => {
  const task = { id: "relay-task", project: TARGET_PROJECT, status: "assigned", placement: "unplaced",
    text: "Fix example build output", assignments: [], createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString() } as BoardTask;
  boardTasks = [task];
  dom.localStorage.setItem("llvProject", "other-project");
  dom.location.hash = `task=${task.id}`;
  stubFetch(() => [otherRow, targetRow]);
  const host = await mountViewer();
  expect(await waitFor(() => host.querySelector(`[data-kanban-card="task:${task.id}"]`) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  expect(dom.location.hash).toBe(`#task=${task.id}`);
  expect(dom.sessionStorage.getItem("llvTaskFocus")).toBeNull();
});

/* A task link inside a conversation names a task by id. The board summary
   leaves older finished tasks out, so the link reads the record under the
   shell's notice and then opens the task as it opens a carried one. */
test("a conversation's link to an older task reads its record under the notice and opens it in its owning project; a refused read offers Retry and a gone task is dismissed in place", async () => {
  /* The address names another project and no task: the link under test is the conversation's. */
  dom.location.hash = "p=other-project";
  dom.localStorage.setItem("llvProject", "other-project");
  stubFetch(() => [otherRow, targetRow]);
  const catalog = globalThis.fetch;
  const requests: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/tasks?")) {
      requests.push(new URL(url, "http://localhost").searchParams.get("id") ?? "");
      return new Promise<Response>(resolve => { answers.push(resolve); });
    }
    const response = await catalog(input, init);
    if (!url.startsWith("/api/files") || !response.ok) return response;
    return Response.json({ ...(await response.json() as object), readProjection: "board-summary",
      boardWindow: { retainedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), textClip: 600, omitted: { [TARGET_PROJECT]: { tasks: 2 } } } });
  }) as unknown as typeof fetch;
  const older = { id: "older-task", project: TARGET_PROJECT, status: "done", placement: "unplaced", text: "Close the June ledger", assignments: [],
    revision: "task-v1:older", createdAt: new Date(0).toISOString(), updatedAt: new Date(0).toISOString(), doneAt: new Date(0).toISOString() } as unknown as BoardTask;
  const host = await mountViewer();
  const link = (id: string) => act(async () => { window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } })); });
  const notice = () => host.querySelector("[data-task-link-notice]");
  const hiddenCount = () => document.querySelector('[data-bar="project"]')?.getAttribute("data-hidden-count");
  /* The link reads a record only under a catalog that says it left tasks out. */
  expect(await waitFor(() => readFilesBoardWindow() !== undefined && host.querySelector("[data-kanban-board]") !== null && hiddenCount() === "0")).toBe(true);

  await link(older.id);
  expect(await waitFor(() => requests.length === 1 && notice()?.querySelector('[data-task-read="loading"]') != null)).toBe(true);
  await act(async () => { answers[0]!(new Response(null, { status: 503 })); });
  expect(await waitFor(() => notice()?.querySelector('[data-task-read="failed"] button') != null)).toBe(true);
  expect(dom.location.hash).not.toBe(`#p=${TARGET_PROJECT}`);
  await act(async () => { (notice()!.querySelector('[data-task-read="failed"] button') as HTMLElement).click(); });
  expect(await waitFor(() => requests.length === 2)).toBe(true);
  await act(async () => { answers[1]!(Response.json({ tasks: [older] })); });
  /* The record is here: the board of the task's project takes the link. Its
     tray counts the two finished tasks its catalog left out, the linked one among them. */
  expect(await waitFor(() => dom.location.hash === `#p=${TARGET_PROJECT}` && notice() === null && hiddenCount() === "2")).toBe(true);
  expect(await waitFor(() => dom.sessionStorage.getItem("llvTaskFocus") === null)).toBe(true);
  expect(requests).toEqual([older.id, older.id]);
  /* The task finished past the board's retention, so no card of it is drawn:
     the link lands on its row of the Hidden tray, with the keyboard on Show. */
  expect(await waitFor(() => trayTarget() !== null)).toBe(true);
  expect(trayTarget()).toEqual({ id: older.id, title: "Close the June ledger", focused: en["kanban.showOnBoard"] });

  await link("gone-task");
  expect(await waitFor(() => requests.length === 3)).toBe(true);
  await act(async () => { answers[2]!(Response.json({ tasks: [] })); });
  expect(await waitFor(() => notice()?.querySelector("[data-phone-task-gone]") != null)).toBe(true);
  await act(async () => { (notice()!.querySelector("[data-task-link-close]") as HTMLElement).click(); });
  expect(await waitFor(() => notice() === null)).toBe(true);
  expect(dom.location.hash).toBe(`#p=${TARGET_PROJECT}`);
  expect(requests).toEqual([older.id, older.id, "gone-task"]);
});

/** The row the Hidden tray was opened for, and what holds the keyboard when it is that row's action. */
function trayTarget(): { id: string | null; title: string | null; focused: string | null } | null {
  const row = document.querySelector(".hidden-tray [data-tray-target]");
  if (!row) return null;
  const action = row.querySelector(".show");
  return { id: row.getAttribute("data-hidden-task") ?? row.getAttribute("data-hidden-group"), title: row.querySelector(".title")?.textContent ?? null,
    focused: action !== null && document.activeElement === (action as unknown) ? action.textContent : null };
}

/** The cards the board scrolled to from here on, by card id (null for anything that is no card): going to a
    card scrolls it into view. The page's own method is back after the test (`afterEach`). */
const scrollOwner = dom.HTMLElement.prototype as unknown as { scrollIntoView: (this: HTMLElement) => void };
const pageScrollIntoView = scrollOwner.scrollIntoView;
function recordScrolls(): Array<string | null> {
  const scrolled: Array<string | null> = [];
  scrollOwner.scrollIntoView = function () { scrolled.push(this.getAttribute("data-kanban-card")); };
  return scrolled;
}

const EPOCH = new Date(0).toISOString();
/** A task finished long past the board's retention, as its full record answers it. */
const finishedTask = (id: string, project: string, text: string): BoardTask => ({ id, project, status: "done", placement: "unplaced", text, assignments: [],
  revision: `task-v1:${id}`, createdAt: EPOCH, updatedAt: EPOCH, doneAt: EPOCH }) as unknown as BoardTask;
const openTask = (id: string, project: string, text: string, status: BoardTask["status"] = "assigned"): BoardTask => ({ id, project, status, placement: "unplaced", text, assignments: [],
  revision: `task-v1:${id}`, createdAt: EPOCH, updatedAt: EPOCH, ...(status === "done" ? { doneAt: new Date().toISOString() } : {}) }) as unknown as BoardTask;

/**
 * A board summary over the stubbed catalog: `boardTasks` are the tasks it
 * carries and `omitted` counts, per project, the older finished ones it left
 * out. Every read of one task's record is logged by the id it asks for, exactly
 * as the request carries it, and held until the test answers it; a page of the
 * tray's own list answers empty at once; every write to a task is logged and
 * refused, so a link that wrote a preference shows in `writes`.
 */
function summaryBoard(omitted: Record<string, number>) {
  stubFetch(() => [otherRow, targetRow]);
  const catalog = globalThis.fetch;
  const requests: string[] = [];
  const writes: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/tasks")) {
      const method = (init?.method ?? "GET").toUpperCase();
      if (method !== "GET") {
        writes.push(`${method} ${url}`);
        return new Response(null, { status: 500 });
      }
      const params = new URL(url, "http://localhost").searchParams;
      if (params.has("status")) return Response.json({ tasks: [], nextCursor: null });
      requests.push(params.getAll("id").join("|"));
      return new Promise<Response>(resolve => { answers.push(resolve); });
    }
    const response = await catalog(input, init);
    if (!url.startsWith("/api/files") || !response.ok) return response;
    return Response.json({ ...(await response.json() as object), readProjection: "board-summary",
      boardWindow: { retainedAt: new Date(Date.now() - 3 * 86_400_000).toISOString(), textClip: 600,
        omitted: Object.fromEntries(Object.entries(omitted).map(([project, tasks]) => [project, { tasks }])) } });
  }) as unknown as typeof fetch;
  return {
    requests, writes,
    /** Answer the read at `index` of `requests`. */
    answer: (index: number, response: Response) => act(async () => { answers[index]!(response); }),
    link: (id: string) => act(async () => { window.dispatchEvent(new CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } })); }),
  };
}

/** What a link may not change: the stored board of every project, and every
    stored value of this browser except the project the page stands on. */
const storedPreferences = () => JSON.stringify({
  boards,
  local: Object.fromEntries(Array.from({ length: dom.localStorage.length }, (_, index) => dom.localStorage.key(index)!)
    .filter(key => key !== "llvProject").sort().map(key => [key, dom.localStorage.getItem(key)])),
});
const doneCards = (host: HTMLElement) => [...host.querySelectorAll('.column[data-status="done"] [data-kanban-card]')].map(card => card.getAttribute("data-kanban-card"));
const linkNotice = (host: HTMLElement) => host.querySelector("[data-task-link-notice]");
const noticeState = (host: HTMLElement) => linkNotice(host)?.querySelector("[data-task-read]")?.getAttribute("data-task-read")
  ?? (linkNotice(host)?.querySelector("[data-phone-task-gone]") ? "gone" : null);
async function summaryViewer(project: string): Promise<HTMLElement> {
  dom.location.hash = `p=${project}`;
  dom.localStorage.setItem("llvProject", project);
  const host = await mountViewer();
  expect(await waitFor(() => readFilesBoardWindow() !== undefined && host.querySelector("[data-kanban-board]") !== null)).toBe(true);
  return host;
}

/* Ids are compared exactly as the store holds them: an id with spaces around
   it and its trimmed form are two tasks. A link names one of them, and a
   summary may have left that one out while it carries the other. */
test("a link carrying a padded id reads that exact task while the catalog carries its trimmed sibling: a refused read keeps Retry and never opens the sibling", async () => {
  const plain = openTask("t-legacy", TARGET_PROJECT, "The task with the plain id", "inbox");
  const padded = finishedTask(" t-legacy ", TARGET_PROJECT, "The task with the padded id");
  boardTasks = [plain, openTask("t-done", TARGET_PROJECT, "Shipped this week", "done")];
  const board = summaryBoard({ [TARGET_PROJECT]: 1 });
  const host = await summaryViewer(TARGET_PROJECT);
  const before = storedPreferences();
  const scrolled = recordScrolls();

  await board.link(padded.id);
  expect(await waitFor(() => board.requests.length === 1 && noticeState(host) === "loading")).toBe(true);
  expect(board.requests).toEqual([" t-legacy "]);
  /* The read is refused: that says nothing about the task, so the trimmed id is not tried. */
  await board.answer(0, new Response(null, { status: 503 }));
  expect(await waitFor(() => noticeState(host) === "failed")).toBe(true);
  expect(linkNotice(host)!.querySelector('[data-task-read="failed"] button')).not.toBeNull();
  expect({ requests: board.requests, tray: trayTarget(), scrolled: scrolled.filter(Boolean) }).toEqual({ requests: [" t-legacy "], tray: null, scrolled: [] });

  await act(async () => { (linkNotice(host)!.querySelector('[data-task-read="failed"] button') as HTMLElement).click(); });
  expect(await waitFor(() => board.requests.length === 2 && noticeState(host) === "loading")).toBe(true);
  await board.answer(1, Response.json({ tasks: [padded] }));
  expect(await waitFor(() => linkNotice(host) === null && trayTarget() !== null)).toBe(true);
  expect(trayTarget()).toEqual({ id: " t-legacy ", title: "The task with the padded id", focused: en["kanban.showOnBoard"] });
  expect(board.requests).toEqual([" t-legacy ", " t-legacy "]);
  /* The sibling's card was never gone to, the one finished card stands alone, and nothing was stored. */
  expect(scrolled.filter(Boolean)).toEqual([]);
  expect(doneCards(host)).toEqual(["task:t-done"]);
  expect({ writes: board.writes, stored: storedPreferences() }).toEqual({ writes: [], stored: before });
  expect(dom.location.hash).toBe(`#p=${TARGET_PROJECT}`);
});

test("a link carrying a padded id falls back to the trimmed id only after the server answers the exact id is no task", async () => {
  const plain = finishedTask("t-legacy", TARGET_PROJECT, "The task with the plain id");
  boardTasks = [openTask("t-done", TARGET_PROJECT, "Shipped this week", "done")];
  const board = summaryBoard({ [TARGET_PROJECT]: 1 });
  const host = await summaryViewer(TARGET_PROJECT);

  await board.link(" t-legacy ");
  expect(await waitFor(() => board.requests.length === 1)).toBe(true);
  /* No task by the exact id: the notice keeps reading, now by the trimmed one, and never says gone meanwhile. */
  await board.answer(0, Response.json({ tasks: [] }));
  expect(await waitFor(() => board.requests.length === 2)).toBe(true);
  expect(board.requests).toEqual([" t-legacy ", "t-legacy"]);
  expect(noticeState(host)).toBe("loading");
  /* The trimmed read is refused: Retry asks for the trimmed id again. */
  await board.answer(1, new Response(null, { status: 503 }));
  expect(await waitFor(() => noticeState(host) === "failed")).toBe(true);
  await act(async () => { (linkNotice(host)!.querySelector('[data-task-read="failed"] button') as HTMLElement).click(); });
  expect(await waitFor(() => board.requests.length === 3)).toBe(true);
  await board.answer(2, Response.json({ tasks: [plain] }));
  expect(await waitFor(() => linkNotice(host) === null && trayTarget() !== null)).toBe(true);
  expect(trayTarget()).toEqual({ id: "t-legacy", title: "The task with the plain id", focused: en["kanban.showOnBoard"] });
  expect(board.requests).toEqual([" t-legacy ", "t-legacy", "t-legacy"]);
  expect(doneCards(host)).toEqual(["task:t-done"]);
  expect(board.writes).toEqual([]);
});

test("with both the padded task and its trimmed sibling left out, each link reads and lands on the task it names; an id neither form answers is gone", async () => {
  const plain = finishedTask("t-legacy", TARGET_PROJECT, "The task with the plain id");
  const padded = finishedTask(" t-legacy ", TARGET_PROJECT, "The task with the padded id");
  boardTasks = [openTask("t-done", TARGET_PROJECT, "Shipped this week", "done")];
  const board = summaryBoard({ [TARGET_PROJECT]: 2 });
  const host = await summaryViewer(TARGET_PROJECT);

  await board.link(padded.id);
  expect(await waitFor(() => board.requests.length === 1)).toBe(true);
  await board.answer(0, Response.json({ tasks: [padded] }));
  expect(await waitFor(() => trayTarget()?.id === " t-legacy ")).toBe(true);
  expect(trayTarget()).toEqual({ id: " t-legacy ", title: "The task with the padded id", focused: en["kanban.showOnBoard"] });
  expect(board.requests).toEqual([" t-legacy "]);

  await board.link(plain.id);
  expect(await waitFor(() => board.requests.length === 2)).toBe(true);
  await board.answer(1, Response.json({ tasks: [plain] }));
  expect(await waitFor(() => trayTarget()?.id === "t-legacy")).toBe(true);
  expect(trayTarget()).toEqual({ id: "t-legacy", title: "The task with the plain id", focused: en["kanban.showOnBoard"] });
  expect(board.requests).toEqual([" t-legacy ", "t-legacy"]);

  /* Neither the exact id nor its trimmed form is a task: two answers, then the gone line. */
  await board.link(" t-absent ");
  expect(await waitFor(() => board.requests.length === 3)).toBe(true);
  await board.answer(2, Response.json({ tasks: [] }));
  expect(await waitFor(() => board.requests.length === 4)).toBe(true);
  expect(noticeState(host)).toBe("loading");
  await board.answer(3, Response.json({ tasks: [] }));
  expect(await waitFor(() => noticeState(host) === "gone")).toBe(true);
  expect(board.requests).toEqual([" t-legacy ", "t-legacy", " t-absent ", "t-absent"]);
  expect(doneCards(host)).toEqual(["task:t-done"]);
  expect(board.writes).toEqual([]);
});

test("a padded id the server answers with a task this reader's catalog cannot place is not read as absent: the trimmed sibling is neither asked for nor opened", async () => {
  const plain = openTask("t-legacy", TARGET_PROJECT, "The task with the plain id", "inbox");
  /* The task exists, in a project this reader's catalog does not show. */
  const elsewhere = finishedTask(" t-legacy ", "a-project-outside-this-catalog", "The task with the padded id");
  boardTasks = [plain, openTask("t-done", TARGET_PROJECT, "Shipped this week", "done")];
  const board = summaryBoard({ [TARGET_PROJECT]: 1 });
  const host = await summaryViewer(TARGET_PROJECT);
  const scrolled = recordScrolls();

  await board.link(elsewhere.id);
  expect(await waitFor(() => board.requests.length === 1)).toBe(true);
  await board.answer(0, Response.json({ tasks: [elsewhere] }));
  /* It cannot be shown here, and the notice says so. Nothing else was asked or opened. */
  expect(await waitFor(() => noticeState(host) === "gone")).toBe(true);
  await act(async () => { await Bun.sleep(150); });
  expect({ requests: board.requests, notice: noticeState(host), tray: trayTarget(), scrolled: scrolled.filter(Boolean), hash: dom.location.hash })
    .toEqual({ requests: [" t-legacy "], notice: "gone", tray: null, scrolled: [], hash: `#p=${TARGET_PROJECT}` });
  expect(board.writes).toEqual([]);
});

/* One link is being looked up at a time, and the newest place the operator
   asked to go is the one that stands. */
test("a held link to another project's older task is retired by opening a carried task on this board: its late answer moves nothing", async () => {
  const carried = openTask("t-here", TARGET_PROJECT, "Review the export on this board");
  const elsewhere = finishedTask("t-elsewhere", "other-project", "Close the June ledger");
  boardTasks = [carried];
  const board = summaryBoard({ "other-project": 1 });
  const host = await summaryViewer(TARGET_PROJECT);
  const scrolled = recordScrolls();

  await board.link(elsewhere.id);
  expect(await waitFor(() => board.requests.length === 1 && noticeState(host) === "loading")).toBe(true);
  /* The operator goes to a task of this board meanwhile: the notice leaves with the link it stood for, before any answer. */
  await board.link(carried.id);
  expect(await waitFor(() => scrolled.includes("task:t-here"))).toBe(true);
  expect(linkNotice(host)).toBeNull();
  const went = scrolled.length;
  /* The held read answers now, with the task: nothing follows it. */
  await board.answer(0, Response.json({ tasks: [elsewhere] }));
  await act(async () => { await Bun.sleep(200); });
  expect({ hash: dom.location.hash, project: dom.localStorage.getItem("llvProject"), focus: dom.sessionStorage.getItem("llvTaskFocus"), notice: linkNotice(host), tray: trayTarget(), scrolled: scrolled.length })
    .toEqual({ hash: `#p=${TARGET_PROJECT}`, project: TARGET_PROJECT, focus: null, notice: null, tray: null, scrolled: went });
  expect(host.querySelector('[data-kanban-card="task:t-here"]')).not.toBeNull();
  expect(board.requests).toEqual(["t-elsewhere"]);
});

test("a `#task` link still being read is retired the same way: opening a carried task leaves its late answer with nowhere to take the board", async () => {
  const carried = openTask("t-here", TARGET_PROJECT, "Review the export on this board");
  const elsewhere = finishedTask("t-elsewhere", "other-project", "Close the June ledger");
  boardTasks = [carried];
  const board = summaryBoard({ "other-project": 1 });
  const host = await summaryViewer(TARGET_PROJECT);
  const scrolled = recordScrolls();

  await act(async () => { dom.location.hash = `#task=${elsewhere.id}`; });
  expect(await waitFor(() => board.requests.length === 1 && noticeState(host) === "loading")).toBe(true);
  /* The operator opens a task of this board while the address's task is read. */
  await board.link(carried.id);
  expect(await waitFor(() => scrolled.includes("task:t-here"))).toBe(true);
  expect(linkNotice(host)).toBeNull();
  const went = scrolled.length;
  /* The held read answers now, with the task in its own project: the board stays where the operator went. */
  await board.answer(0, Response.json({ tasks: [elsewhere] }));
  await act(async () => { await Bun.sleep(200); });
  expect({ project: dom.localStorage.getItem("llvProject"), focus: dom.sessionStorage.getItem("llvTaskFocus"), notice: linkNotice(host), tray: trayTarget(), scrolled: scrolled.length })
    .toEqual({ project: TARGET_PROJECT, focus: null, notice: null, tray: null, scrolled: went });
  expect(host.querySelector('[data-kanban-card="task:t-here"]')).not.toBeNull();
  expect(board.requests).toEqual(["t-elsewhere"]);
});

test("a `#task` link opened after a conversation's link is read on its own: the earlier link's Retry and gone lines do not stand in its way", async () => {
  const later = finishedTask("t-later", TARGET_PROJECT, "File the July returns");
  boardTasks = [openTask("t-done", TARGET_PROJECT, "Shipped this week", "done")];
  const board = summaryBoard({ [TARGET_PROJECT]: 2 });
  const host = await summaryViewer(TARGET_PROJECT);

  await board.link("t-first");
  expect(await waitFor(() => board.requests.length === 1)).toBe(true);
  await board.answer(0, new Response(null, { status: 503 }));
  expect(await waitFor(() => noticeState(host) === "failed")).toBe(true);
  /* The address names another older task while the first link still offers Retry. */
  await act(async () => { dom.location.hash = `#task=${later.id}`; });
  expect(await waitFor(() => board.requests.length === 2 && noticeState(host) === "loading")).toBe(true);
  expect(board.requests).toEqual(["t-first", "t-later"]);
  await board.answer(1, Response.json({ tasks: [later] }));
  expect(await waitFor(() => linkNotice(host) === null && trayTarget() !== null)).toBe(true);
  expect(trayTarget()).toEqual({ id: "t-later", title: "File the July returns", focused: en["kanban.showOnBoard"] });

  /* And the other way round: a conversation's link replaces a `#task` link that ended on its gone line. */
  await act(async () => { dom.location.hash = "#task=t-nowhere"; });
  expect(await waitFor(() => board.requests.length === 3)).toBe(true);
  await board.answer(2, Response.json({ tasks: [] }));
  expect(await waitFor(() => noticeState(host) === "gone")).toBe(true);
  await board.link("t-second");
  expect(await waitFor(() => board.requests.length === 4 && noticeState(host) === "loading")).toBe(true);
  await board.answer(3, Response.json({ tasks: [] }));
  expect(await waitFor(() => noticeState(host) === "gone")).toBe(true);
  /* Close dismisses the conversation's link, and the `#task` link it replaced does not come back. */
  await act(async () => { (linkNotice(host)!.querySelector("[data-task-link-close]") as HTMLElement).click(); });
  expect(await waitFor(() => linkNotice(host) === null)).toBe(true);
  expect(board.requests).toEqual(["t-first", "t-later", "t-nowhere", "t-second"]);
  expect(doneCards(host)).toEqual(["task:t-done"]);
  expect(board.writes).toEqual([]);
});

/* A finished task past the board's retention has no card. A link to it lands
   on its row of the Hidden tray with the keyboard on that row's Show, on this
   board and on another project's, and stores nothing. */
test("a link to an expired finished task lands on its Hidden tray row with Show focused, from this project and from another, with one finished card and nothing stored", async () => {
  const expired = finishedTask(" o2 ", TARGET_PROJECT, "Archive the May exports\nmore");
  boardTasks = [openTask("t-done", TARGET_PROJECT, "Shipped this week", "done"), openTask("t-work", TARGET_PROJECT, "Prepare the quarterly export")];
  for (const from of [TARGET_PROJECT, "other-project"]) {
    const board = summaryBoard({ [TARGET_PROJECT]: 2 });
    const host = await summaryViewer(from);
    const before = storedPreferences();
    await board.link(expired.id);
    expect(await waitFor(() => board.requests.length === 1)).toBe(true);
    await board.answer(0, Response.json({ tasks: [expired] }));
    expect(await waitFor(() => linkNotice(host) === null && trayTarget() !== null)).toBe(true);
    expect({ from, hash: dom.location.hash, tray: trayTarget(), done: doneCards(host), requests: board.requests, writes: board.writes, stored: storedPreferences() === before })
      .toEqual({ from, hash: `#p=${TARGET_PROJECT}`, tray: { id: " o2 ", title: "Archive the May exports", focused: en["kanban.showOnBoard"] }, done: ["task:t-done"], requests: [" o2 "], writes: [], stored: true });
    /* Escape closes the tray and the keyboard returns to the control that leads to it. */
    await act(async () => { dispatch(document as unknown as EventTarget, new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(await waitFor(() => document.querySelector(".hidden-tray") === null)).toBe(true);
    unmountViewer();
    document.body.replaceChildren();
    resetFilesClientCacheForTests();
    dom.localStorage.clear();
    dom.sessionStorage.clear();
    boards = {};
  }
});

async function mountViewer(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await act(async () => { await Bun.sleep(50); });
  return host as unknown as HTMLElement;
}

function unmountViewer() {
  if (!mounted) return;
  const root = mounted;
  mounted = null;
  act(() => { root.unmount(); });
}

/** Level-triggered settling: polls until the condition holds or the bounded
    window elapses, driving timers/microtasks through `act` between checks. */
async function waitFor(check: () => boolean, timeoutMs = 3_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return true;
    await act(async () => { await Bun.sleep(40); });
  }
  return check();
}

/** The navigation-loop oracle, applied to EVERY ordering: once the run under
    test settles, resolution must not have pushed a single history entry (a
    push loop grows the stack and breaks Back), must write nothing further,
    and must leave the tab on the same URL. Valid only alongside an assertion
    about the outcome itself — a quiescence check over a failed open says
    nothing, which is exactly how the first version of the loop test passed
    on the defective base. */
async function expectNavigationQuiescence(elapse: () => Promise<void> = () => act(async () => { await Bun.sleep(300); })): Promise<void> {
  const settled = historyWrites.length;
  const hashAtSettle = dom.location.hash;
  await elapse();
  expect(historyWrites.every((write) => write.startsWith("replace:"))).toBe(true);
  expect(historyWrites.length).toBe(settled);
  expect(dom.location.hash).toBe(hashAtSettle);
}

/** happy-dom's event classes do not structurally match lib.dom's, so the cast
    lives in one place rather than at every dispatch site. */
function dispatch(target: EventTarget, event: unknown): boolean {
  return target.dispatchEvent(event as Event);
}

/** The app refetches `/api/files` on this event, so a feed change lands at once
    instead of waiting out the 10s poll. */
async function refreshFeed(): Promise<void> {
  await act(async () => {
    dispatch(dom as unknown as EventTarget, new dom.Event("llv:files-changed", { bubbles: false }));
    await Bun.sleep(120);
  });
}

/** Drives the real search: `/` opens the palette, or goes to the Overview's own
    field, a keystroke lands in it, and the found message is clicked — the
    operator's own path to a selection. */
async function findAndSelect(host: HTMLElement, query: string): Promise<void> {
  await act(async () => {
    dispatch(dom as unknown as EventTarget, new dom.KeyboardEvent("keydown", { key: "/", bubbles: true, cancelable: true }));
  });
  const input = document.querySelector<HTMLInputElement>("[data-search-input]") ?? host.querySelector<HTMLInputElement>("[data-overview-search]");
  if (!input) throw new Error("no search opened");
  const result = '[data-search-result], [data-overview-found] [data-found^="message:"]';
  await act(async () => {
    /* react-dom decided whether native `input` events drive onChange when it
       was first imported — before any window existed here. Focusing and adding
       the keydown makes the keystroke land under either decision. */
    input.focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, query);
    dispatch(input, new dom.Event("input", { bubbles: true }));
    dispatch(input, new dom.KeyboardEvent("keydown", { key: "a", bubbles: true }));
  });
  /* Past the 250ms debounce and the answer. */
  expect(await waitFor(() => document.querySelector(result) !== null)).toBe(true);
  const row = document.querySelector(result) as HTMLElement;
  await act(async () => {
    dispatch(row, new dom.MouseEvent("click", { bubbles: true, cancelable: true }));
  });
}

/** The conversation open on the desktop Board (#1695): a reader showing its transcript, on its card or in the
    Board's window. What a link, a search or a catalog row must end on. */
const openOnBoard = (host: HTMLElement, path: string): Element | null => {
  const board = host.querySelector("[data-kanban-board]");
  return board
    ? Array.from(board.querySelectorAll("[data-kanban-reader]")).find((reader) => reader.matches(`[data-link-path="${path}"]`) || reader.querySelector(`[data-link-path="${path}"]`) !== null) ?? null
    : null;
};
/** The conversation drawn on the Board at all: its tile, or its open reader. */
const onBoard = (host: HTMLElement, path: string): Element | null =>
  host.querySelector(`[data-kanban-board] [data-member="${path}"]`) ?? openOnBoard(host, path);

test("a search selection opens the conversation even when the tab already sits on its hash", async () => {
  /* The defect this pins (#1054 review, HIGH): the palette navigated by
     assigning `location.hash`, and assigning an UNCHANGED hash fires no
     hashchange — so selecting a conversation the tab was already pointed at
     closed the overlay and opened nothing. The hash outlives the conversation
     being on screen, which is routine here: this transcript drops out of the
     capped feed while the `#f=` entry that opened it stays put. "Find, open,
     continue" stopped at find. */
  const searchRow = fileEntry({
    path: PATH_ONLY_PATH,
    name: "path-only-conversation.jsonl",
    project: TARGET_PROJECT,
    title: "The conversation the operator went looking for",
  });
  /* Beyond the cap: served ONLY to a pinned request, and only while `inFeed`
     holds. Nothing but a resolver entry can pin it, which is what makes the
     final assertion discriminating. */
  let inFeed = true;
  stubFetch((pin) => (inFeed && pin === PATH_ONLY_PATH ? [otherRow, searchRow] : [otherRow]));
  searchHits = [PATH_ONLY_PATH];

  const hash = `#f=${encodeURIComponent(PATH_ONLY_PATH)}`;
  dom.location.hash = hash;
  const host = await mountViewer();
  expect(await waitFor(() => openOnBoard(host, PATH_ONLY_PATH) !== null)).toBe(true);

  /* The transcript ages out of the feed. The card goes with it; the hash does
     not — no navigation happened, so there is nothing to change it. */
  inFeed = false;
  await refreshFeed();
  expect(await waitFor(() => onBoard(host, PATH_ONLY_PATH) === null)).toBe(true);
  expect(dom.location.hash).toBe(hash);

  /* Now the operator searches for what they sent and picks that conversation —
     the one the tab's hash still names. */
  inFeed = true;
  await findAndSelect(host, "heliotrope");

  /* It opens on the board, the standard surface with its composer, and the
     palette is gone. */
  expect(await waitFor(() => openOnBoard(host, PATH_ONLY_PATH) !== null)).toBe(true);
  expect(document.querySelector("[data-global-search]")).toBeNull();
  expect(dom.location.hash).toBe(hash);
});

test("a saved «Список» preference does not swallow a search selection — it opens ready to continue", async () => {
  /* The defect this pins (#1054 review, HIGH): the selection reached the
     resolver, the node materialized, the project was selected — and the board
     still rendered the catalog list, because the saved view preference won view
     resolution. The operator searched to LEAVE that list and was handed it back
     with no card and no composer. */
  const searchRow = fileEntry({
    path: PATH_ONLY_PATH,
    name: "path-only-conversation.jsonl",
    project: TARGET_PROJECT,
    title: "The conversation the operator went looking for",
  });
  stubFetch((pin) => (pin === PATH_ONLY_PATH ? [otherRow, searchRow] : [otherRow]));
  searchHits = [PATH_ONLY_PATH];
  /* «Список» is a real face for this project (it has a catalog) AND it is the
     face the operator saved. */
  projectCatalog = [{ project: TARGET_PROJECT, smt: 9_000, conversations: 4 }];
  boards[TARGET_PROJECT] = { ...emptyBoard(), prefs: { ...emptyBoard().prefs, viewMode: "list" } };

  const host = await mountViewer();
  await findAndSelect(host, "heliotrope");

  /* The conversation is on the standard surface, with the composer that makes
     "continue" possible. */
  expect(await waitFor(() => openOnBoard(host, PATH_ONLY_PATH) !== null)).toBe(true);
  expect(await waitFor(() => host.querySelector("textarea") !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  expect(document.querySelector("[data-global-search]")).toBeNull();
  /* And the operator's saved preference was never rewritten on their behalf. */
  expect(boards[TARGET_PROJECT]!.prefs.viewMode).toBe("list");
});

test("#c= to a conversation whose only present generation is an archived predecessor opens it", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  /* The global scope is capped past the conversation; the pinned scope (by id
     or by the resolved transcript path) serves the archived predecessor row. */
  stubFetch((pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, predecessorRow] : [otherRow]));

  const host = await mountViewer();

  /* The conversation's project is selected and its card materializes. */
  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  /* The canonical link survives resolution. */
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(CONVERSATION_ID)}`);
  /* No visible failure state: this link RESOLVED. */
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  await expectNavigationQuiescence();
});

test("#c= resolution OPENS the conversation and never navigates in a loop", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch((pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, predecessorRow] : [otherRow]));

  const host = await mountViewer();
  /* The loop oracle is conditioned on a SUCCESSFUL open: on the defective base
     the card never materializes and this assertion REDs. The first version of
     this test ignored the waitFor result and green-lit the base. */
  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  /* The canonical link survives resolution untouched — the observed prod
     symptom retyped the same URL four times; here the resolver may retype the
     entry it stands on at most a bounded number of times, all replaces. */
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(CONVERSATION_ID)}`);
  expect(historyWrites.length).toBeLessThanOrEqual(3);
  await expectNavigationQuiescence();
});

test("#c= from a tab standing on another project switches to the target's project and opens", async () => {
  dom.localStorage.setItem("llvProject", "other-project");
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch((pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, targetRow] : [otherRow]));

  const host = await mountViewer();

  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  await expectNavigationQuiescence();
});

test("#c= whose row arrives only via the pinned fetch keeps its pin after resolving", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch((pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, targetRow] : [otherRow]));

  const host = await mountViewer();

  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  await act(async () => { await Bun.sleep(200); });
  /* The scope transition after resolution serves an EMPTY placeholder before
     its own fetch lands; that placeholder must not release the hydrated pin.
     A released pin shows up here as a trailing UNPINNED /api/files request —
     and as the card evaporating from the board. */
  const filesRequests = requestLog.filter((url) => url.startsWith("/api/files"));
  expect(filesRequests.length).toBeGreaterThan(0);
  expect(filesRequests[filesRequests.length - 1]).toContain("path=");
  expect(openOnBoard(host, TARGET_PATH)).not.toBeNull();
  await expectNavigationQuiescence();
});

test("#c= to a conversation the plain catalog carries opens it without a pinned catalog request", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch(() => [otherRow, targetRow]);

  const host = await mountViewer();

  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  await act(async () => { await Bun.sleep(200); });
  /* A pin is a request scope of its own, so the whole catalog comes down again
     for it. The plain catalog already carries this conversation: nothing asks
     for it by name, before the link resolves or after. */
  const filesRequests = requestLog.filter((url) => url.startsWith("/api/files"));
  expect(filesRequests.length).toBeGreaterThan(0);
  expect(filesRequests.filter((url) => url.includes("path="))).toEqual([]);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  await expectNavigationQuiescence();
});

test("a link on a warm tab to a conversation the plain catalog carries sends no pinned request", async () => {
  stubFetch(() => [otherRow, targetRow]);
  const host = await mountViewer();
  await act(async () => { await Bun.sleep(100); });

  await act(async () => { dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`; });

  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  await act(async () => { await Bun.sleep(200); });
  expect(requestLog.filter((url) => url.startsWith("/api/files") && url.includes("path="))).toEqual([]);
  await expectNavigationQuiescence();
});

/** Mirrors `STALE_FOCUS_REPLAY_MS` in Viewer.tsx. */
const STALE_DEADLINE_MS = 8_000;

onTestClock("the not-found deadline waits for the pinned scope's own payload; a stand-in from another scope does not start it", async () => {
  /* A warm tab: the global scope has already answered when the hash changes
     (a pasted link, the palette, Back/Forward), so the pinned scope is served
     by the last-known stand-in at once (#1432). The pinned fetch, the only one
     that can carry the target, outlasts the deadline. The stand-in carries
     `loaded` and says nothing about the target, so it must not start the
     clock: with the clock started on it, a slow pinned fetch was reported
     stale before it could answer, and the row it finally carried was dropped. */
  const pinned = deferred();
  stubFetch(
    (pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, targetRow] : [otherRow]),
    undefined, { hold: pin => pin === CONVERSATION_ID ? pinned.promise : undefined },
  );
  const filesRequests = () => requestLog.filter((url) => url.startsWith("/api/files"));

  const host = await mountViewerOnTestClock();
  expect(filesRequests().some((url) => !url.includes("path="))).toBe(true);

  await act(async () => { dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`; });
  expect(await advanceUntil(() => filesRequests().some((url) => url.includes("path=")))).toBe(true);

  /* Past the deadline as measured from the stand-in: no notice, still pending. */
  await elapse(STALE_DEADLINE_MS + 300);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  expect(onBoard(host, TARGET_PATH)).toBeNull();

  /* The pinned payload lands and the link resolves. */
  pinned.release();
  await settle();
  expect(await advanceUntil(() => openOnBoard(host, TARGET_PATH) !== null, 100, 30)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  await expectNavigationQuiescence(quiescent);
});

test("legacy #f= to an archived predecessor transcript opens it the same way", async () => {
  dom.location.hash = `#f=${encodeURIComponent(TARGET_PATH)}`;
  /* Resolution retypes the entry to the canonical `#c=` form, so the follow-up
     intent pins by conversation id — the server answers both, and so does this
     stub. */
  stubFetch((pin) => (pin === TARGET_PATH || pin === CONVERSATION_ID ? [otherRow, predecessorRow] : [otherRow]));

  const host = await mountViewer();

  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  await expectNavigationQuiescence();
});

/* After two account switches the payload can carry two archived generations
   of one conversation and not yet its current one (2026-10-07). */
const OLDER_ARCHIVED = "/sessions/old.jsonl";
const NEWER_ARCHIVED = "/sessions/newer.jsonl";
const ARRIVING_SUCCESSOR = "/sessions/successor.jsonl";
const olderArchivedRow = fileEntry({ ...targetRow, path: OLDER_ARCHIVED, generation: 1, migratedTo: NEWER_ARCHIVED });
const newerArchivedRow = fileEntry({ ...targetRow, path: NEWER_ARCHIVED, generation: 2, migratedTo: ARRIVING_SUCCESSOR });
const arrivingSuccessorRow = fileEntry({ ...targetRow, path: ARRIVING_SUCCESSOR, generation: 3 });
const conversationPaths = [OLDER_ARCHIVED, NEWER_ARCHIVED, ARRIVING_SUCCESSOR];

for (const [order, archived] of [
  ["older first", [olderArchivedRow, newerArchivedRow]],
  ["newer first", [newerArchivedRow, olderArchivedRow]],
] as const) {
  for (const link of ["canonical", "legacy"] as const) {
    test(`a ${link} link to a conversation switched twice opens it with its archived rows ${order}, then follows the successor`, async () => {
      dom.location.hash = link === "canonical" ? `#c=${encodeURIComponent(CONVERSATION_ID)}` : `#f=${encodeURIComponent(OLDER_ARCHIVED)}`;
      let successorArrived = false;
      const rows = () => [otherRow, ...archived, ...(successorArrived ? [arrivingSuccessorRow] : [])];
      stubFetch((pin) => (pin === CONVERSATION_ID || conversationPaths.includes(pin) ? rows() : [otherRow]));

      const host = await mountViewer();

      expect(await waitFor(() => conversationPaths.some((path) => openOnBoard(host, path) !== null))).toBe(true);
      expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
      await expectNavigationQuiescence();

      successorArrived = true;
      await refreshFeed();

      expect(await waitFor(() => openOnBoard(host, ARRIVING_SUCCESSOR) !== null)).toBe(true);
      /* One card for the conversation: neither archived row is drawn beside it. */
      expect(onBoard(host, OLDER_ARCHIVED)).toBeNull();
      expect(onBoard(host, NEWER_ARCHIVED)).toBeNull();
      expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
    }, 20_000);
  }
}

test("an id no payload can resolve gets a visible notice, never a silent landing", async () => {
  dom.location.hash = "#c=conversation_nowhere-to-be-found";
  stubFetch(() => [otherRow]);

  const host = await mountViewer();

  /* Bounded by the same deadline a Back/Forward replay uses (8s). */
  expect(await waitFor(() => host.querySelector("[data-stale-focus-notice]") !== null, 10_000)).toBe(true);
  expect(host.textContent).toContain(en["viewer.staleFocusEntry"]);
  /* Failing must not navigate either: the hash the operator pasted stays. */
  await expectNavigationQuiescence();
}, 15_000);

test("a true-miss notice is DURABLE: it outlives the old self-dismiss window and clears on navigation", async () => {
  dom.location.hash = "#c=conversation_nowhere-to-be-found";
  stubFetch(() => [otherRow]);

  const host = await mountViewer();

  expect(await waitFor(() => host.querySelector("[data-stale-focus-notice]") !== null, 10_000)).toBe(true);
  /* Pre-fix the notice evaporated 6s after appearing while the dead #c= hash
     stayed put — the operator was back on the silent default view. */
  await act(async () => { await Bun.sleep(6_500); });
  expect(host.querySelector("[data-stale-focus-notice]")).not.toBeNull();
  /* Navigation is a legitimate exit: moving to a project retires the claim. */
  await act(async () => { dom.location.hash = "#p=other-project"; });
  expect(await waitFor(() => host.querySelector("[data-stale-focus-notice]") === null)).toBe(true);
}, 30_000);

test("the durable not-found notice has an explicit dismiss", async () => {
  dom.location.hash = "#c=conversation_nowhere-to-be-found";
  stubFetch(() => [otherRow]);

  const host = await mountViewer();

  expect(await waitFor(() => host.querySelector("[data-stale-focus-notice]") !== null, 10_000)).toBe(true);
  const dismiss = host.querySelector("[data-stale-focus-dismiss]") as HTMLElement | null;
  expect(dismiss).not.toBeNull();
  await act(async () => { dismiss!.click(); });
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
}, 20_000);

test("#f= naming a report file (anchor glued on as %23) opens the file preview, never a conversation not-found", async () => {
  const report = "/workspace/checkout/reports/round-2/index.html";
  dom.location.hash = `#f=${encodeURIComponent(report + "#decision-graph")}`;
  stubFetch(() => [otherRow]);

  const host = await mountViewer();

  /* The preview takes the link: its sheet opens and asks the artifact route
     about the file (this stub answers 404, so it names the missing path). */
  expect(await waitFor(() => document.querySelector("[data-artifact-preview]") !== null)).toBe(true);
  expect(await waitFor(() => document.querySelector("[data-preview-failure-path]")?.textContent === report)).toBe(true);
  /* …and the conversation router never claims it: past the not-found deadline
     there is no stale-focus notice. */
  await act(async () => { await Bun.sleep(9_000); });
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  expect(host.textContent).not.toContain(en["viewer.staleFocusEntry"]);
}, 20_000);

/* A cold scope the server cannot build in time answers 503 and nothing else.
   The link keeps the scope that asked for it, says it is opening, and opens
   when that scope answers.

   These cases own the clock: nothing waits on real time, answers the test
   wants late are held on a promise it releases, and time passes only by the
   amounts the case advances. A paused event loop cannot change what they
   observe. */
const OTHER_ID = "conversation_second-target";
const OTHER_PATH = "/sessions/second-target.jsonl";
const secondRow = fileEntry({ path: OTHER_PATH, name: "second-target.jsonl", project: TARGET_PROJECT, title: "The second conversation", conversationId: OTHER_ID });
const pinnedOverlay = (pin: string) => (pin === CONVERSATION_ID ? [TARGET_PATH] : pin === OTHER_ID ? [OTHER_PATH] : []);
const pathScopeRequests = (path: string) => requestLog.filter((url) => url.startsWith("/api/files") && url.includes(`path=${encodeURIComponent(path)}`));
const filesScopeRequests = (id: string) => requestLog.filter((url) => url.startsWith("/api/files") && url.includes(`path=${id}`));
/** The longest retry delay the files client waits (`FILES_HYDRATE_RETRY_MAX_MS`) plus a margin. */
const LONGEST_RETRY_MS = 31_000;

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

/** Let every promise already queued run, inside `act`. */
async function settle(): Promise<void> {
  await act(async () => { for (let round = 0; round < 24; round += 1) await Promise.resolve(); });
}

/** Move the test clock forward, then let what the timers started finish. */
async function advance(ms: number): Promise<void> {
  await act(async () => { jest.advanceTimersByTime(ms); });
  await settle();
}

/** Advance in small steps until the state under test holds. The check reads
    state, never time, so the number of steps taken decides nothing. */
async function advanceUntil(check: () => boolean, stepMs = 250, maxSteps = 200): Promise<boolean> {
  for (let step = 0; step < maxSteps; step += 1) {
    if (check()) return true;
    await advance(stepMs);
  }
  return check();
}

/** Pass `totalMs` of clock in one-second steps, letting each step's work finish
    before the next, so a retry chain runs out the way it would in a tab. */
async function elapse(totalMs: number): Promise<void> {
  for (let passed = 0; passed < totalMs; passed += 1_000) await advance(Math.min(1_000, totalMs - passed));
}

async function mountViewerOnTestClock(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await settle();
  return host as unknown as HTMLElement;
}

function onTestClock(name: string, body: () => Promise<void>): void {
  test(name, async () => {
    jest.useFakeTimers();
    try {
      await body();
    } finally {
      unmountViewer();
      /* happy-dom delivers hashchange on a window timer: drain it while the
         clock is still the test's, so none is left to fire on the real one. */
      jest.advanceTimersByTime(50);
      jest.useRealTimers();
    }
  }, 20_000);
}

const quiescent = () => advance(300);
const noticeKind = (host: HTMLElement) => host.querySelector("[data-link-pending-notice]")?.getAttribute("data-link-pending-notice") ?? null;

for (const hash of [`#c=${CONVERSATION_ID}`, `#f=${encodeURIComponent(TARGET_PATH)}`]) {
  test(`phone ${hash} skips the saved board while resolving the initial link`, async () => {
    Object.assign(dom, { matchMedia: (query: string) => ({ ...matchMedia(query), matches: query === MOBILE_LAYOUT_QUERY }) });
    try {
      dom.location.hash = hash;
      // Drain the fixture navigation before subscribing, as for a pasted URL.
      await new Promise<void>(resolve => dom.setTimeout(resolve, 0));
      dom.localStorage.setItem("llvProject", "other-project");
      const held = new Promise<void>(() => {});
      stubFetch(() => [], undefined, { hold: () => held });
      const host = await mountViewer();
      expect(host.textContent).not.toContain("other-project");
      expect(await waitFor(() => noticeKind(host) === "opening")).toBe(true);
      expect(host.textContent).toContain("other-project");
    } finally {
      unmountViewer();
      Object.assign(dom, { matchMedia });
    }
  });
}

for (const hash of [`#c=${CONVERSATION_ID}`, `#f=${encodeURIComponent(TARGET_PATH)}`, "#f=spawn:saved", "#c=spawn:saved"]) test(`a refused ${hash} never falls through to a matching board row or a transcript pin`, async () => {
  dom.location.hash = hash;
  const path = hash.includes("spawn:") ? "spawn:saved" : TARGET_PATH;
  stubFetch(() => [{ ...targetRow, path }], undefined, { entry: () => Response.json({}, { status: 403 }) });
  const host = await mountViewer();
  expect(await waitFor(() => !!host.querySelector("[data-stale-focus-notice]"))).toBe(true);
  expect(host.textContent).toContain(en["orchPanel.accessDenied"]);
  expect(openOnBoard(host, path)).toBeNull();
  expect(filesScopeRequests(CONVERSATION_ID)).toEqual([]);
  expect(pathScopeRequests(path)).toEqual([]);
});

test("a saved launch still starting can open its provisional board card", async () => {
  const path = "spawn:saved";
  dom.location.hash = "#f=" + encodeURIComponent(path);
  stubFetch(() => [{ ...targetRow, path }], undefined, { entry: () => Response.json({}, { status: 409 }) });
  await mountViewer();
  expect(await waitFor(() => dom.location.hash === "#c=" + CONVERSATION_ID)).toBe(true);
  expect(requestLog).toContain("/api/conversations/entry?conversationId=spawn%3Asaved");
});

test("a missing conversation says so while the board is still held", async () => {
  dom.location.hash = `#c=${CONVERSATION_ID}`;
  const held = deferred();
  stubFetch(() => [], undefined, { hold: () => held.promise, entry: () => Response.json({}, { status: 404 }) });
  const host = await mountViewer();
  expect(await waitFor(() => host.textContent?.includes(en["orchPanel.transcriptNotFound"]) === true)).toBe(true);
});

test("a later navigation retires the ID even when its entry request ignores cancellation", async () => {
  dom.location.hash = `#c=${CONVERSATION_ID}`;
  const held = deferred();
  stubFetch(() => [], undefined, { hold: () => held.promise, entry: async () => {
    await held.promise;
    return Response.json({ file: targetRow });
  } });
  const host = await mountViewer();
  expect(requestLog.some(url => url.includes("/api/conversations/entry?"))).toBe(true);
  await act(async () => { dom.location.hash = "#p=elsewhere"; await Bun.sleep(25); });
  await act(async () => { held.release(); await Bun.sleep(25); });
  expect(dom.location.hash).toBe("#p=elsewhere");
  expect(openOnBoard(host, TARGET_PATH)).toBeNull();
  expect(requestLog.some(url => url.includes("/api/orchestrator/seat?project=" + TARGET_PROJECT))).toBe(false);
});

onTestClock("a resolved #c= keeps the scope that resolved it and never asks for the transcript path", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch(
    (pin) => (pin === CONVERSATION_ID || pin === TARGET_PATH ? [otherRow, targetRow] : [otherRow]),
    undefined,
    { unavailable: (pin) => pin === TARGET_PATH, overlay: pinnedOverlay },
  );

  const host = await mountViewerOnTestClock();

  expect(await advanceUntil(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  await advance(1_200);
  expect(openOnBoard(host, TARGET_PATH)).not.toBeNull();
  expect(pathScopeRequests(TARGET_PATH)).toEqual([]);
  expect(filesScopeRequests(CONVERSATION_ID).length).toBeGreaterThan(0);
  expect(host.textContent).not.toContain("reconnecting");
  expect(host.querySelector("[data-link-pending-notice]")).toBeNull();
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  await expectNavigationQuiescence(quiescent);
});

onTestClock("a link whose scope is unavailable says it is opening, then retrying, and opens when the scope answers", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  /* The scope's answers are held until the test has seen the opening notice. A
     request the client abandons and asks again stays held too. */
  const firstAnswer = deferred();
  let answers = 0;
  stubFetch(
    (pin) => (pin === CONVERSATION_ID ? [otherRow, targetRow] : [otherRow]),
    undefined,
    {
      hold: (pin) => (pin === CONVERSATION_ID ? firstAnswer.promise : undefined),
      unavailable: (pin) => pin === CONVERSATION_ID && ++answers <= 2,
      overlay: pinnedOverlay,
    },
  );

  const host = await mountViewerOnTestClock();

  expect(await advanceUntil(() => noticeKind(host) === "opening")).toBe(true);
  expect(host.textContent).toContain(en["viewer.linkOpening"]);
  expect(filesScopeRequests(CONVERSATION_ID).length).toBeGreaterThan(0);
  expect(answers).toBe(0);
  expect(onBoard(host, TARGET_PATH)).toBeNull();

  /* The first 503 arrives; the retry is queued behind the client's backoff. */
  firstAnswer.release();
  await settle();
  expect(await advanceUntil(() => noticeKind(host) === "retrying")).toBe(true);
  expect(host.textContent).toContain(en["viewer.linkRetrying"]);
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  expect(onBoard(host, TARGET_PATH)).toBeNull();

  expect(await advanceUntil(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(answers).toBeGreaterThanOrEqual(3);
  expect(host.querySelector("[data-link-pending-notice]")).toBeNull();
  expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(CONVERSATION_ID)}`);
  expect(pathScopeRequests(TARGET_PATH)).toEqual([]);
  await expectNavigationQuiescence(quiescent);
});

onTestClock("a link that opens at once never flashes the pending notice", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch(() => [otherRow, targetRow]);

  const host = await mountViewerOnTestClock();
  expect(await advanceUntil(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  /* Past the notice's own delay on the test clock. */
  await advance(1_200);
  expect(host.querySelector("[data-link-pending-notice]")).toBeNull();
});

onTestClock("a new link replaces one that is still pending, and the old scope is never asked again", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  /* The first link's scope answers only after the hash has moved on, and then
     with the transcript available. */
  const firstScope = deferred();
  let firstScopeAvailable = false;
  stubFetch(
    (pin) => (pin === CONVERSATION_ID ? [otherRow, targetRow] : pin === OTHER_ID ? [otherRow, secondRow] : [otherRow]),
    undefined,
    {
      hold: (pin) => (pin === CONVERSATION_ID ? firstScope.promise : undefined),
      unavailable: (pin) => pin === CONVERSATION_ID && !firstScopeAvailable,
      overlay: pinnedOverlay,
    },
  );

  const host = await mountViewerOnTestClock();
  expect(await advanceUntil(() => noticeKind(host) === "opening")).toBe(true);
  expect(filesScopeRequests(CONVERSATION_ID).length).toBeGreaterThan(0);
  expect(onBoard(host, TARGET_PATH)).toBeNull();

  const changedAt = requestLog.length;
  await act(async () => { dom.location.hash = `#c=${encodeURIComponent(OTHER_ID)}`; });
  expect(await advanceUntil(() => openOnBoard(host, OTHER_PATH) !== null)).toBe(true);

  /* The old scope can now answer with its transcript; the link that asked for
     it is gone, so nothing of it may reach the board and nothing asks again. */
  firstScopeAvailable = true;
  firstScope.release();
  await settle();
  await elapse(LONGEST_RETRY_MS);
  expect(onBoard(host, TARGET_PATH)).toBeNull();
  expect(openOnBoard(host, OTHER_PATH)).not.toBeNull();
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(OTHER_ID)}`);
  expect(requestLog.slice(changedAt).filter((url) => url.startsWith("/api/files") && url.includes(`path=${CONVERSATION_ID}`))).toEqual([]);
  expect(host.querySelector("[data-link-pending-notice]")).toBeNull();
});

onTestClock("navigating away from a pending link clears its notice and stops asking for its scope", async () => {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch(
    (pin) => (pin === CONVERSATION_ID ? [otherRow, targetRow] : [otherRow]),
    undefined,
    { unavailable: (pin) => pin === CONVERSATION_ID, overlay: pinnedOverlay },
  );

  const host = await mountViewerOnTestClock();
  /* "retrying" means the first 503 landed, so a retry is queued to be cancelled. */
  expect(await advanceUntil(() => noticeKind(host) === "retrying")).toBe(true);

  await act(async () => { dom.location.hash = "#p=other-project"; });
  expect(await advanceUntil(() => host.querySelector("[data-link-pending-notice]") === null)).toBe(true);
  const settled = requestLog.length;
  await elapse(LONGEST_RETRY_MS);
  expect(requestLog.slice(settled).filter((url) => url.includes(`path=${CONVERSATION_ID}`))).toEqual([]);
  expect(onBoard(host, TARGET_PATH)).toBeNull();
});

/* F5 brings back what the operator was on, and only that: the hash a reload
   reads has to leave the address when the conversation is closed. */
function click(target: Element): Promise<void> {
  return act(async () => {
    dispatch(target, new dom.MouseEvent("click", { bubbles: true, cancelable: true }));
    await Bun.sleep(80);
  });
}

/** A browser reload: the page unmounts, the URL, the history entry and the
    browser's storage stay, and a new page mounts over them. */
async function reload(): Promise<HTMLElement> {
  unmountViewer();
  document.body.replaceChildren();
  resetFilesClientCacheForTests();
  historyWrites = [];
  return mountViewer();
}

async function openTargetByLink(): Promise<HTMLElement> {
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  /* The plain catalog carries the conversation, so the board stays populated after it is closed. */
  stubFetch(() => [otherRow, targetRow]);
  const host = await mountViewer();
  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  return host;
}

test("F5 on an open conversation reopens that conversation", async () => {
  await openTargetByLink();
  const host = await reload();
  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(CONVERSATION_ID)}`);
});

test("the window's close takes the conversation out of the address, and F5 shows the board", async () => {
  const host = await openTargetByLink();
  const close = host.querySelector(`[data-reader-close]`);
  expect(close).not.toBeNull();
  historyWrites = [];
  await click(close!);

  expect(host.querySelector("[data-agent-window-frame]")).toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
  /* Rewritten in place: a push would leave the closed conversation one Back away. */
  expect(historyWrites.length).toBeGreaterThan(0);
  expect(historyWrites.every((write) => write.startsWith("replace:"))).toBe(true);
  expect(parseState(dom.history.state)).toBeNull();

  const reloaded = await reload();
  await act(async () => { await Bun.sleep(300); });
  expect(reloaded.querySelector("[data-agent-window-frame]")).toBeNull();
  expect(reloaded.querySelector("[data-kanban-board]")).not.toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
  expect(reloaded.querySelector("[data-stale-focus-notice]")).toBeNull();
});

test("closing the agent for good takes it out of the address and out of the readers a reload restores", async () => {
  const host = await openTargetByLink();
  const close = host.querySelector(`[data-open-agent-close="${CONVERSATION_ID}"]`);
  expect(close).not.toBeNull();
  historyWrites = [];
  await click(close!);

  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
  expect(historyWrites.every((write) => write.startsWith("replace:"))).toBe(true);
  expect(dom.localStorage.getItem(`llv:kanban-readers:v1:${TARGET_PROJECT}`)).not.toContain(CONVERSATION_ID);

  const reloaded = await reload();
  await act(async () => { await Bun.sleep(300); });
  expect(openOnBoard(reloaded, TARGET_PATH)).toBeNull();
  expect(reloaded.querySelector("[data-kanban-board]")).not.toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
});

test("Escape on the conversation's window takes it out of the address, and F5 shows the board", async () => {
  const host = await openTargetByLink();
  expect(host.querySelector("[data-agent-window-frame]")).not.toBeNull();
  await act(async () => {
    dispatch(document, new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await Bun.sleep(80);
  });
  expect(host.querySelector("[data-agent-window-frame]")).toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);

  const reloaded = await reload();
  await act(async () => { await Bun.sleep(300); });
  expect(reloaded.querySelector("[data-agent-window-frame]")).toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
});

/** The link opened A; the operator then switched the window to B. Kanban
    switches never rewrite the address, so it still names A when the window is left. */
async function openLinkedThenSwitchToSecond(): Promise<HTMLElement> {
  dom.localStorage.setItem(
    `llv:kanban-readers:v1:${TARGET_PROJECT}`,
    JSON.stringify([
      { key: CONVERSATION_ID, path: TARGET_PATH, folded: false },
      { key: OTHER_ID, path: OTHER_PATH, folded: false },
    ]),
  );
  dom.location.hash = `#c=${encodeURIComponent(CONVERSATION_ID)}`;
  stubFetch(() => [otherRow, targetRow, secondRow]);
  const host = await mountViewer();
  expect(await waitFor(() => openOnBoard(host, TARGET_PATH) !== null)).toBe(true);
  const jump = host.querySelector(`[data-open-agent-jump="${OTHER_ID}"]`);
  expect(jump).not.toBeNull();
  await click(jump!);
  expect(host.querySelector(`[data-open-agent-jump="${OTHER_ID}"]`)?.getAttribute("aria-current")).toBe("true");
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent(CONVERSATION_ID)}`);
  return host;
}

async function expectBoardAfterReload(): Promise<void> {
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
  expect(historyWrites.length).toBeGreaterThan(0);
  expect(historyWrites.every((write) => write.startsWith("replace:"))).toBe(true);
  const reloaded = await reload();
  await act(async () => { await Bun.sleep(300); });
  expect(reloaded.querySelector("[data-agent-window-frame]")).toBeNull();
  expect(reloaded.querySelector("[data-kanban-board]")).not.toBeNull();
  expect(dom.location.hash).toBe(`#p=${encodeURIComponent(TARGET_PROJECT)}`);
}

test("leaving the window on another agent than the link names takes the link out of the address (close button)", async () => {
  const host = await openLinkedThenSwitchToSecond();
  historyWrites = [];
  await click(host.querySelector(`[data-reader-close]`)!);
  expect(host.querySelector("[data-agent-window-frame]")).toBeNull();
  await expectBoardAfterReload();
});

test("leaving the window on another agent than the link names takes the link out of the address (Escape)", async () => {
  const host = await openLinkedThenSwitchToSecond();
  historyWrites = [];
  await act(async () => {
    dispatch(document, new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    await Bun.sleep(80);
  });
  expect(host.querySelector("[data-agent-window-frame]")).toBeNull();
  await expectBoardAfterReload();
});

test("closing a conversation the address does not name leaves the address alone", async () => {
  const host = await openTargetByLink();
  const close = host.querySelector(`[data-reader-close]`)!;
  /* The tab moved on to a different conversation's link before this close. */
  dom.history.replaceState(null, "", `#c=${encodeURIComponent("conversation_elsewhere")}`);
  historyWrites = [];
  await click(close);
  expect(dom.location.hash).toBe(`#c=${encodeURIComponent("conversation_elsewhere")}`);
  expect(historyWrites).toEqual([]);
});

function parseState(state: unknown): unknown {
  return state && typeof state === "object" && "llvFocus" in state ? (state as Record<string, unknown>).llvFocus : null;
}

test("a press on an agent's notice opens its conversation in the card, whichever screen it was pressed on", async () => {
  /* `request_attention` moves nothing by itself; the notice's click does. */
  const { ringAgentNotice } = await import("@/components/attention/agentNotice");
  const { resetSoundCaptionsForTests } = await import("@/lib/audio/captions");
  Object.assign(globalThis, { getComputedStyle: dom.getComputedStyle.bind(dom) });
  const row = fileEntry({ path: PATH_ONLY_PATH, name: "path-only-conversation.jsonl", project: TARGET_PROJECT, title: "The conversation the agent points at" });
  stubFetch(() => [otherRow, row]);
  const host = await mountViewer();
  expect(openOnBoard(host, PATH_ONLY_PATH)).toBeNull();

  await act(async () => ringAgentNotice({ id: "attention_test", origin: "root-agent", reason: "Please look here", target: { kind: "conversation", path: PATH_ONLY_PATH }, frameAtCreation: { project: TARGET_PROJECT, rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null } } as never));
  const notice = () => document.querySelector<HTMLElement>('[data-sound-caption="your-move"]');
  expect(await waitFor(() => notice() !== null)).toBe(true);
  await act(async () => { dispatch(notice()!, new dom.MouseEvent("click", { bubbles: true, cancelable: true })); });

  expect(await waitFor(() => openOnBoard(host, PATH_ONLY_PATH) !== null)).toBe(true);
  expect(dom.localStorage.getItem("llvProject")).toBe(TARGET_PROJECT);
  act(() => resetSoundCaptionsForTests());
});
