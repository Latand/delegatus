import { afterEach, expect, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";

import { createEngineAccountsStore, type AccountRemovalRefusal, type AccountRemovalSummary, type ClaudeLoginView, type EngineAccountsState } from "@/hooks/useEngineAccounts";
import { getLocale, setLocale, translate } from "@/lib/i18n";
import { selectProjectAccount } from "@/lib/accounts/projectSelection";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";

import { AccountsPanel, type ProjectAccountContext } from "./AccountsPanel";
import { SPARKLINE_AREA_OPACITY, SPARKLINE_GUIDE_OPACITY, SPARKLINE_LINE_OPACITY, sparklineGeometry } from "./AccountSparkline";
import { formatCheckedClock, formatQuotaAsOf, formatResetClock } from "./rateLimit";

/** An archive under an invented home, composed so the `~` fold is exercised
    without a home path written out in a published source. */
const archiveUnderHome = (id: string) => ["", "home", "someone", ".config", "agent-log-viewer", "shared", "claude", "retired", id].join("/");
const dom = new Window();
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
});

const login = (over: Partial<ClaudeLoginView> = {}): ClaudeLoginView => ({
  operationId: "op-dom", phase: "awaiting_code", loginUrl: "https://claude.ai/login", acceptsCode: true,
  deadlineAt: "2026-07-10T12:00:00.000Z", result: null, ...over,
});

function state(currentLogin: ClaudeLoginView, over: Partial<EngineAccountsState> = {}): EngineAccountsState {
  return {
    engine: "claude",
    hidden: [],
    accounts: [{ id: "acc", label: "Acc", kind: "managed", authPresent: false, loginPending: true, loginState: "pending", deviceAuth: null, login: currentLogin }],
    active: "acc",
    identityVersion: 0,
    status: "ready",
    notice: null,
    challenge: null,
    mutation: null,
    migration: null,
    autoBalance: null,
    refresh: async () => true,
    add: async () => true,
    retryNotice: async () => true,
    select: async () => true,
    submitLoginCode: async () => true,
    cancelLogin: async () => true,
    retryLogin: async () => true,
    remove: async () => true,
    restore: async () => true,
    cleanupOrphans: async () => true,
    copyTerminalCommand: async () => true,
    refreshLimits: async () => true,
    useResetCredit: async () => true,
    limitsBusy: null,
    limitsVersion: 0,
    removing: null,
    removal: null,
    dismissRemoval: () => {},
    ...over,
  };
}

async function mount(initial: EngineAccountsState, placement: "footer" | "header" = "footer", projectContext?: ProjectAccountContext): Promise<{ host: HTMLDivElement; rerender(next: EngineAccountsState): Promise<void>; unmount(): Promise<void> }> {
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  const render = async (next: EngineAccountsState) => {
    flushSync(() => { root.render(<AccountsPanel state={next} onClose={() => {}} placement={placement} projectContext={projectContext} />); });
    await Promise.resolve();
  };
  await render(initial);
  return {
    host,
    rerender: render,
    unmount: async () => {
      flushSync(() => { root.unmount(); });
      host.remove();
    },
  };
}

const mounted: Array<{ unmount(): Promise<void> }> = [];
afterEach(async () => {
  await Promise.all(mounted.splice(0).map((item) => item.unmount()));
  document.body.replaceChildren();
  setSystemTime();
});

function dispatch(target: EventTarget, event: unknown): boolean {
  return target.dispatchEvent(event as Event);
}

test.each(["en", "uk"] as const)("Claude and Codex account rows show their own session and weekly reset times in %s", async (locale) => {
  const now = 1_800_000_000;
  const previous = getLocale();
  setSystemTime(new Date(now * 1000));
  setLocale(locale);
  try {
    for (const engine of ["claude", "codex"] as const) {
      const sessionReset = now + 3_600;
      const weeklyReset = now + 2 * 86_400;
      const tierReset = now + 3 * 86_400;
      const view = await mount(state(login(), { engine, accounts: [{
        id: "window-fixture", label: "Account A", authPresent: true, authHealth: "authenticated",
        loginPending: false, loginState: "authenticated", deviceAuth: null,
        limits: { freshness: "fresh", checkedAt: new Date(now * 1000).toISOString(),
          session: { usedPercent: 20, resetsAt: sessionReset, windowMinutes: 300 },
          weekly: { usedPercent: 40, resetsAt: weeklyReset, windowMinutes: 10_080 },
          tiers: engine === "claude" ? [{ tier: "opus", usedPercent: 50, resetsAt: tierReset, windowMinutes: 10_080 }] : [] },
      }], active: "window-fixture" }));
      mounted.push(view);
      const block = view.host.querySelector('[data-account-limits="window-fixture"]')!;
      for (const [key, reset] of [["session", sessionReset], ["weekly", weeklyReset], ...(engine === "claude" ? [["tier:opus", tierReset] as const] : [])] as const) {
        expect(block.querySelector(`[data-limit-row="${key}"]`)?.textContent).toContain(formatResetClock(reset, now));
      }
      // The check time and Refresh are in the open row, once.
      openRow(view.host, "window-fixture");
      expect(view.host.textContent).toContain(translate(locale, "accounts.limitsChecked"));
      expect(view.host.querySelectorAll('[data-account-refresh-limits]')).toHaveLength(1);
    }
  } finally { setLocale(previous); }
});

test.each(["en", "uk"] as const)("desktop panel marks and leads with the reset-aware next choice in %s", async (locale) => {
  const previous = getLocale();
  setLocale(locale);
  try {
    const accounts = [
      { id: "a", label: "Account A", authPresent: true, authHealth: "authenticated" as const, loginPending: false, loginState: "authenticated" as const, deviceAuth: null },
      { id: "b", label: "Account B", authPresent: true, authHealth: "authenticated" as const, loginPending: false, loginState: "authenticated" as const, deviceAuth: null },
    ];
    const now = Date.parse("2026-09-01T00:00:00.000Z");
    const observation = (accountId: string, usedPercent: number, resetDays: number): DurableQuotaObservation => ({
      engine: "claude", accountId, authenticated: true,
      authCheckedAt: new Date(now - 60_000).toISOString(), observedAt: new Date(now - 60_000).toISOString(),
      provenance: { source: "live", reason: null, staleSince: null }, bootId: "panel-reset-choice",
      limits: {
        session: { usedPercent, resetsAt: now / 1000 + resetDays * 86_400 },
        weekly: { usedPercent, resetsAt: now / 1000 + resetDays * 86_400 },
        plan: "max", capturedAt: now / 1000 - 60,
      },
    });
    const selected = selectProjectAccount({
      project: "project-fixture", engine: "claude",
      accounts: [{ id: "a", authPresent: true }, { id: "b", authPresent: true }],
      observations: [observation("a", 10, 2), observation("b", 50, 1)],
      bindings: [], preferredId: "a", model: "sonnet", now,
    });
    expect(selected).toEqual({ kind: "available", accountId: "b" });
    const selectedId = selected.kind === "available" ? selected.accountId : null;
    const projectContext: ProjectAccountContext = { project: "project-fixture", nextChosenAccountId: selectedId, restricted: false, allowed: [], carrying: [], outsidePool: [] };
    const view = await mount(state(login(), { accounts, active: "a" }), "footer", projectContext);
    mounted.push(view);
    const rows = [...view.host.querySelectorAll("[data-account-row]")];
    expect(rows.map((row) => row.getAttribute("data-account-row"))).toEqual(["b", "a"]);
    expect(rows[0]?.getAttribute("data-account-next-chosen")).toBe("true");
    // The note is the status popover's: a press or focus on the dot opens it.
    flushSync(() => { (rows[0]?.querySelector("[data-account-status]") as HTMLButtonElement).click(); });
    expect(document.body.querySelector('[data-account-status-popover="b"]')?.textContent).toContain(translate(locale, "accounts.nextForUnpinned"));
    expect(rows[1]?.querySelector("[data-account-toggle]")?.getAttribute("aria-current")).toBe("true");
  } finally { setLocale(previous); }
});

test("provider account controls render on the account row without exposing its token", async () => {
  const view = await mount(state(login(), {
    accounts: [{ id: "provider", label: "Provider", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null, provider: { baseUrl: "https://example.invalid/anthropic", model: "large", smallFastModel: "small" } }],
    active: "provider",
  }));
  mounted.push(view);
  expect(view.host.textContent).toContain("Provider limits unknown");
  expect(view.host.textContent).not.toContain("Authorization code");
  expect(view.host.querySelector('[data-claude-provider-editor="provider"]')).toBeNull();
  openRow(view.host, "provider");
  flushSync(() => dispatch(view.host.querySelector('[data-account-provider-edit="provider"]')!, new dom.MouseEvent("click", { bubbles: true })));
  const editor = view.host.querySelector('[data-claude-provider-editor="provider"]') as HTMLElement;
  expect(editor).not.toBeNull();
  expect((editor.querySelector('input[aria-label="Provider token"]') as HTMLInputElement).type).toBe("password");
  expect((editor.querySelector('input[aria-label="Default model ID"]') as HTMLInputElement).value).toBe("large");
  expect(editor.innerHTML).not.toContain("local-provider-fixture-token");
});

test("desktop provider credential damage shows repair without OAuth sign-in", async () => {
  const provider = { baseUrl: "https://example.invalid/anthropic", model: "large", smallFastModel: null };
  const view = await mount(state(login(), { accounts: [{ id: "provider", label: "Provider", kind: "managed",
    authPresent: false, authHealth: "error", loginPending: false, loginState: "idle", deviceAuth: null,
    login: null, provider }], active: "provider" }));
  mounted.push(view);
  const row = view.host.querySelector('[data-account-row="provider"]') as HTMLElement;
  expect(row.querySelector("[data-account-status]")?.getAttribute("aria-label")).toBe("Provider: Provider credential error");
  // The problem is words on the closed row, not only a coloured dot.
  expect(row.querySelector("[data-account-note='credential']")?.textContent).toBe("Provider credential error");
  openRow(view.host, "provider");
  expect(row.textContent).toContain("Edit provider");
  expect(row.textContent).not.toContain("Needs sign-in");
  expect(row.textContent).not.toContain("Not logged in");
  // Repair is the provider form; there is no OAuth sign-in and nothing to make default.
  expect(row.querySelector("[data-account-signin-start]")).toBeNull();
  expect(row.querySelector("[data-account-make-default]")).toBeNull();
  expect(row.querySelector("[data-account-default-mark]")).toBeNull();
  await view.rerender(state(login(), { accounts: [{ id: "provider", label: "Provider", kind: "managed",
    authPresent: true, authHealth: "unknown", loginPending: false, loginState: "authenticated", deviceAuth: null,
    login: null, provider }], active: "provider" }));
  expect(row.querySelector("[data-account-default-mark]")).not.toBeNull();
});

test("keyboard Submit code restores focus to the Claude sign-in row after it enters verifying", async () => {
  let submitted: { operationId: string; code: string } | null = null;
  const initial = state(login(), {
    submitLoginCode: async (operationId, code) => {
      submitted = { operationId, code };
      return true;
    },
  });
  const view = await mount(initial);
  mounted.push(view);
  const input = view.host.querySelector('input[aria-label="Authorization code"]') as HTMLInputElement;
  const form = input.form!;

  flushSync(() => {
    input.focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, "browser-code");
    dispatch(input, new dom.Event("input", { bubbles: true }));
    dispatch(input, new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    dispatch(form, new dom.Event("submit", { bubbles: true, cancelable: true }));
  });
  await Promise.resolve();
  expect(submitted).not.toBeNull();
  expect(submitted as unknown as { operationId: string; code: string }).toEqual({ operationId: "op-dom", code: "browser-code" });

  await view.rerender(state(login({ phase: "verifying", loginUrl: null, acceptsCode: false }), { submitLoginCode: initial.submitLoginCode }));
  expect(document.activeElement).toBe(view.host.querySelector('[role="group"]'));
});

