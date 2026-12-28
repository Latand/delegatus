import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import { translate } from "@/lib/i18n";
import { cloudConversationPath } from "@/lib/pipelines/cloudStage";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";

/*
 * #2098 end to end on the phone: the real Viewer on the Overview, its file
 * poll, its bar and the board under it. The Overview is the phone kanban a
 * project draws, over every project: the same tabs, the same cards (each
 * naming its project by its display name, never by its key), the same card
 * sheet. A card opens what a project's card opens, as a SCREEN over the
 * Overview: the task screen, or the conversation full screen; nothing on the
 * phone opens a conversation inside a card. ‹ comes back to the Overview on
 * the column it left.
 *
 * Four invented projects: three with names, one whose key is an opaque hash
 * and whose name nobody knows, so its card says no project at all rather
 * than the key.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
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
  PopStateEvent: dom.PopStateEvent,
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
const { receipts } = await import("./mobile/MobileReceipt");
const { getMobileNav, resetMobileNavForTests } = await import("./mobile/mobileNav");
const { resetPhoneKanbanPlaces } = await import("./mobile/phoneKanbanPlace");
const { resetOrchestratorSeatCacheForTests } = await import("./orchestrator/useOrchestratorSeat");
const { memoryFilesSnapshotStore } = await import("@/lib/client/filesSnapshotStore");
const { PHONE_OPEN_PATH, watchPhoneOpen } = await import("@/lib/client/phoneOpen");
const { transcriptFocusHash } = await import("./search/GlobalSearch");
const { timelineStorageKey } = await import("./kanban/boardTimelineStore");

const NOW = Math.floor(Date.now() / 1000);
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1_000).toISOString();
const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);

/* Canonical keys the way a repository resolves: opaque hashes nobody reads. */
const LEDGER = "repo-aaaa000011112222";
const ATLAS = "repo-bbbb000011112222";
const MESH = "repo-cccc000011112222";
const NAMELESS = "repo-dddd000011112222";
const NAMES: Record<string, string> = { [LEDGER]: "acme-ledger", [ATLAS]: "dune-atlas", [MESH]: "river-mesh" };

const workingTurn = { startedAt: (NOW - 120) * 1000, endedAt: null };
function conversation(path: string, project: string, title: string, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    root: "claude-projects", name: path.split("/").pop(), path, project, title, engine: "claude", kind: "session", fmt: "claude",
    parent: null, mtime: NOW - 30, size: 2_048, activity: "live", proc: "running", pid: null, model: "opus",
    pendingQuestion: null, waitingInput: null, conversationId: `conversation_${path.replace(/\W/g, "_")}`,
    lastTurn: workingTurn, lastAgentWorkAt: (NOW - 30) * 1000,
    ...extra,
  } as unknown as FileEntry;
}
const REVISION = ["task-v1:00000000", "0000", "4000", "8000", "000000000001"].join("-");
function task(id: string, project: string, status: TaskStatus, text: string, path: string | null, extra: Partial<BoardTask> = {}): BoardTask {
  return {
    id, project, text, status, placement: "unplaced", revision: REVISION,
    assignments: path ? [{ path, conversationId: null, panePid: null, state: "delivered", error: null, at: iso(3_600) }] : [],
    createdAt: iso(7_200), updatedAt: iso(3_600),
    ...extra,
  } as BoardTask;
}

const LEDGER_BUILDER = "/sessions/ledger-builder.jsonl";
const ATLAS_REVIEWER = "/sessions/atlas-reviewer.jsonl";
const MESH_PLANNER = "/sessions/mesh-planner.jsonl";
const MESH_LOOSE = "/sessions/mesh-loose.jsonl";
const NAMELESS_WORKER = "/sessions/nameless-worker.jsonl";

const FILES: FileEntry[] = [
  conversation(LEDGER_BUILDER, LEDGER, "Builder of the ledger export"),
  conversation(ATLAS_REVIEWER, ATLAS, "Reviewer of the atlas legend"),
  /* A planner a lane started in a project with no seat: «Needs you» holds its
     question (docs/design/legatus/build-plan.md, slice 1). */
  conversation(MESH_PLANNER, MESH, "Planner of the mesh migration", {
    activity: "idle", proc: null, lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 },
    durableLineage: { kind: "spawn", role: "planner", depth: 1, parentConversationId: null, reviewsConversationId: null, memberships: [] },
    pendingQuestion: { kind: "question", toolUseId: "tool-mesh", transcriptPath: MESH_PLANNER, pid: 1, askedAt: iso(540), questions: [{ question: "Which schema stays?", header: "Schema", multiSelect: false, options: [] }] },
  } as Partial<FileEntry>),
  conversation(MESH_LOOSE, MESH, "Sweep the stale mesh caches"),
  conversation(NAMELESS_WORKER, NAMELESS, "Worker with no project name"),
];
const TASKS: BoardTask[] = [
  task("t-ledger", LEDGER, "assigned", "Reconcile the ledger export", LEDGER_BUILDER),
  task("t-atlas", ATLAS, "inbox", "Redraw the atlas legend", ATLAS_REVIEWER),
  task("t-mesh", MESH, "blocked", "Unblock the mesh migration", MESH_PLANNER),
  task("t-nameless", NAMELESS, "assigned", "Keep the nameless worker going", NAMELESS_WORKER),
  /* An empty task taken off the board: ⋯ › Hidden tasks is where it is. */
  task("t-off", ATLAS, "inbox", "An empty atlas task nobody started", null, { board: "hidden" } as Partial<BoardTask>),
];

/* The ledger task's lane, parked on a decision: its stop is its seat's, so
   its card in Assigned draws no ⚠ and the bar's ⚠ does not count it. */
const LANE = "lane-ledger-decide";
const role = (roleId: string) => ({ roleId, access: roleId === "reviewer" ? "read-only" : "read-write", promptScaffold: null });
const PIPELINES: Pipeline[] = [{
  id: LANE, task: "Reconcile the ledger export", taskIds: ["t-ledger"], project: LEDGER, repoDir: "/repo", worktreeDir: "/repo-ledger", branch: "lane/ledger",
  baseBranch: "main", baseRef: "main", lastPassedCommit: "",
  stages: [{ id: "implement", kind: "run", effectiveRole: role("builder"), next: "review" }, { id: "review", kind: "run", effectiveRole: role("reviewer"), next: null }],
  runs: [{ stageId: "implement", attempts: [{ n: 1, state: "failed", startedAt: iso(2_400), completedAt: iso(2_000), effectiveRole: role("builder"), activatedBy: null, verdict: { status: "fail", findings: ["The export drops the last row."] } }] }],
  cursor: { stageId: "implement", state: "needs_decision", input: null, activatedBy: null },
  state: "needs_decision", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null, createdAt: iso(7_200), closedAt: null,
} as unknown as Pipeline];

