import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import { getLocale, setLocale } from "@/lib/i18n";
import type { BurndownPayload, BurndownSeries, EngineLimits } from "@/lib/types";

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  MouseEvent: dom.MouseEvent,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  localStorage: dom.localStorage,
});

const { BurndownPanel, popoverSpot } = await import("./BurndownPanel");

const NOW = Math.round(Date.now() / 1000);

let payload: BurndownPayload;
let fetchUrls: string[] = [];
let fetchFails = false;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  fetchUrls.push(String(input));
  if (fetchFails) return new Response("{}", { status: 500 });
  return new Response(JSON.stringify(payload), { status: 200, headers: { "content-type": "application/json" } });
}) as unknown as typeof fetch;

/** A weekly series with real history, as the Codex backfill produces it. */
function weeklySeries(): BurndownSeries {
  return {
    windowStart: NOW - 5 * 86_400,
    resetsAt: NOW + 2 * 86_400,
    windowSeconds: 7 * 24 * 3600,
    samples: [
      { t: NOW - 7_200, remaining: 70 },
      { t: NOW - 3_600, remaining: 55 },
      { t: NOW, remaining: 48 },
    ],
  };
}

/** The horizon the plan does not report at all: nothing to chart, ever. */
function unreportedSeries(windowSeconds: number): BurndownSeries {
  return { windowStart: null, resetsAt: null, windowSeconds, samples: [], windowUnreported: true };
}

let root: Root | null = null;
afterEach(async () => {
  localStorage.removeItem("llvProto.limitsGrid");
  fetchUrls = [];
  fetchFails = false;
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
});

async function render(props: { accountId?: string; accountLabel?: string; reading?: EngineLimits | null; engine?: "claude" | "codex"; onClose?: () => void } = {}): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const engine = props.engine ?? "codex";
  await act(async () => {
    root = createRoot(host);
    root.render(<BurndownPanel engine={engine} label={engine === "codex" ? "Codex" : "Claude"} plan="pro" accountId={props.accountId ?? "account-a"} accountLabel={props.accountLabel ?? "Account A"} reading={props.reading ?? null} onClose={props.onClose ?? (() => {})} />);
  });
  return host;
}

/** Paths drawn inside the plot itself; the panel's close icon is an svg too. */
function chartPaths(host: HTMLElement): number {
  const chart = host.querySelector('svg[role="img"]');
  return chart ? chart.querySelectorAll("path").length : 0;
}

function drawn(host: HTMLElement, kind: "known" | "estimated"): number {
  return host.querySelectorAll(`svg[role="img"] [data-burndown-${kind}]`).length;
}

function payloadFor(engine: "claude" | "codex", accountId: string, weekly: BurndownSeries, session: BurndownSeries = unreportedSeries(5 * 3600)): BurndownPayload {
  const series = { session, weekly };
  return {
    claude: engine === "claude" ? series : null,
    codex: engine === "codex" ? series : null,
    claudeAccountId: engine === "claude" ? accountId : null,
    codexAccountId: engine === "codex" ? accountId : null,
    historySince: null,
  };
}

/** A dense, fresh weekly series that opens at the window start. */
function denseSeries(): BurndownSeries {
  const windowStart = NOW - 2 * 3600;
  return {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    // One reading every ten minutes: every gap is inside the solid threshold.
    samples: Array.from({ length: 13 }, (_, i) => ({ t: windowStart + i * 600, remaining: 100 - i })).concat([{ t: NOW, remaining: 84 }]),
  };
}

function tab(host: HTMLElement, name: string): HTMLElement {
  const found = [...host.querySelectorAll('[role="tab"]')].find((node) => (node.textContent ?? "").trim() === name);
  if (!found) throw new Error(`no tab labelled ${name} among ${[...host.querySelectorAll('[role="tab"]')].map((n) => n.textContent).join(", ")}`);
  return found as unknown as HTMLElement;
}

test("a Codex account with weekly history draws the weekly curve instead of claiming no history", async () => {
  payload = {
    claude: null,
    codex: { session: unreportedSeries(5 * 3600), weekly: weeklySeries() },
    claudeAccountId: null,
    codexAccountId: "account-a",
    historySince: new Date((NOW - 8 * 86_400) * 1000).toISOString(),
  };
  const host = await render();
  // The readings an hour apart are separate solid points joined by dashed gaps, with a dashed lead from the window's opening.
  expect(drawn(host, "known")).toBe(3);
  expect(drawn(host, "estimated")).toBe(3);
  expect(host.textContent ?? "").not.toContain("No history yet");
});

