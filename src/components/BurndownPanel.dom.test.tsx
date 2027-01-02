import { afterEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";
import { buildBurndownMonth, type MonthPayload } from "@/lib/burndownMonth";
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

let payload: BurndownPayload | MonthPayload;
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

/** The points of a drawn path, in the plot's pixels. */
function points(path: Element): { x: number; y: number }[] {
  return [...(path.getAttribute("d") ?? "").matchAll(/[ML] ([\d.-]+),([\d.-]+)/gu)].map((m) => ({ x: Number(m[1]), y: Number(m[2]) }));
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
  expect(labels).toEqual(["Week", "Week", "Month"]);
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

test("the legend keys draw the chart's own dashes: estimated dashed, even pace and remaining solid", async () => {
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
  // Even pace is a solid hairline, so only an assumption or a projection is dashed.
  expect(host.querySelector('[data-burndown-key="ideal"]')).not.toBeNull();
  expect(dash("ideal")).toBeNull();
  expect(dash("actual")).toBeNull();
  // The estimated key shows exactly the dash the chart's estimated segment carries.
  expect(host.querySelector("svg[role=img] [data-burndown-estimated]")?.getAttribute("stroke-dasharray")).toBe(dash("estimated"));
});

test("the level of an account nobody has read is a whole dashed line along the 100% edge, and the legend keys only what is drawn", async () => {
  payload = payloadFor("codex", "account-a", { windowStart: null, resetsAt: null, windowSeconds: 7 * 86_400, samples: [], lastReading: null });
  const host = await render();
  const level = host.querySelector("svg[role=img] [data-burndown-estimated]")!;
  // The stroke's own half width under the edge: it touches 100% and none of it is cut.
  expect(points(level).map((point) => point.y - Number(level.getAttribute("stroke-width")) / 2)).toEqual([0, 0]);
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
  expect(chart.querySelectorAll("[data-burndown-window]")).toHaveLength(4);
  expect([...chart.querySelectorAll("[data-burndown-nodata]")].map((node) => node.getAttribute("data-reason"))).toEqual(["no-reset-moment", "no-readings"]);
  expect([...chart.querySelectorAll("[data-burndown-hit]")].map((node) => node.getAttribute("data-source"))).toEqual(["both"]);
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

test("the popover is status first: a hit names its moment and a provider's refusal, an early end says so", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  await key("Home");
  await key("ArrowRight");
  await key("ArrowRight");
  expect(popover()?.state).toBe("hit");
  expect(popover()?.tone).toBe("danger");
  expect(popover()?.lines[0]).toMatch(/^5-hour limit hit .*at\u00a0\d\d:\d\d$/u);
  expect(popover()?.lines[1]).toBe("the provider refused a request");
  expect(popover()?.lines).toHaveLength(3);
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

test("a hit known from a reading alone says two things: when the limit was hit and the window's bounds", async () => {
  const weekly = gridWeekly();
  weekly.fiveHour!.windows[0]!.hit = { at: NOW - 26 * H, sources: ["reading"] };
  payload = payloadFor("claude", "account-a", weekly);
  await render({ engine: "claude" });
  await key("Home");
  await key("ArrowRight");
  await key("ArrowRight");
  expect(popover()?.state).toBe("hit");
  expect(popover()?.lines).toEqual([expect.stringMatching(/^5-hour limit hit .*\d\d:\d\d$/u), expect.stringMatching(/\d\d:\d\d – .*\d\d:\d\d$/u)]);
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
  expect(popover()?.lines).toEqual([expect.stringMatching(/^Weekly limit hit .*\d\d:\d\d$/u), "No readings", expect.any(String)]);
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
    expect(popover()?.lines[1]).toBe("провайдер відмовив у запиті");
  } finally {
    setLocale(previous);
  }
});

test("a mouse over a column selects its stretch, and leaving the plot closes the popover", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  const plot = plotOf();
  plot.getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 184, width: 320, height: 184, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const xOf = (t: number) => (t - GRID_START) / (7 * 86_400) * 320;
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

test("a series without a grid (an older server) draws no grid and no note", async () => {
  payload = payloadFor("claude", "account-a", denseSeries());
  const host = await render({ engine: "claude" });
  expect(host.querySelector("[data-burndown-plot]")).toBeNull();
  expect(host.querySelector("[data-burndown-window]")).toBeNull();
  expect(host.querySelector("[data-burndown-grid-note]")).toBeNull();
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

/** The plot 320 px wide, from its left side at client x 0. */
function plotAsViewBox(): { plot: HTMLElement; xOf: (t: number) => number; hover: (clientX: number) => Promise<void> } {
  const plot = plotOf();
  plot.getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 184, width: 320, height: 184, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;
  const xOf = (t: number) => (t - GRID_START) / (7 * 86_400) * 320;
  const hover = async (clientX: number) => {
    await act(async () => { plot.dispatchEvent(new dom.PointerEvent("pointermove", { clientX, pointerType: "mouse", bubbles: true }) as unknown as Event); });
  };
  return { plot, xOf, hover };
}

test("a stretch owns the plot from its start up to the next one's, and nothing answers past the running window", async () => {
  payload = payloadFor("claude", "account-a", gridWeekly());
  await render({ engine: "claude" });
  const { xOf, hover } = plotAsViewBox();
  // The early-ended window and the one after it meet at −17 h.
  await hover(xOf(NOW - 17 * H) - 0.5);
  expect(popover()?.lines[0]).toBe("40% used");
  await hover(xOf(NOW - 17 * H) + 0.5);
  expect(popover()?.lines[0]).toBe("22% used");
  // The running window reaches past now to its own end.
  await hover(xOf(NOW + 3 * H) - 0.5);
  expect(popover()?.state).toBe("running");
  await hover(xOf(NOW + 3 * H) + 0.5);
  expect(popover()).toBeNull();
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

test("a weekly-only account keeps its note, draws the weekly hit and dates it in a popover, with no 5-hour window", async () => {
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
  expect(popover()).toEqual({ state: "weekly-hit", tone: "danger", lines: [expect.stringMatching(/^Weekly limit hit .*\d\d:\d\d$/u)] });
  await key("Escape");
  expect(popover()).toBeNull();
  // A pointer on the dot opens the same popover; away from it, nothing.
  const { xOf, hover } = plotAsViewBox();
  await hover(xOf(hitAt) + 2);
  expect(popover()?.state).toBe("weekly-hit");
  await hover(xOf(hitAt) + 40);
  expect(popover()).toBeNull();
});

test("the legend names only the marks nothing else on the panel names", async () => {
  const keys = (host: HTMLElement) => [...host.querySelectorAll("[data-burndown-legend] [data-burndown-key]")].map((node) => node.getAttribute("data-burndown-key"));
  // The dotted lead over the hatch is explained by the hatch, the curve by the sentence and the projection by its label.
  const gap = gridWeekly();
  gap.samples = gap.samples.filter((sample) => sample.t <= NOW - 10 * H || sample.t >= NOW - 6 * H).flatMap((sample) => sample.t < NOW && sample.t !== NOW - 10 * H ? [0, 1200, 2400].map((by) => ({ ...sample, t: sample.t + by })) : [sample]);
  payload = payloadFor("claude", "account-a", gap);
  const host = await render({ engine: "claude" });
  expect(drawn(host, "estimated")).toBe(1);
  expect(keys(host)).toEqual(["ideal", "window", "nodata", "hit"]);
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
  payload = payloadFor("codex", "account-a", denseSeries());
  expect(keys(await render())).toEqual(["actual", "ideal"]);
});

/* ------------------------------------------------- the scale and the projection */

const PLOT = { width: 376, height: 184 };

/** A week three days old, read hourly, that has `left` percent now. */
function pacedWeek(left: number, over: Partial<BurndownSeries> = {}): BurndownSeries {
  return gridWeekly({ samples: Array.from({ length: 217 }, (_, i) => ({ t: GRID_START + i * 1200, remaining: 100 - (100 - left) * i / 216 })), ...over });
}

const forecast = (host: HTMLElement) => host.querySelector("[data-burndown-forecast]");
const readout = (host: HTMLElement) => host.querySelector("[data-burndown-readout]")?.textContent ?? "";

test("the projection runs from the last reading to 0% on the bottom edge, and its label and the sentence name one moment", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(40));
  const host = await render({ engine: "claude" });
  const [from, to] = points(host.querySelector("[data-burndown-projected]")!);
  expect(from!.x).toBeCloseTo(PLOT.width * 3 / 7, 1);
  expect(from!.y).toBeCloseTo(PLOT.height * 0.6, 1);
  // 60 points in three days: the other 40 last two more.
  expect(to!.x).toBeCloseTo(PLOT.width * 5 / 7, 1);
  // The line runs into a dot that rests on the 0% edge.
  const dot = host.querySelector("[data-burndown-projection-end]")!;
  const size = (name: string) => Number(dot.getAttribute(name) ?? 0);
  expect(to!.x).toBeCloseTo(size("cx"), 1);
  expect(to!.y).toBeCloseTo(size("cy"), 1);
  expect(size("cy") + size("r") + size("stroke-width") / 2).toBe(PLOT.height);
  // Never one solid stroke: that is what the measured curve looks like.
  expect(host.querySelector("[data-burndown-projected]")!.getAttribute("stroke-dasharray")).toMatch(/^\d+ \d+$/u);
  const text = forecast(host)!.textContent!;
  const at = new Date((NOW + 2 * 86_400) * 1000);
  expect(text).toBe(`${at.toLocaleDateString("en-US", { day: "numeric", month: "short" })} ${at.toLocaleTimeString("en-US", { hour: "2-digit", minute: "2-digit", hour12: false })}`.replace(/ /gu, "\u00a0"));
  expect(readout(host)).toContain(`at this rate, 0% by ${text}`);
  // The date has a row of its own under the days, centred under its point, and takes the place of none.
  const label = forecast(host) as HTMLElement;
  expect(label.closest("[data-burndown-plot]")).toBeNull();
  expect(label.closest("[data-burndown-axis]")).not.toBeNull();
  expect(Number.parseFloat(label.style.left) + 88 / 2).toBeCloseTo(size("cx"), 1);
  const days = [...host.querySelectorAll("[data-burndown-day]")];
  expect(days.length).toBeGreaterThanOrEqual(6);
  expect(days.filter((day) => day.hasAttribute("data-today"))).toHaveLength(1);
});

test("a pace that lasts ends on the right edge with what is left, and claims no run-out", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(79));
  const host = await render({ engine: "claude" });
  const [, to] = points(host.querySelector("[data-burndown-projected]")!);
  expect(host.querySelector("[data-burndown-projection]")!.getAttribute("data-burndown-projection")).toBe("lasts");
  const dot = host.querySelector("[data-burndown-projection-end]")!;
  const size = (name: string) => Number(dot.getAttribute(name) ?? 0);
  expect(to!.x).toBeCloseTo(size("cx"), 1);
  expect(size("cx") + size("r") + size("stroke-width") / 2).toBe(PLOT.width);
  expect(to!.y).toBeCloseTo(PLOT.height * 0.49, 1);
  expect(forecast(host)!.textContent).toBe("51% left");
  expect(forecast(host)!.closest("[data-burndown-plot]")).not.toBeNull();
  expect(readout(host)).toContain("at this rate it lasts to the reset with 51% left");
  expect(readout(host)).not.toContain("0% by");
});

test("little left at the reset is written under its ring below the days, where the lines leave no room beside it", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(62));
  const host = await render({ engine: "claude" });
  const label = forecast(host) as HTMLElement;
  expect(label.textContent).toBe("11% left");
  expect(label.closest("[data-burndown-axis]")).not.toBeNull();
  expect(Number.parseFloat(label.style.left) + 88).toBe(PLOT.width);
});

test("a week already at 0% is a whole line on the bottom edge, dated once, with no projection and no pace", async () => {
  const samples = pacedWeek(0).samples.map((sample) => ({ t: sample.t, remaining: sample.t >= NOW - 6 * H ? 0 : Math.max(1, sample.remaining) }));
  payload = payloadFor("claude", "account-a", pacedWeek(0, { samples, hits: [{ at: NOW - 6 * H, sources: ["reading"] }] }));
  const host = await render({ engine: "claude" });
  expect(host.querySelector("[data-burndown-projected]")).toBeNull();
  // Held up by half its own width, so the line at 0% is whole.
  const curve = [...host.querySelectorAll("[data-burndown-known]")].at(-1)!;
  expect(points(curve).at(-1)!.y).toBe(PLOT.height - Number(curve.getAttribute("stroke-width")) / 2);
  expect(forecast(host)!.textContent).toMatch(/^ran out .+\d\d:\d\d$/u);
  // One red dot at the week's end, on the moment it ran out, and none on now.
  expect(host.querySelectorAll('svg[role="img"] [data-hit-kind="weekly"]')).toHaveLength(1);
  expect(host.querySelector("[data-burndown-now]")).toBeNull();
  expect(forecast(host)!.closest("[data-burndown-axis]")).not.toBeNull();
  // The separator belongs to the phrase it opens, so a wrapped line never ends in it.
  expect(readout(host)).toBe(`0% left·\u00a0${forecast(host)!.textContent}`);
});

test("every mark lies inside the plot, a running window past the week's end and a window from before it included", async () => {
  // The week ends in an hour, inside the running window, and opened inside the first one.
  const start = NOW + H - 7 * 86_400;
  const at = (from: number, to: number, used: number, hit: boolean) => ({ start: from, end: to, endedAt: to, usedPercent: used, firstReadingAt: Math.max(start, from) + 60, lastReadingAt: Math.min(NOW, to) - 60, readings: 9, hit: hit ? { at: start + 60, sources: ["reading" as const] } : null });
  payload = payloadFor("claude", "account-a", {
    windowStart: start, resetsAt: NOW + H, windowSeconds: 7 * 86_400,
    samples: Array.from({ length: 502 }, (_, i) => ({ t: start + i * 1200, remaining: i < 3 ? 100 : 0 })).filter((sample) => sample.t <= NOW),
    fiveHour: { windowSeconds: 5 * H, windows: [at(start - 2 * H, start + 3 * H, 100, true), at(NOW - H, NOW + 4 * H, 30, false)], noData: [{ from: start + 4 * H, to: start + 20 * H, reason: "no-readings" }] },
    hits: [{ at: NOW - 60, sources: ["reading"] }],
  });
  const host = await render({ engine: "claude" });
  await key("End");
  const chart = host.querySelector('svg[role="img"]')!;
  const number = (node: Element, name: string) => Number(node.getAttribute(name) ?? 0);
  const clip = chart.querySelector("clipPath rect")!;
  expect([number(clip, "width"), number(clip, "height")]).toEqual([PLOT.width, PLOT.height]);
  expect(chart.querySelector("[data-burndown-clip]")!.getAttribute("clip-path")).toBe(`url(#${chart.querySelector("clipPath")!.id})`);
  const marks = [...chart.querySelectorAll("path, circle, rect, line")].filter((node) => !node.closest("defs"));
  expect(marks.length).toBeGreaterThan(8);
  for (const mark of marks) {
    const half = mark.getAttribute("stroke") || (mark.getAttribute("class") ?? "").includes("stroke-") ? number(mark, "stroke-width") / 2 : 0;
    const spans: [number, number, number, number][] = mark.tagName === "circle"
      ? [[number(mark, "cx") - number(mark, "r") - half, number(mark, "cx") + number(mark, "r") + half, number(mark, "cy") - number(mark, "r") - half, number(mark, "cy") + number(mark, "r") + half]]
      : mark.tagName === "rect" ? [[number(mark, "x") - half, number(mark, "x") + number(mark, "width") + half, number(mark, "y") - half, number(mark, "y") + number(mark, "height") + half]]
      : mark.tagName === "line" ? [[number(mark, "x1"), number(mark, "x2"), number(mark, "y1"), number(mark, "y2")]]
      // The even-pace line meets the corners, where the clip trims its hairline; every other line is whole.
      : points(mark).map(({ x, y }) => [x, x, y - half, y + half]);
    for (const [left, right, top, bottom] of spans) {
      expect(left).toBeGreaterThanOrEqual(0);
      expect(right).toBeLessThanOrEqual(PLOT.width);
      expect(top).toBeGreaterThanOrEqual(0);
      expect(bottom).toBeLessThanOrEqual(PLOT.height);
    }
  }
});

test("a run-out later today still carries its date on the week", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(0.2));
  const host = await render({ engine: "claude" });
  expect(forecast(host)!.textContent).toMatch(/^[A-Z][a-z]+\u00a0\d+\u00a0\d\d:\d\d$/u);
  expect(readout(host)).toContain(forecast(host)!.textContent!);
});

test("a stale reading draws no projection and no label", async () => {
  const weekly = pacedWeek(40);
  payload = payloadFor("claude", "account-a", { ...weekly, samples: weekly.samples.filter((sample) => sample.t < NOW - 6 * H) });
  const host = await render({ engine: "claude" });
  expect(host.querySelector("[data-burndown-projection]")).toBeNull();
  expect(forecast(host)).toBeNull();
});

test("now is not red on a nearly spent week, where red marks a limit hit", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(6));
  const host = await render({ engine: "claude" });
  const now = host.querySelector("[data-burndown-now]")!;
  expect(host.querySelector("[data-burndown-known]")!.getAttribute("stroke")).toBe("var(--color-danger)");
  expect(now.getAttribute("fill")).toBe("var(--color-primary)");
  expect(host.querySelector("[data-burndown-projection-end]")!.getAttribute("fill")).toBe("var(--surface-card)");
});

