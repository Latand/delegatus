import { afterAll, afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act, useRef } from "react";
import { createRoot, type Root } from "react-dom/client";

import { PRICE_TABLE_DATE } from "@/lib/activity/tokenPrices";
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
const { SpendFlap, SpendTokens, spendRows, useSpendFlap } = await import("./TaskSpendFlap");
const { resetTaskSpend, flushTaskSpend, pendingTaskSpendRefresh, setTaskSpendClock, useTaskSpend } = await import("./taskSpendSummaries");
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

/** The two halves of a card's spend, the way the board card holds them. */
function SpendCard({ taskId }: { taskId: string }) {
  const ref = useRef<HTMLElement>(null);
  const flap = useSpendFlap(ref);
  const summary = useTaskSpend(taskId);
  return (
    <article ref={ref} data-card={taskId}>
      {summary?.providers.length ? <SpendTokens taskId={taskId} summary={summary} flap={flap} place="foot" /> : null}
      {flap.open && summary ? <SpendFlap taskId={taskId} summary={summary} /> : null}
    </article>
  );
}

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

const marks = (host: Element, id: string) => [...host.querySelectorAll(`[data-spend='${id}'] [data-engine]`)].map((p) => [p.getAttribute("data-engine"), p.textContent]);
const pop = (id: string) => document.querySelector<HTMLElement>(`[data-spend-pop='${id}']`);
const press = async (id: string) => {
  await act(async () => document.querySelector<HTMLElement>(`[data-spend='${id}']`)!.click());
  return pop(id);
};
/* The table as it reads: its name, its tokens and its price, row by row. */
const cells = (flap: HTMLElement, part: "tbody" | "tfoot") => [...flap.querySelectorAll(`${part} tr`)].map((row) => [...row.children].map((cell) => (cell.textContent ?? "").replace(/\s/g, " ")));

test("the tokens stand beside the title as one number per engine and name themselves to a screen reader; a task with no counted work shows nothing", async () => {
  const host = await mount(<>{["two", "large", "norate", "counting", "tiny", "single"].map((id) => <SpendCard key={id} taskId={id} />)}</>);
  expect(spendCalls()).toEqual([["two", "large", "norate", "counting", "tiny", "single"]]);
  expect(marks(host, "tiny")).toEqual([["claude", "17m"]]);
  expect(marks(host, "single")).toEqual([["codex", "45m"]]);
  expect(marks(host, "two")).toEqual([["claude", "193m"], ["codex", "33m"]]);
  expect(marks(host, "large")).toEqual([["claude", "610m"], ["codex", "652m"]]);
  expect(marks(host, "norate")).toEqual([["claude", "41m"], ["codex", "21m"]]);
  expect(host.querySelector("[data-spend='counting']")).toBeNull();
  const tokens = host.querySelector("[data-spend='large']")!;
  expect(tokens.tagName).toBe("BUTTON");
  expect(tokens.getAttribute("aria-label")).toBe("Task usage: Claude 610m tokens, Codex 652m tokens");
});

test("a card that mounts while a read is out is asked for after the settle delay, not the next beat", async () => {
  let answer!: () => void;
  hold = new Promise<void>((resolve) => { answer = resolve; });
  render(<SpendCard taskId="two" />);
  expect(pendingTaskSpendRefresh()).toBe(250);
  let first!: Promise<void>;
  act(() => { first = flushTaskSpend(); });
  /* The first read is out for «two»; «large» mounts before it answers. */
  const host = render(<SpendCard taskId="large" />);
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
  await mount(<SpendCard taskId="models" />);
  const flap = (await press("models"))!;
  expect(cells(flap, "tbody")).toEqual([
    ["GPT-6.3 Astra", "3m", "≈$24.00 for priced tokens"],
    ["preview", "2m", "no price yet"],
  ]);
  expect(cells(flap, "tfoot")).toEqual([["Totalwithout preview", "5m", "≈$24.00 for priced tokens"]]);
});

