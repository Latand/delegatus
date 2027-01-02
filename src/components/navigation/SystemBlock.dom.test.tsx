import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { resetEngineAccountsStoresForTests } from "@/hooks/useEngineAccounts";
import { requestAccountPanel } from "@/lib/accounts/openPanel";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse } from "@/test-helpers/onboardingDom";

/*
 * The sidebar's system block: a line for every account with what is left of
 * its week, then memory, the processor and swap; the panels a line opens; and
 * the fold, under which nothing of an account or a reading stays on the
 * screen, and after which the last readings are there again at once.
 */

const dom = installOnboardingDom();
installActEnv();
Object.assign(globalThis, {
  requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const { createRoot } = await import("react-dom/client");
const { SystemBlock } = await import("./SystemBlock");
const { resetResourcesForTests } = await import("../ResourcesFooter");
const { resetLimitsSnapshotForTests } = await import("../limitsSnapshot");
const { SYSTEM_FOLDED_STORAGE_KEY } = await import("./storedChoice");

const NOW = new Date(2026, 11, 25, 9, 24).getTime() / 1000;
const GIB = 1024 ** 3;
const window5h = (used: number) => ({ usedPercent: used, resetsAt: NOW + 7_200, windowMinutes: 300 });
const week = (used: number, minutes = 10_080) => ({ usedPercent: used, resetsAt: NOW + 6 * 86_400, windowMinutes: minutes });
const account = (id: string, label: string, over: { session?: unknown; weekly?: unknown; checked?: number } = {}) => ({
  id, label, kind: "managed", authPresent: true, auth: { state: "authenticated" }, loginPending: false, loginState: "authenticated", deviceAuth: null, effective: null,
  limits: { state: "fresh", session: over.session ?? null, weekly: over.weekly ?? null, checkedAt: new Date((over.checked ?? NOW - 60) * 1000).toISOString() },
});
const none = { source: "unavailable", reason: null, staleSince: null };

let accounts: { claude: { active: string; accounts: unknown[] }; codex: { active: string; accounts: unknown[] } };
let limits: Record<string, unknown>;
let copilot: Record<string, unknown>;
let antigravity: { cli: string; auth: string; plan: string | null } | null;
let system: Record<string, unknown> | null;
let pendingReading: Promise<Response> | null;
let telegramPhase = "disconnected";
const route = (url: string, init?: RequestInit) => {
  if (url.startsWith("/api/limits/history")) return jsonResponse({}, 503);
  if (url.startsWith("/api/limits")) return jsonResponse(limits);
  if (url.startsWith("/api/accounts/copilot")) return jsonResponse(copilot);
  if (url.startsWith("/api/accounts/antigravity")) {
    if (!antigravity) return jsonResponse({}, 500);
    if (init?.method === "POST") antigravity = { cli: "found", auth: "signed_in", plan: "Google AI Pro" };
    return jsonResponse({ cli: antigravity.cli, active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: antigravity.auth, plan: antigravity.plan, checkedAt: null, authPresent: antigravity.auth === "signed_in" }], probe: { inconclusive: false } });
  }
  if (url.startsWith("/api/accounts")) return jsonResponse(accounts);
  if (url.startsWith("/api/resources")) return pendingReading ?? (system ? jsonResponse({ sessions: [], ...system }) : jsonResponse({}, 503));
  if (url.startsWith("/api/telegram/bot")) return jsonResponse({}, 503);
  if (url.startsWith("/api/telegram")) return jsonResponse({ telegram: { phase: telegramPhase, login: null, identity: null, error: null, health: null, lastCheckedAt: null } });
  return undefined;
};

let mounted: { root: Root; host: HTMLDivElement } | null = null;
beforeEach(() => {
  jest.useFakeTimers({ now: NOW * 1000 });
  dom.setRoute(route);
  localStorage.clear();
  accounts = {
    claude: { active: "main", accounts: [account("main", "Main", { session: window5h(4), weekly: week(8) }), account("work", "Work", { session: window5h(50), weekly: week(93) })] },
    codex: { active: "solo", accounts: [account("solo", "Solo", { weekly: week(21) })] },
  };
  limits = { claude: null, codex: null, claudeAccountId: "main", codexAccountId: "solo", provenance: { claude: none, codex: none } };
  copilot = { cli: { present: false, reason: null }, active: "", accounts: [] };
  antigravity = null;
  system = null;
  pendingReading = null;
  telegramPhase = "disconnected";
});
afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  jest.useRealTimers();
  resetEngineAccountsStoresForTests();
  resetResourcesForTests();
  resetLimitsSnapshotForTests();
  setLocale("en");
});

