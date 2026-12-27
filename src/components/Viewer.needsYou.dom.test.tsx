import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

import type { DeviceAttentionView } from "@/lib/attention/service";
import type { AttentionRequestV1 } from "@/lib/attention/types";
import type { CueRequest } from "@/lib/audio/cues";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { stampAttentionRoutes } from "@/lib/attention/routing";
import type { DoneItemV1 } from "@/lib/done/types";
import { applyBoardMutations, type BoardMutationV1 } from "@/lib/board/mutations";
import { PRODUCT_NAME } from "@/lib/brand";
import { FILES_CHANGED_EVENT } from "@/lib/filesEvents";
import { translate } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { PrototypeReviewNotice } from "@/lib/prototypeReview/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { BoardProjectStateV1 } from "@/lib/view/types";
import { setKanbanCardsOpenByDefault } from "@/components/kanban/cardOpenDefault";

/* Cards start closed (docs/design/calm-task-cards-build.md §6.1); this suite reads
   what an open card holds, so its cards start open. */
setKanbanCardsOpenByDefault(true);

/*
 * The header's «Needs you» counts the lanes parked on the operator (#2129).
 *
 * The real Viewer over one invented corpus: two projects, no conversation
 * waiting on anyone, and one lane in `needs_decision` on the ledger task. The
 * card, its column and the phone's ⚠ badge have always counted that lane; the
 * desktop island read 0 beside them. Both counters now read the one list, so
 * the lane counts 1 on each, a dismissal takes it off both, and a row of the
 * needs-you panel lands on the card that holds the lane. Since option B of
 * docs/design/needs-you-options.md there is no «Next ›» in the header: the
 * panel lists every project's rows under their project and only a click on a
 * row moves the operator; the rail's ⏸ reads the panel's grouping and the tab
 * title keeps the global count.
 *
 * Since slice 1 of docs/design/legatus/build-plan.md «Needs you» counts the
 * decision forms that wait and the waits no seat answers yet: finished work
 * («Готово») and a seated project's worker questions count nowhere, a
 * seatless project's worker question still counts, and the done feed still
 * sounds a failed deploy.
 *
 * Since 2026-12-04 (operator) «Needs you» holds forms only, and a parked lane
 * marks nothing anywhere: not the header, not its card or column, not N or F.
 * Its stop goes to its project's seat.
 */

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let phone = false;
const dom = new Window({ url: "http://localhost/", width: 1280, height: 800 });
const matchMedia = (query: string) => ({
  matches: phone && (String(query) === MOBILE_LAYOUT_QUERY || String(query).includes("pointer: coarse")),
  media: String(query), onchange: null,
  addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; },
});
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  getComputedStyle: dom.getComputedStyle.bind(dom),
  innerWidth: dom.innerWidth,
  innerHeight: dom.innerHeight,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  HTMLInputElement: dom.HTMLInputElement,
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

/* The sounds the board plays, recorded instead of played. */
const played: CueRequest[] = [];
const actualAudio = await import("@/lib/audio/app");
mock.module("@/lib/audio/app", () => ({ ...actualAudio, playCue: (request: CueRequest) => { played.push(request); return "played"; } }));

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
const { resetDismissalOverlayForTests } = await import("./attention/dismissalOverlay");
const { resetMobileNavForTests } = await import("./mobile/mobileNav");
const { resetPhoneKanbanPlaces } = await import("./mobile/phoneKanbanPlace");
const { resetOrchestratorSeatCacheForTests } = await import("./orchestrator/useOrchestratorSeat");
const { resetDoneItemsForTests } = await import("./attention/doneItems");

const NOW = Math.floor(Date.now() / 1000);
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1_000).toISOString();
const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);

const LEDGER = "repo-aaaa000011112222";
const ATLAS = "repo-bbbb000011112222";
const NAMES: Record<string, string> = { [LEDGER]: "acme-ledger", [ATLAS]: "dune-atlas" };

const workingTurn = { startedAt: (NOW - 120) * 1000, endedAt: null };
function conversation(path: string, project: string, title: string, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    root: "claude-projects", name: path.split("/").pop(), path, project, title, engine: "claude", kind: "session", fmt: "claude",
    parent: null, mtime: NOW - 30, size: 2_048, activity: "live", proc: "running", pid: null, model: "opus",
    pendingQuestion: null, waitingInput: null, conversationId: `conversation_${path.replace(/\W/g, "_")}`,
    lastTurn: workingTurn, lastAgentWorkAt: (NOW - 30) * 1000, ...extra,
  } as unknown as FileEntry;
}
const REVISION = ["task-v1:00000000", "0000", "4000", "8000", "000000000001"].join("-");
function task(id: string, project: string, status: TaskStatus, text: string, path: string): BoardTask {
  return {
    id, project, text, status, placement: "unplaced", revision: REVISION,
    assignments: [{ path, conversationId: null, panePid: null, state: "delivered", error: null, at: iso(3_600) }],
    createdAt: iso(7_200), updatedAt: iso(3_600),
  } as BoardTask;
}

const LEDGER_BUILDER = "/sessions/ledger-builder.jsonl";
const LEDGER_QUIET = "/sessions/ledger-quiet.jsonl";
const ATLAS_WORKER = "/sessions/atlas-worker.jsonl";
/* Nobody's conversation waits on the operator: only the lane does. A second
   ledger card works on and waits on no one, so the filter has one card to dim. */
const FILES: FileEntry[] = [
  conversation(LEDGER_BUILDER, LEDGER, "Builder of the ledger export"),
  conversation(LEDGER_QUIET, LEDGER, "Writer of the ledger glossary"),
  conversation(ATLAS_WORKER, ATLAS, "Worker on the atlas legend"),
];
const TASKS: BoardTask[] = [
  task("t-ledger", LEDGER, "assigned", "Reconcile the ledger export", LEDGER_BUILDER),
  task("t-ledger-quiet", LEDGER, "assigned", "Tidy the ledger glossary", LEDGER_QUIET),
  task("t-atlas", ATLAS, "assigned", "Redraw the atlas legend", ATLAS_WORKER),
];
const LEDGER_CARD = "task:t-ledger";
const QUIET_CARD = "task:t-ledger-quiet";

const LANE = "lane-ledger-decide";
const role = (roleId: string) => ({ roleId, access: roleId === "reviewer" ? "read-only" : "read-write", promptScaffold: null });
/** The ledger lane, parked on its build stage; `dismissed` is the Dismiss a
    card already sent for this very decision. */