test("the 5h tab names the missing window instead of showing a generic empty state", async () => {
  payload = {
    claude: null,
    codex: { session: unreportedSeries(5 * 3600), weekly: weeklySeries() },
    claudeAccountId: null,
    codexAccountId: "account-a",
    historySince: new Date((NOW - 8 * 86_400) * 1000).toISOString(),
  };
  const host = await render();
  await act(async () => { tab(host, "5h").click(); });
  const text = host.textContent ?? "";
  expect(text).toContain("reports no 5h window");
  expect(text).not.toContain("No history yet");
  expect(chartPaths(host)).toBe(0);
});

test("each tab is named by the horizon its own series carries", async () => {
  // A series whose window is a week long is labelled "Week" wherever it sits,
  // so a weekly-horizon value is never presented as a 5-hour figure (#606).
  payload = {
    claude: null,
    codex: { session: { ...weeklySeries(), windowSeconds: 7 * 24 * 3600 }, weekly: weeklySeries() },
    claudeAccountId: null,
    codexAccountId: "account-a",
    historySince: null,
  };
  const host = await render();
  const labels = [...host.querySelectorAll('[role="tab"]')].map((node) => (node.textContent ?? "").trim());
  expect(labels).toEqual(["Week", "Week"]);
});

test("a history response for another account is not charted under this one", async () => {
  payload = {
    claude: null,
    codex: { session: unreportedSeries(5 * 3600), weekly: weeklySeries() },
    claudeAccountId: null,
    codexAccountId: "account-b",
    historySince: null,
  };
  const host = await render();
  expect(host.textContent ?? "").toContain("Loading history…");
  expect(chartPaths(host)).toBe(0);
});

test("a non-active account is fetched by engine and id, named in the header and charted", async () => {
  payload = payloadFor("claude", "acct-b", denseSeries());
  const host = await render({ engine: "claude", accountId: "acct-b", accountLabel: "Account B" });
  expect(fetchUrls).toEqual(["/api/limits/history?engine=claude&account=acct-b"]);
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-label")).toBe("Open Claude · Account B burndown chart");
  expect(host.textContent ?? "").toContain("Claude · Account B");
  expect(drawn(host, "known")).toBe(1);
  expect(drawn(host, "estimated")).toBe(0);
  expect(host.textContent ?? "").toContain("84% left");
});

test("a mid-week gap and a late first sample draw dashed segments beside the solid ones", async () => {
  const windowStart = NOW - 3 * 86_400;
  payload = payloadFor("codex", "account-a", {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: [
      { t: windowStart + 86_400, remaining: 80 },
      { t: windowStart + 86_400 + 600, remaining: 78 },
      { t: NOW - 600, remaining: 40 },
      { t: NOW, remaining: 39 },
    ],
  });
  const host = await render();
  // Two solid runs around the gap; the lead from the window's opening and the gap itself are dashed.
  expect(drawn(host, "known")).toBe(2);
  expect(drawn(host, "estimated")).toBe(2);
  expect(host.textContent ?? "").toContain("39% left");
  expect(host.textContent ?? "").toContain("estimated");
});

test("a stale observation continues as a dashed line to now with an approximate readout and no pace claim", async () => {
  const windowStart = NOW - 3 * 86_400;
  payload = payloadFor("codex", "account-a", {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: [
      { t: NOW - 6 * 3600 - 600, remaining: 62 },
      { t: NOW - 6 * 3600, remaining: 60 },
    ],
  });
  const host = await render();
  const text = host.textContent ?? "";
  expect(drawn(host, "estimated")).toBeGreaterThanOrEqual(1);
  expect(text).toContain("≈60% left");
  expect(text).not.toContain("burning fast");
  expect(text).not.toContain("room to spare");
  expect(text).not.toContain("on even pace");
  expect(text).not.toContain("at this rate");
});

test("an account nobody has read still shows the axes and an estimated level at 100%", async () => {
  const windowStart = NOW - 3 * 86_400;
  payload = payloadFor("codex", "account-a", { windowStart: null, resetsAt: null, windowSeconds: 7 * 86_400, samples: [], lastReading: null });
  void windowStart;
  const host = await render();
  expect(host.querySelector('svg[role="img"]')).not.toBeNull();
  expect(drawn(host, "known")).toBe(0);
  expect(drawn(host, "estimated")).toBe(1);
  const text = host.textContent ?? "";
  expect(text).toContain("No reading for this account yet");
  expect(text).not.toContain("No history yet");
});

test("a window that reset after the last reading is drawn as an assumed-full estimate", async () => {
  const windowStart = NOW - 3_600;
  payload = payloadFor("codex", "account-a", {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: [],
    lastReading: { t: NOW - 2 * 86_400, remaining: 12 },
  });
  const host = await render();
  expect(drawn(host, "estimated")).toBe(1);
  expect(host.textContent ?? "").toContain("The window reset after the last reading");
});

