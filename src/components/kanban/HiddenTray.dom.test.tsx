import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import type { Root } from "react-dom/client";

import type { BoardTask } from "@/lib/tasks/types";

/* The hidden tray's older finished section (docs/design/board-cold-load-summary.md,
   "Paging older finished tasks"): the count the board summary sent, then rows
   paged from `/api/tasks` as the end of the section scrolls into view. Fetch
   and the observer are scripted; no route, store or state directory is
   touched. */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Node: dom.Node,
  HTMLElement: dom.HTMLElement, Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, FocusEvent: dom.FocusEvent,
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

/* One scripted observer: the test says when the section's end is in view. */
let observed: { callback: IntersectionObserverCallback; node: Element | null } | null = null;
class ScriptedObserver {
  constructor(private callback: IntersectionObserverCallback) {}
  observe(node: Element) { observed = { callback: this.callback, node }; }
  disconnect() { if (observed?.callback === this.callback) observed = null; }
  unobserve() {}
  takeRecords() { return []; }
}
Object.assign(globalThis, { IntersectionObserver: ScriptedObserver });
const scrollIntoView = () => {
  expect(observed).not.toBeNull();
  observed!.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver);
};

const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { HiddenTray } = await import("./HiddenTray");

const roots: Root[] = [];
/* What went through the stored `board` preference. An older row never does:
   that write cannot bring back a task past its retention. */
const wrote: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  observed = null;
  expect(wrote.splice(0)).toEqual([]);
});
async function committed(selector: string) {
  const deadline = performance.now() + 2000;
  while (!document.querySelector(selector)) {
    if (performance.now() > deadline) throw new Error("Missing committed row " + selector);
    await new Promise(resolve => setTimeout(resolve, 0));
  }
}