function lane(dismissed: boolean): Pipeline {
  return {
    id: LANE, task: "Reconcile the ledger export", taskIds: ["t-ledger"], project: LEDGER, repoDir: "/repo", worktreeDir: "/repo-ledger", branch: "lane/ledger",
    baseBranch: "main", baseRef: "main", lastPassedCommit: "",
    stages: [{ id: "implement", kind: "run", effectiveRole: role("builder"), next: "review" }, { id: "review", kind: "run", effectiveRole: role("reviewer"), next: null }],
    runs: [{ stageId: "implement", attempts: [{ n: 1, state: "failed", startedAt: iso(2_400), completedAt: iso(2_000), effectiveRole: role("builder"), activatedBy: null, verdict: { status: "fail", findings: ["The export drops the last row."] } }] }],
    cursor: { stageId: "implement", state: "needs_decision", input: null, activatedBy: null },
    state: "needs_decision", pausedState: null, stateDetail: null, srcPath: null, srcConversationId: null, createdAt: iso(7_200), closedAt: null,
    ...(dismissed ? { dismissedAt: iso(60), dismissedBy: { kind: "operator", surface: "desktop" } } : {}),
  } as unknown as Pipeline;
}

let laneDismissed = false;
/** Whether the scan serves the ledger lane at all. */
let laneServed = true;
/** What the scan adds for one test: tasks, the seats' own forms. */
let extraTasks: BoardTask[] = [];
let seatDecisions: PrototypeReviewNotice[] = [];
/** Every project's open forms as `/api/projects/decisions?scope=all` answers
    them: the tasks' waiting rounds and the seats' own. */
function servedDecisions() {
  const fromTasks = [...TASKS, ...extraTasks].flatMap((row) => row.prototypeReview?.waitingReviewId ? [{
    id: row.prototypeReview.waitingReviewId, title: row.prototypeReview.title ?? row.text, project: row.project, taskId: row.id, taskTitle: row.text,
    createdAt: row.prototypeReview.createdAt ?? iso(1_800), source: { conversationId: null }, variants: [], questions: [{ id: "q1", text: "Which?", options: [{ label: "A", recommended: true }, { label: "B" }] }],
  }] : []);
  const fromSeats = seatDecisions.map((notice) => ({
    id: notice.reviewId, title: notice.title, project: notice.project, taskId: null, createdAt: notice.createdAt, source: { conversationId: null },
    variants: [], questions: [{ id: "q1", text: notice.title, options: [{ label: "Yes", recommended: true }, { label: "No" }] }],
  }));
  return [...fromTasks, ...fromSeats];
}
/** The «Готово» feed the done route serves. */
let doneServed: DoneItemV1[] = [];
const posted: Array<Record<string, unknown>> = [];
/** Conversations a test adds to the scan after the Viewer mounts. */
let laterFiles: FileEntry[] = [];
/** Every board mutation the store sent, in order. */
const boardWrites: BoardMutationV1[] = [];

const emptyBoard = (): BoardProjectStateV1 => ({
  schemaVersion: 1, revision: 1, updatedAt: new Date(0).toISOString(), pathAliases: {},
  prefs: { manual: [], hidden: [], expanded: [], favorites: [], foldedEngineChildIds: [], expandedEngineTrayParentIds: [], viewMode: null, taskPanelOpen: false },
});
const boards = new Map<string, BoardProjectStateV1>();
const originalFetch = globalThis.fetch;

function stubFetch(): void {
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    if (url === "/api/team") return Response.json({ mode: "solo", me: null, members: [], methods: {} });
    if (url.startsWith("/api/files")) {
      return Response.json({
        files: [...FILES, ...laterFiles],
        projectCatalog: [LEDGER, ATLAS].map((project) => ({ project, conversations: project === LEDGER ? 2 : 1, smt: NOW - 30 })),
        projectDisplayNames: NAMES,
        flows: [], pipelines: laneServed ? [lane(laneDismissed)] : [], workflows: [], tasks: [...TASKS, ...extraTasks], systemHealth: {},
        ...(seatDecisions.length ? { seatDecisions } : {}),
      });
    }
    if (url.startsWith("/api/attention/done")) return Response.json({ ok: true, items: doneServed, revision: 1 });
    if (url.startsWith("/api/board")) {
      /* One board per project, written the way the server writes it: a write
         answered with an unchanged revision would read as never landing, and
         the store would send it again for good. */
      const body = method === "GET" ? null : JSON.parse(String(init?.body)) as { project?: string; mutations?: BoardMutationV1[] };
      const key = body?.project ?? new URL(url, "http://localhost").searchParams.get("project") ?? "";
      const current = boards.get(key) ?? emptyBoard();
      if (!body) return Response.json({ ok: true, board: current });
      boardWrites.push(...(body.mutations ?? []));
      const reduced = applyBoardMutations(current, body.mutations ?? []);
      const next = { ...reduced, schemaVersion: 1, revision: current.revision + 1, pathAliases: reduced.pathAliases ?? {} } as BoardProjectStateV1;
      boards.set(key, next);
      return Response.json({ ok: true, applied: true, board: next });
    }
    if (url.startsWith("/api/orchestrator/seat")) {
      if (url.includes("all=")) return Response.json({ all: { conversationIds: [], paths: [], previous: { conversationIds: [], paths: [] } } });
      return Response.json({ seat: null, pending: null, exists: true });
    }
    /* The Legatus screen's reads: no Legatus seat yet, and every project's forms. */
    if (url === "/api/legatus") return Response.json({ project: null, seat: null, pending: false, owner: true, orchestrators: [] });
    if (url.startsWith("/api/projects/decisions")) return Response.json({ project: "*", decisions: servedDecisions() });
    /* The dismissal route, answered the way the server answers it. */
    if (url === "/api/attention/dismissals") {
      const body = JSON.parse(String(init?.body ?? "{}")) as { target?: { subjects?: Array<{ kind: string; pipelineId?: string; conversationId?: string }> }; undo?: boolean };
      posted.push(body as Record<string, unknown>);
      const subjects = (body.target?.subjects ?? []).map((subject) => subject.kind === "pipeline"
        ? { kind: "pipeline", pipelineId: subject.pipelineId }
        : { kind: "conversation", conversationId: subject.conversationId });
      return Response.json({ ok: true, dismissed: subjects, alreadyClear: [], changed: [], at: new Date().toISOString(), by: { kind: "operator", surface: "desktop" }, undo: body.undo === true });
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
}

let mounted: { unmount: () => void } | null = null;

beforeEach(async () => {
  phone = false;
  laneDismissed = false;
  laneServed = true;
  extraTasks = [];
  seatDecisions = [];
  doneServed = [];
  played.length = 0;
  resetDoneItemsForTests();
  posted.length = 0;
  laterFiles = [];
  boardWrites.length = 0;
  boards.clear();
  resetFilesClientCacheForTests();
  resetDismissalOverlayForTests();
  resetPhoneKanbanPlaces();
  resetOrchestratorSeatCacheForTests();
  resetMobileNavForTests();
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  dom.history.replaceState(null, "", "/");
  /* happy-dom answers a URL reset with a late hashchange: let it land here,
     with no Viewer mounted, rather than move the next test's Viewer to the
     Overview (the cross-project test leaves `#p=` behind). */
  await Bun.sleep(20);
  dom.document.body.replaceChildren();
  stubFetch();
});

afterEach(() => {
  if (mounted) {
    const root = mounted;
    mounted = null;
    act(() => root.unmount());
  }
  resetDismissalOverlayForTests();
  globalThis.fetch = originalFetch;
  dom.document.body.replaceChildren();
});

async function until(check: () => boolean, maxMs = 5_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(15); });
  }
}