/* A lane whose stage runs in Claude Code cloud, on a task of the atlas project:
   its conversation is no file, and its name is no address. */
const CLOUD_LANE = "lane-atlas-cloud";
const CLOUD_PATH = cloudConversationPath(CLOUD_LANE, "implement", 1);
const CLOUD_TASK = "Index the atlas tiles";
const CLOUD_PIPELINE = {
  id: CLOUD_LANE, task: CLOUD_TASK, taskIds: ["t-cloud"], project: ATLAS, repoDir: "/repo", worktreeDir: "/repo-atlas", branch: "lane/atlas",
  baseBranch: "main", baseRef: "main", lastPassedCommit: "",
  stages: [{ id: "implement", kind: "run", runtime: "claude-cloud", effectiveRole: role("builder"), next: null }],
  runs: [{ stageId: "implement", attempts: [{
    n: 1, state: "running", startedAt: iso(600), completedAt: null, effectiveRole: role("builder"), activatedBy: null, conversationId: null, agentPath: null,
    definition: { runtime: "claude-cloud" },
    cloud: { phase: "polling", taskId: "cse_1", taskUrl: "https://claude.ai/code/session_1", thread: { threadId: "cse_1", turnId: "t" } },
  }] }],
  cursor: { stageId: "implement", state: "running", input: null, activatedBy: null },
  state: "running", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null, createdAt: iso(7_200), closedAt: null,
} as unknown as Pipeline;
/** The file list each poll serves, and every request the page makes. */
let served = { pipelines: PIPELINES, tasks: TASKS };
const requested: string[] = [];
function serveCloudLane(): void {
  served = { pipelines: [...PIPELINES, CLOUD_PIPELINE], tasks: [...TASKS, task("t-cloud", ATLAS, "assigned", CLOUD_TASK, null)] };
}

const emptyBoard = (): BoardProjectStateV1 => ({
  schemaVersion: 1, revision: 1, updatedAt: new Date(0).toISOString(), pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: null, taskPanelOpen: false },
});
const boards = new Map<string, BoardProjectStateV1>();
const taskPatches: Array<{ url: string; body: Record<string, unknown> }> = [];
const originalFetch = globalThis.fetch;

function stubFetch(lookup?: (id: string) => Promise<Response>): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    requested.push(url);
    if (url.includes("/transcript?")) {
      return Response.json({ steps: [{ id: "1", kind: "step", lines: [JSON.stringify({ timestamp: iso(60), type: "assistant", uuid: "e1", message: { role: "assistant", content: [{ type: "text", text: "Reading the tiles." }] } })] }], before: null, live: true });
    }
    if (lookup && method === "GET" && url.startsWith("/api/tasks?")) {
      const id = new URL(url, "http://localhost").searchParams.get("id");
      if (id) return lookup(id);
    }
    if (url.startsWith("/api/files")) {
      return Response.json({
        ...(lookup ? { boardWindow: { retainedAt: iso(259_200), textClip: 600, omitted: { [LEDGER]: { tasks: 1 } } } } : {}),
        files: FILES,
        projectCatalog: [LEDGER, ATLAS, MESH, NAMELESS].map((project) => ({ project, conversations: 2, smt: NOW - 30 })),
        projectDisplayNames: NAMES,
        flows: [], pipelines: served.pipelines, workflows: [], tasks: served.tasks, systemHealth: {},
      });
    }
    if (url.startsWith("/api/board")) {
      /* One board per project, written the way the server writes it: a write
         answered with an unchanged revision would read as never landing, and
         the store would send it again for good. */
      const body = method === "GET" ? null : JSON.parse(String(init?.body)) as { project?: string; mutations?: BoardMutationV1[] };
      const key = body?.project ?? new URL(url, "http://localhost").searchParams.get("project") ?? "";
      const current = boards.get(key) ?? emptyBoard();
      if (body) {
        const reduced = applyBoardMutations(current, body.mutations ?? []);
        const next = { ...reduced, schemaVersion: 1, revision: current.revision + 1, pathAliases: reduced.pathAliases ?? {} } as BoardProjectStateV1;
        boards.set(key, next);
        return Response.json({ ok: true, applied: true, board: next });
      }
      return Response.json({ ok: true, board: current });
    }
    if (url.startsWith("/api/orchestrator/seat")) {
      if (url.includes("all=")) return Response.json({ all: { conversationIds: [], paths: [], previous: { conversationIds: [], paths: [] } } });
      return Response.json({ seat: null, pending: null, exists: true });
    }
    if (url.startsWith("/api/tasks/") && method === "PATCH") {
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      taskPatches.push({ url, body });
      const id = decodeURIComponent(url.slice("/api/tasks/".length));
      return Response.json({ task: { ...TASKS.find((row) => row.id === id), ...body } });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

let mounted: { unmount: () => void } | null = null;

beforeEach(() => {
  resetFilesClientCacheForTests();
  resetPhoneKanbanPlaces();
  resetOrchestratorSeatCacheForTests();
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  dom.history.replaceState(null, "", "/");
  dom.document.body.replaceChildren();
  taskPatches.length = 0;
  boards.clear();
  served = { pipelines: PIPELINES, tasks: TASKS };
  requested.length = 0;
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
  receipts.dismiss();
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function mountOverview(ready = "[data-phone-kanban] [data-phone-card]"): Promise<HTMLElement> {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await until(() => Boolean(host.querySelector(ready)));
  return host as unknown as HTMLElement;
}

async function until(check: () => boolean, maxMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(15); });
  }
}

async function tap(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("nothing to tap");
  await act(async () => { (element as HTMLElement).click(); });
}

/** ‹ in the bar is the platform back; the popstate it causes is dispatched
    here, with the entry the traversal lands on, as a browser would. */
async function back(host: HTMLElement): Promise<void> {
  await tap(host.querySelector("[data-mobile2-back]"));
  await act(async () => {
    window.dispatchEvent(new dom.PopStateEvent("popstate", { state: dom.history.state }) as unknown as Event);
    await Bun.sleep(15);
  });
}

const column = (host: HTMLElement, status: TaskStatus) => host.querySelector(`[data-phone-kanban-column="${status}"]`) as HTMLElement | null;
/* Scoped to the element it is given: happy-dom does not match a descendant
   selector whose ancestor sits outside that element. */