const managedAcc = { id: "acc", label: "Acc", kind: "managed" as const, authPresent: true, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null };
/** A note starts a line: the reading's age is capitalised there. */
const asOfNote = (observedAt: number) => { const text = formatQuotaAsOf(observedAt)!; return text.charAt(0).toUpperCase() + text.slice(1); };
const buttonNamed = (host: HTMLElement, text: string) => [...host.querySelectorAll("button")].find((button) => button.textContent === text);
/** A press on a row's name opens it in place. */
const openRow = (host: HTMLElement, id: string) => flushSync(() => { host.querySelector<HTMLButtonElement>(`[data-account-toggle="${id}"]`)!.click(); });

test("removing a managed account arms on the first click and only removes on an explicit confirm", async () => {
  let removed: string | null = null;
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [managedAcc],
    remove: async (id) => { removed = id; return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  openRow(view.host, "acc");
  flushSync(() => { buttonNamed(view.host, "Remove")!.click(); });
  expect(removed).toBeNull();
  const armed = view.host.querySelector('[data-account-remove-armed="acc"]')!;
  expect(armed.textContent).toContain("Remove Acc? Its files move to the shared archive and past conversations stay readable.");
  // The armed line replaces the action line: the confirm is focused.
  expect(document.activeElement).toBe(buttonNamed(armed as HTMLElement, "Remove")!);

  flushSync(() => { buttonNamed(armed as HTMLElement, "Remove")!.click(); });
  expect(removed as unknown as string).toBe("acc");
});

test("canceling an armed removal backs out without removing the account", async () => {
  let removed: string | null = null;
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [managedAcc],
    remove: async (id) => { removed = id; return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  openRow(view.host, "acc");
  flushSync(() => { buttonNamed(view.host, "Remove")!.click(); });
  flushSync(() => { buttonNamed(view.host, "Cancel")!.click(); });

  expect(removed).toBeNull();
  expect(view.host.querySelector("[data-account-remove-armed]")).toBeNull();
  expect(buttonNamed(view.host, "Remove")).toBeDefined();
});

test("Escape disarms an armed removal without closing the panel, and the arm times out after ten seconds", async () => {
  let closed = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  const initial = state(login({ phase: "authenticated" }), { accounts: [managedAcc] });
  flushSync(() => { root.render(<AccountsPanel state={initial} onClose={() => { closed += 1; }} />); });
  mounted.push({ unmount: async () => { flushSync(() => { root.unmount(); }); host.remove(); } });

  openRow(host, "acc");
  flushSync(() => { buttonNamed(host, "Remove")!.click(); });
  const confirm = buttonNamed(host.querySelector("[data-account-remove-armed]") as HTMLElement, "Remove")!;
  flushSync(() => { dispatch(confirm, new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(host.querySelector("[data-account-remove-armed]")).toBeNull();
  expect(closed).toBe(0);

  const timers: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms === 10_000) { timers.push(callback); return 0 as unknown as ReturnType<typeof setTimeout>; }
    return realSetTimeout(callback, ms);
  }) as typeof setTimeout;
  try {
    flushSync(() => { buttonNamed(host, "Remove")!.click(); });
    expect(host.querySelector("[data-account-remove-armed]")).not.toBeNull();
    expect(timers).toHaveLength(1);
    flushSync(() => { timers[0]!(); });
    expect(host.querySelector("[data-account-remove-armed]")).toBeNull();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
});

test("a removal in flight dims its row and says Removing…", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc], mutation: "remove", removing: "acc" }));
  mounted.push(view);
  const row = view.host.querySelector('[data-account-row="acc"]')!;
  expect(row.getAttribute("aria-busy")).toBe("true");
  expect(row.className).toContain("opacity-60");
  openRow(view.host, "acc");
  expect(row.textContent).toContain("Removing…");
  expect(buttonNamed(view.host, "Remove")).toBeUndefined();
});

const REFUSALS: Array<[AccountRemovalRefusal, string]> = [
  [{ accountId: "acc", label: "Acc", reasons: ["live_sessions"] }, "An agent is still running on Acc."],
  [{ accountId: "acc", label: "Acc", reasons: ["login_pending"] }, "A sign-in for Acc is still open."],
  [{ accountId: "acc", label: "Acc", reasons: ["queued_pin"] }, "A queued launch is pinned to Acc"],
  [{ accountId: "acc", label: "Acc", reasons: ["current_conversations"] }, "A conversation on Acc is still in flight"],
  [{ accountId: "acc", label: "Acc", reasons: ["unsafe_home"] }, "The folder of Acc failed a safety check"],
  [{ accountId: "acc", label: "Acc", reasons: ["archive_unavailable"], archive: archiveUnderHome("acc") }, "Move it away, then remove the account."],
  [{ accountId: "acc", label: "Acc", reasons: ["accounts_locked"] }, "The accounts registry needs repair"],
  [{ accountId: "acc", label: "Acc", reasons: ["unknown_account"] }, "Acc is no longer in the list."],
  [{ accountId: "acc", label: "Acc", reasons: ["removal_failed"], errno: "EACCES" }, "Removing Acc failed at a file step (EACCES)."],
  [{ accountId: "acc", label: "Acc", reasons: ["no_answer"] }, "Delegatus did not answer."],
];

test("each refusal renders its own message inside the refused row, unclamped", async () => {
  for (const [refusal, text] of REFUSALS) {
    const other = { ...managedAcc, id: "other", label: "Other" };
    const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc, other], removal: { kind: "refused", refusal } }));
    const block = view.host.querySelector('[data-account-row="acc"] [data-account-refusal="acc"]');
    expect(block?.textContent, refusal.reasons[0]).toContain(text);
    expect(view.host.querySelector('[data-account-row="other"] [data-account-refusal]')).toBeNull();
    expect(block!.innerHTML).not.toContain("line-clamp");
    await view.unmount();
  }
});

test("a refusal names the archive path with its account id kept, and its actions reach the store", async () => {
  let dismissed = 0;
  let retried: string | null = null;
  let refreshed = 0;
  const archive = archiveUnderHome("acc");
  const view = await mount(state(login({ phase: "authenticated" }), {
    accounts: [managedAcc],
    removal: { kind: "refused", refusal: { accountId: "acc", label: "Acc", reasons: ["archive_unavailable"], archive } },
    dismissRemoval: () => { dismissed += 1; },
  }));
  mounted.push(view);
  expect(view.host.querySelector("[data-archive-path-id]")?.textContent).toBe("acc");
  expect(view.host.querySelector(`[data-archive-path="${archive}"]`)?.textContent).toContain("~/.config/");
  flushSync(() => { (view.host.querySelector('button[aria-label="Close this message"]') as HTMLButtonElement).click(); });
  expect(dismissed).toBeGreaterThanOrEqual(1);

  await view.rerender(state(login({ phase: "authenticated" }), {
    accounts: [managedAcc],
    removal: { kind: "refused", refusal: { accountId: "acc", label: "Acc", reasons: ["removal_failed"] } },
    remove: async (id) => { retried = id; return true; },
  }));
  expect(view.host.textContent).toContain("Removing Acc failed. The account was put back as it was.");
  flushSync(() => { buttonNamed(view.host.querySelector("[data-account-refusal]") as HTMLElement, "Try again")!.click(); });
  expect(retried as unknown as string).toBe("acc");

  await view.rerender(state(login({ phase: "authenticated" }), {
    accounts: [managedAcc],
    removal: { kind: "refused", refusal: { accountId: "acc", label: "Acc", reasons: ["no_answer"] } },
    refresh: async () => { refreshed += 1; return true; },
  }));
  flushSync(() => { buttonNamed(view.host.querySelector("[data-account-refusal]") as HTMLElement, "Refresh")!.click(); });
  expect(refreshed).toBe(1);
});

test("each new refusal scrolls its whole block into view inside the list", async () => {
  const proto = dom.HTMLElement.prototype as unknown as { scrollIntoView?: (options?: ScrollIntoViewOptions) => void };
  const original = proto.scrollIntoView;
  const calls: Array<{ refusal: string | null; options?: ScrollIntoViewOptions }> = [];
  proto.scrollIntoView = function (this: HTMLElement, options?: ScrollIntoViewOptions) {
    calls.push({ refusal: this.getAttribute("data-account-refusal"), options });
  };
  try {
    const other = { ...managedAcc, id: "other", label: "Other" };
    const refused = (reasons: AccountRemovalRefusal["reasons"]) => state(login({ phase: "authenticated" }), {
      accounts: [managedAcc, other],
      removal: { kind: "refused", refusal: { accountId: "other", label: "Other", reasons } },
    });
    const view = await mount(refused(["live_sessions"]));
    mounted.push(view);
    expect(calls).toEqual([{ refusal: "other", options: { block: "nearest", inline: "nearest" } }]);
    await view.rerender(refused(["removal_failed"]));
    expect(calls.map((call) => call.refusal)).toEqual(["other", "other"]);
  } finally {
    proto.scrollIntoView = original;
  }
});

test("a refusal whose row left the list shows in the footer slot", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), {
    accounts: [],
    removal: { kind: "refused", refusal: { accountId: "gone", label: "Gone", reasons: ["unknown_account"] } },
  }));
  mounted.push(view);
  expect(view.host.querySelector('[data-account-refusal="gone"]')?.textContent).toContain("Gone is no longer in the list.");
});

const SUMMARY: AccountRemovalSummary = {
  accountId: "acc", label: "Account B",
  archive: archiveUnderHome("claude-b"),
  files: 1284, bytes: 2_100_000_000, conversations: 37, pins: 2, deliveries: 1, migrations: 1,
  credential: "clean", bindings: 0, hiddenHome: null,
};

test("the summary renders after the row is gone, with every counted line, and no Force remove anywhere", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [], removal: { kind: "removed", summary: SUMMARY } }));
  mounted.push(view);
  const card = view.host.querySelector('[data-account-removal-card="removed"]')!;
  const text = card.textContent!;
  expect(text).toContain("Account B removed");
  expect(text).toContain("Past conversations stay readable.");
  expect(text).toContain("1,284 files · 2.1 GB");
  expect(card.querySelector("[data-archive-path-id]")?.textContent).toBe("claude-b");
  expect(text).toContain("37 now read from the archive");
  expect(text).toContain("Pins cleared2");
  expect(text).toContain("1 undelivered message dropped");
  expect(text).toContain("1 settled");
  expect(view.host.textContent).not.toContain("Force remove");
  expect(view.host.textContent).toContain("Clean up leftovers");
});

test("a clean removal is three quiet lines; a sign-in file left behind adds the clean-up line", async () => {
  let cleaned = 0;
  const clean = { ...SUMMARY, conversations: 0, pins: 0, deliveries: 0, migrations: 0, files: 3, bytes: 812_000 };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [], removal: { kind: "removed", summary: clean } }));
  mounted.push(view);
  const card = () => view.host.querySelector('[data-account-removal-card="removed"]')!;
  expect(card().querySelectorAll("dt")).toHaveLength(2);
  expect(card().textContent).toContain("3 files · 812 KB");
  expect(card().querySelector("[data-account-removal-credential]")).toBeNull();

  await view.rerender(state(login({ phase: "authenticated" }), {
    accounts: [],
    removal: { kind: "removed", summary: { ...clean, credential: "pending" } },
    cleanupOrphans: async () => { cleaned += 1; return true; },
  }));
  expect(card().querySelector('[data-account-removal-credential="pending"]')?.textContent).toContain("The sign-in file could not be deleted from the archive.");
  flushSync(() => { buttonNamed(view.host, "Finish clean-up")!.click(); });
  expect(cleaned).toBe(1);

  await view.rerender(state(login({ phase: "authenticated" }), { accounts: [], removal: { kind: "removed", summary: { ...clean, credential: "deleted" } } }));
  expect(card().querySelector('[data-account-removal-credential="deleted"]')?.textContent).toBe("Sign-in file deleted.");
});