async function click(element: Element | null | undefined): Promise<void> {
  if (!element) throw new Error("nothing to click");
  await act(async () => { (element as HTMLElement).click(); });
}

/** The real Viewer on `project`'s board, once the board draws its cards. */
async function mountOn(project: string, waitForBoard = true): Promise<HTMLElement> {
  dom.localStorage.setItem("llvProject", project);
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  if (waitForBoard) await until(() => Boolean(host.querySelector(phone ? "[data-phone-kanban] [data-phone-card]" : "[data-kanban-board] .card")));
  return host as unknown as HTMLElement;
}

const island = (host: HTMLElement) => host.querySelector("[data-attention-island]") as HTMLElement | null;
/** The number the desktop island shows: its count button, or its muted zero. */
const islandCount = (host: HTMLElement) => {
  const face = island(host);
  if (!face) return null;
  return face.hasAttribute("data-attention-zero") ? 0 : Number((face.querySelector("[data-attention-count]")?.textContent ?? "").replace(/\D+/g, ""));
};
/** The phone bar's ⚠ count; the badge is not drawn at all at zero. */
const phoneBadge = (host: HTMLElement) => Number(host.querySelector("[data-mobile2-attention-count]")?.getAttribute("data-mobile2-attention-count") ?? "0");
/** The next scan, the way a files change asks for it. */
async function rescan(): Promise<void> {
  await act(async () => { dom.dispatchEvent(new dom.Event(FILES_CHANGED_EVENT)); });
}
async function press(key: string): Promise<void> {
  await act(async () => {
    (dom.document.body as unknown as HTMLElement).dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event);
  });
}
/** The funnel beside the island's chip: the Overview's, since a project's bar holds it in its filter menu. */
const filterControl = (host: HTMLElement) => host.querySelector("[data-attention-filter]");
/** The forms a project's sidebar row says wait for the operator, 0 when it says none. */
const railNeeds = (host: HTMLElement, project: string) => {
  const said = host.querySelector(`[data-rail-project="${project}"]`)!.getAttribute("aria-label")!;
  return [1, 2, 3, 4, 5, 6, 7, 8, 9].find((count) => said.split(", ").some((part) => part.startsWith(en("nav.formsWait", { count })))) ?? 0;
};
/** Press «Needs you» in the header: the Legatus screen, its column on «Needs you». */
async function openNeedsYou(host: HTMLElement): Promise<void> {
  await click(host.querySelector("[data-attention-count]"));
  await until(() => Boolean(host.querySelector("[data-legatus-screen] [data-legatus-column='']") && host.querySelector("[data-decision-list]")));
}
/** The Legatus column's tab count, 0 when the tab shows none. */
const tabCount = (root: Pick<ParentNode, "querySelector">) => Number(root.querySelector('[data-decision-tab="decisions"] [data-decision-tab-count]')?.textContent ?? "0");
/** The rail's Legatus row count. */
const railLegatus = (host: HTMLElement) => Number(host.querySelector("[data-rail-legatus] [data-rail-count]")?.textContent ?? "0");
const waitRow = (root: ParentNode, kind: string) => root.querySelector(`[data-legatus-wait="${kind}"]`) as HTMLElement | null;
const card = (host: HTMLElement, id: string) => host.querySelector(`.card[data-id="${id}"]`) as HTMLElement | null;
/** Whether keyboard focus sits on the card: where «Next ›» and N land. */
const focused = (host: HTMLElement, id: string) => {
  const target = card(host, id);
  return target !== null && (dom.document.activeElement as unknown) === target;
};

test("desktop: a lane parked on a decision is no form: the island, the tab title, the rail, the column and its card count and list nothing", async () => {
  const host = await mountOn(LEDGER);

  expect(islandCount(host)).toBe(0);
  expect(dom.document.title).toBe(PRODUCT_NAME);
  /* The stop is its seat's: the card says it in grey and the column draws no ⚠. */
  expect(card(host, LEDGER_CARD)).not.toBeNull();
  expect(card(host, LEDGER_CARD)!.hasAttribute("data-attention")).toBe(false);
  expect(host.querySelector('.column[data-status="assigned"] .needs.num')).toBeNull();
  expect(railNeeds(host, LEDGER)).toBe(0);

  /* The muted press still opens the Legatus column, which lists forms only. */
  await openNeedsYou(host);
  expect(tabCount(host)).toBe(0);
  expect(railLegatus(host)).toBe(0);
  expect(host.querySelector("[data-rail-legatus]")!.getAttribute("aria-current")).toBe("page");
  expect(waitRow(host, "pipeline")).toBeNull();
  expect(host.querySelector("[data-legatus-column]")!.textContent).not.toContain("Reconcile the ledger export");
  expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("0");
  expect(host.querySelector("[data-decision-list-empty]")).not.toBeNull();
});