test("a failed history request still draws the chart from the row's own reading", async () => {
  fetchFails = true;
  const reading: EngineLimits = {
    session: null,
    weekly: { usedPercent: 35, resetsAt: NOW + 4 * 86_400, observedAt: NOW - 120, windowMinutes: 10_080 },
    plan: "pro",
    capturedAt: NOW - 120,
  };
  const host = await render({ reading });
  expect(host.querySelector('svg[role="img"]')).not.toBeNull();
  expect(drawn(host, "known")).toBe(1);
  expect(host.textContent ?? "").toContain("65% left");
  expect(host.textContent ?? "").toContain("Couldn't load history.");
});

test("a failed history request with no reading still draws an estimated chart", async () => {
  fetchFails = true;
  const host = await render();
  expect(host.querySelector('svg[role="img"]')).not.toBeNull();
  expect(drawn(host, "estimated")).toBe(1);
  expect(host.textContent ?? "").not.toContain("No history yet");
});

test("a plan with no weekly window opens on the 5h tab", async () => {
  payload = payloadFor("codex", "account-a", unreportedSeries(7 * 86_400), { ...denseSeries(), windowSeconds: 5 * 3600, resetsAt: NOW + 3 * 3600, windowStart: NOW - 2 * 3600 });
  const host = await render();
  const selected = [...host.querySelectorAll('[role="tab"]')].find((node) => node.getAttribute("aria-selected") === "true");
  expect((selected?.textContent ?? "").trim()).toBe("5h");
  expect(drawn(host, "known")).toBe(1);
});

test("the legend keys draw the chart's own dashes: estimated and even pace dashed, remaining solid", async () => {
  payload = {
    claude: null,
    codex: { session: unreportedSeries(5 * 3600), weekly: weeklySeries() },
    claudeAccountId: null,
    codexAccountId: "account-a",
    historySince: null,
  };
  const host = await render();
  const dash = (kind: string) => host.querySelector(`[data-burndown-key="${kind}"] line`)?.getAttribute("stroke-dasharray") ?? null;
  expect(drawn(host, "estimated")).toBeGreaterThan(0);
  expect(dash("estimated")).toBe("2 3");
  expect(dash("ideal")).toBe("4 3");
  expect(dash("actual")).toBeNull();
  // The estimated key shows exactly the dash the chart's estimated segment carries.
  expect(host.querySelector("svg[role=img] [data-burndown-estimated]")?.getAttribute("stroke-dasharray")).toBe(dash("estimated"));
});

test("the level of an account nobody has read is a dashed line inside the plot, and the legend keys only what is drawn", async () => {
  payload = payloadFor("codex", "account-a", { windowStart: null, resetsAt: null, windowSeconds: 7 * 86_400, samples: [], lastReading: null });
  const host = await render();
  const level = host.querySelector("svg[role=img] [data-burndown-estimated]");
  const frame = host.querySelector("svg[role=img] rect");
  expect(level).not.toBeNull();
  // A path "M x,y L x,y": the level's y sits clear of the frame's top edge and bottom edge.
  const y = Number(/M [\d.]+,([\d.]+)/u.exec(level?.getAttribute("d") ?? "")?.[1]);
  const top = Number(frame?.getAttribute("y"));
  const bottom = top + Number(frame?.getAttribute("height"));
  expect(y).toBeGreaterThan(top + 3);
  expect(y).toBeLessThan(bottom);
  expect(host.querySelector('[data-burndown-key="estimated"]')).not.toBeNull();
  expect(host.querySelector('[data-burndown-key="actual"]')).toBeNull();
  expect(host.querySelector('[data-burndown-key="ideal"]')).toBeNull();
  // The note's closing "100%" never wraps onto a line of its own.
  expect(host.textContent ?? "").toContain("drawn at\u00a0100%");
});

test("a stale reading from another calendar day names its day, in either language's own word order", async () => {
  const windowStart = NOW - 3 * 86_400;
  const stale = (): BurndownPayload => payloadFor("codex", "account-a", {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: [{ t: NOW - 31 * 3600 - 600, remaining: 62 }, { t: NOW - 31 * 3600, remaining: 60 }],
  });
  const previous = getLocale();
  try {
    payload = stale();
    const en = await render();
    expect(en.textContent ?? "").toMatch(/last reading on\u00a0[^\s]+\u00a0\d+\u00a0at\u00a0\d\d:\d\d/u);
    await act(async () => { root?.unmount(); });
    root = null;
    document.body.replaceChildren();
    setLocale("uk");
    payload = stale();
    const uk = await render();
    expect(uk.textContent ?? "").toMatch(/зчитування \d+\u00a0[^\s]+\u00a0о\u00a0\d\d:\d\d/u);
  } finally {
    setLocale(previous);
  }
});

