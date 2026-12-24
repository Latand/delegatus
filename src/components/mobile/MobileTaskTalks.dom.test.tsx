import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { Talk } from "@/components/kanban/taskWork";

import type { TaskTalksBoard } from "./MobileTaskTalks";

/* The task's list over a conversation on the phone's full screen: ‹ › in the
   order of its opened card, the place between them, and the whole list in a
   sheet. The records are the drawn scenes (openedCard.fixture.ts). */

const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, Node: dom.Node, HTMLElement: dom.HTMLElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout,
});
(dom as unknown as { matchMedia: (query: string) => unknown }).matchMedia = (query: string) => ({ matches: true, media: query, addEventListener() {}, removeEventListener() {} });

const { TaskTalksSheet, TaskTalksStrip } = await import("./MobileTaskTalks");
const { INVOICE_NOW, INVOICE_PROJECT } = await import("@/components/kanban/invoiceBoard.fixture");
const { openedCardRecords } = await import("@/components/kanban/openedCard.fixture");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

const { tasks, pipelines, files } = openedCardRecords("en");
const board = {
  mutations: { statuses: new Map(), edits: new Map() },
  input: { project: INVOICE_PROJECT, groups: [], manual: files, files, flows: [], reviewGroups: [], pipelines, surfacePipelines: pipelines, tasks, allTasks: tasks, drafts: [], favorites: new Set(), isolatedManualPaths: new Set(), draftBands: new Map(), seatRefs: null, now: INVOICE_NOW / 1000 },
} as unknown as TaskTalksBoard;

function mount(taskId: string, current: string) {
  const opened: string[] = [];
  let lists = 0;
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const onOpen = (talk: Talk) => opened.push(talk.key);
  flushSync(() => root.render(<>
    <TaskTalksStrip board={board} taskId={taskId} current={current} onOpen={onOpen} onOpenList={() => { lists += 1; }} />
    <TaskTalksSheet board={board} taskId={taskId} current={current} onOpen={onOpen} onClose={() => {}} />
  </>));
  return { opened, lists: () => lists };
}
const q = (selector: string) => document.querySelector<HTMLElement>(selector);
const click = (selector: string) => { expect(q(selector), selector).toBeTruthy(); flushSync(() => q(selector)!.click()); };

test("‹ › lead to the task's neighbouring conversations and the place between them opens the list", () => {
  const { opened, lists } = mount("parts", "conversation_lane-parts-plan-critic-2");
  /* The run on screen with its try, over its place in the list. */
  expect([...q("[data-talk-place]")!.children].map((line) => line.textContent)).toEqual(["Critictry 2", "2 of 16"]);
  expect([...document.querySelectorAll("[data-talk-step]")].map((step) => step.getAttribute("aria-label"))).toEqual(["Previous: Build", "Next: Design try 2"]);
  click('[data-talk-step="previous"]');
  click('[data-talk-step="next"]');
  expect(opened).toEqual(["lane-parts-plan:build:1", "lane-parts-plan:design:2"]);
  click("[data-talk-place]");
  expect(lists()).toBe(1);
});

test("at the end of the list the side with nobody further is off, and a task with one conversation has no strip", () => {
  mount("parts", "conversation_lane-parts-plan-build-1");
  expect([...document.querySelectorAll<HTMLButtonElement>("[data-talk-step]")].map((step) => step.disabled)).toEqual([true, false]);
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  mount("zeros", "conversation_talk-zeros");
  expect(q("[data-task-talks]")).toBeNull();
});

test("the sheet holds the opened card's list whole, marks the conversation on screen and opens another", () => {
  const { opened } = mount("receipt", "conversation_talk-receipt-network");
  const sheet = q(".wk-sheet")!;
  expect([...sheet.querySelectorAll<HTMLElement>("[data-work-fold]")].map((fold) => fold.dataset.open !== undefined)).toEqual([true, true, false]);
  const shown = sheet.querySelector('[aria-current="true"]')!;
  expect(shown.querySelector(".wk-about")?.textContent).toBe("The network of the three shops");
  expect(shown.getAttribute("data-state")).toBe("fail");
  click('.wk-sheet [data-talk][data-state="run"]');
  expect(opened).toHaveLength(1);
});
