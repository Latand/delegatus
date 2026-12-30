import { afterAll, afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { SeatTickSettingsAnswer } from "@/lib/monitor/seatTickSettingsAnswer";

/*
 * The seat tick chip and its popover on the desktop (#1681).
 *
 * What is held here is the issue's acceptance, claim for claim:
 *
 *  - the CONFIGURED face is the schedule and the dot is the ACTUAL state, so
 *    an enabled tick with a stale check renders as enabled and stale rather
 *    than as either one alone;
 *  - a save displays what was sent and then adopts what the route READ BACK,
 *    never the echo of the request;
 *  - a refused save rolls the displayed values back to the record, shows the
 *    server's own text inline, keeps the field the operator has to correct,
 *    and re-reads the record once instead of retrying the write;
 *  - the popover opens on a root list, one row per section with its value
 *    and no control inside; each row opens that section's page with «← Back»;
 *  - Escape steps back from a page and closes the root; an outside pointer
 *    closes the popover; focus goes back to the chip;
 *  - nothing outside the Details page carries an id, a key or a path.
 *
 * No claim here is about prompt text: the monitor note is the seat's own and
 * is read only on this surface.
 */

const dom = new HappyWindow({ innerWidth: 1280, innerHeight: 800 });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator,
  Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  HTMLInputElement: dom.HTMLInputElement, HTMLSelectElement: dom.HTMLSelectElement, HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event, CustomEvent: dom.CustomEvent, MouseEvent: dom.MouseEvent,
  PointerEvent: dom.PointerEvent ?? dom.MouseEvent,
  sessionStorage: dom.sessionStorage, localStorage: dom.localStorage,
  ResizeObserver: TestResizeObserver, IntersectionObserver: undefined,
});
(dom as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
});

const { SeatTickChip } = await import("./SeatTickChip");
const { resetSeatTickSettingsCacheForTests, seedSeatTickSettings } = await import("./useSeatTickSettings");
const { fetchOrchestratorSeat } = await import("./useOrchestratorSeat");
const { resetMaintainerRoleCacheForTests } = await import("./useMaintainerRole");
const { setLocale, translate } = await import("@/lib/i18n");

const PROJECT = "viewer";
/* Keep fixtures relative to the clock the component reads. */
const ago = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function record(overrides: Partial<SeatTickSettingsAnswer> = {}): SeatTickSettingsAnswer {
  return {
    autoRotate: { enabled: false, thresholdPercent: 50, defaultPercent: 50, minPercent: 50, maxPercent: 90, windowKnown: true, lastAttempt: null, setBy: null, updatedAt: null, why: null },
    maintenance: {
      enabled: false, intervalHours: 3, defaultIntervalHours: 3, minIntervalHours: 1, maxIntervalHours: 168,
      updatedAt: null, setBy: null, live: null, lastRun: null,
      nextEligibleAt: null, nextRunAt: null, waitingOn: "off", pauseReason: null, runsError: null,
    },
    project: PROJECT,
    changed: false,
    at: new Date().toISOString(),
    actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
    settings: { project: PROJECT, enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null },
    effective: { enabled: true, wakeIntervalMinutes: 60, reason: null, monitorPrompt: null, until: null, isDefault: true, configured: false, lapsed: false, updatedAt: null },
    defaults: { project: PROJECT, enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null },
    defaultWakeIntervalMinutes: 60,
    monitorPromptLength: 0,
    cardText: null,
    policy: { checkIntervalMinutes: 5, staleAfterMinutes: 15, retryGuardWakes: 2 },
    state: { lastCheckAt: ago(3), lastWakeAt: null, lastWakeReasons: [], outstandingWake: null, retryGuard: [], sourceGap: null, accountingGap: null },
    stateError: null,
    lastRun: null,
    lastDelivery: null,
    journalError: null,
    ...overrides,
  };
}

/** A record on 30 minutes with a reason, as the route reads it back. */
function configured(overrides: Partial<SeatTickSettingsAnswer> = {}): SeatTickSettingsAnswer {
  const base = record();
  return {
    ...base,
    settings: { ...base.settings, wakeIntervalMinutes: 30, reason: "a release afternoon", instructionLines: [{ text: "a release afternoon", author: { kind: "gateway", conversationId: null, project: null, seatEpoch: null }, at: ago(60) }], updatedAt: ago(60), setBy: { kind: "gateway", conversationId: null, project: null, seatEpoch: null } },
    effective: { ...base.effective, wakeIntervalMinutes: 30, reason: "a release afternoon", isDefault: false, configured: true, updatedAt: ago(60) },
    ...overrides,
  };
}

interface Recorded { url: string; method: string; body: Record<string, unknown> }

const realFetch = globalThis.fetch;
const requests: Recorded[] = [];
/** When set, a settings GET waits on it: the test releases the read. */
let getGate: Promise<void> | null = null;
/** What `/api/orchestrator/seat` answers. */
let seatBody: unknown = {};
/** What the next GET answers. */
let getAnswer: SeatTickSettingsAnswer;
/** How the GET fails, when it does: `500` is a refusal, `malformed` is a 200
    whose body is not the answer — a truncated reply, a proxy's own page. */
let getFails: false | 500 | "malformed" = false;
/** What the next PUT answers; a queue whose last entry repeats. */
let putAnswers: Array<{ status: number; body: unknown } | "throw">;
/** When set, a PUT is answered by this instead of the queue. */
let putHandler: ((body: Record<string, unknown>) => { status: number; body: unknown }) | null;

/* The agent mapping the maintainer picker reads and writes: `/api/roles`, with
   the launch catalogue the server offers. */
const effortsOf = (...tiers: string[]) => tiers;
const LAUNCH_CHOICES = [
  { engine: "claude", models: [
    { id: "opus", label: "Opus 5.5", shortLabel: "Opus 5.5", use: "review", efforts: effortsOf("low", "medium", "high", "xhigh", "max") },
    { id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5", shortLabel: "Sonnet 5.5", use: "implement", efforts: effortsOf("low", "medium", "high", "xhigh", "max") },
  ] },
  { engine: "codex", models: [
    { id: "gpt-6.1-sol", label: "GPT-6.1-Sol", shortLabel: "6.1-Sol", use: "review", efforts: effortsOf("low", "medium", "high", "xhigh", "max", "ultra") },
    { id: "gpt-6-luna", label: "GPT-6-Luna", shortLabel: "6-Luna", use: "general", efforts: effortsOf("low", "medium", "high", "xhigh", "max") },
  ] },
];
/** Engines a test adds to the catalogue the server offers (Antigravity, for the confirmation cases). */
let extraChoices: typeof LAUNCH_CHOICES = [];
const ANTIGRAVITY_CHOICE = { engine: "antigravity", models: [
  { id: "gemini-4-neon", label: "Gemini 4 Neon", shortLabel: "Neon", use: "general", efforts: effortsOf("low", "medium", "high") },
] };
let maintainerConfig: { engine: string; model: string; effort: string; agentMemoryMaxBytes?: number | null };
let rolesRevision: number;
/** How `/api/roles` PUT answers; the default applies the config. */
let rolesPut: null | { status: number; body: unknown };
let rolesGetFails = false;
const rolesCatalogue = () => ({
  revision: `rev-${rolesRevision}`,
  health: "ok",
  launchChoices: [...LAUNCH_CHOICES, ...extraChoices],
  roles: [{ id: "maintainer", name: "Maintainer", config: maintainerConfig }],
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? "GET";
  const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
  requests.push({ url, method, body });
  if (url.startsWith("/api/roles")) {
    if (method === "PUT") {
      if (rolesPut) return json(rolesPut.body, rolesPut.status);
      const config = (body.overrides as { maintainer: { config: typeof maintainerConfig } }).maintainer.config;
      maintainerConfig = config;
      rolesRevision += 1;
      return json(rolesCatalogue());
    }
    return rolesGetFails ? json({ error: "unreadable" }, 500) : json(rolesCatalogue());
  }
  if (url.startsWith("/api/orchestrator/seat")) return json(seatBody);
  if (!url.startsWith("/api/monitor/seat-tick/settings")) return json({});
  if (method === "PUT" && putHandler) {
    const answered = putHandler(body);
    return json(answered.body, answered.status);
  }
  if (method === "PUT") {
    const next = putAnswers.length > 1 ? putAnswers.shift()! : putAnswers[0]!;
    if (next === "throw") throw new Error("network dropped");
    return json(next.body, next.status);
  }
  if (getGate) await getGate;
  if (getFails === 500) return json({ error: "seat tick settings are unreadable" }, 500);
  if (getFails === "malformed") return json({ ok: true });
  return json(getAnswer);
}) as typeof fetch;

const roots = new Set<Root>();
let previousTimeZone: string | undefined;
let previousEffectiveTimeZone: string;
let maintenanceClockPinned = false;
let maintenanceTimeZoneChanged = false;

/** Unmount and deregister, so a root is torn down exactly once and never
    after the DOM under it has been cleared. */
function unmount(root: Root): void {
  if (!roots.delete(root)) return;
  flushSync(() => root.unmount());
}

beforeEach(() => {
  previousTimeZone = process.env.TZ;
  previousEffectiveTimeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  maintenanceClockPinned = false;
  maintenanceTimeZoneChanged = false;
  resetSeatTickSettingsCacheForTests();
  resetMaintainerRoleCacheForTests();
  maintainerConfig = { engine: "codex", model: "gpt-6.1-sol", effort: "medium" };
  extraChoices = [];
  rolesRevision = 1;
  rolesPut = null;
  rolesGetFails = false;
  requests.length = 0;
  getAnswer = record();
  getGate = null;
  seatBody = {};
  getFails = false;
  putAnswers = [{ status: 200, body: record() }];
  putHandler = null;
});
afterEach(() => {
  if (maintenanceClockPinned) {
    setSystemTime();
    if (maintenanceTimeZoneChanged) {
      if (previousTimeZone === undefined) delete process.env.TZ;
      else process.env.TZ = previousTimeZone;
    }
  }
  for (const root of [...roots]) unmount(root);
  dom.document.body.replaceChildren();
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

const view = () => <SeatTickChip project={PROJECT} projectName="Viewer" />;

async function settle(root: Root, rounds = 4): Promise<void> {
  for (let round = 0; round < rounds; round += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => root.render(view()));
  }
}

async function mount(): Promise<{ root: Root }> {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view()));
  await settle(root);
  return { root };
}

const body = () => dom.document.body as unknown as HTMLElement;
const chip = () => body().querySelector("[data-seat-tick-chip]") as HTMLElement;
const popover = () => body().querySelector("[data-seat-tick-popover]") as HTMLElement | null;
const field = <T extends HTMLElement>(selector: string) => body().querySelector(selector) as T;
/** The panel's one Save: absent while nothing changed. */
const save = () => body().querySelector("[data-seat-tick-save]") as HTMLButtonElement | null;
const press = (button: HTMLButtonElement | null) => flushSync(() => button!.click());
const restore = () => body().querySelector("[data-seat-tick-restore]") as HTMLButtonElement | null;
const summary = () => body().querySelector("[data-seat-tick-summary]")?.textContent ?? "";
const detail = () => body().querySelector("[data-seat-tick-status-detail]")?.textContent ?? "";
const puts = () => requests.filter((entry) => entry.method === "PUT" && entry.url.startsWith("/api/monitor/seat-tick/settings"));
const rolePuts = () => requests.filter((entry) => entry.method === "PUT" && entry.url.startsWith("/api/roles"));
const gets = () => requests.filter((entry) => entry.method === "GET" && entry.url.startsWith("/api/monitor/seat-tick/settings"));

/** A controlled field, typed through its own React props. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const key = Object.keys(element).find((name) => name.startsWith("__reactProps$"))!;
  const props = (element as unknown as Record<string, { onChange(event: unknown): void }>)[key]!;
  element.value = value;
  flushSync(() => props.onChange({ target: element }));
}

async function open(root: Root): Promise<void> {
  /* A real pointer focuses the control it lands on, and the layer's focus
     return is measured against that. */
  chip().focus();
  flushSync(() => chip().click());
  await settle(root);
  expect(popover()).not.toBeNull();
}

/** Steps back to the root list when a section's page is shown. */
async function toRoot(root: Root): Promise<void> {
  const back = body().querySelector("[data-seat-tick-back]") as HTMLButtonElement | null;
  if (!back) return;
  flushSync(() => back.click());
  await settle(root);
}

/** Opens a section's page from the root list, through its own row. */
async function go(root: Root, page: string): Promise<void> {
  await toRoot(root);
  const row = body().querySelector(`[data-seat-tick-open="${page}"]`) as HTMLButtonElement | null;
  expect(row).not.toBeNull();
  flushSync(() => row!.click());
  await settle(root);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe(page);
}

/** The text of the root list and of every page but `except`, visited in turn. */
async function everyPageText(root: Root, except = "details"): Promise<string> {
  await toRoot(root);
  let text = popover()!.textContent ?? "";
  const keys = [...body().querySelectorAll("[data-seat-tick-open]")].map((row) => row.getAttribute("data-seat-tick-open")!);
  for (const key of keys) {
    if (key === except) continue;
    await go(root, key);
    text += `\n${popover()!.textContent ?? ""}`;
  }
  await toRoot(root);
  return text;
}

/** A root row's value. */
const rowValue = (key: string) => body().querySelector(`[data-seat-tick-open="${key}"] [data-seat-tick-row-value]`)?.textContent ?? null;

test("the closed chip is one face and one dot: the configured schedule, and the actual state beside it", async () => {
  getAnswer = configured();
  const { root } = await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("healthy");
  expect(chip().textContent).toContain("30 min");
  expect(chip().getAttribute("aria-valuetext")).toBe("30 min, custom. every 30 min · last check 3m ago");
  expect(chip().querySelector("[data-seat-tick-dot]")?.getAttribute("data-seat-tick-dot")).toBe("ok");
  /* One line, and it carries both halves. */
  expect(chip().getAttribute("title")).toBe("Tick: every 30 min · last check 3m ago\nDrag to change how often the seat wakes · click for settings");
  expect(popover()).toBeNull();

  await open(root);
  expect(rowValue("wakes")).toBe("every 30 min");
  await go(root, "wakes");
  /* The form is bound to the STORED record, not to the defaults. */
  expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("30");
  expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").value).toBe("a release afternoon");
  expect(field<HTMLButtonElement>("[data-seat-tick-enabled]").getAttribute("aria-checked")).toBe("true");
  /* Nothing to save until something changes, so there is no Save to see;
     there IS something to restore, and it says what it restores. */
  expect(save()).toBeNull();
  expect(restore()?.textContent).toBe("Reset schedule");
});

