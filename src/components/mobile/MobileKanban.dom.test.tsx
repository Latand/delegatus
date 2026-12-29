import { afterAll, afterEach, beforeAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { ComponentProps } from "react";
import type { Root } from "react-dom/client";

import { setLocale, translate } from "@/lib/i18n";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask, TaskStatus } from "@/lib/tasks/types";
import type { FileEntry } from "@/lib/types";
import type { SchemeLayout } from "@/components/scheme/layout";
import type { PatchBody, PatchResult, TaskMutationPorts } from "@/components/kanban/useTaskMutations";

import { createMobileNav, MobileNavContext, type MobileNav } from "./mobileNav";
import { fakeHistory } from "./mobileNavTestHistory";
import { receipts, useReceipt } from "./MobileReceipt";
import { resetTaskIconLoaderForTests } from "@/components/tasks/taskIconLoader";
import { attentionKey } from "./phoneKanbanModel";
import { firstScreenCards, resetPhoneColumnFillForTests } from "./phoneColumnFill";
import { readPlace, resetPhoneKanbanPlaces, writePlace } from "./phoneKanbanPlace";
import { LONG_PRESS_MS } from "./swipeIntent";
import { CARD_LIFT_MS } from "./phoneCardLift";
import { timelineStorageKey } from "@/components/kanban/boardTimelineStore";

/*
 * The phone's status columns (#2072 slice 4), mounted over the real band
 * projection and the desktop's model. happy-dom lays nothing out, so what the
 * pager's snap and the cards' geometry look like is the browser driver's
 * (`issue1671Evidence.browser.test.tsx`); this suite holds the contract:
 *
 *   - four column tabs in the desktop's order beside Timeline, each with the column's count, a
 *     ●working mark and a ⚠needs-you mark, opening on Assigned;
 *   - a tab tap moves the column and writes no history entry;
 *   - what needs the operator is first in its column;
 *   - a long-press opens the card's sheet; Move to moves the card at once,
 *     answers with a receipt whose Undo moves it back, and a refused write puts
 *     it back and says why;
 *   - an empty column says so in the desktop's words and points to the
 *     nearest column with work; Done opens twenty cards at a time;
 *   - a card opens its task, a row no task owns opens its conversation;
 *   - coming back to the board lands on the column and offset it left.
 */

const NOW = 1_800_000_000;
const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
Object.defineProperty(dom.HTMLElement.prototype, "scrollIntoView", { configurable: true, writable: true, value: () => {} });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element,
  HTMLInputElement: dom.HTMLInputElement, HTMLSelectElement: dom.HTMLSelectElement,
  Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent, PointerEvent: dom.PointerEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
};
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { MobileKanban } = await import("./MobileKanban");
beforeAll(() => {
  setLocale("en");
});
afterAll(async () => {
  await new Promise((r) => setTimeout(r, 0));
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
});

let roots: Root[] = [];
beforeEach(() => {
  dom.document.body.replaceChildren();
  dom.sessionStorage.clear();
  dom.localStorage.removeItem(timelineStorageKey("fixture"));
  resetPhoneKanbanPlaces();
  resetPhoneColumnFillForTests("fixture");
  roots = [];
  receipts.dismiss();
});
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots = [];
  receipts.dismiss();
});