test("desktop: the header offers no Next, and from another project's board «Needs you» opens the Legatus column, which lists no lane", async () => {
  const host = await mountOn(ATLAS);
  expect(islandCount(host)).toBe(0);
  expect(host.querySelector("[data-attention-next]")).toBeNull();

  await openNeedsYou(host);
  expect(tabCount(host)).toBe(0);
  expect(waitRow(host, "pipeline")).toBeNull();
});

test("desktop: the rail's Legatus row opens the same screen from the Overview, and a project row leaves it", async () => {
  const host = await mountOn(LEDGER);
  await click(host.querySelector("[data-rail-overview]"));
  await until(() => Boolean(host.querySelector("[data-rail-overview][aria-current='page']")));
  await click(host.querySelector("[data-rail-legatus]"));
  await until(() => Boolean(host.querySelector("[data-legatus-screen='not-started']")));
  /* Overview is no longer the page; Legatus is. */
  expect(host.querySelector("[data-rail-overview]")!.getAttribute("aria-current")).toBeNull();
  expect(railLegatus(host)).toBe(0);
  /* No Legatus seat yet: the screen offers to start it and lists the forms, here none. */
  expect(host.querySelector("[data-legatus-start]")!.textContent).toBe(en("legatus.start"));
  await until(() => host.querySelector("[data-decision-list-empty]") !== null);
  expect(tabCount(host)).toBe(0);
  expect(waitRow(host, "pipeline")).toBeNull();
  await click(host.querySelector(`[data-rail-project="${ATLAS}"]`));
  await until(() => host.querySelector("[data-legatus-screen]") === null);
});

test("desktop: the N key on another project's board stays on that board", async () => {
  const host = await mountOn(ATLAS);
  await press("n");
  await act(async () => { await Bun.sleep(60); });
  expect(dom.localStorage.getItem("llvProject")).toBe(ATLAS);
  expect(host.querySelector("[data-kanban-board]")).not.toBeNull();
});

test("desktop: the N key reaches no parked lane: nothing on the board waits on the operator", async () => {
  const host = await mountOn(LEDGER);
  await press("n");
  await act(async () => { await Bun.sleep(60); });
  expect(focused(host, LEDGER_CARD)).toBe(false);
  expect(dom.localStorage.getItem("llvProject")).toBe(LEDGER);
});

/** The funnel's own state, as the board reads it: one attribute on <main>. */
const filterOn = (host: HTMLElement) => host.querySelector("main")!.hasAttribute("data-needs-only");

/** The «Needs you» row of the bar's one filter menu on a project: the funnel, with its key F. */
async function needsRow(host: HTMLElement): Promise<HTMLButtonElement> {
  if (!host.querySelector("[data-bar-filter-menu]")) await click(host.querySelector("header.bar [data-bar-filter-toggle]"));
  return host.querySelector("[data-bar-filter-needs]") as HTMLButtonElement;
}

test("desktop: with only a lane parked the bar's «Needs you» row is inert and F sets nothing", async () => {
  const host = await mountOn(LEDGER);
  expect(islandCount(host)).toBe(0);
  expect(filterControl(host)).toBeNull();
  const funnel = await needsRow(host);
  expect(funnel.disabled).toBe(true);
  await press("f");
  expect(filterOn(host)).toBe(false);
  expect(card(host, LEDGER_CARD)!.hasAttribute("data-attention")).toBe(false);
});

test("desktop: a question in the operator's own session lights its own card under the filter and stays off «Needs you»", async () => {
  const host = await mountOn(LEDGER);
  const asking = "/sessions/ledger-asking.jsonl";
  laterFiles = [conversation(asking, LEDGER, "Planner of the ledger cutover", {
    activity: "idle", proc: null, lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 },
    pendingQuestion: { kind: "question", toolUseId: "tool-ledger", transcriptPath: asking, pid: 1, askedAt: iso(540), questions: [{ question: "Which cutover date?", header: "Cutover", multiSelect: false, options: [] }] },
  } as Partial<FileEntry>)];
  await rescan();
  const asks = () => [...host.querySelectorAll(".card")].find((node) => (node.textContent ?? "").includes("Planner of the ledger cutover"));
  await until(() => asks()?.getAttribute("data-attention") === "needs");
  /* The operator is already in that conversation: its card says so, and the
     button counts forms only, neither it nor the lane (operator, 2026-12-04). */
  expect(islandCount(host)).toBe(0);
  /* The question lights its card, so the filter is offered; the lane's card stays dim. */
  await press("f");
  expect(filterOn(host)).toBe(true);
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("true");
  expect(card(host, LEDGER_CARD)!.hasAttribute("data-attention")).toBe(false);
});

test("desktop: on a board where nothing waits the «Needs you» row is inert and F sets nothing, though another project's lane waits", async () => {
  const host = await mountOn(ATLAS);
  /* The board's queue is its own; the other project's lane is no form and counts nowhere. */
  expect(islandCount(host)).toBe(0);
  expect((await needsRow(host)).disabled).toBe(true);
  await press("f");
  expect((await needsRow(host)).disabled).toBe(true);
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("false");
  expect(filterOn(host)).toBe(false);
});

test("desktop: the Overview offers no filter for a parked lane", async () => {
  dom.localStorage.setItem("llvProject", "__overview__");
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await until(() => Boolean(host.querySelector("[data-rail-overview][aria-current='page']")));
  await act(async () => { await Bun.sleep(100); });
  await press("f");
  expect(filterControl(host as unknown as HTMLElement)).toBeNull();
  expect(filterOn(host as unknown as HTMLElement)).toBe(false);
});

test("desktop: a lane already dismissed for this decision counts 0", async () => {
  laneDismissed = true;
  const host = await mountOn(LEDGER);
  expect(islandCount(host)).toBe(0);
  expect(dom.document.title).toBe(PRODUCT_NAME);
});

test("phone: a stopped lane draws no ⚠, before and after it is dismissed", async () => {
  phone = true;
  const host = await mountOn(LEDGER);
  expect(phoneBadge(host)).toBe(0);
  expect(host.querySelector("[data-mobile2-open='attention']")).toBeNull();
  /* The island is the desktop's; the phone's count lives in the bar. */
  expect(island(host)).toBeNull();

  act(() => mounted!.unmount());
  mounted = null;
  dom.document.body.replaceChildren();
  resetFilesClientCacheForTests();
  resetMobileNavForTests();
  laneDismissed = true;
  const again = await mountOn(LEDGER);
  expect(phoneBadge(again)).toBe(0);
});

