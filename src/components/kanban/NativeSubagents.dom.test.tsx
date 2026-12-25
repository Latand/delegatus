import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import type { FileEntry } from "@/lib/types";

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  HTMLElement: dom.HTMLElement, Element: dom.Element, Node: dom.Node, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, PointerEvent: dom.PointerEvent,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  matchMedia: dom.matchMedia.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { NativeSubagentsProvider, NativeSubagentsTrigger } = await import("./NativeSubagents");
const { setLocale } = await import("@/lib/i18n");

const NOW = 1_800_000_000;
const file = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  path: `/fixture/${name}.jsonl`, conversationId: `conversation_${name}`, root: "codex-sessions", name: `${name}.jsonl`, project: "fixture", title: name,
  engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: NOW - 600, size: 1, activity: "idle", proc: null, pid: null, model: null,
  pendingQuestion: null, waitingInput: null, ...extra,
});
const parent = file("parent");
const child = (name: string, extra: Partial<FileEntry> = {}) => file(name, { spawnOrigin: "engine", parent: parent.path, ...extra });
const working = child("Read the scanner", { activity: "live", authoritativeTurn: { state: "busy", source: "lifecycle", terminalAt: null }, mtime: NOW, model: "gpt-6.3-astra" });
const ended = (at: string) => ({ state: "terminal", source: "lifecycle", terminalAt: at }) as const;
/* Started first and ended first, so only the end order puts the other one above it. */
const finished = child("Check the store", { sessionStartedAt: "2026-12-24T08:00:00Z", authoritativeTurn: ended("2026-12-24T08:30:00Z") });
const second = child("Compare the layouts", { sessionStartedAt: "2026-12-24T09:00:00Z", authoritativeTurn: ended("2026-12-24T09:30:00Z") });
const lost = child("Never answered", { path: "spawn:never-answered", sessionStartedAt: "2026-12-24T07:00:00Z" });

let root: Root;
let opened: [string, HTMLElement | null][] = [];
beforeEach(() => {
  opened = [];
  const host = document.createElement("div");
  host.className = "kb";
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  document.body.innerHTML = "";
  setLocale("en");
});

const onOpen = (path: string, from: HTMLElement | null) => { opened.push([path, from]); };
const render = (files: FileEntry[], agent: FileEntry | null = parent) => act(() => root.render(
  <NativeSubagentsProvider files={files} now={NOW} onOpen={onOpen}>
    <NativeSubagentsTrigger agent={agent} name="Codex"><span data-mark="">mark</span></NativeSubagentsTrigger>
  </NativeSubagentsProvider>,
));
const trigger = () => document.querySelector<HTMLButtonElement>(".subagents-trigger")!;
const dialog = () => document.querySelector<HTMLElement>("[role='dialog']");
const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".subagent-row")];
const click = (element: Element) => act(() => { element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
const key = (name: string) => act(() => { document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }) as unknown as Event); });
const focusedRow = () => document.activeElement?.querySelector(".subagent-name")?.textContent;

test("an agent that started no subagents keeps the plain engine mark", () => {
  render([parent, file("worker", { spawnOrigin: "viewer", parent: parent.path })]);
  expect(document.querySelector("[data-mark]")).not.toBeNull();
  expect(document.querySelector("button")).toBeNull();
});

test("the engine mark opens the list: working first, then the finished, with the state, the model and a way to each transcript", () => {
  render([parent, second, lost, finished, working]);
  expect([trigger().getAttribute("aria-haspopup"), trigger().getAttribute("aria-expanded"), trigger().dataset.working]).toEqual(["dialog", "false", ""]);
  expect(trigger().getAttribute("aria-label")).toBe("Codex. 4 subagents, 1 working");
  click(trigger());
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(rows().map((row) => [row.querySelector(".subagent-name")!.textContent, row.querySelector(".subagent-state")!.textContent])).toEqual([
    ["Read the scanner", "working"], ["Compare the layouts", "done"], ["Check the store", "done"], ["Never answered", "unavailable"],
  ]);
  /* A model is named when the transcript names one. */
  expect(rows().map((row) => row.querySelector("[data-native-subagent-model]")?.textContent)).toEqual([" · GPT-6.3 Astra", undefined, undefined, undefined]);
  expect(rows().map((row) => row.disabled)).toEqual([false, false, false, true]);

  const from = trigger();
  click(rows()[2]!);
  expect(opened).toEqual([[finished.path, from]]);
  expect(dialog()).toBeNull();
});

test("the list is worked from the keyboard, and Escape hands focus back to the mark", () => {
  render([parent, lost, finished, second, working]);
  click(trigger());
  expect(focusedRow()).toBe("Read the scanner");
  key("ArrowDown");
  expect(focusedRow()).toBe("Compare the layouts");
  /* The unavailable one has nothing to open, so the keys pass it. */
  key("End");
  expect(focusedRow()).toBe("Check the store");
  key("ArrowDown");
  expect(focusedRow()).toBe("Read the scanner");
  key("Escape");
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(trigger());
});

test("a second press closes the list, and a subagent that finishes while it is open changes its row in place", () => {
  render([parent, working]);
  click(trigger());
  render([parent, { ...working, activity: "idle", authoritativeTurn: { state: "terminal", source: "lifecycle", terminalAt: "2026-12-24T10:00:00Z" } }]);
  expect(rows().map((row) => row.dataset.state)).toEqual(["closed"]);
  expect(trigger().dataset.working).toBeUndefined();
  click(trigger());
  expect(dialog()).toBeNull();
});

