import { afterEach, expect, setSystemTime, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { resetEngineAccountsStoresForTests } from "@/hooks/useEngineAccounts";
import { installActEnv } from "@/test-helpers/actEnv";
import type { LimitsPayload } from "@/lib/types";

const dom = new Window();
installActEnv();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  MouseEvent: dom.MouseEvent,
  PointerEvent: dom.Event,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  localStorage: dom.localStorage,
});

const NOW = Math.round(Date.now() / 1000);

let limits: LimitsPayload;
let limitsUnavailable = false;
const historyUrls: string[] = [];
let copilotAccountsResponse: Record<string, unknown> = { cli: { present: false, reason: null }, active: "", accounts: [] };
const copilotActions: Record<string, unknown>[] = [];
const baseAccount = {
  id: "account-a",
  label: "Account A",
  kind: "managed",
  authPresent: true,
  auth: { state: "authenticated" },
  loginPending: false,
  loginState: "authenticated",
  deviceAuth: null,
  effective: { percent: 79, window: "weekly", freshness: "fresh" },
  limits: {
    state: "fresh",
    session: null,
    weekly: { usedPercent: 21, resetsAt: NOW + 6 * 86_400, windowMinutes: 10_080 },
    checkedAt: new Date((NOW - 60) * 1000).toISOString(),
  },
};
const accounts = {
  codex: { active: "account-a", accounts: [baseAccount] },
  claude: { active: "claude-a", accounts: [] },
};

// The singleton account stores resolve the active global fetch at request time,
// so this lifecycle-owned stub remains valid regardless of import order.
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === "/api/limits") return limitsUnavailable ? new Response(null, { status: 503 }) : Response.json(limits);
  if (url === "/api/accounts") return Response.json(accounts);
  if (url.startsWith("/api/limits/history")) {
    historyUrls.push(url);
    return new Response(null, { status: 503 });
  }
  if (url === "/api/accounts/copilot") {
    if (init?.method === "POST") copilotActions.push(JSON.parse(String(init.body ?? "{}")) as Record<string, unknown>);
    return Response.json(copilotAccountsResponse);
  }
  return new Response(null, { status: 404 });
}) as unknown as typeof fetch;

const { LimitsFooter, fmtQuotaStaleHint } = await import("./LimitsFooter");

let root: Root | null = null;

function engineBlock(host: HTMLElement, engine: "claude" | "codex" | "copilot" | "antigravity"): HTMLElement {
  return host.querySelector(`[data-engine-limits="${engine}"]`) as HTMLElement;
}

/** The line every mode draws: the active account, then what is left of its weekly window. */
function meterLine(block: HTMLElement) {
  const line = block.querySelector("[data-meter-line]");
  return {
    name: line?.querySelector("[data-meter-name]")?.textContent ?? null,
    value: line?.querySelector("[data-meter-value]")?.textContent ?? null,
    /** The tooltip that names every window, on the control that opens the chart. */
    windows: line?.querySelector("[data-meter-value]")?.closest("button")?.getAttribute("title") ?? "",
  };
}
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();
  accounts.codex.accounts = [baseAccount];
  accounts.codex.active = "account-a";
  accounts.claude.accounts = [];
  accounts.claude.active = "claude-a";
  // The account stores read /api/accounts once per process; the next case starts from its own roster.
  resetEngineAccountsStoresForTests();
  limitsUnavailable = false;
  copilotAccountsResponse = { cli: { present: false, reason: null }, active: "", accounts: [] };
  copilotActions.length = 0;
  historyUrls.length = 0;
  setSystemTime();
});

/* The sidebar mounts this block as `line`, and as `detail` behind "Windows + priority":
   the same lines, and under each account every window with its reset. */
type Density = "line" | "detail";
const DENSITIES: Density[] = ["line", "detail"];

async function render(density: Density = "detail"): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => {
    root = createRoot(host);
    root.render(<LimitsFooter density={density} />);
  });
  // One more turn for the limits and accounts responses to land.
  await act(async () => { await Promise.resolve(); });
  return host;
}