test("the status names the blocker once, with the last check beside the tick's own state", async () => {
  getAnswer = record({
    state: {
      lastCheckAt: ago(3),
      lastWakeAt: ago(120),
      lastWakeReasons: ["interval"],
      outstandingWake: { preparedAt: ago(120), dispatch: "refused" },
      retryGuard: [],
      sourceGap: null,
      accountingGap: null,
    },
    lastDelivery: { at: ago(120), outcome: "deferred-outstanding" },
  });
  const { root } = await mount();
  await open(root);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-state")).toBe("blocked");
  expect(rowValue("status")).toBe("held");
  await go(root, "status");
  expect(summary()).toBe("Wakes: every 60 min · last check 3m ago");
  expect(detail()).toBe("Held: unresolved wake since 2h ago (dispatch refused)");
  /* Once: the blocker is not a sentence, a row and a Blocker row as well. */
  expect(popover()!.textContent!.split("unresolved wake").length - 1).toBe(1);
  expect(popover()!.textContent).not.toContain("Blocker");
  expect(popover()!.textContent).not.toContain("Actually");
  expect(body().querySelector("[data-seat-tick-body] dl")).toBeNull();
  /* The last delivery is on the Details page, and nowhere else. */
  expect(await everyPageText(root)).not.toContain("Last delivery");
  await go(root, "details");
  const details = body().querySelector("[data-seat-tick-details]")!;
  expect(details.querySelector("[data-seat-tick-last-delivery]")?.textContent).toBe("Last delivery: deferred · 2h ago");
});

test("the root is a list, one row per section with its value on one line and no control inside; Status holds the wakes and maintenance lines", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  const list = body().querySelector("[data-seat-tick-list]")!;
  expect(list.tagName).toBe("NAV");
  expect(list.getAttribute("aria-label")).toBe("Seat tick sections");
  expect([...list.querySelectorAll("[data-seat-tick-open]")].map((row) => [row.getAttribute("data-seat-tick-open"), row.querySelector("[data-seat-tick-row-title]")?.textContent, row.querySelector("[data-seat-tick-row-value]")?.textContent]))
    .toEqual([
      ["status", "Status", "at next check"],
      ["autonomy", "Full autonomy", "off"],
      ["turbo", "Turbo", "off"],
      ["wakes", "Wakes", "every 30 min"],
      ["maintenance", "Maintenance", "off"],
      ["autoRotate", "Auto-rotation", "off"],
      ["details", "Details", ""],
    ]);
  expect(list.querySelector("[role=switch], input, select, textarea, a")).toBeNull();
  /* Nothing changed, so the root shows no Save. */
  expect(save()).toBeNull();
  expect(popover()!.textContent).toContain("Seat tick · Viewer");
  await go(root, "status");
  expect(body().querySelector("[data-seat-tick-page-title]")?.textContent).toBe("Status");
  const status = body().querySelector("[data-seat-tick-status]")!;
  expect(status.querySelector("[data-seat-tick-summary]")?.textContent).toBe("Wakes: every 30 min · last check 3m ago");
  expect(status.querySelector("[data-seat-tick-maintenance-summary]")?.textContent).toBe("Maintenance off");
});

test("an enabled tick with no recent check renders as enabled AND stale, never as healthy or delivered", async () => {
  getAnswer = record({
    state: { lastCheckAt: ago(30), lastWakeAt: null, lastWakeReasons: [], outstandingWake: null, retryGuard: [], sourceGap: null, accountingGap: null },
  });
  const { root } = await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("stale");
  /* The face still reports the schedule the tick is configured on. */
  expect(chip().textContent).toContain("1 h");
  expect(chip().getAttribute("aria-valuetext")).toBe("every hour, the default. every 60 min · stale: last check 30m ago");
  expect(chip().querySelector("[data-seat-tick-dot]")?.getAttribute("data-seat-tick-dot")).toBe("warn");
  await open(root);
  expect(rowValue("status")).toBe("stale");
  await go(root, "wakes");
  expect(field<HTMLButtonElement>("[data-seat-tick-enabled]").getAttribute("aria-checked")).toBe("true");
  await go(root, "status");
  expect(summary()).toBe("Wakes: every 60 min · stale: last check 30m ago");
  /* Stale is explained once, in the detail line. */
  expect(detail()).toBe("Checks run every 5 min — the tick may be down.");
});

test("a project the tick has never recorded says unknown rather than quiet", async () => {
  getAnswer = record({ state: null });
  const { root } = await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("unknown");
  expect(chip().querySelector("[data-seat-tick-dot]")?.getAttribute("data-seat-tick-dot")).toBe("unknown");
  await open(root);
  expect(rowValue("status")).toBe("unknown");
  await go(root, "status");
  expect(summary()).toBe("Wakes: every 60 min · state unknown");
  expect(detail()).toBe("State unknown: the tick has not recorded this project yet.");
});

test("a save displays what was sent and then adopts what the route read back", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "30");
  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "a release afternoon");
  /* The record the route reads back is NOT what was sent: the module clamps,
     redacts and stamps, and the display has to follow the record. */
  putAnswers = [{
    status: 200,
    body: { ...configured({ changed: true }), settings: { ...configured().settings, reason: "a release afternoon (recorded)", instructionLines: [{ ...configured().settings.instructionLines![0]!, text: "a release afternoon (recorded)" }] } },
  }];
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, wakeIntervalMinutes: 30, reason: "a release afternoon" });
  expect(chip().textContent).toContain("30 min");
  expect(chip().getAttribute("aria-valuetext")).toBe("30 min, custom. every 30 min · last check 3m ago");
  expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").value).toBe("a release afternoon (recorded)");
  expect(save()).toBeNull();
  expect(body().querySelector("[data-seat-tick-error]")).toBeNull();
});

test("a refused save rolls the display back, shows the server's own text, keeps the draft and re-reads the record once", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  const before = chip().textContent;
  const readsBefore = gets().length;

  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "600000");
  putAnswers = [{
    status: 400,
    body: { error: "wakeIntervalMinutes must be at most 525600; disable the tick instead of setting a longer interval" },
  }];
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(1);
  /* Rolled back: the chip is the record again. */
  expect(chip().textContent).toBe(before);
  /* The module's words, verbatim, where the form is. */
  const error = body().querySelector("[data-seat-tick-error]");
  expect(error?.getAttribute("role")).toBe("alert");
  expect(error?.textContent).toBe("wakeIntervalMinutes must be at most 525600; disable the tick instead of setting a longer interval");
  /* The value that has to be corrected is still in hand. */
  expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("600000");
  /* One re-read, and no second write. */
  expect(gets().length).toBe(readsBefore + 1);
  expect(puts()).toHaveLength(1);
  /* The status is the record again; the root row keeps the unsaved draft. */
  await toRoot(root);
  expect(rowValue("wakes")).toBe("every 10000 h");
  await go(root, "status");
  expect(summary()).toContain("every 30 min");
});

test("a save whose reply is lost rolls back the same way and sends nothing more", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  const readsBefore = gets().length;
  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "another reason");
  putAnswers = ["throw"];
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(1);
  expect(body().querySelector("[data-seat-tick-error]")?.textContent).toContain("no answer");
  await go(root, "status");
  expect(summary()).toContain("every 30 min");
  expect(gets().length).toBe(readsBefore + 1);
});

test("Restore default sends the default with no reason, and only while there is a setting to restore", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  putAnswers = [{ status: 200, body: record({ changed: true }) }];
  flushSync(() => restore()!.click());
  await settle(root);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, enabled: true, wakeIntervalMinutes: null, untilMinutes: null });
  expect(chip().textContent).toContain("1 h");
  expect(chip().getAttribute("aria-valuetext")).toBe("every hour, the default. every 60 min · last check 3m ago");
  expect(restore()).toBeNull();
});

test("Escape steps back from a page, then closes; an outside pointer closes; focus returns to the row, then the chip", async () => {
  const { root } = await mount();
  await open(root);
  const escape = () => flushSync(() => {
    dom.window.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never);
  });
  await go(root, "wakes");
  /* Opening a page puts focus on its way back. */
  expect(dom.document.activeElement?.hasAttribute("data-seat-tick-back")).toBe(true);
  expect(body().querySelector("[data-seat-tick-back]")?.textContent).toBe("← Back");
  expect(body().querySelector("[data-seat-tick-back]")?.getAttribute("aria-label")).toBe("Back to seat tick sections");
  escape();
  await settle(root, 2);
  expect(popover()).not.toBeNull();
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe("root");
  expect(dom.document.activeElement?.getAttribute("data-seat-tick-open")).toBe("wakes");
  escape();
  await settle(root, 2);
  expect(popover()).toBeNull();
  expect(dom.document.activeElement?.getAttribute("data-seat-tick-chip")).toBe("healthy");

  /* Every opening starts at the root list. */
  await open(root);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe("root");
  await go(root, "details");
  flushSync(() => {
    dom.window.dispatchEvent(new dom.Event("pointerdown", { bubbles: true }) as never);
  });
  await settle(root, 2);
  expect(popover()).toBeNull();
  await open(root);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe("root");
});

test("a read that does not answer claims nothing about the tick, and neither does a 200 that is not the answer", async () => {
  getFails = 500;
  const refused = await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("unknown");
  /* With no record there is no stop to drag from, so the title offers no drag
     and the cursor is the one a click gets. */
  expect(chip().getAttribute("title")).toBe("Tick: could not read");
  expect(chip().className).toContain("cursor-pointer");
  expect(chip().className).not.toContain("cursor-grab");
  await open(refused.root);
  /* No record, so no form bound to one and no facts asserted. */
  expect(body().querySelector("[data-seat-tick-details]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-list]")).toBeNull();
  expect(summary()).toBe("Wakes: could not read");

  /* The case that would otherwise crash the whole incumbent row: a readable
     200 carrying a body this client cannot read.

     The first root is UNMOUNTED before the body is cleared: wiping
     `document.body` under a live root leaves React's later unmount calling
     `removeChild` on a node that is already gone, which reports as an
     uncaught DOMException and is indistinguishable from a real unmount
     regression in this component. */
  unmount(refused.root);
  resetSeatTickSettingsCacheForTests();
  getFails = "malformed";
  await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("unknown");
  expect(chip().getAttribute("title")).toBe("Tick: could not read");
  expect(chip().textContent).toContain("—");
});

/* The first frame. The settings read is held on a promise the test releases, so
   what is asserted before it answers is what the card paints with the data it
   already has. */
function summaryOf(answer: SeatTickSettingsAnswer): SeatTickSettingsAnswer {
  return { ...answer, view: "summary", journalError: "not read", lastRun: null, lastDelivery: null };
}

test("a seat answer's tick summary paints the toggle's state in the first frame, and the read only refreshes it", async () => {
  let release!: () => void;
  getGate = new Promise<void>((resolve) => { release = resolve; });
  getAnswer = configured({ settings: { ...configured().settings, wakeIntervalMinutes: 15 }, effective: { ...configured().effective, wakeIntervalMinutes: 15 } });
  seatBody = { seat: null, pending: null, exists: true, tick: summaryOf(configured()) };
  await fetchOrchestratorSeat(PROJECT);

  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view()));
  /* Nothing has answered yet but the seat: the toggle already names its stop. */
  expect(gets().length).toBe(1);
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("healthy");
  expect(chip().textContent).toContain("30 min");
  expect(chip().textContent).not.toContain("…");
  expect(chip().getAttribute("aria-valuetext")).toContain("30 min");

  release();
  await settle(root);
  /* The separate read replaced the seed with what the route holds now. */
  expect(chip().textContent).toContain("15 min");
});

test("a seeded toggle accepts a move before its own read has answered", async () => {
  let release!: () => void;
  getGate = new Promise<void>((resolve) => { release = resolve; });
  seedSeatTickSettings(PROJECT, summaryOf(configured()));
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view()));
  /* The seeded reading is the record a write is built from. */
  chip().focus();
  for (const key of ["ArrowRight", "Enter"]) flushSync(() => chip().dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never));
  release();
  await settle(root, 6);
  expect(puts().length).toBeGreaterThan(0);
});

test("a seeded tick whose last checks failed paints blocked in the first frame, while the read is held", async () => {
  let release!: () => void;
  getGate = new Promise<void>((resolve) => { release = resolve; });
  getFails = 500;
  seedSeatTickSettings(PROJECT, summaryOf(configured({ checkErrorAlarm: { since: ago(3), detail: "the last 3 checks failed" } })));
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view()));
  expect(gets().length).toBe(1);
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("blocked");
  release();
  await settle(root);
  /* A failed read keeps the seed, so the alarm is still shown, not a healthy tick. */
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("blocked");
});

test("without a seed the toggle keeps its placeholder until the read answers", async () => {
  let release!: () => void;
  getGate = new Promise<void>((resolve) => { release = resolve; });
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(view()));
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("unknown");
  expect(chip().textContent).toContain("…");
  release();
  await settle(root);
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("healthy");
});

test("a seed never replaces a reading the tab already holds, and a body that is not a summary is ignored", async () => {
  seedSeatTickSettings(PROJECT, summaryOf(configured()));
  seedSeatTickSettings(PROJECT, summaryOf(record()));
  getFails = 500;
  const { root } = await mount();
  /* The first seed stands; the failed read keeps the last read-back. */
  expect(chip().textContent).toContain("30 min");
  unmount(root);

  resetSeatTickSettingsCacheForTests();
  seedSeatTickSettings(PROJECT, configured());
  seedSeatTickSettings(PROJECT, { ok: true });
  seedSeatTickSettings(PROJECT, undefined);
  await mount();
  expect(chip().getAttribute("data-seat-tick-chip")).toBe("unknown");
});

test("an unreadable store is reported in the section and quoted only inside Details", async () => {
  /* A filesystem error names the path it failed to open. Invented here rather
     than lifted from a real run, and assembled so the literal never sits in
     the source as one string. */
  const path = ["/home", "someone", ".config", "agent-log-viewer", "state", "seat-tick.json"].join("/");
  getAnswer = configured({
    state: null,
    stateError: `EACCES: permission denied, open '${path}'`,
    journalError: `EACCES: permission denied, open '${path}l'`,
  });
  const { root } = await mount();
  await open(root);
  /* The root's Details row says a read failed, with a warning dot. */
  expect(rowValue("details")).toBe("read error");
  expect(body().querySelector('[data-seat-tick-open="details"] [data-seat-tick-dot]')?.getAttribute("data-seat-tick-dot")).toBe("warn");

  /* The FACT that each store failed is on the Status page — criterion 2
     requires the panel to say so. */
  await go(root, "status");
  const section = body().querySelector("[data-seat-tick-body]")!;
  expect(section.querySelector("[data-seat-tick-state-unreadable]")?.getAttribute("role")).toBe("status");
  expect(section.querySelector("[data-seat-tick-journal-unreadable]")?.getAttribute("role")).toBe("status");
  expect(detail()).toBe("State unknown: could not read the tick record.");

  /* WHAT they said is on the Details page, with the rest of the raw record. */
  const outside = await everyPageText(root);
  expect(outside).not.toContain(path);
  expect(outside).not.toContain("EACCES");
  await go(root, "details");
  const details = body().querySelector("[data-seat-tick-details]")!;
  expect(details.querySelector("[data-seat-tick-state-error]")?.textContent).toContain(path);
  expect(details.querySelector("[data-seat-tick-journal-error]")?.textContent).toContain(path);
  expect(chip().getAttribute("title")).not.toContain(path);
});