test("phone: with a form waiting, the ⚠ sheet offers no funnel beside a parked lane, and dims the cards that do not wait once a card here waits", async () => {
  phone = true;
  /* Another project's seat asks one form, so the ⚠ stands; the lane is on this board. */
  seatDecisions = [{ id: "prototype:pr_atlas_one", project: ATLAS, taskId: null, reviewId: "pr_atlas_one", title: "Atlas question", createdAt: iso(1_700),
    target: { kind: "seat-decision", project: ATLAS, reviewId: "pr_atlas_one" } }];
  const host = await mountOn(LEDGER);
  await until(() => phoneBadge(host) === 1);
  const shells = () => [...host.querySelectorAll("[data-phone-card-shell]")] as HTMLElement[];
  expect(shells().length).toBeGreaterThanOrEqual(2);
  expect(filterOn(host)).toBe(false);

  await click(host.querySelector("[data-mobile2-attention-count]")!.closest("button") ?? host.querySelector("[data-mobile2-attention-count]"));
  await until(() => Boolean(dom.document.querySelector("[data-mobile2-sheet='attention']")));
  const funnel = () => dom.document.querySelector("[data-mobile2-sheet='attention'] [data-attention-filter]") as HTMLElement | null;
  /* The form is another project's and the parked lane is its seat's, so no
     card here would stay lit: the sheet offers nothing to dim. */
  expect(funnel()).toBeNull();

  /* A question in a session on this board lights its card, so the funnel is offered. */
  const asking = "/sessions/ledger-asking.jsonl";
  laterFiles = [conversation(asking, LEDGER, "Planner of the ledger cutover", {
    activity: "idle", proc: null, lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 },
    pendingQuestion: { kind: "question", toolUseId: "tool-ledger", transcriptPath: asking, pid: 1, askedAt: iso(540), questions: [{ question: "Which cutover date?", header: "Cutover", multiSelect: false, options: [] }] },
  } as Partial<FileEntry>)];
  await rescan();
  await until(() => funnel() !== null);
  expect(funnel()!.getAttribute("aria-pressed")).toBe("false");
  expect(funnel()!.getAttribute("aria-label")).toBe(en("attention.filterOnTouch"));

  await click(funnel());
  expect(funnel()!.getAttribute("aria-pressed")).toBe("true");
  expect(filterOn(host)).toBe(true);
  /* The sheet stays open: the pressed funnel is what shows it took. */
  expect(dom.document.querySelector("[data-mobile2-sheet='attention']")).not.toBeNull();

  /* The question's card stays lit; the parked lane's card dims with the rest. */
  const lit = shells().filter((shell) => shell.getAttribute("data-attention") === "needs");
  const quiet = shells().filter((shell) => !shell.hasAttribute("data-attention"));
  expect(lit.some((shell) => (shell.textContent ?? "").includes("Planner of the ledger cutover"))).toBe(true);
  expect(lit.some((shell) => (shell.textContent ?? "").includes("Reconcile the ledger export"))).toBe(false);
  expect(quiet.some((shell) => (shell.textContent ?? "").includes("Reconcile the ledger export"))).toBe(true);

  await click(funnel());
  expect(filterOn(host)).toBe(false);
});

/*
 * Slice 1 of docs/design/legatus/build-plan.md, on the operator's own numbers:
 * 631 finished items and 9 waiting forms gave the header 646 on 2026-11-26.
 * Now the header, the tab title, the panel head and the phone badge say 9; a
 * seated project's worker question is its seat's; a seatless project's
 * worker question still counts; and a failed deploy in the done feed still
 * sounds its fault.
 */

const LEDGER_FORMS = ["pr_ledger_1", "pr_ledger_2", "pr_ledger_3", "pr_ledger_4"];
const ATLAS_FORMS = ["pr_atlas_1", "pr_atlas_2", "pr_atlas_3", "pr_atlas_4", "pr_atlas_5"];
const ATLAS_SEAT = "conversation_atlas_seat";
/** A worker a seat or a lane started: delegation depth one. */
const workerLineage = { kind: "spawn", role: "builder", depth: 1, parentConversationId: ATLAS_SEAT, reviewsConversationId: null, memberships: [] } as unknown as NonNullable<FileEntry["durableLineage"]>;
const workerQuestion = (path: string, header: string) => ({
  kind: "question", toolUseId: `toolu-${header}`, transcriptPath: path, pid: 1, askedAt: iso(540),
  questions: [{ question: `${header}?`, header, multiSelect: false, options: [] }],
}) as unknown as FileEntry["pendingQuestion"];
const idleTurn = { activity: "idle", proc: null, lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 } } as Partial<FileEntry>;

function doneFeed(): DoneItemV1[] {
  const item = (key: string, over: Partial<DoneItemV1>): DoneItemV1 => ({
    key, kind: "task", look: "closed", project: LEDGER, at: iso(3_600), createdAt: iso(3_600), title: `Finished ${key}`, icon: null, refs: {},
    frame: null, frameCheckedAt: iso(3_600), acknowledgedAt: null, acknowledgedBy: null, ...over,
  } as DoneItemV1);
  return [
    item("deploy:rel-failed", { kind: "deploy", look: "deploy", project: null, at: iso(30), title: "", refs: { deploymentId: "rel-failed", sha: "9f3e2a1".padEnd(40, "0"), phase: "failed" } }),
    ...Array.from({ length: 630 }, (_, n) => item(`task:t-finished-${n}`, {})),
  ];
}