for (const density of DENSITIES) test(`the Copilot ${density} renders its monthly transcript allowance`, async () => {
  copilotAccountsResponse = {
    cli: { present: true, reason: null },
    active: "copilot-a",
    accounts: [{ id: "copilot-a", label: "Copilot", kind: "managed", active: true, loginCommand: null }],
  };
  limits = {
    claude: null,
    codex: null,
    copilot: { session: null, weekly: { usedPercent: 0.2, resetsAt: NOW + 10 * 86_400, windowMinutes: 30 * 1440, observedAt: NOW }, tiers: [], plan: null, capturedAt: NOW },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    copilotAccountId: "copilot-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "unavailable", reason: null, staleSince: null },
      copilot: { source: "transcript", reason: null, staleSince: null },
    },
  };
  const block = engineBlock(await render(density), "copilot");
  expect(meterLine(block)).toMatchObject({ name: "Copilot", value: "left 100%" });
  expect(block.querySelector("button")?.getAttribute("title")).toContain("Month left 100%");
  // The window by its own name, with its reset, stands behind "Windows + priority" only.
  const windows = block.querySelector("[data-limits-windows]");
  expect(Boolean(windows)).toBe(density === "detail");
  if (density === "detail") {
    expect(windows?.textContent).toContain("Month");
    expect(windows?.textContent).toContain("100%");
    expect(windows?.textContent).toContain("reset");
  }
});

for (const density of DENSITIES) test(`the Antigravity ${density} renders an active 5h quota exhaustion and clears when expired`, async () => {
  limits = {
    claude: null,
    codex: null,
    copilot: null,
    antigravity: {
      session: { usedPercent: 100, resetsAt: NOW + 7_200, windowMinutes: 300, observedAt: NOW, source: "account" },
      weekly: null,
      tiers: [],
      plan: "Pro",
      capturedAt: NOW,
    },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    copilotAccountId: null,
    antigravityAccountId: "default",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "unavailable", reason: null, staleSince: null },
      antigravity: { source: "transcript", reason: null, staleSince: null },
    },
  };
  const block = engineBlock(await render(density), "antigravity");
  expect(meterLine(block)).toMatchObject({ name: "Antigravity", value: "left 0%" });
  const windows = block.querySelector("[data-limits-windows]");
  expect(Boolean(windows)).toBe(density === "detail");
  if (density === "detail") {
    expect(windows?.textContent).toContain("5h");
    expect(windows?.textContent).toContain("0%");
    expect(windows?.textContent).toContain("reset");
    expect(windows?.textContent).toContain("Pro");
  }
});

for (const density of DENSITIES) test(`a weekly-horizon Codex window is labelled Week in the ${density} footer, never 5h`, async () => {
  // The production shape of #606: the only window the plan reports is a weekly
  // one, and it arrives in the session field. The footer row must be named by
  // the horizon the number carries.
  limits = {
    claude: null,
    codex: { session: { usedPercent: 15, resetsAt: NOW + 437_631, windowMinutes: 10_080 }, weekly: null, plan: "pro", capturedAt: NOW },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "live", reason: null, staleSince: null },
    },
    staleSince: null,
  };
  const block = engineBlock(await render(density), "codex");
  // 100 − 15 remaining, under the weekly label, in the tooltip that names every window.
  expect(meterLine(block).windows).toContain("Week left 85%");
  expect(meterLine(block).windows).not.toContain("5h");
  if (density === "detail") {
    const windows = block.querySelector("[data-limits-windows]")?.textContent ?? "";
    expect(windows).toContain("Week");
    expect(windows).not.toContain("5h");
    expect(windows).toContain("85%");
  }
  expect(block.textContent).not.toContain("5h");
});

for (const density of DENSITIES) test(`the ${density} Copilot switcher requires explicit consent for plaintext token storage`, async () => {
  copilotAccountsResponse = {
    cli: { present: true, reason: null },
    active: "copilot-fixture",
    accounts: [{
      id: "copilot-fixture", label: "Copilot Fixture", kind: "managed", active: true,
      auth: "signed_out", user: null, loginCommand: "copilot login --device-code",
      login: { operationId: "copilot-login-fixture", phase: "awaiting_storage_choice", loginUrl: null, userCode: null, deadlineAt: "soon" },
    }],
  };
  const host = await render(density);
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const copilot = [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.includes("Copilot"));
  expect(copilot).toBeDefined();
  await act(async () => { copilot?.click(); });
  const dialog = host.querySelector('[role="dialog"][aria-label="GitHub Copilot accounts"]');
  expect(dialog?.textContent).toContain("The system keychain is unavailable");
  expect(dialog?.textContent).toContain("Store in plain text");
  expect(dialog?.textContent).toContain("Cancel sign-in");
  expect(copilotActions).toEqual([]);

  const accept = [...(dialog?.querySelectorAll("button") ?? [])].find((button) => button.textContent === "Store in plain text");
  await act(async () => { accept?.click(); });
  expect(copilotActions).toEqual([{
    action: "choose-plaintext-storage", operationId: "copilot-login-fixture", acceptPlaintext: true,
  }]);
});