test("readings that stand alone are keyed with a dot, and a solid run with a line", async () => {
  const windowStart = NOW - 3 * 86_400;
  const alone: BurndownSeries = {
    windowStart,
    resetsAt: windowStart + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: [{ t: NOW - 2.5 * 86_400, remaining: 98 }, { t: NOW - 1.2 * 86_400, remaining: 97 }],
  };
  payload = payloadFor("codex", "account-a", alone);
  const isolated = await render();
  expect(isolated.querySelector('[data-burndown-key="actual"] circle')).not.toBeNull();
  expect(isolated.querySelector('[data-burndown-key="actual"] line')).toBeNull();
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
  payload = payloadFor("codex", "account-a", denseSeries());
  const run = await render();
  expect(run.querySelector('[data-burndown-key="actual"] line')).not.toBeNull();
});

/* ------------------------------------------------- 5-hour windows on the week */

const H = 3600;
const GRID_START = NOW - 72 * H;

/** A week with four windows (a hit by both sources, one that ended early, the
    one after it, the running one), a no-readings gap and old readings with no reset moment. */
function gridWeekly(over: Partial<BurndownSeries> = {}): BurndownSeries {
  return {
    windowStart: GRID_START,
    resetsAt: GRID_START + 7 * 86_400,
    windowSeconds: 7 * 86_400,
    samples: Array.from({ length: 73 }, (_, i) => ({ t: GRID_START + i * H, remaining: 100 - i * 0.5 })),
    fiveHour: {
      windowSeconds: 5 * H,
      windows: [
        { start: NOW - 30 * H, end: NOW - 25 * H, endedAt: NOW - 25 * H, usedPercent: 100, firstReadingAt: NOW - 30 * H + 120, lastReadingAt: NOW - 25 * H - 120, readings: 60, hit: { at: NOW - 26 * H, sources: ["reading", "provider-event"] } },
        { start: NOW - 20 * H, end: NOW - 15 * H, endedAt: NOW - 17 * H, usedPercent: 40, firstReadingAt: NOW - 20 * H + 120, lastReadingAt: NOW - 17 * H - 120, readings: 36, hit: null },
        { start: NOW - 17 * H, end: NOW - 12 * H, endedAt: NOW - 12 * H, usedPercent: 22, firstReadingAt: NOW - 17 * H + 120, lastReadingAt: NOW - 12 * H - 120, readings: 60, hit: null },
        { start: NOW - 2 * H, end: NOW + 3 * H, endedAt: NOW + 3 * H, usedPercent: 29, firstReadingAt: NOW - 2 * H + 120, lastReadingAt: NOW - 60, readings: 24, hit: null },
      ],
      noData: [
        { from: GRID_START, to: GRID_START + 3 * H, reason: "no-reset-moment" },
        { from: NOW - 10 * H, to: NOW - 6 * H, reason: "no-readings" },
      ],
    },
    hits: [],
    ...over,
  };
}

/* The grid's stretches, oldest first: no reset moment, idle, hit window, idle,
   early-ended window, the window after it, idle, no readings, idle, running window. */

function plotOf(): HTMLElement {
  const plot = document.querySelector<HTMLElement>("[data-burndown-plot]");
  if (!plot) throw new Error("no 5-hour grid plot");
  return plot;
}

async function key(name: string, target: Element = plotOf()): Promise<void> {
  await act(async () => { target.dispatchEvent(new dom.KeyboardEvent("keydown", { key: name, bubbles: true }) as unknown as Event); });
}

function popover(): { state: string | null; tone: string | null; lines: string[] } | null {
  const node = document.querySelector("[data-burndown-window-popover]");
  if (!node) return null;
  return {
    state: node.getAttribute("data-state"),
    tone: node.getAttribute("data-tone"),
    lines: [...node.querySelectorAll("[data-line]")].map((line) => (line.textContent ?? "").trim()),
  };
}

test("the weekly chart draws one mark per 5-hour window, the hatch with its reason and the hit with its sources", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  const host = await render({ engine: "claude" });
  const chart = host.querySelector('svg[role="img"]')!;
  expect(chart.getAttribute("data-proto-grid-variant")).toBe("1");
  expect(chart.querySelectorAll("[data-burndown-window]")).toHaveLength(4);
  expect([...chart.querySelectorAll("[data-burndown-nodata]")].map((node) => node.getAttribute("data-reason"))).toEqual(["no-reset-moment", "no-readings"]);
  expect([...chart.querySelectorAll("[data-burndown-hit]")].map((node) => node.getAttribute("data-source"))).toEqual(["both"]);
  // The frame stays the plot's first rect, which the drivers measure levels against.
  expect(chart.querySelector("rect")?.getAttribute("class")).toContain("stroke-border");
  for (const kind of ["window", "nodata", "hit"]) expect(host.querySelector(`[data-burndown-key="${kind}"]`)).not.toBeNull();
  expect(host.textContent ?? "").toContain("5h window");
  expect(host.textContent ?? "").toContain("no data");
  expect(host.textContent ?? "").toContain("limit hit");
  expect(plotOf().getAttribute("aria-label")).toBe("5-hour windows, arrow keys move");
  expect(popover()).toBeNull();
});