test("a non-finite interval is sent as typed, so the module refuses it instead of the tick silently restoring the default", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  /* `Number("1e400")` is Infinity, which `JSON.stringify` writes as `null` —
     and the module reads `null` as «restore the default». So the entry has to
     reach the wire AS TYPED.

     `1e400` is the reachable case: it is a value a number input accepts.
     «abc» is not — the control rejects it and leaves the field empty, which
     already means «the default» and is the documented entry for it, asserted
     below so the narrowness is on the record rather than assumed. */
  putAnswers = [{ status: 400, body: { error: "wakeIntervalMinutes must be a positive number of minutes, or null for the default" } }];
  const input = field<HTMLInputElement>("[data-seat-tick-interval]");
  type(input, "1e400");
  press(save());
  await settle(root);
  const sent = puts().at(-1)!.body;
  expect(sent.wakeIntervalMinutes).toBe("1e400");
  expect(sent.wakeIntervalMinutes).not.toBeNull();
  /* The module's own words. */
  expect(body().querySelector("[data-seat-tick-error]")?.textContent).toContain("must be a positive number of minutes");

  /* And the entry a number input cannot hold never becomes an interval at all. */
  type(input, "abc");
  expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("");
  /* Rolled back to the record. */
  await go(root, "status");
  expect(summary()).toContain("every 30 min");
});

test("the popover leaves with its chip rather than clamping to the viewport edge", async () => {
  const { root } = await mount();
  await open(root);
  /* The popover does not lock body scroll, so the surface under it scrolls
     while it is open; the placement math clamps a scrolled-away anchor back to
     the edge instead of following it off, so the chip's own visibility is what
     has to end the popover. */
  const anchor = chip() as unknown as { getBoundingClientRect: () => unknown };
  anchor.getBoundingClientRect = () => ({ top: -400, bottom: -376, left: 500, right: 600, width: 100, height: 24, x: 500, y: -400 });
  flushSync(() => {
    dom.window.dispatchEvent(new dom.Event("scroll", { bubbles: true }) as never);
  });
  await settle(root, 2);
  expect(popover()).toBeNull();
});

test("nothing outside Details carries an id, a key or a path", async () => {
  getAnswer = configured({
    cardText: "This project's seat tick is not on its default settings\n\nmonitor-ref: seat-tick-settings",
    settings: {
      ...configured().settings,
      monitorPrompt: "Look at the release lane first.",
      setBy: { kind: "agent", conversationId: "conversation_worker_sentinel", project: null, seatEpoch: null },
    },
    monitorPromptLength: 31,
    lastRun: { at: ago(3), verdict: "quiet", reasons: [], delivery: null, detail: "nothing owed" },
  });
  const { root } = await mount();
  await open(root);
  /* The root and every page but Details, visited in turn. */
  const outside = await everyPageText(root);
  expect(outside).not.toContain("conversation_worker_sentinel");
  expect(outside).not.toContain("monitor-ref");
  expect(outside).not.toContain("/api/monitor/seat-tick");
  /* The Details page is where the ids live, open as a page of its own. */
  await go(root, "details");
  const details = body().querySelector("[data-seat-tick-details]")!;
  expect(details.textContent).toContain("conversation_worker_sentinel");
  expect(chip().getAttribute("title")).not.toContain("conversation_worker_sentinel");
});

/*
 * The board maintenance group inside the popover (#2162): its own switch and
 * interval over the `maintenance` block of the same settings answer, saved by
 * the panel's one Save together with the tick's fields and the maintainer's
 * agent.
 */

const mSwitch = () => body().querySelector("[data-seat-tick-maintenance-enabled]") as HTMLButtonElement;
const mInterval = () => body().querySelector("[data-seat-tick-maintenance-interval]") as HTMLInputElement | null;
const mGroup = () => body().querySelector("[data-seat-tick-maintenance]") as HTMLElement | null;
const mSummary = () => body().querySelector("[data-seat-tick-maintenance-summary]")?.textContent ?? "";
const mRows = () => Object.fromEntries([...body().querySelectorAll("[data-seat-tick-maintenance-row]")].map((entry) => [
  entry.getAttribute("data-seat-tick-maintenance-row"),
  entry.querySelectorAll("span")[1]?.textContent ?? "",
]));
const pick = <T extends HTMLElement>(selector: string) => body().querySelector(selector) as T;

/** A select changed the way a person changes it: its value, then a bubbling
    `change` the React root hears. */
function choose(element: HTMLSelectElement, value: string): void {
  element.value = value;
  flushSync(() => {
    element.dispatchEvent(new dom.Event("change", { bubbles: true }) as never);
  });
}

type MaintenanceBlock = NonNullable<SeatTickSettingsAnswer["maintenance"]>;
function pinMaintenanceClock(): void {
  // These cases expect times for runs that start and end on the same local day.
  if (previousEffectiveTimeZone !== "UTC") {
    process.env.TZ = "UTC";
    maintenanceTimeZoneChanged = true;
  }
  setSystemTime(new Date("2026-11-12T12:00:00Z"));
  maintenanceClockPinned = true;
}

function withMaintenance(overrides: Partial<MaintenanceBlock>, base: SeatTickSettingsAnswer = record()): SeatTickSettingsAnswer {
  return { ...base, maintenance: { ...base.maintenance!, ...overrides } };
}
const endedRun = (overrides: Partial<NonNullable<MaintenanceBlock["lastRun"]>> = {}): NonNullable<MaintenanceBlock["lastRun"]> => ({
  runId: "run-1", taskId: "card-from-the-last-run", conversationId: "conv-1", state: "succeeded",
  claimedAt: ago(200), launchedAt: ago(199), endedAt: ago(185), failure: null,
  counts: { writes: 14, tasks: 9, status: 4, closed: 2, created: 1, text: 5, details: 0, looks: 2 }, attentionCount: 3,
  ...overrides,
});

test("maintenance: turned off, its page holds the one hint with no agent line and no clause, and no interval", async () => {
  const { root } = await mount();
  await open(root);
  expect(rowValue("maintenance")).toBe("off");
  await go(root, "maintenance");
  expect(body().querySelector("[data-seat-tick-page-title]")?.textContent).toBe("Board maintenance");
  const group = mGroup()!;
  expect(group.getAttribute("data-seat-tick-maintenance")).toBe("off");
  expect(mSwitch().getAttribute("aria-checked")).toBe("false");
  expect(mSwitch().closest("div")?.textContent).toBe("Enable");
  /* What the switch starts, once; the agent it runs on is the picker below. */
  expect(group.querySelector("[data-seat-tick-maintenance-about]")?.textContent).toBe("Tidies tasks and closes stale lanes (over 14 days idle or already merged). Pauses while wakes are off.");
  expect(group.textContent).not.toContain("tidies task statuses");
  expect(group.textContent).not.toContain("At most once per interval");
  /* The interval belongs to a maintenance that is on. */
  expect(mInterval()).toBeNull();
  expect(save()).toBeNull();
  expect(mRows()).toEqual({ last: "never", next: "off" });
  await go(root, "status");
  expect(mSummary()).toBe("Maintenance off");
});

test("maintenance: turning it on shows the interval, and the one Save sends only the maintenance change", async () => {
  pinMaintenanceClock();
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  press(mSwitch());
  expect(mInterval()!.value).toBe("3");
  type(mInterval()!, "6");
  expect(save()).not.toBeNull();
  putAnswers = [{
    status: 200,
    body: withMaintenance({ enabled: true, intervalHours: 6, updatedAt: ago(0), waitingOn: null, nextRunAt: new Date(Date.now() + 5 * 60_000).toISOString() }, record({ changed: true })),
  }];
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, maintenance: { enabled: true, intervalHours: 6 } });
  expect(rolePuts()).toHaveLength(0);
  /* The form shows what the route read back, and the group moved to «on». */
  expect(mGroup()!.getAttribute("data-seat-tick-maintenance")).toBe("on");
  expect(mInterval()!.value).toBe("6");
  expect(save()).toBeNull();
  expect(mRows().next).toMatch(/^first run ≈ \d{2}:\d{2}$/);
  await go(root, "status");
  expect(mSummary()).toMatch(/^Maintenance every 6 h · never run$/);
});

test("one Save carries the tick's fields and the maintenance fields in one request", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "45");
  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "a release afternoon");
  await go(root, "maintenance");
  press(mSwitch());
  expect(body().querySelectorAll("[data-seat-tick-save]")).toHaveLength(1);
  /* Back on the root list the two edited rows carry the unsaved mark, and only they. */
  await toRoot(root);
  expect([...body().querySelectorAll("[data-seat-tick-row-unsaved]")].map((mark) => mark.closest("[data-seat-tick-open]")!.getAttribute("data-seat-tick-open"))).toEqual(["wakes", "maintenance"]);
  expect(body().querySelectorAll("[data-seat-tick-save]")).toHaveLength(1);
  putAnswers = [{ status: 200, body: withMaintenance({ enabled: true }, configured({ changed: true })) }];
  press(save());
  await settle(root);
  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, wakeIntervalMinutes: 45, reason: "a release afternoon", maintenance: { enabled: true } });
});

test("restoring the tick defaults leaves an unsaved maintenance draft alone", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  press(mSwitch());
  type(mInterval()!, "8");
  putAnswers = [{ status: 200, body: record({ changed: true }) }];
  await go(root, "wakes");
  press(restore());
  await settle(root);
  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, enabled: true, wakeIntervalMinutes: null, untilMinutes: null });
  /* The restore moved settings.updatedAt, as every write does; the maintenance
     fields still hold what was typed and still wait on the Save. */
  await go(root, "maintenance");
  expect(mSwitch().getAttribute("aria-checked")).toBe("true");
  expect(mInterval()!.value).toBe("8");
  expect(save()).not.toBeNull();
});

test("maintenance: an empty interval is sent as null, the default, and a non-finite one goes as typed", async () => {
  getAnswer = withMaintenance({ enabled: true, intervalHours: 12, waitingOn: "interval" });
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  expect(mInterval()!.value).toBe("12");
  type(mInterval()!, "");
  putAnswers = [{ status: 200, body: withMaintenance({ enabled: true, intervalHours: 3 }) }];
  press(save());
  await settle(root);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, maintenance: { intervalHours: null } });

  type(mInterval()!, "1e400");
  putAnswers = [{ status: 200, body: withMaintenance({ enabled: true, intervalHours: 3 }) }];
  press(save());
  await settle(root);
  expect(puts()[1]!.body).toEqual({ project: PROJECT, maintenance: { intervalHours: "1e400" } });
});

test("a refusal shows beside the Save in the server's words, and keeps what was typed", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  press(mSwitch());
  type(mInterval()!, "5");
  putAnswers = [{ status: 400, body: { error: "maintenance.intervalHours must be between 1 and 168" } }];
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(1);
  const error = body().querySelector("[data-seat-tick-error]");
  expect(error?.getAttribute("role")).toBe("alert");
  expect(error?.textContent).toBe("maintenance.intervalHours must be between 1 and 168");
  expect(mInterval()!.value).toBe("5");
  /* The Save is still there to try again. */
  expect(save()).not.toBeNull();
});

test("maintenance: a run in progress is named with its start and its card", async () => {
  pinMaintenanceClock();
  getAnswer = withMaintenance({
    enabled: true, waitingOn: "live-run",
    live: { ...endedRun({ state: "running", endedAt: null, taskId: "live-card" }), counts: endedRun().counts },
  });
  const { root } = await mount();
  await open(root);
  expect(rowValue("maintenance")).toBe("running");
  await go(root, "maintenance");
  expect(mGroup()!.getAttribute("data-seat-tick-maintenance")).toBe("running");
  expect(mRows().next).toBe("after current run");
  expect(mGroup()!.querySelector("[data-seat-tick-maintenance-card]")?.textContent).toBe("Run card");
  await go(root, "status");
  expect(mSummary()).toMatch(/^Maintenance running since \d{2}:\d{2}$/);
});

test("maintenance: a succeeded run shows its time and count, and N need you opens the run's card from the status and the group", async () => {
  pinMaintenanceClock();
  getAnswer = withMaintenance({ enabled: true, waitingOn: "interval", lastRun: endedRun(), nextRunAt: new Date(Date.now() + 3 * 3_600_000).toISOString() });
  const { root } = await mount();
  await open(root);
  expect(rowValue("maintenance")).toBe("3 need you");
  expect(body().querySelector('[data-seat-tick-open="maintenance"] [data-seat-tick-dot]')?.getAttribute("data-seat-tick-dot")).toBe("warn");
  /* No id outside Details. */
  expect(await everyPageText(root)).not.toContain("card-from-the-last-run");
  await go(root, "maintenance");
  expect(mRows().last).toMatch(/^\d{2}:\d{2} · 9 changed$/);
  expect(mRows().next).toMatch(/^≈ \d{2}:\d{2}$/);
  await go(root, "status");
  expect(mSummary()).toMatch(/^Maintenance every 3 h · done \d{2}:\d{2}$/);
  const line = body().querySelector("[data-seat-tick-status]")!.textContent!;
  expect(line).toMatch(/9 changed.*3 need you.*next ≈ \d{2}:\d{2}/);

  const navigated: Array<{ kind?: string; id?: string }> = [];
  const listener = (event: Event) => navigated.push((event as CustomEvent).detail);
  dom.window.addEventListener("llv:mcp-navigate", listener as never);
  try {
    press(body().querySelector("[data-seat-tick-status] [data-seat-tick-status-link=\"card\"]") as HTMLButtonElement);
  } finally {
    dom.window.removeEventListener("llv:mcp-navigate", listener as never);
  }
  expect(navigated).toEqual([{ kind: "task", id: "card-from-the-last-run" }]);
  await settle(root, 2);
  expect(popover()).toBeNull();

  /* The same link in the group, which then has no second «open the card». */
  await open(root);
  await go(root, "maintenance");
  const inGroup = mGroup()!.querySelector("[data-seat-tick-maintenance-link=\"card\"]") as HTMLButtonElement;
  expect(inGroup.textContent).toBe("3 need you");
  expect(mGroup()!.querySelector("[data-seat-tick-maintenance-card]")).toBeNull();
  dom.window.addEventListener("llv:mcp-navigate", listener as never);
  try {
    press(inGroup);
  } finally {
    dom.window.removeEventListener("llv:mcp-navigate", listener as never);
  }
  expect(navigated).toHaveLength(2);
});