test("a genuine 5-hour window keeps the 5h label", async () => {
  limits = {
    claude: null,
    codex: { session: { usedPercent: 40, resetsAt: NOW + 3_600, windowMinutes: 300 }, weekly: { usedPercent: 10, resetsAt: NOW + 172_800, windowMinutes: 10_080 }, plan: "pro", capturedAt: NOW },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "live", reason: null, staleSince: null },
    },
    staleSince: null,
  };
  const line = meterLine(engineBlock(await render("line"), "codex"));
  expect(line.value).toBe("week 90%"); // the line names the week, however tight the 5h window is
  expect(line.windows).toBe("5h left 60% · Week left 90%");
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();

  const windows = engineBlock(await render("detail"), "codex").querySelector("[data-limits-windows]")?.textContent ?? "";
  expect(windows).toContain("Codex · pro");
  expect(windows).toContain("5h");
  expect(windows).toContain("Week");
});

for (const density of DENSITIES) test(`provider exhaustion reconciles the ${density} reading, its window and the panel to zero`, async () => {
  accounts.codex.accounts = [{
    ...baseAccount,
    effective: { percent: 79, window: "weekly", freshness: "fresh" },
    limits: {
      state: "fresh",
      session: null,
      weekly: { usedPercent: 21, resetsAt: NOW + 6 * 86_400, windowMinutes: 10_080 },
      checkedAt: new Date((NOW - 60) * 1000).toISOString(),
    },
  }];
  limits = {
    claude: null,
    codex: { session: null, weekly: { usedPercent: 100, resetsAt: NOW + 6 * 86_400, windowMinutes: 10_080 }, plan: "prolite", capturedAt: NOW - 600 },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "transcript", reason: "transcript-reconciled", staleSince: null },
    },
  };

  const host = await render(density);
  const text = host.textContent ?? "";
  expect(text).not.toContain("79%");
  const line = meterLine(engineBlock(host, "codex"));
  expect(line.value).toBe("week 0%");
  expect(line.windows).toBe("Week left 0%");
  // Behind "Windows + priority" the weekly window says the same zero under the line.
  expect(text.match(/0%/g)?.length ?? 0).toBe(density === "detail" ? 2 : 1);

  const trigger = [...host.querySelectorAll("button")].find((button) => button.getAttribute("aria-label")?.includes("Codex"));
  expect(trigger).toBeDefined();
  await act(async () => { trigger?.click(); });
  const dialog = host.querySelector('[role="dialog"][aria-label*="Codex"]');
  expect(dialog).not.toBeNull();
  expect(dialog?.textContent).not.toContain("79%");
  expect(dialog?.textContent).toContain("0%");
});

test("a stale reconciled number renders a visible as-of hint", async () => {
  limits = {
    claude: null,
    codex: { session: null, weekly: { usedPercent: 100, resetsAt: NOW + 6 * 86_400, windowMinutes: 10_080 }, plan: "prolite", capturedAt: NOW - 30 * 60 },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "transcript", reason: "transcript-reconciled", staleSince: null },
    },
  };

  // The line carries the reason on its amber dot and dims; the hour is spelled out on the window.
  const line = engineBlock(await render("line"), "codex");
  expect(line.querySelector("[data-limits-stale-dot]")?.getAttribute("title")).toContain("as of");
  expect(line.querySelector("[data-meter-line]")?.className).toContain("opacity-60");
  expect(line.textContent).not.toContain("as of");
  await act(async () => { root?.unmount(); });
  root = null;
  document.body.replaceChildren();

  const detail = engineBlock(await render("detail"), "codex");
  expect(detail.querySelector("[data-limits-stale-dot]")?.getAttribute("title")).toContain("as of");
  expect(detail.querySelector("[data-limits-windows]")?.textContent).toContain("as of");
});

test("timestamp-less stale footer rows retain a visible last-known label", () => {
  expect(fmtQuotaStaleHint(true, null, "en")).toBe("Last known values");
  expect(fmtQuotaStaleHint(false, null, "en")).toBeNull();
});

