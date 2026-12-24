import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import type { Root } from "react-dom/client";

import { resetEngineAccountsStoresForTests } from "@/hooks/useEngineAccounts";
import { requestAccountPanel } from "@/lib/accounts/openPanel";
import { setLocale, translate, type MessageKey } from "@/lib/i18n";
import { installActEnv } from "@/test-helpers/actEnv";
import { installOnboardingDom, jsonResponse, settle } from "@/test-helpers/onboardingDom";

/*
 * The sidebar's system block: a line for every account with what is left of
 * its week, then memory and the processor; the panels a line opens; and the
 * fold, under which nothing of an account or a reading stays on the screen.
 */

const dom = installOnboardingDom();
installActEnv();
Object.assign(globalThis, {
  requestAnimationFrame: (run: FrameRequestCallback) => setTimeout(() => run(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});
const { createRoot } = await import("react-dom/client");
const { SystemBlock } = await import("./SystemBlock");
const { SYSTEM_FOLDED_STORAGE_KEY } = await import("./storedChoice");

const NOW = Math.round(Date.now() / 1000);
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
  if (url.startsWith("/api/resources")) return system ? jsonResponse({ sessions: [], ...system }) : jsonResponse({}, 503);
  return undefined;
};

/* The memory reading's first probe waits; the test keeps the order and drops the wait. */
const realTimeout = globalThis.setTimeout;
let mounted: { root: Root; host: HTMLDivElement } | null = null;
beforeEach(() => {
  globalThis.setTimeout = ((run: () => void, delay?: number) => realTimeout(run, Math.min(delay ?? 0, 10))) as typeof setTimeout;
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
});
afterEach(async () => {
  if (mounted) {
    await act(async () => mounted!.root.unmount());
    mounted.host.remove();
    mounted = null;
  }
  globalThis.setTimeout = realTimeout;
  resetEngineAccountsStoresForTests();
  setLocale("en");
});

const rest = async () => { await act(async () => { await settle(); await new Promise((resolve) => realTimeout(resolve, 40)); await settle(); }); };
async function mount(): Promise<HTMLDivElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  await act(async () => root.render(<SystemBlock />));
  await rest();
  return host;
}
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).focus(); (element as HTMLElement).click(); });
  await rest();
};
const line = (host: Element, id: string) => host.querySelector(`[data-account-line-of="${id}"]`)!;
const left = (host: Element, id: string) => line(host, id)?.querySelector("[data-account-left]")?.textContent ?? null;
const words = (host: Element, id: string) => line(host, id).querySelector("[data-hint]")!.getAttribute("aria-label")!;
const panel = (engine: string) => document.querySelector(`[data-engine-panel="${engine}"]`);
const t = (key: string, params?: Record<string, string | number>) => translate("en", key as MessageKey, params as never);

test("a line per account with what is left of its week; the mark's words name the 5-hour window and the reset", async () => {
  const host = await mount();
  expect([left(host, "main"), left(host, "work"), left(host, "solo")]).toEqual(["92%", "7%", "79%"]);
  expect(words(host, "main")).toContain("96%");
  /* A plan whose only window is the week names no 5-hour one, whatever field it came in. */
  expect(words(host, "solo")).toContain(t("nav.noHours").slice(1));
  /* The account new agents start on is the current one of its engine. */
  expect([...host.querySelectorAll("[data-account-open][aria-current]")].map((entry) => entry.getAttribute("data-account-open"))).toEqual(["main"]);
});

test("an account with no weekly amount says so in words and never shows another window's number", async () => {
  accounts.claude.accounts = [account("main", "Main", { session: window5h(30) }), account("work", "Work")];
  const host = await mount();
  expect([left(host, "main"), line(host, "main").querySelector("[data-account-note]")!.textContent]).toEqual([null, t("nav.noData")]);
  expect(line(host, "work").querySelector("[data-account-note]")!.textContent).toBe(t("nav.noData"));
});

test("an old reading is faint and says when it was taken", async () => {
  accounts.codex.accounts = [account("solo", "Solo", { weekly: week(21), checked: NOW - 4 * 3_600 })];
  const host = await mount();
  expect(left(host, "solo")).toBe("79%");
  expect(line(host, "solo").querySelector(".opacity-60")).not.toBeNull();
});