test("the clean-up result lists what it deleted, archived and left, at most five names", async () => {
  const unresolved = ["a.lock", "b", "c", "d", "e", "f", "g"];
  const view = await mount(state(login({ phase: "authenticated" }), {
    removal: { kind: "cleanup", report: { removed: ["x", "y", "z"], archived: [{ id: "old", files: 412, bytes: 96_000_000 }, { id: "older", files: 0, bytes: 0 }], unresolved } },
  }));
  mounted.push(view);
  const text = view.host.querySelector('[data-account-removal-card="cleanup"]')!.textContent!;
  expect(text).toContain("Some leftovers need a look");
  expect(text).toContain("3 empty folders");
  expect(text).toContain("2 retired accounts · 412 files · 96.0 MB");
  expect(text).toContain("a.lock");
  expect(text).toContain("e");
  expect(text).not.toContain("f+");
  expect(text).toContain("+2 more");

  await view.rerender(state(login({ phase: "authenticated" }), { removal: { kind: "cleanup", report: { removed: [], archived: [], unresolved: [] } } }));
  expect(view.host.textContent).toContain("Nothing to clean up");
});

test("closing the panel closes the removal answer", async () => {
  let dismissed = 0;
  const view = await mount(state(login({ phase: "authenticated" }), { removal: { kind: "removed", summary: SUMMARY }, dismissRemoval: () => { dismissed += 1; } }));
  await view.unmount();
  expect(dismissed).toBe(1);
});

test("clicking Retry on an erroring legacy Main starts an in-place login recovery (issue #470)", async () => {
  let retried: string | null = null;
  const initial = state(login(), {
    accounts: [{ id: "default", label: "Main", kind: "legacy", authPresent: true, authHealth: "error", loginPending: false, loginState: "authenticated", deviceAuth: null, login: null }],
    active: "default",
    retryLogin: async (id) => { retried = id; return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  const retry = [...view.host.querySelectorAll("button")].find((button) => button.textContent === "Retry")!;

  flushSync(() => { retry.click(); });
  await Promise.resolve();
  expect(retried as unknown as string).toBe("default");
});

test("clicking Sign in on a signed-out legacy Main starts an in-place login recovery (issue #470)", async () => {
  let retried: string | null = null;
  const initial = state(login(), {
    accounts: [{ id: "default", label: "Main", kind: "legacy", authPresent: false, authHealth: "signed_out", loginPending: false, loginState: "idle", deviceAuth: null, login: null }],
    active: "",
    retryLogin: async (id) => { retried = id; return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  const signIn = [...view.host.querySelectorAll("button")].find((button) => button.textContent === "Sign in")!;

  flushSync(() => { signIn.click(); });
  await Promise.resolve();
  expect(retried as unknown as string).toBe("default");
});

test("signed-out and pending account rows offer no Make default", async () => {
  const initial = state(login(), {
    accounts: [
      { id: "signed-out", label: "Signed out", kind: "managed", authPresent: false, loginPending: false, loginState: "idle", deviceAuth: null, login: null },
      { id: "pending", label: "Pending", kind: "managed", authPresent: false, loginPending: true, loginState: "pending", deviceAuth: null, login: login() },
    ],
    active: "",
  });
  const view = await mount(initial);
  mounted.push(view);
  openRow(view.host, "signed-out");
  openRow(view.host, "pending");
  expect(view.host.querySelector("[data-account-make-default]")).toBeNull();
  expect(view.host.querySelector('[data-account-toggle="signed-out"]')?.hasAttribute("disabled")).toBe(false);
});

test("a press on a row opens it and selects nothing; Make default selects, and the row leads with focus on its toggle", async () => {
  const selected: string[] = [];
  const accounts = [
    { id: "main", label: "Main", kind: "legacy" as const, authPresent: true, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null },
    { id: "work", label: "Work", kind: "managed" as const, authPresent: true, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null },
  ];
  const select = async (id: string) => { selected.push(id); return true; };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts, active: "main", select }));
  mounted.push(view);
  const work = () => view.host.querySelector<HTMLButtonElement>('[data-account-toggle="work"]')!;

  expect(work().getAttribute("aria-expanded")).toBe("false");
  flushSync(() => { work().click(); });
  await Promise.resolve();
  expect(work().getAttribute("aria-expanded")).toBe("true");
  expect(selected).toEqual([]);
  expect(view.host.querySelector('[data-account-toggle="main"]')?.getAttribute("aria-current")).toBe("true");

  // Opening another row closes this one.
  openRow(view.host, "main");
  expect(work().getAttribute("aria-expanded")).toBe("false");
  expect(view.host.querySelector('[data-account-toggle="main"]')?.getAttribute("aria-expanded")).toBe("true");
  expect(view.host.querySelector('[data-account-make-default="main"]')).toBeNull();
  openRow(view.host, "work");

  const make = view.host.querySelector<HTMLButtonElement>('[data-account-make-default="work"]')!;
  expect(make.getAttribute("aria-label")).toBe("Make Work the default account");
  flushSync(() => { make.click(); });
  await Promise.resolve();
  expect(selected).toEqual(["work"]);
  expect(view.host.textContent).not.toContain("Migrate all");

  // The store answers: Work is the default, leads the list, and focus is on its toggle.
  await view.rerender(state(login({ phase: "authenticated" }), { accounts, active: "work", select }));
  expect([...view.host.querySelectorAll("[data-account-row]")].map((row) => row.getAttribute("data-account-row"))).toEqual(["work", "main"]);
  expect(work().getAttribute("aria-current")).toBe("true");
  expect(document.activeElement).toBe(work());
  expect(view.host.querySelector('[data-account-make-default="work"]')).toBeNull();
});

test("the chevron is not a second keyboard stop, and the dot, toggle and default control are separately named", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), {
    accounts: [
      { id: "main", label: "Main", kind: "legacy", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null, login: null },
      { id: "work", label: "Work", kind: "managed", authPresent: true, authHealth: "authenticated", loginPending: false, loginState: "authenticated", deviceAuth: null, login: null },
    ],
    active: "main",
  }));
  mounted.push(view);
  openRow(view.host, "work");
  const row = view.host.querySelector('[data-account-row="work"]')!;
  const chevron = row.querySelector<HTMLButtonElement>("[data-account-chevron]")!;
  expect(chevron.tabIndex).toBe(-1);
  expect(chevron.getAttribute("aria-hidden")).toBe("true");
  expect(row.querySelector("[data-account-status]")?.getAttribute("aria-label")).toBe("Work: Authenticated");
  expect(row.querySelector("[data-account-toggle]")?.textContent).toBe("Work");
  expect(row.querySelector("[data-account-make-default]")?.textContent).toBe("Make default");
  // The chevron still opens and closes the row for a pointer.
  flushSync(() => { chevron.click(); });
  expect(row.querySelector("[data-account-toggle]")?.getAttribute("aria-expanded")).toBe("false");
});

test("a switch mutation renders a clear live operation status", async () => {
  const initial = state(login({ phase: "authenticated" }), {
    mutation: "switch",
  });
  const view = await mount(initial);
  mounted.push(view);
  expect(view.host.querySelector('[role="dialog"]')?.getAttribute("aria-busy")).toBe("true");
  expect(view.host.textContent).toContain("Switching the account for future launches…");
});

test("keyboard Cancel restores focus to the Claude sign-in row after it enters canceling", async () => {
  let canceled: string | null = null;
  const initial = state(login(), {
    cancelLogin: async (operationId) => {
      canceled = operationId;
      return true;
    },
  });
  const view = await mount(initial);
  mounted.push(view);
  const cancel = [...view.host.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;

  flushSync(() => {
    cancel.focus();
    dispatch(cancel, new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    cancel.click();
  });
  await Promise.resolve();
  expect(canceled).not.toBeNull();
  expect(canceled as unknown as string).toBe("op-dom");

  await view.rerender(state(login({ phase: "canceling", loginUrl: null, acceptsCode: false }), { cancelLogin: initial.cancelLogin }));
  expect(document.activeElement).toBe(view.host.querySelector('[role="group"]'));
});

test("each authenticated account row exposes a one-click tmux agent launch", async () => {
  let opened: string | null = null;
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{ id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null }],
    copyTerminalCommand: async (id) => { opened = id; return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  openRow(view.host, "acc");
  const launch = view.host.querySelector<HTMLButtonElement>('button[aria-label="Copy the agent command for Acc"]')!;
  expect(launch).not.toBeNull();
  expect(launch.disabled).toBe(false);

  flushSync(() => { launch.click(); });
  await Promise.resolve();
  expect(opened as unknown as string).toBe("acc");
});

test("the tmux launch stands down for signed-out and pending accounts", async () => {
  const initial = state(login(), {
    accounts: [
      { id: "out", label: "Out", kind: "managed", authPresent: false, authHealth: "signed_out", loginPending: false, loginState: "idle", deviceAuth: null, login: null },
      { id: "pending", label: "Pending", kind: "managed", authPresent: true, loginPending: true, loginState: "pending", deviceAuth: null, login: null },
    ],
  });
  const view = await mount(initial);
  mounted.push(view);
  openRow(view.host, "out");
  openRow(view.host, "pending");
  expect(view.host.querySelector('button[aria-label="Copy the agent command for Out"]')).toBeNull();
  expect(view.host.querySelector('button[aria-label="Copy the agent command for Pending"]')).toBeNull();
});

test("a switch-failure notice shows the server's real error text beside Retry", async () => {
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{ id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null }],
    notice: { kind: "error", operation: "switch", messageKey: "accounts.switchFailed", detail: "RegistryParityError: snapshots differ", action: { type: "retry", kind: "switch", accountId: "acc" } },
  });
  const view = await mount(initial);
  mounted.push(view);
  expect(view.host.textContent).toContain("Could not switch account — RegistryParityError: snapshots differ");
  expect([...view.host.querySelectorAll("button")].some((button) => button.textContent === "Retry")).toBe(true);
});

test("quota windows render as labeled meters with remaining capacity", async () => {
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{
      id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
      limits: { freshness: "fresh", session: { usedPercent: 33, resetsAt: null, windowMinutes: 300 }, weekly: { usedPercent: 80, resetsAt: null, windowMinutes: 10_080 } },
    }],
  });
  const view = await mount(initial);
  mounted.push(view);
  const detail = view.host.querySelector('[aria-label="Quota windows for Acc"]')!;
  expect(detail.textContent).toContain("5h");
  expect(detail.textContent).toContain("Week");
  expect(detail.textContent).toContain("67%");
  expect(detail.textContent).toContain("20%");
  // Each percentage once: no summary figure repeats a window's.
  expect(view.host.querySelector('[data-account-row="acc"]')!.textContent!.match(/20%/g)).toHaveLength(1);
  expect(view.host.querySelector('[data-account-row="acc"]')!.textContent).not.toContain("54%");
});

test("an aged account quota snapshot renders a visible as-of hint", async () => {
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{
      id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
      limits: {
        freshness: "fresh",
        session: null,
        weekly: { usedPercent: 80, resetsAt: null, windowMinutes: 10_080 },
        checkedAt: "2020-01-01T09:00:00.000Z",
      },
    }],
  });
  const view = await mount(initial);
  mounted.push(view);

  expect(view.host.querySelector('[data-account-row="acc"]')?.textContent).toContain("As of");
});