test("failed polls still advance stale age and expired-exhaustion selection", async () => {
  const realSetInterval = globalThis.setInterval;
  let poll: (() => Promise<void>) | null = null;
  globalThis.setInterval = ((handler: TimerHandler) => {
    poll = handler as () => Promise<void>;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  setSystemTime(new Date(NOW * 1000));
  limits = {
    claude: null,
    codex: {
      session: { usedPercent: 50, resetsAt: NOW + 3_600, windowMinutes: 300, observedAt: NOW - 19 * 60 },
      weekly: { usedPercent: 100, resetsAt: NOW + 30, windowMinutes: 10_080, observedAt: NOW - 19 * 60 },
      plan: "prolite",
      capturedAt: NOW - 19 * 60,
    },
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "transcript", reason: "transcript-reconciled", staleSince: null },
    },
  };

  try {
    const host = await render();
    expect(host.textContent).toContain("0%");
    expect(host.textContent).not.toContain("as of");

    limitsUnavailable = true;
    setSystemTime(new Date((NOW + 120) * 1000));
    await act(async () => { await poll?.(); });

    expect(host.textContent).toContain("79%");
    expect(host.textContent).toContain("as of");
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

test("failed polls retain the original receipt time for timestamp-less Claude windows", async () => {
  const realSetInterval = globalThis.setInterval;
  let poll: (() => Promise<void>) | null = null;
  globalThis.setInterval = ((handler: TimerHandler) => {
    poll = handler as () => Promise<void>;
    return 1 as unknown as ReturnType<typeof setInterval>;
  }) as unknown as typeof setInterval;
  setSystemTime(new Date(NOW * 1000));
  limits = {
    claude: {
      session: { usedPercent: 50, resetsAt: NOW + 3_600, windowMinutes: 300 },
      weekly: null,
      plan: "max",
      capturedAt: null,
    },
    codex: null,
    claudeAccountId: "claude-a",
    codexAccountId: "account-a",
    provenance: {
      claude: { source: "live", reason: null, staleSince: null },
      codex: { source: "unavailable", reason: null, staleSince: null },
    },
  };

  try {
    const block = claudeBlock(await render());
    expect(block.querySelector("[data-limits-stale-dot]")).toBeNull();
    expect(block?.textContent).not.toContain("as of");

    limitsUnavailable = true;
    setSystemTime(new Date((NOW + 21 * 60) * 1000));
    await act(async () => { await poll?.(); });

    expect(block?.textContent).toContain("as of");
    expect(block.querySelector("[data-limits-stale-dot]")?.getAttribute("title")).toContain("as of");
  } finally {
    globalThis.setInterval = realSetInterval;
  }
});

for (const density of DENSITIES) test(`an account B limits payload cannot override account A at the ${density} rendering seam`, async () => {
  limits = {
    claude: null,
    codex: { session: null, weekly: { usedPercent: 100, resetsAt: NOW + 6 * 86_400, windowMinutes: 10_080 }, plan: "prolite", capturedAt: NOW - 60 },
    claudeAccountId: "claude-a",
    codexAccountId: "account-b",
    provenance: {
      claude: { source: "unavailable", reason: null, staleSince: null },
      codex: { source: "transcript", reason: "transcript-reconciled", staleSince: null },
    },
  };

  const host = await render(density);
  const text = host.textContent ?? "";
  expect(text).toContain("79%");
  expect(text).not.toContain("0%");
  const line = meterLine(engineBlock(host, "codex"));
  expect(line).toMatchObject({ name: "Account A", value: "week 79%", windows: "Week left 79%" });
});

// ── Issues #1358 / #1796 — each metered tier's weekly as its own footer row ──

const claudePayload = (tiers: { tier: string; usedPercent: number }[]): LimitsPayload => ({
  claude: {
    session: { usedPercent: 12, resetsAt: NOW + 3_600, windowMinutes: 300 },
    weekly: { usedPercent: 40, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 },
    tiers: tiers.map((entry) => ({ usedPercent: entry.usedPercent, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080, tier: entry.tier })),
    plan: "max",
    capturedAt: NOW,
  },
  codex: null,
  claudeAccountId: "claude-a",
  codexAccountId: "account-a",
  provenance: {
    claude: { source: "live", reason: null, staleSince: null },
    codex: { source: "unavailable", reason: null, staleSince: null },
  },
  staleSince: null,
});

function claudeBlock(host: HTMLElement): HTMLElement {
  return engineBlock(host, "claude");
}

test("no tier bucket: the Claude block keeps its two rows and no placeholder", async () => {
  limits = claudePayload([]);
  const block = claudeBlock(await render());
  expect(block.textContent).toContain("5h");
  expect(block.textContent).toContain("Week");
  expect(block.textContent).not.toContain("Opus · Week");
  expect(meterLine(block).value).toBe("week 60%"); // the general week binds the line
  expect(block.querySelectorAll("[data-limits-windows] [data-meter-window]").length).toBe(2);
});

test("a healthy tier bucket renders as a third row named by the tier, and the general week still binds the line", async () => {
  limits = claudePayload([{ tier: "opus", usedPercent: 10 }]);
  const block = claudeBlock(await render());
  expect(block.textContent).toContain("Opus · Week");
  expect(block.textContent).toContain("90%");
  expect(meterLine(block).value).toBe("week 60%");
  expect(block.querySelectorAll("[data-limits-windows] [data-meter-window]").length).toBe(3);
  expect(block.textContent?.match(/reset/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
});

test("a tier bucket tighter than the general week stays in the tooltip; the general week holds the line in both modes", async () => {
  limits = claudePayload([{ tier: "opus", usedPercent: 80 }]);
  for (const density of DENSITIES) {
    const block = claudeBlock(await render(density));
    const line = meterLine(block);
    expect(line.value).toBe("week 60%");
    expect(line.windows).toBe("5h left 88% · Week left 60% · Opus · Week left 20%");
    expect(Boolean(block.querySelector("[data-limits-windows]"))).toBe(density === "detail");
    if (density === "detail") expect(block.querySelector("[data-limits-windows]")?.textContent).toContain("Opus · Week");
    await act(async () => { root?.unmount(); });
    root = null;
    document.body.replaceChildren();
  }
});

test("every tier the provider meters gets its own footer line, Fable included (#1796)", async () => {
  limits = claudePayload([{ tier: "fable", usedPercent: 88 }, { tier: "opus", usedPercent: 63 }]);
  const block = claudeBlock(await render());
  expect(block.textContent).toContain("Fable · Week");
  expect(block.textContent).toContain("Opus · Week");
  expect(meterLine(block).value).toBe("week 60%"); // the general week holds the line; Fable's 12% is its own row
  expect(block.textContent).toContain("37%");
  expect(meterLine(block).windows).toBe("5h left 88% · Week left 60% · Fable · Week left 12% · Opus · Week left 37%");
});

// ── Compact footer: one line per account, every Claude and Codex account ──

/** An account row as `GET /api/accounts` answers it; `used` null means no reading exists. */
const roster = (id: string, label: string, used: number | null, extra: Record<string, unknown> = {}) => ({
  ...baseAccount,
  id,
  label,
  effective: undefined,
  limits: used === null ? null : {
    state: "fresh",
    session: null,
    weekly: { usedPercent: used, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 },
    checkedAt: new Date((NOW - 60) * 1000).toISOString(),
  },
  ...extra,
});

const rosterLimits = (): LimitsPayload => ({
  claude: { session: null, weekly: { usedPercent: 10, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 }, plan: "max", capturedAt: NOW },
  codex: { session: null, weekly: { usedPercent: 25, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 }, plan: "pro", capturedAt: NOW },
  claudeAccountId: "claude-a",
  codexAccountId: "codex-a",
  provenance: {
    claude: { source: "live", reason: null, staleSince: null },
    codex: { source: "live", reason: null, staleSince: null },
  },
  staleSince: null,
});

function seedRoster() {
  limits = rosterLimits();
  accounts.claude.active = "claude-a";
  accounts.claude.accounts = [roster("claude-a", "Claude A", 10), roster("claude-b", "Claude B", 70)] as never;
  accounts.codex.active = "codex-a";
  accounts.codex.accounts = [roster("codex-a", "Codex A", 25), roster("codex-b", "Codex B", 40), roster("codex-c", "Codex C", null)] as never;
}

const accountRows = (block: HTMLElement) => [...block.querySelectorAll<HTMLElement>("[data-footer-account]")];
const rowReading = (row: HTMLElement) => ({
  id: row.dataset.footerAccount,
  name: row.querySelector("[data-meter-name]")?.textContent ?? null,
  value: row.querySelector("[data-meter-value]")?.textContent ?? row.querySelector("[data-limits-reason]")?.textContent ?? null,
  active: row.dataset.footerAccountActive === "true",
});

test("the compact footer draws one line for every account of each engine, the active one marked", async () => {
  seedRoster();
  const host = await render("line");
  const claude = accountRows(engineBlock(host, "claude")).map(rowReading);
  const codex = accountRows(engineBlock(host, "codex")).map(rowReading);
  expect(claude).toEqual([
    { id: "claude-a", name: "Claude A", value: "week 90%", active: true },
    { id: "claude-b", name: "Claude B", value: "week 30%", active: false },
  ]);
  expect(codex).toEqual([
    { id: "codex-a", name: "Codex A", value: "week 75%", active: true },
    { id: "codex-b", name: "Codex B", value: "week 60%", active: false },
    // No reading at all: the existing "no data yet" treatment.
    { id: "codex-c", name: "Codex C", value: "no data yet", active: false },
  ]);
  // Claude first, then Codex, as before.
  const order = [...host.querySelectorAll("[data-engine-limits]")].map((block) => block.getAttribute("data-engine-limits"));
  expect(order.slice(0, 2)).toEqual(["claude", "codex"]);
  // Each line with a reading draws the bar of the share it names.
  const bars = accountRows(engineBlock(host, "codex")).map((row) => row.querySelector("[data-meter-bar]")?.getAttribute("data-meter-bar") ?? null);
  expect(bars).toEqual(["75", "60", null]);
});

test("a non-active account line reads its own windows, never the active account's", async () => {
  seedRoster();
  const host = await render("line");
  const row = accountRows(engineBlock(host, "codex"))[1]!;
  expect(row.querySelector("button")?.getAttribute("title")).toContain("Week left 60%");
  expect(row.textContent).not.toContain("75%");
});

test("a line with an old reading dims and carries the amber dot", async () => {
  seedRoster();
  accounts.codex.accounts = [
    roster("codex-a", "Codex A", 25),
    roster("codex-b", "Codex B", 40, { limits: { state: "stale", session: null, weekly: { usedPercent: 40, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 }, checkedAt: new Date((NOW - 3 * 3_600) * 1000).toISOString() } }),
  ] as never;
  const rows = accountRows(engineBlock(await render("line"), "codex"));
  expect(rows[0]!.querySelector("[data-limits-stale-dot]")).toBeNull();
  expect(rows[1]!.querySelector("[data-limits-stale-dot]")?.getAttribute("title")).toContain("as of");
  expect(rows[1]!.className).toContain("opacity-60");
});

test("a click on an account line opens the accounts panel focused on that account", async () => {
  seedRoster();
  const host = await render("line");
  const row = accountRows(engineBlock(host, "codex"))[1]!;
  await act(async () => { row.querySelector<HTMLButtonElement>("button")?.click(); });
  const dialog = host.querySelector('[role="dialog"][aria-label*="Codex"]');
  expect(dialog).not.toBeNull();
  const focused = [...(dialog?.querySelectorAll<HTMLElement>("*") ?? [])].filter((node) => node.classList.contains("ring-accent/50"));
  expect(focused.length).toBe(1);
  expect(focused[0]!.textContent).toContain("Codex B");
});

test("the active line opens the panel as it did, and its reading still opens the burndown chart", async () => {
  seedRoster();
  const host = await render("line");
  const block = engineBlock(host, "codex");
  const active = accountRows(block)[0]!;
  const buttons = active.querySelectorAll("button");
  expect(buttons.length).toBe(2);
  await act(async () => { buttons[0]!.click(); });
  expect(host.querySelector('[role="dialog"][aria-label*="Codex"]')).not.toBeNull();
  expect([...host.querySelectorAll("*")].filter((node) => node.classList.contains("ring-accent/50")).length).toBe(0);
  expect(buttons[1]!.getAttribute("aria-label")).toBe("Open Codex burndown chart");
  // Every other line has the same two controls: its name, and its reading as a chart button.
  expect(accountRows(block).slice(1).every((row) => row.querySelectorAll("button").length === 2)).toBe(true);
});

const chartButton = (row: HTMLElement) => row.querySelector<HTMLButtonElement>("[data-footer-chart]")!;

test("a non-active line opens its own burndown chart from its reading, not the accounts panel", async () => {
  seedRoster();
  const host = await render("line");
  const row = accountRows(engineBlock(host, "codex"))[1]!;
  const trigger = chartButton(row);
  expect(trigger.dataset.footerChart).toBe("codex-b");
  expect(trigger.getAttribute("aria-label")).toBe("Open Codex · Codex B burndown chart");
  expect(trigger.textContent).toContain("week 60%");
  await act(async () => { trigger.click(); });
  await act(async () => { await Promise.resolve(); });
  const dialog = host.querySelector('[role="dialog"][aria-label="Open Codex · Codex B burndown chart"]');
  expect(dialog).not.toBeNull();
  expect(historyUrls).toEqual(["/api/limits/history?engine=codex&account=codex-b"]);
  // The accounts panel stays closed, and the chart draws from the row's own reading while history is unavailable.
  expect(host.querySelector('[role="dialog"][aria-label*="accounts" i]')).toBeNull();
  expect(dialog?.querySelector('svg[role="img"]')).not.toBeNull();
  expect(dialog?.textContent).toContain("60% left");
  // A second tap on the same trigger closes it.
  await act(async () => { trigger.click(); });
  expect(host.querySelector('[role="dialog"][aria-label*="burndown"]')).toBeNull();
});

test("the name of a non-active line still opens the accounts panel focused on that account, with no chart", async () => {
  seedRoster();
  const host = await render("line");
  const row = accountRows(engineBlock(host, "codex"))[1]!;
  await act(async () => { row.querySelector<HTMLButtonElement>("[data-meter-name]")?.closest("button")?.click(); });
  expect(host.querySelector('[role="dialog"][aria-label*="burndown"]')).toBeNull();
  const dialog = host.querySelector('[role="dialog"][aria-label*="Codex"]');
  expect(dialog).not.toBeNull();
  expect(historyUrls).toEqual([]);
});

test("a line with no reading still opens a chart, drawn as an estimate", async () => {
  seedRoster();
  const host = await render("line");
  const row = accountRows(engineBlock(host, "codex"))[2]!;
  expect(rowReading(row).value).toBe("no data yet");
  await act(async () => { chartButton(row).click(); });
  await act(async () => { await Promise.resolve(); });
  const dialog = host.querySelector('[role="dialog"][aria-label="Open Codex · Codex C burndown chart"]');
  expect(dialog?.querySelector('svg[role="img"]')).not.toBeNull();
  expect(dialog?.querySelector("[data-burndown-estimated]")).not.toBeNull();
  expect(dialog?.textContent).not.toContain("No history yet");
});

test("opening another account's chart replaces the first, and the active line charts its own account", async () => {
  seedRoster();
  const host = await render("line");
  const rows = accountRows(engineBlock(host, "codex"));
  await act(async () => { chartButton(rows[1]!).click(); });
  await act(async () => { chartButton(rows[2]!).click(); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelectorAll('[role="dialog"][aria-label*="burndown"]').length).toBe(1);
  expect(host.querySelector('[role="dialog"][aria-label*="Codex C"]')).not.toBeNull();
  await act(async () => { chartButton(rows[0]!).click(); });
  await act(async () => { await Promise.resolve(); });
  expect(host.querySelector('[role="dialog"][aria-label*="Codex A"]')).not.toBeNull();
  expect(historyUrls[historyUrls.length - 1]).toBe("/api/limits/history?engine=codex&account=codex-a");
});

test("an active account without windows still has a chart button", async () => {
  seedRoster();
  accounts.codex.accounts = [roster("codex-a", "Codex A", null), roster("codex-b", "Codex B", 40)] as never;
  limits = { ...limits, codex: null } as LimitsPayload;
  const host = await render("line");
  const active = accountRows(engineBlock(host, "codex"))[0]!;
  expect(active.querySelector("[data-meter-value]")).toBeNull();
  const trigger = chartButton(active);
  expect(trigger.dataset.footerChart).toBe("codex-a");
  expect(trigger.textContent).toBe("no data yet");
  await act(async () => { trigger.click(); });
  expect(host.querySelector('[role="dialog"][aria-label="Open Codex · Codex A burndown chart"]')).not.toBeNull();
});

test("a single account keeps the one line it always had", async () => {
  limits = rosterLimits();
  const block = engineBlock(await render("line"), "codex");
  expect(accountRows(block).length).toBe(1);
  expect(block.querySelectorAll("[data-meter-name]").length).toBe(1);
});

test("Windows + priority stays one account per engine with every window", async () => {
  seedRoster();
  const host = await render("detail");
  for (const engine of ["claude", "codex"] as const) {
    const block = engineBlock(host, engine);
    expect(accountRows(block).length).toBe(1);
    expect(block.querySelectorAll("[data-meter-name]").length).toBe(1);
    expect(block.querySelector("[data-limits-windows]")).not.toBeNull();
  }
  expect(meterLine(engineBlock(host, "codex"))).toMatchObject({ name: "Codex A", value: "week 75%" });
  expect(host.textContent).not.toContain("Codex B");
  expect(host.textContent).not.toContain("Claude B");
});

// ── Every footer line names the weekly window, Claude as Codex ──

/** A Claude reading: `week` and `fiveHour` are the percent left, null for a window the reading lacks. */
const claudeWindows = (week: number | null, fiveHour: number | null) => ({
  session: fiveHour === null ? null : { usedPercent: 100 - fiveHour, resetsAt: NOW + 3_600, windowMinutes: 300 },
  weekly: week === null ? null : { usedPercent: 100 - week, resetsAt: NOW + 4 * 86_400, windowMinutes: 10_080 },
});

function seedClaude(active: { week: number | null; fiveHour: number | null }, other: { week: number | null; fiveHour: number | null }) {
  limits = {
    ...rosterLimits(),
    claude: { ...claudeWindows(active.week, active.fiveHour), plan: "max", capturedAt: NOW },
  };
  accounts.claude.active = "claude-a";
  accounts.claude.accounts = [
    roster("claude-a", "Claude A", null, { limits: { state: "fresh", ...claudeWindows(active.week, active.fiveHour), checkedAt: new Date((NOW - 60) * 1000).toISOString() } }),
    roster("claude-b", "Claude B", null, { limits: { state: "fresh", ...claudeWindows(other.week, other.fiveHour), checkedAt: new Date((NOW - 60) * 1000).toISOString() } }),
  ] as never;
}

const lineText = (row: HTMLElement) => row.textContent ?? "";

for (const density of DENSITIES) test(`a Claude account with both windows names its week, never its tighter 5h window, in the ${density} footer`, async () => {
  // The operator's reading: 77 % of the week left, 36 % of the 5-hour window.
  seedClaude({ week: 77, fiveHour: 36 }, { week: 55, fiveHour: 12 });
  const block = engineBlock(await render(density), "claude");
  const rows = accountRows(block);
  expect(rowReading(rows[0]!)).toMatchObject({ id: "claude-a", value: "week 77%", active: true });
  expect(rows[0]!.querySelector("[data-meter-bar]")?.getAttribute("data-meter-bar")).toBe("77");
  expect(lineText(rows[0]!)).not.toContain("36%");
  // The 5h figure stays where it is named: the tooltip, and the labelled row behind "Windows + priority".
  expect(meterLine(block).windows).toBe("5h left 36% · Week left 77%");
  if (density === "line") {
    expect(rowReading(rows[1]!)).toMatchObject({ id: "claude-b", value: "week 55%", active: false });
    expect(lineText(rows[1]!)).not.toContain("12%");
  } else {
    expect(block.querySelector("[data-limits-windows]")?.textContent).toContain("5h");
    expect(block.querySelector("[data-limits-windows]")?.textContent).toContain("36%");
  }
});

test("a Claude account with only a weekly reading shows that week", async () => {
  seedClaude({ week: 77, fiveHour: null }, { week: 40, fiveHour: null });
  const rows = accountRows(engineBlock(await render("line"), "claude")).map(rowReading);
  expect(rows).toEqual([
    { id: "claude-a", name: "Claude A", value: "week 77%", active: true },
    { id: "claude-b", name: "Claude B", value: "week 40%", active: false },
  ]);
});

test("a Claude account with only a 5-hour reading says it has no weekly data, never the 5h number", async () => {
  seedClaude({ week: null, fiveHour: 36 }, { week: null, fiveHour: 12 });
  const block = engineBlock(await render("line"), "claude");
  const rows = accountRows(block);
  expect(rows.map(rowReading)).toEqual([
    { id: "claude-a", name: "Claude A", value: "no weekly data", active: true },
    { id: "claude-b", name: "Claude B", value: "no weekly data", active: false },
  ]);
  expect(rows.some((row) => row.querySelector("[data-meter-bar]"))).toBe(false);
  expect(lineText(rows[0]!)).not.toContain("36%");
  expect(lineText(rows[1]!)).not.toContain("12%");
  // The active reading still opens the burndown chart, and its tooltip names the 5h window it has.
  const chart = rows[0]!.querySelectorAll("button")[1]!;
  expect(chart.getAttribute("aria-label")).toBe("Open Claude burndown chart");
  expect(chart.getAttribute("title")).toBe("5h left 36%");
});

test("Codex lines are unchanged: each account names its weekly window", async () => {
  seedRoster();
  const rows = accountRows(engineBlock(await render("line"), "codex")).map(rowReading);
  expect(rows).toEqual([
    { id: "codex-a", name: "Codex A", value: "week 75%", active: true },
    { id: "codex-b", name: "Codex B", value: "week 60%", active: false },
    { id: "codex-c", name: "Codex C", value: "no data yet", active: false },
  ]);
});

test("AntigravityFooterRow expires reset-less exhaustion at observedAt + 5h without refresh", async () => {
  const { AntigravityFooterRow } = await import("./AntigravityFooterRow");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const shown = (at: number, reset: number | null) => renderToStaticMarkup(
    <AntigravityFooterRow
      limits={{ session: { usedPercent: 100, observedAt: NOW, resetsAt: reset, windowMinutes: 300 }, weekly: null, plan: null, capturedAt: NOW }}
      limitsAccountId="default"
      now={at}
      density="line"
    />,
  ).includes('data-engine-limits="antigravity"');

  expect(shown(NOW + 17_999, NOW + 18_000)).toBe(true);
  expect(shown(NOW + 18_000, NOW + 18_000)).toBe(false);
  expect(shown(NOW + 18_001, NOW + 18_000)).toBe(false);

  expect(shown(NOW + 17_999, null)).toBe(true);
  expect(shown(NOW + 18_000, null)).toBe(false);
  expect(shown(NOW + 18_001, null)).toBe(false);
});
