import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { Pipeline } from "@/lib/pipelines/types";

import type { KanbanCard } from "./kanbanModel";
import { ago, lane, longLane, member, workCard, workWords } from "./taskWork.fixture";
import { taskWork } from "./taskWork";
import { TaskWorkList, type TaskWorkListProps } from "./TaskWorkList";

/* The work of an opened card as the operator meets it: which folds are open,
   what a row says, what a press opens, and how a long list is reached. */

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, MouseEvent: dom.MouseEvent });
const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) flushSync(() => root.unmount());
  document.body.replaceChildren();
});

function mount(card: KanbanCard, props: Partial<TaskWorkListProps> = {}) {
  const opened: string[] = [];
  const words = workWords();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  const render = (of: KanbanCard) => flushSync(() => root.render(<TaskWorkList work={taskWork(words, of)} words={words} layout="card" title={of.title}
    onOpenTalk={(talk) => opened.push(talk.key)} onOpenStage={(pipeline, stage) => opened.push(`${pipeline.id}/${stage.id}`)} {...props} />));
  render(card);
  return { host, opened, render };
}
const click = (element: Element | null) => { expect(element).toBeTruthy(); flushSync(() => (element as HTMLElement).click()); };
const folds = (host: HTMLElement) => [...host.querySelectorAll<HTMLElement>("[data-work-fold]")].map((fold) => [fold.dataset.workFold, fold.dataset.open !== undefined]);
const rows = (host: Element) => [...host.querySelectorAll<HTMLElement>("[data-talk]")].map((row) => row.dataset.talk);

const moving = lane("plan", ["plan", "build", "review"], [{ stage: "plan", from: 90, to: 80, result: "Counts what is owed" }, { stage: "build", from: 60 }]);
const paused = lane("refund", ["build", "review"], [{ stage: "build", from: 150 }], { state: "paused" });
const over = lane("banks", ["build"], [{ stage: "build", from: 300, to: 290 }], { state: "completed", cursor: null, closedAt: ago(280) });

test("the pipeline that moves is open, the others are a line each, and the loose conversations follow", () => {
  const { host } = mount(workCard([moving, paused, over], [member("texts", { from: 17 })]));
  expect(folds(host)).toEqual([["plan", true], ["refund", false], ["banks", false], ["loose", true]]);
  expect([...host.querySelectorAll(".wk-name > b")].map((name) => name.textContent)).toEqual(["Pipeline plan", "Pipeline refund", "Pipeline banks", "Outside a pipeline"]);
  expect([...host.querySelectorAll(".wk-count")].map((count) => count.textContent)).toEqual(["2 conversations", "1 conversation", "1 conversation", "1 conversation"]);
  expect(rows(host)).toEqual(["plan:build:1", "plan:plan:1", "texts"]);
  click(host.querySelector('[data-work-fold="refund"] .wk-head'));
  expect(rows(host.querySelector('[data-work-fold="refund"]')!)).toEqual(["refund:build:1"]);
});

test("a row says who, when, how long and what came of it, and a press opens its conversation", () => {
  const { host, opened } = mount(workCard([moving]));
  const plan = host.querySelector<HTMLElement>('[data-talk="plan:plan:1"]')!;
  expect(plan.querySelector(".wk-who")?.textContent).toBe("Plan");
  expect(plan.querySelector(".wk-result")?.textContent).toBe("Counts what is owed");
  expect(plan.querySelector(".wk-long")?.textContent).toBe("10m");
  expect(plan.getAttribute("aria-label")).toStartWith("Plan, finished, started ");
  click(plan);
  /* What comes next stands first, and still opens its first message. */
  expect(host.querySelector("[data-full-chain] > li")?.hasAttribute("data-ahead")).toBe(true);
  click(host.querySelector('[data-ahead] [data-stage="review"]'));
  expect(opened).toEqual(["plan:plan:1", "plan/review"]);
});

test("on the phone the stages still to come are one press", () => {
  const { host, opened } = mount(workCard([lane("plan", ["plan", "build", "review", "verify"], [{ stage: "plan", from: 90, to: 80 }, { stage: "build", from: 60 }])]), { wholeNext: true });
  const presses = host.querySelectorAll("[data-ahead] button");
  expect([...presses].map((press) => press.textContent)).toEqual(["Next Review, Verify"]);
  click(presses[0]!);
  expect(opened).toEqual(["plan/review"]);
});

test("a lone pipeline of the task's own name is named by its state alone", () => {
  const { host, render } = mount(workCard([moving], [], { title: "Pipeline plan" }));
  expect(host.querySelector(".wk-name")?.textContent).toBe("Working on Build");
  render(workCard([moving], [], { title: "Another name" }));
  expect(host.querySelector(".wk-name")?.textContent).toBe("Pipeline planWorking on Build");
});

