import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PRICE_TABLE_DATE } from "@/lib/activity/tokenPrices";
import type { FileEntry } from "@/lib/types";
import type { TaskSpendAccount, TaskSpendProvider, TaskSpendSummary } from "@/lib/activity/taskLimitSpendTypes";

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  HTMLElement: dom.HTMLElement, Node: dom.Node, Event: dom.Event, KeyboardEvent: dom.KeyboardEvent, PointerEvent: dom.PointerEvent,
  CustomEvent: dom.CustomEvent, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom),
  cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  matchMedia: dom.matchMedia.bind(dom),
  IS_REACT_ACT_ENVIRONMENT: true,
});

const account = (key: string, label: string, plan: string | null, weeklyPp: number | null, tokens: number, used: number | null, sessionPp: number | null = null): TaskSpendAccount =>
  ({ key, label, plan, planTier: null, weeklyPp, tokens, basis: weeklyPp === null ? null : "measured", range: weeklyPp === null ? null : { low: weeklyPp * 0.7, high: weeklyPp * 1.3 }, budget: null,
    apiUsd: tokens / 10e6, apiPricedTokens: tokens, week: used === null ? null : { usedPercent: used, taskPp: weeklyPp }, sessionPp });
const provider = (engine: "claude" | "codex", accounts: TaskSpendAccount[], bound: TaskSpendProvider["bound"] = "approx", floor: TaskSpendProvider["floor"] = null): TaskSpendProvider => {
  const weeklyPp = accounts.reduce((sum, a) => sum + (a.weeklyPp ?? 0), 0);
  const tokens = accounts.reduce((sum, a) => sum + a.tokens, 0);
  return { engine, bound, floor, accounts, weeklyPp, tokens,
    models: tokens ? [{ model: engine === "claude" ? "claude-opus-5-5" : "gpt-6.3-astra", tokens, apiUsd: tokens / 10e6, apiPricedTokens: tokens }] : [],
    basis: bound === "tokens" ? null : "measured",
    range: bound === "tokens" ? null : { low: weeklyPp * 0.7, high: weeklyPp * 1.3 }, budgets: [], outsideBudget: false,
    apiUsd: tokens / 10e6, apiPricedTokens: tokens, unpricedModels: [], unpricedTokens: 0, issues: [] };
};

const TASKS: Record<string, TaskSpendSummary> = {
  two: { providers: [
    provider("claude", [account("claude:a", "A", "max", 2.1, 132e6, 53, 12), account("claude:b", "B", "max", 1, 61e6, 31)]),
    provider("codex", [account("codex:a", "A", "pro", 1.2, 24e6, 47), account("codex:b", "B", "pro", 0.4, 9e6, 22)]),
  ] },
  large: { providers: [
    provider("claude", [account("claude:a", "A", "max", 12.4, 610e6, 66, 12)], "floor", "before-counting"),
    provider("codex", [account("codex:a", "A", "pro", 21.3, 402e6, 74), account("codex:d", "D", "pro", 12.9, 250e6, 40)]),
  ] },
  norate: { providers: [
    { ...provider("claude", [account("unknown", "unknown", null, null, 41e6, null)], "tokens"), issues: ["planMissing"] },
    provider("codex", [account("codex:a", "A", "pro", 1, 21e6, 47)]),
  ] },
  single: { providers: [provider("codex", [{ ...account("codex:a", "Workstation", "pro", 1.4, 45e6, 61), range: { low: 1, high: 1.8 }, budget: { low: 900, mid: 1600, high: 2300, grade: "inferred" } }])] },
  counting: { providers: [] },
  noFixedLimit: { providers: [
    { ...provider("claude", [account("claude:enterprise", "C", "enterprise", null, 100e6, null)], "tokens"), issues: ["noFixedLimit"] },
  ] },
  unpriced: { providers: [
    { ...provider("claude", [], "tokens"), tokens: 100e6, apiUsd: null, unpricedTokens: 100e6, unpricedModels: ["fixture-model"] },
  ] },
  partial: { providers: [
    { ...provider("claude", [{ ...account("claude:history", "History", "max", 1.2, 200e6, null),
      apiUsd: 10, apiPricedTokens: 100e6, basis: "plan", range: { low: 0.8, high: 2 },
      budget: { low: 900, mid: 1600, high: 2300, grade: "measured" } }], "approx"),
      models: [], tokens: 200e6, apiUsd: 10, apiPricedTokens: 100e6, weeklyPp: 1.2,
      basis: "plan", range: { low: 0.8, high: 2 }, budgets: [{ low: 900, mid: 1600, high: 2300, grade: "measured" }],
      unpricedTokens: 100e6, unpricedModels: ["fixture-model"], issues: ["historicalPriceCoverage"] },
  ] },
  models: { providers: [{
    ...provider("codex", [], "tokens"), tokens: 5e6, apiUsd: 24, apiPricedTokens: 2e6,
    unpricedTokens: 3e6, unpricedModels: ["preview", "gpt-6.3-astra"],
    models: [
      { model: "gpt-6.3-astra", tokens: 3e6, apiUsd: 24, apiPricedTokens: 2e6 },
      { model: "preview", tokens: 2e6, apiUsd: null, apiPricedTokens: 0 },
    ],
  }] },
  subcent: { providers: [provider("codex", [account("codex:a", "A", "pro", null, 1000, null)])] },
  tiny: { providers: [provider("claude", [account("claude:a", "A", "max", 0.3, 17e6, null, 0.3)])] },
};