const cardTitled = (within: HTMLElement, title: string) =>
  [...within.querySelectorAll("[data-phone-card]")].find((card) => card.textContent?.includes(title)) as HTMLElement | undefined;
/** A held finger on the card opens its sheet; «Open task» there leads to the task's own screen. */
async function openTaskScreen(host: HTMLElement, title: string): Promise<void> {
  await act(async () => {
    cardTitled(host, title)!.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event);
  });
  await tap(dom.document.querySelector('[data-phone-card-menu] [data-menu-row="openTask"]') as unknown as Element | null);
}
/** The full-screen conversation on top of the stack, for this transcript. */
const conversationScreen = (host: HTMLElement, path: string) => {
  const stack = getMobileNav().getState().stack;
  const top = stack[stack.length - 1];
  return top?.kind === "chat" && top.id === path ? host.querySelector('[data-mobile2-screen="chat"]') : null;
};
const conversationId = (path: string) => `conversation_${path.replace(/\W/g, "_")}`;
/** Anything that would draw a conversation inside a card: the desktop board
    and its readers, or a feed (`LogFeed`) inside a card. The phone draws a
    feed only on a conversation screen. */
const FEED = "[data-feed-state], [data-feed-key]";
const inlineConversation = (host: HTMLElement) =>
  host.querySelector("[data-kanban-reader], [data-reader-slot], [data-kanban-board]")
  ?? [...host.querySelectorAll("[data-phone-card]")].find((card) => card.querySelector(`${FEED}, [data-mobile2-conversation]`));

test("a phone open is reported as saved while the browser's own board stands, and as the server's once the list replaced it", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  const box = dom.HTMLElement.prototype.getBoundingClientRect;
  const answer = globalThis.fetch;
  const reports: Array<{ saved: boolean }> = [];
  let release = () => {};
  const list = new Promise<void>((resolve) => { release = resolve; });
  const saved = await (await answer("/api/files")).text();
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input === PHONE_OPEN_PATH) { reports.push(JSON.parse(String(init?.body)) as { saved: boolean }); return Response.json({ recorded: true }); }
    if (String(input).startsWith("/api/files")) await list;
    return answer(input, init);
  }) as unknown as typeof fetch;
  dom.HTMLElement.prototype.getBoundingClientRect = (() => ({ left: 0, top: 0, width: 300, height: 100, right: 300, bottom: 100, x: 0, y: 0 })) as unknown as typeof box;
  try {
    setTeamViewForTests({ mode: "solo", me: null, members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
    setWorkspacesForTests({ mode: "solo" });
    resetFilesClientCacheForTests(memoryFilesSnapshotStore({ authority: { owner: "solo", signature: "solo" }, version: 1, savedAt: Date.now() - 60_000, etag: '"saved"', text: saved }));
    watchPhoneOpen();
    const host = await mountOverview();
    await until(() => reports.length === 1);
    expect(reports.map((report) => report.saved)).toEqual([true]);
    expect(cardTitled(host, "Reconcile the ledger export")).toBeTruthy();

    // The same page as an open of its own, now on the server's list.
    watchPhoneOpen();
    release();
    await until(() => reports.length === 2);
    expect(reports.map((report) => report.saved)).toEqual([true, false]);
  } finally {
    release();
    dom.HTMLElement.prototype.getBoundingClientRect = box;
    await act(async () => { setTeamViewForTests(null); setWorkspacesForTests(null); });
  }
});

test("on the phone the Overview is the phone kanban over every project, each card naming its project", async () => {
  const host = await mountOverview();

  /* The phone kanban, and nothing of the desktop board squeezed to 390 px:
     no board, no «Find a task», no «Hidden N» chip. */
  expect(host.querySelector("[data-phone-kanban]")).not.toBeNull();
  expect(host.querySelector("[data-kanban-board]")).toBeNull();
  expect(host.querySelector("[data-kanban-search]")).toBeNull();
  expect(host.querySelector("[data-hidden-pill]")).toBeNull();
  expect([...host.querySelectorAll("[data-phone-kanban-tab]")].map((tab) => tab.getAttribute("data-phone-kanban-tab"))).toEqual(["inbox", "assigned", "blocked", "done"]);

  /* Cards from four projects, in the desktop's columns. */
  expect(cardTitled(column(host, "assigned")!, "Reconcile the ledger export")).toBeTruthy();
  expect(cardTitled(column(host, "assigned")!, "Keep the nameless worker going")).toBeTruthy();
  expect(cardTitled(column(host, "inbox")!, "Redraw the atlas legend")).toBeTruthy();
  expect(cardTitled(column(host, "blocked")!, "Unblock the mesh migration")).toBeTruthy();
  /* The work no task owns is Inbox's «Not on a task». */
  expect(column(host, "inbox")!.querySelector("[data-phone-kanban-unlinked]")).not.toBeNull();
  expect(cardTitled(column(host, "inbox")!, "Sweep the stale mesh caches")?.getAttribute("data-phone-card-kind")).toBe("conversation");

  /* Each card says whose it is, by the name the rail shows. A project with no
     readable name says nothing: a key is never shown. */
  const projectOf = (title: string) => cardTitled(host, title)?.querySelector("[data-phone-card-project]")?.textContent ?? null;
  expect(projectOf("Reconcile the ledger export")).toBe("acme-ledger");
  expect(projectOf("Redraw the atlas legend")).toBe("dune-atlas");
  expect(projectOf("Unblock the mesh migration")).toBe("river-mesh");
  expect(projectOf("Sweep the stale mesh caches")).toBe("river-mesh");
  expect(projectOf("Keep the nameless worker going")).toBeNull();
  expect(host.querySelector("[data-phone-kanban]")!.textContent).not.toContain("repo-");

  /* The tabs count what the Overview draws, and carry the marks: the mesh
     question needs the operator in Blocked, two agents work in Assigned. */
  const tab = (status: TaskStatus) => host.querySelector(`[data-phone-kanban-tab="${status}"]`)!;
  expect(tab("assigned").querySelector("[data-phone-tab-count]")?.textContent).toBe("2");
  expect(tab("assigned").querySelector("[data-share=run]")).not.toBeNull();
  expect(tab("blocked").querySelector("[data-share=ask]")).not.toBeNull();
  /* The bar says the Overview is narrowed to live work, once. */
  expect(host.querySelector("[data-mobile2-title-meta]")?.textContent).toBe(en("mobile2.overview.workingNow"));

  /* Done holds no live work here: it says so for itself, points where the
     work is, and offers nothing that needs one project to write into. */
  await tap(host.querySelector('[data-phone-kanban-tab="done"]'));
  const empty = column(host, "done")!.querySelector("[data-phone-kanban-empty]")!;
  expect(empty.textContent).toContain(en("mobile2.overview.emptyColumn", { column: en("kanban.status.done") }));
  expect(empty.textContent).toContain(en("overview.noneWorkingHint"));
  expect(empty.querySelector("[data-phone-kanban-empty-action]")).toBeNull();
  expect(empty.querySelector("[data-phone-kanban-nearest]")?.getAttribute("data-phone-kanban-nearest")).toBe("blocked");
});