function finished(id: string): BoardTask {
  return { id, project: "fixture", status: "done", text: `Finished ${id}\nOlder work`, placement: "unplaced", assignments: [],
    createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-02T00:00:00.000Z", doneAt: "2026-11-02T00:00:00.000Z" } as BoardTask;
}

function mount(offBoard: BoardTask[], shown: BoardTask[]) {
  const anchor = document.createElement("button");
  document.body.appendChild(anchor);
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = () => flushSync(() => root.render(
    <HiddenTray anchor={anchor as unknown as HTMLElement} groups={[]} offBoard={offBoard} closed={[]}
      older={{ count: 3, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: id => id === "fixture" }}
      nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
      onShowTask={(task) => wrote.push(task.id)} onOpenOlder={(task) => shown.push(task)} onRestore={() => {}} />,
  ));
  render();
  return { render };
}

test("the tray counts older finished tasks and pages them in as the section's end comes into view", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const pages: Array<{ tasks: BoardTask[]; nextCursor: string | null }> = [
    { tasks: [finished("one"), finished("on-board")], nextCursor: "cursor-1" },
    { tasks: [finished("two")], nextCursor: null },
  ];
  globalThis.fetch = ((input: string) => { asked.push(String(input)); return Promise.resolve(Response.json(pages.shift())); }) as typeof fetch;
  try {
    const shown: BoardTask[] = [];
    const view = mount([finished("on-board")], shown);
    const tray = () => document.querySelector<HTMLElement>(".hidden-tray")!;
    // The header counts the rows the summary left out; nothing is read until the end is in view.
    expect(tray().querySelector(".head")?.textContent).toContain("4");
    expect(tray().querySelector("[data-older-summary]")?.textContent).toContain("3");
    expect(asked).toEqual([]);

    scrollIntoView();
    await committed("[data-older-task=one]");
    view.render();
    expect(asked).toEqual(["/api/tasks?status=done&doneBefore=2026-11-28T12%3A00%3A00.000Z&limit=50&project=fixture"]);
    // A row the board already carries is not listed twice.
    expect([...tray().querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"))).toEqual(["one"]);

    scrollIntoView();
    await committed("[data-older-task=two]");
    view.render();
    expect(asked[1]).toContain("cursor=cursor-1");
    expect([...tray().querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"))).toEqual(["one", "two"]);
    // The last page ends the section; nothing more is observed.
    expect(tray().querySelector("[data-older-more]")).toBeNull();

    flushSync(() => tray().querySelector<HTMLElement>("[data-older-task='two'] .show")!.click());
    expect(shown.map((task) => task.id)).toEqual(["two"]);
  } finally { globalThis.fetch = realFetch; }
});

test("a failed page says so and retries on demand, keeping the rows already read", async () => {
  const realFetch = globalThis.fetch;
  let fail = true;
  globalThis.fetch = (() => fail
    ? Promise.resolve(new Response("unavailable", { status: 503 }))
    : Promise.resolve(Response.json({ tasks: [finished("late")], nextCursor: null }))) as unknown as typeof fetch;
  try {
    const view = mount([], []);
    const tray = () => document.querySelector<HTMLElement>(".hidden-tray")!;
    scrollIntoView();
    await committed("[data-older-failed]");
    view.render();
    const failed = tray().querySelector<HTMLElement>("[data-older-failed]");
    expect(failed?.getAttribute("role")).toBe("alert");
    fail = false;
    flushSync(() => failed!.querySelector<HTMLElement>(".show")!.click());
    await committed("[data-older-task=late]");
    view.render();
    expect([...tray().querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"))).toEqual(["late"]);
    expect(tray().querySelector("[data-older-failed]")).toBeNull();
  } finally { globalThis.fetch = realFetch; }
});

/* A tray that holds only older finished tasks opens with no row to focus:
   they are read after it opens. The tray takes focus itself, so the keyboard
   is inside the dialog, and hands it to the first row once that arrives. */
test("a tray of only older tasks holds focus at open and gives it to the first row, leaving it alone on later pages", async () => {
  const realFetch = globalThis.fetch;
  const pages: Array<{ tasks: BoardTask[]; nextCursor: string | null }> = [
    { tasks: [finished("one"), finished("two")], nextCursor: "cursor-1" },
    { tasks: [finished("three")], nextCursor: null },
  ];
  globalThis.fetch = (() => Promise.resolve(Response.json(pages.shift()))) as unknown as typeof fetch;
  try {
    const view = mount([], []);
    const tray = () => document.querySelector<HTMLElement>(".hidden-tray")!;
    const show = (id: string) => tray().querySelector<HTMLElement>(`[data-older-task='${id}'] .show`);
    expect(tray().querySelector("button")).toBeNull();
    expect(document.activeElement === tray()).toBe(true);
    expect(tray().getAttribute("tabindex")).toBe("-1");

    scrollIntoView();
    await committed("[data-older-task=one]");
    view.render();
    expect(document.activeElement === show("one")).toBe(true);

    // The reader walks on; the next page moves nothing.
    show("two")!.focus();
    scrollIntoView();
    await committed("[data-older-task=three]");
    view.render();
    expect(document.activeElement === show("two")).toBe(true);
  } finally { globalThis.fetch = realFetch; }
});

test("a refused first page gives focus to Retry, and focus that left the tray is not taken back", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(new Response("unavailable", { status: 503 }))) as unknown as typeof fetch;
  try {
    const refused = mount([], []);
    const tray = () => document.querySelector<HTMLElement>(".hidden-tray")!;
    expect(document.activeElement === tray()).toBe(true);
    scrollIntoView();
    await committed("[data-older-failed]");
    refused.render();
    expect(document.activeElement === tray().querySelector("[data-older-failed] .show")).toBe(true);
    for (const root of roots.splice(0)) flushSync(() => root.unmount());
    document.body.replaceChildren();

    // Focus moved elsewhere on the page before the answer: it stays there.
    const elsewhere = mount([], []);
    const other = document.createElement("button");
    document.body.appendChild(other);
    other.focus();
    scrollIntoView();
    await committed("[data-older-failed]");
    elsewhere.render();
    expect(document.activeElement === other).toBe(true);
  } finally { globalThis.fetch = realFetch; }
});

test("a tray with an ordinary row focuses that row at open, as before, and older rows arriving move nothing", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(Response.json({ tasks: [finished("one")], nextCursor: null }))) as unknown as typeof fetch;
  try {
    const view = mount([finished("on-board")], []);
    const tray = () => document.querySelector<HTMLElement>(".hidden-tray")!;
    const ordinary = tray().querySelector<HTMLElement>("[data-hidden-task='on-board'] .show");
    expect(document.activeElement === ordinary).toBe(true);
    // The tray itself is no tab stop when a row could take focus at open.
    expect(tray().hasAttribute("tabindex")).toBe(false);
    scrollIntoView();
    await committed("[data-older-task=one]");
    view.render();
    expect(document.activeElement === ordinary).toBe(true);
  } finally { globalThis.fetch = realFetch; }
});

/* A link to a task the board draws no card of opens the tray for that task:
   its row's Show takes the keyboard, wherever the row stands in the list. */
test("a tray opened for a task focuses that task's Show, among off-board rows and hidden groups; a task with no row here leaves focus on the first button, and later rows move nothing", async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = (() => Promise.resolve(Response.json({ tasks: [finished("one")], nextCursor: null }))) as unknown as typeof fetch;
  try {
    const group = (id: string) => ({ id: `task:${id}`, task: { ...finished(id), groupHidden: { at: "2026-11-20T00:00:00.000Z", by: "operator", admitted: [] } },
      status: "done", title: `Group ${id}`, titlePending: false, working: 0, conversations: 1 }) as unknown as import("./kanbanModel").KanbanCard;
    const open = (focusTask: string | null) => {
      for (const root of roots.splice(0)) flushSync(() => root.unmount());
      document.body.replaceChildren();
      const anchor = document.createElement("button");
      document.body.appendChild(anchor);
      const host = document.createElement("div");
      document.body.appendChild(host);
      const root = createRoot(host);
      roots.push(root);
      const render = (offBoard: BoardTask[]) => flushSync(() => root.render(
        <HiddenTray anchor={anchor as unknown as HTMLElement} focusTask={focusTask} groups={[group("g1"), group("g2")]} offBoard={offBoard} closed={[]}
          older={{ count: 3, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: id => id === "fixture" }}
          nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
          onShowTask={() => {}} onOpenOlder={() => {}} onRestore={() => {}} />,
      ));
      render([finished("first"), finished(" o2 "), finished("last")]);
      return render;
    };
    const focused = () => {
      const row = (document.activeElement as HTMLElement | null)?.closest(".row") ?? null;
      return { task: row?.getAttribute("data-hidden-task") ?? null, group: row?.getAttribute("data-hidden-group") ?? null, target: row?.hasAttribute("data-tray-target") ?? false };
    };
    const targets = () => document.querySelectorAll(".hidden-tray [data-tray-target]").length;

    /* An off-board row that is neither the first row nor the first button; its id keeps its spaces. */
    const render = open(" o2 ");
    expect({ focused: focused(), targets: targets() }).toEqual({ focused: { task: " o2 ", group: null, target: true }, targets: 1 });
    /* Older rows arrive and the ordinary rows change: the keyboard stays where the open put it. */
    scrollIntoView();
    await committed("[data-older-task=one]");
    render([finished("earlier"), finished("first"), finished(" o2 "), finished("last")]);
    expect(focused()).toEqual({ task: " o2 ", group: null, target: true });

    /* A hidden group's row, below another group. */
    open("g2");
    expect({ focused: focused(), targets: targets() }).toEqual({ focused: { task: null, group: "g2", target: true }, targets: 1 });

    /* No row of this tray is that task: the first button, as a tray opened from the bar focuses it. */
    open("elsewhere");
    expect({ focused: focused(), targets: targets() }).toEqual({ focused: { task: null, group: "g1", target: false }, targets: 0 });
    open(null);
    expect({ focused: focused(), targets: targets() }).toEqual({ focused: { task: null, group: "g1", target: false }, targets: 0 });
  } finally { globalThis.fetch = realFetch; }
});

test("Overview pages only displayed projects and discards old rows and delayed pages on a scope change", async () => {
  const { useFiles, resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
  const { useOlderFinished } = await import("./olderFinished");
  const { OVERVIEW } = await import("@/components/projectModel");
  const realFetch = globalThis.fetch;
  const asked: string[][] = [];
  const carried = ["current-seat", "former-seat", "deputy", "resurfaced"].map(finished);
  let resolve!: (r: Response) => void;
  const pending = new Promise<Response>(finish => { resolve = finish; });
  const shown: string[] = [];
  globalThis.fetch = (async (url: string) => {
    if (url.startsWith("/api/files")) return Response.json({ files: [], tasks: carried, projectAliases: { original: "fixture" },
      boardWindow: { retainedAt: "2026-11-28T00:00:00.000Z", textClip: 600, omitted: { fixture: { tasks: 1 }, other: { tasks: 2 } } } });
    const params = new URL(url, "http://localhost").searchParams;
    asked.push(params.getAll("project"));
    if (params.has("cursor")) return pending;
    if (params.has("project") && params.get("project") === "other") {
      return Response.json({ tasks: [{ ...finished("second"), project: "other" }] });
    }
    return Response.json({ tasks: [...carried, { ...finished("first"), project: "original" },
      { ...finished("foreign"), project: "other" }], nextCursor: "more" });
  }) as typeof fetch;
  resetFilesClientCacheForTests();
  const anchor = document.createElement("button");
  const host = document.createElement("div");
  document.body.append(anchor, host);
  const root = createRoot(host);
  function Overview({ projects }: { projects: string[] }) {
    useFiles();
    const older = useOlderFinished(OVERVIEW, projects);
    return <HiddenTray anchor={anchor} groups={[]} offBoard={[]} closed={[]} older={older}
      nowMs={1800000000000} onClose={() => {}} onShowGroup={() => {}} onRestore={() => {}}
      onShowTask={(task) => wrote.push(task.id)} onOpenOlder={task => shown.push(task.project)} />;
  }
  try {
    flushSync(() => root.render(<Overview projects={["fixture"]} />));
    await committed("[data-older-count='1']");
    scrollIntoView();
    await committed("[data-older-task=first]");
    expect(asked).toEqual([["fixture", "original"]]);
    expect(document.querySelectorAll("[data-older-task]")).toHaveLength(1);
    const action = document.querySelector<HTMLElement>("[data-older-task=first] .show")!;
    flushSync(() => action.click());
    expect(shown).toEqual(["fixture"]);
    scrollIntoView();
    expect(asked).toHaveLength(2);
    flushSync(() => root.render(<Overview projects={["other"]} />));
    expect(document.querySelector("[data-older-task=first]")).toBeNull();
    resolve(Response.json({ tasks: [finished("late")] }));
    scrollIntoView();
    await committed("[data-older-task=second]");
    expect(asked.at(-1)).toEqual(["other"]);
    expect(document.querySelectorAll("[data-older-task]")).toHaveLength(1);
    action.click();
    expect(shown).toEqual(["fixture"]);
  } finally {
    flushSync(() => root.unmount());
    resetFilesClientCacheForTests();
    globalThis.fetch = realFetch;
  }
});

test("loaded older rows are confirmed again when the catalog moves what is omitted, and a moved row leaves", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  let signature = "two omitted";
  let answer!: (response: Response) => void;
  globalThis.fetch = ((input: string) => {
    asked.push(String(input));
    if (asked.length === 1) return Promise.resolve(Response.json({ tasks: [finished("kept"), finished("moved")], nextCursor: null }));
    return new Promise<Response>(resolve => { answer = resolve; });
  }) as typeof fetch;
  const shown: BoardTask[] = [];
  try {
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    /* The count is the catalog's, as the signature is: one task fewer is omitted after the move. */
    const older = () => ({ count: signature === "two omitted" ? 2 : 1, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: (id: string) => id === "fixture", signature: () => signature });
    const render = () => flushSync(() => root.render(
      <HiddenTray anchor={anchor as unknown as HTMLElement} groups={[]} offBoard={[]} closed={[]} older={older()}
        nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
        onShowTask={(task) => wrote.push(task.id)} onOpenOlder={(task) => shown.push(task)} onRestore={() => {}} />,
    ));
    render();
    scrollIntoView();
    await committed("[data-older-task=moved]");
    render();
    const rows = () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
    expect(rows()).toEqual(["kept", "moved"]);
    const held = document.querySelector<HTMLElement>("[data-older-task='moved'] .show")!;
    // A new catalog with one fewer omitted task: the loaded ids are asked about under the page's filters.
    signature = "one omitted";
    render();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(asked).toHaveLength(2);
    const check = new URL(asked[1]!, "http://localhost").searchParams;
    expect(check.getAll("id")).toEqual(["kept", "moved"]);
    expect(check.get("status")).toBe("done");
    expect(check.getAll("project")).toEqual(["fixture"]);
    // Until it answers, no loaded row is drawn, and a button held from before does nothing.
    expect(rows()).toEqual([]);
    expect(document.querySelector("[data-older-more=loading]")).not.toBeNull();
    flushSync(() => held.click());
    expect(shown).toEqual([]);
    answer(Response.json({ tasks: [finished("kept")] }));
    await new Promise(resolve => setTimeout(resolve, 0));
    render();
    expect(rows()).toEqual(["kept"]);
    /* One row for the one task the catalog still counts: the list stays ended and nothing more is read. */
    expect(document.querySelector("[data-older-more]")).toBeNull();
    expect(asked).toHaveLength(2);
    flushSync(() => document.querySelector<HTMLElement>("[data-older-task='kept'] .show")!.click());
    expect(shown.map(task => task.id)).toEqual(["kept"]);
  } finally { globalThis.fetch = realFetch; }
});

/* One task left the omitted ones and another joined, so the count stands. The
   check of the loaded rows can only say which of them stay; the task that
   joined is found by listing again from the first page, with the tray open. */
test("a task that joins the omitted ones at the same count is listed without reopening the tray, in the server's order, and a refused listing offers Retry", async () => {
  const realFetch = globalThis.fetch;
  const asked: URLSearchParams[] = [];
  const answers: Array<(response: Response) => void> = [];
  let signature = "set one";
  globalThis.fetch = ((input: string) => {
    asked.push(new URL(String(input), "http://localhost").searchParams);
    return new Promise<Response>(resolve => answers.push(resolve));
  }) as typeof fetch;
  const shown: BoardTask[] = [];
  try {
    const anchor = document.createElement("button");
    const host = document.createElement("div");
    document.body.append(anchor, host);
    const root = createRoot(host);
    roots.push(root);
    const older = () => ({ count: 3, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: (id: string) => id === "fixture", signature: () => signature });
    const render = () => flushSync(() => root.render(
      <HiddenTray anchor={anchor as unknown as HTMLElement} groups={[]} offBoard={[]} closed={[]} older={older()}
        nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
        onShowTask={(task) => wrote.push(task.id)} onOpenOlder={(task) => shown.push(task)} onRestore={() => {}} />,
    ));
    const turn = () => new Promise(resolve => setTimeout(resolve, 0));
    const answer = async (response: Response) => {
      expect(answers).toHaveLength(1);
      answers.shift()!(response);
      await turn();
      await turn();
      render();
    };
    const rows = () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
    const last = () => ({ ids: asked.at(-1)!.getAll("id"), cursor: asked.at(-1)!.get("cursor") });
    render();
    scrollIntoView();
    await answer(Response.json({ tasks: [finished("first"), finished("left")], nextCursor: "after-left" }));
    scrollIntoView();
    await answer(Response.json({ tasks: [finished("last")], nextCursor: null }));
    expect(rows()).toEqual(["first", "left", "last"]);
    expect(document.querySelector("[data-older-more]")).toBeNull();
    expect(asked).toHaveLength(2);

    /* The same count under another set: the loaded rows are checked, and one of them is gone. */
    signature = "set two";
    render();
    await turn();
    expect(last()).toEqual({ ids: ["first", "left", "last"], cursor: null });
    await answer(Response.json({ tasks: [finished("first"), finished("last")] }));
    expect(rows()).toEqual(["first", "last"]);
    /* Two rows under a count of three: the section is not at its end, and nothing is read until its end is in view. */
    expect(document.querySelector("[data-older-count]")?.getAttribute("data-older-count")).toBe("3");
    expect(document.querySelector("[data-older-more]")).not.toBeNull();
    expect(asked).toHaveLength(3);

    /* The first page again, refused: the rows that stand stay, with Retry. */
    scrollIntoView();
    await turn();
    expect(last()).toEqual({ ids: [], cursor: null });
    await answer(new Response("unavailable", { status: 503 }));
    expect(document.querySelector("[data-older-failed]")?.getAttribute("role")).toBe("alert");
    expect(rows()).toEqual(["first", "last"]);
    flushSync(() => document.querySelector<HTMLElement>("[data-older-failed] .show")!.click());
    await turn();
    expect(last()).toEqual({ ids: [], cursor: null });
    /* The task that joined stands where the server lists it, ahead of a row the listing has not reached again. */
    await answer(Response.json({ tasks: [finished("first"), finished("joined")], nextCursor: "after-joined" }));
    expect(rows()).toEqual(["first", "joined", "last"]);
    scrollIntoView();
    await turn();
    expect(last()).toEqual({ ids: [], cursor: "after-joined" });
    await answer(Response.json({ tasks: [finished("last")], nextCursor: null }));
    expect(rows()).toEqual(["first", "joined", "last"]);
    expect(rows()).toHaveLength(3);
    expect(document.querySelector("[data-older-more]")).toBeNull();
    expect(document.querySelector("[data-older-failed]")).toBeNull();

    /* The joined row opens as any other, and a later render reads nothing more. */
    const reads = asked.length;
    flushSync(() => document.querySelector<HTMLElement>("[data-older-task='joined'] .show")!.click());
    expect(shown.map(task => task.id)).toEqual(["joined"]);
    render();
    await turn();
    expect(asked).toHaveLength(reads);
    expect(answers).toHaveLength(0);
  } finally { globalThis.fetch = realFetch; }
});

test("a list that ended with no row is read again when the catalog moves what is omitted", async () => {
  const realFetch = globalThis.fetch;
  const asked: URLSearchParams[] = [];
  const pages = [{ tasks: [] as BoardTask[], nextCursor: null }, { tasks: [finished("arrived")], nextCursor: null }];
  let signature = "set one";
  globalThis.fetch = ((input: string) => {
    asked.push(new URL(String(input), "http://localhost").searchParams);
    return Promise.resolve(Response.json(pages.shift()));
  }) as typeof fetch;
  try {
    const anchor = document.createElement("button");
    const host = document.createElement("div");
    document.body.append(anchor, host);
    const root = createRoot(host);
    roots.push(root);
    const older = () => ({ count: 1, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: (id: string) => id === "fixture", signature: () => signature });
    const render = () => flushSync(() => root.render(
      <HiddenTray anchor={anchor as unknown as HTMLElement} groups={[]} offBoard={[]} closed={[]} older={older()}
        nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
        onShowTask={(task) => wrote.push(task.id)} onOpenOlder={() => {}} onRestore={() => {}} />,
    ));
    const turn = () => new Promise(resolve => setTimeout(resolve, 0));
    render();
    scrollIntoView();
    await turn();
    await turn();
    render();
    expect(asked).toHaveLength(1);
    expect(document.querySelector("[data-older-more]")).toBeNull();
    /* The same catalog drawn again asks nothing. */
    render();
    await turn();
    expect(document.querySelector("[data-older-more]")).toBeNull();
    signature = "set two";
    render();
    await turn();
    render();
    expect(document.querySelector("[data-older-more]")).not.toBeNull();
    scrollIntoView();
    await committed("[data-older-task=arrived]");
    render();
    expect(asked.map((params) => ({ ids: params.getAll("id"), cursor: params.get("cursor") }))).toEqual([{ ids: [], cursor: null }, { ids: [], cursor: null }]);
    expect(document.querySelector("[data-older-more]")).toBeNull();
  } finally { globalThis.fetch = realFetch; }
});

test("a failed recheck leaves no loaded row offering its action, a catalog back at its earlier value confirms nothing, and Retry asks only for the check", async () => {
  const realFetch = globalThis.fetch;
  const asked: string[] = [];
  const answers: Array<(response: Response) => void> = [];
  let signature = "two omitted";
  globalThis.fetch = ((input: string) => {
    asked.push(String(input));
    if (asked.length === 1) return Promise.resolve(Response.json({ tasks: [finished("kept"), finished("moved")], nextCursor: null }));
    return new Promise<Response>(resolve => answers.push(resolve));
  }) as typeof fetch;
  const shown: BoardTask[] = [];
  try {
    const anchor = document.createElement("button");
    document.body.appendChild(anchor);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    roots.push(root);
    const older = () => ({ count: signature === "two omitted" ? 2 : 1, doneBefore: "2026-11-28T12:00:00.000Z", projects: ["fixture"], aliases: {}, key: "fixture", current: (id: string) => id === "fixture", signature: () => signature });
    const render = () => flushSync(() => root.render(
      <HiddenTray anchor={anchor as unknown as HTMLElement} groups={[]} offBoard={[]} closed={[]} older={older()}
        nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
        onShowTask={(task) => wrote.push(task.id)} onOpenOlder={(task) => shown.push(task)} onRestore={() => {}} />,
    ));
    const turn = () => new Promise(resolve => setTimeout(resolve, 0));
    const answer = async (response: Response) => {
      expect(answers).toHaveLength(1);
      answers.shift()!(response);
      await turn();
      await turn();
      render();
    };
    const rows = () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
    /* Pressed on the button that was drawn while the row stood: an unconfirmed row draws none. */
    const buttons = new Map<string, HTMLElement>();
    const show = (id: string) => {
      const drawn = document.querySelector<HTMLElement>(`[data-older-task='${id}'] .show`);
      if (drawn) buttons.set(id, drawn);
      flushSync(() => buttons.get(id)!.click());
    };
    const checkOf = (url: string) => new URL(url, "http://localhost").searchParams.getAll("id");
    render();
    scrollIntoView();
    await committed("[data-older-task=moved]");
    render();
    expect(rows()).toEqual(["kept", "moved"]);
    expect(document.querySelector("[data-older-more]")).toBeNull();
    for (const id of ["kept", "moved"]) buttons.set(id, document.querySelector<HTMLElement>(`[data-older-task='${id}'] .show`)!);

    /* The catalog moved what is omitted, and the check of the loaded rows is refused. */
    signature = "one omitted";
    render();
    await turn();
    expect(asked).toHaveLength(2);
    expect(checkOf(asked[1]!)).toEqual(["kept", "moved"]);
    await answer(new Response("unavailable", { status: 503 }));
    expect(document.querySelector("[data-older-failed]")?.getAttribute("role")).toBe("alert");
    expect(rows()).toEqual([]);
    show("kept");
    show("moved");
    expect(shown).toEqual([]);

    /* Back at the value the rows were read under: they are still unconfirmed, and are asked about again. */
    signature = "two omitted";
    render();
    show("kept");
    show("moved");
    expect(shown).toEqual([]);
    await turn();
    expect(asked).toHaveLength(3);
    expect(checkOf(asked[2]!)).toEqual(["kept", "moved"]);
    await answer(new Response("unavailable", { status: 503 }));
    show("kept");
    expect(shown).toEqual([]);

    /* Retry confirms the rows; the list had ended, so no page is asked for. */
    flushSync(() => document.querySelector<HTMLElement>("[data-older-failed] .show")!.click());
    await turn();
    expect(asked).toHaveLength(4);
    expect(checkOf(asked[3]!)).toEqual(["kept", "moved"]);
    show("kept");
    expect(shown).toEqual([]);
    await answer(Response.json({ tasks: [finished("kept"), finished("moved")] }));
    expect(rows()).toEqual(["kept", "moved"]);
    expect(document.querySelector("[data-older-failed]")).toBeNull();
    expect(document.querySelector("[data-older-more]")).toBeNull();
    expect(asked).toHaveLength(4);
    show("kept");
    expect(shown.map(task => task.id)).toEqual(["kept"]);
  } finally { globalThis.fetch = realFetch; }
});

test("the open tray draws an older task only while the server's answer for it stands, and offers Retry when it does not answer", async () => {
  const { CatalogFeed, olderListStaysConfirmed, scriptOlderTasks, until } = await import("@/hooks/olderTaskReads.fixture");
  const { useOlderFinished } = await import("./olderFinished");
  const board = scriptOlderTasks("fixture");
  const shown: string[] = [];
  const anchor = document.createElement("button");
  const host = document.createElement("div");
  document.body.append(anchor, host);
  const root = createRoot(host);
  roots.push(root);
  function Tray() {
    const older = useOlderFinished("fixture");
    return <><CatalogFeed /><HiddenTray anchor={anchor} groups={[]} offBoard={[]} closed={[]} older={older} nowMs={Date.parse("2026-12-01T12:00:00.000Z")}
      onClose={() => {}} onShowGroup={() => {}} onRestore={() => {}} onShowTask={(task) => wrote.push(task.id)} onOpenOlder={(task) => shown.push(task.id)} /></>;
  }
  try {
    flushSync(() => root.render(<Tray />));
    await until(() => document.querySelector("[data-older-more]") !== null, "the older section");
    scrollIntoView();
    await olderListStaysConfirmed({
      board, project: "fixture", opened: () => shown, text: () => document.querySelector("[data-tray-section=older]")?.textContent ?? "",
      rows: () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task")),
      hold: (id) => { const open = document.querySelector<HTMLElement>(`[data-older-task="${id}"] .show`)!; return () => flushSync(() => open.click()); },
      loading: () => document.querySelector("[data-older-more=loading]") !== null,
      failed: () => document.querySelector("[data-older-failed]") !== null,
      retry: () => flushSync(() => document.querySelector<HTMLElement>("[data-older-failed] .show")!.click()),
      reveal: scrollIntoView,
    });
  } finally { board.restore(); }
});

/* The retention window moves every hour (`RETAINED_AT_STEP_MS`). A task that
   finished between the bound the tray opened with and the catalog's current
   one joins the omitted tasks while the tray is open; the tasks route answers
   only tasks finished strictly before the bound it is asked with. */
test("the open tray finds a task that crossed the hourly retention bound at the same count: the listing that starts over asks under the catalog's current bound", async () => {
  const { boardSummary } = await import("@/lib/boardSummary");
  const { CatalogFeed, until } = await import("@/hooks/olderTaskReads.fixture");
  const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
  const { requestFilesRefresh } = await import("@/lib/filesEvents");
  const { useOlderFinished } = await import("./olderFinished");
  const done = (id: string, doneAt: string) => ({ ...finished(id), doneAt, createdAt: doneAt, updatedAt: doneAt, revision: `rev-${id}` }) as BoardTask;
  const old = done("old", "2026-11-25T10:00:00.000Z");
  const replacement = done("replacement", "2026-11-28T12:30:00.000Z");
  /* The store and the clock the catalog is built from; both move below. */
  let stored = [old, replacement];
  let clock = Date.parse("2026-12-01T12:50:00.000Z");
  let catalogs = 0;
  const asked: { before: string | null; ids: string[]; returned: string[] }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = new URL(String(input), "http://localhost");
    if (url.pathname === "/api/files") {
      catalogs += 1;
      return Response.json({ files: [], workflows: [], readProjection: "board-summary", ...boardSummary({ now: clock, files: [], flows: [], pipelines: [], tasks: stored }) },
        { headers: { ETag: `"catalog-${catalogs}"` } });
    }
    const ids = url.searchParams.getAll("id");
    const before = url.searchParams.get("doneBefore");
    const tasks = stored.filter((task) => (!ids.length || ids.includes(task.id)) && Date.parse(task.doneAt!) < Date.parse(before!));
    asked.push({ before, ids, returned: tasks.map((task) => task.id) });
    return Response.json({ tasks, nextCursor: null });
  }) as typeof fetch;
  resetFilesClientCacheForTests();
  const anchor = document.createElement("button");
  const host = document.createElement("div");
  document.body.append(anchor, host);
  const root = createRoot(host);
  roots.push(root);
  function Tray() {
    const older = useOlderFinished("fixture");
    return <><CatalogFeed /><HiddenTray anchor={anchor} groups={[]} offBoard={[]} closed={[]} older={older} nowMs={clock}
      onClose={() => {}} onShowGroup={() => {}} onRestore={() => {}} onShowTask={(task) => wrote.push(task.id)} onOpenOlder={() => {}} /></>;
  }
  const rows = () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
  const count = () => document.querySelector("[data-older-count]")?.getAttribute("data-older-count") ?? null;
  try {
    flushSync(() => root.render(<Tray />));
    await until(() => document.querySelector("[data-older-more]") !== null, "the older section");
    scrollIntoView();
    await until(() => rows().length > 0, "the first page");
    expect({ rows: rows(), count: count(), asked: asked.splice(0) }).toEqual({ rows: ["old"], count: "1",
      asked: [{ before: "2026-11-28T12:00:00.000Z", ids: [], returned: ["old"] }] });

    // Twenty minutes later the old task is gone and the window stands an hour on: one task is omitted, as before.
    stored = [replacement];
    clock += 20 * 60 * 1000;
    requestFilesRefresh();
    await until(() => asked.length === 1 && document.querySelector("[data-older-more=idle]") !== null && observed !== null, "the check of the loaded row");
    expect({ rows: rows(), count: count() }).toEqual({ rows: [], count: "1" });
    scrollIntoView();
    await until(() => rows().length > 0, "the task that joined");
    expect({ rows: rows(), count: count(), more: document.querySelector("[data-older-more]") !== null, asked }).toEqual({ rows: ["replacement"], count: "1", more: false, asked: [
      { before: "2026-11-28T12:00:00.000Z", ids: ["old"], returned: [] },
      { before: "2026-11-28T13:00:00.000Z", ids: [], returned: ["replacement"] },
    ] });
  } finally {
    globalThis.fetch = realFetch;
    resetFilesClientCacheForTests();
  }
});