test("keys walk the stretches: End is the running window, arrows step, Home is the first, and Escape closes the popover before the dialog", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  let closed = 0;
  await render({ engine: "claude", onClose: () => { closed++; } });
  await key("End");
  expect(popover()?.state).toBe("running");
  expect(popover()?.tone).toBe("accent");
  expect(popover()?.lines[0]).toBe("29% used · running");
  expect(popover()?.lines[1]).toMatch(/^(.+, )?\d\d:\d\d – (.+, )?\d\d:\d\d$/u);
  expect(popover()?.lines[2]).toBe("ends in 3h");
  expect(popover()?.lines).toHaveLength(3);
  expect(plotOf().getAttribute("aria-describedby")).toBe(document.querySelector('[role="tooltip"]')?.id ?? "missing");
  await key("ArrowLeft");
  expect(popover()?.state).toBe("idle");
  expect(popover()?.tone).toBe("hollow");
  expect(popover()?.lines[0]).toBe("No 5-hour window open");
  await key("ArrowLeft");
  expect(popover()?.state).toBe("no-readings");
  expect(popover()?.lines[0]).toBe("No readings");
  expect(popover()?.lines[2]).toBe("5-hour windows here are unknown");
  await key("Home");
  expect(popover()?.state).toBe("no-reset-moment");
  expect(popover()?.lines[0]).toBe("No 5-hour window data");
  expect(popover()?.lines[2]).toMatch(/^Readings before .+ carry no reset time$/u);
  // The first stretch stays first.
  await key("ArrowLeft");
  expect(popover()?.state).toBe("no-reset-moment");
  await key("Escape");
  expect(popover()).toBeNull();
  expect(closed).toBe(0);
  expect(document.querySelector("[data-burndown-dialog]")).not.toBeNull();
  await key("Escape");
  expect(closed).toBe(1);
});

test("an open popover takes the first Escape even when focus sits elsewhere in the dialog", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  let closed = 0;
  await render({ engine: "claude", onClose: () => { closed++; } });
  await key("End");
  const close = document.querySelector('[data-burndown-dialog] button[aria-label="Close chart"]')!;
  await key("Escape", close);
  expect(popover()).toBeNull();
  expect(closed).toBe(0);
  await key("Escape", close);
  expect(closed).toBe(1);
});

test("the popover is status first: a hit names its moment and sources, an early end says so", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  await key("Home");
  await key("ArrowRight");
  await key("ArrowRight");
  expect(popover()?.state).toBe("hit");
  expect(popover()?.tone).toBe("danger");
  expect(popover()?.lines[0]).toMatch(/^5-hour limit hit .*at\u00a0\d\d:\d\d$/u);
  expect(popover()?.lines.slice(1, 3)).toEqual(["from a reading: 100% used", "the provider refused a request"]);
  expect(popover()?.lines).toHaveLength(4);
  await key("ArrowRight");
  await key("ArrowRight");
  expect(popover()?.state).toBe("ended");
  expect(popover()?.tone).toBe("muted");
  expect(popover()?.lines[0]).toBe("40% used");
  expect(popover()?.lines[2]).toBe("ended early");
  await key("ArrowRight");
  expect(popover()?.lines[0]).toBe("22% used");
  expect(popover()?.lines).toHaveLength(2);
});

test("a window read only part of the way adds the span its readings cover as a third line", async () => {
  const weekly = gridWeekly();
  weekly.fiveHour!.windows[2] = { ...weekly.fiveHour!.windows[2]!, firstReadingAt: NOW - 15 * H, lastReadingAt: NOW - 13 * H };
  payload = payloadFor("claude", "account-a", weekly);
  await render({ engine: "claude" });
  await key("Home");
  for (let i = 0; i < 5; i++) await key("ArrowRight");
  expect(popover()?.lines[0]).toBe("22% used");
  expect(popover()?.lines[2]).toMatch(/^readings .*\d\d:\d\d – .*\d\d:\d\d$/u);
});

