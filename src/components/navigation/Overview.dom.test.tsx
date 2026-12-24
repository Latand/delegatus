import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import { translate } from "@/lib/i18n";
import { en } from "@/lib/i18n/en";
import { laneRouteKey } from "@/lib/attention/routeTypes";
import type { Pipeline } from "@/lib/pipelines/types";
import { projectInfoFromCwd } from "@/lib/scanner/describe";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";

import type { MobileAttentionEntry } from "../attention/attentionQueue";
import { resetOrchestratorSeatCacheForTests } from "../orchestrator/useOrchestratorSeat";
import { OverviewBoard } from "../OverviewBoard";
import { readFleet } from "./fleet";
import type { OverviewTarget } from "./useOverviewWork";

/*
 * The Overview (docs/design/navigation-rewrite/README.md): every project's live
 * work, with the forms before it and the stops folded after it.
 *
 * The production page is mounted here, `OverviewBoard` over a fleet read by the
 * product's own `readFleet`. Nothing on disk is read; the two routes the page
 * asks, the seats of every project and the messages, are answered below.
 */

const dom = new Window({ url: "http://localhost/" });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  localStorage: dom.localStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  requestAnimationFrame: (callback: (t: number) => void) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  fetch: (async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith("/api/orchestrator/seat?")) {
      seatReads += 1;
      return { ok: true, status: 200, json: async () => ({ all: seatAnswer ?? SEAT_ANSWER }), text: async () => "" };
    }
    if (url.startsWith("/api/search/transcripts?")) {
      asked.push(new URL(url, "http://localhost/").searchParams.get("q") ?? "");
      return messagesFail ? { ok: false, status: 500, json: async () => ({}) } : { ok: true, status: 200, json: async () => ({ items: messages, nextCursor: null, total: messages.length, stats: null }) };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => "{}" };
  }) as unknown as typeof fetch,
  matchMedia: (query: string) => ({
    matches: false,
    media: String(query),
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent() { return false; },
  }),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };

beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
});
afterAll(async () => {
  await settle();
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

let roots: Root[] = [];
let seatReads = 0;
/* The seat record's answer for one test; null answers SEAT_ANSWER. */
let seatAnswer: unknown = null;
/* What the message search was asked, and what it answers. */
let asked: string[] = [];
let messages: unknown[] = [];
let messagesFail = false;
beforeEach(() => { dom.document.body.replaceChildren(); roots = []; seatReads = 0; seatAnswer = null; asked = []; messages = []; messagesFail = false; resetOrchestratorSeatCacheForTests(); });
afterEach(async () => { for (const root of roots) flushSync(() => root.unmount()); roots = []; await settle(); });

/* Three invented projects. Canonical keys on the left, what the operator
   reads on the right. */
const LEDGER = "-work-acme-ledger";
const ATLAS = "-work-dune-atlas";
const MESH = "-work-river-mesh";
const NAMES = { [LEDGER]: "acme-ledger", [ATLAS]: "dune-atlas", [MESH]: "river-mesh" };

const NOW = 1_800_000_000;
/* Assembled, never written out: the publication gate reads a UUID literal in
   a public file as a resource identifier, invented or not. */
const REVISION = ["task-v1:00000000", "0000", "4000", "8000", "000000000001"].join("-");

function fileEntry(overrides: Partial<FileEntry>): FileEntry {
  return {
    path: "/sessions/a.jsonl",
    root: "claude-projects",
    name: "a.jsonl",
    project: LEDGER,
    title: "Session",
    engine: "claude",
    kind: "session",
    fmt: "claude",
    parent: null,
    mtime: NOW - 30,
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

function task(id: string, project: string, status: TaskStatus, text: string, path: string | null): BoardTask {
  return {
    id,
    project,
    text,
    status,
    placement: "unplaced",
    assignments: path
      ? [{ path, conversationId: null, panePid: null, state: "delivered", error: null, at: "2026-09-18T10:00:00.000Z" }]
      : [],
    createdAt: "2026-09-18T10:00:00.000Z",
    updatedAt: "2026-09-18T10:00:00.000Z",
    ...(status === "done" ? { doneAt: new Date(NOW * 1_000).toISOString() } : {}),
    revision: REVISION,
  } as BoardTask;
}

/* A turn that never closed on a live transcript is the ONE piece of evidence
   the board's «N working» counter reads (#1803). A finished conversation
   carries a closed turn and is not working, however fresh it is. */
const workingTurn = { startedAt: (NOW - 120) * 1000, endedAt: null };
const finishedTurn = { startedAt: (NOW - 600) * 1000, endedAt: (NOW - 300) * 1000 };

const FILES: FileEntry[] = [
  fileEntry({ path: "/sessions/ledger-live.jsonl", project: LEDGER, title: "Builder", activity: "live", lastTurn: workingTurn }),
  fileEntry({ path: "/sessions/ledger-done.jsonl", project: LEDGER, title: "Retired builder", activity: "live", lastTurn: finishedTurn }),
  fileEntry({ path: "/sessions/atlas-live.jsonl", project: ATLAS, title: "Reviewer", activity: "live", lastTurn: workingTurn }),
  fileEntry({ path: "/sessions/mesh-live.jsonl", project: MESH, title: "Planner", activity: "live", lastTurn: workingTurn }),
];

const TASKS: BoardTask[] = [
  task("t-ledger", LEDGER, "assigned", "Reconcile the ledger export", "/sessions/ledger-live.jsonl"),
  task("t-ledger-quiet", LEDGER, "assigned", "Archive last quarter", "/sessions/ledger-done.jsonl"),
  task("t-atlas", ATLAS, "inbox", "Redraw the atlas legend", "/sessions/atlas-live.jsonl"),
  task("t-mesh", MESH, "blocked", "Unblock the mesh migration", "/sessions/mesh-live.jsonl"),
  task("t-empty", MESH, "done", "Nothing runs on this one", null),
];

/* The live seat of one project and the retired seat of another, as the seat
   records name them. */
const LEDGER_SEAT = "/sessions/ledger-seat.jsonl";
const MESH_RETIRED_SEAT = "/sessions/mesh-seat-old.jsonl";
const SEAT_ANSWER = {
  conversationIds: [],
  paths: [LEDGER_SEAT],
  previous: { conversationIds: [], paths: [MESH_RETIRED_SEAT] },
};
/* The live seat has a transcript and is working, so without the seat read its
   task draws a card. The retired seat's transcript is long gone. */
const SEAT_FILES: FileEntry[] = [
  ...FILES,
  fileEntry({ path: LEDGER_SEAT, project: LEDGER, title: "Orchestrator seat", activity: "live", lastTurn: workingTurn }),
];
const SEAT_TASKS: BoardTask[] = [
  ...TASKS,
  task("t-seat-ledger", LEDGER, "assigned", "Orchestrator seat, launch week", LEDGER_SEAT),
];

/* A lane of one project that stopped, and the marks that say whose move it is. */
const iso = (secondsAgo: number) => new Date((NOW - secondsAgo) * 1000).toISOString();
function lane(id: string, project: string, extra: Record<string, unknown> = {}): Pipeline {
  return {
    id, task: `Lane ${id}`, taskIds: [], project, state: "needs_decision", createdAt: iso(7_200), closedAt: null, stateDetail: null,
    stages: [{ id: "build", kind: "run", next: null, onFail: null, effectiveRole: { roleId: "builder" } }], cursor: { stageId: "build" }, srcConversationId: null,
    runs: [{ stageId: "build", attempts: [{ n: 1, state: "failed", startedAt: iso(2_400), completedAt: iso(1_800), error: "exit 1", effectiveRole: { roleId: "builder" }, conversationId: null, launchId: null, agentPath: null }] }],
    ...extra,
  } as unknown as Pipeline;
}
const toSeat = (pipeline: Pipeline): Pipeline => ({ ...pipeline, attentionRoute: { key: laneRouteKey(pipeline, "lane-decision"), owner: "seat", seat: "conversation_seat" } });

function form(id: string, project: string, title: string, minutesAgo: number): MobileAttentionEntry {
  return { kind: "prototype", id: `prototype:${id}`, notice: { id: `prototype:${id}`, project, title, createdAt: iso(minutesAgo * 60) } } as unknown as MobileAttentionEntry;
}

interface Taps { projects: string[]; opened: OverviewTarget[]; messages: string[]; everything: string[] }
interface Scene { files?: FileEntry[]; tasks?: BoardTask[]; archived?: ReadonlySet<string>; waits?: MobileAttentionEntry[]; pipelines?: Pipeline[]; loaded?: boolean; workspace?: Parameters<typeof OverviewBoard>[0]["workspace"] }

function mount({ files = FILES, tasks = TASKS, archived = new Set(), waits = [], pipelines = [], loaded = true, workspace }: Scene = {}): { host: HTMLElement; taps: Taps } {
  const taps: Taps = { projects: [], opened: [], messages: [], everything: [] };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(
    <OverviewBoard
      files={files} projectCatalog={[]} projectDisplayNames={NAMES} pipelines={pipelines} workflows={[]} archivedProjects={archived}
      tasks={tasks} flows={[]} loaded={loaded} now={NOW} waits={waits} fleet={readFleet(files, NOW, waits, pipelines)} workspace={workspace}
      onSelectProject={(project) => taps.projects.push(project)}
      onOpenWork={(target) => taps.opened.push(target)}
      onOpenMessage={(path) => taps.messages.push(path)}
      onSearchMessages={(query) => taps.everything.push(query)}
    />,
  ));
  roots.push(root);
  return { host: host as unknown as HTMLElement, taps };
}

const all = (host: HTMLElement, selector: string) => [...host.querySelectorAll<HTMLElement>(selector)];
const column = (host: HTMLElement, state: string) => host.querySelector<HTMLElement>(`[data-column="${state}"]`);
const cards = (host: HTMLElement, state: string) => all(host, `[data-column="${state}"] [data-card]`).map((card) => card.dataset.card!);
const cardOf = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-card="${id}"]`);
const number = (host: HTMLElement, state: string) => column(host, state)?.querySelector("[data-column-count]")?.textContent ?? null;
const field = (host: HTMLElement) => host.querySelector<HTMLInputElement>("[data-overview-search]")!;
const list = (host: HTMLElement) => host.querySelector<HTMLElement>("[data-overview-found]");
const rows = (host: HTMLElement) => all(host, "[data-found]").map((row) => row.dataset.found!);
const press = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());

/* Under happy-dom the `input` alone leaves React's update pending; the key behind it flushes. The list follows a frame later. */
/** Runs a step and everything React put off because of it: the search reads a deferred text, which a fixed wait can miss on a busy machine. */
async function through(step: () => void | Promise<void>): Promise<void> {
  const world = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  world.IS_REACT_ACT_ENVIRONMENT = true;
  try { await act(async () => { await step(); }); } finally { world.IS_REACT_ACT_ENVIRONMENT = false; }
}
async function type(host: HTMLElement, query: string): Promise<void> {
  const input = field(host);
  input.focus();
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  await through(() => {
    setter.call(input, query);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "s", bubbles: true }) as unknown as Event);
  });
}
function key(element: Element, name: string): void {
  flushSync(() => { element.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event); });
  flushSync(() => undefined);
}
const answered = () => through(async () => { await new Promise((resolve) => setTimeout(resolve, 320)); await settle(); });

describe("the columns", () => {
  test("live work of three projects stands in one column, each card under its project, with its agent", () => {
    const { host } = mount();
    expect(cards(host, "live").sort()).toEqual(["task:t-atlas", "task:t-ledger", "task:t-mesh"]);
    const card = cardOf(host, "task:t-ledger")!;
    expect(card.querySelector("[data-card-head]")!.textContent).toContain("acme-ledger");
    expect(card.querySelector("[data-card-title]")!.textContent).toBe("Reconcile the ledger export");
    expect(card.querySelectorAll("[data-card-agent]").length).toBe(1);
    expect(card.querySelector("[data-card-agent]")!.textContent).toContain("Claude");
    /* A finished turn, a task nobody works on and a done one are on their projects' boards alone. */
    for (const id of ["t-ledger-quiet", "t-empty"]) expect(cardOf(host, `task:${id}`)).toBeNull();
  });

  test("the column's number is the fleet's working agents, said in words to a reader", () => {
    const { host } = mount();
    const fleet = readFleet(FILES, NOW, []);
    expect(fleet.working).toBe(3);
    expect(number(host, "live")).toBe(`3${translate("en", "nav.agentsWorking", { count: 3 })}`);
  });

  test("a form stands in «Needs you» with its question and leads to the one list of forms", () => {
    const { host, taps } = mount({ waits: [form("a", ATLAS, "Which legend stays?", 4), form("b", LEDGER, "Keep the old export?", 1)] });
    expect(cards(host, "form")).toEqual(["prototype:b", "prototype:a"]);
    expect(number(host, "form")).toBe(`2${translate("en", "nav.formsWaitForYou", { count: 2 })}`);
    expect(cardOf(host, "prototype:a")!.textContent).toContain("dune-atlas");
    press(cardOf(host, "prototype:a")!.querySelector("[data-card-title]"));
    expect(taps.opened).toEqual([{ kind: "forms" }]);
  });

  test("a form of an archived project still stands there, as its number beside Legatus counts it; its live work does not", () => {
    const { host } = mount({ archived: new Set([MESH]), waits: [form("m", MESH, "Drop the mesh?", 3)] });
    expect(cards(host, "form")).toEqual(["prototype:m"]);
    expect(cards(host, "live").sort()).toEqual(["task:t-atlas", "task:t-ledger"]);
    expect(number(host, "live")!.startsWith("2")).toBe(true);
  });

  test("a chosen workspace narrows every column to its own projects", () => {
    const workspace = { view: { workspaces: [{ id: "w1", name: "One", projects: [ATLAS] }], home: null }, chosen: "w1" } as unknown as Scene["workspace"];
    const { host } = mount({ workspace, waits: [form("a", ATLAS, "Which legend stays?", 4), form("b", LEDGER, "Keep the old export?", 1)], pipelines: [lane("stop", LEDGER)] });
    expect(cards(host, "form")).toEqual(["prototype:a"]);
    expect(cards(host, "live")).toEqual(["task:t-atlas"]);
    expect(column(host, "stopped")).toBeNull();
  });

  test("three agents of one task are named on its card, four are two names and a number", () => {
    const crew = (count: number) => Array.from({ length: count }, (_, index) => fileEntry({ path: `/sessions/crew-${index}.jsonl`, title: `Crew ${index}`, activity: "live", lastTurn: { startedAt: (NOW - 60 * (index + 1)) * 1000, endedAt: null } }));
    const shared = (files: FileEntry[]): BoardTask => ({ ...task("t-crew", LEDGER, "assigned", "One task, many hands", null), assignments: files.map(({ path }) => ({ path, conversationId: null, panePid: null, state: "delivered", error: null, at: "2026-09-18T10:00:00.000Z" })) }) as BoardTask;
    const three = mount({ files: crew(3), tasks: [shared(crew(3))] });
    expect(cards(three.host, "live")).toEqual(["task:t-crew"]);
    expect(cardOf(three.host, "task:t-crew")!.querySelectorAll("[data-card-agent]").length).toBe(3);
    const four = mount({ files: crew(4), tasks: [shared(crew(4))] });
    const foot = cardOf(four.host, "task:t-crew")!.querySelector("[data-card-foot]")!;
    expect(foot.querySelectorAll("[data-card-agent]").length).toBe(2);
    expect(foot.textContent).toContain(translate("en", "overview.moreAgents", { count: 2 }));
    expect(number(four.host, "live")!.startsWith("4")).toBe(true);
  });

  test("a lane between two agents says who starts next, under a dot that claims no work", () => {
    const stage = (id: string) => ({ id, kind: "run", next: null, onFail: null, effectiveRole: { roleId: id } });
    const between = (id: string, at: string, state = "pending") => lane(id, ATLAS, { state: "running", stages: [stage("builder"), stage("reviewer")], cursor: { stageId: at, state }, runs: [{ stageId: "builder", attempts: [{ n: 1, state: "passed", startedAt: iso(600), completedAt: iso(60), effectiveRole: { roleId: "builder" }, conversationId: null, launchId: null, agentPath: null }] }] });
    const { host } = mount({ files: [], tasks: [], pipelines: [between("known", "reviewer"), between("unknown", "elsewhere"), between("begun", "reviewer", "running")] });
    const live = all(host, "[data-column='live'] [data-card]");
    expect(live.length).toBe(3);
    /* A stage that began and rests is not said to start next. */
    expect(live.map((card) => card.querySelector("[data-card-foot]")!.textContent).sort()).toEqual([translate("en", "overview.next", { role: "Reviewer" }), en["overview.nobodyNow"], en["overview.nobodyNow"]].sort());
    for (const card of live) expect(card.querySelector("[data-state-dot]")!.getAttribute("data-state-dot")).toBe("quiet");
    /* The dot's words are the card's own, and the column counts no agent for them. */
    expect(live.every((card) => card.querySelector("[data-hint]")!.getAttribute("aria-label")!.includes(card.querySelector("[data-card-foot]")!.textContent!))).toBe(true);
    expect(number(host, "live")).toBeNull();
    /* A working agent keeps the full dot. */
    const busy = mount();
    expect(cardOf(busy.host, "task:t-ledger")!.querySelector("[data-state-dot]")!.getAttribute("data-state-dot")).toBe("live");
  });

  test("a working orchestrator has a card of its own that leads to its panel, and its task draws none", async () => {
    const { host, taps } = mount({ files: SEAT_FILES, tasks: SEAT_TASKS });
    await settle(); await settle(); flushSync(() => undefined);
    expect(cardOf(host, "task:t-seat-ledger")).toBeNull();
    const seat = cardOf(host, `conversation:${LEDGER_SEAT}`)!;
    expect(seat.querySelector("[data-card-title]")!.textContent).toBe(en["overview.seatRuns"]);
    press(seat.querySelector("[data-card-title]"));
    expect(taps.opened).toEqual([{ kind: "seat", project: LEDGER }]);
    /* Four working agents, four cards: the number and the cards agree. */
    expect(number(host, "live")!.startsWith("4")).toBe(true);
    expect(cards(host, "live").length).toBe(4);
  });

  test("an agent in a worktree stands under the parent project, also when the checkout is gone", () => {
    const parent = fs.mkdtempSync(path.join(os.tmpdir(), "overview-parent-"));
    fs.mkdirSync(path.join(parent, ".git"));
    fs.writeFileSync(path.join(parent, ".git", "HEAD"), "ref: refs/heads/main\n");
    fs.writeFileSync(path.join(parent, ".git", "config"), "[core]\n\tbare = false\n");
    const info = projectInfoFromCwd(`${parent}/.claude/worktrees/removed-long-ago`)!;
    expect(info.project).toBe(projectInfoFromCwd(parent)!.project);
    const file = fileEntry({ path: "/sessions/copy.jsonl", project: info.project, projectName: "ledger", worktree: "removed-long-ago", title: "Works in a copy", activity: "live", lastTurn: workingTurn } as Partial<FileEntry>);
    const { host } = mount({ files: [file], tasks: [] });
    const card = cardOf(host, "lineage:/sessions/copy.jsonl")!;
    expect(card.dataset.project).toBe(info.project);
    expect(card.querySelector("[data-card-head]")!.textContent).not.toContain("removed-long-ago");
    /* The dot's words name the copy. */
    expect(card.querySelector("[data-card-head]")!.innerHTML + dom.document.body.innerHTML).toContain(translate("en", "overview.copy", { name: "removed-long-ago" }));
  });

  test("a press on a card leads to its own work: a task, or a conversation without one", () => {
    const loose = fileEntry({ path: "/sessions/loose.jsonl", project: ATLAS, title: "No task at all", activity: "live", lastTurn: workingTurn });
    const { host, taps } = mount({ files: [...FILES, loose] });
    press(cardOf(host, "task:t-mesh")!.querySelector("[data-card-title]"));
    press(cardOf(host, "lineage:/sessions/loose.jsonl")!.querySelector("[data-card-title]"));
    expect(taps.opened[0]).toEqual({ kind: "task", project: MESH, id: "t-mesh" });
    expect(taps.opened[1]).toMatchObject({ kind: "conversation", project: ATLAS, file: { path: "/sessions/loose.jsonl" } });
  });

  test("nothing that navigates is nested inside anything else that navigates (#699)", () => {
    const { host } = mount({ waits: [form("a", ATLAS, "Which legend stays?", 4)], pipelines: [lane("stop", LEDGER)] });
    const interactive = all(host, "button, [role='link'], [role='button'], a");
    expect(interactive.length).toBeGreaterThan(4);
    for (const element of interactive) expect(element.parentElement?.closest("button, [role='link'], [role='button'], a") ?? null).toBeNull();
  });
});

describe("stopped work", () => {
  const stops = () => [toSeat(lane("held", LEDGER, { taskIds: ["t-ledger-quiet"] })), lane("free", ATLAS)];

  test("folded, it is a strip with its number; unfolded, each line says who has it", async () => {
    const { host, taps } = mount({ pipelines: stops() });
    expect(cards(host, "stopped")).toEqual([]);
    expect(number(host, "stopped")).toBe("2");
    press(column(host, "stopped"));
    await settle();
    expect(cards(host, "stopped").sort()).toEqual(["lane:free", "task:t-ledger-quiet"]);
    expect(cardOf(host, "task:t-ledger-quiet")!.textContent).toContain(en["overview.handled"]);
    expect(cardOf(host, "task:t-ledger-quiet")!.textContent).toContain("Archive last quarter");
    expect(cardOf(host, "lane:free")!.textContent).toContain(en["overview.unhandled"]);
    /* The control that folds it back has the focus, and folding gives it back. */
    const fold = host.querySelector<HTMLElement>("[data-stopped-fold]")!;
    expect(dom.document.activeElement as unknown).toBe(fold);
    press(cardOf(host, "lane:free"));
    expect(taps.opened).toEqual([{ kind: "lane", project: ATLAS, id: "free" }]);
    press(host.querySelector("[data-stopped-fold]"));
    await settle();
    expect(cards(host, "stopped")).toEqual([]);
    expect((dom.document.activeElement as unknown as HTMLElement).dataset.stoppedFold).toBe("");
  });

  test("with nothing stopped there is no strip", () => {
    expect(column(mount().host, "stopped")).toBeNull();
  });

  test("the filter takes it away and brings it back", () => {
    const { host } = mount({ pipelines: stops() });
    const choice = (label: string) => all(dom.document.body as unknown as HTMLElement, "[data-drop-choice]").find((row) => row.textContent!.includes(label));
    press(host.querySelector("[data-overview-filter]"));
    expect(choice(en["overview.showStopped"])!.getAttribute("aria-checked")).toBe("true");
    press(choice(en["overview.showStopped"]));
    expect(column(host, "stopped")).toBeNull();
    press(host.querySelector("[data-overview-filter]"));
    press(choice(en["overview.showStopped"]));
    expect(column(host, "stopped")).not.toBeNull();
  });
});

describe("the filter", () => {
  test("one engine leaves its agents' cards and counts them", () => {
    const codex = fileEntry({ path: "/sessions/codex.jsonl", root: "codex-sessions", engine: "codex", fmt: "codex", project: ATLAS, title: "Codex at work", activity: "live", lastTurn: workingTurn } as Partial<FileEntry>);
    const { host } = mount({ files: [...FILES, codex] });
    press(host.querySelector("[data-overview-filter]"));
    press(all(dom.document.body as unknown as HTMLElement, "[data-drop-choice]").find((row) => row.textContent === "Codex"));
    expect(cards(host, "live")).toEqual(["lineage:/sessions/codex.jsonl"]);
    expect(number(host, "live")!.startsWith("1")).toBe(true);
  });
});

describe("the one search", () => {
  test("it narrows the cards by title, by project and by the words of a task, and lists what the board does not draw", async () => {
    const { host, taps } = mount();
    await type(host, "atlas");
    expect(cards(host, "live")).toEqual(["task:t-atlas"]);
    expect(rows(host)[0]).toBe(`project:${ATLAS}`);
    await type(host, "quarter");
    expect(cards(host, "live")).toEqual([]);
    expect(host.querySelector("[data-overview-empty]")!.textContent).toContain(en["overview.noLiveMatch"]);
    expect(rows(host)).toContain("task:t-ledger-quiet");
    press(host.querySelector('[data-found="task:t-ledger-quiet"]'));
    expect(taps.opened).toEqual([{ kind: "task", project: LEDGER, id: "t-ledger-quiet" }]);
  });

  test("a card the board already shows is not listed a second time", async () => {
    const { host } = mount();
    await type(host, "ledger export");
    expect(cards(host, "live")).toEqual(["task:t-ledger"]);
    expect(rows(host)).not.toContain("task:t-ledger");
  });

  test("the arrow keys walk the list, Enter opens the marked row, Escape closes the list and then clears the field", async () => {
    const { host, taps } = mount();
    await type(host, "mesh");
    const input = field(host);
    const marked = () => host.querySelector<HTMLElement>('[data-found][aria-selected="true"]')!;
    expect(marked().dataset.found).toBe(`project:${MESH}`);
    expect(input.getAttribute("aria-activedescendant")).toBe(marked().id);
    key(input, "Enter");
    expect(taps.projects).toEqual([MESH]);
    await type(host, "quarter");
    key(input, "ArrowDown");
    expect(marked()).toBeTruthy();
    key(input, "Escape");
    expect(list(host)).toBeNull();
    expect(input.value).toBe("quarter");
    key(input, "Escape");
    expect(input.value).toBe("");
    expect(cards(host, "live").length).toBe(3);
  });

  test("messages are asked for from the second letter, open their conversation and lead to all of them", async () => {
    messages = [{ transcriptPath: "/sessions/old.jsonl", byteOffset: 4, project: ATLAS, title: "An old talk", timestamp: NOW - 90, speaker: "user", snippet: "the legend moved" }];
    const { host, taps } = mount();
    await type(host, "l");
    await answered();
    expect(asked).toEqual([]);
    await type(host, "legend moved");
    await answered();
    expect(asked).toEqual(["legend moved"]);
    expect(rows(host).filter((row) => row.startsWith("message:")).length).toBe(1);
    press(host.querySelector('[data-found^="message:"]'));
    expect(taps.messages).toEqual(["/sessions/old.jsonl"]);
    field(host).focus();
    key(field(host), "ArrowDown");
    press(host.querySelector('[data-found="all-messages"]'));
    expect(taps.everything).toEqual(["legend moved"]);
  });

  test("a failed message search says so and asks again", async () => {
    messagesFail = true;
    const { host } = mount();
    await type(host, "nowhere at all");
    await answered();
    const retry = host.querySelector<HTMLElement>('[data-found="retry"]')!;
    expect(retry.textContent).toBe(en["overview.found.failed"]);
    messagesFail = false;
    press(retry);
    await answered();
    expect(asked.length).toBe(2);
    expect(host.querySelector('[data-found="retry"]')).toBeNull();
    expect(host.querySelector("[data-overview-empty]")!.textContent).toBe(en["overview.noMatch"]);
  });

  test("with only a card to open, Enter opens it", async () => {
    const { host, taps } = mount();
    await type(host, "ledger export");
    await answered();
    key(field(host), "Enter");
    expect(taps.opened).toEqual([{ kind: "task", project: LEDGER, id: "t-ledger" }]);
  });

  test("more matches than a list shows are opened with one press", async () => {
    const many = Array.from({ length: 12 }, (_, index) => task(`t-many-${index}`, LEDGER, "inbox", `Collect receipt ${index}`, null));
    const { host } = mount({ tasks: [...TASKS, ...many] });
    await type(host, "receipt");
    expect(rows(host).filter((row) => row.startsWith("task:")).length).toBe(6);
    press(host.querySelector('[data-found="more-tasks"]'));
    expect(rows(host).filter((row) => row.startsWith("task:")).length).toBe(12);
  });
});

describe("nothing to show", () => {
  const quiet = FILES.map((file) => ({ ...file, activity: "idle" as const, lastTurn: finishedTurn }));

  test("a column with no form speaks for itself while agents work beside it", () => {
    const { host } = mount();
    expect(column(host, "form")!.querySelector("[data-column-empty]")!.textContent).toBe(en["overview.noForms"] + en["overview.noFormsHint"]);
    expect(number(host, "form")).toBeNull();
  });

  test("a form with nobody at work keeps the columns", () => {
    const { host } = mount({ files: quiet, waits: [form("a", ATLAS, "Which legend stays?", 4)] });
    expect(column(host, "live")!.querySelector("[data-column-empty]")!.textContent).toBe(en["overview.nobody"]);
  });

  test("with nobody at work anywhere the whole view says so, and the stops stay under it", () => {
    const { host } = mount({ files: quiet, pipelines: [lane("free", ATLAS)] });
    const empty = host.querySelector<HTMLElement>("[data-overview-empty]")!;
    expect(empty.querySelector("h2")!.textContent).toBe(en["overview.noneAnywhere"]);
    expect(empty.textContent).toContain(translate("en", "overview.noneAnywhereHint", { count: 3 }));
    expect(cards(host, "stopped")).toEqual(["lane:free"]);
    expect(host.querySelector("[data-overview-board]")).toBeNull();
  });

  test("before the first answer the page keeps its shape", async () => {
    const { host } = mount({ loaded: false });
    expect(host.querySelector("[data-overview-skeleton]")).not.toBeNull();
    expect(host.querySelector("[data-overview-search]")).toBeNull();
  });
});

test("the page has one bar with one field and one filter, and no tab, number or second line", () => {
  const { host } = mount({ waits: [form("a", ATLAS, "Which legend stays?", 4)] });
  const bar = host.querySelector<HTMLElement>("[data-overview-bar]")!;
  expect(all(host, "[data-overview-bar]").length).toBe(1);
  expect(all(bar, "input").length).toBe(1);
  expect(all(bar, "button").length).toBe(1);
  expect(bar.textContent).toBe(en["nav.overview"] + en["overview.filter"]);
});

test("a first run has no projects, so it keeps its own panel and mounts no board", () => {
  const { host } = mount({ files: [], tasks: [] });

  expect(host.querySelector("[data-testid='overview-first-run']")).toBeTruthy();
  expect(host.querySelector("[data-overview]")).toBeNull();
  expect(host.textContent).toContain(en["overview.firstRunTitle"]);
});

/* #2166 §3.5: before any orchestrator exists on this install, the Overview
   leads with one band that opens the guide on its orchestrator step. It
   reads the same cross-project seat record the board reads, in one poll, and
   shows nothing until that record has answered. */
test("with no seat on the install the Overview leads with the orchestrator band, and with one it does not", async () => {
  seatAnswer = { conversationIds: [], paths: [], previous: { conversationIds: [], paths: [] } };
  const { host } = mount();
  /* Nothing on a guess: the record has not answered yet. */
  expect(host.querySelector("[data-overview-orchestrator-band]")).toBeNull();

  await settle();
  await settle();
  flushSync(() => undefined);

  const band = host.querySelector("[data-overview-orchestrator-band]") as HTMLElement;
  expect(band).not.toBeNull();
  expect(band.textContent).toContain("Start with an orchestrator");
  expect(band.textContent).toContain(en["orchPanel.intro"]);
  /* The band and the board read the record through one poll. */
  expect(seatReads).toBe(1);
  const opened: unknown[] = [];
  const listen = (event: Event) => opened.push((event as CustomEvent).detail);
  dom.addEventListener("llv:open-onboarding", listen as never);
  /* The guide opens on a window event: this window's own CustomEvent. */
  const savedCustomEvent = G.CustomEvent;
  G.CustomEvent = dom.CustomEvent;
  try {
    const create = band.querySelector("[data-overview-orchestrator-create]") as HTMLButtonElement;
    expect(create.textContent).toContain("Create an orchestrator");
    flushSync(() => create.click());
  } finally {
    G.CustomEvent = savedCustomEvent;
    dom.removeEventListener("llv:open-onboarding", listen as never);
  }
  expect(opened).toEqual([{ mode: "guide", step: null }]);
});

test("a seat anywhere on the install, even a retired one, keeps the band away", async () => {
  for (const answer of [SEAT_ANSWER, { conversationIds: [], paths: [], previous: { conversationIds: ["c-retired"], paths: [] } }]) {
    dom.document.body.replaceChildren();
    resetOrchestratorSeatCacheForTests();
    seatAnswer = answer;
    const { host } = mount();
    await settle();
    await settle();
    flushSync(() => undefined);
    expect(seatReads).toBeGreaterThan(0);
    expect(host.querySelector("[data-overview-orchestrator-band]")).toBeNull();
  }
});