const previousFetch = globalThis.fetch;
const calls: string[] = [];
let guest = false;
let refuse = false;
/* Set by a test to hold the next answer open until it says so. */
let hold: Promise<void> | null = null;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input);
  calls.push(url);
  if (hold) { const wait = hold; hold = null; await wait; }
  if (refuse) return new Response("{}", { status: 500 });
  if (url.startsWith("/api/task-spend?")) {
    const ids = new URL(url, "http://localhost").searchParams.get("ids")!.split(",");
    const tasks = Object.fromEntries(ids.filter((id) => TASKS[id]).map((id) => [id, guest
      ? { providers: TASKS[id]!.providers.map((p) => ({ ...p, accounts: null })) }
      : TASKS[id]!]));
    return Response.json({ generatedAt: 1, tasks });
  }
  return new Response("{}", { status: 404 });
}) as unknown as typeof fetch;

const { TaskSpendMarks, PhoneTaskSpend } = await import("./TaskSpend");
const { NativeSubagentsProvider } = await import("./NativeSubagents");
const { resetTaskSpend, flushTaskSpend, pendingTaskSpendRefresh, setTaskSpendClock } = await import("./taskSpendSummaries");
/* A clock that never fires: each read runs when a test flushes it. */
setTaskSpendClock({ set: () => ({}), clear: () => {} });
const { setLocale } = await import("@/lib/i18n");

const roots: Root[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) act(() => root.unmount());
  document.body.innerHTML = "";
  resetTaskSpend();
  calls.length = 0;
  guest = false;
  refuse = false;
  hold = null;
  setLocale("en");
});
afterAll(() => {
  globalThis.fetch = previousFetch;
  setTaskSpendClock(null);
});

/* The store's pending read, run now. */
const settle = async () => {
  await act(async () => {
    await flushTaskSpend();
  });
};

function render(node: React.ReactNode): HTMLElement {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  act(() => root.render(node));
  return host;
}

async function mount(node: React.ReactNode): Promise<HTMLElement> {
  const host = render(node);
  await settle();
  return host;
}

const spendCalls = () => calls.filter((url) => url.startsWith("/api/task-spend?")).map((url) => new URL(url, "http://localhost").searchParams.get("ids")!.split(","));

const marks = (host: Element, id: string) => [...host.querySelectorAll(`[data-spend='${id}'] .spend-p`)].map((p) => [
  p.querySelector("[data-engine-mark]")?.getAttribute("data-engine-mark"), p.querySelector(".spend-n")?.textContent,
]);