test("a weekly hit inside the selected stretch takes the first line and the stretch's status moves down", async () => {
  payload = payloadFor("codex", "account-a", gridWeekly({ hits: [{ at: NOW - 8 * H, sources: ["reading"] }] }));
  await render();
  await key("End");
  await key("ArrowLeft");
  await key("ArrowLeft");
  expect(popover()?.lines).toEqual([expect.stringMatching(/^Weekly limit hit .*\d\d:\d\d$/u), "from a reading: 100% used", "No readings", expect.any(String)]);
  expect(popover()?.tone).toBe("danger");
  expect(document.querySelectorAll('svg[role="img"] [data-burndown-hit]')).toHaveLength(2);
});

test("the popover speaks Ukrainian in the Ukrainian locale", async () => {
  const previous = getLocale();
  try {
    setLocale("uk");
    payload = payloadFor("claude", "account-a", gridWeekly());
    await render({ engine: "claude" });
    expect(plotOf().getAttribute("aria-label")).toBe("5-годинні вікна, стрілки перемикають");
    await key("End");
    expect(popover()?.lines[0]).toBe("використано 29% · триває");
    expect(popover()?.lines[2]).toBe("закінчиться через 3 год");
    await key("Home");
    expect(popover()?.lines[0]).toBe("Немає даних про 5-годинні вікна");
    await key("ArrowRight");
    await key("ArrowRight");
    expect(popover()?.lines[0]).toMatch(/^5-годинний ліміт вичерпано .*о\u00a0\d\d:\d\d$/u);
    expect(popover()?.lines.slice(1, 3)).toEqual(["за зчитуванням: використано 100%", "провайдер відмовив у запиті"]);
  } finally {
    setLocale(previous);
  }
});

test("a mouse over a column selects its stretch, and leaving the plot closes the popover", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  const plot = plotOf();
  // The plot as wide as the chart's view box, so a client x is a view-box x.
  plot.getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 150, width: 320, height: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const xOf = (t: number) => 4 + (t - GRID_START) / (7 * 86_400) * 312;
  await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointermove", { clientX: xOf(NOW - 27.5 * H), pointerType: "mouse", bubbles: true }) as unknown as Event); });
  expect(popover()?.state).toBe("hit");
  // A finger that is not down does not select.
  await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointermove", { clientX: xOf(NOW - H), pointerType: "touch", buttons: 0, bubbles: true }) as unknown as Event); });
  expect(popover()?.state).toBe("hit");
  // A tap selects the column under it.
  await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointerdown", { clientX: xOf(NOW - H), pointerType: "touch", buttons: 1, bubbles: true }) as unknown as Event); });
  expect(popover()?.state).toBe("running");
  await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointermove", { clientX: xOf(NOW - 27.5 * H), pointerType: "mouse", bubbles: true }) as unknown as Event); });
  await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointerout", { relatedTarget: dom.document.body, pointerType: "mouse", bubbles: true }) as unknown as Event); });
  expect(popover()).toBeNull();
});

test("each prototype variant draws one mark per window", async () => {
  for (const variant of ["2", "3"]) {
    localStorage.setItem("llvProto.limitsGrid", variant);
    payload = payloadFor("claude", "account-a", gridWeekly());
    const host = await render({ engine: "claude" });
    const chart = host.querySelector('svg[role="img"]')!;
    expect(chart.getAttribute("data-proto-grid-variant")).toBe(variant);
    expect(chart.querySelectorAll("[data-burndown-window]")).toHaveLength(4);
    expect(chart.querySelectorAll("[data-burndown-nodata]")).toHaveLength(2);
    expect(chart.querySelectorAll("[data-burndown-hit]")).toHaveLength(1);
    await act(async () => { root?.unmount(); });
    root = null;
    document.body.replaceChildren();
  }
});

test("a series without a grid (an older server) draws no grid and no note", async () => {
  payload = payloadFor("claude", "account-a", denseSeries());
  const host = await render({ engine: "claude" });
  expect(host.querySelector("[data-burndown-plot]")).toBeNull();
  expect(host.querySelector("[data-burndown-window]")).toBeNull();
  expect(host.querySelector("[data-burndown-grid-note]")).toBeNull();
  expect(host.querySelector('svg[role="img"]')?.hasAttribute("data-proto-grid-variant")).toBe(false);
});

test("an account that reported no 5-hour window this week says so in one muted line and draws no grid", async () => {
  payload = payloadFor("codex", "account-a", gridWeekly({ fiveHour: null, hits: [] }));
  const host = await render();
  expect(host.querySelector("[data-burndown-plot]")).toBeNull();
  expect(host.querySelector("[data-burndown-grid-note]")?.textContent).toBe("This account reported no 5-hour window this week.");
});