test("a card's sheet opens the task screen over the Overview, and ‹ comes back to the same column", async () => {
  const host = await mountOverview();
  await tap(host.querySelector('[data-phone-kanban-tab="blocked"]'));
  expect(host.querySelector("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active")).toBe("blocked");

  await openTaskScreen(host, "Unblock the mesh migration");
  await until(() => Boolean(host.querySelector('[data-mobile2-screen="task"][data-mobile2-task="t-mesh"]')));
  /* The task's own screen, drawn by its project's dashboard: nothing of the
     Overview's board under it, and the conversation that asks is one of its
     agents, a row that opens it (never a feed on this screen). */
  expect(host.querySelector("[data-phone-kanban]")).toBeNull();
  expect(host.textContent).toContain("Unblock the mesh migration");
  expect(inlineConversation(host)).toBeFalsy();

  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  expect(host.querySelector("[data-mobile2-task]")).toBeNull();
  expect(host.querySelector("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active")).toBe("blocked");
});

test("a conversation opens full screen, never inside a card: a row no task owns, and an opened card's agent", async () => {
  const host = await mountOverview();
  await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));

  /* A row no task owns opens its conversation as a screen over the Overview. */
  await tap(cardTitled(host, "Sweep the stale mesh caches"));
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  expect(conversationScreen(host, MESH_LOOSE)?.getAttribute("data-mobile2-conversation")).toBe(conversationId(MESH_LOOSE));
  /* Its feed is the screen's, full width: the one place a phone draws one. */
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)?.querySelector(FEED)));
  expect(host.querySelector("[data-phone-kanban]")).toBeNull();
  expect(inlineConversation(host)).toBeFalsy();
  /* The conversation's link rides the entry, and the Overview stays under it. */
  expect(dom.location.hash).toContain("#c=");
  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  expect(host.querySelector("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active")).toBe("inbox");
  expect(inlineConversation(host)).toBeFalsy();

  /* A task's card opens in place, and its agent's row is the same screen. */
  await tap(cardTitled(host, "Redraw the atlas legend"));
  const card = cardTitled(host, "Redraw the atlas legend")!;
  expect(card.dataset.open).toBe("");
  expect(inlineConversation(host)).toBeFalsy();
  await tap(card.querySelector("[data-task-agents] [data-member]"));
  await until(() => Boolean(conversationScreen(host, ATLAS_REVIEWER)));
  expect(conversationScreen(host, ATLAS_REVIEWER)?.getAttribute("data-mobile2-conversation")).toBe(conversationId(ATLAS_REVIEWER));
  expect(inlineConversation(host)).toBeFalsy();
});

test("⋯ lists the hidden tasks of every project, and Show brings one back", async () => {
  const host = await mountOverview();
  await tap(host.querySelector('[data-mobile2-open="menu"]'));
  const row = dom.document.querySelector('[data-mobile2-open="hidden"]') as unknown as HTMLElement;
  expect(row).not.toBeNull();
  expect(row.textContent).toContain(en("kanban.hiddenTitle"));
  expect(row.textContent).toContain("1");

  await tap(row);
  const sheet = dom.document.querySelector("[data-phone-hidden-sheet]") as unknown as HTMLElement;
  expect(sheet?.getAttribute("data-phone-hidden-sheet")).toBe("1");
  const hidden = sheet.querySelector('[data-phone-hidden-row="t-off"]') as HTMLElement;
  expect(hidden.textContent).toContain("An empty atlas task nobody started");
  expect(hidden.textContent).toContain("dune-atlas");

  await tap(hidden.querySelector("[data-phone-hidden-show]"));
  await until(() => taskPatches.length > 0);
  /* The desktop tray's own write: through the task controller, fenced on the
     row the phone drew. */
  expect(taskPatches).toEqual([{ url: "/api/tasks/t-off", body: { board: "shown", expectedProject: ATLAS, expectedRevision: REVISION } }]);
});


test("⋯ → Activity leads to the activity page, loaded only after the sheet's pop has landed", async () => {
  const host = await mountOverview();
  /* The tab's history moves and its document loads, in the order asked: a
     traversal asked for after the load would cancel it. */
  const asked: string[] = [];
  const history = dom.history as unknown as { go: (delta?: number) => void };
  const location = dom.location as unknown as { assign: (url: string) => void };
  const go = history.go;
  const assign = location.assign;
  history.go = (delta) => { asked.push(`go ${delta}`); };
  location.assign = (url) => { asked.push(`load ${url}`); };
  try {
    await tap(host.querySelector('[data-mobile2-open="menu"]'));
    const row = dom.document.querySelector('[data-testid="menu-activity"]') as unknown as HTMLElement;
    expect(row).not.toBeNull();
    expect(row.textContent).toContain(en("activity.menu"));
    await tap(row);
    await act(async () => { await Bun.sleep(15); });
    expect(asked).toEqual(["go -1"]);
    /* The pop lands, as the browser's would. */
    await act(async () => {
      window.dispatchEvent(new dom.PopStateEvent("popstate", { state: dom.history.state }) as unknown as Event);
      await Bun.sleep(15);
    });
    expect(asked).toEqual(["go -1", "load /activity"]);
  } finally {
    history.go = go;
    location.assign = assign;
  }
});

