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
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
  observed = null;
});
const tick = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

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
      older={{ count: 3, doneBefore: "2026-11-28T12:00:00.000Z", project: "fixture" }}
      nowMs={Date.parse("2026-12-01T12:00:00.000Z")} onClose={() => {}} onShowGroup={() => {}}
      onShowTask={(task) => shown.push(task)} onRestore={() => {}} />,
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
    await tick();
    view.render();
    expect(asked).toEqual(["/api/tasks?status=done&doneBefore=2026-11-28T12%3A00%3A00.000Z&limit=50&project=fixture"]);
    // A row the board already carries is not listed twice.
    expect([...tray().querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"))).toEqual(["one"]);

    scrollIntoView();
    await tick();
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
    await tick();
    view.render();
    const failed = tray().querySelector<HTMLElement>("[data-older-failed]");
    expect(failed?.getAttribute("role")).toBe("alert");
    fail = false;
    flushSync(() => failed!.querySelector<HTMLElement>(".show")!.click());
    await tick();
    view.render();
    expect([...tray().querySelectorAll("[data-older-task]")].map((row) => row.getAttribute("data-older-task"))).toEqual(["late"]);
    expect(tray().querySelector("[data-older-failed]")).toBeNull();
  } finally { globalThis.fetch = realFetch; }
});