test("maintenance: a failed run is a warning with its reason by kind, no engine detail, and the Accounts remedy for a missing account", async () => {
  pinMaintenanceClock();
  getAnswer = withMaintenance({
    enabled: true, waitingOn: "interval", nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    lastRun: endedRun({ state: "failed", failure: { kind: "no-account", detail: "ENGINE_NOT_CONNECTED at /srv/engine/state.json" } }),
  });
  const { root } = await mount();
  await open(root);
  expect(rowValue("maintenance")).toBe("failed");
  expect(await everyPageText(root)).not.toContain("/srv/engine");
  await go(root, "status");
  expect(body().querySelector("[data-seat-tick-maintenance-summary] [data-seat-tick-dot]")?.getAttribute("data-seat-tick-dot")).toBe("warn");
  expect(body().querySelector("[data-seat-tick-status]")!.textContent).toMatch(/failed \d{2}:\d{2}no Codex account available.*Accounts.*retry ≈ \d{2}:\d{2}/);
  await go(root, "maintenance");
  expect(mRows().last).toMatch(/^Failed \d{2}:\d{2} · no Codex account available$/);
  expect(mGroup()!.querySelector("[data-seat-tick-maintenance-card]")).not.toBeNull();

  const asked: Array<{ engine?: string; accountId?: string }> = [];
  const listener = (event: Event) => asked.push((event as CustomEvent).detail);
  dom.window.addEventListener("llv:open-accounts", listener as never);
  try {
    press(mGroup()!.querySelector("[data-seat-tick-maintenance-link=\"accounts\"]") as HTMLButtonElement);
  } finally {
    dom.window.removeEventListener("llv:open-accounts", listener as never);
  }
  expect(asked).toEqual([{ engine: "codex", accountId: "" }]);
  await settle(root, 2);
  expect(popover()).toBeNull();

  /* Any other failure has no Accounts link. */
  unmount(root);
  resetSeatTickSettingsCacheForTests();
  getAnswer = withMaintenance({
    enabled: true, waitingOn: "interval", nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    lastRun: endedRun({ state: "failed", failure: { kind: "host-died", detail: "" } }),
  });
  const again = await mount();
  await open(again.root);
  await go(again.root, "status");
  expect(body().querySelector("[data-seat-tick-status-link=\"accounts\"]")).toBeNull();
});

test("maintenance: a no-account run on Claude names Claude and its Accounts link opens the Claude accounts", async () => {
  pinMaintenanceClock();
  getAnswer = withMaintenance({
    enabled: true, waitingOn: "interval", nextRunAt: new Date(Date.now() + 3_600_000).toISOString(),
    lastRun: endedRun({ state: "failed", failure: { kind: "no-account", detail: "", engine: "claude" } }),
  });
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  expect(mRows().last).toMatch(/^Failed \d{2}:\d{2} · no Claude account available$/);
  expect(popover()!.textContent).not.toContain("no Codex account");
  await go(root, "status");
  const asked: Array<{ engine?: string; accountId?: string }> = [];
  const listener = (event: Event) => asked.push((event as CustomEvent).detail);
  dom.window.addEventListener("llv:open-accounts", listener as never);
  try {
    press(body().querySelector("[data-seat-tick-status-link=\"accounts\"]") as HTMLButtonElement);
  } finally {
    dom.window.removeEventListener("llv:open-accounts", listener as never);
  }
  expect(asked).toEqual([{ engine: "claude", accountId: "" }]);
});

test("maintenance: wakes off pauses it, and the panel says so in the status and the next-run row", async () => {
  getAnswer = withMaintenance({
    enabled: true, waitingOn: "wakes-off", pauseReason: "paused while wakes are off", lastRun: endedRun(), nextRunAt: null,
  }, record({
    settings: { ...record().settings, enabled: false, reason: "quiet", updatedAt: ago(120) },
    effective: { ...record().effective, enabled: false, reason: "quiet", isDefault: false, configured: true, updatedAt: ago(120) },
  }));
  const { root } = await mount();
  await open(root);
  /* Its row leads with the cards that need the operator; the pause is on the page. */
  expect(rowValue("maintenance")).toBe("3 need you");
  await go(root, "status");
  expect(mSummary()).toMatch(/^Maintenance every 3 h · done/);
  expect(body().querySelector("[data-seat-tick-status]")!.textContent).toContain("paused (wakes off)");
  await go(root, "maintenance");
  expect(mRows().next).toBe("paused (wakes off)");
  await go(root, "status");
  expect(body().querySelector("[data-seat-tick-maintenance-summary] [data-seat-tick-dot]")?.getAttribute("data-seat-tick-dot")).toBe("muted");
});

test("maintenance: a held launch says why, and an unreadable run store warns while the setting stays editable", async () => {
  getAnswer = withMaintenance({ enabled: true, waitingOn: "deployment", nextRunAt: new Date(Date.now() + 300_000).toISOString(), runsError: "store unreadable" });
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  expect(mRows().next).toBe("waiting for deployment");
  expect(body().querySelector("[data-seat-tick-maintenance-unreadable]")?.textContent).toContain("the setting still works");
  expect(mSwitch().disabled).toBe(false);
  expect(mInterval()!.disabled).toBe(false);
});

/*
 * Progressive disclosure: a field is shown while it does something.
 */

test("the panel offers instructions for every wake even at the default cadence", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  const instruction = field<HTMLTextAreaElement>("[data-seat-tick-reason]");
  expect(instruction).not.toBeNull();
  expect(instruction.closest("label")?.textContent).toContain("Instructions");
  expect(instruction.closest("label")?.textContent).toContain("Sent on every wake.");
  type(instruction, "Handle the inbox by priority.");
  press(save());
  await settle(root);
  expect(puts()[0]!.body).toMatchObject({ reason: "Handle the inbox by priority." });
});

test("the interval is hidden while the wake switch is off, and Until appears only off the defaults", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  /* On the defaults: the interval, and nothing to expire or explain. */
  expect(body().querySelector("[data-seat-tick-interval]")).not.toBeNull();
  expect(body().querySelector("[data-seat-tick-until]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-reason]")).not.toBeNull();
  expect(restore()).toBeNull();

  /* Typing an interval leaves the defaults: Until and Reason arrive. */
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "30");
  expect(body().querySelector("[data-seat-tick-until]")).not.toBeNull();
  expect(body().querySelector("[data-seat-tick-reason]")).not.toBeNull();
  /* Clearing it returns to the defaults and they go again. */
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "");
  expect(body().querySelector("[data-seat-tick-until]")).toBeNull();

  /* Off leaves the defaults too, and an interval does nothing while off. */
  press(field<HTMLButtonElement>("[data-seat-tick-enabled]"));
  expect(body().querySelector("[data-seat-tick-interval]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-until]")).not.toBeNull();
  expect(body().querySelector("[data-seat-tick-reason]")).not.toBeNull();
  /* The same for maintenance. */
  await go(root, "maintenance");
  expect(mInterval()).toBeNull();
});

test("the interval hint appears only when the typed value is below the check cadence", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  const hint = () => body().querySelector("[data-seat-tick-interval-hint]");
  expect(hint()).toBeNull();
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "2");
  expect(hint()?.textContent).toBe("Checks run every 5 min — shorter values wake on every check.");
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "30");
  expect(hint()).toBeNull();
});

/*
 * The maintainer's agent: the same `maintainer` row Settings → agent mapping
 * edits, offered from the launch catalogue and saved with the rest.
 */

/* Engine and model are radio groups with their marks; the effort stays a select. */
const engineNow = () => pick<HTMLElement>("[data-seat-tick-agent-engine]").getAttribute("data-seat-tick-agent-engine");
const modelNow = () => pick<HTMLElement>("[data-seat-tick-agent-model]").getAttribute("data-seat-tick-agent-model");
const engineOptions = () => [...body().querySelectorAll("[data-seat-tick-agent-engine-option]")].map((option) => option.getAttribute("data-seat-tick-agent-engine-option"));
const modelOptions = () => [...body().querySelectorAll("[data-seat-tick-agent-model-option]")].map((option) => option.getAttribute("data-seat-tick-agent-model-option"));
const chooseEngine = (engine: string) => press(pick<HTMLButtonElement>(`[data-seat-tick-agent-engine-option="${engine}"]`));
const chooseModel = (model: string) => press(pick<HTMLButtonElement>(`[data-seat-tick-agent-model-option="${model}"]`));
const effortSelect = () => pick<HTMLSelectElement>("[data-seat-tick-agent-effort]");
const optionsOf = (select: HTMLSelectElement) => [...select.querySelectorAll("option")].map((option) => option.getAttribute("value"));
const ABOUT = "Tidies tasks and closes stale lanes (over 14 days idle or already merged). Pauses while wakes are off.";

test("the agent picker shows the stored runtime and offers only the launch catalogue", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  expect([engineNow(), modelNow(), effortSelect().value]).toEqual(["codex", "gpt-6.1-sol", "medium"]);
  expect(engineOptions()).toEqual(["claude", "codex"]);
  expect(modelOptions()).toEqual(["gpt-6.1-sol", "gpt-6-luna"]);
  /* Each engine carries its mark and each model its glyph; the current one is checked. */
  for (const option of body().querySelectorAll("[data-seat-tick-agent-engine-option]")) expect(option.querySelector("[data-engine-mark]")).not.toBeNull();
  for (const option of body().querySelectorAll("[data-seat-tick-agent-model-option]")) expect(option.querySelector("[data-glyph], [data-engine-mark]")).not.toBeNull();
  expect(pick<HTMLElement>('[data-seat-tick-agent-model-option="gpt-6.1-sol"]').getAttribute("aria-checked")).toBe("true");
  expect(pick<HTMLElement>('[data-seat-tick-agent-model-option="gpt-6-luna"]').getAttribute("aria-checked")).toBe("false");
  expect(optionsOf(effortSelect())).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
  expect(save()).toBeNull();
});

for (const [locale, words] of [
  ["en", ["low", "medium", "high", "extra high", "max", "ultra"]],
  ["uk", ["низькі", "середні", "високі", "дуже високі", "максимальні", "ультра"]],
] as const) {
  test(`the effort tiers read in ${locale} and Save stores the engine's own tier`, async () => {
    setLocale(locale);
    try {
      const { root } = await mount();
      await open(root);
      await go(root, "maintenance");
      expect([...effortSelect().options].map((option) => option.textContent)).toEqual([...words]);
      expect(optionsOf(effortSelect())).toEqual(["low", "medium", "high", "xhigh", "max", "ultra"]);
      choose(effortSelect(), "xhigh");
      expect(effortSelect().selectedOptions[0]?.textContent).toBe(words[3]);
      press(save());
      await settle(root);
      expect(rolePuts()).toHaveLength(1);
      expect(rolePuts()[0]!.body.overrides).toEqual({ maintainer: { config: { engine: "codex", model: "gpt-6.1-sol", effort: "xhigh" } } });
    } finally {
      setLocale("en");
    }
  });
}

test("choosing a model and an effort writes the maintainer row once, with the revision, and nothing to the tick", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseModel("gpt-6-luna");
  /* The ladder follows the model: Luna has no `ultra`. */
  expect(optionsOf(effortSelect())).toEqual(["low", "medium", "high", "xhigh", "max"]);
  choose(effortSelect(), "high");
  expect(mGroup()!.querySelector("[data-seat-tick-maintenance-about]")?.textContent).toBe(ABOUT);
  press(save());
  await settle(root);

  expect(puts()).toHaveLength(0);
  expect(rolePuts()).toHaveLength(1);
  expect(rolePuts()[0]!.body).toEqual({
    expectedRevision: "rev-1",
    overrides: { maintainer: { config: { engine: "codex", model: "gpt-6-luna", effort: "high" } } },
  });
  /* Saved: the picker shows the record and the Save is gone. */
  expect([modelNow(), effortSelect().value]).toEqual(["gpt-6-luna", "high"]);
  expect(save()).toBeNull();
});

test("an effort the new model lacks lands on the nearest tier it has, and an engine change picks a model of that engine", async () => {
  maintainerConfig = { engine: "codex", model: "gpt-6.1-sol", effort: "ultra" };
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseModel("gpt-6-luna");
  expect(effortSelect().value).toBe("max");
  chooseEngine("claude");
  expect(modelOptions()).toEqual(["opus", "claude-sonnet-5-5"]);
  expect(modelOptions()).toContain(modelNow());
  expect(optionsOf(effortSelect())).toContain(effortSelect().value);
  press(save());
  await settle(root);
  const sent = (rolePuts()[0]!.body.overrides as { maintainer: { config: { engine: string; model: string; effort: string } } }).maintainer.config;
  expect(sent.engine).toBe("claude");
  expect(LAUNCH_CHOICES.find((choice) => choice.engine === "claude")!.models.map((model) => model.id)).toContain(sent.model);
});

/* A role never lands on Antigravity (Gemini) without the operator's yes to that move, named. */
const agyDialog = () => body().querySelector("[data-mapping-agy-confirm]") as HTMLElement | null;
const agyYes = () => body().querySelector("[data-mapping-agy-yes]") as HTMLButtonElement | null;
const agyNo = () => body().querySelector("[data-mapping-agy-no]") as HTMLButtonElement | null;

for (const locale of ["en", "uk"] as const) {
  test(`choosing Antigravity for the maintainer asks first, naming the row and Gemini, in ${locale}; Keep as is writes nothing`, async () => {
    setLocale(locale);
    try {
      extraChoices = [ANTIGRAVITY_CHOICE];
      const { root } = await mount();
      await open(root);
      await go(root, "maintenance");
      chooseEngine("antigravity");
      press(save());
      await settle(root);
      expect(rolePuts()).toHaveLength(0);
      const dialog = agyDialog()!;
      expect(dialog).not.toBeNull();
      expect(dialog.textContent).toContain(translate(locale, "onboarding.agents.role.maintainer"));
      expect(dialog.textContent).toContain("Gemini");
      expect(agyYes()!.textContent).toBe(translate(locale, "onboarding.agents.agyConfirmYes"));
      expect(agyNo()!.textContent).toBe(translate(locale, "onboarding.agents.agyConfirmNo"));
      press(agyNo());
      await settle(root);
      expect(rolePuts()).toHaveLength(0);
      expect(agyDialog()).toBeNull();
      expect(engineNow()).toBe("codex");
      expect(save()).toBeNull();
      expect(maintainerConfig.engine).toBe("codex");
    } finally { setLocale("en"); }
  });
}

test("confirming the move sends exactly one write, naming the maintainer row", async () => {
  extraChoices = [ANTIGRAVITY_CHOICE];
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseEngine("antigravity");
  press(save());
  await settle(root);
  expect(rolePuts()).toHaveLength(0);
  press(agyYes());
  await settle(root);
  expect(rolePuts()).toHaveLength(1);
  expect(rolePuts()[0]!.body).toEqual({
    expectedRevision: "rev-1",
    overrides: { maintainer: { config: { engine: "antigravity", model: "gemini-4-neon", effort: "medium" } } },
    confirmAntigravity: ["maintainer"],
  });
  expect(agyDialog()).toBeNull();
  expect(engineNow()).toBe("antigravity");
});

test("a Save pressed on the root list with an Antigravity move pending opens Maintenance, where the question is", async () => {
  extraChoices = [ANTIGRAVITY_CHOICE];
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseEngine("antigravity");
  await toRoot(root);
  press(save());
  await settle(root);
  expect(rolePuts()).toHaveLength(0);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe("maintenance");
  expect(agyDialog()).not.toBeNull();
});