test("the tick of a window that has just opened with the week stands whole beside the frame and off every dot", async () => {
  const start = NOW - H;
  payload = payloadFor("claude", "account-a", {
    windowStart: start, resetsAt: start + 7 * 86_400, windowSeconds: 7 * 86_400,
    samples: Array.from({ length: 7 }, (_, i) => ({ t: start + i * 600, remaining: 100 - i / 2 })),
    fiveHour: { windowSeconds: 5 * H, windows: [{ start: start + 300, end: start + 300 + 5 * H, endedAt: start + 300 + 5 * H, usedPercent: 22, firstReadingAt: start + 420, lastReadingAt: NOW - 60, readings: 9, hit: null }], noData: [] },
    hits: [],
  });
  const host = await render({ engine: "claude" });
  const tick = host.querySelector('svg[role="img"] [data-burndown-window]')!;
  const at = (name: string) => Number(tick.getAttribute(name));
  expect(at("x1")).toBeGreaterThanOrEqual(3);
  expect(at("y2") - at("y1")).toBeGreaterThanOrEqual(5);
  expect(at("y1")).toBeGreaterThan(0);
  expect(at("y2")).toBeLessThanOrEqual(PLOT.height);
  for (const dot of host.querySelectorAll('svg[role="img"] circle:not([data-burndown-ring])')) {
    const [cx, cy, r] = ["cx", "cy", "r"].map((name) => Number(dot.getAttribute(name))) as [number, number, number];
    expect(Math.hypot(cx - at("x1"), cy - Math.max(at("y1"), Math.min(at("y2"), cy)))).toBeGreaterThan(r + 1);
  }
});

