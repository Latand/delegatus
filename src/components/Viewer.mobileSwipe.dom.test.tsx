import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import type { Pipeline } from "@/lib/pipelines/types";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";

/*
 * #1671 end to end on the phone: the real Viewer, its file poll, its bar and
 * the board under it. The badge in the bar and what the columns pin as
 * needing the operator are one queue (README §4.6; #2072 slice 4), so what
 * a long-press does to a lane has to reach both in the same tap — Hide
 * through the optimistic pipeline record every reader shares, Close lane
 * through the held act the receipt owns — and a hide the server refuses has
 * to put both back. The pipeline PATCH is held open here, so everything
 * asserted before it answers is the optimistic render.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PROJECT = "atlas";
const dom = new Window({ url: `http://localhost/#p=${PROJECT}`, width: 390, height: 844 });
const matchMedia = (query: string) => ({
  matches: String(query) === MOBILE_LAYOUT_QUERY || String(query).includes("pointer: coarse"),
  media: String(query), onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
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
  PointerEvent: dom.PointerEvent,
  MutationObserver: dom.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  matchMedia,
});
Object.assign(dom, { matchMedia });
(dom.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({
  finished: Promise.resolve(), cancel() {}, finish() {}, addEventListener() {}, removeEventListener() {},
});
(dom.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};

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
const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
const { pendingPipelineActs } = await import("./mobile/MobilePipelineScreen");
const { receipts } = await import("./mobile/MobileReceipt");
const { getMobileNav, resetMobileNavForTests } = await import("./mobile/mobileNav");
const { resetDismissalOverlayForTests } = await import("./attention/dismissalOverlay");

const NOW = Math.floor(Date.now() / 1000);
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1_000).toISOString();

const finished = {
  root: "claude-projects", name: "done.jsonl", path: "/repo/done.jsonl", project: PROJECT, title: "Write the release notes",
  engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: NOW - 900, size: 2_048, activity: "recent",
  proc: null, pid: null, model: "opus", pendingQuestion: null, waitingInput: null, conversationId: "conversation_done",
} as unknown as FileEntry;

const lane = (id: string, task: string): Pipeline => ({
  id, task, taskIds: [], project: PROJECT, repoDir: "/repo", worktreeDir: `/repo-${id}`, branch: `lane/${id}`, baseBranch: "main", baseRef: "main",
  /* Every stage and attempt carries the role it runs under, as the engine
     records it: the task projection the columns read relies on it. */
  lastPassedCommit: "", stages: [
    { id: "implement", kind: "run", effectiveRole: { roleId: "builder", access: "read-write", promptScaffold: null } },
    { id: "review", kind: "review-loop", effectiveRole: { roleId: "reviewer", access: "read-only", promptScaffold: null } },
  ],
  runs: [{ stageId: "review", attempts: [{ n: 2, state: "failed", effectiveRole: { roleId: "reviewer", access: "read-only", promptScaffold: null }, verdict: { status: "fail", findings: ["one"] }, completedAt: iso(3_600) }] }],
  cursor: { stageId: "review", state: "reviewing", input: null, activatedBy: null },
  state: "needs_decision", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null,
  createdAt: iso(7_200), closedAt: null,
}) as unknown as Pipeline;

const PIPELINES = [lane("p-a", "Fast conversation switching"), lane("p-b", "Stage verdict recovery")];

const emptyBoard = (): BoardProjectStateV1 => ({
  schemaVersion: 1, revision: 1, updatedAt: new Date(0).toISOString(), pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: null, taskPanelOpen: false },
});
let board = emptyBoard();
let pipelineReply: ((body: Record<string, unknown>) => Promise<Response>) | null = null;
/* What the file scan serves: a test the server closes a lane in moves it here. */
let served: Pipeline[] = PIPELINES;
const pipelinePatches: Array<Record<string, unknown>> = [];
/* Every POST to `/api/attention/dismissals` (docs/design/needs-attention.md §5),
   and how the server answers it: at once with its own instant, unless a test
   holds the answer. */
const dismissals: Array<Record<string, unknown>> = [];
let dismissalReply: ((body: Record<string, unknown>) => Promise<Response>) | null = null;
const originalFetch = globalThis.fetch;

function stubFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url.startsWith("/api/files")) {
      return Response.json({
        files: [finished], projectCatalog: [{ project: PROJECT, conversations: 1 }], flows: [], pipelines: served,
        workflows: [], tasks: [], systemHealth: {},
      });
    }
    if (url.startsWith("/api/board")) {
      if (method !== "GET") {
        const body = JSON.parse(String(init?.body)) as { mutations?: BoardMutationV1[] };
        const reduced = applyBoardMutations(board, body.mutations ?? []);
        board = { ...reduced, schemaVersion: 1, revision: board.revision + 1, pathAliases: reduced.pathAliases ?? {} };
        return Response.json({ ok: true, applied: true, board });
      }
      return Response.json({ ok: true, board });
    }
    if (url.startsWith("/api/orchestrator/seat")) return Response.json({ seat: null, pending: null, exists: true });
    if (url === "/api/attention/dismissals" && method === "POST") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      dismissals.push(body);
      if (dismissalReply) return dismissalReply(body);
      return Response.json({ ok: true, dismissed: [], alreadyClear: [], at: new Date().toISOString(), by: { kind: "operator", surface: "phone" }, undo: body.undo === true });
    }
    if (url.startsWith("/api/pipelines/") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      pipelinePatches.push(body);
      if (pipelineReply) return pipelineReply(body);
      return Response.json({ ok: true, pipeline: served.find((pipeline) => url.endsWith(pipeline.id)) });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

let mounted: { unmount: () => void } | null = null;

beforeEach(() => {
  resetFilesClientCacheForTests();
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  dom.location.hash = `#p=${PROJECT}`;
  dom.document.body.replaceChildren();
  board = emptyBoard();
  pipelineReply = null;
  served = PIPELINES;
  pipelinePatches.length = 0;
  dismissals.length = 0;
  dismissalReply = null;
  resetDismissalOverlayForTests();
  pendingPipelineActs.cancel();
  receipts.dismiss();
  resetMobileNavForTests();
  stubFetch();
});

afterEach(() => {
  if (mounted) {
    const root = mounted;
    mounted = null;
    act(() => root.unmount());
  }
  pendingPipelineActs.cancel();
  receipts.dismiss();
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function mountViewer(): Promise<HTMLElement> {
  dom.localStorage.setItem("llvProject", PROJECT);
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  return host as unknown as HTMLElement;
}

async function until(check: () => boolean, maxMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(15); });
  }
}

/** The lane's card where the columns pin what needs the operator: a parked lane never is. */
const row = (host: HTMLElement, id: string) => host.querySelector(`[data-phone-kanban] [data-phone-card-pipeline="${id}"][data-needs="1"]`) as HTMLElement | null;
/** Any card of the lane. */
const card = (host: HTMLElement, id: string) => host.querySelector(`[data-phone-kanban] [data-phone-card-pipeline="${id}"]`) as HTMLElement | null;
const sheetAction = (key: string) => dom.document.querySelector(`[data-phone-card-sheet] [data-phone-card-action="${key}"]`) as unknown as HTMLElement;
const badge = (host: HTMLElement) => host.querySelector("[data-mobile2-attention-count]")?.getAttribute("data-mobile2-attention-count") ?? null;
/* The inbox tab's ⚠: what waits on the operator there, which a parked lane never adds to. */
const tabNeeds = (host: HTMLElement) => host.querySelector("[data-phone-kanban-tab=inbox] [data-phone-tab-needs]")?.textContent ?? null;
const receiptText = () => dom.document.querySelector("[data-mobile2-receipt]")?.textContent ?? "";

/* A held finger on the card: the column pager owns the sideways swipe, so a
   board card's actions are on its long-press sheet (phone-kanban §3.8). */
async function hold(target: HTMLElement): Promise<void> {
  const press = (type: string) => target.dispatchEvent(new dom.PointerEvent(type, {
    bubbles: true, cancelable: true, clientX: 200, clientY: 30, pointerId: 3, pointerType: "touch", isPrimary: true,
  }) as unknown as Event);
  act(() => { press("pointerdown"); });
  await act(async () => { await Bun.sleep(520); });
  act(() => { press("pointerup"); });
}