async function open(id: string): Promise<HTMLElement> {
  const trigger = document.querySelector<HTMLElement>(`[data-spend='${id}']`)!;
  await act(async () => trigger.dispatchEvent(new dom.FocusEvent("focus") as unknown as Event));
  /* React listens for focusin. */
  await act(async () => trigger.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
  return document.querySelector<HTMLElement>(`[data-spend-pop='${id}']`)!;
}

test("Claude and Codex show identical icon and token badges, alone and together", async () => {
  const host = await mount(<>
    <TaskSpendMarks taskId="two" interactive />
    <TaskSpendMarks taskId="large" interactive />
    <TaskSpendMarks taskId="norate" interactive />
    <TaskSpendMarks taskId="counting" interactive />
    <TaskSpendMarks taskId="tiny" interactive />
    <TaskSpendMarks taskId="single" interactive />
  </>);
  expect(spendCalls()).toEqual([["two", "large", "norate", "counting", "tiny", "single"]]);
  expect(marks(host, "tiny")).toEqual([["claude", "17m"]]);
  expect(marks(host, "single")).toEqual([["codex", "45m"]]);
  expect(marks(host, "two")).toEqual([["claude", "193m"], ["codex", "33m"]]);
  expect(marks(host, "large")).toEqual([["claude", "610m"], ["codex", "652m"]]);
  expect(marks(host, "norate")).toEqual([["claude", "41m"], ["codex", "21m"]]);
  expect(host.querySelector("[data-spend='counting']")).toBeNull();
  expect(host.querySelector(".scale")).toBeNull();
  expect(host.querySelector("[data-spend='large']")!.getAttribute("aria-label")).toBe("Task usage: Claude 610m tokens, Codex 652m tokens");
  expect(host.querySelector("[data-spend='two']")!.getAttribute("role")).toBe("button");
});

test("a card that mounts while a read is out is asked for after the settle delay, not the next beat", async () => {
  let answer!: () => void;
  hold = new Promise<void>((resolve) => { answer = resolve; });
  render(<TaskSpendMarks taskId="two" interactive />);
  expect(pendingTaskSpendRefresh()).toBe(250);
  let first!: Promise<void>;
  act(() => { first = flushTaskSpend(); });
  /* The first read is out for «two»; «large» mounts before it answers. */
  const host = render(<TaskSpendMarks taskId="large" interactive />);
  expect(spendCalls()).toEqual([["two"]]);
  await act(async () => { answer(); await first; });
  expect(host.querySelector("[data-spend='large']")).toBeNull();
  /* The answer did not ask for it, so the next read is the settle delay away. */
  expect(pendingTaskSpendRefresh()).toBe(250);
  await settle();
  expect(spendCalls()).toEqual([["two"], ["two", "large"]]);
  expect(marks(host, "large")).toEqual([["claude", "610m"], ["codex", "652m"]]);
  /* Everything asked for: back to the slow beat. */
  expect(pendingTaskSpendRefresh()).toBe(45_000);
});

test("partly priced tiers and unpriced models retain their tokens and never add a guessed amount", async () => {
  await mount(<TaskSpendMarks taskId="models" interactive />);
  const pop = await open("models");
  expect(pop.querySelector(".pop-main")!.textContent).toBe("Codex 5m tokens · ≈$24.00 for priced tokens");
  expect(pop.querySelector("[data-spend-model='gpt-6.3-astra']")!.textContent)
    .toBe("GPT-6.3 Astra · 3m tokens · ≈$24.00 for priced tokens · No API price for 1m tokens");
  expect(pop.querySelector("[data-spend-model='preview']")!.textContent).toBe("preview · 2m tokens · No API price");
});

test("a screen reader reaches the popover's lines: the open marks are described by the bubble", async () => {
  await mount(<TaskSpendMarks taskId="two" interactive />);
  const trigger = document.querySelector<HTMLElement>("[data-spend='two']")!;
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
  await open("two");
  const described = document.getElementById(trigger.getAttribute("aria-describedby")!)!;
  expect(described.getAttribute("role")).toBe("tooltip");
  const text = described.textContent!;
  for (const line of ["193m tokens", "33m tokens", "GPT-6.3 Astra", "Opus 5.5", "API prices"] ) expect(text).toContain(line);
  await act(async () => trigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
  expect(trigger.hasAttribute("aria-describedby")).toBe(false);
});

test("a tap opens the popover and the next tap closes it: a touch pointer neither hovers it open nor focuses it open", async () => {
  await mount(<TaskSpendMarks taskId="two" interactive />);
  const trigger = document.querySelector<HTMLElement>("[data-spend='two']")!;
  const pointer = (type: string) => new dom.PointerEvent(type, { bubbles: type !== "pointerenter", pointerType: "touch" }) as unknown as Event;
  const tap = async (focus: boolean) => {
    await act(async () => trigger.dispatchEvent(pointer("pointerover")));
    await act(async () => trigger.dispatchEvent(pointer("pointerenter")));
    await act(async () => trigger.dispatchEvent(pointer("pointerdown")));
    if (focus) await act(async () => trigger.dispatchEvent(new dom.FocusEvent("focusin", { bubbles: true }) as unknown as Event));
    await act(async () => trigger.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event));
  };
  await tap(true);
  expect(document.querySelector("[data-spend-pop='two']")).not.toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  await tap(false);
  expect(document.querySelector("[data-spend-pop='two']")).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
});

const agentRow = (name: string, extra: Partial<FileEntry> = {}): FileEntry => ({
  path: `/fixture/${name}.jsonl`, conversationId: `conversation_${name}`, root: "codex-sessions", name: `${name}.jsonl`, project: "fixture", title: name,
  engine: "codex", kind: "session", fmt: "codex", parent: null, mtime: 1_800_000_000, size: 1, activity: "idle", proc: null, pid: null, model: null,
  pendingQuestion: null, waitingInput: null, ...extra,
});

test("a card whose agent started subagents opens their list behind the same marks, with the numbers under it", async () => {
  const lead = agentRow("lead");
  const helper = agentRow("Read the scanner", { spawnOrigin: "engine", parent: lead.path, activity: "live", proc: "running" });
  const opened: string[] = [];
  const onOpen = (path: string) => { opened.push(path); };
  const agents = [{ conversationId: lead.conversationId, path: lead.path }];
  const card = (id: string, files: FileEntry[]) => (
    <div className="kb"><NativeSubagentsProvider files={files} now={1_800_000_000} onOpen={onOpen}><TaskSpendMarks taskId={id} agents={agents} interactive /></NativeSubagentsProvider></div>
  );
  const host = await mount(card("two", [lead, helper]));
  const trigger = host.querySelector<HTMLElement>("[data-spend='two']")!;
  const click = (element: Element) => act(async () => { element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event); });
  const press = (key: string) => act(async () => { document.activeElement!.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as unknown as Event); });
  /* The dot is on the engine whose subagent works. */
  expect([...host.querySelectorAll(".spend-p[data-working]")].map((mark) => mark.getAttribute("data-engine"))).toEqual(["codex"]);
  expect(trigger.getAttribute("aria-label")).toContain("1 subagent, 1 working");

  await act(async () => trigger.focus());
  await press("Enter");
  const dialog = document.querySelector("[role='dialog']")!;
  expect(dialog.querySelectorAll(".subagent-row")).toHaveLength(1);
  expect(dialog.querySelector("[data-spend-pop='two']")).not.toBeNull();
  /* One surface at a time: the hover bubble gave way to the list. */
  expect(document.querySelectorAll("[data-spend-pop='two']")).toHaveLength(1);
  await press("Escape");
  expect([document.querySelector("[role='dialog']"), document.querySelector("[data-spend-pop]"), document.activeElement === trigger]).toEqual([null, null, true]);

  await click(trigger);
  await click(document.querySelector(".subagent-row")!);
  expect(opened).toEqual([helper.path]);
});

