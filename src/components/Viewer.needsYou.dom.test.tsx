import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";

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
async function mountOn(project: string): Promise<HTMLElement> {
  dom.localStorage.setItem("llvProject", project);
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await until(() => Boolean(host.querySelector(phone ? "[data-phone-kanban] [data-phone-card]" : "[data-kanban-board] .card")));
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
/** Whether the board's convergence has seeded `path` as a root. */
const seeded = (path: string) => boardWrites.some((mutation) => mutation.kind === "reconcile-roots" && mutation.roots.includes(path));
/** The funnel beside the island's chip: the Overview's, since a project's bar holds it in its filter menu. */
const filterControl = (host: HTMLElement) => host.querySelector("[data-attention-filter]");
/** The rail's needs-you count for a project, 0 when its row shows none. */
const railNeeds = (host: HTMLElement, project: string) => Number(
  host.querySelector(`[data-rail-project="${project}"] [data-rail-needs]`)?.textContent ?? "0",
);
/** Press «Needs you» in the header: the Legatus screen, its column on «Needs you». */
async function openNeedsYou(host: HTMLElement): Promise<void> {
  await click(host.querySelector("[data-attention-count]"));
  await until(() => Boolean(host.querySelector("[data-legatus-screen] [data-legatus-column='']") && host.querySelector("[data-decision-list]")));
}
/** The Legatus column's tab count, 0 when the tab shows none. */
const tabCount = (root: Pick<ParentNode, "querySelector">) => Number(root.querySelector('[data-decision-tab="decisions"] [data-decision-tab-count]')?.textContent ?? "0");
/** The rail's Legatus row count. */
const railLegatus = (host: HTMLElement) => Number(host.querySelector("[data-rail-legatus] [data-rail-needs]")?.textContent ?? "0");
const waitRow = (root: ParentNode, kind: string) => root.querySelector(`[data-legatus-wait="${kind}"]`) as HTMLElement | null;
/** A stopped lane is a short card: its «Details» names the lane, and that name opens it. */
async function openStoppedLane(root: ParentNode): Promise<void> {
  await click(waitRow(root, "pipeline")!.querySelector("[data-wait-details]"));
  await click(waitRow(root, "pipeline")!.querySelector("[data-wait-open]"));
}
const card = (host: HTMLElement, id: string) => host.querySelector(`.card[data-id="${id}"]`) as HTMLElement | null;
/** Whether keyboard focus sits on the card: where «Next ›» and N land. */
const focused = (host: HTMLElement, id: string) => {
  const target = card(host, id);
  return target !== null && (dom.document.activeElement as unknown) === target;
};

test("desktop: a lane parked on a decision counts 1 on the island, in the tab title and in the column", async () => {
  const host = await mountOn(LEDGER);

  expect(islandCount(host)).toBe(1);
  expect(dom.document.title).toBe(`(1) ${PRODUCT_NAME}`);
  /* The same lane the column header and the card already mark. */
  expect(card(host, LEDGER_CARD)?.getAttribute("data-attention")).toBe("needs");
  expect(host.querySelector('.column[data-status="assigned"] .needs.num')?.getAttribute("data-count")).toBe("1");

  /* The rail reads the same grouping. */
  expect(railNeeds(host, LEDGER)).toBe(1);

  /* The press opens the Legatus column; the lane is not a form, so it is a
     short card after the forms: the reason over its project, with the lane's
     name under «Details», which opens its card. The tab and the rail's Legatus row say 1 too. */
  await openNeedsYou(host);
  expect(tabCount(host)).toBe(1);
  expect(railLegatus(host)).toBe(1);
  expect(host.querySelector("[data-rail-legatus]")!.getAttribute("aria-current")).toBe("page");
  const row = waitRow(host, "pipeline");
  expect(row).not.toBeNull();
  expect(row!.querySelector("[data-wait-reason]")!.textContent!.length).toBeGreaterThan(0);
  expect(row!.textContent).not.toContain("Reconcile the ledger export");
  expect(row!.textContent).toContain("acme-ledger");
  expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("1");
  await openStoppedLane(host);
  await until(() => focused(host, LEDGER_CARD));
  expect(card(host, LEDGER_CARD)!.classList.contains("flash")).toBe(true);
  /* The card's board replaced the Legatus screen. */
  expect(host.querySelector("[data-legatus-screen]")).toBeNull();
});

test("desktop: the column's own action takes a stopped lane off the list, the header, the tab and the rail at once, and Undo brings all of them back", async () => {
  const host = await mountOn(LEDGER);
  await openNeedsYou(host);
  const counts = () => [islandCount(host), tabCount(host), railLegatus(host), railNeeds(host, LEDGER), Number(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list"))];
  expect(counts()).toEqual([1, 1, 1, 1, 1]);
  await click(waitRow(host, "pipeline")!.querySelector("[data-wait-dismiss]"));
  expect(waitRow(host, "pipeline")).toBeNull();
  expect(counts()).toEqual([0, 0, 0, 0, 0]);
  expect(posted.at(-1)).toMatchObject({ target: { kind: "pipeline" }, undo: false, surface: "desktop" });
  await click(host.querySelector("[data-wait-undo]"));
  await until(() => waitRow(host, "pipeline") !== null);
  expect(counts()).toEqual([1, 1, 1, 1, 1]);
});

test("desktop: the header offers no Next; from another project's board «Needs you» opens the Legatus column with the lane under its own project, and its row switches", async () => {
  const host = await mountOn(ATLAS);
  /* The count is global, as the column behind it is. */
  expect(islandCount(host)).toBe(1);
  expect(host.querySelector("[data-attention-next]")).toBeNull();

  await openNeedsYou(host);
  expect(tabCount(host)).toBe(1);
  expect(waitRow(host, "pipeline")!.textContent).toContain("acme-ledger");
  await openStoppedLane(host);
  await until(() => focused(host, LEDGER_CARD));
  expect(dom.localStorage.getItem("llvProject")).toBe(LEDGER);
});

test("desktop: the rail's Legatus row opens the same screen from the Overview, and a project row leaves it", async () => {
  const host = await mountOn(LEDGER);
  await click(host.querySelector("[data-rail-overview]"));
  await until(() => Boolean(host.querySelector("[data-rail-overview][aria-current='page']")));
  await click(host.querySelector("[data-rail-legatus]"));
  await until(() => Boolean(host.querySelector("[data-legatus-screen='not-started']")));
  /* Overview is no longer the page; Legatus is. */
  expect(host.querySelector("[data-rail-overview]")!.getAttribute("aria-current")).toBeNull();
  expect(railLegatus(host)).toBe(1);
  /* No Legatus seat yet: the screen offers to start it and still lists what waits. */
  expect(host.querySelector("[data-legatus-start]")!.textContent).toBe(en("legatus.start"));
  await until(() => tabCount(host) === 1);
  expect(waitRow(host, "pipeline")).not.toBeNull();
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

test("desktop: the N key walks the same list and reaches the lane", async () => {
  const host = await mountOn(LEDGER);

  await press("n");
  await until(() => focused(host, LEDGER_CARD));
});

test("desktop: after a jump to the lane the board still seeds a conversation the next scan brings", async () => {
  const host = await mountOn(LEDGER);
  await openNeedsYou(host);
  await openStoppedLane(host);
  await until(() => focused(host, LEDGER_CARD));

  /* The lane's focus request stays behind once its card is revealed; it must
     not hold the board's membership in place. */
  const fresh = "/sessions/ledger-fresh.jsonl";
  laterFiles = [conversation(fresh, LEDGER, "Fresh look at the ledger totals")];
  await rescan();
  await until(() => seeded(fresh));
});

/** The funnel's own state, as the board reads it: one attribute on <main>. */
const filterOn = (host: HTMLElement) => host.querySelector("main")!.hasAttribute("data-needs-only");

/** The «Needs you» row of the bar's one filter menu on a project: the funnel, with its key F. */
async function needsRow(host: HTMLElement): Promise<HTMLButtonElement> {
  if (!host.querySelector("[data-bar-filter-menu]")) await click(host.querySelector("header.bar [data-bar-filter-toggle]"));
  return host.querySelector("[data-bar-filter-needs]") as HTMLButtonElement;
}

test("desktop: with only a lane waiting the bar's filter offers «Needs you», F presses it, and the lane's card stays lit while the quiet one is not", async () => {
  const host = await mountOn(LEDGER);
  expect(islandCount(host)).toBe(1);
  /* On a project the chip stands alone in the row: the funnel is the first row of the filter. */
  expect(filterControl(host)).toBeNull();
  expect(host.querySelector("header.bar [data-attention-count]")).not.toBeNull();
  const funnel = await needsRow(host);
  expect(funnel.disabled).toBe(false);
  expect(funnel.getAttribute("aria-checked")).toBe("false");
  expect(funnel.getAttribute("aria-keyshortcuts")).toBe("F");
  expect(filterOn(host)).toBe(false);

  await press("f");
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("true");
  expect(filterOn(host)).toBe(true);
  /* The attribute the stylesheet keys on: the lane's card carries it, the
     quiet card on the same board does not. */
  expect(card(host, LEDGER_CARD)?.getAttribute("data-attention")).toBe("needs");
  expect(card(host, QUIET_CARD)).not.toBeNull();
  expect(card(host, QUIET_CARD)!.hasAttribute("data-attention")).toBe(false);
  /* The filter's icon says the board is narrowed, in its mark and in its name. */
  const toggle = host.querySelector("header.bar [data-bar-filter-toggle]")!;
  expect(toggle.querySelector("[data-bar-filter-dot]")).not.toBeNull();
  expect(toggle.getAttribute("aria-label")).toBe(en("dash.filterOn"));

  await press("f");
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("false");
  expect(filterOn(host)).toBe(false);
  expect(toggle.querySelector("[data-bar-filter-dot]")).toBeNull();
  expect(toggle.getAttribute("aria-label")).toBe(en("dash.filter"));

  /* The row is a button too. */
  await click(await needsRow(host));
  expect(filterOn(host)).toBe(true);
});

test("desktop: a question in the operator's own session lights its own card under the filter and stays off «Needs you»", async () => {
  const host = await mountOn(LEDGER);
  await press("f");
  expect(filterOn(host)).toBe(true);
  const asking = "/sessions/ledger-asking.jsonl";
  laterFiles = [conversation(asking, LEDGER, "Planner of the ledger cutover", {
    activity: "idle", proc: null, lastTurn: { startedAt: (NOW - 900) * 1000, endedAt: (NOW - 600) * 1000 },
    pendingQuestion: { kind: "question", toolUseId: "tool-ledger", transcriptPath: asking, pid: 1, askedAt: iso(540), questions: [{ question: "Which cutover date?", header: "Cutover", multiSelect: false, options: [] }] },
  } as Partial<FileEntry>)];
  await rescan();
  const asks = () => [...host.querySelectorAll(".card")].find((node) => (node.textContent ?? "").includes("Planner of the ledger cutover"));
  await until(() => asks()?.getAttribute("data-attention") === "needs");
  /* The operator is already in that conversation: its card says so, and the
     button keeps counting only the lane (docs/design/legatus/build-plan.md, slice 1). */
  expect(islandCount(host)).toBe(1);
  /* The state survives the re-render the scan caused. */
  expect(filterOn(host)).toBe(true);
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("true");
});

test("desktop: on a board where nothing waits the «Needs you» row is inert and F sets nothing, though another project's lane waits", async () => {
  const host = await mountOn(ATLAS);
  /* The count is global; the board's queue is not. */
  expect(islandCount(host)).toBe(1);
  expect((await needsRow(host)).disabled).toBe(true);
  await press("f");
  expect((await needsRow(host)).disabled).toBe(true);
  expect((await needsRow(host)).getAttribute("aria-checked")).toBe("false");
  expect(filterOn(host)).toBe(false);
});

test("desktop: the Overview offers the filter for any project's lane", async () => {
  dom.localStorage.setItem("llvProject", "__overview__");
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  await until(() => filterControl(host as unknown as HTMLElement) !== null);
  await press("f");
  expect(filterOn(host as unknown as HTMLElement)).toBe(true);
});

/* Dismiss is a row of the card's ⋯ (docs/design/calm-task-cards-build.md §2.2). */
async function dismissOnCard(host: HTMLElement): Promise<void> {
  await click(host.querySelector(`[data-menu="${LEDGER_CARD}"]`));
  await click(dom.document.querySelector('.menu [data-cm-item="dismissFlag"]') as unknown as HTMLElement | null);
}

test("desktop: once the last waiting item is dismissed the filter turns itself off", async () => {
  const host = await mountOn(LEDGER);
  await press("f");
  expect(filterOn(host)).toBe(true);

  await dismissOnCard(host);
  await until(() => islandCount(host) === 0);
  expect((await needsRow(host)).disabled).toBe(true);
  expect(filterOn(host)).toBe(false);
});

test("desktop: a lane dismissed on its card leaves the island's count with the column's", async () => {
  const host = await mountOn(LEDGER);
  expect(islandCount(host)).toBe(1);

  await dismissOnCard(host);
  await until(() => islandCount(host) === 0);
  expect(posted).toHaveLength(1);
  expect(dom.document.title).toBe(PRODUCT_NAME);
  expect(railNeeds(host, LEDGER)).toBe(0);
});

test("desktop: a lane already dismissed for this decision counts 0", async () => {
  laneDismissed = true;
  const host = await mountOn(LEDGER);
  expect(islandCount(host)).toBe(0);
  expect(dom.document.title).toBe(PRODUCT_NAME);
});

test("phone: the ⚠ badge counts the same lane, and 0 once it is dismissed", async () => {
  phone = true;
  const host = await mountOn(LEDGER);
  expect(phoneBadge(host)).toBe(1);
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

test("phone: the ⚠ sheet's funnel dims the cards that do not wait, and the lane's shell stays lit", async () => {
  phone = true;
  const host = await mountOn(LEDGER);
  const shells = () => [...host.querySelectorAll("[data-phone-card-shell]")] as HTMLElement[];
  expect(shells().length).toBeGreaterThanOrEqual(2);
  expect(filterOn(host)).toBe(false);

  await click(host.querySelector("[data-mobile2-attention-count]")!.closest("button") ?? host.querySelector("[data-mobile2-attention-count]"));
  await until(() => Boolean(dom.document.querySelector("[data-mobile2-sheet='attention']")));
  const funnel = dom.document.querySelector("[data-mobile2-sheet='attention'] [data-attention-filter]") as HTMLElement | null;
  expect(funnel).not.toBeNull();
  expect(funnel!.getAttribute("aria-pressed")).toBe("false");
  expect(funnel!.getAttribute("aria-label")).toBe(en("attention.filterOnTouch"));

  await click(funnel);
  const pressed = dom.document.querySelector("[data-mobile2-sheet='attention'] [data-attention-filter]") as unknown as HTMLElement;
  expect(pressed.getAttribute("aria-pressed")).toBe("true");
  expect(filterOn(host)).toBe(true);
  /* The sheet stays open: the pressed funnel is what shows it took. */
  expect(dom.document.querySelector("[data-mobile2-sheet='attention']")).not.toBeNull();

  const lit = shells().filter((shell) => shell.getAttribute("data-attention") === "needs");
  const quiet = shells().filter((shell) => !shell.hasAttribute("data-attention"));
  expect(lit).toHaveLength(1);
  expect(lit[0]!.textContent).toContain("Reconcile the ledger export");
  expect(quiet.length).toBeGreaterThanOrEqual(1);
  expect(quiet.some((shell) => (shell.textContent ?? "").includes("Tidy the ledger glossary"))).toBe(true);

  await click(pressed);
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

    /* A seatless project's worker question still counts, with its «Dismiss». */
    const builder = "/sessions/ledger-stage.jsonl";
    laterFiles = [conversation(builder, LEDGER, "Builder of the ledger totals", { ...idleTurn, durableLineage: { ...workerLineage, parentConversationId: null }, pendingQuestion: workerQuestion(builder, "Rounding") })];
    await rescan();
    await until(() => islandCount(host) === 10);
    expect(tabCount(host)).toBe(10);
    await until(() => waitRow(host, "conversation") !== null);
    expect(waitRow(host, "conversation")!.textContent).toContain("Rounding?");
    expect(host.querySelector("[data-decision-list]")!.getAttribute("data-decision-list")).toBe("10");
    expect(dom.document.title).toBe(`(10) ${PRODUCT_NAME}`);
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