const advance = async (ms = 0) => { await act(async () => { jest.advanceTimersByTime(ms); }); };
async function mount(): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<SystemBlock />));
  /* Past the cold start, well before the second poll. */
  await advance(5_000);
  return host;
}
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).focus(); (element as HTMLElement).click(); });
  await advance();
};
const line = (host: Element, id: string) => host.querySelector(`[data-account-line-of="${id}"]`)!;
const left = (host: Element, id: string) => line(host, id)?.querySelector("[data-account-left]")?.textContent ?? null;
const words = (host: Element, id: string) => line(host, id).querySelector("[data-account-open]")!.getAttribute("title")!;
const barColor = (host: Element, id: string) => line(host, id).querySelector<HTMLElement>("[data-meter-bar] > span")!.style.backgroundColor;
const panel = (engine: string) => document.querySelector(`[data-engine-panel="${engine}"]`);
const t = (key: string, params?: Record<string, string | number>) => translate("en", key as MessageKey, params as never);

test("a line per account: its name and mark, the word for the window, what is left in its colour, and the bar", async () => {
  const host = await mount();
  expect([left(host, "main"), left(host, "work"), left(host, "solo")]).toEqual(["92%", "7%", "79%"]);
  expect(line(host, "main").textContent).toBe(`Main${t("limits.weekValue")} 92%`);
  expect([...line(host, "main").querySelectorAll("[data-meter-name], [data-engine-mark], [data-meter-value], [data-meter-bar]")].map((part) => part.getAttributeNames().find((name) => name.startsWith("data-")))).toEqual(["data-meter-name", "data-engine-mark", "data-meter-value", "data-meter-bar"]);
  expect(barColor(host, "work")).toBe("var(--color-danger)");
  expect(barColor(host, "main")).not.toBe("var(--color-danger)");
  /* The tooltip names every window, each under its own length. */
  expect(words(host, "main")).toContain("5h left 96%");
  expect(words(host, "main")).toContain("Week left 92%");
  expect(words(host, "solo")).not.toContain("5h");
  /* The account new agents start on is the current one of its engine. */
  expect([...host.querySelectorAll("[data-account-open][aria-current]")].map((entry) => entry.getAttribute("data-account-open"))).toEqual(["main"]);
});

test("an account with no weekly amount says so in words and never shows another window's number", async () => {
  accounts.claude.accounts = [account("main", "Main", { session: window5h(30) }), account("work", "Work")];
  const host = await mount();
  expect([left(host, "main"), line(host, "main").querySelector("[data-account-note]")!.textContent]).toEqual([null, t("limits.noWeekly")]);
  expect(line(host, "work").querySelector("[data-account-note]")!.textContent).toBe(t("limits.noDataYet"));
});

test("an old reading is faint and says when it was taken", async () => {
  accounts.codex.accounts = [account("solo", "Solo", { weekly: week(21), checked: NOW - 4 * 3_600 })];
  const host = await mount();
  expect(left(host, "solo")).toBe("79%");
  expect(line(host, "solo").className).toContain("opacity-60");
  expect(line(host, "solo").querySelector("[data-limits-stale-dot]")!.getAttribute("title")).toContain("as of");
});

const escape = async () => {
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await advance();
};

test("the value of a line opens that account's chart; Escape gives the focus back to it", async () => {
  const host = await mount();
  const chart = line(host, "work").querySelector("[data-account-chart-open]")!;
  await click(chart);
  expect(document.querySelector("[data-burndown-dialog]")!.textContent).toContain("Work");
  expect(chart.getAttribute("aria-expanded")).toBe("true");
  await escape();
  expect(document.querySelector("[data-burndown-dialog]")).toBeNull();
  expect(panel("claude")).toBeNull();
  expect(document.activeElement === chart).toBe(true);
});