test("the 5h tab draws no grid and closes an open popover", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly(), { ...denseSeries(), windowSeconds: 5 * H });
  const host = await render({ engine: "claude" });
  await key("End");
  expect(popover()).not.toBeNull();
  await act(async () => { tab(host, "5h").click(); });
  expect(popover()).toBeNull();
  expect(host.querySelector("[data-burndown-plot]")).toBeNull();
});

/** The plot as wide as the chart's view box, so a client x is a view-box x. */
function plotAsViewBox(): { plot: HTMLElement; xOf: (t: number) => number; hover: (clientX: number) => Promise<void> } {
  const plot = plotOf();
  plot.getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 150, width: 320, height: 150, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const xOf = (t: number) => 4 + (t - GRID_START) / (7 * 86_400) * 312;
  const hover = async (clientX: number) => {
    await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointermove", { clientX, pointerType: "mouse", bubbles: true }) as unknown as Event); });
  };
  return { plot, xOf, hover };
}

test("variant 1's reset line opens the window that ends on it, between adjoining windows and past the running one", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  const { xOf, hover } = plotAsViewBox();
  // The early-ended window and the one after it share the line at −17 h.
  await hover(xOf(NOW - 17 * H));
  expect(popover()?.state).toBe("ended");
  expect(popover()?.lines[0]).toBe("40% used");
  expect(popover()?.lines[2]).toBe("ended early");
  // Off the line, the column after it is the next window.
  await hover(xOf(NOW - 17 * H) + 3);
  expect(popover()?.lines[0]).toBe("22% used");
  // The running window's end line lies past every stretch, and still opens it.
  await hover(xOf(NOW + 3 * H));
  expect(popover()?.state).toBe("running");
  await hover(xOf(NOW + 3 * H) + 3);
  expect(popover()).toBeNull();
});

test("the other variants keep the half-open columns: the stretch after a boundary owns it", async () => {
  localStorage.setItem("llvProto.limitsGrid", "3");
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  const { xOf, hover } = plotAsViewBox();
  await hover(xOf(NOW - 17 * H) + 0.5);
  expect(popover()?.lines[0]).toBe("22% used");
});

test("a short idle stretch between two windows is its own stop for the keys", async () => {
  const end = NOW - 3 * H, next = end + 600;
  payload = payloadFor("claude", "account-a", gridWeekly({
    fiveHour: {
      windowSeconds: 5 * H,
      windows: [
        { start: end - 5 * H, end, endedAt: end, usedPercent: 30, firstReadingAt: end - 5 * H + 120, lastReadingAt: end - 120, readings: 60, hit: null },
        { start: next, end: next + 5 * H, endedAt: next + 5 * H, usedPercent: 12, firstReadingAt: next + 60, lastReadingAt: NOW - 60, readings: 30, hit: null },
      ],
      noData: [],
    },
  }));
  await render({ engine: "claude" });
  await key("End");
  expect(popover()?.state).toBe("running");
  await key("ArrowLeft");
  expect(popover()?.state).toBe("idle");
  expect(popover()?.lines[0]).toBe("No 5-hour window open");
  await key("ArrowLeft");
  expect(popover()?.lines[0]).toBe("30% used");
});

test("a week whose only 5-hour knowledge is one legacy reading opens its no-reset-moment span", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly({ fiveHour: { windowSeconds: 5 * H, windows: [], noData: [{ from: NOW - 300, to: NOW, reason: "no-reset-moment" }] } }));
  const host = await render({ engine: "claude" });
  expect(host.querySelectorAll('svg[role="img"] [data-burndown-window]')).toHaveLength(0);
  await key("End");
  expect(popover()?.state).toBe("no-reset-moment");
  expect(popover()?.lines[0]).toBe("No 5-hour window data");
});

test("a weekly-only account keeps its note, draws the weekly hit and names its source in a popover, with no 5-hour window", async () => {
  const hitAt = NOW - 8 * H;
  payload = payloadFor("codex", "account-a", gridWeekly({ fiveHour: null, hits: [{ at: hitAt, sources: ["reading"] }] }));
  const host = await render();
  expect(host.querySelector("[data-burndown-grid-note]")?.textContent).toBe("This account reported no 5-hour window this week.");
  const chart = host.querySelector('svg[role="img"]')!;
  expect([...chart.querySelectorAll("[data-burndown-hit]")].map((node) => [node.getAttribute("data-hit-kind"), node.getAttribute("data-source")])).toEqual([["weekly", "reading"]]);
  expect(chart.querySelectorAll("[data-burndown-window], [data-burndown-nodata]")).toHaveLength(0);
  expect(host.querySelector('[data-burndown-key="window"]')).toBeNull();
  expect(host.querySelector('[data-burndown-key="hit"]')).not.toBeNull();
  expect(plotOf().getAttribute("aria-label")).toBe("Weekly limit hits, arrow keys move");
  await key("End");
  expect(popover()).toEqual({ state: "weekly-hit", tone: "danger", lines: [expect.stringMatching(/^Weekly limit hit .*\d\d:\d\d$/u), "from a reading: 100% used"] });
  await key("Escape");
  expect(popover()).toBeNull();
  // A pointer on the dot opens the same popover; away from it, nothing.
  const { xOf, hover } = plotAsViewBox();
  await hover(xOf(hitAt) + 2);
  expect(popover()?.state).toBe("weekly-hit");
  await hover(xOf(hitAt) + 40);
  expect(popover()).toBeNull();
});