test("a header-opened panel ages quota hints and reset ETAs while it remains mounted", async () => {
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  let tick: (() => void) | null = null;
  let view: Awaited<ReturnType<typeof mount>> | null = null;
  // @ts-expect-error deterministic interval test double
  globalThis.setInterval = (fn: () => void) => {
    tick = fn;
    return 1;
  };
  globalThis.clearInterval = () => {};
  try {
    const now = Date.parse("2026-08-15T09:00:00.000Z") / 1000;
    const observedAt = now - 19 * 60;
    const resetsAt = now + 5_401;
    setSystemTime(new Date(now * 1000));
    view = await mount(state(login({ phase: "authenticated" }), {
      accounts: [{
        id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
        limits: {
          freshness: "fresh",
          session: null,
          weekly: { usedPercent: 80, resetsAt, windowMinutes: 10_080, observedAt },
          checkedAt: new Date(observedAt * 1000).toISOString(),
        },
      }],
    }), "header");
    const detail = () => view!.host.querySelector('[data-account-row="acc"]')!;

    expect(detail().textContent).not.toContain("As of");
    expect(detail().textContent).toContain(formatResetClock(resetsAt, now));

    setSystemTime(new Date((now + 2 * 60) * 1000));
    flushSync(() => tick!());

    expect(detail().textContent).toContain(asOfNote(observedAt));
    expect(detail().textContent).toContain(formatResetClock(resetsAt, now + 2 * 60));
  } finally {
    await view?.unmount();
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
});

test("stale windows read once: the row names the oldest reading, not one hint per window", async () => {
  const sessionObservedAt = Date.parse("2020-01-01T09:00:00.000Z") / 1000;
  const weeklyObservedAt = Date.parse("2020-01-01T09:10:00.000Z") / 1000;
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{
      id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
      limits: {
        freshness: "fresh",
        session: { usedPercent: 33, resetsAt: null, windowMinutes: 300, observedAt: sessionObservedAt },
        weekly: { usedPercent: 80, resetsAt: null, windowMinutes: 10_080, observedAt: weeklyObservedAt },
        checkedAt: "2020-01-01T09:20:00.000Z",
      },
    }],
  });
  const view = await mount(initial);
  mounted.push(view);
  const row = view.host.querySelector('[data-account-row="acc"]')!;

  expect(row.textContent).toContain(asOfNote(sessionObservedAt));
  expect(row.textContent).not.toContain(asOfNote(weeklyObservedAt));
  expect(row.textContent?.match(/As of/g)).toHaveLength(1);
});

test("stale quota windows without timestamps retain a visible last-known label", async () => {
  const initial = state(login({ phase: "authenticated" }), {
    accounts: [{
      id: "acc", label: "Acc", kind: "managed", authPresent: true, loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
      limits: {
        freshness: "stale",
        session: { usedPercent: 33, resetsAt: null, windowMinutes: 300 },
        weekly: { usedPercent: 80, resetsAt: null, windowMinutes: 10_080 },
        checkedAt: null,
      },
    }],
  });
  const view = await mount(initial);
  mounted.push(view);

  expect(view.host.querySelector('[data-account-row="acc"]')?.textContent).toContain("Last known values");
});

// ── Issues #1418 / #1373 — Refresh fires on click; a reset arms a confirmation first ─────

const codexCard = (over: Record<string, unknown> = {}) => ({
  id: "account-a", label: "Account A", kind: "managed" as const, authPresent: true, authHealth: "authenticated" as const, plan: "pro",
  loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null,
  limits: { freshness: "fresh" as const, session: null, weekly: { usedPercent: 100, resetsAt: Math.floor(Date.now() / 1000) + 5 * 86_400, windowMinutes: 10_080 }, checkedAt: new Date(Date.now() - 60_000).toISOString() },
  resetCredits: { availableCount: 1, expiresAt: null },
  ...over,
});

test("Refresh re-reads that account's limits on click, with no confirmation step (#1418)", async () => {
  const refreshed: string[] = [];
  const view = await mount(state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard()],
    refreshLimits: async (id) => { refreshed.push(id); return true; },
  }));
  mounted.push(view);
  openRow(view.host, "account-a");
  const refresh = view.host.querySelector<HTMLButtonElement>('button[data-account-refresh-limits="account-a"]')!;
  expect(refresh.disabled).toBeFalse();
  flushSync(() => { refresh.click(); });
  await Promise.resolve();
  expect(refreshed).toEqual(["account-a"]);
  expect(view.host.textContent).not.toContain("Confirm");
});

const resetCard = async (calls: string[], over: Record<string, unknown> = {}) => {
  const view = await mount(state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard(over)],
    useResetCredit: async (id) => { calls.push(id); return true; },
  }));
  mounted.push(view);
  return view;
};
const useButton = (host: HTMLElement) => host.querySelector<HTMLButtonElement>('button[data-account-use-reset="account-a"]')!;
const armedLine = (host: HTMLElement) => host.querySelector<HTMLElement>('[data-account-reset-armed="account-a"]');

test("Use one reset arms a confirmation on the first press and spends nothing until the explicit confirm (#1373)", async () => {
  const redeemed: string[] = [];
  const initial = state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard()],
    useResetCredit: async (id) => { redeemed.push(id); return true; },
  });
  const view = await mount(initial);
  mounted.push(view);
  const block = () => view.host.querySelector('[data-account-row="account-a"]')!;
  expect(block().textContent).toContain("0%");
  expect(block().textContent).toContain("1 reset available");
  expect(useButton(view.host).disabled).toBeFalse();
  flushSync(() => { useButton(view.host).click(); });
  await Promise.resolve();
  expect(redeemed).toEqual([]);
  const armed = armedLine(view.host)!;
  expect(armed.textContent).toContain("One reset is spent for this account and cannot be taken back.");
  // The armed line replaces the reset line, and the confirm takes focus.
  expect(useButton(view.host)).toBeNull();
  const confirm = view.host.querySelector<HTMLButtonElement>('[data-account-reset-confirm="account-a"]')!;
  expect(confirm.textContent).toBe("Use one reset");
  expect(document.activeElement).toBe(confirm);

  flushSync(() => { confirm.click(); });
  await Promise.resolve();
  expect(redeemed).toEqual(["account-a"]);
  expect(armedLine(view.host)).toBeNull();
  expect(useButton(view.host)).not.toBeNull();

  // The store answers with the new window: zero used, a later reset, no credit left.
  const later = Math.floor(Date.now() / 1000) + 7 * 86_400;
  await view.rerender(state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard({
      limits: { freshness: "fresh", session: null, weekly: { usedPercent: 0, resetsAt: later, windowMinutes: 10_080 }, checkedAt: new Date().toISOString() },
      resetCredits: { availableCount: 0, expiresAt: null },
    })],
    useResetCredit: initial.useResetCredit,
  }));
  expect(block().textContent).toContain("100%");
  expect(block().textContent).not.toContain("rate-limited");
  // With no reset left the line is gone from the row; the open row says so.
  expect(view.host.querySelector('button[data-account-use-reset="account-a"]')).toBeNull();
  openRow(view.host, "account-a");
  expect(block().textContent).toContain("No resets available");
});

test("Cancel on an armed reset spends nothing and puts the Use one reset line back", async () => {
  const redeemed: string[] = [];
  const view = await resetCard(redeemed);
  flushSync(() => { useButton(view.host).click(); });
  flushSync(() => { buttonNamed(armedLine(view.host)!, "Cancel")!.click(); });
  await Promise.resolve();
  expect(redeemed).toEqual([]);
  expect(armedLine(view.host)).toBeNull();
  expect(useButton(view.host)).not.toBeNull();
});

test("Escape disarms an armed reset without closing the panel, and the arm times out after ten seconds, spending nothing", async () => {
  const redeemed: string[] = [];
  let closed = 0;
  const host = document.createElement("div");
  document.body.append(host);
  const root: Root = createRoot(host);
  const initial = state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard()],
    useResetCredit: async (id) => { redeemed.push(id); return true; },
  });
  flushSync(() => { root.render(<AccountsPanel state={initial} onClose={() => { closed += 1; }} />); });
  mounted.push({ unmount: async () => { flushSync(() => { root.unmount(); }); host.remove(); } });

  flushSync(() => { useButton(host).click(); });
  const confirm = host.querySelector<HTMLButtonElement>('[data-account-reset-confirm="account-a"]')!;
  flushSync(() => { dispatch(confirm, new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(armedLine(host)).toBeNull();
  expect(closed).toBe(0);

  const timers: Array<() => void> = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((callback: () => void, ms?: number) => {
    if (ms === 10_000) { timers.push(callback); return 0 as unknown as ReturnType<typeof setTimeout>; }
    return realSetTimeout(callback, ms);
  }) as typeof setTimeout;
  try {
    flushSync(() => { useButton(host).click(); });
    expect(armedLine(host)).not.toBeNull();
    expect(timers).toHaveLength(1);
    flushSync(() => { timers[0]!(); });
    expect(armedLine(host)).toBeNull();
  } finally {
    globalThis.setTimeout = realSetTimeout;
  }
  await Promise.resolve();
  expect(redeemed).toEqual([]);
});

test("an armed reset in Ukrainian says the reset cannot be taken back, in natural words", async () => {
  const previous = getLocale();
  setLocale("uk");
  try {
    const view = await mount(state(login({ phase: "authenticated" }), { engine: "codex", accounts: [codexCard()] }));
    mounted.push(view);
    flushSync(() => { useButton(view.host).click(); });
    expect(armedLine(view.host)!.textContent).toContain("Для цього акаунта буде витрачено один скид, його не можна повернути.");
    expect(buttonNamed(armedLine(view.host)!, "Скасувати")).toBeDefined();
    expect(buttonNamed(armedLine(view.host)!, "Використати скид")).toBeDefined();
  } finally {
    setLocale(previous);
  }
});

test("an action in flight marks its button busy and holds the other action until it settles (#1418)", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [codexCard()],
    limitsBusy: { accountId: "account-a", operation: "resetCredit" },
  }));
  mounted.push(view);
  openRow(view.host, "account-a");
  const use = view.host.querySelector<HTMLButtonElement>('button[data-account-use-reset="account-a"]')!;
  const refresh = view.host.querySelector<HTMLButtonElement>('button[data-account-refresh-limits="account-a"]')!;
  expect(use.getAttribute("aria-busy")).toBe("true");
  expect(use.disabled).toBeTrue();
  expect(refresh.disabled).toBeTrue();
  expect(refresh.getAttribute("aria-busy")).toBeNull();
});

/* Task d7759de2: every account is removed through the one remove control. */
const mainAcc = { id: "default", label: "Main", kind: "legacy" as const, authPresent: true, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null };

test("Main arms and confirms through the same remove control, saying its folder is kept", async () => {
  let removed: string | null = null;
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [mainAcc, managedAcc], active: "acc", remove: async (id) => { removed = id; return true; } }));
  mounted.push(view);
  openRow(view.host, "default");
  flushSync(() => { (view.host.querySelector('[data-account-remove="default"]') as HTMLButtonElement).click(); });
  const armed = view.host.querySelector('[data-account-remove-armed="default"]')!;
  expect(armed.textContent).toContain("Remove Main from Delegatus? Nothing in its own folder is deleted");
  flushSync(() => { buttonNamed(armed as HTMLElement, "Remove")!.click(); });
  expect(removed as unknown as string).toBe("default");
});

test("a live-session refusal names each conversation as a link that opens it", async () => {
  const refusal: AccountRemovalRefusal = {
    accountId: "acc", label: "Acc", reasons: ["live_sessions"], sessionCount: 4,
    sessions: [
      { conversationId: "conversation_one", path: null, title: "Fix the login form" },
      { conversationId: null, path: "/sessions/2026/10/rollout-two.jsonl", title: null },
    ],
  };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc], removal: { kind: "refused", refusal } }));
  mounted.push(view);
  const links = [...view.host.querySelectorAll("a[data-account-refusal-session]")] as HTMLAnchorElement[];
  expect(links.map((link) => [link.textContent, link.getAttribute("href")])).toEqual([
    ["Fix the login form", "#c=conversation_one"],
    ["rollout-two.jsonl", "#f=%2Fsessions%2F2026%2F10%2Frollout-two.jsonl"],
  ]);
  expect(view.host.querySelector("[data-account-refusal]")!.textContent).toContain("Open each one to stop it or move it to another account");
  expect(view.host.querySelector("[data-account-refusal]")!.textContent).toContain("and 2 more");
});

test("a live-session refusal keeps its \"and N more\" right after the last link, ahead of Close", async () => {
  const refusal: AccountRemovalRefusal = {
    accountId: "acc", label: "Acc", reasons: ["live_sessions"], sessionCount: 4,
    sessions: [
      { conversationId: "conversation_one", path: null, title: "Fix the login form" },
      { conversationId: "conversation_two", path: null, title: "Second" },
    ],
  };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc], removal: { kind: "refused", refusal } }));
  mounted.push(view);
  const links = [...view.host.querySelectorAll("a[data-account-refusal-session]")];
  const more = view.host.querySelector("[data-account-refusal-more]")!;
  const close = view.host.querySelector("[data-account-refusal-close]")!;
  expect(more.textContent).toBe("and 2 more");
  expect(links.at(-1)!.nextElementSibling).toBe(more);
  expect(more.nextElementSibling).toBe(close);
});