test("a line's name opens the engine's accounts on its account; the chart opens from there and returns to them", async () => {
  const host = await mount();
  const work = line(host, "work").querySelector("[data-account-open]")!;
  await click(work);
  expect(panel("claude")).not.toBeNull();
  expect(work.getAttribute("aria-expanded")).toBe("true");
  await click(panel("claude")!.querySelector("[data-account-open-chart]"));
  expect(document.querySelector("[data-burndown-dialog]")).not.toBeNull();
  await escape();
  expect(document.querySelector("[data-burndown-dialog]")).toBeNull();
  expect(panel("claude")).not.toBeNull();
  await click(work);
  expect(panel("claude")).toBeNull();
});

test("an account's badge elsewhere opens the panel on that account", async () => {
  const host = await mount();
  await act(async () => { requestAccountPanel("claude", "work"); });
  await advance();
  expect(line(host, "work").querySelector("[data-account-open]")!.getAttribute("aria-expanded")).toBe("true");
});

function connectCopilot() {
  copilot = { cli: { present: true, reason: null }, active: "gh", accounts: [{ id: "gh", label: "Octo", kind: "managed", active: true, auth: "signed_in", loginCommand: null }] };
}

test("Copilot shows its month and the local reset in the panel and title", async () => {
  connectCopilot();
  limits = { ...limits, copilotAccountId: "gh", copilot: { session: null, weekly: { ...week(40, 30 * 1_440), observedAt: NOW }, tiers: [], plan: null, capturedAt: NOW }, provenance: { claude: none, codex: none, copilot: { source: "transcript", reason: null, staleSince: null } } };
  const host = await mount();
  const row = host.querySelector("[data-engine-limits='copilot']")!;
  expect(row.querySelector("[data-account-left]")!.textContent).toBe("60%");
  /* The neutral engine mark: the engine's own green reads as a working agent here. */
  expect(row.querySelector<HTMLElement>("[data-engine-mark='copilot']")!.style.color).toBe("var(--color-muted)");
  expect(row.querySelector("[data-account-open]")!.getAttribute("title")).toContain("Month left 60%");
  await click(row.querySelector("[data-account-open]"));
  expect(panel("copilot")!.textContent).toContain("Octo");
  for (const text of [panel("copilot")!.textContent, line(host, "gh").getAttribute("title")]) {
    expect(text).toContain("Month left 60% · reset");
    expect(text).toContain("Dec 31 09:24");
  }
});

test("unknown resets keep the reported shares without inventing a clock", async () => {
  connectCopilot();
  limits.copilotAccountId = "gh";
  limits.copilot = { weekly: { usedPercent: 40, windowMinutes: null, resetsAt: null, observedAt: NOW } };
  limits.antigravityAccountId = "default";
  limits.antigravity = { session: { ...window5h(100), resetsAt: null, observedAt: NOW } };
  const host = await mount();
  for (const [id, engine, expected] of [["gh", "copilot", "Month left 60%"], ["antigravity", "antigravity", "5h left 0%"]] as const) {
    await click(line(host, id));
    for (const text of [line(host, id).getAttribute("title"), panel(engine)!.textContent]) {
      expect(text).toContain(expected);
      expect(text).not.toContain("reset");
    }
    await escape();
  }
});

for (const reading of ["missing", "expired"] as const) {
  test(`${reading} windows leave Copilot accounts reachable and connected Antigravity static`, async () => {
    connectCopilot();
    antigravity = { cli: "found", auth: "signed_in", plan: "Pro" };
    limits.antigravityAccountId = "default";
    limits.copilotAccountId = "gh";
    if (reading === "expired") {
      limits.antigravity = { session: { ...window5h(100), resetsAt: NOW } };
      limits.copilot = { weekly: { ...week(40), resetsAt: NOW - 1 } };
    }
    const host = await mount();
    expect(left(host, "gh")).toBeNull();
    await click(line(host, "gh"));
    expect(panel("copilot")!.textContent).toContain("Octo");
    expect(panel("copilot")!.textContent).not.toMatch(/60%|reset/);
    const status = line(host, "antigravity");
    expect(status.textContent).toContain("Connected · Pro");
    expect(status.matches("button, [role=button], [data-account-open]")).toBe(false);
    await click(status);
    expect(panel("antigravity")).toBeNull();
  });
}