test("a window is a short tick on the 0% edge, the curve one 2 px stroke, and the projection a thinner broken line", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(40));
  const host = await render({ engine: "claude" });
  const chart = host.querySelector('svg[role="img"]')!;
  const ticks = [...chart.querySelectorAll("[data-burndown-window]")];
  expect(ticks.map((node) => node.tagName.toLowerCase())).toEqual(["line", "line", "line", "line"]);
  expect(ticks.map((node) => [Number(node.getAttribute("y1")), Number(node.getAttribute("y2"))])).toEqual(ticks.map(() => [PLOT.height - 7, PLOT.height]));
  expect([...chart.querySelectorAll("path[data-burndown-known]")].map((node) => node.getAttribute("stroke-width"))).toEqual(["2"]);
  const projected = chart.querySelector("[data-burndown-projected]")!;
  expect(Number(projected.getAttribute("stroke-width"))).toBeLessThan(2);
  // One colour from its first dash to its last.
  expect(projected.getAttribute("stroke")).not.toContain("url(");
});

/** The centre of every hit dot of a kind, in the plot's pixels. */
function hitCentres(host: HTMLElement, kind: "5h" | "weekly"): { x: number; y: number }[] {
  return [...host.querySelectorAll(`svg[role="img"] [data-hit-kind="${kind}"]`)].map((node) => ({ x: Number(node.getAttribute("cx")), y: Number(node.getAttribute("cy")) }));
}