test("Ukrainian says the same in the interface's own words", () => {
  setLocale("uk");
  render([parent, working, finished]);
  expect(trigger().getAttribute("aria-label")).toBe("Codex. 2 підагенти, 1 працює");
  click(trigger());
  expect(dialog()!.getAttribute("aria-label")).toBe("Підагенти");
  expect(rows().map((row) => row.querySelector(".subagent-state")!.textContent)).toEqual(["працює", "готово"]);
});

/* happy-dom lays nothing out: rows of 45 px, a 28 px agent's name, 16 px lines of numbers 8 px apart, in a popover with
   room for 300 px, 268 of them once the line under the list is there. `read` answers inside that layout. */
function laidOut(read: (body: HTMLElement, more: HTMLButtonElement) => void, files: FileEntry[], agent: FileEntry | null = parent) {
  const parts = (body: HTMLElement) => {
    let top = 0;
    return [...body.querySelectorAll<HTMLElement>(".subagents-parent, .subagent-row")].map((element) => {
      const at = { element, top, bottom: top + (element.classList.contains("subagent-row") ? 45 : 28) };
      top = at.bottom;
      return at;
    });
  };
  const bodyOf = () => document.querySelector<HTMLElement>(".subagents-body")!;
  const more = () => document.querySelector<HTMLButtonElement>(".subagents-more")!;
  const own = (name: string, get: (element: HTMLElement) => number) => {
    const before = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, name);
    Object.defineProperty(dom.HTMLElement.prototype, name, { configurable: true, get() { return get(this as HTMLElement); } });
    return () => { if (before) Object.defineProperty(dom.HTMLElement.prototype, name, before); else delete (dom.HTMLElement.prototype as unknown as Record<string, unknown>)[name]; };
  };
  const contentHeight = (body: HTMLElement) => (parts(body).at(-1)?.bottom ?? 0) + (parseFloat(body.style.paddingBottom) || 0);
  const rect = dom.HTMLElement.prototype.getBoundingClientRect;
  const restore = [
    own("scrollHeight", contentHeight),
    own("offsetHeight", (element) => (element.classList.contains("subagents-more") ? 32 : 0)),
    own("clientHeight", (element) => Math.min(parseFloat(element.style.maxHeight) || Infinity, more().hidden ? 300 : 268, contentHeight(element))),
  ];
  dom.HTMLElement.prototype.getBoundingClientRect = function (this: unknown) {
    const element = this as HTMLElement;
    const body = bodyOf();
    if (element === body) return { top: 0, bottom: body.clientHeight, height: body.clientHeight } as never;
    const at = parts(body).find((part) => part.element === element) ?? { top: 0, bottom: 0 };
    return { top: at.top - body.scrollTop, bottom: at.bottom - body.scrollTop, height: at.bottom - at.top } as never;
  };
  try {
    render(files, agent);
    click(trigger());
    read(bodyOf(), more());
  } finally {
    dom.HTMLElement.prototype.getBoundingClientRect = rect;
    restore.forEach((undo) => undo());
  }
}
const shards = (count: number) => Array.from({ length: count }, (_, index) => child(`Compare shard ${index + 1}`, { authoritativeTurn: ended(`2026-12-24T09:${10 + index}:00Z`) }));

test("a list taller than its popover turns in whole pages, and the line under it counts what follows", () => {
  laidOut((body, more) => {
    /* Five rows of twelve are whole in 268 px. */
    expect([body.style.maxHeight, more.hidden, more.textContent]).toEqual(["225px", false, "7 more below"]);
    click(more);
    expect([body.scrollTop, more.textContent]).toEqual([5 * 45, "2 more below"]);
    /* The last page starts on a whole row as well, and says nothing follows. */
    click(more);
    expect([body.scrollTop, body.style.maxHeight, more.dataset.end]).toEqual([7 * 45, "225px", ""]);
  }, [parent, ...shards(12)]);
});

test("the keys bring a row onto a whole page, moving no further than it takes", () => {
  laidOut((body, more) => {
    /* Home comes back to the first row though it kept the focus while the list was turned. */
    click(more);
    expect([focusedRow(), body.scrollTop]).toEqual(["Compare shard 12", 5 * 45]);
    key("Home");
    expect(body.scrollTop).toBe(0);
    for (let step = 0; step < 5; step += 1) key("ArrowDown");
    expect([focusedRow(), body.scrollTop]).toEqual(["Compare shard 7", 45]);
    key("End");
    expect([focusedRow(), body.scrollTop]).toEqual(["Compare shard 1", 7 * 45]);
    key("ArrowUp");
    expect(body.scrollTop).toBe(7 * 45);
    key("Home");
    expect(body.scrollTop).toBe(0);
  }, [parent, ...shards(12)]);
});

test("a list left between two rows settles on the nearer one, and one that fits has no line under it", () => {
  laidOut((body) => {
    body.scrollTop = 100;
    act(() => { body.dispatchEvent(new dom.Event("scrollend") as unknown as Event); });
    expect(body.scrollTop).toBe(90);
  }, [parent, ...shards(12)]);
  act(() => root.unmount());
  root = createRoot(document.querySelector(".kb")!);
  laidOut((body, more) => expect([body.style.maxHeight, more.hidden]).toEqual(["", true]), [parent, ...shards(3)]);
});