test("a press keeps the spend open until the next one or Escape, and the button says which", async () => {
  await mount(<SpendCard taskId="two" />);
  const tokens = document.querySelector<HTMLElement>("[data-spend='two']")!;
  expect(tokens.getAttribute("aria-expanded")).toBe("false");
  const flap = (await press("two"))!;
  expect(tokens.getAttribute("aria-expanded")).toBe("true");
  expect(flap.getAttribute("role")).toBe("region");
  expect(flap.getAttribute("aria-label")).toBe("Task usage");
  /* It folds out inside its own card, and leaving the card does not take away what a press opened. */
  expect(flap.closest("[data-card]")?.getAttribute("data-card")).toBe("two");
  await act(async () => document.querySelector("[data-card]")!.dispatchEvent(new dom.PointerEvent("pointerleave") as unknown as Event));
  expect(pop("two")).not.toBeNull();
  expect(await press("two")).toBeNull();
  expect(tokens.getAttribute("aria-expanded")).toBe("false");
  await press("two");
  await act(async () => document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
  expect(pop("two")).toBeNull();
});

test("a mouse that rests on the tokens opens the spend and leaving the card takes it away; a finger never opens it by hovering", async () => {
  await mount(<SpendCard taskId="two" />);
  const tokens = document.querySelector<HTMLElement>("[data-spend='two']")!;
  const over = (pointerType: string) => act(async () => { tokens.dispatchEvent(new dom.PointerEvent("pointerover", { bubbles: true, pointerType }) as unknown as Event); await new Promise((resolve) => setTimeout(resolve, 260)); });
  await over("touch");
  expect(pop("two")).toBeNull();
  await over("mouse");
  expect(pop("two")).not.toBeNull();
  await act(async () => document.querySelector("[data-card]")!.dispatchEvent(new dom.PointerEvent("pointerleave") as unknown as Event));
  expect(pop("two")).toBeNull();
});

test("a single engine keeps its only total in the row and a sub-cent cost stays visible", async () => {
  const host = await mount(<PhoneTaskSpend taskId="subcent" headingClass="h" />);
  expect(host.querySelector("h2")!.textContent).toBe("Task usage");
  expect(host.querySelector(".spend-unit")!.textContent).toBe("<$0.01");
});

test("the table holds one row per model and one total, and says whose prices they are", async () => {
  await mount(<SpendCard taskId="two" />);
  const flap = (await press("two"))!;
  expect(cells(flap, "tbody")).toEqual([["Opus 5.5", "193m", "≈$19.30"], ["GPT-6.3 Astra", "33m", "≈$3.30"]]);
  expect(cells(flap, "tfoot")).toEqual([["Total", "226m", "≈$22.60"]]);
  const caption = flap.querySelector("caption")!.textContent!;
  expect(caption).toContain(new Date(PRICE_TABLE_DATE).toLocaleDateString("en-GB", { dateStyle: "medium", timeZone: "UTC" }));
  expect(caption).toContain("Actual payments aren’t shown");
});

test("tokens an engine counted with no model beside them keep a row of their own", () => {
  const rows = spendRows({ providers: [{ ...TASKS.models!.providers[0]!, tokens: 9e6 }] });
  expect(rows.map((row) => [row.model, row.tokens, row.usd])).toEqual([["gpt-6.3-astra", 3e6, 24], ["preview", 2e6, null], [null, 4e6, null]]);
});

test("Ukrainian phone and desktop name the same models, prices and missing history", async () => {
  setLocale("uk");
  guest = true;
  await mount(<><SpendCard taskId="large" /><PhoneTaskSpend taskId="large" headingClass="h" /></>);
  const flap = (await press("large"))!;
  const phone = document.querySelector("[data-phone-task-spend='large']")!;
  for (const root of [flap, phone]) {
    const text = root.textContent!.replace(/\s/g, " ");
    expect(root.querySelector("[data-spend-account]")).toBeNull();
    expect(root.querySelectorAll("[data-spend-model]")).toHaveLength(2);
    expect(text).toContain("≈$61,00");
    expect(text).toContain("≈$65,20");
    expect(text).toContain(new Date(PRICE_TABLE_DATE).toLocaleDateString("uk-UA", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" }).replace(/\s/g, " "));
    expect(text).toContain("Роботу до початку обліку не враховано");
    expect(text.match(/Фактичну оплату/g)).toHaveLength(1);
  }
  expect(cells(flap, "tfoot")[0]![1]).toBe("1,3 млрд");
  expect(phone.querySelector("h2")!.textContent!.replace(/\s/g, " ")).toContain("1,3 млрд токенів");
});

test("the phone's face is passive, and its task screen lists the numbers; a refused read draws nothing", async () => {
  const host = await mount(<><TaskSpendMarks taskId="two" /><PhoneTaskSpend taskId="two" headingClass="h" /></>);
  const face = host.querySelector("[data-spend='two']")!;
  expect(face.getAttribute("role")).toBeNull();
  expect(face.getAttribute("aria-hidden")).toBe("true");
  expect(host.querySelector("[data-phone-task-spend='two'] h2")!.textContent).toBe("Task usage · 226m tokens");
  expect(host.querySelector(".phone-spend")!.textContent).not.toContain("226m");
  expect(host.querySelectorAll("[data-phone-task-spend='two'] .pop-row").length).toBe(2);

  for (const root of roots.splice(0)) act(() => root.unmount());
  resetTaskSpend();
  refuse = true;
  const refused = await mount(<SpendCard taskId="two" />);
  expect(refused.querySelector("[data-spend]")).toBeNull();
});

test("an older aggregate with no models keeps its engine's total and flags the history it lacks", async () => {
  await mount(<><SpendCard taskId="unpriced" /><SpendCard taskId="partial" /></>);
  expect(cells((await press("unpriced"))!, "tbody")).toEqual([["Claude", "100m", "no price yet"]]);
  expect(pop("unpriced")!.textContent).not.toContain("$");
  const partial = (await press("partial"))!;
  expect(cells(partial, "tbody")).toEqual([["Claude", "200m", "≈$10.00 for priced tokens"]]);
  expect(partial.textContent).toContain("Some older tokens have no separate price history");
});