test("a draft survives leaving its page: the one Save shows on every page and the root marks only the edited row", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "45");
  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "a release afternoon");
  await toRoot(root);
  const pages = [...body().querySelectorAll("[data-seat-tick-open]")].map((row) => row.getAttribute("data-seat-tick-open")!);
  expect(pages.length).toBeGreaterThan(5);
  for (const page of pages) {
    await go(root, page);
    expect(body().querySelectorAll("[data-seat-tick-save]")).toHaveLength(1);
  }
  await toRoot(root);
  expect(body().querySelectorAll("[data-seat-tick-save]")).toHaveLength(1);
  const marked = [...body().querySelectorAll("[data-seat-tick-row-unsaved]")].map((mark) => mark.closest("[data-seat-tick-open]")!.getAttribute("data-seat-tick-open"));
  expect(marked).toEqual(["wakes"]);
  expect(body().querySelector('[data-seat-tick-open="wakes"] [data-seat-tick-row-value]')?.textContent).toContain("45 min");
  await go(root, "wakes");
  expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("45");
  expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").value).toBe("a release afternoon");
  putAnswers = [{ status: 200, body: configured({ changed: true }) }];
  await toRoot(root);
  press(save());
  await settle(root);
  expect(puts()).toHaveLength(1);
  expect(body().querySelectorAll("[data-seat-tick-row-unsaved]")).toHaveLength(0);
});

test("the instructions field fits a long stored text when its page opens", async () => {
  const long = Array.from({ length: 8 }, (_, line) => `line ${line + 1} of the standing instruction`).join("\n");
  getAnswer = configured({ settings: { ...configured().settings, reason: long, instructionLines: undefined }, effective: { ...configured().effective, reason: long } });
  const prototype = (dom as unknown as { HTMLTextAreaElement: { prototype: object } }).HTMLTextAreaElement.prototype;
  const own = Object.getOwnPropertyDescriptor(prototype, "scrollHeight");
  /* The layout engine here measures nothing; the field's height follows the lines it holds. */
  Object.defineProperty(prototype, "scrollHeight", { configurable: true, get(this: HTMLTextAreaElement) { return this.value.split("\n").length * 16; } });
  try {
    const { root } = await mount();
    await open(root);
    await go(root, "wakes");
    expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").style.height).toBe(`${8 * 16 + 2}px`);
  } finally {
    if (own) Object.defineProperty(prototype, "scrollHeight", own); else delete (prototype as { scrollHeight?: number }).scrollHeight;
  }
});

test("a move to a Claude model is written without the question and without a confirmation field", async () => {
  extraChoices = [ANTIGRAVITY_CHOICE];
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseEngine("claude");
  press(save());
  await settle(root);
  expect(agyDialog()).toBeNull();
  expect(rolePuts()).toHaveLength(1);
  expect(rolePuts()[0]!.body).not.toHaveProperty("confirmAntigravity");
});

test("a 428 from the server asks the operator in their language instead of showing the server's English", async () => {
  setLocale("uk");
  try {
    rolesPut = { status: 428, body: { error: "Moving maintainer onto Antigravity (Gemini) needs the operator's explicit confirmation. Nothing was written.", code: "antigravity_unconfirmed", rows: ["maintainer"] } };
    const { root } = await mount();
    await open(root);
    await go(root, "maintenance");
    chooseEngine("claude");
    press(save());
    await settle(root);
    expect(rolePuts()).toHaveLength(1);
    expect(body().querySelector("[data-seat-tick-agent-error]")).toBeNull();
    expect(body().textContent).not.toContain("explicit confirmation");
    expect(agyDialog()!.textContent).toContain(translate("uk", "onboarding.agents.role.maintainer"));
  } finally { setLocale("en"); }
});

test("#3054: the maintainer's saved memory cap survives a model change and an engine change", async () => {
  const cap = 6 * 2 ** 30;
  maintainerConfig = { engine: "codex", model: "gpt-6.1-sol", effort: "medium", agentMemoryMaxBytes: cap };
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  chooseModel("gpt-6-luna");
  press(save());
  await settle(root);
  expect((rolePuts()[0]!.body.overrides as { maintainer: { config: unknown } }).maintainer.config)
    .toEqual({ engine: "codex", model: "gpt-6-luna", effort: "medium", agentMemoryMaxBytes: cap });
  chooseEngine("claude");
  press(save());
  await settle(root);
  expect(rolePuts()).toHaveLength(2);
  expect((rolePuts()[1]!.body.overrides as { maintainer: { config: unknown } }).maintainer.config)
    .toMatchObject({ engine: "claude", agentMemoryMaxBytes: cap });
});

test("a refused agent write keeps the choice, names the refusal beside the picker and leaves the tick's save alone", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  choose(effortSelect(), "high");
  await go(root, "wakes");
  type(field<HTMLInputElement>("[data-seat-tick-interval]"), "30");
  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "a release afternoon");
  rolesPut = { status: 400, body: { error: "invalid codex effort" } };
  putAnswers = [{ status: 200, body: configured({ changed: true }) }];
  press(save());
  await settle(root);
  /* The tick write landed on its own, and the agent write did not. */
  expect(puts()).toHaveLength(1);
  expect(rolePuts()).toHaveLength(1);
  await go(root, "maintenance");
  expect(body().querySelector("[data-seat-tick-agent-error]")?.textContent).toBe("invalid codex effort");
  expect(effortSelect().value).toBe("high");
  expect(chip().textContent).toContain("30 min");
  expect(chip().getAttribute("aria-valuetext")).toBe("30 min, custom. every 30 min · last check 3m ago");
  /* Only the agent change is still waiting. */
  expect(save()).not.toBeNull();
});

/* Audit B21: the runtime reads as stored on Save, before the write answers;
   a refusal puts the choice back as a draft beside the reason. */
test("a held agent write shows the runtime as stored at once, leaves nothing to press twice, and a refusal brings the draft back with the reason", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  const served = globalThis.fetch;
  let refuse: () => void = () => {};
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method === "PUT" && String(input).startsWith("/api/roles")) {
      requests.push({ url: String(input), method: "PUT", body: JSON.parse(String(init.body)) });
      await new Promise<void>((resolve) => { refuse = resolve; });
      return json({ error: "invalid codex effort" }, 400);
    }
    return served(input, init);
  }) as typeof fetch;
  try {
    choose(effortSelect(), "high");
    press(save());
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync(() => root.render(view()));
    expect(effortSelect().value).toBe("high");
    expect(mGroup()!.querySelector("[data-seat-tick-maintenance-about]")?.textContent).toBe(ABOUT);
    expect(save()).toBeNull();
    expect(rolePuts()).toHaveLength(1);
    refuse();
    await settle(root);
    expect(body().querySelector("[data-seat-tick-agent-error]")?.textContent).toBe("invalid codex effort");
    expect(effortSelect().value).toBe("high");
    expect(save()).not.toBeNull();
    expect(rolePuts()).toHaveLength(1);
  } finally {
    globalThis.fetch = served;
  }
});

test("a stale mapping revision shows the current value and asks again instead of overwriting it", async () => {
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  choose(effortSelect(), "high");
  maintainerConfig = { engine: "codex", model: "gpt-6-luna", effort: "low" };
  rolesRevision += 1;
  rolesPut = { status: 409, body: rolesCatalogue() };
  press(save());
  await settle(root);
  expect(body().querySelector("[data-seat-tick-agent-error]")?.textContent).toContain("changed meanwhile");
  expect(modelNow()).toBe("gpt-6-luna");
});

test("when the agent mapping cannot be read, the picker is not offered and Settings is named", async () => {
  rolesGetFails = true;
  const { root } = await mount();
  await open(root);
  await go(root, "maintenance");
  expect(body().querySelector("[data-seat-tick-agent]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-agent-unreadable]")?.textContent).toContain("Settings → Agent mapping");
  expect(mGroup()!.querySelector("[data-seat-tick-maintenance-about]")?.textContent).toBe(ABOUT);
});

test("the board's tick notice opens this project's panel and no other", async () => {
  const { root } = await mount();
  expect(popover()).toBeNull();
  const { requestSeatTickPanel } = await import("./openSeatTick");
  flushSync(() => requestSeatTickPanel("another-project"));
  await settle(root, 2);
  expect(popover()).toBeNull();
  flushSync(() => requestSeatTickPanel(PROJECT));
  await settle(root, 2);
  expect(popover()).not.toBeNull();
});

test("a request that arrived before the chip mounted opens it on mount, and only once", async () => {
  /* A folded seat has no chip: the seat unfolds on the request and the chip
     mounts with its header. */
  const { requestSeatTickPanel, resetPendingSeatTickPanel } = await import("./openSeatTick");
  resetPendingSeatTickPanel();
  requestSeatTickPanel(PROJECT);
  const { root } = await mount();
  await settle(root, 2);
  expect(popover()).not.toBeNull();
  /* The request was spent: a chip mounting later does not reopen it. */
  const { takePendingSeatTickPanel } = await import("./openSeatTick");
  expect(takePendingSeatTickPanel(PROJECT)).toBe(false);
});

test("maintenance: an answer from a server with no timer block renders no group at all", async () => {
  const old = record() as Partial<SeatTickSettingsAnswer>;
  delete old.maintenance;
  getAnswer = old as SeatTickSettingsAnswer;
  const { root } = await mount();
  await open(root);
  expect(body().querySelector('[data-seat-tick-open="maintenance"]')).toBeNull();
  expect(mGroup()).toBeNull();
  await go(root, "details");
  expect(body().querySelector("[data-seat-tick-details]")).not.toBeNull();
});


test("auto-rotation shares Save and adopts the stored threshold", async () => {
  const { root } = await mount(); await open(root); await go(root, "autoRotate");
  press(body().querySelector("[data-seat-tick-auto-rotate-enabled]") as HTMLButtonElement);
  type(body().querySelector("[data-seat-tick-auto-rotate-threshold]") as HTMLInputElement, "60");
  const stored = record({ changed: true });
  stored.autoRotate = { ...stored.autoRotate!, enabled: true, thresholdPercent: 60, updatedAt: ago(0) };
  putAnswers = [{ status: 200, body: stored }];
  press(save()); await settle(root);
  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, autoRotate: { enabled: true, thresholdPercent: 60 } });
  expect((body().querySelector("[data-seat-tick-auto-rotate-threshold]") as HTMLInputElement).value).toBe("60");
  expect(save()).toBeNull();
});

test("an auto-rotation refusal is shown beside Save and conditional captions follow the record", async () => {
  getAnswer = record();
  getAnswer.autoRotate = { ...getAnswer.autoRotate!, windowKnown: false, lastAttempt: {
    id: "fixture-attempt", seatEpoch: 1, conversationId: "conversation_fixture", startedAt: ago(5), tokens: 720000, windowTokens: 1000000,
    thresholdPercent: 60, state: "failed", error: "fixture launch refused", told: { report: true, card: true }, nextAttemptAt: ago(-55),
  } };
  const { root } = await mount(); await open(root); await go(root, "autoRotate");
  expect(body().querySelector("[data-seat-tick-auto-rotate-window-unknown]")).not.toBeNull();
  expect(body().querySelector("[data-seat-tick-auto-rotate-failed]")?.textContent).toContain("failed — current orchestrator continues");
  press(body().querySelector("[data-seat-tick-auto-rotate-enabled]") as HTMLButtonElement);
  putAnswers = [{ status: 400, body: { error: "autoRotate.enabled must be a boolean" } }];
  press(save()); await settle(root);
  expect(body().querySelector("[data-seat-tick-error]")?.textContent).toContain("autoRotate.enabled must be a boolean");
});

test("auto-rotation captions are absent without a failure or an unknown window", async () => {
  const { root } = await mount(); await open(root); await go(root, "autoRotate");
  expect(body().querySelector("[data-seat-tick-auto-rotate-window-unknown]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-auto-rotate-failed]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-auto-rotate-compaction]")).toBeNull();
});

test("the age limit sits beside the threshold, saves with it and restores the default when cleared", async () => {
  getAnswer = record();
  getAnswer.autoRotate = { ...getAnswer.autoRotate!, enabled: true, maxAgeHours: 6, defaultAgeHours: 6, maxAgeLimit: 168 };
  const { root } = await mount(); await open(root); await go(root, "autoRotate");
  const age = () => body().querySelector("[data-seat-tick-auto-rotate-age]") as HTMLInputElement;
  expect(age().value).toBe("6");
  type(age(), "12");
  const stored = record({ changed: true });
  stored.autoRotate = { ...stored.autoRotate!, enabled: true, maxAgeHours: 12, defaultAgeHours: 6, maxAgeLimit: 168, updatedAt: ago(0) };
  putAnswers = [{ status: 200, body: stored }];
  press(save()); await settle(root);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, autoRotate: { maxAgeHours: 12 } });
  expect(age().value).toBe("12");
  type(age(), "");
  putAnswers = [{ status: 200, body: { ...stored, autoRotate: { ...stored.autoRotate!, maxAgeHours: 6, updatedAt: ago(-1) } } }];
  press(save()); await settle(root);
  expect(puts()[1]!.body).toEqual({ project: PROJECT, autoRotate: { maxAgeHours: null } });
});

test("an answer from an older server without the age fields still renders the default", async () => {
  getAnswer = record();
  getAnswer.autoRotate = { ...getAnswer.autoRotate!, enabled: true };
  const { root } = await mount(); await open(root); await go(root, "autoRotate");
  expect((body().querySelector("[data-seat-tick-auto-rotate-age]") as HTMLInputElement).value).toBe("6");
  expect(save()).toBeNull();
});

/* The block's copy, read as rendered (#2577 UI check): a caption that says what
   the switch does, a label that reads as a sentence, and a failure line in the
   operator's language with no engine wording. */
const HH_MM = String.raw`(?:\S+ \S+,? )?\d{2}:\d{2}`;
for (const [locale, failed] of [
  ["en", new RegExp(`^Attempt at ${HH_MM} failed — current orchestrator continues\\. Next try after ${HH_MM}\\.$`)],
  ["uk", new RegExp(`^Спроба о ${HH_MM} не вдалася — оркестратор працює далі\\. Наступна після ${HH_MM}\\.$`)],
] as const) {
  const copy = {
    about: translate(locale, "seatTick.autoRotate.about"),
    age: translate(locale, "seatTick.autoRotate.ageLabel") + translate(locale, "seatTick.autoRotate.ageHint"),
    compaction: translate(locale, "seatTick.autoRotate.compaction", { compact: 367, rotate: 331 }),
    label: translate(locale, "seatTick.autoRotate.thresholdLabel"),
    failed,
  };
  test(`auto-rotation copy in ${locale}: caption, threshold label and a failure line without the engine error`, async () => {
    setLocale(locale);
    try {
      getAnswer = record();
      getAnswer.autoRotate = { ...getAnswer.autoRotate!, enabled: true, thresholdPercent: 60,
        compaction: { compactAtTokens: 367_372, rotateAtTokens: 330_634 }, lastAttempt: {
        id: "fixture-attempt", seatEpoch: 1, conversationId: "conversation_fixture", startedAt: ago(5), tokens: 720000, windowTokens: 1000000,
        thresholdPercent: 60, state: "failed", error: "successor launch failed; the predecessor was restored", told: { report: true, card: true }, nextAttemptAt: ago(-55),
      } };
      const { root } = await mount(); await open(root); await go(root, "autoRotate");
      expect(body().querySelector("[data-seat-tick-auto-rotate-about]")?.textContent).toBe(copy.about);
      expect(body().querySelector("[data-seat-tick-auto-rotate-threshold]")?.closest("label")?.textContent).toBe(copy.label);
      expect(body().querySelector("[data-seat-tick-auto-rotate-age]")?.closest("label")?.textContent).toBe(copy.age);
      const failed = body().querySelector("[data-seat-tick-auto-rotate-failed]")?.textContent ?? "";
      expect(failed).toMatch(copy.failed);
      expect(failed).not.toContain("successor");
      expect(failed).not.toContain("predecessor");
      expect(body().querySelector("[data-seat-tick-auto-rotate-compaction]")?.textContent).toBe(copy.compaction);
    } finally { setLocale("en"); }
  });
}