test("a hit is marked on the curve at the moment it happened, a weekly refusal at the level the week then had", async () => {
  const refusedAt = NOW - 24 * H;
  payload = payloadFor("codex", "account-a", pacedWeek(40, { hits: [{ at: refusedAt, sources: ["provider-event"] }] }));
  const host = await render();
  const [hit] = hitCentres(host, "weekly");
  // Two of the three days in, two thirds of the 60 points are gone.
  expect(hit!.x).toBeCloseTo(PLOT.width * 2 / 7, 1);
  expect(hit!.y).toBeCloseTo(PLOT.height * 0.4, 1);
  expect(hitCentres(host, "5h")).toHaveLength(1);
});

test("a window used up before the week opened leaves no mark on the week", async () => {
  const weekly = gridWeekly();
  weekly.fiveHour!.windows = [{ start: GRID_START - 3 * H, end: GRID_START + 2 * H, endedAt: GRID_START + 2 * H, usedPercent: 100, firstReadingAt: GRID_START - 3 * H + 60, lastReadingAt: GRID_START + 2 * H - 60, readings: 60, hit: { at: GRID_START - H, sources: ["reading"] } }];
  payload = payloadFor("claude", "account-a", weekly);
  const host = await render({ engine: "claude" });
  expect(host.querySelectorAll('svg[role="img"] [data-burndown-window]')).toHaveLength(1);
  expect(host.querySelector("[data-burndown-hit]")).toBeNull();
  expect(host.querySelector('[data-burndown-key="hit"]')).toBeNull();
});