test("an older Overview task waits for its record and opens after retry", async () => {
  const requests: string[] = [];
  let answer!: (response: Response) => void;
  stubFetch(async id => {
    requests.push(id);
    if (requests.length === 1) return new Promise<Response>(resolve => { answer = resolve; });
    return Response.json({ tasks: [task("older", LEDGER, "done", "Older export", null, { doneAt: iso(500_000) })] });
  });
  const host = await mountOverview();
  await act(async () => { getMobileNav().push({ kind: "task", id: "older" }); });
  await until(() => requests.length > 0 && !!host.querySelector('[data-task-read="loading"]'));
  expect(host.querySelector("[data-phone-task-gone]")).toBeNull();
  await act(async () => { answer(new Response(null, { status: 503 })); });
  await until(() => !!host.querySelector('[data-task-read="failed"] button'));
  await tap(host.querySelector('[data-task-read="failed"] button'));
  await until(() => !!host.querySelector('[data-mobile2-screen="task"][data-mobile2-task="older"]'));
  expect(requests).toEqual(["older", "older"]);
  expect(host.querySelector("[data-task-read]")).toBeNull();
});

test("Close on an older task's failed link notice returns to the Overview and reads nothing more", async () => {
  const requests: string[] = [];
  stubFetch(async id => {
    requests.push(id);
    return new Response(null, { status: 503 });
  });
  const host = await mountOverview();
  await act(async () => { getMobileNav().push({ kind: "task", id: "older" }); });
  await until(() => !!host.querySelector('[data-task-link-notice] [data-task-read="failed"] button'));
  /* The failure, its Retry and the way out are one notice. */
  const notice = host.querySelector("[data-task-link-notice]")!;
  expect(notice.querySelectorAll("button")).toHaveLength(2);
  await tap(notice.querySelector("[data-task-link-close]"));
  await until(() => !host.querySelector("[data-task-link-notice]"));
  expect(getMobileNav().getState().stack.some(screen => screen.kind === "task")).toBe(false);
  expect(host.querySelector('[data-mobile2-screen="task"]')).toBeNull();
  expect(requests).toEqual(["older"]);
});

/* A task link inside a conversation (an MCP call card, a report, a seat tick)
   names a task by id. The board summary leaves older finished tasks out, so
   the link reads the record first and then opens the task as it always did. */
test("a conversation's link to an older task reads its record and opens the task over the conversation: a refused read offers Retry, ‹ comes back, a gone task says so where the operator stands, and an answer for a replaced reader opens nothing", async () => {
  const { readBoardAuthority } = await import("@/hooks/useFiles");
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  const { setWorkspacesForTests } = await import("@/components/team/workspacesClient");
  const requests: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  stubFetch(async id => {
    requests.push(id);
    return new Promise<Response>(resolve => { answers.push(resolve); });
  });
  const older = (id: string) => task(id, LEDGER, "done", `Older export ${id}`, null, { doneAt: iso(500_000) });
  const host = await mountOverview();
  const link = (id: string) => act(async () => {
    window.dispatchEvent(new dom.CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } }) as unknown as Event);
  });
  const stack = () => getMobileNav().getState().stack;
  const notice = () => host.querySelector("[data-task-link-notice]");
  try {
    await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));
    await tap(cardTitled(host, "Sweep the stale mesh caches"));
    await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
    const reading = [{ kind: "board" }, { kind: "chat", id: MESH_LOOSE }] as const;
    expect(stack()).toEqual(reading);

    /* The id travels exactly as the link carries it, and the conversation stays while it is read. */
    await link(" older ");
    await until(() => requests.length === 1 && !!notice()?.querySelector('[data-task-read="loading"]'));
    expect(requests).toEqual([" older "]);
    expect(stack()).toEqual(reading);

    await act(async () => { answers[0]!(new Response(null, { status: 503 })); });
    await until(() => !!notice()?.querySelector('[data-task-read="failed"] button'));
    expect(stack()).toEqual(reading);
    await tap(notice()!.querySelector('[data-task-read="failed"] button'));
    await until(() => requests.length === 2);
    await act(async () => { answers[1]!(Response.json({ tasks: [older(" older ")] })); });
    await until(() => !!host.querySelector('[data-mobile2-screen="task"]'));
    /* The task's own screen, in its own project, over the conversation. */
    expect(stack()).toEqual([...reading, { kind: "task", id: " older " }]);
    expect(host.textContent).toContain("Older export  older");
    expect(notice()).toBeNull();
    expect(requests).toEqual([" older ", " older "]);
    await back(host);
    await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
    expect(stack()).toEqual(reading);

    /* A task the server no longer answers: the notice says so, and Close leaves the operator in the conversation. */
    await link("gone");
    await until(() => requests.length === 3);
    await act(async () => { answers[2]!(Response.json({ tasks: [] })); });
    await until(() => !!notice()?.querySelector("[data-phone-task-gone]"));
    expect(notice()!.querySelectorAll("button")).toHaveLength(1);
    await tap(notice()!.querySelector("[data-task-link-close]"));
    await until(() => !notice());
    expect(stack()).toEqual(reading);
    expect(conversationScreen(host, MESH_LOOSE)).not.toBeNull();

    /* The reader is replaced while a read is out: its answer opens nothing, and nothing is read again for it. */
    await link("late");
    await until(() => requests.length === 4 && !!notice());
    const reader = readBoardAuthority();
    await act(async () => {
      setTeamViewForTests({ mode: "team", me: { id: "member-a", name: "Member", role: "member", status: "active", color: "sky", initials: "M", telegram: null },
        members: [], methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
      setWorkspacesForTests({ mode: "team", reader: { id: "member-a", role: "member" }, canManage: false, workspaces: [{ id: "workspace-a", name: "Workspace", color: "sky", createdAt: iso(7_200), projects: [LEDGER, MESH] }] });
    });
    expect(readBoardAuthority()).not.toBe(reader);
    await until(() => !notice());
    await act(async () => { answers[3]!(Response.json({ tasks: [older("late")] })); await Bun.sleep(60); });
    expect(stack().some(screen => screen.kind === "task")).toBe(false);
    expect(host.querySelector('[data-mobile2-screen="task"]')).toBeNull();
    expect(notice()).toBeNull();
    expect(requests).toEqual([" older ", " older ", "gone", "late"]);
  } finally {
    await act(async () => { setTeamViewForTests(null); setWorkspacesForTests(null); });
  }
});

/* Ids are compared exactly as the store holds them, so an id with a space on
   each side and its trimmed form are two tasks. A link names one of them: the
   summary may have left that one out while it carries the other. */