test("a task with no pipeline groups its conversations by day, the newest open", () => {
  const day = 24 * 60;
  const { host } = mount(workCard([], [member("a", { from: 13 }), member("b", { from: 34 }), member("c", { from: 353, to: 312 }), member("d", { from: day + 40, to: day }), member("e", { from: day + 90, to: day + 80, state: "killed" })]));
  expect(folds(host).map(([, open]) => open)).toEqual([true, false]);
  expect([...host.querySelectorAll(".wk-name > b")].map((name) => name.textContent)).toEqual(["Today", "Yesterday"]);
  expect([...host.querySelectorAll(".wk-now")].map((now) => now.textContent)).toEqual(["2 working now", expect.stringContaining("1 not finished")]);
  expect(rows(host)).toEqual(["a", "b", "c"]);
});

test("a list with one group says its number once, and one conversation has no order to announce", () => {
  const head = (host: HTMLElement) => host.querySelector(".wk-columns > span")?.textContent;
  const { host, render } = mount(workCard([moving]));
  expect([head(host), host.querySelector(".wk-count")]).toEqual(["2 conversations, newest first", null]);
  render(workCard([paused]));
  expect([head(host), host.querySelector(".wk-count")]).toEqual(["1 conversation", null]);
  render(workCard([], [member("a", { from: 13 })]));
  expect([head(host), host.querySelector(".wk-count")]).toEqual(["1 conversation", null]);
  render(workCard([moving], [member("a", { from: 13 })]));
  expect([head(host), host.querySelectorAll(".wk-count").length]).toEqual(["3 conversations, newest first", 2]);
});

test("a pipeline named as the task is headed by its state among others too", () => {
  const { host } = mount(workCard([moving, paused], [], { title: "Pipeline plan" }));
  expect([...host.querySelectorAll(".wk-name")].map((name) => name.querySelector("b")?.textContent)).toEqual(["Working on Build", "Pipeline refund"]);
});

test("a long list keeps its newest rows and gives the rest at one press, focus on the first of them", () => {
  const { host } = mount(workCard([longLane()]));
  expect(rows(host)).toHaveLength(8);
  const [narrow, wide] = [...host.querySelectorAll<HTMLElement>(".wk-rest")];
  /* A narrow card keeps three, a wide one eight; the width picks which of the two lines stands. */
  expect([narrow!.dataset.room, narrow!.textContent, wide!.dataset.room]).toEqual(["narrow", expect.stringContaining("17 conversations more"), "wide"]);
  expect(host.querySelectorAll("[data-late] [data-talk]")).toHaveLength(5);
  click(wide!.querySelector("button"));
  expect(rows(host)).toHaveLength(20);
  expect(host.querySelector(".wk-rest")).toBeNull();
  expect((document.activeElement as HTMLElement).dataset.talk).toBe(rows(host)[8]);
});

test("a pipeline that starts to move opens by itself, and what the operator folded stays folded", () => {
  const still = lane("plan", ["plan", "build"], [{ stage: "plan", from: 90, to: 80 }], { state: "paused" });
  const { host, render } = mount(workCard([still, paused]), { lead: "refund" });
  expect(folds(host)).toEqual([["plan", false], ["refund", true]]);
  render(workCard([moving, paused]));
  expect(folds(host)[0]).toEqual(["plan", true]);
  click(host.querySelector('[data-work-fold="plan"] .wk-head'));
  render(workCard([moving, paused]));
  expect(folds(host)[0]).toEqual(["plan", false]);
});

test("beside a conversation the list marks it, holds every row and closes an open one by its own ×", () => {
  const closed: string[] = [];
  const { host } = mount(workCard([longLane(), paused]), { layout: "list", current: "conversation_refund-build-1", open: new Set(["conversation_refund-build-1"]), onClose: (identity) => closed.push(identity) });
  expect(rows(host)).toHaveLength(21);
  expect(host.querySelector('[aria-current="true"]')?.getAttribute("data-talk")).toBe("refund:build:1");
  click(host.querySelector("[data-open-agent-close]"));
  expect(closed).toEqual(["conversation_refund-build-1"]);
  expect(host.querySelectorAll("button button")).toHaveLength(0);
});

test("what a pipeline asks stands in its own fold, and a task with no agent draws nothing", () => {
  const { host } = mount(workCard([moving, paused]), { under: (pipeline: Pipeline) => <p data-asks={pipeline.id} /> });
  expect([...host.querySelectorAll("[data-asks]")].map((node) => node.getAttribute("data-asks"))).toEqual(["plan"]);
  expect(mount(workCard([])).host.childElementCount).toBe(0);
});