test("a week recorded before reset moments were kept is one hatched stretch under its whole curve, with no window made up", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(40, { fiveHour: { windowSeconds: 5 * H, windows: [], noData: [{ from: GRID_START, to: NOW, reason: "no-reset-moment" }] } }));
  const host = await render({ engine: "claude" });
  const hatch = host.querySelector("[data-burndown-nodata]")!;
  expect(Number(hatch.getAttribute("x"))).toBe(0);
  expect(Number(hatch.getAttribute("width"))).toBeCloseTo(PLOT.width * 3 / 7, 1);
  expect(host.querySelectorAll('svg[role="img"] [data-burndown-window]')).toHaveLength(0);
  expect(drawn(host, "known")).toBe(1);
  expect(host.querySelector("[data-burndown-projection]")).not.toBeNull();
  expect([...host.querySelectorAll("[data-burndown-legend] [data-burndown-key]")].map((node) => node.getAttribute("data-burndown-key"))).toEqual(["ideal", "nodata"]);
});

test("a single reading is a dot on its level, with no pace to project", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(40, { samples: [{ t: NOW, remaining: 40 }] }));
  const host = await render({ engine: "claude" });
  const dot = host.querySelector("[data-burndown-now]")!;
  expect(Number(dot.getAttribute("cy"))).toBeCloseTo(PLOT.height * 0.6, 1);
  expect(Number(dot.getAttribute("cx"))).toBeCloseTo(PLOT.width * 3 / 7, 1);
  expect(host.querySelector("[data-burndown-projection]")).toBeNull();
  expect(forecast(host)).toBeNull();
  expect(readout(host)).toContain("40% left");
});