test("a listing keeps the bound it began with across its pages while the window moves on, so its cursor never crosses two bounds", async () => {
  const { CatalogFeed, OLDER_BOUNDS, olderTask, scriptOlderTasks, tasksAnswer, until } = await import("@/hooks/olderTaskReads.fixture");
  const { useOlderFinished } = await import("./olderFinished");
  const board = scriptOlderTasks("fixture", 3);
  const anchor = document.createElement("button");
  const host = document.createElement("div");
  document.body.append(anchor, host);
  const root = createRoot(host);
  roots.push(root);
  function Tray() {
    const older = useOlderFinished("fixture");
    return <><CatalogFeed /><HiddenTray anchor={anchor} groups={[]} offBoard={[]} closed={[]} older={older} nowMs={Date.parse("2026-12-01T12:00:00.000Z")}
      onClose={() => {}} onShowGroup={() => {}} onRestore={() => {}} onShowTask={(task) => wrote.push(task.id)} onOpenOlder={() => {}} /></>;
  }
  const rows = () => [...document.querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"));
  const last = () => { const params = new URL(board.asked.at(-1)!, "http://localhost").searchParams; return { cursor: params.get("cursor"), doneBefore: params.get("doneBefore") }; };
  try {
    flushSync(() => root.render(<Tray />));
    await until(() => document.querySelector("[data-older-more]") !== null, "the older section");
    scrollIntoView();
    await board.answer(Response.json({ tasks: [olderTask("first", "fixture")], nextCursor: "after-first" }));
    expect(last()).toEqual({ cursor: null, doneBefore: OLDER_BOUNDS[0] });
    // The window moves an hour on and the omitted tasks stand: nothing is asked, and the list is not started over.
    await board.advance(OLDER_BOUNDS[1]);
    expect(board.asked).toHaveLength(1);
    expect(rows()).toEqual(["first"]);
    scrollIntoView();
    await until(() => board.waiting() > 0, "the next page");
    expect(last()).toEqual({ cursor: "after-first", doneBefore: OLDER_BOUNDS[0] });
    await board.answer(tasksAnswer(olderTask("second", "fixture")));
    expect(rows()).toEqual(["first", "second"]);
  } finally { board.restore(); }
});