test("the legend is one left-aligned row of two whole groups: the curve's keys, then the windows' keys", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  const host = await render({ engine: "claude" });
  const groups = [...host.querySelector("[data-burndown-legend]")!.children].map((group) => [...group.querySelectorAll("[data-burndown-key]")].map((node) => node.getAttribute("data-burndown-key")));
  expect(groups).toEqual([["ideal", "estimated", "actual"], ["window", "nodata", "hit"]]);
  payload = payloadFor("codex", "account-a", denseSeries());
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
  // With no window keys there is no empty second group.
  const plain = await render();
  expect(plain.querySelector("[data-burndown-legend]")!.children).toHaveLength(1);
});

test("variant 1 caps every window and no idle stretch, and the selected window's cap takes the selection's colour", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  const host = await render({ engine: "claude" });
  const caps = () => [...host.querySelectorAll('svg[role="img"] [data-burndown-window] > [data-burndown-cap]')];
  expect(caps()).toHaveLength(4);
  expect(host.querySelectorAll('svg[role="img"] [data-burndown-cap]')).toHaveLength(4);
  await key("End");
  expect(caps().map((cap) => cap.classList.contains("fill-accent"))).toEqual([false, false, false, true]);
});

test("variant 2 outlines the no-data stretch and hatches it as its legend key does", async () => {
  localStorage.setItem("llvProto.limitsGrid", "2");
  payload = payloadFor("claude", "account-a", gridWeekly());
  const host = await render({ engine: "claude" });
  const span = host.querySelector('svg[role="img"] [data-burndown-nodata]')!;
  const legend = host.querySelector('[data-burndown-key="nodata"] rect')!;
  expect(span.classList.contains("stroke-muted")).toBe(true);
  expect(span.getAttribute("fill")).toBe(legend.getAttribute("fill"));
  const id = /url\(#(.+)\)/u.exec(span.getAttribute("fill") ?? "")?.[1];
  expect([...host.querySelectorAll("pattern")].some((pattern) => pattern.id === id)).toBe(true);
});

/* A plot 400 × 200 with a curve falling from its top left to (200, 118), as a week at 40% left after three days. */
const FIELD = {
  area: { left: 4, right: 396, top: 20, bottom: 180 },
  curve: [[{ x: 5, y: 27 }, { x: 200, y: 118 }]],
  pace: [{ x: 5, y: 27 }, { x: 395, y: 178 }],
};

test("the popover stands beside its column on the side of the curve with room", () => {
  const size = { width: 280, height: 55 };
  const early = popoverSpot({ ...FIELD, size, column: { left: 30, right: 42 } });
  // Beside the column, and wholly under the curve's lowest point.
  expect(early.left).toBe(48);
  expect(early.top).toBeGreaterThan(118);
  expect(early.top + size.height).toBeLessThanOrEqual(180);
  expect(early.hidden).toBe(0);
  // At the curve's end both sides hold it, and it stays the same 6 px from the column on either.
  const late = popoverSpot({ ...FIELD, size: { width: 170, height: 55 }, column: { left: 196, right: 208 } });
  expect([196 - 6 - 170, 208 + 6]).toContain(late.left);
  expect(late.hidden).toBe(0);
});

test("a curve near empty leaves no room below, so the popover moves above it or past its end", () => {
  const curve = [[{ x: 5, y: 27 }, { x: 200, y: 170 }]];
  const spot = popoverSpot({ ...FIELD, curve, size: { width: 170, height: 55 }, column: { left: 100, right: 112 } });
  expect(spot.hidden).toBe(0);
  expect(spot.left).toBeGreaterThan(112);
});

test("a popover wider than either side stays inside the plot", () => {
  const spot = popoverSpot({ ...FIELD, size: { width: 380, height: 55 }, column: { left: 196, right: 208 } });
  expect(spot.left).toBeGreaterThanOrEqual(4);
  expect(spot.left + 380).toBeLessThanOrEqual(396);
});