test("the closed card gains no mark: subagents of an engine without one there leave the marks as they were", async () => {
  const lead = agentRow("lead");
  const helper = agentRow("Read the scanner", { spawnOrigin: "engine", parent: lead.path, activity: "live", proc: "running" });
  const agents = [{ conversationId: null, path: lead.path }];
  const card = (id: string, files: FileEntry[]) => (
    <div className="kb"><NativeSubagentsProvider files={files} now={1_800_000_000} onOpen={() => {}}><TaskSpendMarks taskId={id} agents={agents} interactive /></NativeSubagentsProvider></div>
  );
  /* This card counts Claude tokens alone; its Codex agent has a subagent at work. */
  const plain = marks(await mount(card("tiny", [lead])), "tiny");
  const withHelper = await mount(card("tiny", [lead, helper]));
  expect(marks(withHelper, "tiny")).toEqual(plain);
  expect(withHelper.querySelector("[data-working]")).toBeNull();
  expect(withHelper.querySelector("[data-spend='tiny']")!.hasAttribute("aria-haspopup")).toBe(false);
  /* No counted tokens, no marks: with or without subagents. */
  expect((await mount(card("counting", [lead, helper]))).querySelector("[data-spend]")).toBeNull();
});

test("a single engine keeps its only total in the row and a sub-cent cost stays visible", async () => {
  const host = await mount(<PhoneTaskSpend taskId="subcent" headingClass="h" />);
  expect(host.querySelector("h2")!.textContent).toBe("Task usage");
  expect(host.querySelector(".spend-unit")!.textContent).toBe("<$0.01");
});