function curatorRecord(overrides: Partial<NonNullable<SeatTickSettingsAnswer["curation"]>> = {}) {
  return record({ curation: { enabled: true, intervalHours: 6, intervalMs: 21600000, defaultIntervalHours: 6, minIntervalHours: 1, maxIntervalHours: 168,
    updatedAt: null, live: null, lastRun: null, nextRunAt: null, waitingOn: "no-rules", runsError: null, ...overrides } });
}
const cGroup = () => body().querySelector("[data-seat-tick-curation]") as HTMLElement;
const cSwitch = () => body().querySelector("[data-seat-tick-curation-enabled]") as HTMLButtonElement;
const cInterval = () => body().querySelector("[data-seat-tick-curation-interval]") as HTMLInputElement;

test.each([false, true])("curation: a read failure preserves known run identity and shows unknown for missing history (%s)", async known => {
  const run = { id: "curate_known", state: "succeeded" as const, claimedAt: ago(20), endedAt: ago(15),
    conversationId: "conversation_known_curator", failure: null,
    counts: { calls: 3, changed: 8, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } };
  getAnswer = curatorRecord({ lastRun: known ? run : null, waitingOn: null, runsError: "curation status read timed out" });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain(known ? "done" : "unknown");
  expect(last.textContent).not.toContain("never");
  expect(last.querySelector("[data-seat-tick-curation-counts]")).toBeNull();
  expect(cGroup().textContent).toContain("Could not refresh curator state.");
  if (known) expect(last.querySelector("a")!.getAttribute("href")).toBe("#c=conversation_known_curator");
});

test("curation: its own switch and interval follow maintenance and save independently", async () => {
  getAnswer = curatorRecord();
  const { root } = await mount(); await open(root); await go(root, "curation");
  expect(body().querySelector("[data-seat-tick-page-title]")?.textContent).toBe("Role memory curator");
  /* Its row follows maintenance on the root list. */
  await toRoot(root);
  const rows = [...body().querySelectorAll("[data-seat-tick-open]")].map((row) => row.getAttribute("data-seat-tick-open"));
  expect(rows.indexOf("curation")).toBe(rows.indexOf("maintenance") + 1);
  await go(root, "curation");
  expect(cInterval().value).toBe("6");
  type(cInterval(), "12");
  putAnswers = [{ status: 200, body: curatorRecord({ intervalHours: 12, updatedAt: "2026-10-17T12:00:00Z" }) }];
  press(save()); await settle(root);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, curation: { intervalHours: 12 } });
  expect(cInterval().value).toBe("12");
  press(cSwitch());
  expect(cInterval()).toBeNull();
  putAnswers = [{ status: 200, body: curatorRecord({ enabled: false, intervalHours: 12, waitingOn: "off", updatedAt: "2026-10-17T12:01:00Z" }) }];
  press(save()); await settle(root);
  expect(puts()[1]!.body).toEqual({ project: PROJECT, curation: { enabled: false } });
  expect(cGroup().querySelector('[data-seat-tick-curation-row="next"]')!.textContent).toBe("Nextoff");
  await go(root, "maintenance");
  expect(mSwitch().getAttribute("aria-checked")).toBe("false");
});

test("curation: last result follows maintenance rows, omits zero counts, and links to its conversation", async () => {
  const run = { id: "curate_fixture", state: "succeeded" as const, claimedAt: "2026-10-17T10:00:00Z", endedAt: "2026-10-17T10:15:00Z", conversationId: "conversation_curator_fixture", failure: null,
    counts: { calls: 3, changed: 8, rewritten: 2, merged: 1, moved: 0, split: 0, archived: 5, restored: 0 } };
  getAnswer = curatorRecord({ lastRun: run, waitingOn: null, nextRunAt: new Date(Date.now() + 60 * 60_000).toISOString() });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain("Last");
  expect(last.textContent).toContain("done");
  expect(last.querySelector("[data-seat-tick-curation-counts]")!.textContent).toBe("3 calls · 8 changed · 2 rewritten · 1 merged · 5 archived");
  expect(last.textContent).not.toContain("moved");
  expect(last.textContent).not.toContain("restored");
  expect(cGroup().querySelector('[data-seat-tick-curation-row="next"]')!.textContent).toMatch(/≈ \d{2}:\d{2}$/);
  expect(cGroup().querySelector("a")!.getAttribute("href")).toBe("#c=conversation_curator_fixture");
  type(cInterval(), "12"); putAnswers = [{ status: 400, body: { error: "fixture curator refusal" } }];
  press(save()); await settle(root);
  expect(cInterval().value).toBe("12");
  expect(body().textContent).toContain("fixture curator refusal");
});

test("curation: a live run has its own row and keeps the previous completed result visible", async () => {
  const completed = { id: "curate_previous", state: "succeeded" as const, claimedAt: ago(100), endedAt: ago(90), conversationId: "conversation_previous", failure: null,
    counts: { calls: 3, changed: 8, rewritten: 2, merged: 1, moved: 0, split: 0, archived: 5, restored: 0 } };
  const live = { id: "curate_live", state: "running" as const, claimedAt: ago(5), endedAt: null, conversationId: "conversation_live", failure: null,
    counts: { calls: 0, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } };
  getAnswer = curatorRecord({ live, lastRun: completed, waitingOn: "live-run" });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const running = cGroup().querySelector('[data-seat-tick-curation-row="running"]')!;
  expect(running.textContent).toMatch(/^Running\s*since \d{2}:\d{2}/);
  expect(running.querySelector("a")!.getAttribute("href")).toBe("#c=conversation_live");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain("done");
  expect(last.textContent).not.toContain("running");
  expect(last.querySelector("[data-seat-tick-curation-counts]")!.textContent).toContain("3 calls · 8 changed");
  expect(last.querySelector("a")!.getAttribute("href")).toBe("#c=conversation_previous");
  expect(cGroup().querySelector('[data-seat-tick-curation-row="next"]')!.textContent).toContain("after current run");
});

test("curation shows an interrupted run and its committed work", async () => {
  getAnswer = curatorRecord({ lastRun: { id: "curate_partial", state: "partial", claimedAt: ago(65), endedAt: ago(5),
    conversationId: null, failure: null,
    counts: { calls: 2, changed: 1, rewritten: 1, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } } });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain("partial, resumable");
  expect(last.textContent).toContain("2 calls");
  expect(last.querySelector('[role="status"]')).toBeNull();
});

test.each([
  ["changed", "succeeded", null, null, "Changed rules", null], ["reviewed", "succeeded", null, null, "nothing to change", null],
  ["unread", "failed", "rules-unread", "fixture read deadline", "Could not read the rules", "fixture read deadline"],
  ["unread", "failed", "timed-out", null, "Could not read the rules", "run timed out"],
  ["partial", "partial", "host-died", null, "Part of the work done", "the agent process stopped"],
  ["partial", "partial", null, "fixture read deadline", "Part of the work done", "fixture read deadline"],
  ["not-started", "failed", "launch-refused", "fixture refusal", "Did not start", "launch refused: fixture refusal"],
] as const)("curation: the last run tells how it ended (%s, %s, %s)", async (outcome, state, failure, detail, headline, cause) => {
  getAnswer = curatorRecord({ lastRun: { id: "curate_outcome", state, outcome, claimedAt: ago(65), endedAt: ago(5), conversationId: null, failure, ...(detail ? { detail } : {}),
    counts: { calls: 0, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } } });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain(headline);
  expect(last.querySelector('[role="status"]')?.textContent ?? null).toBe(cause);
});

test.each(["starting", "unknown"] as const)("curation: an open launch shows its state and reason (%s)", async state => {
  getAnswer = curatorRecord({ waitingOn: "live-run", live: { id: "curate_open", state: "launching", claimedAt: ago(5), endedAt: null, conversationId: null, failure: null,
    launch: { state, wait: state === "starting" ? "deployment" : null, deadlineAt: ago(1) } } });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const row = cGroup().querySelector('[data-seat-tick-curation-row="running"]')!;
  expect(row.textContent).toContain(state === "starting" ? "since" : "result unknown");
  expect(row.querySelector(`[data-seat-tick-curation-launch="${state}"]`)!.textContent)
    .toBe(state === "starting" ? "Waits for the running deployment to finish." : "Checking whether the launch happened. No second curator is started.");
});

test("curation: a failed launch names the failure and its cause in plain words", async () => {
  getAnswer = curatorRecord({ lastRun: { id: "curate_refused", state: "failed", claimedAt: ago(20), endedAt: ago(15), conversationId: null, failure: "launch-refused", detail: "fixture cause" } });
  const { root } = await mount(); await open(root); await go(root, "curation");
  expect(cGroup().querySelector('[data-seat-tick-curation-row="last"]')!.textContent).toContain("launch refused: fixture cause");
});

test("curation: a failed run with zero counts shows its result without a counts row", async () => {
  const failed = { id: "curate_failed", state: "failed" as const, claimedAt: ago(20), endedAt: ago(15), conversationId: "conversation_failed", failure: "fixture failure",
    counts: { calls: 0, changed: 0, rewritten: 0, merged: 0, moved: 0, split: 0, archived: 0, restored: 0 } };
  getAnswer = curatorRecord({ lastRun: failed });
  const { root } = await mount(); await open(root); await go(root, "curation");
  const last = cGroup().querySelector('[data-seat-tick-curation-row="last"]')!;
  expect(last.textContent).toContain("failed");
  expect(last.textContent).toContain("fixture failure");
  expect(last.querySelector("[data-seat-tick-curation-counts]")).toBeNull();
});


test("the field holds the operator's and unattributed lines; seat notes are listed apart, count, and are removed with the edit in one request", async () => {
  const { applySeatTickSettingsChange } = await import("@/lib/monitor/seatTickSettings");
  const operator = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };
  const seat = { kind: "manager" as const, conversationId: "conversation_seat", project: PROJECT, seatEpoch: 7 };
  const agent = { kind: "agent" as const, conversationId: "conversation_agent", project: "other", seatEpoch: null };
  const base = configured();
  /* Built the way such a record arises: older text with no author, then the
     operator, a seat and an agent writing through the module. */
  let settings = { ...base.settings, reason: "Legacy note.", instructionLines: undefined } as typeof base.settings;
  for (const [actor, reason] of [[operator, "Operator instruction."], [seat, "Seat note."], [agent, "Agent note."]] as const) {
    const result = applySeatTickSettingsChange(settings, { reason }, { at: "2026-10-01T12:00:00.000Z", actor });
    if (!result.ok) throw new Error(result.error);
    settings = result.settings as typeof settings;
  }
  getAnswer = { ...base, settings };
  putHandler = (sent) => {
    const change = { ...sent };
    delete change.project;
    const result = applySeatTickSettingsChange(getAnswer.settings, change, { at: "2026-10-02T12:00:00.000Z", actor: operator });
    if (!result.ok) return { status: 400, body: { error: result.error } };
    getAnswer = { ...getAnswer, settings: result.settings as typeof settings };
    return { status: 200, body: getAnswer };
  };
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  const reason = () => field<HTMLTextAreaElement>("[data-seat-tick-reason]");
  expect(reason().value).toBe("Legacy note.\nOperator instruction.");
  const entries = () => [...body().querySelectorAll("[data-seat-tick-instruction-line]")];
  expect(entries()).toHaveLength(2);
  expect(body().textContent).toContain("Notes");
  /* The author by role, the date to the minute; no seat epoch, no seconds. */
  const written = new Date("2026-10-01T12:00:00.000Z").toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  expect(entries()[0]!.querySelector("[data-seat-tick-note-meta]")?.textContent).toBe(`Orchestrator\u00A0· ${written}`);
  expect(entries()[0]!.textContent).toContain("Seat note.");
  expect(entries()[1]!.querySelector("[data-seat-tick-note-meta]")?.textContent).toBe(`Agent\u00A0· ${written}`);
  expect(entries()[0]!.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-01T12:00:00.000Z");
  const hint = () => body().querySelector("[data-seat-tick-instructions-hint]")?.textContent;
  expect(hint()).toBe("Sent on every wake. Includes older lines with no author. 500-char limit includes notes below. Schedule changes need instructions; resets keep them.");

  /* The counter is what Save would store: the field plus both notes. */
  const notes = "Seat note.\nAgent note.".length + 1;
  type(reason(), `Legacy note.\n${"x".repeat(500 - notes - "Legacy note.\n".length + 1)}`);
  const count = () => body().querySelector("[data-seat-tick-character-count]")?.getAttribute("data-seat-tick-character-count");
  expect(count()).toBe("501");
  /* The notes figure is the sum of the rows' counts (10 + 11); the field
     takes the rest of the counter, line breaks included. */
  expect(body().querySelector("[data-seat-tick-over-limit-split]")?.textContent).toBe(translate("en", "seatTick.instructionsOverLimitSplit", { field: 501 - 21, notes: 21 }));
  expect(entries()[0]!.querySelector("[data-seat-tick-note-characters]")?.textContent).toBe("10\u00A0chars");
  expect(entries()[1]!.querySelector("[data-seat-tick-note-characters]")?.textContent).toBe("11\u00A0chars");

  /* Remove marks the note and drops it from the count; Undo puts it back and sends nothing. */
  press(entries()[1]!.querySelector<HTMLButtonElement>('[data-seat-tick-remove-note="remove"]'));
  expect(entries()[1]!.textContent).toContain("Removed on save");
  expect(count()).toBe(String(501 - "\nAgent note.".length));
  press(entries()[1]!.querySelector<HTMLButtonElement>('[data-seat-tick-remove-note="undo"]'));
  expect(entries()[1]!.textContent).not.toContain("Removed on save");
  expect(count()).toBe("501");
  expect(puts()).toHaveLength(0);

  /* Both notes removed and the field edited: one request names each note by place, text and date. */
  type(reason(), "Legacy note.\nEdited instruction.");
  press(entries()[0]!.querySelector<HTMLButtonElement>('[data-seat-tick-remove-note="remove"]'));
  press(entries()[1]!.querySelector<HTMLButtonElement>('[data-seat-tick-remove-note="remove"]'));
  press(save());
  await settle(root, 8);
  expect(puts().map(entry => entry.body)).toEqual([{
    project: PROJECT, reason: "Legacy note.\nEdited instruction.", clearUnknownInstructions: true,
    removeSeatNotes: [{ index: 2, text: "Seat note.", at: "2026-10-01T12:00:00.000Z" }, { index: 3, text: "Agent note.", at: "2026-10-01T12:00:00.000Z" }],
  }]);
  expect(getAnswer.settings.instructionLines).toEqual([
    settings.instructionLines![0]!,
    { text: "Edited instruction.", author: operator, at: "2026-10-02T12:00:00.000Z" },
  ]);
  expect(entries()).toHaveLength(0);
  expect(reason().value).toBe("Legacy note.\nEdited instruction.");
  expect(save()).toBeNull();
  /* No notes listed: the hint names none. The unattributed line stays. */
  expect(hint()).toBe("Sent on every wake. Includes older lines with no author. Schedule changes need instructions; resets keep them.");
});

