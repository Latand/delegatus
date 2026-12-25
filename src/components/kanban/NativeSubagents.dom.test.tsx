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

test("a list taller than its popover ends on a whole row and counts the rows below it", () => {
  /* happy-dom lays nothing out: rows of 45 px under a 40 px heading, in a popover with room for 300 px, 268 of them once the line under the list is there. */
  const layout = (element: HTMLElement): { top: number; bottom: number } => {
    if (element.classList.contains("subagents-body")) return { top: 0, bottom: element.clientHeight };
    const at = rows().indexOf(element as HTMLButtonElement);
    return { top: 40 + at * 45, bottom: 85 + at * 45 };
  };
  const own = (name: string, get: (element: HTMLElement) => number) => {
    const before = Object.getOwnPropertyDescriptor(dom.HTMLElement.prototype, name);
    Object.defineProperty(dom.HTMLElement.prototype, name, { configurable: true, get() { return get(this as HTMLElement); } });
    return () => { if (before) Object.defineProperty(dom.HTMLElement.prototype, name, before); else delete (dom.HTMLElement.prototype as unknown as Record<string, unknown>)[name]; };
  };
  const more = () => document.querySelector<HTMLButtonElement>(".subagents-more")!;
  const rect = dom.HTMLElement.prototype.getBoundingClientRect;
  const restore = [
    own("scrollHeight", () => 40 + rows().length * 45),
    own("clientHeight", (element) => Math.min(parseFloat(element.style.maxHeight) || Infinity, more().hidden ? 300 : 268, 40 + rows().length * 45)),
  ];
  dom.HTMLElement.prototype.getBoundingClientRect = function (this: unknown) { return layout(this as HTMLElement) as never; };
  try {
    const many = Array.from({ length: 12 }, (_, index) => child(`Compare shard ${index + 1}`, { authoritativeTurn: ended(`2026-12-24T09:${10 + index}:00Z`) }));
    render([parent, ...many]);
    click(trigger());
    expect([document.querySelector<HTMLElement>(".subagents-body")!.style.maxHeight, more().hidden, more().textContent]).toEqual(["265px", false, "7 more below"]);
    render([parent, ...many.slice(0, 3)]);
    expect([document.querySelector<HTMLElement>(".subagents-body")!.style.maxHeight, more().hidden]).toEqual(["", true]);
  } finally {
    dom.HTMLElement.prototype.getBoundingClientRect = rect;
    restore.forEach((undo) => undo());
  }
});