test("on the phone a padded link opens the exact task its id names while the trimmed sibling is carried, and tries the trimmed id only after the server answers the exact id is no task", async () => {
  const requests: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  stubFetch(async id => {
    requests.push(id);
    return new Promise<Response>(resolve => { answers.push(resolve); });
  });
  const older = (id: string, text: string) => task(id, LEDGER, "done", text, null, { doneAt: iso(500_000) });
  const host = await mountOverview();
  const link = (id: string) => act(async () => {
    window.dispatchEvent(new dom.CustomEvent("llv:mcp-navigate", { detail: { kind: "task", id } }) as unknown as Event);
  });
  const stack = () => getMobileNav().getState().stack;
  const notice = () => host.querySelector("[data-task-link-notice]");
  const taskScreen = () => host.querySelector('[data-mobile2-screen="task"]')?.getAttribute("data-mobile2-task") ?? null;
  await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));
  await tap(cardTitled(host, "Sweep the stale mesh caches"));
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  const reading = [{ kind: "board" }, { kind: "chat", id: MESH_LOOSE }] as const;

  /* `t-ledger` is carried and the padded task is not: the link asks for the padded one and opens nothing meanwhile. */
  await link(" t-ledger ");
  await until(() => requests.length === 1 && !!notice()?.querySelector('[data-task-read="loading"]'));
  expect({ requests, stack: stack(), screen: taskScreen() }).toEqual({ requests: [" t-ledger "], stack: [...reading], screen: null });
  /* A refused read says nothing about the task: Retry stays, and the carried sibling is not opened in its place. */
  await act(async () => { answers[0]!(new Response(null, { status: 503 })); });
  await until(() => !!notice()?.querySelector('[data-task-read="failed"] button'));
  expect({ requests, stack: stack(), screen: taskScreen() }).toEqual({ requests: [" t-ledger "], stack: [...reading], screen: null });
  await tap(notice()!.querySelector('[data-task-read="failed"] button'));
  await until(() => requests.length === 2);
  await act(async () => { answers[1]!(Response.json({ tasks: [older(" t-ledger ", "The padded ledger export")] })); });
  await until(() => taskScreen() !== null);
  expect({ requests, stack: stack(), screen: taskScreen(), notice: notice() })
    .toEqual({ requests: [" t-ledger ", " t-ledger "], stack: [...reading, { kind: "task", id: " t-ledger " }], screen: " t-ledger ", notice: null });
  expect(host.textContent).toContain("The padded ledger export");
  await back(host);
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));

  /* The server answers that the padded id is no task, and the trimmed one is carried: it opens, as such a link always did, with no second read. */
  await link(" t-mesh ");
  await until(() => requests.length === 3);
  expect(stack()).toEqual([...reading]);
  await act(async () => { answers[2]!(Response.json({ tasks: [] })); });
  await until(() => taskScreen() !== null);
  expect({ requests: requests.slice(2), stack: stack(), screen: taskScreen(), notice: notice() })
    .toEqual({ requests: [" t-mesh "], stack: [...reading, { kind: "task", id: "t-mesh" }], screen: "t-mesh", notice: null });
  expect(host.textContent).toContain("Unblock the mesh migration");
  await back(host);
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));

  /* Neither is carried: the trimmed id is read next, the notice never says gone meanwhile, and its task opens. */
  await link(" t-plain ");
  await until(() => requests.length === 4);
  await act(async () => { answers[3]!(Response.json({ tasks: [] })); });
  await until(() => requests.length === 5);
  expect(requests.slice(3)).toEqual([" t-plain ", "t-plain"]);
  expect(notice()?.querySelector("[data-phone-task-gone]") ?? null).toBeNull();
  expect(notice()?.querySelector('[data-task-read="loading"]')).not.toBeNull();
  await act(async () => { answers[4]!(Response.json({ tasks: [older("t-plain", "The plain older export")] })); });
  await until(() => taskScreen() !== null);
  expect({ requests: requests.slice(3), stack: stack(), screen: taskScreen(), notice: notice() })
    .toEqual({ requests: [" t-plain ", "t-plain"], stack: [...reading, { kind: "task", id: "t-plain" }], screen: "t-plain", notice: null });
  expect(host.textContent).toContain("The plain older export");
});

test("a screen the Overview cannot place sends the stack home, and the next card still opens its task", async () => {
  const host = await mountOverview();
  /* A task that is gone, reached again through the history. */
  await act(async () => { getMobileNav().push({ kind: "task", id: "t-deleted" }); });
  await until(() => getMobileNav().getState().stack.length === 1);
  expect(host.querySelector("[data-phone-kanban]")).not.toBeNull();

  await openTaskScreen(host, "Reconcile the ledger export");
  await until(() => Boolean(host.querySelector('[data-mobile2-screen="task"][data-mobile2-task="t-ledger"]')));
});

/* The tabs' ⚠ marks count every project's waits on the Overview, and a
   parked lane is no wait: its stop is its seat's. The bar's ⚠ counts forms
   (operator, 2026-12-04), so the worker's question draws none there. */
test("the Overview's tabs mark a worker's question and no parked lane, and the bar draws no ⚠ for them", async () => {
  const host = await mountOverview();
  await until(() => host.querySelectorAll("[data-phone-kanban-tab] [data-share=ask]").length === 1);
  expect(host.querySelector('[data-phone-kanban-tab="assigned"] [data-share=ask]')).toBeNull();
  expect(host.querySelector('[data-phone-kanban-tab="blocked"] [data-share=ask]')).not.toBeNull();
  expect(host.querySelector("[data-mobile2-attention-count]")).toBeNull();
  expect(host.querySelector('[data-mobile2-open="attention"]')).toBeNull();
});

/* A screen drawn over the Overview opens conversations of its own: the task
   screen's agent rows. The Overview stays the Viewer's project through it:
   nothing stores the conversation's project as the one to reopen, and no ⚠
   comes up for waits that are not forms. ‹ walks back through each screen to
   the Overview. */
test("a conversation opened from a task screen over the Overview keeps the Overview's scope, and ‹ walks back through the stack", async () => {
  const host = await mountOverview();
  const badge = () => host.querySelector("[data-mobile2-attention-count]")?.getAttribute("data-mobile2-attention-count");
  await until(() => host.querySelectorAll("[data-phone-kanban-tab] [data-share=ask]").length === 1);
  await tap(host.querySelector('[data-phone-kanban-tab="blocked"]'));
  await openTaskScreen(host, "Unblock the mesh migration");
  await until(() => Boolean(host.querySelector('[data-mobile2-screen="task"][data-mobile2-task="t-mesh"]')));
  expect(badge()).toBeUndefined();

  await tap(host.querySelector(`[data-phone-task-agent="${MESH_PLANNER}"] button`));
  await until(() => Boolean(conversationScreen(host, MESH_PLANNER)));
  /* Past the hash the entry now carries, and its replay. */
  await act(async () => { await Bun.sleep(120); });
  expect(conversationScreen(host, MESH_PLANNER)).not.toBeNull();
  expect(badge()).toBeUndefined();
  expect(dom.localStorage.getItem("llvProject")).not.toBe(MESH);
  expect(inlineConversation(host)).toBeFalsy();

  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }, { kind: "task", id: "t-mesh" }, { kind: "chat", id: MESH_PLANNER }]);

  await back(host);
  await until(() => Boolean(host.querySelector('[data-mobile2-screen="task"][data-mobile2-task="t-mesh"]')));
  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  expect(badge()).toBeUndefined();
  expect(dom.localStorage.getItem("llvProject")).not.toBe(MESH);
});