test("with only the operator's own lines the hint names no notes and no older lines", async () => {
  getAnswer = configured();
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  expect(body().querySelectorAll("[data-seat-tick-instruction-line]")).toHaveLength(0);
  expect(body().querySelector("[data-seat-tick-instructions-hint]")?.textContent).toBe("Sent on every wake. Schedule changes need instructions; resets keep them.");
});

test("a removal refused because the seat rewrote its note stores nothing, keeps the field's edit and says so", async () => {
  const { applySeatTickSettingsChange } = await import("@/lib/monitor/seatTickSettings");
  const operator = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };
  const seat = { kind: "manager" as const, conversationId: "conversation_seat", project: PROJECT, seatEpoch: 7 };
  const base = configured();
  const noted = applySeatTickSettingsChange(base.settings, { reason: "Seat note." }, { at: "2026-10-01T12:00:00.000Z", actor: seat });
  if (!noted.ok) throw new Error(noted.error);
  getAnswer = { ...base, settings: noted.settings as typeof base.settings };
  const { root } = await mount();
  await open(root);
  await go(root, "wakes");
  /* The seat rewrites its note on the server after the panel read the record. */
  const later = applySeatTickSettingsChange(getAnswer.settings, { reason: "Seat note, revised." }, { at: "2026-10-01T12:05:00.000Z", actor: seat });
  if (!later.ok) throw new Error(later.error);
  const moved = later.settings as typeof base.settings;
  putHandler = (sent) => {
    const change = { ...sent };
    delete change.project;
    const result = applySeatTickSettingsChange(moved, change, { at: "2026-10-02T12:00:00.000Z", actor: operator });
    return result.ok ? { status: 200, body: { ...getAnswer, settings: result.settings } } : { status: 400, body: { error: result.error } };
  };
  const reason = field<HTMLTextAreaElement>("[data-seat-tick-reason]");
  type(reason, "a release afternoon, edited");
  press(body().querySelector<HTMLButtonElement>('[data-seat-tick-remove-note="remove"]'));
  press(save());
  await settle(root, 8);
  expect(puts()).toHaveLength(1);
  expect(puts()[0]!.body).toEqual({ project: PROJECT, reason: "a release afternoon, edited", removeSeatNotes: [{ index: 1, text: "Seat note.", at: "2026-10-01T12:00:00.000Z" }] });
  expect(body().querySelector("[data-seat-tick-error]")?.textContent).toBe("Notes changed while the menu was open. Check them and save again.");
  expect(moved.instructionLines!.map(line => line.text)).toEqual(["a release afternoon", "Seat note, revised."]);
  expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").value).toBe("a release afternoon, edited");
});


/** Seven orders, newest first; the last three carry the cases a line can have. */
function orderList(): NonNullable<NonNullable<SeatTickSettingsAnswer["orders"]>["items"]> {
  const base = { scope: "project" as const, term: "changed" as const, about: "other" as const, givenBy: "operator" as const, givenAt: "2026-10-01T12:00:00.000Z" };
  return [
    { ...base, id: "o_000000000001", question: "Paid credits?", decision: "Never", quote: "Never spend paid credits here." },
    { ...base, id: "o_000000000002", scope: "task", term: "task", taskId: "task-one", task: "Rebuild the index", question: "How fast?", decision: "Quickly", quote: "Quickly, please" },
    { ...base, id: "o_000000000003", scope: "machine", term: "date", until: "2026-10-09T12:00:00.000Z", givenBy: "member", question: "Deploy?", decision: "No deploys", quote: "No deploys anywhere until the ninth." },
    ...[4, 5, 6, 7].map(n => ({ ...base, id: `o_00000000000${n}`, question: `Order ${n}?`, decision: `Decision number ${n} of the list`, quote: `Decision number ${n} of the list` })),
  ];
}
const orderRows = () => [...body().querySelectorAll<HTMLElement>("[data-seat-tick-order]")];

test("the panel lists the operator's orders with date and words, and Save ends the struck ones", async () => {
  getAnswer = record({ orders: { items: orderList() } });
  putHandler = sent => {
    getAnswer = record({ orders: { items: orderList().filter(order => !(sent.strikeOrders as string[]).includes(order.id)) } });
    return { status: 200, body: getAnswer };
  };
  const { root } = await mount();
  await open(root);
  expect(rowValue("orders")).toBe("7");
  await go(root, "orders");
  expect(orderRows()).toHaveLength(5);
  expect(orderRows()[0]!.querySelector("[data-seat-tick-order-words]")?.textContent).toBe("“Never spend paid credits here.”");
  expect(orderRows()[0]!.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-01T12:00:00.000Z");
  const meta = (row: number) => orderRows()[row]!.querySelector("[data-seat-tick-order-meta]")!.textContent!.replaceAll("\u00A0", " ");
  expect(meta(0)).toContain("· this project · until you change it");
  expect(meta(1)).toContain("only “Rebuild the index”");
  expect(meta(2)).toContain("from a member · every project on this machine · until ");
  // Two words alone need the question they answer.
  expect(orderRows()[1]!.textContent).toContain("How fast? Quickly");

  press(body().querySelector<HTMLButtonElement>("[data-seat-tick-orders-more]"));
  await settle(root);
  expect(orderRows()).toHaveLength(7);
  const button = (row: number) => orderRows()[row]!.querySelector<HTMLButtonElement>("[data-seat-tick-strike-order]");
  press(button(0));
  expect(orderRows()[0]!.textContent).toContain("Ends when you save");
  press(button(0));
  expect(orderRows()[0]!.textContent).not.toContain("Ends when you save");
  expect(save()).toBeNull();
  press(button(0));
  press(button(6));
  // Folding the list keeps a struck order in sight.
  press(body().querySelector<HTMLButtonElement>("[data-seat-tick-orders-more]"));
  await settle(root);
  expect(orderRows().map(row => row.dataset.seatTickOrder)).toEqual(["o_000000000001", "o_000000000002", "o_000000000003", "o_000000000004", "o_000000000005", "o_000000000007"]);
  expect(puts()).toHaveLength(0);
  press(save());
  await settle(root, 8);
  expect(puts().map(entry => entry.body)).toEqual([{ project: PROJECT, strikeOrders: ["o_000000000001", "o_000000000007"] }]);
  expect(orderRows().map(row => row.dataset.seatTickOrder)).toEqual(["o_000000000002", "o_000000000003", "o_000000000004", "o_000000000005", "o_000000000006"]);
  expect(save()).toBeNull();
});

test("struck orders mark their row and survive a visit to another page; ending the last one returns to the list", async () => {
  getAnswer = record({ orders: { items: orderList().slice(0, 2) } });
  putHandler = () => {
    getAnswer = record({ orders: { items: [] } });
    return { status: 200, body: getAnswer };
  };
  const { root } = await mount();
  await open(root);
  await go(root, "orders");
  for (const row of orderRows()) press(row.querySelector<HTMLButtonElement>("[data-seat-tick-strike-order]"));
  await go(root, "wakes");
  await toRoot(root);
  expect(rowValue("orders")).toBe("0");
  expect([...body().querySelectorAll("[data-seat-tick-row-unsaved]")].map((mark) => mark.closest("[data-seat-tick-open]")!.getAttribute("data-seat-tick-open"))).toEqual(["orders"]);
  await go(root, "orders");
  expect(orderRows().every(row => row.hasAttribute("data-seat-tick-order-struck"))).toBe(true);
  press(save());
  await settle(root, 8);
  expect(puts().map(entry => entry.body)).toEqual([{ project: PROJECT, strikeOrders: ["o_000000000001", "o_000000000002"] }]);
  expect(body().querySelector("[data-seat-tick-body]")?.getAttribute("data-seat-tick-page")).toBe("root");
  expect(body().querySelector("[data-seat-tick-back]")).toBeNull();
  expect(body().querySelector('[data-seat-tick-open="orders"]')).toBeNull();
  expect(dom.document.activeElement?.getAttribute("data-seat-tick-open")).toBe("status");
});

test("no orders show no section", async () => {
  getAnswer = record({ orders: { items: [] } });
  const { root } = await mount();
  await open(root);
  expect(body().querySelector('[data-seat-tick-open="orders"]')).toBeNull();
});

test("an unreadable list of orders says so", async () => {
  getAnswer = record({ orders: { items: null } });
  const { root } = await mount();
  await open(root);
  expect(rowValue("orders")).toBe("read error");
  await go(root, "orders");
  expect(body().querySelector("[data-seat-tick-orders]")).toBeNull();
  expect(body().querySelector("[data-seat-tick-orders-unreadable]")?.textContent).toBe("The orders could not be read. They still apply.");
});

test("a closed switch reads only the summary and stays visible while the opened panel is held", async () => {
  getAnswer = configured({ settings: { ...configured().settings, wakeIntervalMinutes: 10 }, effective: { ...configured().effective, wakeIntervalMinutes: 10 } });
  const served = globalThis.fetch;
  let release!: (response: Response) => void;
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<Response>(resolve => { release = resolve; });
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/monitor/seat-tick/settings") && (!init?.method || init.method === "GET")) {
      urls.push(url);
      if (!url.includes("view=summary")) { enter(); return held; }
      return json({ ...getAnswer, view: "summary", maintenance: undefined, curation: undefined });
    }
    return served(input, init);
  }) as typeof fetch;
  try {
    const { root } = await mount();
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain("view=summary");
    const word = chip().textContent;
    expect(word).toContain("10 min");
    press(chip() as HTMLButtonElement);
    await entered;
    await settle(root);
    expect(popover()).not.toBeNull();
    expect(chip().textContent).toBe(word);
    expect(body().querySelector("[data-seat-tick-interval]")).toBeNull();
    release(json(getAnswer));
    await settle(root);
    await go(root, "wakes");
    expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("10");
    expect(urls).toHaveLength(2);
  } finally { release?.(json(getAnswer)); globalThis.fetch = served; }
});


test("summary overlays retain visible and spoken autonomy and paid Turbo, and expire at their boundary", async () => {
  setSystemTime(new Date("2026-11-12T10:00:00Z"));
  getAnswer = { ...configured(), view: "summary", switchState: {
    autonomy: { active: true, until: "2099-01-01T12:00:00Z" }, turbo: { active: true, until: "2099-01-01T12:00:00Z", paid: true },
  } };
  await mount();
  expect(chip().getAttribute("data-seat-tick-autonomy")).toBe("on");
  expect(chip().querySelector('[data-seat-tick-turbo-mark="credits"]')).not.toBeNull();
  expect(chip().getAttribute("aria-valuetext")).toContain("Turbo");
  for (const root of [...roots]) unmount(root);
  resetSeatTickSettingsCacheForTests();
  getAnswer = { ...getAnswer, switchState: {
    autonomy: { active: true, until: "2000-01-01T12:00:00Z" }, turbo: { active: true, until: "2000-01-01T12:00:00Z", paid: true },
  } };
  await mount();
  expect(chip().getAttribute("data-seat-tick-autonomy")).toBe("off");
  expect(chip().querySelector("[data-seat-tick-turbo-mark]")).toBeNull();
});


test("a refused summary write keeps its reason through a held panel read and clears on the panel receipt", async () => {
  getAnswer = configured();
  putAnswers = [{ status: 400, body: { error: "Fixture cadence held" } }];
  const served = globalThis.fetch;
  let release!: (response: Response) => void;
  let enter!: () => void;
  const entered = new Promise<void>(resolve => { enter = resolve; });
  const held = new Promise<Response>(resolve => { release = resolve; });
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/monitor/seat-tick/settings") && (!init?.method || init.method === "GET")) {
      if (!url.includes("view=summary")) { enter(); return held; }
      return json({ ...getAnswer, view: "summary", maintenance: undefined, curation: undefined });
    }
    return served(input, init);
  }) as typeof fetch;
  try {
    const { root } = await mount();
    for (const key of ["ArrowRight", "Enter"]) flushSync(() => chip().dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never));
    await entered;
    await settle(root);
    expect(popover()!.querySelector("[data-seat-tick-error]")?.textContent).toBe("Fixture cadence held");
    expect(body().querySelector("[data-seat-tick-interval]")).toBeNull();
    release(json(getAnswer));
    await settle(root);
    expect(popover()!.querySelector("[data-seat-tick-error]")?.textContent).toBe("Fixture cadence held");
    putAnswers = [{ status: 200, body: record() }];
    await go(root, "wakes");
    press(restore());
    await settle(root);
    expect(popover()!.querySelector("[data-seat-tick-error]")).toBeNull();
    expect(chip().textContent).toContain("1 h");
  } finally { release?.(json(getAnswer)); globalThis.fetch = served; }
});

test("reopening the panel with the read held never shows a panel record older than the closed switch reading", async () => {
  getAnswer = configured();
  const served = globalThis.fetch;
  let hold = false;
  let release!: (response: Response) => void;
  let enter!: () => void;
  let entered = new Promise<void>(resolve => { enter = resolve; });
  const urls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/monitor/seat-tick/settings") && (!init?.method || init.method === "GET")) {
      urls.push(url);
      if (url.includes("view=summary")) return json({ ...getAnswer, view: "summary", maintenance: undefined, curation: undefined });
      if (hold) { enter(); return new Promise<Response>(resolve => { release = resolve; }); }
      return json(getAnswer);
    }
    return served(input, init);
  }) as typeof fetch;
  try {
    // 1. Card mounts, operator opens the panel once: it loads 30 min, then closes.
    let { root } = await mount();
    expect(chip().textContent).toContain("30 min");
    await open(root);
    await go(root, "wakes");
    expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("30");
    await toRoot(root);
    flushSync(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never));
    await settle(root);
    expect(popover()).toBeNull();
    // 2. Another writer (MCP tool, another tab) moves the cadence to 10 min.
    //    The closed chip's summary read (poll / remount) shows it.
    const ten = configured({ settings: { ...configured().settings, wakeIntervalMinutes: 10, updatedAt: ago(1) }, effective: { ...configured().effective, wakeIntervalMinutes: 10, updatedAt: ago(1) } });
    getAnswer = ten;
    for (const r of [...roots]) unmount(r);
    ({ root } = await mount());
    const fresh = chip().textContent;
    expect(fresh).toContain("10 min");
    // 3. Operator opens the panel again; the live panel read is slow (0.6–6 s on the running release).
    hold = true;
    entered = new Promise<void>(resolve => { enter = resolve; });
    chip().focus();
    flushSync(() => chip().click());
    await entered;
    await settle(root);
    const faceWhileOpening = chip().textContent;
    const formWhileOpening = field<HTMLInputElement>("[data-seat-tick-interval]")?.value ?? null;
    expect(faceWhileOpening).toContain("10 min");
    expect(formWhileOpening === null || formWhileOpening === "10").toBe(true);
  } finally { release?.(json(getAnswer)); globalThis.fetch = served; }
});