test("the compact popover marks estimates and shows one total token line", async () => {
  await mount(<TaskSpendMarks taskId="two" interactive />);
  const pop = await open("two");
  expect(pop).not.toBeNull();
  const text = pop.textContent!;
  expect(text).toContain("Claude 193m tokens · ≈$19.30");
  expect(text).toContain("Codex 33m tokens · ≈$3.30");
  expect(text.match(/API prices/g)).toHaveLength(1);
  expect(text).toContain(new Date(PRICE_TABLE_DATE).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" }));
  expect(text).toContain("Actual payments aren’t shown");
  expect(pop.querySelectorAll(".pop-row")).toHaveLength(2);

  expect(pop.querySelector(".pop-title")!.textContent).toBe("Task usage · 226m tokens");
  expect(pop.querySelectorAll(".pop-note")).toHaveLength(1);
  expect(pop.textContent).not.toContain("Now 12%");
  const trigger = document.querySelector<HTMLElement>("[data-spend='two']")!;
  await act(async () => trigger.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
  expect(document.querySelector("[data-spend-pop='two']")).toBeNull();
});

test("Ukrainian phone and desktop share the same model breakdown and coverage warning", async () => {
  setLocale("uk");
  guest = true;
  await mount(<><TaskSpendMarks taskId="large" interactive /><PhoneTaskSpend taskId="large" headingClass="h" /></>);
  const pop = await open("large");
  for (const root of [pop, document.querySelector("[data-phone-task-spend='large']")!]) {
    expect(root.querySelector("[data-spend-account]")).toBeNull();
    expect(root.querySelectorAll("[data-spend-model]")).toHaveLength(2);
    expect(root.textContent!.replace(/\s/g, " ")).toContain("Claude 610 млн токенів · ≈$61,00");
    expect(root.textContent).toContain("≈$65,20");
    expect(root.textContent).toContain(new Date(PRICE_TABLE_DATE).toLocaleDateString("uk-UA", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }));
    expect(root.querySelector("h2 .pop-total, .pop-title .pop-total")!.textContent!.replace(/\s/g, " ")).toContain("1,3 млрд токенів");
    expect(root.textContent).toContain("Роботу до початку обліку не враховано");
    expect(root.textContent!.match(/Фактичну оплату/g)).toHaveLength(1);
  }
});

test("the phone's face is passive, and its task screen lists the numbers; a refused read draws nothing", async () => {
  const host = await mount(<><TaskSpendMarks taskId="two" interactive={false} /><PhoneTaskSpend taskId="two" headingClass="h" /></>);
  const face = host.querySelector("[data-spend='two']")!;
  expect(face.getAttribute("role")).toBeNull();
  expect(face.getAttribute("aria-hidden")).toBe("true");
  expect(host.querySelector("[data-phone-task-spend='two'] h2")!.textContent).toBe("Task usage · 226m tokens");
  expect(host.querySelector(".phone-spend")!.textContent).not.toContain("226m");
  expect(host.querySelectorAll("[data-phone-task-spend='two'] .pop-row").length).toBe(2);

  for (const root of roots.splice(0)) act(() => root.unmount());
  resetTaskSpend();
  refuse = true;
  const refused = await mount(<TaskSpendMarks taskId="two" interactive />);
  expect(refused.querySelector("[data-spend]")).toBeNull();
});

test("legacy summaries still name unpriced models and flag partial history without subscription details", async () => {
  await mount(<><TaskSpendMarks taskId="noFixedLimit" interactive /><TaskSpendMarks taskId="unpriced" interactive /><TaskSpendMarks taskId="partial" interactive /></>);
  const noLimit = (await open("noFixedLimit")).textContent!;
  expect(noLimit).toContain("100m tokens · ≈$10.00");
  expect(noLimit).not.toContain("plan");
  const unpriced = (await open("unpriced")).textContent!;
  expect(unpriced).toContain("Claude 100m tokens · No API price");
  expect(unpriced).toContain("fixture-model");
  expect(unpriced).not.toContain("$");
  const partial = (await open("partial")).textContent!;
  expect(partial).toContain("≈$10.00 for priced tokens");
  expect(partial).toContain("No API price for 100m tokens fixture-model");
  expect(partial).toContain("Some older tokens have no separate price history");
});