test("the Claude sign-in Cancel in a row is a plain text action like the Codex one", async () => {
  const view = await mount(state(login({ phase: "awaiting_browser" })));
  mounted.push(view);
  const cancel = [...view.host.querySelectorAll("button")].find((button) => button.textContent === "Cancel")!;
  expect(cancel.className.split(/\s+/)).not.toEqual(expect.arrayContaining(["border"]));
  expect(cancel.className.split(/\s+/)).not.toContain("bg-canvas");
});

test("Main's summary says its files stay in place and offers Show again", async () => {
  let restored: string | null = null;
  const hidden: AccountRemovalSummary = { ...SUMMARY, accountId: "default", label: "Main", archive: null, files: 0, bytes: 0, conversations: 0, pins: 1, deliveries: 0, migrations: 0, bindings: 2, hiddenHome: ["", "home", "someone", ".claude"].join("/") };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc], removal: { kind: "removed", summary: hidden }, restore: async (id) => { restored = id; return true; } }));
  mounted.push(view);
  const card = view.host.querySelector('[data-account-removal-card="removed"]')!;
  expect(card.textContent).toContain("Main removed from Delegatus");
  expect(card.textContent).toContain("Left where they are");
  expect(card.textContent).toContain("~/.claude");
  expect(card.textContent).toContain("2 project bindings removed");
  expect(card.textContent).not.toContain("Moved");
  flushSync(() => { buttonNamed(card as HTMLElement, "Show Main again")!.click(); });
  expect(restored as unknown as string).toBe("default");
  await view.rerender(state(login({ phase: "authenticated" }), { accounts: [mainAcc, managedAcc], removal: { kind: "removed", summary: { ...hidden, restored: "done" } } }));
  expect(view.host.querySelector('[data-account-removal-restore="done"]')?.textContent).toContain("Main is listed again.");
});

test("a sign-in refusal ends the open sign-in from the refusal itself", async () => {
  let canceled: string | null = null;
  const refusal: AccountRemovalRefusal = { accountId: "acc", label: "Acc", reasons: ["login_pending"] };
  const view = await mount(state(login({ operationId: "op-open", phase: "awaiting_code" }), { removal: { kind: "refused", refusal }, cancelLogin: async (operationId) => { canceled = operationId; return true; } }));
  mounted.push(view);
  const block = view.host.querySelector('[data-account-refusal="acc"]') as HTMLElement;
  flushSync(() => { buttonNamed(block, "Cancel sign-in")!.click(); });
  expect(canceled as unknown as string).toBe("op-open");
});

/* The summary's Show again lasts only until its ✕, the panel closing or a
   reload. A hidden Main stays reachable from account setup after that. */
test("a hidden Main is shown again from account setup after the summary is closed and the page reloaded", async () => {
  let hidden = false;
  const calls: string[] = [];
  const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push(`${method} ${url}${init?.body ? ` ${String(init.body)}` : ""}`);
    if (url === "/api/accounts") {
      return json({ claude: { active: "acc", accounts: [...(hidden ? [] : [mainAcc]), managedAcc], hidden: hidden ? [{ id: "default", label: "Main" }] : [] } });
    }
    if (url === "/api/accounts/claude" && method === "DELETE") {
      hidden = true;
      return json({ removed: { id: "default" }, hidden: { home: ["", "home", "someone", ".claude"].join("/") }, cleanupPending: false, moved: { archive: null, files: 0, bytes: 0 } });
    }
    if (url === "/api/accounts/claude" && method === "POST" && JSON.parse(String(init?.body)).action === "restore") {
      hidden = false;
      return json({ restored: { id: "default" } });
    }
    return new Response("{}", { status: 404 });
  };
  const mutationSettled = (store: ReturnType<typeof createEngineAccountsStore>) => new Promise<void>((resolve) => {
    let started = false;
    const unsubscribe = store.subscribe(() => {
      if (store.getSnapshot().mutation !== null) started = true;
      else if (started) { unsubscribe(); resolve(); }
    });
  });

  const first = createEngineAccountsStore("claude", { fetcher });
  await first.refresh();
  const view = await mount(first);
  mounted.push(view);
  await first.remove("default");
  await view.rerender(first);
  // While the summary is up, it is the one place that offers Main back.
  expect(view.host.querySelector('[data-account-removal-card="removed"]')).not.toBeNull();
  expect(view.host.querySelector("[data-account-hidden-offer]")).toBeNull();
  first.dismissRemoval();
  await view.rerender(first);
  expect(view.host.querySelector('[data-account-removal-card="removed"]')).toBeNull();
  expect(view.host.querySelector('[data-account-hidden-offer="default"]')?.textContent).toContain("Main is removed from Delegatus");

  // A reload starts from a fresh store: no summary, Main still offered.
  const reloaded = createEngineAccountsStore("claude", { fetcher });
  await reloaded.refresh();
  await view.rerender(reloaded);
  expect(view.host.querySelector('[data-account-row="default"]')).toBeNull();
  const offer = view.host.querySelector('[data-account-restore="default"]') as HTMLButtonElement;
  expect(offer.textContent).toBe("Show Main again");
  const restoreSettled = mutationSettled(reloaded);
  flushSync(() => { offer.click(); });
  await restoreSettled;
  await view.rerender(reloaded);

  expect(calls).toContain('POST /api/accounts/claude {"action":"restore","id":"default"}');
  expect(hidden).toBeFalse();
  expect(view.host.querySelector('[data-account-row="default"]')).not.toBeNull();
  openRow(view.host, "default");
  expect(view.host.querySelector('[data-account-remove="default"]')).not.toBeNull();
  expect(view.host.querySelector("[data-account-hidden-offer]")).toBeNull();
});


test("a watched retry clears an old login error and shows live limits without a manual refresh", async () => {
  let phase = "failed";
  const store = createEngineAccountsStore("claude", { fetcher: async () => new Response(JSON.stringify({ claude: {
    active: "default", accounts: [{ id: "default", label: "Main", kind: "legacy", authPresent: true,
      auth: { state: phase === "authenticated" ? "authenticated" : "error", plan: phase === "authenticated" ? "max" : null },
      loginPending: phase === "verifying", loginState: phase === "authenticated" ? "authenticated" : "pending",
      login: { operationId: phase === "failed" ? "old-attempt" : "retry-attempt", phase, acceptsCode: false, loginUrl: null, deadlineAt: "2026-10-12T12:00:00Z",
        result: phase === "failed" ? { status: "failure", code: "verification_failed", message: "fixture failed" } : null },
      limits: phase === "authenticated" ? { state: "fresh", session: { usedPercent: 7 }, weekly: { usedPercent: 31 } } : null,
    }],
  } })) });
  const unsubscribe = store.subscribe(() => {});
  try {
    await store.refresh();
    phase = "verifying";
    await store.refresh();
    const view = await mount(store);
    mounted.push(view);
    // A sign-in in flight shows no result of the attempt before it.
    expect(view.host.querySelector("[data-account-status]")?.getAttribute("aria-label")).toBe("Main: signing in…");
    expect(view.host.textContent).not.toContain("Auth error");
    expect(view.host.textContent).not.toContain("No data yet");
    phase = "authenticated";
    await store.refresh();
    await view.rerender(store);
    const row = view.host.querySelector('[data-account-row="default"]')!;
    expect(row.querySelector("[data-account-status]")?.getAttribute("aria-label")).toBe("Main: Authenticated");
    expect(row.querySelectorAll("[data-limit-row]").length).toBe(2);
    expect(row.querySelector('[role="alert"]')).toBeNull();
    expect([...row.querySelectorAll("button")].some((button) => button.textContent?.trim() === "Retry")).toBe(false);
    expect(store.limitsVersion).toBe(1);
  } finally { unsubscribe(); }
});

/* Audit B32: an existing provider account's save closes the editor and draws
   the new label on its row at once, the token field emptied; a refusal takes
   the row back and reopens the editor with what was typed, token included. */
test("a held provider save closes the editor and shows the new name at once, and a refusal reopens it with the typed token and the reason", async () => {
  const provider = { baseUrl: "https://example.invalid/anthropic", model: "large", smallFastModel: "small" };
  const account = { id: "provider", label: "Provider", kind: "managed" as const, authPresent: true, authHealth: "authenticated" as const, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, provider };
  const draws: unknown[] = [];
  let undone = 0;
  let view: Awaited<ReturnType<typeof mount>> | null = null;
  let optimisticResolve = () => {};
  const optimisticRendered = new Promise<void>((resolve) => { optimisticResolve = resolve; });
  let undoResolve = () => {};
  const undoRendered = new Promise<void>((resolve) => { undoResolve = resolve; });
  const base = state(login(), { accounts: [account], active: "provider" });
  const withDraw = (accounts: typeof base.accounts): EngineAccountsState => ({
    ...base,
    accounts,
    drawAccount: (id, patch) => {
      draws.push({ id, ...patch });
      void view!.rerender(withDraw([{ ...account, ...patch }])).then(optimisticResolve);
      return () => { undone += 1; void view!.rerender(withDraw([account])).then(undoResolve); };
    },
  });
  view = await mount(withDraw([account]));
  mounted.push(view);
  const patches: unknown[] = [];
  let refuse: () => void = () => {};
  let patchStartedResolve = () => {};
  const patchStarted = new Promise<void>((resolve) => { patchStartedResolve = resolve; });
  const saved = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    patches.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
    patchStartedResolve();
    await new Promise<void>((resolve) => { refuse = resolve; });
    return new Response(JSON.stringify({ error: "The provider URL must use https" }), { status: 400, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  const editor = () => view!.host.querySelector('[data-claude-provider-editor="provider"]') as HTMLElement;
  // A closed editor draws nothing on the row.
  const field = (label: string) => (editor()?.querySelector(`input[aria-label="${label}"]`) ?? null) as HTMLInputElement | null;
  const type = (input: HTMLInputElement, value: string) => {
    const key = Object.keys(input).find((name) => name.startsWith("__reactProps$"))!;
    flushSync(() => (input as unknown as Record<string, { onChange(event: unknown): void }>)[key]!.onChange({ target: { value } }));
  };
  const button = (text: string) => [...editor().querySelectorAll("button")].find((candidate) => candidate.textContent === text)!;
  try {
    openRow(view!.host, "provider");
    flushSync(() => dispatch(view!.host.querySelector('[data-account-provider-edit="provider"]')!, new dom.MouseEvent("click", { bubbles: true })));
    type(field("Display name")!, "Gateway");
    type(field("Provider token")!, "typed-fixture-value");
    flushSync(() => dispatch(button("Save provider"), new dom.MouseEvent("click", { bubbles: true })));
    await patchStarted;
    await optimisticRendered;
    expect(field("Display name")).toBeNull();
    expect(draws).toEqual([{ id: "provider", label: "Gateway", provider: { ...provider } }]);
    expect(view.host.querySelector('[data-account-row="provider"]')!.textContent).toContain("Gateway");
    expect(patches).toHaveLength(1);
    expect(patches[0]).toMatchObject({ method: "PATCH", body: { id: "provider", label: "Gateway", provider: { token: "typed-fixture-value" } } });
    const refusalVisible = new Promise<void>((resolve) => {
      const observer = new dom.MutationObserver(() => {
        if (editor().querySelector('[role="alert"]')) { observer.disconnect(); resolve(); }
      });
      observer.observe(dom.document.body, { childList: true, subtree: true, attributes: true, characterData: true });
    });
    refuse();
    await undoRendered;
    await refusalVisible;
    expect(undone).toBe(1);
    expect(view.host.querySelector('[data-account-row="provider"]')!.textContent).not.toContain("Gateway");
    expect(field("Display name")!.value).toBe("Gateway");
    expect(field("Provider token")!.value).toBe("typed-fixture-value");
    expect(editor().querySelector('[role="alert"]')!.textContent).toBe("The provider URL must use https");
  } finally {
    globalThis.fetch = saved;
  }
});

test("a row with credits shows a whole balance, each percentage once and its name once", async () => {
  const resetsAt = Math.floor(Date.now() / 1000) + 3 * 86_400;
  const view = await mount(state(login({ phase: "authenticated" }), {
    engine: "codex",
    accounts: [{
      id: "spare", label: "Spare", kind: "managed", authPresent: true, authHealth: "authenticated", plan: "pro", loginPending: false, loginState: "authenticated", deviceAuth: null, login: null,
      limits: { freshness: "fresh", session: { usedPercent: 97, resetsAt: null, windowMinutes: 300 }, weekly: { usedPercent: 40, resetsAt, windowMinutes: 10_080 }, checkedAt: new Date().toISOString() },
      paidCredits: { balance: "49695.719750", checkedAt: new Date().toISOString() }, spendCredits: false,
    }],
    active: "spare",
  }));
  mounted.push(view);
  const row = view.host.querySelector('[data-account-row="spare"]')!;
  const text = row.textContent!;
  expect(text).toContain("49,696");
  expect(text).not.toContain("719");
  expect(text.match(/3%/g)).toHaveLength(1);
  expect(text.match(/60%/g)).toHaveLength(1);
  expect(text.match(/Spare/g)).toHaveLength(1);
  // The balance's read time shows only when it differs from the check time.
  expect(text).not.toContain("read ");
  openRow(view.host, "spare");
  expect(row.textContent!.match(/Spare/g)).toHaveLength(1);
  // What spending does while on is the open row's line, and only while the switch is on.
  expect(row.textContent).not.toContain("keeps working on credits");
});

// ── The row's lifecycle: closing, sign-in ending, one statement of the reading ─────

test("closing a row disarms its removal, by its toggle and by opening another row", async () => {
  const removed: string[] = [];
  const other = { ...managedAcc, id: "other", label: "Other" };
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc, other], active: "other", remove: async (id) => { removed.push(id); return true; } }));
  mounted.push(view);
  const armedOf = (id: string) => view.host.querySelector(`[data-account-remove-armed="${id}"]`);
  const arm = (id: string) => {
    openRow(view.host, id);
    flushSync(() => { view.host.querySelector<HTMLButtonElement>(`[data-account-remove="${id}"]`)!.click(); });
    expect(armedOf(id)).not.toBeNull();
  };
  arm("acc");
  openRow(view.host, "acc");
  expect(view.host.querySelector('[data-account-toggle="acc"]')!.getAttribute("aria-expanded")).toBe("false");
  expect(armedOf("acc")).toBeNull();
  arm("acc");
  openRow(view.host, "other");
  expect(armedOf("acc")).toBeNull();
  expect(view.host.querySelector('[data-account-toggle="other"]')!.getAttribute("aria-expanded")).toBe("true");
  expect(removed).toEqual([]);
});