test("reopening the panel after another writer moved the cadence, a failed panel read leaves the newer reading on the face", async () => {
  getAnswer = configured();
  const served = globalThis.fetch;
  let failPanel = false;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/monitor/seat-tick/settings") && (!init?.method || init.method === "GET")) {
      if (url.includes("view=summary")) return json({ ...getAnswer, view: "summary", maintenance: undefined, curation: undefined });
      if (failPanel) return json({ error: "curation panel read timed out" }, 500);
      return json(getAnswer);
    }
    return served(input, init);
  }) as typeof fetch;
  try {
    let { root } = await mount();
    await open(root);
    await go(root, "wakes");
    expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("30");
    await toRoot(root);
    flushSync(() => dom.document.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as never));
    await settle(root);
    getAnswer = configured({ settings: { ...configured().settings, wakeIntervalMinutes: 10, updatedAt: ago(1) }, effective: { ...configured().effective, wakeIntervalMinutes: 10, updatedAt: ago(1) } });
    for (const r of [...roots]) unmount(r);
    ({ root } = await mount());
    expect(chip().textContent).toContain("10 min");
    failPanel = true;
    await open(root);
    await settle(root);
    const face = chip().textContent;
    const form = field<HTMLInputElement>("[data-seat-tick-interval]")?.value ?? null;
    expect(face).toContain("10 min");
    expect(form === null || form === "10").toBe(true);
  } finally { globalThis.fetch = served; }
});


test("a seat's own note write seen first by the summary poll keeps the open panel form and the operator's draft", async () => {
  getAnswer = configured();
  const served = globalThis.fetch;
  const panelGets: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/monitor/seat-tick/settings") && (!init?.method || init.method === "GET")) {
      if (url.includes("view=summary")) return json({ ...getAnswer, at: new Date().toISOString(), view: "summary", maintenance: undefined, curation: undefined });
      panelGets.push(url);
      return json({ ...getAnswer, at: new Date().toISOString() });
    }
    return served(input, init);
  }) as typeof fetch;
  const realSetInterval = globalThis.setInterval;
  const polls: Array<() => void> = [];
  globalThis.setInterval = ((fn: () => void, ms?: number, ...rest: unknown[]) => {
    if (ms === 60_000) polls.push(fn);
    return realSetInterval(fn as never, ms, ...(rest as []));
  }) as typeof setInterval;
  try {
    const { root } = await mount();
    const closedPolls = polls.length;
    await open(root);
    await go(root, "wakes");
    expect(field<HTMLInputElement>("[data-seat-tick-interval]").value).toBe("30");
    type(field<HTMLInputElement>("[data-seat-tick-interval]"), "45");
    expect(save()).not.toBeNull();
    const panelGetsBefore = panelGets.length;
    // The seat appends a line to its own monitor note: the schedule is unchanged, updatedAt moves.
    await new Promise((resolve) => setTimeout(resolve, 5));
    const at = new Date().toISOString();
    getAnswer = configured({ settings: { ...configured().settings, monitorPrompt: "lane ledger line", updatedAt: at }, effective: { ...configured().effective, updatedAt: at }, monitorPromptLength: 16 });
    // The closed control's summary poll (registered at mount) answers before the panel's own poll.
    for (const poll of polls.slice(0, closedPolls)) poll();
    await settle(root);
    const interval = field<HTMLInputElement>("[data-seat-tick-interval]")?.value ?? null;
    expect(interval).toBe("45");
    expect(save()).not.toBeNull();
  } finally { globalThis.setInterval = realSetInterval; globalThis.fetch = served; }
});

test("a chip given its summary by the screen's own read makes no request of its own, shows a save at once, and yields to a newer read", async () => {
  const carriedAt = (minutes: number, at: string) => summaryOf(configured({
    at,
    settings: { ...configured().settings, wakeIntervalMinutes: minutes },
    effective: { ...configured().effective, wakeIntervalMinutes: minutes },
  }));
  const element = (carried: SeatTickSettingsAnswer) => <SeatTickChip project={PROJECT} projectName="Viewer" carried={carried} />;
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  const rerender = async (carried: SeatTickSettingsAnswer) => {
    for (let round = 0; round < 4; round += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      flushSync(() => root.render(element(carried)));
    }
  };
  const first = carriedAt(30, ago(1));
  await rerender(first);
  /* The first frame is the carried reading, and no read was made for it. */
  expect(chip().textContent).toContain("30 min");
  expect(gets()).toHaveLength(0);

  /* A move on the closed control saves through the route and shows what it read back, though the carried reading is older. */
  putAnswers = [{ status: 200, body: configured({ settings: { ...configured().settings, wakeIntervalMinutes: 15 }, effective: { ...configured().effective, wakeIntervalMinutes: 15 } }) }];
  chip().focus();
  for (const key of ["ArrowRight", "Enter"]) flushSync(() => chip().dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never));
  await rerender(first);
  expect(puts()).toHaveLength(1);
  expect(chip().textContent).toContain("15 min");
  expect(gets()).toHaveLength(0);

  /* A screen read made after the save carries the record as it now stands, and takes over. */
  await rerender(carriedAt(5, new Date(Date.now() + 1_000).toISOString()));
  expect(chip().textContent).toContain("5 min");
  expect(gets()).toHaveLength(0);

  /* Opening the panel is one read of its own; the closed face still polls nothing. */
  getAnswer = configured({ settings: { ...configured().settings, wakeIntervalMinutes: 5 }, effective: { ...configured().effective, wakeIntervalMinutes: 5 } });
  chip().focus();
  flushSync(() => chip().click());
  await rerender(first);
  expect(popover()).not.toBeNull();
  expect(gets().map((entry) => entry.url)).toEqual([`/api/monitor/seat-tick/settings?project=${PROJECT}`]);
});

test("the open and close of a chip's popover is told to the list that holds its order", async () => {
  const seen: boolean[] = [];
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  const onOpenChange = (open: boolean) => { seen.push(open); };
  flushSync(() => root.render(<SeatTickChip project={PROJECT} projectName="Viewer" carried={summaryOf(configured())} onOpenChange={onOpenChange} />));
  await settle(root);
  seen.length = 0;
  chip().focus();
  flushSync(() => chip().click());
  for (let round = 0; round < 4; round += 1) { await new Promise((resolve) => setTimeout(resolve, 0)); flushSync(() => root.render(<SeatTickChip project={PROJECT} projectName="Viewer" carried={summaryOf(configured())} onOpenChange={onOpenChange} />)); }
  expect(seen).toEqual([true]);
  flushSync(() => chip().click());
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(seen.at(-1)).toBe(false);
});

for (const locale of ["en", "uk"] as const) {
  test(`the Legatus seat's tick panel names Legatus and no orchestrator, in ${locale}`, async () => {
    setLocale(locale);
    try {
      const legatus = "legatus:install-1";
      const base = record();
      getAnswer = record({
        project: legatus,
        settings: { ...base.settings, project: legatus, reason: "watch the seats", instructionLines: [{ text: "watch the seats", author: { kind: "manager", conversationId: "conversation_legatus", project: legatus, seatEpoch: 1 }, at: ago(5) }] },
        effective: { ...base.effective, reason: "watch the seats", isDefault: false, configured: true },
      });
      const host = dom.document.createElement("div");
      dom.document.body.append(host);
      const root = createRoot(host as unknown as HTMLElement);
      roots.add(root);
      const node = () => <SeatTickChip project={legatus} projectName={translate(locale, "legatus.title")} />;
      const settled = async () => {
        for (let round = 0; round < 4; round += 1) {
          await new Promise((resolve) => setTimeout(resolve, 0));
          flushSync(() => root.render(node()));
        }
      };
      flushSync(() => root.render(node()));
      await settled();
      chip().focus();
      flushSync(() => chip().click());
      await settled();
      /* The root list and every page it opens, words and accessible names alike. */
      const read = () => {
        const panel = popover()!;
        const named = [...panel.querySelectorAll("[aria-label],[title]")].flatMap((entry) => [entry.getAttribute("aria-label") ?? "", entry.getAttribute("title") ?? ""]);
        return [panel.textContent ?? "", ...named].join("\n");
      };
      let seen = read();
      const keys = [...body().querySelectorAll("[data-seat-tick-open]")].map((row) => row.getAttribute("data-seat-tick-open")!);
      expect(keys).toContain("wakes");
      for (const key of keys) {
        flushSync(() => (body().querySelector(`[data-seat-tick-open="${key}"]`) as HTMLButtonElement).click());
        await settled();
        if (key === "wakes") expect(popover()!.textContent).toContain(translate(locale, "legatus.form.seatTick.wakesHead"));
        seen += `\n${read()}`;
        flushSync(() => (body().querySelector("[data-seat-tick-back]") as HTMLButtonElement).click());
        await settled();
      }
      expect(seen).not.toMatch(/orchestrator|оркестр/i);
    } finally {
      setLocale("en");
    }
  });
}

/* #5047: a line a seat wrote on its own authority stands in the open panel, and one click takes it out. */
test("the seat's own conclusions stand in the panel and one click removes one at once, keeping an unsaved draft", async () => {
  const { applySeatTickSettingsChange } = await import("@/lib/monitor/seatTickSettings");
  const operator = { kind: "gateway" as const, conversationId: null, project: null, seatEpoch: null };
  const seat = { kind: "manager" as const, conversationId: "conversation_seat", project: PROJECT, seatEpoch: 7 };
  const base = configured();
  const write = (settings: typeof base.settings, change: Record<string, unknown>, at: string, actor: typeof operator | typeof seat) => {
    const result = applySeatTickSettingsChange(settings, change, { at, actor });
    if (!result.ok) throw new Error(result.error);
    return result.settings as typeof base.settings;
  };
  const ban = "The permission to rent a GPU is used up.";
  let settings = write({ ...base.settings, monitorPrompt: "Older line." }, { monitorPrompt: `Older line.\n${ban}` }, "2026-10-01T12:00:00.000Z", seat);
  settings = write(settings, { monitorPrompt: `${settings.monitorPrompt}\nDeploy after review.`, noteOrigin: "operator", noteSource: "message of 1 October" }, "2026-10-01T13:00:00.000Z", seat);
  for (const [index, text] of ["Second.", "Third.", "Fourth."].entries()) settings = write(settings, { monitorPrompt: `${settings.monitorPrompt}\n${text}` }, `2026-10-01T1${4 + index}:00:00.000Z`, seat);
  getAnswer = { ...base, settings, monitorPromptLength: settings.monitorPrompt!.length };
  putHandler = (sent) => {
    const change = { ...sent };
    delete change.project;
    const result = applySeatTickSettingsChange(getAnswer.settings, change, { at: "2026-10-02T12:00:00.000Z", actor: operator });
    if (!result.ok) return { status: 400, body: { error: result.error } };
    getAnswer = { ...getAnswer, at: new Date().toISOString(), settings: result.settings as typeof base.settings };
    return { status: 200, body: getAnswer };
  };
  const { root } = await mount();
  await open(root); await go(root, "wakes");
  const rows = () => [...body().querySelectorAll<HTMLElement>("[data-seat-tick-conclusion]")];
  const texts = () => rows().map(row => row.querySelectorAll("p")[1]!.textContent);
  // Newest first; the order the operator gave and the line of unrecorded origin are not among them.
  expect(texts()).toEqual(["Fourth.", "Third.", "Second."]);
  expect(body().querySelector("[data-seat-tick-conclusions-all]")?.textContent).toBe("Show all: 4");
  press(body().querySelector<HTMLButtonElement>("[data-seat-tick-conclusions-all]"));
  expect(texts()).toEqual(["Fourth.", "Third.", "Second.", ban]);
  expect(rows().every(row => !row.closest("details"))).toBe(true);
  expect(rows()[3]!.textContent).toContain("Orchestrator");

  type(field<HTMLTextAreaElement>("[data-seat-tick-reason]"), "a release afternoon, edited");
  press(rows()[3]!.querySelector<HTMLButtonElement>("[data-seat-tick-note-line-remove]"));
  await settle(root, 8);
  expect(puts().map(entry => entry.body)).toEqual([{ project: PROJECT, removeNoteLines: [{ index: 1, text: ban, at: "2026-10-01T12:00:00.000Z" }] }]);
  expect(texts()).toEqual(["Fourth.", "Third.", "Second."]);
  expect(getAnswer.settings.monitorPrompt).toBe("Older line.\nDeploy after review.\nSecond.\nThird.\nFourth.");
  expect(field<HTMLTextAreaElement>("[data-seat-tick-reason]").value).toBe("a release afternoon, edited");

  // Details names each run's origin, and an older line of no recorded origin can be removed there.
  await go(root, "details");
  const note = body().querySelector<HTMLElement>("[data-seat-tick-details] [data-seat-tick-note]")!;
  expect([...note.querySelectorAll("[data-seat-tick-note-line]")]).toHaveLength(5);
  const origins = [...note.querySelectorAll("[data-seat-tick-note-origin]")].map(entry => entry.textContent!);
  expect(origins[0]).toBe("Origin not recorded");
  expect(origins[1]).toContain("Operator's order");
  expect(origins[1]).toContain("message of 1 October");
  press(note.querySelector<HTMLButtonElement>('[data-seat-tick-note-line-remove="0"]'));
  await settle(root, 8);
  expect(getAnswer.settings.monitorPrompt).toBe("Deploy after review.\nSecond.\nThird.\nFourth.");

  // The seat changed its note after the panel read it: refused, said in words, nothing lost.
  const seen = getAnswer.settings;
  putHandler = (sent) => {
    const change = { ...sent };
    delete change.project;
    const result = applySeatTickSettingsChange(write(seen, { monitorPrompt: "Rewritten." }, "2026-10-03T12:00:00.000Z", seat), change, { at: "2026-10-03T12:01:00.000Z", actor: operator });
    return result.ok ? { status: 200, body: getAnswer } : { status: 400, body: { error: result.error } };
  };
  await go(root, "wakes");
  press(rows()[0]!.querySelector<HTMLButtonElement>("[data-seat-tick-note-line-remove]"));
  await settle(root, 8);
  expect(body().querySelector("[data-seat-tick-error]")?.textContent).toBe("The note changed while the panel was open. Nothing was removed\u00A0— check it and try again.");
});

test("a note with no recorded origin raises no conclusions", async () => {
  getAnswer = configured({ settings: { ...configured().settings, monitorPrompt: "Look at the release lane first." }, monitorPromptLength: 31 });
  const { root } = await mount();
  await open(root); await go(root, "wakes");
  expect(body().querySelector("[data-seat-tick-conclusions]")).toBeNull();
  await go(root, "details");
  expect(body().querySelector("[data-seat-tick-details] [data-seat-tick-note]")?.textContent).toContain("Look at the release lane first.");
});