/* Forward, and a reload, replay the entry a conversation over the Overview
   wrote. Both land it over the Overview again: the Overview's board stays
   under it and the Overview stays the project. */
test("Forward and a reload bring a conversation back over the Overview", async () => {
  const host = await mountOverview();
  const badge = () => host.querySelector("[data-mobile2-attention-count]")?.getAttribute("data-mobile2-attention-count");
  await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));
  await tap(cardTitled(host, "Sweep the stale mesh caches"));
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));

  /* Forward. */
  await act(async () => {
    dom.history.forward();
    await Bun.sleep(15);
    window.dispatchEvent(new dom.PopStateEvent("popstate", { state: dom.history.state }) as unknown as Event);
    await Bun.sleep(15);
  });
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  await act(async () => { await Bun.sleep(120); });
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }, { kind: "chat", id: MESH_LOOSE }]);
  expect(badge()).toBeUndefined();
  expect(dom.localStorage.getItem("llvProject")).not.toBe(MESH);

  /* A reload on it: a fresh Viewer and a fresh stack over the same entry. */
  const entry = dom.history.state;
  expect(dom.location.hash).toContain("#c=");
  await act(async () => { mounted!.unmount(); });
  mounted = null;
  resetMobileNavForTests();
  dom.history.replaceState(entry, "", dom.location.href);
  dom.document.body.replaceChildren();
  const again = dom.document.createElement("div");
  dom.document.body.append(again);
  const root = createRoot(again as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await until(() => Boolean(conversationScreen(again as unknown as HTMLElement, MESH_LOOSE)));
  await act(async () => { await Bun.sleep(120); });
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }, { kind: "chat", id: MESH_LOOSE }]);
  expect(dom.localStorage.getItem("llvProject")).not.toBe(MESH);
  /* ‹ lands on the Overview's board, not on a replay of the conversation. */
  await back(again as unknown as HTMLElement);
  await until(() => Boolean(again.querySelector("[data-phone-kanban]")));
  await act(async () => { await Bun.sleep(120); });
  expect(again.querySelector("[data-phone-kanban]")).not.toBeNull();
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }]);
});


/* An agent's `request_attention` lights the notices button. Its sheet opens
   from every phone screen, and a press on the row leads to the conversation. */
test("a press on an agent's notice opens its conversation over the Overview, and ‹ comes back", async () => {
  const { publishNotices } = await import("@/components/attention/phoneNotices");
  const host = await mountOverview();
  await act(async () => publishNotices([{ id: "attention_mesh", reason: "Please look at the caches", target: { kind: "conversation", path: MESH_LOOSE }, contextLabel: null, raisedBy: null, createdAt: iso(5) } as never]));
  await tap(host.querySelector('[data-mobile2-open="notices"]'));
  await until(() => Boolean(dom.document.querySelector("[data-mobile2-notice-open]")));
  await tap(dom.document.querySelector("[data-mobile2-notice-open]") as unknown as Element);
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }]);
  await act(async () => publishNotices([]));
});

/* A search result lands through the hash, as `openSearchResult` sends it.
   On the phone's Overview it opens over the Overview like every other
   conversation: ‹ comes back to the Overview, which stays the project. */
test("a search result on the Overview opens its conversation over it, and ‹ comes back to the Overview", async () => {
  const host = await mountOverview();
  const badge = () => host.querySelector("[data-mobile2-attention-count]")?.getAttribute("data-mobile2-attention-count");
  await until(() => host.querySelectorAll("[data-phone-kanban-tab] [data-share=ask]").length === 1);
  await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));

  await act(async () => { dom.location.hash = transcriptFocusHash(MESH_LOOSE); });
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  await act(async () => { await Bun.sleep(120); });
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }, { kind: "chat", id: MESH_LOOSE }]);
  expect(badge()).toBeUndefined();
  expect(dom.localStorage.getItem("llvProject")).not.toBe(MESH);
  expect(inlineConversation(host)).toBeFalsy();

  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  await act(async () => { await Bun.sleep(120); });
  expect(host.querySelector("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active")).toBe("inbox");
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }]);
  expect(dom.location.hash).toBe("");
});

/* F5 after closing a conversation: the phone's close is ‹, and the address it
   lands on must no longer name the conversation, or a reload reopens it. */
async function reloadPhone(): Promise<HTMLElement> {
  const entry = dom.history.state;
  const href = dom.location.href;
  await act(async () => { mounted!.unmount(); });
  mounted = null;
  resetMobileNavForTests();
  resetFilesClientCacheForTests();
  dom.history.replaceState(entry, "", href);
  dom.document.body.replaceChildren();
  const again = dom.document.createElement("div");
  dom.document.body.append(again);
  const root = createRoot(again as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await act(async () => { await Bun.sleep(300); });
  return again as unknown as HTMLElement;
}

test("F5 on an open conversation reopens it; after ‹ closes it, F5 shows the Overview", async () => {
  const host = await mountOverview();
  await tap(host.querySelector('[data-phone-kanban-tab="inbox"]'));
  await tap(cardTitled(host, "Sweep the stale mesh caches"));
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  expect(dom.location.hash).toContain("#c=");

  const reopened = await reloadPhone();
  await until(() => Boolean(conversationScreen(reopened, MESH_LOOSE)));
  expect(dom.location.hash).toContain("#c=");

  await back(reopened);
  await until(() => Boolean(reopened.querySelector("[data-phone-kanban]")));
  await act(async () => { await Bun.sleep(120); });
  expect(dom.location.hash).not.toContain("#c=");

  const afterClose = await reloadPhone();
  await until(() => Boolean(afterClose.querySelector("[data-phone-kanban]")));
  expect(conversationScreen(afterClose, MESH_LOOSE)).toBeNull();
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }]);
  expect(dom.location.hash).not.toContain("#c=");
});