/** A Codex account that is signed out, as the list names it. */
const signedOutCodex = { id: "old", label: "Old", kind: "managed" as const, authPresent: false, authHealth: "signed_out" as const, loginPending: false, loginState: "idle" as const, deviceAuth: null, login: null };

async function signInPressed(accounts: Array<typeof signedOutCodex | typeof managedAcc>) {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).startsWith("/api/transfer/accounts")) return Response.json({ ok: true, result: [] });
    return Response.json({ account: { id: "old" }, deviceAuth: { url: "https://example.invalid/device", code: "QXWT-7KPL" } });
  }) as typeof fetch;
  try {
    const initial = state(login(), { engine: "codex", accounts, active: "old" });
    const view = await mount(initial);
    mounted.push(view);
    flushSync(() => { view.host.querySelector<HTMLButtonElement>('[data-account-signin-start="old"]')!.click(); });
    await new Promise((resolve) => setTimeout(resolve, 20));
    return { view, initial };
  } finally { globalThis.fetch = saved; }
}

test("a device sign-in line shows between the press and the next read, and ends when that read says authenticated", async () => {
  const { view, initial } = await signInPressed([signedOutCodex]);
  const line = () => view.host.querySelector('[data-account-signin="old"]');
  expect(line()?.textContent).toContain("QXWT-7KPL");
  await view.rerender({ ...initial, accounts: [{ ...signedOutCodex, authPresent: true, authHealth: "authenticated", loginState: "authenticated" }] });
  expect(line()).toBeNull();
  // A later read does not bring a finished sign-in's code back.
  await view.rerender({ ...initial, accounts: [{ ...signedOutCodex, loginPending: true, loginState: "pending" }] });
  expect(line()).toBeNull();
});

test("a device sign-in line ends when the next read shows the account signed out with no pending login, and stays while it is pending", async () => {
  const { view, initial } = await signInPressed([signedOutCodex]);
  const line = () => view.host.querySelector('[data-account-signin="old"]');
  expect(line()).not.toBeNull();
  await view.rerender({ ...initial, accounts: [{ ...signedOutCodex, loginPending: true, loginState: "pending" }] });
  expect(line()?.textContent).toContain("QXWT-7KPL");
  await view.rerender({ ...initial, accounts: [{ ...signedOutCodex }] });
  expect(line()).toBeNull();
});

test("an opened row names an identical credit and limits reading once across midnight, in both languages", async () => {
  const previous = getLocale();
  try {
    for (const locale of ["en", "uk"] as const) {
      setLocale(locale);
      // Just before midnight the day before: the limits' own line words it with its date rule, the credit line with the calendar's.
      setSystemTime(new Date("2026-11-05T09:00:00Z"));
      const stamp = "2026-11-04T20:14:00Z";
      const account = { ...managedAcc, spendCredits: true, paidCredits: { balance: "100", checkedAt: stamp },
        limits: { freshness: "fresh" as const, session: null, weekly: { usedPercent: 99, resetsAt: null, windowMinutes: 10_080, observedAt: Date.parse(stamp) / 1000 }, checkedAt: stamp } };
      const view = await mount(state(login({ phase: "authenticated" }), { engine: "codex", accounts: [account] }));
      mounted.push(view);
      openRow(view.host, account.id);
      const row = view.host.querySelector("[data-account-row]")!;
      const clock = formatCheckedClock(stamp);
      expect(row.textContent!.split(clock)).toHaveLength(2);
      expect(row.querySelector("[data-account-spend-credits]")!.textContent).not.toContain(translate(locale, "accounts.paidRead", { at: "" }).trim());
    }
  } finally { setSystemTime(); setLocale(previous); }
});

test("an opened row keeps a credit reading time that differs from the limits' by a minute or more", async () => {
  setLocale("en");
  setSystemTime(new Date("2026-11-05T09:00:00Z"));
  try {
    const observed = "2026-11-05T08:00:00Z";
    const account = { ...managedAcc, spendCredits: true, paidCredits: { balance: "100", checkedAt: "2026-11-05T08:30:00Z" },
      limits: { freshness: "fresh" as const, session: null, weekly: { usedPercent: 99, resetsAt: null, windowMinutes: 10_080, observedAt: Date.parse(observed) / 1000 }, checkedAt: observed } };
    const view = await mount(state(login({ phase: "authenticated" }), { engine: "codex", accounts: [account] }));
    mounted.push(view);
    openRow(view.host, account.id);
    expect(view.host.querySelector("[data-account-spend-credits]")!.textContent).toContain(translate("en", "accounts.paidRead", { at: formatCheckedClock("2026-11-05T08:30:00Z") }));
  } finally { setSystemTime(); }
});

test("an opened row keeps what spending credits does directly under the credits switch, ahead of the reserve controls", async () => {
  setLocale("en");
  setSystemTime(new Date("2026-11-05T09:00:00Z"));
  try {
    const observed = "2026-11-05T08:00:00Z";
    const account = { ...managedAcc, spendCredits: true, paidCredits: { balance: "100", checkedAt: observed },
      limits: { freshness: "fresh" as const, session: null, weekly: { usedPercent: 99, resetsAt: null, windowMinutes: 10_080, observedAt: Date.parse(observed) / 1000 }, checkedAt: observed } };
    const view = await mount(state(login({ phase: "authenticated" }), { engine: "codex", accounts: [account] }));
    mounted.push(view);
    openRow(view.host, account.id);
    const lines = [...view.host.querySelectorAll("[data-account-spend-credits], [data-account-credits-note], [data-account-reserve-controls]")];
    expect(lines.map((line) => line.hasAttribute("data-account-spend-credits") ? "switch" : line.hasAttribute("data-account-credits-note") ? "note" : "reserve"))
      .toEqual(["switch", "note", "reserve"]);
    expect(lines[1]!.textContent).toBe(translate("en", "accounts.spendCreditsOnShort"));
  } finally { setSystemTime(); }
});

test("an opened row with a stale reading says when it was read once, on the Refresh line; the closed row keeps its note", async () => {
  const observedAt = Date.parse("2020-01-01T09:00:00.000Z") / 1000;
  const view = await mount(state(login({ phase: "authenticated" }), {
    accounts: [{
      ...managedAcc,
      limits: { freshness: "stale", session: null, weekly: { usedPercent: 33, resetsAt: null, windowMinutes: 10_080, observedAt }, checkedAt: "2020-01-01T09:00:00.000Z" },
    }],
  }));
  mounted.push(view);
  const row = view.host.querySelector('[data-account-row="acc"]')!;
  const note = () => row.querySelector('[data-account-note="stale"]');
  expect(note()?.textContent).toBe(asOfNote(observedAt));
  openRow(view.host, "acc");
  expect(note()).toBeNull();
  const clock = formatCheckedClock(new Date(observedAt * 1000).toISOString());
  expect(row.textContent!.split(clock)).toHaveLength(2);
  openRow(view.host, "acc");
  expect(note()?.textContent).toBe(asOfNote(observedAt));
});

/** The history route's answer for one account: a weekly series whose window began two days before `now`, falling from 100 to `left`. */
function weekHistory(engine: "claude" | "codex", accountId: string, now: number, left: number, samples = 12) {
  const windowStart = now - 2 * 86_400;
  const week = {
    windowStart, resetsAt: windowStart + 7 * 86_400, windowSeconds: 7 * 86_400,
    samples: Array.from({ length: samples }, (_, i) => ({ t: windowStart + Math.round((2 * 86_400 * i) / Math.max(1, samples - 1)), remaining: 100 - ((100 - left) * i) / Math.max(1, samples - 1) })),
  };
  const series = { session: { ...week, windowSeconds: 5 * 3600, samples: [] }, weekly: week };
  return { claude: engine === "claude" ? series : null, codex: engine === "codex" ? series : null, claudeAccountId: engine === "claude" ? accountId : null, codexAccountId: engine === "codex" ? accountId : null, historySince: null };
}

const settle = async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); };