function formsWorld(): void {
  laneServed = false;
  doneServed = doneFeed();
  const round = (id: string) => ({ latestReviewId: id, waitingReviewId: id, title: `Round ${id}`, rounds: 1, createdAt: iso(1_800) });
  extraTasks = LEDGER_FORMS.map((id, n) => ({ ...task(`t-form-${n}`, LEDGER, "inbox", `Choose the ledger layout ${n + 1}`, LEDGER_BUILDER), assignments: [], prototypeReview: round(id) }) as BoardTask);
  seatDecisions = ATLAS_FORMS.map((id, n) => ({
    id: `prototype:${id}`, project: ATLAS, taskId: null, reviewId: id, title: `Atlas question ${n + 1}`, createdAt: iso(1_700 - n),
    target: { kind: "seat-decision", project: ATLAS, reviewId: id },
  }));
  /* The atlas worker asks, and the server routes it to the atlas seat. */
  const asking = conversation(ATLAS_WORKER, ATLAS, "Worker on the atlas legend", { ...idleTurn, durableLineage: workerLineage, pendingQuestion: workerQuestion(ATLAS_WORKER, "Legend colours") });
  stampAttentionRoutes([asking], [], NOW, {
    seatFor: (project) => (project === ATLAS ? ATLAS_SEAT : null), canonicalProject: (project) => project,
    isSeatConversation: (id) => id === ATLAS_SEAT, escalation: () => null, formWaiting: () => false,
  });
  expect(asking.attentionRoute).toMatchObject({ owner: "seat", seat: ATLAS_SEAT });
  FILES.splice(FILES.findIndex((file) => file.path === ATLAS_WORKER), 1, asking);
}
const restoreAtlasWorker = () => FILES.splice(FILES.findIndex((file) => file.path === ATLAS_WORKER), 1, conversation(ATLAS_WORKER, ATLAS, "Worker on the atlas legend"));

test("desktop: 631 finished items, nine forms and a seated project's worker question read 9 on the header, the tab title, the Legatus row and tab; the column lists the nine forms", async () => {
  formsWorld();
  try {
    const host = await mountOn(LEDGER);
    /* The done feed answered: its failed deploy sounds, and it adds nothing to any count. */
    await until(() => played.some((request) => request.eventId === "done:deploy:rel-failed"));
    expect(played.find((request) => request.eventId === "done:deploy:rel-failed")!.cue).toBe("fault");
    await until(() => islandCount(host) === 9);
    expect(dom.document.title).toBe(`(9) ${PRODUCT_NAME}`);
    expect(host.querySelector("[data-attention-chip-label]")!.textContent).toBe(en("attention.chip"));
    expect(host.querySelector("[data-attention-count]")!.getAttribute("aria-label")).toBe("Needs you · 9");
    await openNeedsYou(host);
    /* One number on the island, the tab, the rail's Legatus row and the list's rows. */
    expect(tabCount(host)).toBe(9);
    expect(railLegatus(host)).toBe(9);
    await until(() => host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list") === "9");
    expect(host.querySelector("[data-done-section]")).toBeNull();
    /* Each project's forms name it: four ledger task forms, five atlas seat forms by their orchestrator. */
    const origins = [...host.querySelectorAll("[data-legatus-column] [data-decision-origin]")].map((row) => row.getAttribute("data-decision-origin"));
    expect(origins.filter((project) => project === LEDGER)).toHaveLength(4);
    expect(origins.filter((project) => project === ATLAS)).toHaveLength(5);
    expect(host.querySelectorAll('[data-legatus-column] [data-author-badge="orchestrator"]')).toHaveLength(5);
    /* A form is answered or withdrawn in the column: nothing here dismisses. */
    expect([...host.querySelectorAll("[data-legatus-column] button")].filter((button) => /dismiss/i.test(button.textContent ?? ""))).toEqual([]);
    /* The seated worker's question is its seat's, and it is not a row. */
    expect(waitRow(host, "conversation")).toBeNull();
    expect(railNeeds(host, ATLAS)).toBe(5);
    expect(railNeeds(host, LEDGER)).toBe(4);

    /* A seatless project's worker question stays on its card: the forms keep their count. */
    const builder = "/sessions/ledger-stage.jsonl";
    laterFiles = [conversation(builder, LEDGER, "Builder of the ledger totals", { ...idleTurn, durableLineage: { ...workerLineage, parentConversationId: null }, pendingQuestion: workerQuestion(builder, "Rounding") })];
    await rescan();
    await act(async () => { await Bun.sleep(300); });
    expect(islandCount(host)).toBe(9);
    expect(tabCount(host)).toBe(9);
    expect(waitRow(host, "conversation")).toBeNull();
    expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("9");
    expect(dom.document.title).toBe(`(9) ${PRODUCT_NAME}`);
  } finally {
    restoreAtlasWorker();
  }
});

test("desktop: nine forms beside a stopped lane read 9 on the header, the tab title, the Legatus row and tab, and the column lists the nine forms alone", async () => {
  formsWorld();
  laneServed = true;
  try {
    const host = await mountOn(LEDGER);
    await until(() => islandCount(host) === 9);
    expect(dom.document.title).toBe(`(9) ${PRODUCT_NAME}`);
    /* The lane marks nothing: its card stands in grey. */
    expect(card(host, LEDGER_CARD)!.hasAttribute("data-attention")).toBe(false);
    await openNeedsYou(host);
    expect([tabCount(host), railLegatus(host), railNeeds(host, LEDGER)]).toEqual([9, 9, 4]);
    await until(() => host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list") === "9");
    expect(waitRow(host, "pipeline")).toBeNull();
    expect(host.querySelector("[data-legatus-column]")!.textContent).not.toContain("Reconcile the ledger export");
    expect(host.querySelectorAll("[data-legatus-column] [data-decision-origin]")).toHaveLength(9);
  } finally {
    restoreAtlasWorker();
  }
});

test("desktop: with nothing waiting the header button stays, muted, with no number", async () => {
  laneServed = false;
  doneServed = doneFeed();
  const host = await mountOn(LEDGER);
  await until(() => played.some((request) => request.eventId === "done:deploy:rel-failed"));
  const button = host.querySelector("[data-attention-count]") as HTMLElement;
  expect(island(host)!.hasAttribute("data-attention-zero")).toBe(true);
  expect(button.textContent).toBe(en("attention.chip"));
  expect(button.className).toContain("text-muted");
  expect(button.querySelector("[data-attention-dot]")).toBeNull();
  expect(button.getAttribute("aria-label")).toBe(en("attention.chip"));
  expect(dom.document.title).toBe(PRODUCT_NAME);
});

test("phone: the ⚠ badge and the Legatus sheet behind it read the same nine forms on the Overview, with no «Готово» in the sheet", async () => {
  phone = true;
  formsWorld();
  try {
    dom.localStorage.setItem("llvProject", "__overview__");
    const host = dom.document.createElement("div");
    dom.document.body.append(host);
    const root = createRoot(host as unknown as HTMLElement);
    mounted = root;
    await act(async () => { root.render(<Viewer />); });
    const page = host as unknown as HTMLElement;
    await until(() => phoneBadge(page) === 9);
    expect(page.querySelector("[data-mobile2-attention-count]")!.closest("button")!.getAttribute("aria-label")).toContain("Needs you · 9");
    await click(page.querySelector("[data-mobile2-attention-count]")!.closest("button"));
    await until(() => Boolean(dom.document.querySelector("[data-mobile2-sheet='attention']")));
    const sheet = dom.document.querySelector("[data-mobile2-sheet='attention']")!;
    /* The ⚠ opens the Legatus column as a sheet: the same number on its tab and in its rows. */
    expect(sheet.querySelector("[data-legatus-sheet]")).not.toBeNull();
    expect(tabCount(sheet)).toBe(9);
    await until(() => sheet.querySelector("[data-decision-list]")?.getAttribute("data-decision-list") === "9");
    expect(sheet.querySelector("[data-done-section]")).toBeNull();
    expect([...sheet.querySelectorAll("button")].filter((button) => /dismiss/i.test(button.textContent ?? ""))).toEqual([]);
  } finally {
    restoreAtlasWorker();
  }
});

/* The Viewer publishes the same empty project for Legatus and the Overview.
   Exercise both screens and a response that has already left the server when
   the operator changes screens. The browser case exercises the live recorder. */
for (const screen of ["another project", "Legatus", "Overview", "switch to Legatus", "same project", "switch from Overview", "return to visible tab"] as const) {
  test(`an agent notice leaves the editor in place on ${screen}`, async () => {
    const { viewBus } = await import("@/hooks/viewPresenceBus");
    const start = screen === "same project" || screen === "switch to Legatus" ? LEDGER : ATLAS;
    const request: AttentionRequestV1 = {
      id: "attention_writing", requestedBy: { rootId: "root-fixture" }, origin: "root-agent",
      target: { kind: "conversation", path: LEDGER_BUILDER },
      frameAtCreation: { project: LEDGER, rect: { x: 0, y: 0, w: 0, h: 0 }, boardRevision: null },
      intent: "open", zoom: "inspect", reason: "The export is ready", state: "pending", delivery: "notice",
      createdAt: iso(0), stateChangedAt: iso(0), expiresAt: iso(-600), offeredTo: [], returnPoints: [], revision: 1,
    };
    const serve = globalThis.fetch;
    const release = Promise.withResolvers<void>();
    let raised = false;
    let waiting = false;
    const answers: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).startsWith("/api/attention/attention_writing")) answers.push(String(init?.body));
      if (!raised || !String(input).startsWith("/api/attention?deviceId=")) return serve(input, init);
      const response = Response.json({
        rootId: request.requestedBy.rootId, offer: null, live: [{ request, status: "none", returnAvailable: false }], records: null, expired: [],
      } satisfies DeviceAttentionView);
      waiting = true;
      await release.promise;
      return response;
    }) as typeof fetch;

    const host = await mountOn(start);
    if (screen === "Overview" || screen === "switch from Overview") {
      await click(host.querySelector("[data-rail-overview]"));
      await until(() => !!host.querySelector('[data-testid="overview-body"]'));
    }
    if (screen === "Legatus") await openNeedsYou(host);
    const raise = async () => {
      raised = true;
      dom.document.dispatchEvent(new dom.Event("visibilitychange"));
      await until(() => waiting);
    };
    if (screen.startsWith("switch")) {
      await raise();
      if (screen === "switch to Legatus") await openNeedsYou(host);
      else {
        await click(host.querySelector(`[data-rail-project="${ATLAS}"]`));
        await until(() => viewBus.getContext().project === ATLAS);
      }
    }

    const legatus = screen.endsWith("Legatus");
    const page = host.querySelector(legatus ? "[data-legatus-screen]" : screen === "Overview" ? '[data-testid="overview-body"]' : "[data-kanban-board]")!;
    expect(viewBus.getContext().project).toBe(legatus || screen === "Overview" ? null : start);
    const url = location.href;
    const editor = document.createElement("textarea");
    page.append(editor);
    editor.value = "Writing an answer";
    editor.focus();
    editor.setSelectionRange(3, 3);
    if (!waiting) await raise();
    expect(played.some(cue => cue.eventId === "attention:attention_writing")).toBe(false);
    const notice = () => played.find(cue => cue.eventId === "attention:attention_writing");
    if (screen === "return to visible tab") {
      Object.defineProperty(document, "visibilityState", { configurable: true, value: "hidden" });
      try {
        await act(async () => { release.resolve(); });
        expect(notice()).toBeUndefined();
      } finally { Reflect.deleteProperty(document, "visibilityState"); }
      await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
    } else await act(async () => { release.resolve(); });
    await until(() => !!notice());
    expect(notice()?.caption).toMatchObject({ what: "attention", evenSilent: true, target: request.target });
    expect(answers).toEqual([]);
    expect(location.href).toBe(url);
    expect(page.isConnected).toBe(true);
    expect(document.activeElement).toBe(editor);
    expect([editor.value, editor.selectionStart, editor.selectionEnd]).toEqual(["Writing an answer", 3, 3]);
  });
}