test("a link opened in a fresh tab: ‹ closes the conversation and F5 shows the Overview", async () => {
  dom.history.replaceState(null, "", transcriptFocusHash(MESH_LOOSE));
  const mountedHost = dom.document.createElement("div");
  dom.document.body.append(mountedHost);
  const root = createRoot(mountedHost as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  const host = mountedHost as unknown as HTMLElement;
  await until(() => Boolean(conversationScreen(host, MESH_LOOSE)));
  await act(async () => { await Bun.sleep(120); });

  await back(host);
  await until(() => Boolean(host.querySelector("[data-phone-kanban]")));
  await act(async () => { await Bun.sleep(120); });
  expect(dom.location.hash).not.toContain("#f=");
  expect(dom.location.hash).not.toContain("#c=");

  const reloaded = await reloadPhone();
  await until(() => Boolean(reloaded.querySelector("[data-phone-kanban]")));
  expect(conversationScreen(reloaded, MESH_LOOSE)).toBeNull();
});

/* A cloud agent opened from the card's stage pill stands over the Overview like
   a local one. No file is behind it, so nothing names it in the address and no
   request of the file list carries its name; its lane places it again after a
   reload and after Back and Forward. */
const openCloudFromOverview = async (host: HTMLElement) => {
  await tap(host.querySelector('[data-phone-kanban-tab="assigned"]'));
  await tap(cardTitled(host, CLOUD_TASK)!.querySelector('[data-stage-open="implement"]'));
  await until(() => Boolean(conversationScreen(host, CLOUD_PATH)?.querySelector("[data-cloud-label]")));
};
/** The page is as it should be with the cloud agent open: no notice, no name of
    it in the address or in a file request. */
const expectCloudScreenAlone = async (host: HTMLElement) => {
  await act(async () => { await Bun.sleep(150); });
  expect(conversationScreen(host, CLOUD_PATH)).not.toBeNull();
  expect(getMobileNav().getState().stack).toEqual([{ kind: "board" }, { kind: "chat", id: CLOUD_PATH }]);
  expect(host.textContent).not.toContain(en("viewer.staleFocusEntry"));
  expect(decodeURIComponent(dom.location.href)).not.toContain("cloud:");
  expect(requested.map((url) => decodeURIComponent(url)).filter((url) => url.startsWith("/api/files") && url.includes("cloud:"))).toEqual([]);
};

test("a cloud agent opened from the Overview stays through a reload, and through Back and Forward", async () => {
  serveCloudLane();
  const host = await mountOverview();
  await openCloudFromOverview(host);
  await expectCloudScreenAlone(host);

  const reloaded = await reloadPhone();
  await until(() => Boolean(conversationScreen(reloaded, CLOUD_PATH)));
  await expectCloudScreenAlone(reloaded);

  /* The platform's own Back and Forward, not the bar's ‹, which closes what it leaves. */
  const traverse = async (step: () => void) => {
    await act(async () => {
      step();
      await Bun.sleep(15);
      window.dispatchEvent(new dom.PopStateEvent("popstate", { state: dom.history.state }) as unknown as Event);
      await Bun.sleep(15);
    });
  };
  await traverse(() => dom.history.back());
  await until(() => Boolean(reloaded.querySelector("[data-phone-kanban]")));
  await traverse(() => dom.history.forward());
  await until(() => Boolean(conversationScreen(reloaded, CLOUD_PATH)));
  await expectCloudScreenAlone(reloaded);
});

/* The phone's list keeps a cloud agent that was opened, as it keeps a local
   one: a swipe away and back returns to it and the switcher lists it. */
test("a swipe away from a cloud agent comes back to it, and the switcher still lists it", async () => {
  serveCloudLane();
  const host = await mountOverview();
  await openCloudFromOverview(host);
  const screen = () => host.querySelector('[data-mobile2-screen="chat"]')?.getAttribute("data-mobile2-conversation") ?? null;
  const onTop = () => { const stack = getMobileNav().getState().stack; const top = stack[stack.length - 1]; return top?.kind === "chat" ? top.id : null; };
  const swipe = async (dx: number) => {
    const bar = host.querySelector("[data-mobile2-bar]") as HTMLElement;
    const touches = (name: string, over: object) => Object.assign(new dom.Event(name, { bubbles: true }), over) as unknown as Event;
    await act(async () => { bar.dispatchEvent(touches("touchstart", { touches: [{ clientX: 200, clientY: 20 }] })); });
    await act(async () => { bar.dispatchEvent(touches("touchend", { touches: [], changedTouches: [{ clientX: 200 + dx, clientY: 20 }] })); });
    await act(async () => { await Bun.sleep(60); });
  };
  expect(screen()).not.toBeNull();

  /* One of the two directions has a sibling: the atlas reviewer. */
  await swipe(-150);
  const forward = onTop() !== CLOUD_PATH;
  if (!forward) await swipe(150);
  expect(onTop()).toBe(ATLAS_REVIEWER);

  await tap(host.querySelector('[data-mobile2-open="switch"]'));
  const rows = [...dom.document.querySelectorAll('[data-mobile2-sheet="switch"] [data-mobile2-conversation]')].map((row) => row.getAttribute("data-mobile2-conversation"));
  expect(rows).toContain(CLOUD_PATH);
  await act(async () => { getMobileNav().closeSheet(); await Bun.sleep(15); window.dispatchEvent(new dom.PopStateEvent("popstate", { state: dom.history.state }) as unknown as Event); await Bun.sleep(15); });

  await swipe(forward ? 150 : -150);
  expect(onTop()).toBe(CLOUD_PATH);
  expect(host.querySelector("[data-cloud-label]")).not.toBeNull();
});

test("a stage row of a project's chronology opens the cloud conversation on the phone", async () => {
  serveCloudLane();
  dom.localStorage.setItem("llvProject", ATLAS);
  dom.localStorage.setItem(timelineStorageKey(ATLAS), JSON.stringify({ view: "timeline", hours: 24, expanded: { "t-cloud": true, "group:still": true } }));
  dom.history.replaceState(null, "", `/#p=${ATLAS}`);
  /* The one stage row with a conversation behind it is the cloud lane's. */
  const host = await mountOverview(".bt-stage[data-openable]");
  await tap(host.querySelector(".bt-stage[data-openable]"));
  await until(() => Boolean(conversationScreen(host, CLOUD_PATH)?.querySelector("[data-cloud-label]")));
  expect(requested.map((url) => decodeURIComponent(url)).filter((url) => url.startsWith("/api/files") && url.includes("cloud:"))).toEqual([]);
});