test("Antigravity opens installation instructions when the CLI is missing", async () => {
  antigravity = { cli: "missing", auth: "unknown", plan: null };
  const host = await mount();
  await click(line(host, "antigravity"));
  expect(panel("antigravity")!.querySelector("[data-engine-state='missing'] [data-onboarding-install='antigravity']")).not.toBeNull();
});

test("Antigravity says how its sign-in stands; its panel checks it, and Escape gives the focus back", async () => {
  antigravity = { cli: "found", auth: "signed_out", plan: null };
  const host = await mount();
  const row = host.querySelector("[data-engine-limits='antigravity']")!;
  const note = () => row.querySelector("[data-account-note]")!.textContent;
  expect(note()).toBe("Signed out");
  const open = row.querySelector("[data-account-open]")!;
  await click(open);
  await click(panel("antigravity")!.querySelector("[data-antigravity-check]"));
  expect(dom.calls.filter((call) => call.method === "POST")).toHaveLength(1);
  expect(note()).toBe("Connected · Google AI Pro");
  expect(panel("antigravity")!.textContent).toContain("Connected · Google AI Pro");
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await advance();
  expect(panel("antigravity")).toBeNull();
  expect(row.querySelector("button")).toBeNull();
  expect(document.activeElement === line(host, "antigravity")).toBe(true);
});

test("Antigravity keeps its percentage in the primary text colour when the bar is empty", async () => {
  antigravity = { cli: "found", auth: "signed_in", plan: "Pro" };
  limits.antigravity = { session: window5h(100) };
  limits.antigravityAccountId = "default";
  const host = await mount();
  expect(left(host, "antigravity")).toBe("0%");
  expect(line(host, "antigravity").querySelector<HTMLElement>("[data-account-left]")!.style.color).toBe("var(--color-primary)");
  expect(barColor(host, "antigravity")).toBe("var(--color-danger)");
  await click(line(host, "antigravity"));
  for (const text of [panel("antigravity")!.textContent, line(host, "antigravity").getAttribute("title")]) {
    expect(text).toContain("5h left 0% · reset");
    expect(text).toContain("11:24");
  }
});

test("a machine that never answered about Antigravity or Copilot has no line for them", async () => {
  const host = await mount();
  expect(host.querySelector("[data-engine-limits='antigravity'] [data-system-line], [data-engine-limits='copilot'] [data-system-line]")).toBeNull();
});

test("Telegram stands last among the accounts with its state, and opens its panel beside the sidebar", async () => {
  telegramPhase = "connected";
  const host = await mount();
  const row = [...host.querySelectorAll("[data-system-line]")].at(-1)!;
  expect(row.textContent).toBe(`${t("telegram.title")}${t("telegram.status.connected")}`);
  await click(row);
  expect(panel("telegram")!.querySelector("[role='dialog']")).not.toBeNull();
  await escape();
  expect(panel("telegram")).toBeNull();
  expect(document.activeElement === row).toBe(true);
});

const STALLED = `${t("resources.memoryHigh")}: ${t("resources.memoryStalled")}`;
const machine = { ramTotal: 64 * GIB, ramAvailable: 24 * GIB, swapTotal: 8 * GIB, swapUsed: 2 * GIB, loadAverage: 6, cpuCores: 24, capturedAt: new Date(NOW * 1000).toISOString() };
const meters = (host: Element) => [...host.querySelectorAll("[data-system-readings] [data-meter-line]")].map((meter) => [
  meter.querySelector("[data-meter-label]")!.textContent, meter.querySelector("[data-meter-value]")!.textContent, meter.querySelector("[data-meter-bar]")?.getAttribute("data-meter-bar") ?? null,
]);
const READ = [[t("resources.ram"), "40 GiB / 64 GiB", "63"], [t("resources.cpu"), "load 6.0 / 24", "25"], [t("resources.swap"), "2.0 GiB / 8.0 GiB", "25"]];