const top = (mark: Element, at: "cy" | "y") => (at === "cy" ? Number(mark.getAttribute("cy")) - Number(mark.getAttribute("r")) : Math.min(...points(mark).map((point) => point.y))) - Number(mark.getAttribute("stroke-width") ?? 0) / 2;

for (const level of [100, 55]) {
  test(`a week that stays at ${level}% is a level line whose projection keeps that level to the reset`, async () => {
    payload = payloadFor("claude", "account-a", pacedWeek(100, { samples: pacedWeek(100).samples.map(({ t }) => ({ t, remaining: level })) }));
    const host = await render({ engine: "claude" });
    const known = host.querySelector("[data-burndown-known]")!;
    const projected = host.querySelector("[data-burndown-projected]")!;
    const end = host.querySelector("[data-burndown-projection-end]")!;
    expect(host.querySelector("[data-burndown-projection]")!.getAttribute("data-burndown-projection")).toBe("lasts");
    expect(forecast(host)!.textContent).toBe(`${level}% left`);
    // Both strokes lie on the level; at 100% that is the plot's edge, and only the round marks are held under it.
    const middle = (width: number) => (level === 100 ? width / 2 : PLOT.height * (100 - level) / 100);
    for (const point of points(known)) expect(point.y).toBeCloseTo(middle(2), 2);
    for (const point of points(projected)) expect(point.y).toBeCloseTo(middle(1.5), 2);
    if (level === 100) {
      expect(top(known, "y")).toBe(0);
      expect(top(projected, "y")).toBe(0);
      expect(top(end, "cy")).toBe(0);
    } else expect(Number(end.getAttribute("cy"))).toBeCloseTo(points(projected)[1]!.y, 2);
  });
}