const en = (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => translate("en", key, params);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function file(index: number, extra: Partial<FileEntry> = {}): FileEntry {
  return {
    path: `/fixture/conversation-${index}.jsonl`, conversationId: `conversation_fixture_${index}`, title: `Conversation ${index}`,
    project: "fixture", root: "claude-projects", kind: "session", fmt: "claude", engine: "claude", mtime: NOW - 600, size: 100,
    activity: "idle", proc: null, pid: null, parent: null, model: "opus", pendingQuestion: null, waitingInput: null, name: `conversation-${index}`,
    ...extra,
  } as FileEntry;
}
const working = (index: number) => file(index, { activity: "live", lastTurn: { startedAt: (NOW - 120) * 1000, endedAt: null }, lastAgentWorkAt: (NOW - 30) * 1000 } as Partial<FileEntry>);
const asking = (index: number) => file(index, {
  pendingQuestion: { kind: "question", toolUseId: `tool-${index}`, transcriptPath: `/fixture/conversation-${index}.jsonl`, pid: 1, askedAt: new Date((NOW - 540) * 1000).toISOString(), questions: [{ question: "Which unit file stays?", header: "Unit", multiSelect: false, options: [] }] },
} as Partial<FileEntry>);

function task(id: string, status: TaskStatus, paths: readonly string[] = [], text = `Task ${id}`): BoardTask {
  /* Done fixtures stay inside retention relative to the same clock as the board. */
  const at = new Date((NOW - 600) * 1_000).toISOString();
  return {
    id, project: "fixture", text, status, placement: "unplaced", revision: `r-${id}-1`,
    assignments: paths.map((path) => ({ path, conversationId: `conversation_fixture_${path.match(/(\d+)/)![1]}`, panePid: null, state: "delivered", error: null, at })),
    createdAt: at, updatedAt: at,
    ...(status === "done" ? { doneAt: new Date(NOW * 1000).toISOString() } : {}),
  } as BoardTask;
}

function layout(files: readonly FileEntry[]): SchemeLayout {
  const nodes = files.map((entry, index) => ({ file: entry, x: index * 648, y: 100, w: 600, h: 680, isRoot: true, tasks: [], under: [], lineageOrderKey: String(index).padStart(5, "0") }));
  return {
    nodes, groups: [], stacks: [], decks: [], drafts: [], slots: [], regionTasks: [], edges: [], links: [], loops: [],
    byPath: new Map(nodes.map((node) => [node.file.path, node])), width: files.length * 648, height: 880,
  } as unknown as SchemeLayout;
}

function fakeNav(): { nav: MobileNav; pushes: () => number } {
  const history = fakeHistory("http://localhost/#p=fixture");
  return { nav: createMobileNav(history.host), pushes: history.pushes };
}

/** The flow receipt the shell draws between the body and the dock. */
function Receipt() {
  const receipt = useReceipt();
  return receipt ? <div data-test-receipt="">{receipt.text}{receipt.inverse ? <button type="button" data-test-undo="" onClick={() => receipts.undo()}>undo</button> : null}</div> : null;
}

interface Opened { tasks: string[]; conversations: string[]; pipelines: string[]; shown: string[][] }

function mount(input: { onFirstScreen?: () => void; files: FileEntry[]; tasks: BoardTask[]; project?: string; pipelines?: Pipeline[]; attention?: string[]; ports?: TaskMutationPorts; onHiddenCount?: (count: number) => void; nav?: MobileNav; onNewTask?: () => void; onTellOrchestrator?: () => void; rowActions?: ComponentProps<typeof MobileKanban>["rowActions"] }) {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  const opened: Opened = { tasks: [], conversations: [], pipelines: [], shown: [] };
  const { nav, pushes } = input.nav ? { nav: input.nav, pushes: () => 0 } : fakeNav();
  const render = (tasks: BoardTask[], project = input.project ?? "fixture") => flushSync(() => root.render(
    <MobileNavContext.Provider value={nav}>
      <MobileKanban
        onFirstScreen={tasks === input.tasks ? input.onFirstScreen : undefined}
        layout={layout(input.files)}
        project={project}
        groups={[]}
        manual={[]}
        files={input.files}
        flows={[]}
        pipelines={input.pipelines ?? []}
        tasks={[]}
        allTasks={tasks}
        drafts={[]}
        now={NOW}
        seatRefs={null}
        attention={input.attention ?? []}
        mutationPorts={input.ports}
        onOpenTask={(entry) => opened.tasks.push(entry.id)}
        onOpenConversation={(entry) => opened.conversations.push(entry.path)}
        onOpenPipeline={(entry) => opened.pipelines.push(entry.id)}
        onShown={(paths) => opened.shown.push([...paths])}
        onHiddenCount={input.onHiddenCount}
        onNewTask={input.onNewTask}
        onTellOrchestrator={input.onTellOrchestrator}
        rowActions={input.rowActions}
      />
      <Receipt />
    </MobileNavContext.Provider>,
  ));
  render(input.tasks);
  return { host: host as unknown as HTMLElement, nav, pushes, opened, render };
}

const q = (host: HTMLElement, selector: string) => host.querySelector(selector) as unknown as HTMLElement | null;
const qa = (host: HTMLElement, selector: string) => Array.from(host.querySelectorAll(selector)) as unknown as HTMLElement[];
const click = (element: HTMLElement | null) => {
  if (!element) throw new Error("nothing to click");
  flushSync(() => element.click());
};
const cardsIn = (host: HTMLElement, status: TaskStatus) => qa(host, `[data-phone-kanban-column="${status}"] [data-phone-card]`).map((card) => card.getAttribute("data-phone-card"));

test("phone remote agents stay on their own project while another board loads or fails", async () => {
  const first = `repo-${"a".repeat(32)}`;
  const second = `repo-${"b".repeat(32)}`;
  const row = (project: string) => ({ k: `a:${(project === first ? "1" : "2").repeat(16)}`, p: project, t: "claude agent", e: "claude", m: "model", st: "working", at: Date.now(), peer: "Machine B", asOf: Date.now(), stale: false });
  const originalFetch = globalThis.fetch;
  let failSecond: (() => void) | undefined;
  globalThis.fetch = (async (input) => {
    const project = new URL(String(input), "http://localhost").searchParams.get("project");
    if (project === first) return Response.json({ agents: [row(first), row(second)] });
    if (project === second) return new Promise<Response>((resolve) => { failSecond = () => resolve(new Response(null, { status: 503 })); });
    throw new Error(`Unexpected agent request for ${project}`);
  }) as typeof fetch;
  try {
    const { host, render } = mount({ files: [], tasks: [], project: first });
    await sleep(5);
    expect(qa(host, "[data-remote-agent]")).toHaveLength(1);
    render([], "dir-local");
    expect(qa(host, "[data-remote-agents]")).toHaveLength(0);
    render([], first);
    expect(qa(host, "[data-remote-agent]")).toHaveLength(1);
    render([], second);
    expect(qa(host, "[data-remote-agents]")).toHaveLength(0);
    expect(failSecond).toBeDefined();
    failSecond!();
    await sleep(5);
    expect(qa(host, "[data-remote-agents]")).toHaveLength(0);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

async function longPress(element: HTMLElement) {
  const init = { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", clientX: 40, clientY: 40, button: 0 };
  flushSync(() => { element.dispatchEvent(new dom.PointerEvent("pointerdown", init) as unknown as Event); });
  await sleep(LONG_PRESS_MS + 60);
  flushSync(() => { element.dispatchEvent(new dom.PointerEvent("pointerup", init) as unknown as Event); });
}

function board() {
  const files = [working(1), file(2), asking(3), file(4), working(5)];
  const tasks = [
    task("a1", "assigned", [files[0]!.path], "Restore /favicon.ico with the Delegatus emblem"),
    task("a2", "assigned", [files[1]!.path]),
    task("i1", "inbox", [files[2]!.path], "Retire the systemd install path"),
    task("i2", "inbox"),
    task("d1", "done", [files[3]!.path]),
  ];
  return { files, tasks };
}

test("column tabs retain their counts and marks beside Timeline, opening on Assigned", () => {
  const { files, tasks } = board();
  const { host } = mount({ files, tasks, attention: [attentionKey.conversation(files[2]!.path)] });
  const tabs = qa(host, "[role=tab]");
  expect(tabs.map((tab) => tab.getAttribute("data-phone-kanban-tab"))).toEqual(["inbox", "assigned", "blocked", "done", "timeline"]);
  expect(tabs.map((tab) => q(tab, "[data-phone-tab-label]")!.textContent)).toEqual(["Inbox", "In progress", "Waiting", "Done", "Timeline"]);
  const count = (status: string, mark: string) => q(host, `[data-phone-kanban-tab="${status}"] [${mark}]`)?.getAttribute(mark) ?? null;
  expect([count("inbox", "data-phone-tab-count"), count("assigned", "data-phone-tab-count"), count("blocked", "data-phone-tab-count"), count("done", "data-phone-tab-count")]).toEqual(["2", "2", "0", "1"]);
  expect(count("assigned", "data-phone-tab-working")).toBe("1");
  /* The loose working conversation is drawn in Inbox, so Inbox counts it. */
  expect(count("inbox", "data-phone-tab-working")).toBe("1");
  expect(count("inbox", "data-phone-tab-needs")).toBe("1");
  expect(count("assigned", "data-phone-tab-needs")).toBeNull();
  expect(q(host, "[data-phone-kanban-tab=assigned]")!.getAttribute("aria-selected")).toBe("true");
  expect(q(host, "[data-phone-kanban-tab=assigned]")!.getAttribute("aria-label")).toBe(`In progress, ${en("mobile2.kanban.tasks", { count: 2 })}, ${en("kanban.columnWorking", { count: 1 })}`);
  /* The needs-you card is first in Inbox, with its badge and its ask. */
  expect(cardsIn(host, "inbox")[0]).toBe("task:i1");
  const first = q(host, '[data-phone-card="task:i1"]')!;
  expect(first.getAttribute("data-edge")).toBe("warning");
  expect(q(first, "[data-phone-card-badge]")!.textContent).toBe(en("mobile2.board.badgeQuestion"));
  expect(q(first, "[data-phone-card-ask]")!.textContent).toContain("Which unit file stays?");
  /* Working appears once in the motion line; one agent that is working adds no second count word. */
  const workingCard = q(host, '[data-phone-card="task:a1"]')!;
  expect(q(workingCard, '[data-motion="working"]')!.textContent).toContain(en("kanban.motion.workingN", { count: 1 }));
  const agentsLine = q(workingCard, "[data-phone-card-agents]")!;
  expect(agentsLine.textContent).not.toContain(en("mobile2.kanban.agents", { count: 1 }));
  expect(agentsLine.textContent).not.toContain(en("mobile2.kanban.working", { count: 1 }));
  expect(q(workingCard, "[data-foot-working]")).toBeNull();
  expect(q(host, '[data-phone-card="task:i2"] [data-phone-card-agents]')!.textContent).toContain(en("mobile2.kanban.noAgents"));
  /* The loose working conversation is under Not on a task. */
  expect(q(host, "[data-phone-kanban-unlinked]")!.textContent).toBe(en("kanban.notOnTask", { count: 1 }));
  expect(q(host, `[data-phone-card="lineage:${files[4]!.conversationId}"]`)!.textContent).toContain(en("mobile2.kanban.notOnTask"));
});

test("a cold board draws the open column's first screen at once, then the rest under it and the other columns, with whole counts from the first frame", async () => {
  resetPhoneColumnFillForTests();
  const many = Array.from({ length: 40 }, (_, index) => task(`a${index}`, "assigned"));
  const others = [...Array.from({ length: 3 }, (_, index) => task(`i${index}`, "inbox")), task("w", "blocked")];
  const { host, render } = mount({ files: [], tasks: [...many, ...others] });
  const drawn = (status: TaskStatus) => [...host.querySelectorAll(`[data-phone-kanban-column="${status}"] [data-phone-card]`)];
  const first = drawn("assigned");
  expect(first).toHaveLength(firstScreenCards(844));
  expect(host.querySelector('[data-phone-kanban-tab="assigned"] [data-phone-tab-count]')!.getAttribute("data-phone-tab-count")).toBe("40");
  expect(host.querySelector('[data-phone-kanban-tab="inbox"] [data-phone-tab-count]')!.getAttribute("data-phone-tab-count")).toBe("3");
  // A column still to be drawn says it is loading; an empty one says it is empty.
  expect(drawn("inbox")).toHaveLength(0);
  expect(host.querySelector('[data-phone-kanban-waiting="inbox"][aria-busy="true"]')).not.toBeNull();
  expect(host.querySelector('[data-phone-kanban-empty="done"]')).not.toBeNull();
  for (let turn = 0; turn < 100 && host.querySelector("[data-phone-kanban-waiting]"); turn++) await sleep(20);
  expect(host.querySelector("[data-phone-kanban-waiting]")).toBeNull();
  expect(drawn("assigned")).toHaveLength(40);
  // The first cards are the same elements in the same places: nothing on screen moved.
  expect(drawn("assigned").slice(0, first.length).every((card, index) => card === first[index])).toBe(true);
  expect(drawn("inbox")).toHaveLength(3);
  expect(drawn("blocked")).toHaveLength(1);
  // The same board, opened again in this document, is whole in one frame. The last step is the empty Done column, which leaves no mark.
  for (let turn = 0; turn < 50; turn++) {
    await sleep(20);
    render([...many, ...others], "elsewhere");
    render([...many, ...others]);
    if (drawn("assigned").length === 40) break;
    await sleep(200);
  }
  expect(drawn("assigned")).toHaveLength(40);
});

/** Until the board has drawn every column. */
async function wholeBoard(host: HTMLElement) {
  for (let turn = 0; turn < 200 && host.querySelector("[data-phone-kanban-waiting]"); turn++) await sleep(20);
  expect(host.querySelector("[data-phone-kanban-waiting]")).toBeNull();
}
const columnTasks = (...columns: [TaskStatus, number][]) => columns.flatMap(([status, count]) => Array.from({ length: count }, (_, index) => task(`${status}${index}`, status)));

test("the first saved screen keeps its scroll and card through expansion and a full replacement", async () => {
  resetPhoneColumnFillForTests();
  const saved = columnTasks(["assigned", 24], ["inbox", 5]);
  let painted!: () => void;
  const frame = new Promise<void>(resolve => { painted = resolve; });
  const { host, render, opened } = mount({ files: [], tasks: saved.slice(0, 12), onFirstScreen: painted });
  const page = q(host, '[data-phone-kanban-column="assigned"]')!;
  const card = q(page, "[data-phone-card]")!;
  const key = card.getAttribute("data-phone-card")!;
  expect(q(host, "[data-phone-tab-count]")).toBeNull();
  expect(q(host, "[data-phone-kanban-empty]")).toBeNull();
  page.scrollTop = 120;
  page.dispatchEvent(new dom.Event("scroll") as unknown as Event);
  click(card);
  expect(readPlace("fixture").offsets.assigned).toBe(120);
  await frame;
  render(saved);
  await wholeBoard(host);
  expect(cardsIn(host, "assigned")).toHaveLength(24);
  expect(cardsIn(host, "inbox")).toHaveLength(5);
  const fresh = [...saved.slice(0, 22), task("assigned22", "blocked"), task("new", "inbox")];
  render(fresh);
  expect(q(page, `[data-phone-card="${key}"]`)).toBe(card);
  expect(page.scrollTop).toBe(120);
  expect(opened.tasks).toEqual([key.slice("task:".length)]);
  // A column that was empty leaves no mark while it waits for its step, so its first card can still be owed one.
  await wholeBoard(host);
  for (const status of ["assigned", "inbox", "blocked", "done"] as const) {
    expect(cardsIn(host, status).sort()).toEqual(fresh.filter(entry => entry.status === status).map(entry => `task:${entry.id}`).sort());
  }
});

test("a column left before the board is whole keeps the cards it has drawn", async () => {
  resetPhoneColumnFillForTests();
  const { host } = mount({ files: [], tasks: columnTasks(["inbox", 20], ["assigned", 40], ["blocked", 20]) });
  const drawn = (status: TaskStatus) => qa(host, `[data-phone-kanban-column="${status}"] [data-phone-card]`);
  const left = drawn("assigned");
  expect(left).toHaveLength(firstScreenCards(844));
  click(q(host, '[data-phone-kanban-tab="blocked"]'));
  expect(q(host, '[data-phone-kanban-waiting="assigned"]')).toBeNull();
  expect(drawn("assigned").length).toBeGreaterThanOrEqual(left.length);
  expect(drawn("assigned").slice(0, left.length).every((card, index) => card === left[index])).toBe(true);
  // The column just opened draws its first screen at once.
  expect(drawn("blocked").length).toBeGreaterThanOrEqual(firstScreenCards(844));
  for (let turn = 0; turn < 200 && drawn("assigned").length < 40; turn++) await sleep(20);
  await wholeBoard(host);
  expect(drawn("assigned")).toHaveLength(40);
  expect(drawn("assigned").slice(0, left.length).every((card, index) => card === left[index])).toBe(true);
});

test("a closed column keeps its saved offset through the scroll its placeholders cut short, and stands at it once whole", async () => {
  resetPhoneColumnFillForTests();
  writePlace("fixture", { offsets: { inbox: 900, blocked: 1500 } });
  const { host } = mount({ files: [], tasks: columnTasks(["inbox", 40], ["assigned", 40], ["blocked", 40]) });
  const page = (status: TaskStatus) => q(host, `[data-phone-kanban-column="${status}"]`)!;
  // What a browser does with a page too short for its offset.
  for (const status of ["inbox", "blocked"] as const) {
    page(status).scrollTop = 79;
    page(status).dispatchEvent(new dom.Event("scroll") as unknown as Event);
  }
  expect(readPlace("fixture").offsets).toEqual({ inbox: 900, blocked: 1500 });
  // Opened before the board got to it, it draws whole and stands at its offset at once.
  click(q(host, '[data-phone-kanban-tab="blocked"]'));
  expect(cardsIn(host, "blocked")).toHaveLength(40);
  expect(page("blocked").scrollTop).toBe(1500);
  await wholeBoard(host);
  expect(page("inbox").scrollTop).toBe(900);
  expect(readPlace("fixture").offsets).toEqual({ inbox: 900, blocked: 1500 });
  page("inbox").scrollTop = 640;
  page("inbox").dispatchEvent(new dom.Event("scroll") as unknown as Event);
  expect(readPlace("fixture").offsets.inbox).toBe(640);
});

test("a column scrolled while it shows its first screen keeps that place", async () => {
  resetPhoneColumnFillForTests();
  const { host } = mount({ files: [], tasks: columnTasks(["inbox", 20], ["assigned", 40]) });
  const page = q(host, '[data-phone-kanban-column="assigned"]')!;
  page.scrollTop = 120;
  page.dispatchEvent(new dom.Event("scroll") as unknown as Event);
  await wholeBoard(host);
  expect(cardsIn(host, "assigned")).toHaveLength(40);
  expect(page.scrollTop).toBe(120);
  expect(readPlace("fixture").offsets.assigned).toBe(120);
});

test("a cold board of no more than one screen of cards is whole in its first frame", () => {
  resetPhoneColumnFillForTests();
  const { host } = mount({ files: [], tasks: [task("a", "assigned"), task("i", "inbox"), task("w", "blocked")] });
  expect(host.querySelector("[data-phone-kanban-waiting]")).toBeNull();
  expect(cardsIn(host, "inbox")).toHaveLength(1);
  expect(cardsIn(host, "blocked")).toHaveLength(1);
});

test("a cold board opened at a kept offset draws that column whole at once", () => {
  resetPhoneColumnFillForTests();
  writePlace("fixture", { offsets: { assigned: 1200 } });
  const { host } = mount({ files: [], tasks: Array.from({ length: 40 }, (_, index) => task(`a${index}`, "assigned")) });
  expect(host.querySelectorAll('[data-phone-kanban-column="assigned"] [data-phone-card]')).toHaveLength(40);
});

test("a card with two agents and one working keeps its agent count beside the motion line", () => {
  const files = [working(1), file(2)];
  const { host } = mount({ files, tasks: [task("w1", "assigned", [files[0]!.path, files[1]!.path])] });
  const card = q(host, '[data-phone-card="task:w1"]')!;
  expect(q(card, '[data-motion="working"]')!.textContent).toContain(en("kanban.motion.workingN", { count: 1 }));
  expect(q(card, "[data-phone-card-agents]")!.textContent).toContain(en("mobile2.kanban.agents", { count: 2 }));
});

test("a tab tap moves the column, writes no history entry, and presence follows the column on screen", () => {
  const { files, tasks } = board();
  const { host, pushes, opened } = mount({ files, tasks });
  expect(opened.shown.at(-1)).toEqual([files[0]!.path, files[1]!.path]);
  click(q(host, "[data-phone-kanban-tab=done]"));
  expect(q(host, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("done");
  expect(q(host, "[data-phone-kanban-tab=done]")!.getAttribute("aria-selected")).toBe("true");
  expect(q(host, "[data-phone-kanban-tab=assigned]")!.getAttribute("tabindex")).toBe("-1");
  expect(pushes()).toBe(0);
  expect(opened.shown.at(-1)).toEqual([files[3]!.path]);
  /* The session keeps the column for this project. */
  expect(JSON.parse(dom.sessionStorage.getItem("llv.phoneKanban.fixture") ?? "{}").column).toBe("done");
  /* Arrow keys walk the tabs. */
  flushSync(() => { q(host, "[role=tablist]")!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }) as unknown as Event); });
  expect(q(host, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("blocked");
});

test("Timeline is the only selected tab, survives remount and keyboard navigation returns to a column", () => {
  const input = board();
  const first = mount(input);
  click(q(first.host, '[data-phone-kanban-tab="timeline"]'));
  expect(qa(first.host, '[role="tab"][aria-selected="true"]').map(tab => tab.getAttribute("data-phone-kanban-tab"))).toEqual(["timeline"]);
  const active = q(first.host, '[data-timeline-task="a1"]');
  expect(active).not.toBeNull();
  expect(active!.getAttribute("data-expanded")).toBe("0");
  click(q(active!, "[data-timeline-expand]"));
  expect(active!.getAttribute("data-expanded")).toBe("1");
  expect(qa(first.host, "[data-timeline-bar]").length).toBe(1);
  expect(q(first.host, '[data-timeline-task="a2"]')).toBeNull();
  expect(q(first.host, "[data-phone-kanban-pager]")!.hasAttribute("inert")).toBe(true);
  expect(first.pushes()).toBe(0);
  const remounted = mount(input);
  expect(q(remounted.host, '[data-phone-kanban-tab="timeline"]')!.getAttribute("aria-selected")).toBe("true");
  flushSync(() => q(remounted.host, '[role="tablist"]')!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }) as unknown as Event));
  expect(q(remounted.host, '[data-phone-kanban-tab="done"]')!.getAttribute("aria-selected")).toBe("true");
  expect(q(remounted.host, "[data-board-timeline]")).toBeNull();
  expect(q(remounted.host, "[data-phone-kanban-pager]")!.hasAttribute("inert")).toBe(false);
});

test("Timeline uses shown board membership and excludes hidden, completed and foreign tasks", () => {
  const input = board();
  input.tasks[0]!.groupHidden = { at: new Date(NOW * 1000).toISOString(), by: "operator",
    admitted: input.tasks[0]!.assignments.flatMap(assignment => [assignment.path!, assignment.conversationId!]) };
  input.tasks[1]!.status = "done";
  input.files[1] = working(2);
  input.tasks.push({ ...task("foreign", "assigned", [input.files[4]!.path]), project: "other" });
  const { host } = mount(input);
  click(q(host, '[data-phone-kanban-tab="timeline"]'));
  expect(q(host, '[data-timeline-task="a1"]')).toBeNull();
  expect(q(host, '[data-timeline-task="a2"]')).toBeNull();
  expect(q(host, '[data-timeline-task="foreign"]')).toBeNull();
  expect(q(host, "[data-board-timeline]")!.textContent).toContain(en("timeline.empty"));
});

test.each(["completed", "needs_decision"] as const)("Timeline expands resumed work from a %s stage and keeps its completed bar", async state => {
  const { buildPipeline } = await import("@/lib/pipelines/store");
  const { resolvePipelineRole, pipelineRoleLookup } = await import("@/lib/pipelines/roles");
  const role = { roleId: "builder" as const };
  const resolved = resolvePipelineRole({ role, engine: "codex", model: null, effort: "high", access: "read-write" }, "run", pipelineRoleLookup);
  if (!resolved.role) throw new Error(resolved.error);
  // The stage's conversation is linked to its task, as a launch records it; the chart takes «working» from the card, as the kanban counts it.
  const file = working(301), owner = task("resumed", "assigned", [working(301).path]);
  const stamp = (ago: number) => new Date((NOW - ago) * 1000).toISOString();
  const lane = buildPipeline({ id: "resumed-lane", task: owner.text, project: "fixture", taskIds: [owner.id], repoDir: "/fixture",
    srcPath: null, srcConversationId: null, now: stamp(3600), stages: [{ id: "build", kind: "run", next: null, prompt: "Build", role, effectiveRole: resolved.role }] });
  lane.state = state;
  lane.cursor = state === "completed" ? null : { stageId: "build", state: "running", input: null, activatedBy: null };
  lane.runs[0]!.attempts.push({ n: 1, state: "passed", effectiveRole: resolved.role, launchId: null, conversationId: file.conversationId!, sessionId: null,
    agentPath: file.path, paneId: null, flowId: null, startedAt: stamp(1800), completedAt: stamp(600), input: null, output: null, activatedBy: null, verdict: null, error: null });
  const { host } = mount({ files: [file], tasks: [owner], pipelines: [lane] });
  click(q(host, '[data-phone-kanban-tab="timeline"]'));
  expect(q(host, '[data-timeline-task="resumed"]')?.getAttribute("data-expanded")).toBe("0");
  click(q(host, '[data-timeline-task="resumed"] [data-timeline-expand]'));
  expect(q(host, '[data-timeline-task="resumed"]')?.getAttribute("data-expanded")).toBe("1");
  expect(qa(host, '[data-live="1"] [data-timeline-bar]')).toHaveLength(1);
  expect(qa(host, '[data-live="0"] [data-timeline-bar]')).toHaveLength(1);
  // Only the resumed turn has a recorded interval. The completed attempt
  // ended ten minutes ago, before the current turn began.
  expect(qa(host, '[data-timeline-strip]')).toHaveLength(1);
});

test("a card opens its task, and a row no task owns opens its conversation", () => {
  const { files, tasks } = board();
  const { host, opened } = mount({ files, tasks });
  click(q(host, '[data-phone-card="task:a1"]'));
  expect(opened.tasks).toEqual(["a1"]);
  expect(q(host, '[data-phone-card="task:a1"]')!.getAttribute("aria-label")).toBe(en("mobile2.kanban.openTask", { title: "Restore /favicon.ico with the Delegatus emblem" }));
  click(q(host, `[data-phone-card="lineage:${files[4]!.conversationId}"]`));
  expect(opened.conversations).toEqual([files[4]!.path]);
});

test("a long-press opens the card's sheet; Move to moves the card at once with Undo, and a refused write puts it back and says why", async () => {
  const { files, tasks } = board();
  let refuse = false;
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const ports: TaskMutationPorts = {
    async patch(id, body): Promise<PatchResult> {
      patches.push({ id, body });
      await sleep(5);
      if (refuse) return { ok: false, status: 500, error: "the store is read-only" };
      const stored = tasks.find((entry) => entry.id === id)!;
      return { ok: true, task: { ...stored, ...("status" in body ? { status: body.status } : {}), revision: `${(stored as BoardTask & { revision: string }).revision}+` } as BoardTask };
    },
    async read(id) { return tasks.find((entry) => entry.id === id) ?? null; },
    changed() {},
  };
  const { host, nav, opened } = mount({ files, tasks, ports });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  await longPress(card);
  expect(nav.getState().sheet).toBe("card");
  const sheet = q(dom.document.body as unknown as HTMLElement, "[data-phone-card-sheet]")!;
  const actions = qa(sheet, "[data-phone-card-action]").map((row) => row.getAttribute("data-phone-card-action"));
  expect(actions).toEqual(["move-inbox", "move-blocked", "move-done", "hide", "open-agent"]);
  /* The other columns are one row of cells under "Move to", each captioned with the column and named in full; the rest stay rows with their second line. */
  expect(qa(sheet, "[data-phone-card-cells] > button").map((cell) => [cell.getAttribute("data-phone-card-action"), cell.textContent, cell.getAttribute("aria-label")])).toEqual([
    ["move-inbox", "Inbox", "Move to Inbox"], ["move-blocked", "Waiting", "Move to Waiting"], ["move-done", "Done", "Move to Done"],
  ]);
  expect(q(sheet, "[data-phone-card-cells]")?.getAttribute("aria-label")).toBe("Move to");
  expect(q(sheet, '[data-phone-card-action="hide"]')?.textContent).toContain("Hide from board");
  /* The press opened a sheet, not the task under the finger. */
  expect(opened.tasks).toEqual([]);

  click(q(sheet, '[data-phone-card-action="move-blocked"]'));
  expect(nav.getState().sheet).toBeNull();
  expect(cardsIn(host, "blocked")).toEqual([]);
  expect(cardsIn(host, "assigned")).toEqual(["task:a1", "task:a2"]);
  const editor = q(host, '[data-phone-hold-editor="a2"] [data-hold-editor]')!;
  expect(editor).toBeTruthy();
  const select = q(editor, "select") as HTMLSelectElement;
  flushSync(() => { select.value = "operator"; select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
  const note = q(editor, "input") as HTMLInputElement;
  const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => { setter.call(note, "Grant deployment access"); note.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event); });
  click(q(editor, 'button[type="submit"]'));
  expect(cardsIn(host, "blocked")).toEqual(["task:a2"]);
  await sleep(20);
  expect(q(host, "[data-test-receipt]")!.textContent).toContain(en("mobile2.kanban.moved", { column: "Waiting" }));
  await sleep(20);
  expect(patches.map((entry) => [entry.id, (entry.body as { status?: string; hold?: { note: string } }).status, (entry.body as { hold?: { note: string } }).hold?.note])).toEqual([["a2", "blocked", "Grant deployment access"]]);

  /* Undo moves it back through the same guarded queue. */
  click(q(host, "[data-test-undo]"));
  expect(cardsIn(host, "assigned").sort()).toEqual(["task:a1", "task:a2"]);
  await sleep(20);
  expect(patches.map((entry) => (entry.body as { status?: string }).status)).toEqual(["blocked", "assigned"]);

  /* A refused move shows at once, then comes back and says why. */
  refuse = true;
  await longPress(q(host, '[data-phone-card="task:a2"]')!);
  click(q(dom.document.body as unknown as HTMLElement, '[data-phone-card-action="move-done"]'));
  expect(cardsIn(host, "done")).toContain("task:a2");
  await sleep(40);
  flushSync(() => {});
  expect(cardsIn(host, "done")).not.toContain("task:a2");
  expect(cardsIn(host, "assigned")).toContain("task:a2");
  expect(q(host, "[data-test-receipt]")!.textContent).toContain("the store is read-only");
});

test("a card sheet that comes back without its card (a reload, #2105) closes, and its entry goes with it", async () => {
  const { files, tasks } = board();
  /* The tab stands on the card sheet's entry, and nothing has chosen a card:
     what a reload leaves behind. */
  const history = fakeHistory("http://localhost/#p=fixture");
  const nav = createMobileNav(history.host);
  nav.openSheet("card");
  expect(history.index()).toBe(1);
  mount({ files, tasks, nav });
  expect(nav.getState().sheet).toBeNull();
  expect(q(dom.document.body as unknown as HTMLElement, "[data-phone-card-sheet]")).toBeNull();
  await sleep(0);
  expect(history.index()).toBe(0);
  expect(history.state()).toMatchObject({ mobile2: { sheet: null } });
});

test("an empty column says so in the desktop's words and points to the nearest column with work", () => {
  const { files, tasks } = board();
  const { host } = mount({ files, tasks });
  const blocked = q(host, "[data-phone-kanban-empty=blocked]")!;
  expect(blocked.textContent).toContain(en("kanban.empty.blocked.title"));
  expect(blocked.textContent).toContain(en("kanban.empty.blocked.body"));
  const nearest = q(blocked, "[data-phone-kanban-nearest]")!;
  expect(nearest.getAttribute("data-phone-kanban-nearest")).toBe("assigned");
  expect(nearest.textContent).toContain(en("mobile2.kanban.tasks", { count: 2 }));
  click(nearest);
  expect(q(host, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("assigned");
});

/* #2166 §3.6: on a seatless project board the orchestrator is the way in, so
   the empty Inbox's "New task" is the quieter, bordered button with the icon as
   its one plus, and the empty Assigned's "Tell the orchestrator" keeps the
   fill. The empty texts name who fills the columns. */
test("an empty Inbox offers New task bordered with one plus, while Tell the orchestrator stays filled", () => {
  const files = [file(1)];
  const tasks = [task("d1", "done", [files[0]!.path])];
  let newTasks = 0;
  let tells = 0;
  const { host } = mount({ files, tasks, onNewTask: () => { newTasks += 1; }, onTellOrchestrator: () => { tells += 1; } });

  const inbox = q(host, "[data-phone-kanban-empty=inbox]")!;
  expect(inbox.textContent).toContain("No tasks yet");
  expect(inbox.textContent).toContain("The orchestrator adds a task here for each thing you ask.");
  const newTask = q(host, '[data-phone-kanban-empty-action="inbox"]')!;
  expect(newTask.className.split(/\s+/)).not.toContain("bg-accent");
  expect(newTask.className.split(/\s+/)).toContain("border-border");
  expect(newTask.textContent).toBe("New task");
  expect((newTask.textContent ?? "").split("+").length - 1).toBe(0);
  expect(newTask.querySelectorAll("svg")).toHaveLength(1);
  click(newTask);
  expect(newTasks).toBe(1);

  const assigned = q(host, "[data-phone-kanban-empty=assigned]")!;
  expect(assigned.textContent).toContain("A task moves here when the orchestrator starts an agent on it.");
  const tell = q(host, '[data-phone-kanban-empty-action="assigned"]')!;
  expect(tell.className.split(/\s+/)).toContain("bg-accent");
  expect(tell.textContent).toBe(en("mobile2.kanban.tellOrchestrator"));
  click(tell);
  expect(tells).toBe(1);
});

test("Done opens twenty cards at a time and counts them all", () => {
  const files = Array.from({ length: 45 }, (_, index) => file(index + 1, { lastAgentWorkAt: (NOW - (index + 1) * 60) * 1000 } as Partial<FileEntry>));
  const tasks = files.map((entry, index) => task(`d${index + 1}`, "done", [entry.path]));
  const { host } = mount({ files, tasks });
  expect(q(host, "[data-phone-kanban-tab=done] [data-phone-tab-count]")!.textContent).toBe("45");
  expect(cardsIn(host, "done")).toHaveLength(20);
  const more = q(host, "[data-phone-kanban-more]")!;
  expect(more.textContent).toBe(en("mobile2.kanban.showMore", { count: 20 }));
  click(more);
  expect(cardsIn(host, "done")).toHaveLength(40);
  click(q(host, "[data-phone-kanban-more]"));
  expect(cardsIn(host, "done")).toHaveLength(45);
  expect(q(host, "[data-phone-kanban-more]")).toBeNull();
});

test("a card whose pipeline parked draws the chain and asks nothing: the stop is its seat's", () => {
  const files = [file(1)];
  const parked = {
    id: "parked", task: "Mobile data: stop repeated full-board downloads", project: "fixture", state: "needs_decision", taskIds: ["t1"],
    cursor: { stageId: "implement", state: "needs_decision", input: null, activatedBy: null },
    stages: [
      { id: "implement", kind: "run", prompt: "", next: "review", effectiveRole: {} },
      { id: "review", kind: "run", prompt: "", next: null, effectiveRole: {} },
    ],
    runs: [{ stageId: "implement", attempts: [{ n: 1, state: "needs_decision", startedAt: new Date((NOW - 2_460) * 1000).toISOString(), completedAt: new Date((NOW - 2_460) * 1000).toISOString(), effectiveRole: {}, verdict: { status: "fail", findings: ["The delta chain is rebuilt on the request thread"] } }] }],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
  const { host } = mount({ files, tasks: [task("t1", "assigned", [files[0]!.path], "Mobile data: stop repeated full-board downloads and hidden-tab traffic")], pipelines: [parked], attention: [attentionKey.pipeline("parked")] });
  const card = q(host, '[data-phone-card="task:t1"]')!;
  /* «Needs you» holds forms only (operator, 2026-12-04): no edge, no badge, no ⚠. */
  expect(card.getAttribute("data-edge")).toBeNull();
  expect(q(card, "[data-phone-card-badge]")).toBeNull();
  expect(q(card, '[data-density="card"]')!.getAttribute("data-pipeline")).toBe("parked");
  expect(q(host, "[data-phone-kanban-tab=assigned] [data-phone-tab-needs]")).toBeNull();
});

test("a tap on a stage pill of the card's lane opens that stage's agent, within 11 px of it; any other tap opens the task (2026-10-16)", () => {
  const files = [file(1), file(2)];
  const running = {
    id: "running", task: "Mobile data: stop repeated full-board downloads", project: "fixture", state: "running", taskIds: ["t1"],
    cursor: { stageId: "review", state: "running", input: null, activatedBy: null },
    stages: [
      { id: "implement", kind: "run", prompt: "", next: "review", effectiveRole: {} },
      { id: "review", kind: "run", prompt: "", next: "verify", effectiveRole: {} },
      { id: "verify", kind: "run", prompt: "", next: null, effectiveRole: {} },
    ],
    runs: [
      { stageId: "implement", attempts: [{ n: 1, state: "passed", startedAt: new Date((NOW - 3_000) * 1000).toISOString(), completedAt: new Date((NOW - 2_000) * 1000).toISOString(), effectiveRole: {}, agentPath: files[0]!.path, conversationId: null }] },
      { stageId: "review", attempts: [{ n: 1, state: "running", startedAt: new Date((NOW - 600) * 1000).toISOString(), completedAt: null, effectiveRole: {}, agentPath: files[1]!.path, conversationId: null }] },
    ],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
  const { host, opened } = mount({ files, tasks: [task("t1", "assigned", [files[0]!.path, files[1]!.path], "Mobile data: stop repeated full-board downloads")], pipelines: [running] });
  const card = q(host, '[data-phone-card="task:t1"]')!;
  /* The pills that hold an agent are marked, and the one that does not is plain. */
  expect(qa(card, "[data-stage-open]").map((pill) => pill.getAttribute("data-stage-open"))).toEqual(["implement", "review"]);
  expect(qa(card, "button, a")).toHaveLength(0);
  const rects: Record<string, [number, number]> = { implement: [20, 90], review: [96, 170] };
  for (const pill of qa(card, "[data-stage-open]")) {
    const [left, right] = rects[pill.getAttribute("data-stage-open")!]!;
    (pill as unknown as { getBoundingClientRect: () => DOMRect }).getBoundingClientRect = () => ({ left, right, top: 200, bottom: 222, width: right - left, height: 22, x: left, y: 200 } as DOMRect);
  }
  const tap = (x: number, y: number) => flushSync(() => { card.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true, clientX: x, clientY: y }) as unknown as Event); });
  tap(130, 211);
  expect(opened.conversations).toEqual([files[1]!.path]);
  tap(50, 232);
  expect(opened.conversations).toEqual([files[1]!.path, files[0]!.path]);
  expect(opened.tasks).toEqual([]);
  /* Beyond reach, or between the card's lines: the task, as before. */
  tap(130, 240);
  tap(300, 211);
  expect(opened.tasks).toEqual(["t1", "t1"]);
  expect(opened.conversations).toHaveLength(2);
  /* A tap with no position (the keyboard's Enter on the face) is the card's. */
  click(card);
  expect(opened.tasks).toEqual(["t1", "t1", "t1"]);
});

test("coming back to the board lands on the column and the offset the operator left (§3.7)", () => {
  const files = Array.from({ length: 30 }, (_, index) => file(index + 1, { lastAgentWorkAt: (NOW - (index + 1) * 60) * 1000 } as Partial<FileEntry>));
  const tasks = files.map((entry, index) => task(`d${index + 1}`, "done", [entry.path]));
  const first = mount({ files, tasks });
  click(q(first.host, "[data-phone-kanban-tab=done]"));
  const page = q(first.host, '[data-phone-kanban-column="done"]')!;
  page.scrollTop = 240;
  flushSync(() => { page.dispatchEvent(new dom.Event("scroll", { bubbles: false }) as unknown as Event); });
  /* A conversation pushed over the board unmounts it. */
  for (const root of roots.splice(0)) flushSync(() => root.unmount());

  const again = mount({ files, tasks });
  expect(q(again.host, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("done");
  expect(q(again.host, '[data-phone-kanban-column="done"]')!.scrollTop).toBe(240);
  /* A fresh load of the tab reads the column back from the session. */
  resetPhoneKanbanPlaces();
  expect(JSON.parse(dom.sessionStorage.getItem("llv.phoneKanban.fixture") ?? "{}").column).toBe("done");
});

/* #2098: search and the hidden tasks left the top of the board for ⋯. The
   columns draw ⋯ › Hidden tasks: the groups hidden from them, newest first,
   then the empty tasks taken off the board, each with Show. */
test("⋯ › Hidden tasks lists what the columns do not draw, and Show brings a group back", async () => {
  const { files } = board();
  const hiddenAt = new Date((NOW - 300) * 1000).toISOString();
  const tasks = [
    task("a1", "assigned", [files[0]!.path]),
    { ...task("h1", "assigned", [files[1]!.path], "Hidden while the export settles"), groupHidden: { at: hiddenAt, by: "operator" } } as BoardTask,
    { ...task("e1", "inbox", [], "Nothing was started on this one"), board: "hidden" } as BoardTask,
  ];
  const patches: Array<{ id: string; body: PatchBody }> = [];
  const ports: TaskMutationPorts = {
    async patch(id, body): Promise<PatchResult> {
      patches.push({ id, body });
      return { ok: true, task: { ...tasks.find((entry) => entry.id === id)!, revision: "r-next" } as BoardTask };
    },
    async read(id) { return tasks.find((entry) => entry.id === id) ?? null; },
    changed() {},
  };
  const counts: number[] = [];
  const { host, nav } = mount({ files, tasks, ports, onHiddenCount: (count) => counts.push(count) });
  expect(cardsIn(host, "assigned")).toEqual(["task:a1"]);
  expect(counts.at(-1)).toBe(2);

  flushSync(() => nav.openSheet("hidden"));
  const sheet = q(dom.document.body as unknown as HTMLElement, "[data-phone-hidden-sheet]")!;
  expect(sheet.getAttribute("data-phone-hidden-sheet")).toBe("2");
  expect(qa(sheet, "[data-phone-hidden-row]").map((row) => row.getAttribute("data-phone-hidden-row"))).toEqual(["h1", "e1"]);
  const group = q(sheet, '[data-phone-hidden-row="h1"]')!;
  expect(group.textContent).toContain("Hidden while the export settles");
  expect(group.textContent).toContain(en("kanban.trayGroupMeta", { who: en("kanban.hiddenBy.operator"), age: "5m" }));
  expect(q(sheet, '[data-phone-hidden-row="e1"]')!.textContent).toContain(en("kanban.offBoardMeta"));
  /* A project's own board names no project on its rows. */
  expect(q(sheet, "[data-phone-card-project]")).toBeNull();

  click(q(group, "[data-phone-hidden-show]"));
  await sleep(10);
  expect(patches.map((entry) => [entry.id, (entry.body as { hide?: boolean }).hide])).toEqual([["h1", false]]);
  /* Shown at once: the group is back in its column before the write answers. */
  expect(cardsIn(host, "assigned")).toEqual(expect.arrayContaining(["task:a1", "task:h1"]));
});

test("a task card leads its title with the task's icon in the task's colour, the neutral tone without one, and nothing when it has no icon (#2190)", async () => {
  resetTaskIconLoaderForTests(async (names) => Object.fromEntries(names.map((name) => [name, [["path", { d: `M0 0h${name.length}`, key: name }]]])));
  const tasks = [
    { ...task("tinted", "assigned", [], "Let the operator pin one conversation above the column"), color: "teal", icon: "rocket" },
    { ...task("suggested", "assigned", [], "Fix the crash when a lane closes"), color: "coral" },
    { ...task("neutral", "assigned", [], "Restore /favicon.ico with the Delegatus emblem"), icon: "image" },
    { ...task("bare", "assigned", [], "Hide the Hidden tray when it holds nothing"), color: "amber" },
  ] as BoardTask[];
  const { host } = mount({ files: [], tasks });
  await sleep(10);
  const row = (id: string) => q(host, `[data-phone-card="task:${id}"] [data-phone-card-title]`)!.parentElement!;
  const icon = (id: string) => row(id).querySelector("[data-task-icon]") as unknown as HTMLElement | null;

  /* Coloured: the stored icon, drawn, before the title, in the stripe's hue. */
  expect(icon("tinted")?.getAttribute("data-task-icon")).toBe("rocket");
  expect(icon("tinted")?.querySelector("svg")).not.toBeNull();
  expect(icon("tinted")?.nextElementSibling?.hasAttribute("data-phone-card-title")).toBe(true);
  expect(icon("tinted")?.style.color).toBe("#1a9e8f");
  expect(icon("tinted")?.className).not.toMatch(/text-(secondary|muted)/);
  /* The title's suggestion is tinted the same way. */
  expect(icon("suggested")?.getAttribute("data-icon-source")).toBe("suggested");
  expect(icon("suggested")?.style.color).toBe("#e07a5f");

  /* Uncoloured: the neutral tone, no hue of its own. */
  expect(icon("neutral")?.getAttribute("data-task-icon")).toBe("image");
  expect(icon("neutral")?.style.color).toBe("");
  expect(icon("neutral")?.className).toContain("text-secondary");

  /* No icon: nothing drawn, not even the dashed placeholder; the title is the row's first child. */
  expect(icon("bare")).toBeNull();
  expect(row("bare").firstElementChild?.hasAttribute("data-phone-card-title")).toBe(true);
  resetTaskIconLoaderForTests();
});

test("the Inbox tab lists high first and low last, marks those two in the card and in its label, and draws nothing for normal", () => {
  const at = (iso: string) => ({ updatedAt: iso });
  const tasks = [
    { ...task("low", "inbox", [], "Tidy the helpers"), priority: "low", ...at("2026-09-14T12:00:00.000Z") },
    { ...task("normal-new", "inbox", [], "Write the notes"), ...at("2026-09-14T11:00:00.000Z") },
    { ...task("high", "inbox", [], "Fix the broken deploy"), priority: "high", ...at("2026-09-14T08:00:00.000Z") },
    { ...task("normal-old", "inbox", [], "Rename the setting"), ...at("2026-09-14T09:00:00.000Z") },
  ] as BoardTask[];
  const { host } = mount({ files: [], tasks });
  expect(cardsIn(host, "inbox")).toEqual(["task:high", "task:normal-new", "task:normal-old", "task:low"]);
  const mark = (id: string) => q(host, `[data-phone-card="task:${id}"] [data-phone-card-priority]`);
  expect(mark("high")?.getAttribute("data-phone-card-priority")).toBe("high");
  expect(mark("low")?.getAttribute("data-phone-card-priority")).toBe("low");
  expect(mark("normal-new")).toBeNull();
  /* After the title, before any badge; the card's label says it. */
  expect(mark("high")?.previousElementSibling?.hasAttribute("data-phone-card-title")).toBe(true);
  expect(q(host, '[data-phone-card="task:high"]')!.getAttribute("aria-label")).toContain(en("kanban.priorityMark.high"));
  expect(q(host, '[data-phone-card="task:normal-new"]')!.getAttribute("aria-label")).not.toContain("priority");
});

/* ── Hold to lift, drag to a column (the whole-card drag, operator 2026-10-02) ─
   A held finger (0.35 s) lifts a task card and shows the four columns in a dock
   at the bottom; released over one it moves the task, released where it was it
   opens the card's menu, released anywhere else nothing happens. A finger that
   moves before the lift is the column scrolling or the pager swiping. */

const finger = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
  new dom.PointerEvent(type, { bubbles: true, cancelable: true, pointerId: 7, pointerType: "touch", clientX: x, clientY: y, button: 0, ...extra }) as unknown as Event;
const fireOn = (target: Element | Document, event: Event) => flushSync(() => { target.dispatchEvent(event); });
const body = () => dom.document.body as unknown as HTMLElement;
const dock = () => q(body(), "[data-phone-dock]");
const ghostOf = () => q(body(), "[data-phone-lift-ghost]");
/** happy-dom lays nothing out: the dock's four tiles sit side by side across the bottom of a 390 px screen. */
function laidOutDock() {
  const order = ["inbox", "assigned", "blocked", "done"];
  const prototype = dom.HTMLElement.prototype as unknown as { getBoundingClientRect: () => DOMRect };
  const original = prototype.getBoundingClientRect;
  prototype.getBoundingClientRect = function (this: HTMLElement) {
    const status = this.getAttribute?.("data-phone-dock-tile");
    const left = status ? order.indexOf(status) * 97 : 0;
    const top = status ? 760 : this.hasAttribute?.("data-phone-dock") ? 744 : 0;
    return { x: left, y: top, left, top, right: left + 90, bottom: top + (status ? 80 : 90), width: 90, height: status ? 80 : 90, toJSON() {} } as DOMRect;
  };
  return () => { prototype.getBoundingClientRect = original; };
}
const tileCenter = (status: string): [number, number] => [["inbox", "assigned", "blocked", "done"].indexOf(status) * 97 + 45, 800];
const hold = async (card: HTMLElement) => {
  fireOn(card, finger("pointerdown", 40, 40));
  await sleep(CARD_LIFT_MS + 40);
};

test("a hold of 0.35 s lifts the card and shows the four columns; nothing opens until the finger lets go", async () => {
  const { files, tasks } = board();
  const { host, nav, opened } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  fireOn(card, finger("pointerdown", 40, 40));
  await sleep(CARD_LIFT_MS - 120);
  expect(dock()).toBeNull();
  await sleep(160);
  expect(dock()).not.toBeNull();
  expect(qa(dock()!, "[data-phone-dock-tile]").map((tile) => tile.getAttribute("data-phone-dock-tile"))).toEqual(["inbox", "assigned", "blocked", "done"]);
  expect(dock()!.textContent).toContain(en("mobile2.kanban.dockHint"));
  /* The column the card is in is marked as the place it already is. */
  expect(q(dock()!, '[data-phone-dock-tile="assigned"]')!.hasAttribute("data-here")).toBe(true);
  expect(q(dock()!, '[data-phone-dock-tile="assigned"]')!.textContent).toContain(en("mobile2.kanban.dockHere"));
  expect(ghostOf()).not.toBeNull();
  /* An opaque ghost: a see-through one lets the card under it write across its rows. */
  expect(ghostOf()!.style.opacity).toBe("");
  expect(nav.getState().sheet).toBeNull();
  expect(opened.tasks).toEqual([]);
  fireOn(card, finger("pointerup", 40, 40));
});

test("released in place, a lifted card opens today's menu, and its click opens nothing", async () => {
  const { files, tasks } = board();
  const { host, nav, opened } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  await hold(card);
  fireOn(card, finger("pointermove", 43, 42));
  fireOn(card, finger("pointerup", 43, 42));
  fireOn(card, new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(nav.getState().sheet).toBe("card");
  expect(opened.tasks).toEqual([]);
  expect(dock()).toBeNull();
  expect(ghostOf()).toBeNull();
});

test("released over Waiting, a lifted card opens the hold editor; saving the reason moves it and clears the dock and ghost", async () => {
  const { files, tasks } = board();
  const patches: Array<{ id: string; status?: string; note?: string }> = [];
  const ports: TaskMutationPorts = {
    patch: async (id, patch) => { patches.push({ id, status: (patch as { status?: string }).status, note: (patch as { hold?: { note?: string } }).hold?.note }); return { ok: true, task: { ...task(id, (patch as { status: TaskStatus }).status, [], "Task a2"), hold: (patch as { hold?: BoardTask["hold"] }).hold } } as PatchResult; },
    read: async () => null, changed: () => {},
  };
  const { host } = mount({ files, tasks, ports });
  const restore = laidOutDock();
  try {
    const card = q(host, '[data-phone-card="task:a2"]')!;
    await hold(card);
    fireOn(card, finger("pointermove", ...tileCenter("blocked")));
    await sleep(30);
    expect(q(dock()!, '[data-phone-dock-tile="blocked"]')!.hasAttribute("data-over")).toBe(true);
    expect(q(dock()!, '[data-phone-dock-tile="inbox"]')!.hasAttribute("data-over")).toBe(false);
    fireOn(card, finger("pointerup", ...tileCenter("blocked")));
    expect(cardsIn(host, "blocked")).toEqual([]);
    const editor = q(host, '[data-phone-hold-editor="a2"] [data-hold-editor]')!;
    expect(editor).toBeTruthy();
    const select = q(editor, "select") as HTMLSelectElement;
    flushSync(() => { select.value = "operator"; select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
    const note = q(editor, "input") as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!;
    flushSync(() => { setter.call(note, "Grant deployment access"); note.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event); });
    click(q(editor, 'button[type="submit"]'));
    expect(cardsIn(host, "blocked")).toEqual(["task:a2"]);
    await sleep(20);
    expect(q(host, "[data-test-receipt]")!.textContent).toContain(en("mobile2.kanban.moved", { column: "Waiting" }));
    expect(patches).toEqual([{ id: "a2", status: "blocked", note: "Grant deployment access" }]);
    expect(dock()).toBeNull();
    expect(ghostOf()).toBeNull();
  } finally { restore(); }
});

test("the ghost keeps clear of the dock: a finger on a tile never has the card over its label", async () => {
  const { files, tasks } = board();
  const { host } = mount({ files, tasks });
  const restore = laidOutDock();
  try {
    const card = q(host, '[data-phone-card="task:a2"]')!;
    await hold(card);
    fireOn(card, finger("pointermove", ...tileCenter("blocked")));
    await sleep(30);
    const [, y] = /translate3d\(([-\d.]+)px, ([-\d.]+)px/.exec(ghostOf()!.style.transform)!.slice(1).map(Number);
    /* The card is 90 px tall in this layout, the dock's top edge is at 744. */
    expect(y! + 90 * 1.02, "the ghost's bottom edge is above the dock").toBeLessThanOrEqual(744);
    fireOn(card, finger("pointerup", ...tileCenter("blocked")));
  } finally { restore(); }
});

test("released over the column it is in, or over nothing, a lifted card goes back and nothing opens or moves", async () => {
  const { files, tasks } = board();
  const { host, nav } = mount({ files, tasks });
  const restore = laidOutDock();
  try {
    const card = q(host, '[data-phone-card="task:a2"]')!;
    await hold(card);
    fireOn(card, finger("pointermove", ...tileCenter("assigned")));
    await sleep(30);
    fireOn(card, finger("pointerup", ...tileCenter("assigned")));
    expect(cardsIn(host, "assigned")).toContain("task:a2");
    expect(nav.getState().sheet).toBeNull();
    expect(dock()).toBeNull();

    await hold(card);
    fireOn(card, finger("pointermove", 200, 300));
    await sleep(30);
    fireOn(card, finger("pointerup", 200, 300));
    expect(cardsIn(host, "assigned")).toContain("task:a2");
    expect(nav.getState().sheet).toBeNull();
    expect(dock()).toBeNull();
    expect(ghostOf()).toBeNull();
  } finally { restore(); }
});

test("a finger that moves before the lift is a scroll: no lift, no menu, no move", async () => {
  const { files, tasks } = board();
  const { host, nav } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  fireOn(card, finger("pointerdown", 40, 40));
  await sleep(150);
  fireOn(card, finger("pointermove", 40, 60));
  await sleep(CARD_LIFT_MS);
  expect(dock()).toBeNull();
  expect(ghostOf()).toBeNull();
  fireOn(card, finger("pointerup", 40, 60));
  expect(nav.getState().sheet).toBeNull();
});

test("a tap shorter than the hold still opens the task", async () => {
  const { files, tasks } = board();
  const { host, opened } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  fireOn(card, finger("pointerdown", 40, 40));
  await sleep(80);
  fireOn(card, finger("pointerup", 40, 40));
  click(card);
  expect(opened.tasks).toEqual(["a2"]);
  await sleep(CARD_LIFT_MS);
  expect(dock()).toBeNull();
});

test("the page may scroll under a finger until the card is lifted, and not after", async () => {
  const { files, tasks } = board();
  const { host } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  const touchmove = () => { const event = new dom.Event("touchmove", { bubbles: true, cancelable: true }) as unknown as Event; card.dispatchEvent(event); return event.defaultPrevented; };
  fireOn(card, finger("pointerdown", 40, 40));
  expect(touchmove()).toBe(false);
  await sleep(CARD_LIFT_MS + 40);
  expect(touchmove()).toBe(true);
  fireOn(card, finger("pointerup", 40, 40));
  expect(touchmove()).toBe(false);
});

test("the browser's own long-press menu event does not open the sheet under a lifted card", async () => {
  const { files, tasks } = board();
  const { host, nav } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  await hold(card);
  fireOn(card, new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event);
  expect(nav.getState().sheet).toBeNull();
  fireOn(card, finger("pointermove", 200, 300));
  fireOn(card, finger("pointerup", 200, 300));
  expect(nav.getState().sheet).toBeNull();
});

test("the lifted card follows the finger by transform alone, one write a frame", async () => {
  const { files, tasks } = board();
  const { host } = mount({ files, tasks });
  const card = q(host, '[data-phone-card="task:a2"]')!;
  await hold(card);
  const ghost = ghostOf()!;
  const left = ghost.style.left;
  fireOn(card, finger("pointermove", 100, 200));
  await sleep(30);
  expect(ghost.style.transform).toContain("translate3d(60px, 160px, 0)");
  expect(ghost.style.left).toBe(left);
  fireOn(card, finger("pointercancel", 100, 200));
  expect(dock()).toBeNull();
  expect(ghostOf()).toBeNull();
});

test("a conversation row no task owns keeps today's hold: its sheet, with no dock", async () => {
  const { files, tasks } = board();
  const { host, nav } = mount({ files, tasks, rowActions: () => [{ key: "x", name: "Open", hint: "", icon: null, tone: "neutral", run: () => {} }] as never });
  const loose = q(host, `[data-phone-card="lineage:${files[4]!.conversationId}"]`);
  expect(loose).not.toBeNull();
  fireOn(loose!, finger("pointerdown", 40, 40));
  await sleep(LONG_PRESS_MS + 60);
  expect(dock()).toBeNull();
  fireOn(loose!, finger("pointerup", 40, 40));
  expect(nav.getState().sheet).toBe("card");
});

test("phone cards show a passive status note below the title", () => {
  const row = task("note", "inbox");
  row.note = { text: "Review is running. Route checks are next.", author: { kind: "orchestrator" }, updatedAt: new Date((NOW - 120) * 1000).toISOString() };
  const { host } = mount({ files: [], tasks: [row] });
  const card = host.querySelector('[data-phone-card="task:note"]')!;
  const line = card.querySelector('[data-task-note="compact"]')!;
  expect(line.textContent).toContain(row.note.text);
  expect(line.querySelectorAll("button,input,textarea")).toHaveLength(0);
  expect(card.querySelector("[data-phone-card-title]")!.compareDocumentPosition(line) & 4).toBe(4);
});

test("a task card with a prototype review carries the review button beside its face; one tap opens the review where the operator is", () => {
  const review = { latestReviewId: "pr_round", waitingReviewId: "pr_round" as string | null, title: "Layout", rounds: 1, createdAt: new Date((NOW - 300) * 1000).toISOString() };
  const row = { ...task("p", "assigned"), prototypeReview: review } as BoardTask;
  const { host, opened, render } = mount({ files: [], tasks: [row] });
  const face = q(host, '[data-phone-card="task:p"]')!;
  const button = q(host, '[data-phone-card-prototype-button="p"]')!;
  expect(button.getAttribute("data-prototype-state")).toBe("ready");
  expect(button.textContent).toBe(en("proto.button.word"));
  /* A button of its own, never inside the card's button, and no amber line that only says it. */
  expect(face.contains(button)).toBe(false);
  expect(face.textContent).not.toContain(en("proto.notice.ready"));
  const asked: unknown[] = [];
  const listen = (event: Event) => asked.push((event as CustomEvent).detail);
  const held = G.CustomEvent;
  G.CustomEvent = dom.CustomEvent;
  dom.addEventListener("llv:open-prototype-review", listen as never);
  try { click(button); } finally { dom.removeEventListener("llv:open-prototype-review", listen as never); G.CustomEvent = held; }
  expect(asked).toEqual([{ kind: "prototype-review", taskId: "p", reviewId: "pr_round", from: "card" }]);
  expect(opened.tasks).toEqual([]);
  /* Decided: the button keeps its word and names the chosen variants to assistive tech. */
  render([{ ...row, prototypeReview: { ...review, waitingReviewId: null, decision: { chosen: [{ number: 2, name: "Two" }, { number: 3, name: "Three" }], comment: "", at: review.createdAt, delivery: "sent" } } } as BoardTask]);
  expect(q(host, '[data-phone-card-prototype-button="p"]')!.getAttribute("data-prototype-state")).toBe("decided");
  expect(q(host, '[data-phone-card-prototype-button="p"]')!.textContent).toBe(en("proto.button.word"));
  expect(q(host, '[data-phone-card-prototype-button="p"]')!.getAttribute("aria-label")).toContain("2 · Two, 3 · Three");
  /* A task with no review draws no button. */
  render([task("p", "assigned")]);
  expect(q(host, "[data-phone-card-prototype-button]")).toBeNull();
});

test("a phone card with a shown lane and stopped work with no reason keeps its state line text", () => {
  const files = [file(1)];
  const finished = {
    id: "done-lane", task: "Mobile data: stop repeated full-board downloads", project: "fixture", state: "completed", taskIds: ["t1"], cursor: null, closedAt: new Date((NOW - 300) * 1000).toISOString(),
    stages: [{ id: "implement", kind: "run", prompt: "", next: null, effectiveRole: {} }],
    runs: [{ stageId: "implement", attempts: [{ n: 1, state: "passed", startedAt: new Date((NOW - 2_460) * 1000).toISOString(), completedAt: new Date((NOW - 600) * 1000).toISOString(), effectiveRole: {} }] }],
    createdAt: "2026-09-14T10:00:00.000Z",
  } as unknown as Pipeline;
  // A terminal lane sends an ordinary assignment back to Inbox. Exercise
  // the stopped state on a task that the operator explicitly blocked.
  const { host } = mount({ files, tasks: [task("t1", "blocked", [files[0]!.path], "Mobile data: stop repeated full-board downloads")], pipelines: [finished] });
  const card = q(host, '[data-phone-card="task:t1"]')!;
  expect(q(card, '[data-density="card"]')).not.toBeNull();
  expect(q(card, "[data-card-state-text]")!.textContent).toMatch(/^Stopped, no reason given/);
});

/* The board summary leaves older finished tasks out and counts them
   (docs/design/board-cold-load-summary.md): ⋯ › Hidden tasks counts them too
   and pages them in from /api/tasks. */
test("⋯ › Hidden tasks counts the finished tasks the summary left out and pages them in", async () => {
  const { resetFilesClientCacheForTests, useFiles } = await import("@/hooks/useFiles");
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  globalThis.fetch = ((input: string) => {
    const url = String(input);
    asked.push(url);
    if (url.startsWith("/api/files")) return Promise.resolve(Response.json({ files: [], tasks: [], pipelines: [], flows: [], workflows: [], readProjection: "board-summary",
      boardWindow: { retainedAt: "2026-11-28T12:00:00.000Z", textClip: 600, omitted: { fixture: { tasks: 2 }, elsewhere: { tasks: 9 } } } }, { headers: { ETag: '"summary"' } }));
    return Promise.resolve(Response.json({ tasks: [{ ...task("old1", "done", [], "Finished long ago"), doneAt: "2026-11-01T00:00:00.000Z" }], nextCursor: null }));
  }) as typeof fetch;
  resetFilesClientCacheForTests();
  const feedHost = dom.document.createElement("div");
  const feed = createRoot(feedHost as unknown as Element);
  roots.push(feed);
  function Feed() { useFiles(); return null; }
  try {
    flushSync(() => feed.render(<Feed />));
    const until = async (ready: () => boolean) => {
      const deadline = performance.now() + 2000;
      while (!ready()) {
        if (performance.now() > deadline) throw new Error("Older tasks did not settle");
        await sleep(0);
      }
    };
    const counts: number[] = [];
    const { nav } = mount({ files: [], tasks: [], onHiddenCount: (count) => counts.push(count) });
    await until(() => counts.at(-1) === 2);
    // This project's count only; another project's omissions are not this board's.
    expect(counts.at(-1)).toBe(2);
    flushSync(() => nav.openSheet("hidden"));
    await until(() => Boolean(dom.document.querySelector("[data-phone-older-row]")));
    const older = q(dom.document.body as unknown as HTMLElement, "[data-phone-older]")!;
    expect(older.getAttribute("data-phone-older")).toBe("2");
    expect(older.textContent).toContain(en("kanban.trayOlderCount", { count: 2 }));
    expect(asked.filter((url) => url.startsWith("/api/tasks"))).toEqual(["/api/tasks?status=done&doneBefore=2026-11-28T12%3A00%3A00.000Z&limit=50&project=fixture"]);
    expect(qa(older, "[data-phone-older-row]").map((row) => row.getAttribute("data-phone-older-row"))).toEqual(["old1"]);
    expect(q(older, "[data-phone-older-more]")).toBeNull();
    // Every target on the row is a phone-sized control.
    expect(q(older, "[data-phone-hidden-show]")!.className).toContain("min-h-11");
  } finally {
    globalThis.fetch = realFetch;
    resetFilesClientCacheForTests();
  }
});

test("the open Hidden tasks sheet draws an older task only while the server's answer for it stands, and offers Retry when it does not answer", async () => {
  const { CatalogFeed, olderListStaysConfirmed, scriptOlderTasks, until } = await import("@/hooks/olderTaskReads.fixture");
  const board = scriptOlderTasks("fixture");
  const feed = createRoot(dom.document.createElement("div") as unknown as Element);
  roots.push(feed);
  const body = dom.document.body as unknown as HTMLElement;
  try {
    flushSync(() => feed.render(<CatalogFeed />));
    const counts: number[] = [];
    const { nav, opened } = mount({ files: [], tasks: [], onHiddenCount: (count) => counts.push(count) });
    await until(() => counts.at(-1) === 2, "the omitted count");
    flushSync(() => nav.openSheet("hidden"));
    await olderListStaysConfirmed({
      board, project: "fixture", opened: () => opened.tasks, text: () => q(body, "[data-phone-older]")?.textContent ?? "",
      rows: () => qa(body, "[data-phone-older-row]").map((row) => row.getAttribute("data-phone-older-row")),
      hold: (id) => { const open = q(body, `[data-phone-older-row="${id}"] button`)!; return () => flushSync(() => open.click()); },
      loading: () => q(body, "[data-phone-older-more=loading]") !== null,
      failed: () => q(body, "[data-phone-older-failed]") !== null,
      retry: () => flushSync(() => q(body, "[data-phone-older-failed] button")!.click()),
    });
  } finally { board.restore(); }
});

/* Show on an older finished row is the desktop tray's read, never the stored
   `board` preference: that write cannot bring back a task past its retention,
   so it would announce a card that never stands. */
test("Show on an older finished task reads its record and stands its card in Done past the Done window: the receipt follows the card, a refused read offers Retry, a task that is gone says so, and nothing is written", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { useFiles } = await import("@/hooks/useFiles");
  const { resetOpenedOlderTasksForTests } = await import("./phoneOpenedOlder");
  /* The summary carries no task of the project and leaves two older ones out;
     twenty-one tasks finished just now fill the Done window of twenty. */
  const board = scriptOlderTasks("fixture", 2);
  resetPhoneColumnFillForTests();
  const frame = globalThis.requestAnimationFrame;
  const held: FrameRequestCallback[] = [];
  globalThis.requestAnimationFrame = callback => held.push(callback);
  const bounds = dom.HTMLElement.prototype.getBoundingClientRect;
  let measured = 0;
  dom.HTMLElement.prototype.getBoundingClientRect = function () {
    const rect = bounds.call(this);
    if (this.getAttribute("data-phone-card") === "task:kept") {
      measured++;
      rect.y = 1200;
      rect.height = 100;
    }
    return rect;
  };
  const recent = Array.from({ length: 21 }, (_, index) => task(`recent-${String(index).padStart(2, "0")}`, "done"));
  const patches: string[] = [];
  const ports: TaskMutationPorts = {
    async patch(id): Promise<PatchResult> { patches.push(id); return { ok: false, status: 500, error: "no write belongs to this" }; },
    async read() { return null; },
    changed() {},
  };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  const { nav } = fakeNav();
  const counts: number[] = [];
  function Page({ shown }: { shown: boolean }) {
    const data = useFiles();
    return (
      <MobileNavContext.Provider value={nav}>
        {shown ? <MobileKanban layout={layout([])} project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]}
          allTasks={[...recent, ...data.tasks]} drafts={[]} now={NOW} seatRefs={null} attention={[]} mutationPorts={ports}
          onOpenTask={() => {}} onOpenConversation={() => {}} onOpenPipeline={() => {}} onHiddenCount={(count) => counts.push(count)} /> : null}
        <Receipt />
      </MobileNavContext.Provider>
    );
  }
  const body = dom.document.body as unknown as HTMLElement;
  const view = host as unknown as HTMLElement;
  const receipt = () => q(view, "[data-test-receipt]");
  const receiptText = () => receipt()?.childNodes[0]?.textContent ?? null;
  const card = (id: string) => q(view, `[data-phone-kanban-column="done"] [data-phone-card="task:${id}"]`);
  const doneCount = () => q(view, '[data-phone-kanban-tab="done"] [data-phone-tab-count]')!.getAttribute("data-phone-tab-count");
  const olderRows = () => qa(body, "[data-phone-older-row]").map((row) => row.getAttribute("data-phone-older-row"));
  const openSheet = async () => {
    flushSync(() => nav.openSheet("hidden"));
    await until(() => board.waiting() > 0, "the older page");
  };
  const full = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}` });
  try {
    flushSync(() => root.render(<Page shown />));
    await until(() => counts.at(-1) === 2, "the count of older tasks");
    expect(doneCount()).toBe("21");
    expect(q(view, '[data-phone-kanban-waiting="done"]')).not.toBeNull();
    await openSheet();
    await board.answer(tasksAnswer(olderTask("kept", "fixture"), olderTask("gone", "fixture")));
    expect(olderRows()).toEqual(["kept", "gone"]);

    // Show closes the sheet and reads the full record; until it answers nothing is claimed.
    click(q(body, '[data-phone-older-row="kept"] [data-phone-older-show]'));
    await until(() => board.waiting() > 0, "the full record read");
    expect(new URL(board.asked.at(-1)!, "http://localhost").searchParams.getAll("id")).toEqual(["kept"]);
    expect(nav.getState().sheet).toBeNull();
    expect({ receipt: receipt(), card: card("kept"), done: doneCount() }).toEqual({ receipt: null, card: null, done: "21" });

    // A refused read says so with Retry, and still draws no card.
    await board.answer(new Response("busy", { status: 503 }));
    await until(() => receipt() !== null, "the failure receipt");
    expect(receiptText()).toBe("Couldn't show «Invoice kept»: The task could not be read.");
    expect({ card: card("kept"), done: doneCount() }).toEqual({ card: null, done: "21" });

    // Retry reads again: the card stands in Done, past its window of twenty, and only then the board says so.
    click(q(view, "[data-test-undo]"));
    await until(() => board.waiting() > 0, "the retried read");
    expect(receipt()).toBeNull();
    await board.answer(Response.json({ tasks: [full("kept")] }));
    await until(() => readPlace("fixture").doneShown === 22, "the larger window");
    expect(receipt()).toBeNull();
    expect(card("kept")).toBeNull();
    globalThis.requestAnimationFrame = frame;
    for (const callback of held) callback(0);
    await until(() => receipt() !== null, "the receipt");
    expect(measured).toBe(1);
    expect(q(view, '[data-phone-kanban-column="done"]')!.scrollTop).toBe(1300);
    expect(receiptText()).toBe("«Invoice kept» is back on the board");
    expect(q(view, "[data-test-undo]")).toBeNull();
    expect(card("kept")).not.toBeNull();
    expect(doneCount()).toBe("22");
    expect(q(view, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("done");
    // It was a read: no board preference, no completion date, nothing else was sent.
    expect(patches).toEqual([]);
    expect(board.asked.every((url) => url.startsWith("/api/tasks?"))).toBe(true);

    // The card stands for the document: the board leaves the screen for a task and comes back with it.
    flushSync(() => root.render(<Page shown={false} />));
    flushSync(() => root.render(<Page shown />));
    await until(() => card("kept") !== null, "card on return");
    expect(card("kept")).not.toBeNull();
    expect(doneCount()).toBe("22");

    // A task the server no longer answers is said to be gone, with no Retry and no card.
    flushSync(() => receipts.dismiss());
    await openSheet();
    await board.answer(tasksAnswer(olderTask("kept", "fixture"), olderTask("gone", "fixture")));
    expect(olderRows()).toEqual(["gone"]);
    click(q(body, '[data-phone-older-row="gone"] [data-phone-older-show]'));
    await board.answer(Response.json({ tasks: [] }));
    await until(() => receipt() !== null, "the gone receipt");
    expect(receiptText()).toBe("Couldn't show «Invoice gone»: This task is no longer available.");
    expect(q(view, "[data-test-undo]")).toBeNull();
    expect({ card: card("gone"), done: doneCount() }).toEqual({ card: null, done: "22" });
    expect(card("kept")).not.toBeNull();
    expect(patches).toEqual([]);
    expect(board.waiting()).toBe(0);
  } finally {
    globalThis.requestAnimationFrame = frame;
    dom.HTMLElement.prototype.getBoundingClientRect = bounds;
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    resetOpenedOlderTasksForTests();
    board.restore();
  }
});

test("Show on a finished task past its retention reads its record whichever list its row is in: a task this document opened by its id stands in Done once with nothing written, a stalled read offers Retry and a task that is gone says so, while a task inside its retention keeps the stored preference", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { openOlderTaskRecord, useFiles } = await import("@/hooks/useFiles");
  const { resetOpenedOlderTasksForTests } = await import("./phoneOpenedOlder");
  /* The summary leaves three older tasks out. One finished card stands in
     Done, and one task finished inside its retention was taken off the board. */
  const board = scriptOlderTasks("fixture", 3);
  const full = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}` });
  const recent = [task("c3", "done"), { ...task("n1", "done", [], "Taken off the board"), board: "hidden" } as BoardTask];
  const patches: Array<{ id: string; board: unknown }> = [];
  const ports: TaskMutationPorts = {
    async patch(id, body): Promise<PatchResult> {
      patches.push({ id, board: (body as { board?: unknown }).board });
      return { ok: false, status: 500, error: "the write was refused" };
    },
    async read() { return null; },
    changed() {},
  };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  const { nav } = fakeNav();
  const counts: number[] = [];
  function Page() {
    const data = useFiles();
    return (
      <MobileNavContext.Provider value={nav}>
        <MobileKanban layout={layout([])} project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]}
          allTasks={[...recent, ...data.tasks]} drafts={[]} now={NOW} seatRefs={null} attention={[]} mutationPorts={ports}
          onOpenTask={() => {}} onOpenConversation={() => {}} onOpenPipeline={() => {}} onHiddenCount={(count) => counts.push(count)} />
        <Receipt />
      </MobileNavContext.Provider>
    );
  }
  const body = dom.document.body as unknown as HTMLElement;
  const view = host as unknown as HTMLElement;
  const receipt = () => q(view, "[data-test-receipt]");
  const receiptText = () => receipt()?.childNodes[0]?.textContent ?? null;
  const cards = (id: string) => qa(view, `[data-phone-kanban-column="done"] [data-phone-card="task:${id}"]`).length;
  const doneCount = () => q(view, '[data-phone-kanban-tab="done"] [data-phone-tab-count]')!.getAttribute("data-phone-tab-count");
  const ordinaryRows = () => qa(body, "[data-phone-hidden-row]").map((row) => row.getAttribute("data-phone-hidden-row"));
  const olderRows = () => qa(body, "[data-phone-older-row]").map((row) => row.getAttribute("data-phone-older-row"));
  /* The task is opened by its id, as the Tasks list, a link and a restored screen open it. */
  const openById = async (id: string) => {
    const read = openOlderTaskRecord(id);
    await board.answer(Response.json({ tasks: [full(id)] }));
    expect(await read).toBe(true);
  };
  const openSheet = async () => {
    flushSync(() => nav.openSheet("hidden"));
    await until(() => board.waiting() > 0, "the older page");
    await board.answer(tasksAnswer(olderTask("other", "fixture")));
  };
  const show = (id: string) => click(q(body, `[data-phone-hidden-row="${id}"] [data-phone-hidden-show]`));
  try {
    flushSync(() => root.render(<Page />));
    await until(() => counts.at(-1) === 4, "the count of hidden tasks");
    await openById("byid");
    await openById("lost");
    // Each is one of the sheet's own rows now, and no longer one of the older count.
    expect({ hidden: counts.at(-1), done: doneCount(), card: cards("byid") }).toEqual({ hidden: 4, done: "1", card: 0 });
    await openSheet();
    expect({ ordinary: ordinaryRows(), older: olderRows() }).toEqual({ ordinary: ["n1", "byid", "lost"], older: ["other"] });

    // Show reads the record again and closes the sheet. Nothing is written and nothing is claimed.
    show("byid");
    await until(() => board.waiting() > 0, "the record read");
    expect(new URL(board.asked.at(-1)!, "http://localhost").searchParams.getAll("id")).toEqual(["byid"]);
    expect(nav.getState().sheet).toBeNull();
    expect({ patches, receipt: receipt(), card: cards("byid"), done: doneCount() }).toEqual({ patches: [], receipt: null, card: 0, done: "1" });

    // The read is never answered: its deadline passes, and the receipt offers Retry.
    await board.expire();
    await until(() => receipt() !== null, "the failure receipt");
    expect(receiptText()).toBe("Couldn't show «Invoice byid»: The task could not be read.");
    expect({ card: cards("byid"), done: doneCount() }).toEqual({ card: 0, done: "1" });

    // Retry reads again. The card stands in Done once, counted once, and only then the board says so.
    click(q(view, "[data-test-undo]"));
    await until(() => board.waiting() > 0, "the retried read");
    await board.answer(Response.json({ tasks: [full("byid")] }));
    await until(() => receipt() !== null, "the receipt");
    expect(receiptText()).toBe("«Invoice byid» is back on the board");
    expect({ card: cards("byid"), done: doneCount(), hidden: counts.at(-1), patches }).toEqual({ card: 1, done: "2", hidden: 3, patches: [] });
    expect(q(view, "[data-phone-kanban]")!.getAttribute("data-phone-kanban-active")).toBe("done");

    // A task the server no longer answers is said to be gone, with no Retry and no card.
    flushSync(() => receipts.dismiss());
    await openSheet();
    expect(ordinaryRows()).toEqual(["n1", "lost"]);
    show("lost");
    await board.answer(Response.json({ tasks: [] }));
    await until(() => receipt() !== null, "the gone receipt");
    expect(receiptText()).toBe("Couldn't show «Invoice lost»: This task is no longer available.");
    expect(q(view, "[data-test-undo]")).toBeNull();
    expect({ card: cards("lost"), done: doneCount(), patches }).toEqual({ card: 0, done: "2", patches: [] });

    // A task inside its retention keeps the stored preference: one write and no read, and its refusal says why.
    flushSync(() => receipts.dismiss());
    await openSheet();
    const asked = board.asked.length;
    show("n1");
    await until(() => receiptText()?.startsWith("Couldn't show") === true, "the refused write");
    expect(receiptText()).toBe("Couldn't show «Taken off the board»: the write was refused");
    expect(patches).toEqual([{ id: "n1", board: "shown" }]);
    expect(board.asked).toHaveLength(asked);
    expect(board.waiting()).toBe(0);
  } finally {
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    resetOpenedOlderTasksForTests();
    board.restore();
  }
});

test("Show on an older finished task whose group was hidden stands its card in Done once, after another older card, with the stored hide untouched; a hide recorded after it hides the group again", async () => {
  const { olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { readBoardTasks, useFiles } = await import("@/hooks/useFiles");
  const { resetOpenedOlderTasksForTests } = await import("./phoneOpenedOlder");
  /* The summary carries no task of the project and leaves two older ones out;
     one of them finished in a group the operator had hidden. */
  const board = scriptOlderTasks("fixture", 2);
  const hiddenAt = "2026-11-03T00:00:00.000Z";
  const plain = (id: string) => ({ ...olderTask(id, "fixture"), details: `Full details of ${id}`, revision: `task-v1:${id}` }) as BoardTask;
  const grouped = (id: string, at = hiddenAt) => ({ ...plain(id), revision: `task-v1:${id}:${at}`, groupHidden: { at, by: "operator", admitted: [] } }) as BoardTask;
  const patches: string[] = [];
  const ports: TaskMutationPorts = {
    async patch(id): Promise<PatchResult> { patches.push(id); return { ok: false, status: 500, error: "no write belongs to this" }; },
    async read() { return null; },
    changed() {},
  };
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  roots.push(root);
  const { nav } = fakeNav();
  const counts: number[] = [];
  function Page() {
    const data = useFiles();
    return (
      <MobileNavContext.Provider value={nav}>
        <MobileKanban layout={layout([])} project="fixture" groups={[]} manual={[]} files={[]} flows={[]} pipelines={[]} tasks={[]}
          allTasks={data.tasks} drafts={[]} now={NOW} seatRefs={null} attention={[]} mutationPorts={ports}
          onOpenTask={() => {}} onOpenConversation={() => {}} onOpenPipeline={() => {}} onHiddenCount={(count) => counts.push(count)} />
        <Receipt />
      </MobileNavContext.Provider>
    );
  }
  const body = dom.document.body as unknown as HTMLElement;
  const view = host as unknown as HTMLElement;
  const receiptText = () => q(view, "[data-test-receipt]")?.childNodes[0]?.textContent ?? null;
  const card = (id: string) => q(view, `[data-phone-kanban-column="done"] [data-phone-card="task:${id}"]`);
  const doneCount = () => q(view, '[data-phone-kanban-tab="done"] [data-phone-tab-count]')?.getAttribute("data-phone-tab-count") ?? null;
  const hiddenGroups = () => qa(body, "[data-phone-hidden-row]").map((row) => row.getAttribute("data-phone-hidden-row"));
  const olderRows = () => qa(body, "[data-phone-older-row]").map((row) => row.getAttribute("data-phone-older-row"));
  const openSheet = async () => {
    flushSync(() => nav.openSheet("hidden"));
    await until(() => board.waiting() > 0, "the older page");
  };
  /* Answer every waiting read of one record with what the server now holds for it. */
  const answerRecords = async (records: Record<string, BoardTask | null>) => {
    while (board.waiting() > 0) {
      const ids = new URL(board.asked[board.asked.length - board.waiting()]!, "http://localhost").searchParams.getAll("id");
      await board.answer(Response.json({ tasks: ids.flatMap((id) => records[id] ?? []) }));
    }
  };
  try {
    flushSync(() => root.render(<Page />));
    await until(() => counts.at(-1) === 2, "the count of older tasks");
    expect(doneCount()).toBe("0");

    // Another older card is opened first.
    await openSheet();
    await board.answer(tasksAnswer(plain("other"), grouped("kept")));
    expect({ older: olderRows(), groups: hiddenGroups() }).toEqual({ older: ["other", "kept"], groups: [] });
    click(q(body, '[data-phone-older-row="other"] [data-phone-older-show]'));
    await board.answer(Response.json({ tasks: [plain("other")] }));
    await until(() => receiptText() !== null, "the first receipt");
    expect({ receipt: receiptText(), done: doneCount(), hidden: counts.at(-1) }).toEqual({ receipt: "«Invoice other» is back on the board", done: "1", hidden: 1 });

    // One tap on the hidden group's row: the card itself stands in Done, counted once, and only then the board says so.
    flushSync(() => receipts.dismiss());
    await openSheet();
    await board.answer(tasksAnswer(grouped("kept")));
    expect({ older: olderRows(), groups: hiddenGroups() }).toEqual({ older: ["kept"], groups: [] });
    click(q(body, '[data-phone-older-row="kept"] [data-phone-older-show]'));
    await board.answer(Response.json({ tasks: [grouped("kept")] }));
    await until(() => receiptText() !== null, "the receipt");
    expect(receiptText()).toBe("«Invoice kept» is back on the board");
    expect({ kept: card("kept") !== null, other: card("other") !== null, done: doneCount(), hidden: counts.at(-1) }).toEqual({ kept: true, other: true, done: "2", hidden: 0 });
    // The stored hide stands as it was: the Show wrote nothing.
    expect(patches).toEqual([]);
    expect(readBoardTasks().find((row) => row.id === "kept")?.groupHidden?.at).toBe(hiddenAt);

    // The catalog changes, and each opened record is read again. The group was
    // hidden once more elsewhere after the Show, and the other task is no
    // longer answered: neither card stands, and nothing claims it does.
    flushSync(() => receipts.dismiss());
    await board.unrelated();
    await until(() => board.waiting() > 0, "the opened records read again");
    await answerRecords({ kept: grouped("kept", "2026-12-01T12:00:00.000Z"), other: null });
    await until(() => card("kept") === null && card("other") === null, "both cards leaving Done");
    expect({ done: doneCount(), hidden: counts.at(-1), receipt: receiptText() }).toEqual({ done: "0", hidden: 2, receipt: null });
    flushSync(() => nav.openSheet("hidden"));
    expect(hiddenGroups()).toEqual(["kept"]);
    expect(patches).toEqual([]);
  } finally {
    flushSync(() => root.unmount());
    roots.splice(roots.indexOf(root), 1);
    resetOpenedOlderTasksForTests();
    board.restore();
  }
});

test("the board's first card on the screen is reported once per page, by its own frame alone", async () => {
  const { PHONE_OPEN_PATH, watchPhoneOpen } = await import("@/lib/client/phoneOpen");
  const originalFetch = globalThis.fetch;
  const originalFrame = globalThis.requestAnimationFrame;
  const originalBox = dom.HTMLElement.prototype.getBoundingClientRect;
  const bodies: unknown[] = [];
  const frames: FrameRequestCallback[] = [];
  const frame = () => { for (const work of frames.splice(0)) work(0); };
  globalThis.fetch = (async (input: string, init?: RequestInit) => {
    if (input === PHONE_OPEN_PATH) bodies.push(JSON.parse(String(init?.body)));
    return new Response("{}");
  }) as unknown as typeof fetch;
  globalThis.requestAnimationFrame = (work) => frames.push(work);
  /* A phone's geometry: the open column fills the screen, the others stand beside it. */
  dom.HTMLElement.prototype.getBoundingClientRect = function box(this: Element) {
    const column = this.closest("[data-phone-kanban-column]");
    const active = this.closest("[data-phone-kanban]")?.getAttribute("data-phone-kanban-active");
    const shown = column !== null && this.isConnected && !this.closest(".hidden");
    const left = column?.getAttribute("data-phone-kanban-column") === active ? 0 : 5_000;
    return (shown ? { left, top: 0, width: 300, height: 100, right: left + 300, bottom: 100, x: left, y: 0 }
      : { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0, x: 0, y: 0 }) as DOMRect;
  } as unknown as typeof originalBox;
  try {
    watchPhoneOpen();
    const { host, render } = mount({ files: [], tasks: [] });
    frame();
    /* The board opens on Assigned and stays there: nobody taps a tab here. */
    const active = host.querySelector("[data-phone-kanban]")!.getAttribute("data-phone-kanban-active") as TaskStatus;
    const beside = active === "done" ? "assigned" : "done";
    // Its card is mounted in a column nobody has opened.
    render([task("elsewhere", beside)]);
    expect(host.querySelectorAll("[data-phone-card-title]")).toHaveLength(1);
    frame();
    expect(bodies).toEqual([]);
    render([task("one", active)]);
    frame();
    // The first card alone made the row; a second one adds nothing.
    expect(bodies).toEqual([{ schemaVersion: 1, saved: false, ms: expect.any(Number), hidden: false }]);
    render([task("one", active), task("two", active)]);
    frame();
    expect(bodies).toHaveLength(1);
  } finally {
    globalThis.fetch = originalFetch;
    globalThis.requestAnimationFrame = originalFrame;
    dom.HTMLElement.prototype.getBoundingClientRect = originalBox;
  }
});