test.each(["claude", "codex"] as const)("a %s account row draws its week as a dimmed, inert background when a series is present and nothing when it is absent", async (engine) => {
  const now = Math.floor(Date.now() / 1000);
  const row = (id: string, label: string, used: number | null) => ({
    id, label, kind: "managed" as const, authPresent: true, authHealth: "authenticated" as const,
    loginPending: false, loginState: "authenticated" as const, deviceAuth: null,
    limits: used === null ? null : { freshness: "fresh" as const, checkedAt: new Date(now * 1000).toISOString(), session: null, weekly: { usedPercent: used, resetsAt: now + 5 * 86_400, windowMinutes: 10_080, observedAt: now } },
  });
  const urls: string[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    urls.push(url);
    const account = new URL(url, "http://local").searchParams.get("account")!;
    if (account === "with-series" || account === "active-series") return Response.json(weekHistory(engine, account, now, 62));
    if (account === "one-sample") return Response.json(weekHistory(engine, account, now, 62, 1));
    return new Response("{}", { status: 500 });
  }) as typeof fetch;
  try {
    const view = await mount(state(login(), { engine, accounts: [row("with-series", "Has series", 38), row("one-sample", "One sample", 38), row("no-history", "No history", 38), row("no-reading", "No reading", null), row("active-series", "Active", 38)], active: "active-series" }));
    mounted.push(view);
    await settle();
    const rowOf = (id: string) => view.host.querySelector(`[data-account-row="${id}"]`)!;
    const chart = rowOf("with-series").querySelector("svg[data-account-sparkline]") as SVGElement;
    expect(chart).not.toBeNull();
    // Behind the row's content: the row's first child, out of flow, taking the row's box, never a target.
    expect(rowOf("with-series").firstElementChild).toBe(chart);
    expect(chart.getAttribute("class")).toContain("pointer-events-none");
    expect(chart.getAttribute("class")).toContain("absolute inset-0");
    expect(chart.getAttribute("aria-hidden")).toBe("true");
    expect(chart.hasAttribute("width") || chart.hasAttribute("height")).toBe(false);
    expect(rowOf("with-series").getAttribute("class")).toContain("isolate");
    // An area, the line and the even-pace guide; the area's fill is the low opacity the design names.
    const area = chart.querySelector("[data-sparkline-area]")!;
    expect(Number(area.getAttribute("fill-opacity"))).toBe(SPARKLINE_AREA_OPACITY);
    expect(chart.querySelector("[data-sparkline-line]")).not.toBeNull();
    expect(chart.querySelector("[data-sparkline-guide]")?.getAttribute("stroke-dasharray")).toBe("3 3");
    // The strokes are dimmed to the 8–15% band; the area is the neutral muted ink fading to nothing at "now", never the engine tint.
    expect(Number(chart.querySelector("[data-sparkline-line]")!.getAttribute("opacity"))).toBe(SPARKLINE_LINE_OPACITY);
    expect(Number(chart.querySelector("[data-sparkline-guide]")!.getAttribute("opacity"))).toBe(SPARKLINE_GUIDE_OPACITY);
    for (const opacity of [SPARKLINE_LINE_OPACITY, SPARKLINE_GUIDE_OPACITY]) expect(opacity >= 0.08 && opacity <= 0.15).toBe(true);
    const stops = [...chart.querySelectorAll("linearGradient[data-sparkline-fade] stop")];
    expect(stops.map((stop) => stop.getAttribute("stop-color"))).toEqual(["var(--color-muted)", "var(--color-muted)"]);
    expect(stops.map((stop) => stop.getAttribute("stop-opacity"))).toEqual(["1", "0"]);
    expect(area.getAttribute("fill")).toBe(`url(#${chart.querySelector("linearGradient")!.getAttribute("id")})`);
    // The area rests on the row's bottom edge, so no strip of plain card shows between it and the row divider.
    expect(area.getAttribute("d")).toMatch(/^M [\d.]+,100\.00 .* L [\d.]+,100\.00 Z$/);
    // The row's own content is still there, unchanged.
    expect(rowOf("with-series").querySelector('[data-account-limits="with-series"]')).not.toBeNull();
    // The default account's row carries its own tint: its chart is the line and the guide, without the area.
    const activeChart = rowOf("active-series").querySelector("svg[data-account-sparkline]")!;
    expect(activeChart.querySelector("[data-sparkline-line]")).not.toBeNull();
    expect(activeChart.querySelector("[data-sparkline-guide]")).not.toBeNull();
    expect(activeChart.querySelector("[data-sparkline-area]")).toBeNull();
    // Absent series: a failed read, a single reading, no weekly reading at all.
    for (const id of ["one-sample", "no-history", "no-reading"]) expect(rowOf(id).querySelector("[data-account-sparkline]")).toBeNull();
    // The request is the popover's, once per account that reports a week.
    expect(urls.filter((url) => url.startsWith("/api/limits/history")).sort()).toEqual(["with-series", "one-sample", "no-history", "active-series"].sort().map((id) => `/api/limits/history?engine=${engine}&account=${id}&backfill=stored`));
  } finally { globalThis.fetch = saved; }
});

test("the sparkline places the week on the popover's axis and reads an over-pace account below the guide", () => {
  const start = 1_000_000;
  const week = 7 * 86_400;
  const series = (left: number) => ({ windowStart: start, resetsAt: start + week, windowSeconds: week, samples: [{ t: start, remaining: 100 }, { t: start + 2 * 86_400, remaining: left }] });
  const under = sparklineGeometry(series(90))!;
  const over = sparklineGeometry(series(20))!;
  // The line ends where "now" is, 2/7 of the way across, and stops there.
  expect(under.line[0]!.x).toBe(0);
  expect(under.line[1]!.x).toBeCloseTo((2 / 7) * 100, 5);
  // Guide: full at the start, empty at the reset, corner to corner inside the vertical inset.
  expect(over.guide[0]!.x).toBe(0);
  expect(over.guide[1]!.x).toBe(100);
  expect(over.guide[0]!.y).toBeLessThan(over.guide[1]!.y);
  const guideAtNow = over.guide[0]!.y + (over.guide[1]!.y - over.guide[0]!.y) * (2 / 7);
  // SVG y grows downward: a larger y is lower. Under pace sits above the guide, over pace below it.
  expect(under.line[1]!.y).toBeLessThan(guideAtNow);
  expect(over.line[1]!.y).toBeGreaterThan(guideAtNow);
  // Nothing to place: unknown window, unreported window, one reading, no series.
  expect(sparklineGeometry(null)).toBeNull();
  expect(sparklineGeometry({ ...series(50), windowStart: null })).toBeNull();
  expect(sparklineGeometry({ ...series(50), resetsAt: null })).toBeNull();
  expect(sparklineGeometry({ ...series(50), windowUnreported: true })).toBeNull();
  expect(sparklineGeometry({ ...series(50), samples: [{ t: start, remaining: 100 }] })).toBeNull();
});

test.each(["en", "uk"] as const)("Hide sits on every open row except the default one and hides that account in %s", async (locale) => {
  const previous = getLocale();
  setLocale(locale);
  try {
    const hidden: Array<[string, boolean]> = [];
    const second = { ...managedAcc, id: "acc-b", label: "Account B" };
    const view = await mount(state(login({ phase: "authenticated" }), {
      accounts: [managedAcc, second],
      active: "acc",
      setInactive: async (id, inactive) => { hidden.push([id, inactive]); return true; },
    }));
    mounted.push(view);
    openRow(view.host, "acc");
    expect(view.host.querySelector('[data-account-hide="acc"]')).toBeNull();
    openRow(view.host, "acc-b");
    const hide = view.host.querySelector<HTMLButtonElement>('[data-account-hide="acc-b"]')!;
    expect(hide.textContent).toBe(translate(locale, "accounts.inactive.hide"));
    flushSync(() => { hide.click(); });
    expect(hidden).toEqual([["acc-b", true]]);
  } finally { setLocale(previous); }
});

test.each(["en", "uk"] as const)("hidden accounts wait collapsed at the bottom with their count and open in place in %s", async (locale) => {
  const previous = getLocale();
  setLocale(locale);
  try {
    const shown: Array<[string, boolean]> = [];
    const valid = { ...managedAcc, id: "hidden-valid", label: "Account C", authHealth: "authenticated" as const };
    const expired = { ...managedAcc, id: "hidden-expired", label: "Account D", authPresent: false, authHealth: "signed_out" as const, loginState: "idle" as const };
    const view = await mount(state(login({ phase: "authenticated" }), {
      accounts: [managedAcc],
      inactive: [valid, expired],
      setInactive: async (id, inactive) => { shown.push([id, inactive]); return true; },
    }));
    mounted.push(view);
    const scroller = view.host.querySelector("[data-accounts-scroller]")!;
    const group = scroller.querySelector('[data-accounts-inactive="claude"]')!;
    /* The group is the last thing in the list, below every visible row. */
    expect(scroller.lastElementChild?.contains(group) || scroller.lastElementChild === group).toBe(true);
    const toggle = group.querySelector<HTMLButtonElement>("[data-accounts-inactive-toggle]")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.textContent).toBe(`${translate(locale, "accounts.inactive.group")}2`);
    expect(view.host.querySelector("[data-account-inactive]")).toBeNull();
    /* Hidden rows never appear among the working ones. */
    expect([...view.host.querySelectorAll("[data-account-toggle]")].map((node) => node.getAttribute("data-account-toggle"))).toEqual(["acc"]);

    flushSync(() => { toggle.click(); });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    const validRow = view.host.querySelector('[data-account-inactive="hidden-valid"]')!;
    const expiredRow = view.host.querySelector('[data-account-inactive="hidden-expired"]')!;
    expect(validRow.querySelector("[data-account-name]")?.getAttribute("title")).toBe("hidden-valid");
    /* A sign-in that still holds shows the account again without asking for one. */
    const show = validRow.querySelector<HTMLButtonElement>('[data-account-show="hidden-valid"]')!;
    expect(show.textContent).toBe(translate(locale, "accounts.inactive.show"));
    expect(buttonNamed(validRow as HTMLElement, translate(locale, "accounts.claudeLogin.signIn"))).toBeUndefined();
    expect(expiredRow.querySelector("[data-account-show]")).toBeNull();
    expect(buttonNamed(expiredRow as HTMLElement, translate(locale, "accounts.claudeLogin.signIn"))).toBeDefined();
    flushSync(() => { show.click(); });
    expect(shown).toEqual([["hidden-valid", false]]);

    flushSync(() => { toggle.click(); });
    expect(view.host.querySelector("[data-account-inactive]")).toBeNull();
  } finally { setLocale(previous); }
});

test("with nothing hidden the list draws no inactive group", async () => {
  const view = await mount(state(login({ phase: "authenticated" }), { accounts: [managedAcc], inactive: [] }));
  mounted.push(view);
  expect(view.host.querySelector("[data-accounts-inactive]")).toBeNull();
});

/* ── Per-project roles and weekly ceilings in the open row ────────────── */

const projectAccounts = ["acc-a", "acc-b"].map((id) => ({ id, label: id.toUpperCase(), kind: "managed" as const, authPresent: true, authHealth: "authenticated" as const, loginPending: false, loginState: "authenticated" as const, deviceAuth: null, login: null }));
const projectBase = (over: Partial<ProjectAccountContext> = {}): ProjectAccountContext => ({
  project: "project-fixture", restricted: false, allowed: [], carrying: [], outsidePool: [], ...over,
});
/** A select's change, as React hears it: the DOM's own change event. The
    test DOM's select hides React's props key from enumeration, so the handler
    is reached the way a browser reaches it. */
const choose = (select: HTMLSelectElement, value: string) => {
  flushSync(() => {
    select.value = value;
    select.dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event);
  });
};
const optionTexts = (select: Element) => [...select.querySelectorAll("option")].map((option) => option.textContent);

test.each(["en", "uk"] as const)("an open row in a project panel offers the role and the weekly ceiling, with their own words in %s", async (locale) => {
  const previous = getLocale();
  setLocale(locale);
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "header", projectBase());
    mounted.push(view);
    // Closed rows carry neither line.
    expect(view.host.querySelector("[data-project-account-lines]")).toBeNull();
    openRow(view.host, "acc-a");
    const row = view.host.querySelector('[data-account-row="acc-a"]')!;
    expect(row.querySelector("[data-project-account-lines]")).not.toBeNull();
    expect(view.host.querySelector('[data-account-row="acc-b"] [data-project-account-lines]')).toBeNull();
    const role = row.querySelector<HTMLSelectElement>('[data-project-account-role="acc-a"]')!;
    const ceiling = row.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!;
    expect(optionTexts(role)).toEqual(["rolePrimary", "roleFallback", "roleOff"].map((key) => translate(locale, `projectAccounts.${key}` as "projectAccounts.rolePrimary")));
    expect(optionTexts(ceiling)).toHaveLength(6);
    expect(optionTexts(ceiling)[0]).toBe(translate(locale, "projectAccounts.ceilingDefault"));
    expect(optionTexts(ceiling)).toContain(translate(locale, "projectAccounts.ceilingNone"));
    expect(role.value).toBe("primary");
    expect(ceiling.value).toBe("default");
    expect(row.textContent).toContain(translate(locale, "projectAccounts.role"));
    expect(row.textContent).toContain(translate(locale, "projectAccounts.ceiling"));
  } finally { setLocale(previous); }
});

test("the install-wide panel has no project, so its rows carry neither line", async () => {
  const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "footer");
  mounted.push(view);
  openRow(view.host, "acc-a");
  expect(view.host.querySelector("[data-project-account-lines]")).toBeNull();
});