test("a week barely begun projects from the level the curve has, above the dot the edge holds", async () => {
  payload = payloadFor("claude", "account-a", pacedWeek(99));
  const host = await render({ engine: "claude" });
  const [from, to] = points(host.querySelector("[data-burndown-projected]")!);
  expect(from!.y).toBeCloseTo(PLOT.height * 0.01, 2);
  expect(from!.y).toBeCloseTo(points(host.querySelector("[data-burndown-known]")!).at(-1)!.y, 2);
  expect(Number(host.querySelector("[data-burndown-now]")!.getAttribute("cy"))).toBeGreaterThan(from!.y);
  // One percent in three days: 7/3 of one by the reset.
  expect(to!.y).toBeCloseTo(PLOT.height * 0.07 / 3, 1);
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

test("the popover keeps off the projection's label", () => {
  const size = { width: 170, height: 55 };
  const column = { left: 100, right: 112 };
  const free = popoverSpot({ ...FIELD, size, column });
  const label = { left: free.left + 20, top: free.top + 10, width: 90, height: 14 };
  const spot = popoverSpot({ ...FIELD, size, column, keep: [label] });
  expect(spot.hidden).toBe(0);
  const apart = spot.left + size.width <= label.left || spot.left >= label.left + label.width || spot.top + size.height <= label.top || spot.top >= label.top + label.height;
  expect(apart).toBe(true);
});

test("a popover too wide for either side stands over its column before it hides the curve", () => {
  const spot = popoverSpot({ ...FIELD, size: { width: 190, height: 40 }, column: { left: 196, right: 208 } });
  expect(spot.hidden).toBe(0);
  expect(spot.left).toBeGreaterThanOrEqual(4);
  expect(spot.left + 190).toBeLessThanOrEqual(396);
});

test("a planned reset inside the month keeps its row without drawing offscreen readings", async () => {
  payload = payloadFor("codex", "account-a", weeklySeries());
  const host = await render();
  const now = 21_000 * 24 * H, from = now - 30 * 24 * H;
  payload = { engine: "codex", accountId: "account-a", ...buildBurndownMonth([
    { t: from - 16 * H, remaining: 48, resetsAt: from + 4 * H },
    { t: from + 5 * H, remaining: 98, resetsAt: from + 172 * H },
  ], now) };
  await act(async () => { tab(host, "Month").click(); });
  const rows = host.querySelectorAll("[data-month-row]");
  expect(rows).toHaveLength(2);
  expect(rows[1]!.textContent).toContain("52%");
  expect(rows[1]!.textContent).toContain("48% left");
  await act(async () => { setLocale("uk"); });
  const ukrainian = host.querySelectorAll("[data-month-row]")[1]!.textContent;
  await act(async () => { setLocale("en"); });
  expect(ukrainian).toContain("52 %");
  expect(ukrainian).toContain("лишалося 48 %");
  const marker = host.querySelector("[data-month-reset=planned]")!;
  expect(Number(marker.getAttribute("x1"))).toBeGreaterThan(0);
  expect(marker.parentElement!.querySelectorAll("path, circle")).toHaveLength(0);
});

test("the month loads on demand and never substitutes another account or the weekly fallback", async () => {
  payload = payloadFor("codex", "account-a", weeklySeries());
  const host = await render();
  expect(fetchUrls).toHaveLength(1);
  await act(async () => { tab(host, "Month").click(); });
  expect(fetchUrls.at(-1)).toBe("/api/limits/history?engine=codex&account=account-a&view=month");
  expect(host.textContent).toContain("Couldn't load history.");
  expect(chartPaths(host)).toBe(0);
  await act(async () => { tab(host, "Week").click(); });
  expect(chartPaths(host)).toBeGreaterThan(0);
  fetchFails = true;
  await act(async () => { tab(host, "Month").click(); });
  expect(host.textContent).toContain("Couldn't load history.");
});