test("a line opens the engine's accounts on its account; the chart opens from there and returns to them", async () => {
  const host = await mount();
  const work = line(host, "work").querySelector("[data-account-open]")!;
  await click(work);
  expect(panel("claude")).not.toBeNull();
  expect(work.getAttribute("aria-expanded")).toBe("true");
  await click(panel("claude")!.querySelector("[data-account-open-chart]"));
  expect(document.querySelector("[data-burndown-dialog]")).not.toBeNull();
  await act(async () => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await rest();
  expect(document.querySelector("[data-burndown-dialog]")).toBeNull();
  expect(panel("claude")).not.toBeNull();
  await click(work);
  expect(panel("claude")).toBeNull();
});

test("an account's badge elsewhere opens the panel on that account", async () => {
  const host = await mount();
  await act(async () => { requestAccountPanel("claude", "work"); });
  await rest();
  expect(line(host, "work").querySelector("[data-account-open]")!.getAttribute("aria-expanded")).toBe("true");
});

test("Copilot shows the month it reports, under its own name for the window", async () => {
  copilot = { cli: { present: true, reason: null }, active: "gh", accounts: [{ id: "gh", label: "Octo", kind: "managed", active: true, auth: "signed_in", loginCommand: null }] };
  limits = { ...limits, copilotAccountId: "gh", copilot: { session: null, weekly: { ...week(40, 30 * 1_440), observedAt: NOW }, tiers: [], plan: null, capturedAt: NOW }, provenance: { claude: none, codex: none, copilot: { source: "transcript", reason: null, staleSince: null } } };
  const host = await mount();
  const row = host.querySelector("[data-engine-limits='copilot']")!;
  expect(row.querySelector("[data-account-left]")!.textContent).toBe("60%");
  /* The neutral engine mark: the engine's own green reads as a working agent here. */
  expect(row.querySelector<HTMLElement>("[data-engine-mark='copilot']")!.style.color).toBe("var(--color-muted)");
  expect(row.querySelector("[data-hint]")!.getAttribute("aria-label")!.toLowerCase()).toContain("month");
  await click(row.querySelector("[data-account-open]"));
  expect(panel("copilot")!.textContent).toContain("Octo");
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
  await act(async () => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  await rest();
  expect(panel("antigravity")).toBeNull();
  expect(document.activeElement === open).toBe(true);
});

test("a machine that never answered about Antigravity or Copilot has no line for them", async () => {
  const host = await mount();
  expect(host.querySelector("[data-engine-limits='antigravity'] [data-system-line], [data-engine-limits='copilot'] [data-system-line]")).toBeNull();
});

test("memory and the processor on one line; short memory and a full disk warn in words; the window has what the line leaves out", async () => {
  const machine = { ramTotal: 64 * GIB, ramAvailable: 24 * GIB, swapTotal: 8 * GIB, swapUsed: 2 * GIB, loadAverage: 6, cpuCores: 24, capturedAt: new Date().toISOString() };
  system = { system: machine, viewer: null, servicePriority: { viewer: { cpu: 1000, io: null }, agents: { cpu: 20, io: 100 }, warning: true } };
  const host = await mount();
  const memory = () => host.querySelector<HTMLElement>("[data-memory-line]")!;
  expect(memory().textContent).toContain(t("nav.memoryOf", { used: "40", total: "64" }));
  expect(memory().textContent).toContain("25%");
  expect(memory().dataset.memoryWarning).toBeUndefined();
  await click(memory());
  const details = document.querySelector("[data-system-details]")!.textContent!;
  expect(details).toContain("2.0 GiB of 8.0 GiB");
  /* One word for the processor: the load, two weights and their warning say what the line says. */
  expect(details.toLowerCase().split(t("nav.processor").toLowerCase()).length - 1).toBe(4);
  expect(details).not.toContain(t("resources.cpu"));
  await act(async () => mounted!.root.unmount());
  mounted!.host.remove();
  mounted = null;

  system = { system: { ...machine, ramAvailable: 3 * GIB }, viewer: null, diskPressure: { at: "", episode: "2026-12-01T10:00:00.000Z", warningBytes: 10 * GIB, criticalBytes: 2 * GIB, consumers: [], volumes: [{ roles: ["state"], freeBytes: GIB, totalBytes: 100 * GIB, level: "critical" }] } };
  const tight = await mount();
  expect(tight.querySelector<HTMLElement>("[data-memory-line]")!.title).toStartWith(`${t("nav.memoryShort")}. ${t("nav.diskShort")}`);
  expect(tight.querySelector("[role='status']")!.textContent).toContain(t("nav.diskShort"));
});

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