test("clicking an agent caption opens the named conversation in another project", async () => {
  const { pushSoundCaption, resetSoundCaptionsForTests } = await import("@/lib/audio/captions");
  // happy-dom fires hashchange for pushState. A real caption click gets no
  // second chance from the deep-link resolver after it writes its history entry.
  const ignoreSyntheticHash = (event: Event) => event.stopImmediatePropagation();
  window.addEventListener("hashchange", ignoreSyntheticHash);
  try {
    const host = await mountOn(ATLAS);
    const path = "/sessions/export-question.jsonl";
    laterFiles = [conversation(path, LEDGER, "Export formats", { ...idleTurn, pendingQuestion: workerQuestion(path, "Pick a format") })];
    await rescan();
    await until(() => !!host.querySelector("[data-attention-toast]"));
    await act(async () => pushSoundCaption({
      sound: "your-move", batch: 1,
      captions: [{ what: "attention", subject: "The export is ready", target: { kind: "conversation", path } }],
    }));
    expect(host.querySelector("[data-attention-toast]")?.textContent).toContain("Export formats");
    expect(host.querySelector("button[data-caption-what=attention]")?.textContent).toContain("The export is ready");
    await click(document.querySelector('button[data-sound-caption="your-move"]'));
    await until(() => !!host.querySelector(`[data-agent-window] [data-reader-path="${path}"]`));
  } finally {
    window.removeEventListener("hashchange", ignoreSyntheticHash);
    await act(async () => resetSoundCaptionsForTests());
  }
});