test("phone: a parked lane pins nothing and holds to Close lane alone, and the bar's ⚠ counts forms and stays away", async () => {
  const host = await mountViewer();
  await until(() => card(host, "p-a") !== null && card(host, "p-b") !== null);
  /* Two stopped lanes and no form: «Needs you» holds nothing (operator,
     2026-12-04), so neither the bar nor the tab draws a ⚠, and no lane pins. */
  expect(badge(host)).toBeNull();
  expect(tabNeeds(host)).toBeNull();
  expect(row(host, "p-a")).toBeNull();
  expect(row(host, "p-b")).toBeNull();

  await hold(card(host, "p-a")!);
  expect(dom.document.querySelector('[data-phone-card-sheet] [data-phone-card-action="dismiss"]')).toBeNull();
  expect(sheetAction("closeLane")).not.toBeNull();
  expect(dismissals).toEqual([]);
});

test("phone: Close lane leaves the board on the tap, sends nothing inside its receipt, and Restore brings it back", async () => {
  const host = await mountViewer();
  await until(() => card(host, "p-a") !== null && card(host, "p-b") !== null);
  expect(tabNeeds(host)).toBeNull();

  await hold(card(host, "p-b")!);
  act(() => sheetAction("closeLane").click());
  expect(card(host, "p-b")).toBeNull();
  expect(tabNeeds(host)).toBeNull();
  await act(async () => { await Bun.sleep(40); });
  expect(pipelinePatches).toEqual([]);

  act(() => (dom.document.querySelector('[data-mobile2-receipt-undo="restore"]') as unknown as HTMLElement).click());
  expect(card(host, "p-b")).not.toBeNull();
  expect(tabNeeds(host)).toBeNull();
  await act(async () => { await Bun.sleep(40); });
  expect(pipelinePatches).toEqual([]);
});

test("phone: a Close lane that has gone out stays off the board until it is answered, a second one keeps the first gone, and a refused one comes back saying why", async () => {
  const host = await mountViewer();
  await until(() => card(host, "p-a") !== null && card(host, "p-b") !== null);
  expect(tabNeeds(host)).toBeNull();
  const answers: Array<(response: Response) => void> = [];
  pipelineReply = () => new Promise<Response>((resolve) => { answers.push(resolve); });

  await hold(card(host, "p-a")!);
  act(() => sheetAction("closeLane").click());
  /* A second Close lane inside the first one's window sends the first. */
  await hold(card(host, "p-b")!);
  act(() => sheetAction("closeLane").click());
  await until(() => answers.length === 1);
  expect(pipelinePatches).toEqual([{ action: "close" }]);
  expect(card(host, "p-a")).toBeNull();
  expect(card(host, "p-b")).toBeNull();
  expect(tabNeeds(host)).toBeNull();

  /* The second window runs out: that close goes out too, and neither lane
     comes back while the server stops their hosts. */
  act(() => pendingPipelineActs.flush());
  await until(() => answers.length === 2);
  await act(async () => { await Bun.sleep(40); });
  expect(card(host, "p-a")).toBeNull();
  expect(card(host, "p-b")).toBeNull();
  expect(tabNeeds(host)).toBeNull();

  /* The server closes the first: its echo and the next scan both say closed. */
  served = served.map((pipeline) => (pipeline.id === "p-a" ? { ...pipeline, state: "closed", closedAt: iso(0) } as Pipeline : pipeline));
  await act(async () => {
    answers[0]!(Response.json({ ok: true, pipeline: served.find((pipeline) => pipeline.id === "p-a") }));
    await Bun.sleep(40);
  });
  expect(card(host, "p-a")).toBeNull();
  expect(card(host, "p-b")).toBeNull();

  /* It refuses the second: that lane comes back, and the receipt says why. */
  await act(async () => {
    answers[1]!(new Response(JSON.stringify({ error: "the lane is still publishing" }), { status: 409 }));
    await Bun.sleep(40);
  });
  await until(() => card(host, "p-b") !== null);
  expect(card(host, "p-a")).toBeNull();
  expect(tabNeeds(host)).toBeNull();
  expect(receiptText()).toContain("the lane is still publishing");
});