test("choosing a ceiling or a role posts one set, and the default choice writes null", async () => {
  const posts: unknown[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    posts.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let changed = 0;
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a", engine: "codex" }), "header",
      projectBase({ storedCeilings: { "acc-a": 90 }, onChanged: () => { changed += 1; } }));
    mounted.push(view);
    openRow(view.host, "acc-a");
    const ceiling = view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!;
    expect(ceiling.value).toBe("90");
    choose(ceiling, "default");
    await new Promise((resolve) => setTimeout(resolve, 0));
    choose(view.host.querySelector<HTMLSelectElement>('[data-project-account-role="acc-a"]')!, "fallback");
    await new Promise((resolve) => setTimeout(resolve, 0));
    choose(view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!, "100");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(posts).toEqual([
      { method: "POST", body: { action: "set", project: "project-fixture", engine: "codex", accountId: "acc-a", ceiling: null } },
      { method: "POST", body: { action: "set", project: "project-fixture", engine: "codex", accountId: "acc-a", role: "fallback" } },
      { method: "POST", body: { action: "set", project: "project-fixture", engine: "codex", accountId: "acc-a", ceiling: 100 } },
    ]);
    expect(changed).toBe(3);
  } finally { globalThis.fetch = saved; }
});

test("a ceiling the list does not offer shows as one extra choice, and an account that is off cannot take a ceiling", async () => {
  const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "header",
    projectBase({ restricted: true, allowed: [{ accountId: "acc-a", label: "A" }], storedCeilings: { "acc-a": 85 } }));
  mounted.push(view);
  openRow(view.host, "acc-a");
  const ceiling = view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!;
  expect(ceiling.querySelectorAll("option")).toHaveLength(7);
  expect(ceiling.value).toBe("85");
  openRow(view.host, "acc-b");
  const off = view.host.querySelector<HTMLSelectElement>('[data-project-account-role="acc-b"]')!;
  expect(off.value).toBe("off");
  expect(view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-b"]')!.disabled).toBe(true);
});

test("«Не брати» is disabled with its reason on the last allowed account", async () => {
  const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "header",
    projectBase({ restricted: true, allowed: [{ accountId: "acc-a", label: "A" }] }));
  mounted.push(view);
  openRow(view.host, "acc-a");
  const role = view.host.querySelector<HTMLSelectElement>('[data-project-account-role="acc-a"]')!;
  expect(role.querySelector<HTMLOptionElement>('option[value="off"]')!.disabled).toBe(true);
  expect(view.host.querySelector("[data-project-account-last]")?.textContent).toBe(translate(getLocale(), "projectAccounts.lastAllowed"));
  // The unrestricted pool of one account reads the same.
  const single = await mount(state(login(), { accounts: [projectAccounts[0]!], active: "acc-a" }), "header", projectBase());
  mounted.push(single);
  openRow(single.host, "acc-a");
  expect(single.host.querySelector<HTMLOptionElement>('[data-project-account-role="acc-a"] option[value="off"]')!.disabled).toBe(true);
});

test("a refused save shows an alert and returns the choice to what is on record", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ message: "the binding could not be written" }), { status: 500, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "header", projectBase());
    mounted.push(view);
    openRow(view.host, "acc-a");
    choose(view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!, "50");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.host.querySelector('[data-project-account-failed][role="alert"]')?.textContent).toBe(translate(getLocale(), "projectAccounts.saveFailed"));
    expect(view.host.querySelector<HTMLSelectElement>('[data-project-account-ceiling="acc-a"]')!.value).toBe("default");
  } finally { globalThis.fetch = saved; }
});

test.each(["en", "uk"] as const)("a reading at the ceiling is said once on the row and again in the dot's popover in %s", async (locale) => {
  const previous = getLocale();
  const now = 1_800_000_000;
  setSystemTime(new Date(now * 1000));
  setLocale(locale);
  try {
    const resetsAt = now + 2 * 86_400;
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a" }), "header", projectBase({
      nextChosenAccountId: "acc-b", ceilingsIgnored: true,
      overCeiling: [{ accountId: "acc-a", window: "weekly", usedPercent: 96, ceiling: 95, resetsAt }, { accountId: "acc-b", window: "weekly", usedPercent: 95, ceiling: 95, resetsAt: null }],
    }));
    mounted.push(view);
    const words = (key: "projectAccounts.ceilingReached" | "projectAccounts.ceilingReachedNoReset", params: Record<string, string | number>) => translate(locale, key, params);
    const note = (id: string) => view.host.querySelector(`[data-account-row="${id}"] [data-account-note="ceiling"]`)?.textContent;
    expect(note("acc-a")).toBe(words("projectAccounts.ceilingReached", { ceiling: 95, used: 96, time: formatResetClock(resetsAt, now) }));
    expect(note("acc-b")).toBe(words("projectAccounts.ceilingReachedNoReset", { ceiling: 95, used: 95 }));
    // The next row's popover also says that every account is at its ceiling.
    flushSync(() => { (view.host.querySelector('[data-account-row="acc-b"] [data-account-status]') as HTMLButtonElement).click(); });
    const popover = document.body.querySelector('[data-account-status-popover="acc-b"]')!.textContent!;
    expect(popover).toContain(translate(locale, "projectAccounts.allOver"));
    expect(popover).toContain(words("projectAccounts.ceilingReachedNoReset", { ceiling: 95, used: 95 }));
  } finally { setLocale(previous); }
});

/* ── The operator's account reserve on the row ─────────────────────────── */

test.each(["en", "uk"] as const)("the row shows the reserve with today's spend against the pace, and an amber dot whose popover says when it holds new work in %s", async (locale) => {
  const previous = getLocale();
  const now = 1_800_000_000;
  setSystemTime(new Date(now * 1000));
  setLocale(locale);
  try {
    const until = now + 6 * 3_600;
    const accounts = [
      { ...projectAccounts[0]!, reserve: { shape: "pace" as const, percent: 5, daytime: null, active: true, usedPercent: 63, resetsAt: now + 4 * 86_400, pacePerDay: 7.9, todaySpend: 8.1, blocks: true, until } },
      { ...projectAccounts[1]!, reserve: { shape: "ceiling" as const, percent: 85, daytime: { start: 8, end: 23 }, active: false, usedPercent: 88, resetsAt: now + 86_400, pacePerDay: null, todaySpend: null, blocks: false, until: null } },
    ];
    const view = await mount(state(login(), { accounts, active: "acc-a", engine: "codex" }), "header");
    mounted.push(view);
    const line = (id: string) => view.host.querySelector(`[data-account-reserve="${id}"]`)!;
    const words = (key: Parameters<typeof translate>[1], params: Record<string, string | number> = {}) => translate(locale, key, params);
    const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
    const decimal = locale === "uk" ? "," : ".";
    const holding = words("accounts.reserve.holdingUntil", { time: formatResetClock(until, now) });
    // Two facts at most: the setting, and today's spend against the pace in the locale's decimals. The hold is not on the line.
    expect(line("acc-a").getAttribute("data-account-reserve-blocks")).toBe("true");
    expect(line("acc-a").textContent).toBe([words("accounts.reserve.paceLine", { percent: 5 }), words("accounts.reserve.today", { spend: `8${decimal}1`, pace: `7${decimal}9` })].join(" · "));
    expect(line("acc-a").textContent).not.toContain(holding);
    expect(line("acc-a").className).toContain("text-muted");
    // The hours join the setting in one clause, the range held together by word joiners.
    expect(line("acc-b").getAttribute("data-account-reserve-blocks")).toBeNull();
    expect(line("acc-b").textContent).toBe(words("accounts.reserve.ceilingLineNights", { percent: 85, range: "08:00\u2060–\u206023:00" }));
    // Status as a dot: amber while the reserve holds, the hold on its own popover line, no pill.
    const dot = (id: string) => view.host.querySelector<HTMLButtonElement>(`[data-account-row="${id}"] [data-account-status]`)!;
    expect(dot("acc-a").getAttribute("data-account-status-tone")).toBe("warning");
    expect(dot("acc-a").getAttribute("aria-label")).toContain(holding);
    expect(dot("acc-b").getAttribute("data-account-status-tone")).not.toBe("warning");
    flushSync(() => { dot("acc-a").click(); });
    const popover = document.body.querySelector('[data-account-status-popover="acc-a"]')!;
    expect(popover.querySelector("[data-account-status-hold]")?.textContent).toBe(capital(holding));
    expect(popover.textContent).not.toContain(words("accounts.reserve.label"));
    // An open row's selects say the setting and its hours, so the line keeps only the pace.
    openRow(view.host, "acc-a");
    expect(line("acc-a").textContent).toBe(capital(words("accounts.reserve.today", { spend: `8${decimal}1`, pace: `7${decimal}9` })));
    openRow(view.host, "acc-b");
    expect(view.host.querySelector('[data-account-reserve="acc-b"]')).toBeNull();
  } finally { setLocale(previous); }
});

test("the open row sets the reserve and its hours through the operator route, and says running turns continue", async () => {
  const patches: unknown[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    patches.push({ url: String(_input), method: init?.method, body: JSON.parse(String(init?.body)) });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  let reads = 0;
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a", engine: "codex", refresh: async () => { reads += 1; return true; } }), "header");
    mounted.push(view);
    openRow(view.host, "acc-a");
    const select = view.host.querySelector<HTMLSelectElement>('[data-account-reserve-select="acc-a"]')!;
    expect(select.value).toBe("none");
    // The hours control and the running-turns line appear only once there is a reserve to apply.
    expect(view.host.querySelector('[data-account-reserve-daytime="acc-a"]')).toBeNull();
    expect(view.host.querySelector('[data-account-reserve-scope]')).toBeNull();
    choose(select, "ceiling:85");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.host.querySelector('[data-account-reserve-scope]')?.textContent).toBe(translate(getLocale(), "accounts.reserve.scope"));
    choose(view.host.querySelector<HTMLSelectElement>('[data-account-reserve-daytime="acc-a"]')!, "8-23");
    await new Promise((resolve) => setTimeout(resolve, 0));
    choose(view.host.querySelector<HTMLSelectElement>('[data-account-reserve-select="acc-a"]')!, "none");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(patches).toEqual([
      { url: "/api/accounts/reserve", method: "PATCH", body: { engine: "codex", accountId: "acc-a", reserve: { shape: "ceiling", percent: 85, daytime: null } } },
      { url: "/api/accounts/reserve", method: "PATCH", body: { engine: "codex", accountId: "acc-a", reserve: { shape: "ceiling", percent: 85, daytime: { start: 8, end: 23 } } } },
      { url: "/api/accounts/reserve", method: "PATCH", body: { engine: "codex", accountId: "acc-a", reserve: null } },
    ]);
    expect(reads).toBe(3);
  } finally { globalThis.fetch = saved; }
});

test("a Claude row sets its reserve on the Claude engine through the same control", async () => {
  const patches: unknown[] = [];
  const saved = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    patches.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a", engine: "claude", refresh: async () => true }), "header");
    mounted.push(view);
    openRow(view.host, "acc-a");
    choose(view.host.querySelector<HTMLSelectElement>('[data-account-reserve-select="acc-a"]')!, "ceiling:85");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(patches).toEqual([{ engine: "claude", accountId: "acc-a", reserve: { shape: "ceiling", percent: 85, daytime: null } }]);
  } finally { globalThis.fetch = saved; }
});

test("a refused reserve save shows an alert and returns the choice to what is on record", async () => {
  const saved = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ error: "only the operator may change an account reserve" }), { status: 403, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
  try {
    const view = await mount(state(login(), { accounts: projectAccounts, active: "acc-a", engine: "codex" }), "header");
    mounted.push(view);
    openRow(view.host, "acc-a");
    choose(view.host.querySelector<HTMLSelectElement>('[data-account-reserve-select="acc-a"]')!, "pace:5");
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(view.host.querySelector('[data-account-reserve-failed][role="alert"]')?.textContent).toBe(translate(getLocale(), "accounts.reserve.saveFailed"));
    expect(view.host.querySelector<HTMLSelectElement>('[data-account-reserve-select="acc-a"]')!.value).toBe("none");
  } finally { globalThis.fetch = saved; }
});