test("on the phone the notices button opens the agent's row and the row opens its conversation", async () => {
  phone = true;
  const { publishNotices, resetPhoneNoticesForTests } = await import("./attention/phoneNotices");
  const host = await mountOn(ATLAS);
  try {
    await act(async () => publishNotices([{
      id: "attention_writing", createdAt: iso(0), reason: "The export is ready",
      target: { kind: "conversation", path: LEDGER_BUILDER }, raisedBy: null, contextLabel: null,
    }]));
    await click(host.querySelector("[data-mobile2-open=notices]"));
    expect(document.querySelector("[data-mobile2-notice-row=attention_writing]")).not.toBeNull();
    await click(document.querySelector("[data-mobile2-notice-open=conversation]"));
    const id = FILES.find(file => file.path === LEDGER_BUILDER)!.conversationId;
    await until(() => !!host.querySelector(`[data-mobile2-screen="chat"][data-mobile2-conversation="${id}"]`));
  } finally { await act(async () => resetPhoneNoticesForTests()); }
});

for (const mobile of [false, true]) for (const scenario of ["loading", "pinned", "cancel", "retry"] as const) {
  test(`an explicit notice click resolves a missing row on ${mobile ? "phone" : "desktop"}: ${scenario}`, async () => {
    phone = mobile;
    const { pushSoundCaption, resetSoundCaptionsForTests } = await import("@/lib/audio/captions");
    const { publishNotices, resetPhoneNoticesForTests } = await import("./attention/phoneNotices");
    const serve = globalThis.fetch;
    const gate = Promise.withResolvers<void>();
    let pins = 0;
    let available = scenario === "loading";
    const target = { kind: "conversation", path: LEDGER_BUILDER } as const;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith("/api/files")) return serve(input, init);
      const pinned = new URL(String(input), location.href).searchParams.get("path") === target.path;
      if (pinned) pins++;
      if (scenario === "loading" || (pinned && scenario === "cancel")) await gate.promise;
      const response = await serve(input, init);
      if (available || (pinned && scenario !== "retry")) return response;
      const body = await response.json();
      return Response.json({ ...body, files: FILES.filter(file => file.path !== target.path) });
    }) as typeof fetch;
    const ignoreSyntheticHash = (event: Event) => event.stopImmediatePropagation();
    window.addEventListener("hashchange", ignoreSyntheticHash);
    const schedule = window.setTimeout;
    const deadlines: Array<() => void> = [];
    try {
      const host = await mountOn(ATLAS, scenario !== "loading");
      if (scenario === "retry") window.setTimeout = ((fn: TimerHandler, delay?: number, ...args: unknown[]) => {
        if (typeof fn === "function" && delay === 8_000) {
          deadlines.push(() => fn(...args));
          return 0;
        }
        return Reflect.apply(schedule, window, [fn, delay, ...args]);
      }) as typeof window.setTimeout;
      const reason = "The export is ready";
      if (mobile) {
        await act(async () => publishNotices([{ id: "request", reason, target, createdAt: iso(0), raisedBy: null, contextLabel: null }]));
        await click(host.querySelector("[data-mobile2-open=notices]"));
        await click(document.querySelector("[data-mobile2-notice-open=conversation]"));
      } else {
        await act(async () => pushSoundCaption({ sound: "your-move", batch: 1, captions: [{ what: "attention", subject: reason, target }] }));
        await click(host.querySelector("button[data-caption-what=attention]"));
      }
      const id = FILES.find(file => file.path === target.path)!.conversationId;
      const destination = () => host.querySelector(mobile
        ? `[data-mobile2-screen=chat][data-mobile2-conversation="${id}"]`
        : `[data-agent-window] [data-reader-path="${target.path}"]`);
      if (scenario !== "loading") await until(() => pins > 0);
      if (scenario === "cancel") {
        if (mobile) {
          await click(host.querySelector("[data-mobile2-open=projects]"));
          await click(document.querySelector('[data-mobile2-project="__overview__"]'));
        } else await click(host.querySelector("[data-rail-overview]"));
        await until(() => !!host.querySelector('[data-testid="overview-body"]'));
        available = true;
        await act(async () => { gate.resolve(); });
        await rescan();
        expect(destination()).toBeNull();
        expect(host.querySelector('[data-testid="overview-body"]')).not.toBeNull();
        return;
      }
      if (scenario === "retry") {
        await until(() => deadlines.length > 0);
        await act(async () => { deadlines.at(-1)!(); });
        expect(host.querySelector("[data-stale-focus-notice]")?.textContent).toContain(en("viewer.staleFocusEntry"));
        available = true;
        await click(host.querySelector("[data-stale-focus-retry]"));
      }
      await act(async () => { gate.resolve(); });
      await until(() => !!destination());
      expect(host.querySelector("[data-stale-focus-notice]")).toBeNull();
    } finally {
      gate.resolve();
      window.setTimeout = schedule;
      window.removeEventListener("hashchange", ignoreSyntheticHash);
      await act(async () => { resetPhoneNoticesForTests(); resetSoundCaptionsForTests(); });
    }
  });
}

for (const target of [
  { kind: "point", project: LEDGER, x: 30, y: 40 },
  { kind: "region", project: LEDGER, rect: { x: 30, y: 40, w: 200, h: 150 } },
  { kind: "draft", draftId: "draft-1" },
  { kind: "flowRound", flowId: "flow-1", round: 1 },
] as const) test(`a board ${target.kind} on the phone selects its project only on tap`, async () => {
  phone = true;
  const { publishNotices, resetPhoneNoticesForTests } = await import("./attention/phoneNotices");
  const host = await mountOn(ATLAS);
  try {
    await act(async () => publishNotices([{
      id: "point", reason: "Look at this group", createdAt: iso(0), raisedBy: null, contextLabel: null,
      target, ...("project" in target ? {} : { project: LEDGER }),
    }]));
    await click(host.querySelector("[data-mobile2-open=notices]"));
    expect(localStorage.getItem("llvProject")).toBe(ATLAS);
    await click(document.querySelector(`[data-mobile2-notice-open=${target.kind}]`));
    expect(localStorage.getItem("llvProject")).toBe(LEDGER);
    await until(() => !!host.querySelector(`[data-phone-card="${LEDGER_CARD}"]`));
  } finally { await act(async () => resetPhoneNoticesForTests()); }
});