test("memory, the processor and swap stand under the accounts, a line and a bar each, with no weights and no /tmp", async () => {
  system = { system: machine, viewer: null, servicePriority: { viewer: { cpu: 1000, io: null }, agents: { cpu: 20, io: 100 }, warning: true }, memoryPressure: { tmp: { usedBytes: 2 * GIB, totalBytes: 100 * GIB, tmpfs: false }, at: "", episode: null, reasons: [], swapWarnPercent: 80, tmpWarnBytes: 4e9 } };
  const host = await mount();
  expect(meters(host)).toEqual(READ);
  const accountsEnd = [...host.querySelectorAll("[data-system-line]")].at(-1)!;
  expect(accountsEnd.compareDocumentPosition(host.querySelector("[data-system-readings]")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(host.textContent).not.toMatch(/1000|\/tmp/);
  /* The window a line opens is where agents are stopped, the background work reads and the worktrees open. */
  await click(host.querySelector("[data-system-readings]"));
  const opened = document.querySelector("[data-resources-panel]")!;
  expect(opened.querySelector("[data-open-worktrees]")).not.toBeNull();
  expect(opened.textContent).not.toMatch(/1000|\/tmp/);
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  await advance();
  expect(document.querySelector("[data-resources-panel]")).toBeNull();
});

for (const disk of [false, true]) {
  test(`the first poll without meters or sessions announces ${disk ? "critical disk space" : "memory stalls"} until recovery`, async () => {
    system = {
      system: null, memoryStalled: !disk,
      diskPressure: disk ? { episode: "open", consumers: [], volumes: [
        { roles: ["state"], freeBytes: GIB, totalBytes: 100 * GIB, level: "critical" },
      ] } : undefined,
    };
    const first = Promise.withResolvers<Response>();
    pendingReading = first.promise;
    const host = await mount();
    const status = host.querySelector('[role="status"]');
    pendingReading = null;
    await act(async () => first.resolve(jsonResponse({ sessions: [], ...system })));
    const button = host.querySelector("[data-system-readings]");
    expect(button).not.toBeNull();
    expect(status).not.toBeNull();
    expect(button!.getAttribute("aria-describedby")).toBe(status!.id);
    const reason = disk ? t("resources.diskLow") : STALLED;
    expect(status!.textContent).toBe(reason);
    if (disk) expect(button!.querySelector('[data-disk-level="critical"]')).not.toBeNull();
    else expect(button!.querySelector("[data-testid=resources-stale-dot]")?.getAttribute("title")).toBe(reason);
    await click(button);
    const words = host.querySelector("[data-system-warnings]")?.textContent;
    for (const part of reason.split(": ")) expect(words).toContain(part);
    system = { system: null, memoryStalled: false };
    await advance(30_000);
    expect(host.querySelector("[data-system-readings], [data-resources-panel]")).toBeNull();
    expect(status!.textContent).toBe("");
    system = { system: machine };
    await advance(30_000);
    expect(host.querySelector("[data-system-readings]")?.getAttribute("aria-expanded")).toBe("false");
  });
}

test("the open desktop details explain stalls without claiming cleanup and clear on recovery", async () => {
  const sample = { ...machine, ramTotal: 16 * GIB, ramAvailable: 6 * GIB, swapUsed: GIB };
  system = { system: sample, memoryStalled: false };
  const host = await mount();
  const button = host.querySelector("[data-system-readings]")!;
  const status = document.getElementById(button.getAttribute("aria-describedby")!)!;
  await click(button);
  const summary = () => host.querySelector("[data-system-warnings]");
  expect(summary()).toBeNull();
  system = { system: sample, memoryStalled: true };
  await advance(30_000);
  expect(status.textContent).toBe(STALLED);
  expect(summary()?.textContent).toBe(STALLED.replace(": ", ""));
  system = { system: sample, memoryStalled: false };
  await advance(30_000);
  expect(status.textContent).toBe("");
  expect(summary()).toBeNull();
  expect(meters(host)[2]).toEqual(["Swap", "1.0 GiB / 8.0 GiB", "13"]);
});

test("the first poll with stalls announces pressure and recovery clears it even while swap stays full", async () => {
  const snapshot = (memoryStalled: boolean) => ({
    system: { ...machine, swapUsed: 8 * GIB }, memoryStalled,
    memoryPressure: { episode: "open", reasons: ["swap"], swapWarnPercent: 50 },
  });
  system = snapshot(false);
  const host = await mount();
  const button = host.querySelector<HTMLElement>("[data-system-readings]")!;
  const status = document.getElementById(button.getAttribute("aria-describedby")!)!;
  const swap = () => button.querySelectorAll<HTMLElement>("[data-meter-bar] > span")[2]!.style.backgroundColor;
  expect(status.getAttribute("role")).toBe("status");
  expect(status.textContent).toBe("");
  expect(swap()).toBe("var(--color-muted)");
  await click(button);
  expect(host.querySelector("[data-system-warnings]")).toBeNull();

  system = snapshot(true);
  await advance(30_000);
  expect(status.textContent).toBe(`${t("resources.memoryHigh")}: ${t("resources.memorySwapHigh", { percent: "50" })}`);
  expect(swap()).toBe("var(--color-danger)");
  expect(host.querySelector("[data-memory-pressure]")!.textContent).toContain(t("resources.memoryHigh"));

  system = snapshot(false);
  await advance(30_000);
  expect(status.textContent).toBe("");
  expect(swap()).toBe("var(--color-muted)");
  expect(host.querySelector("[data-system-warnings]")).toBeNull();
  expect(meters(host)[2]).toEqual(["Swap", "8.0 GiB / 8.0 GiB", "100"]);
});

test("a full disk adds its own line, and the window says the shortage in words", async () => {
  system = { system: machine, viewer: null, diskPressure: { at: "", episode: "2026-12-01T10:00:00.000Z", warningBytes: 10 * GIB, criticalBytes: 2 * GIB, consumers: [{ kind: "worktrees", bytes: 80 * GIB, measuredAt: "" }], volumes: [{ roles: ["state"], freeBytes: GIB, totalBytes: 100 * GIB, level: "critical" }] } };
  const host = await mount();
  expect(meters(host)).toEqual([...READ, [t("resources.disk"), "1.0 GiB free", "99"]]);
  expect(host.querySelector("[role='status']")!.textContent).toBe(t("resources.diskLow"));
  await click(host.querySelector("[data-system-readings]"));
  expect(document.querySelector("[data-system-warnings]")!.textContent).toContain(t("resources.diskConsumers"));
});

for (const success of [true, false]) {
  test(`opened again, the block paints its last readings before polling, then ${success ? "replaces them" : "marks them stale"}`, async () => {
    const initial = Promise.withResolvers<Response>();
    pendingReading = initial.promise;
    const host = await mount();
    const polls = () => dom.calls.filter((call) => call.url.startsWith("/api/resources"));
    expect(polls()).toHaveLength(1);
    await act(async () => initial.resolve(jsonResponse({ sessions: [], system: machine })));
    expect(meters(host)).toEqual(READ);
    const toggle = host.querySelector<HTMLElement>("[data-system-toggle]")!;
    await click(toggle);
    expect(meters(host)).toEqual([]);
    dom.calls.length = 0;
    const refresh = Promise.withResolvers<Response>();
    pendingReading = refresh.promise;
    await act(async () => { toggle.click(); });
    expect(meters(host)).toEqual(READ);
    expect(polls()).toHaveLength(0);
    await advance();
    expect(polls()).toHaveLength(1);
    expect(meters(host)).toEqual(READ);
    expect(host.querySelector("[data-testid='resources-stale-dot']")).toBeNull();

    await act(async () => refresh.resolve(success
      ? jsonResponse({ sessions: [], system: { ...machine, loadAverage: 12 } })
      : jsonResponse({}, 503)));
    expect(polls()).toHaveLength(1);
    if (success) expect(meters(host)[1]).toEqual([t("resources.cpu"), "load 12.0 / 24", "50"]);
    else {
      expect(meters(host)).toEqual(READ);
      expect(host.querySelector("[data-testid='resources-stale-dot']")).not.toBeNull();
    }
  });
}

test("folded, the block is one row with no name and no number, asks for nothing, and stays folded", async () => {
  system = { system: null };
  const host = await mount();
  await click(host.querySelector("[data-system-toggle]"));
  expect(host.textContent).toBe(t("nav.system"));
  expect(localStorage.getItem(SYSTEM_FOLDED_STORAGE_KEY)).toBe("folded");
  await act(async () => mounted!.root.unmount());
  mounted!.host.remove();
  mounted = null;
  dom.calls.length = 0;
  for (const locale of ["en", "uk"] as const) {
    setLocale(locale);
    const again = await mount();
    expect(again.textContent).toBe(translate(locale, "nav.system"));
    expect(dom.calls).toEqual([]);
    await act(async () => mounted!.root.unmount());
    mounted!.host.remove();
    mounted = null;
  }
});
