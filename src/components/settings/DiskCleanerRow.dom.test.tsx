import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installActEnv } from "@/test-helpers/actEnv";

const dom = new Window({ url: "http://localhost" });
installActEnv();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, MouseEvent: dom.MouseEvent, localStorage: dom.localStorage, getComputedStyle: dom.getComputedStyle.bind(dom) });
const { DiskCleanerRow } = await import("./DiskCleanerRow");
const { setLocale, translate } = await import("@/lib/i18n");
const originalFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(async () => { if (root) await act(async () => root!.unmount()); root = undefined; document.body.innerHTML = ""; globalThis.fetch = originalFetch; setLocale("en"); });

type Override = { mode: "off" | "dry-run"; variable: "LLV_CLEANER" | "LLV_TEMP_SWEEP" };
const answer = (value: boolean | null, override: Override | null) => ({
  diskCleaner: value === null ? null : { value, changedAt: "2026-11-30T14:00:00Z" },
  diskCleanerEnvironment: override,
  diskCleanerMode: override?.mode === "off" || value === false ? "off" : override?.mode ?? "on",
});

function serve(state: { value: boolean | null; environment?: Override | null }) {
  const writes: unknown[] = [];
  const server = { refuse: false, writes };
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe("/api/operator/settings");
    if (init?.method === "PUT") {
      writes.push(JSON.parse(String(init.body)));
      if (server.refuse) return Response.json({}, { status: 500 });
      state.value = JSON.parse(String(init.body)).diskCleaner;
    }
    return Response.json(answer(state.value, state.environment ?? null));
  }) as unknown as typeof fetch;
  return server;
}

async function render() {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(<DiskCleanerRow />); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return () => document.querySelector<HTMLButtonElement>('[data-disk-cleaner-setting] [role="switch"]')!;
}

test.each(["en", "uk"] as const)("%s: the cleaner defaults on, switches off at once and reads back a refused write", async locale => {
  setLocale(locale);
  const state = { value: null as boolean | null };
  const server = serve(state);
  const toggle = await render();
  expect(toggle().getAttribute("aria-label")).toBe(translate(locale, "settings.general.cleaner"));
  expect(toggle().getAttribute("aria-checked")).toBe("true");
  await act(async () => { toggle().click(); });
  expect(server.writes).toEqual([{ diskCleaner: false }]);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  server.refuse = true;
  await act(async () => { toggle().click(); });
  expect(state.value).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate(locale, "settings.general.cleanerFailed"));
});

const mode = () => document.querySelector("[data-disk-cleaner-setting]")!.getAttribute("data-disk-cleaner-mode");

test("an invalid stored setting shows the cleaner off and the switch can replace it", async () => {
  const writes: unknown[] = [];
  globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
    if (init?.method !== "PUT") return Response.json({ ...answer(null, null), diskCleanerMode: "off" });
    writes.push(JSON.parse(String(init.body)));
    return Response.json(answer(true, null));
  }) as unknown as typeof fetch;
  const toggle = await render();
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  await act(async () => { toggle().click(); });
  expect(writes).toEqual([{ diskCleaner: true }]);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
});

test.each(["LLV_CLEANER", "LLV_TEMP_SWEEP"] as const)("%s turning the cleaner off locks the switch off and names the variable", async variable => {
  serve({ value: true, environment: { mode: "off", variable } });
  const toggle = await render();
  expect(toggle().disabled).toBe(true);
  expect(toggle().getAttribute("aria-checked")).toBe("false");
  expect(mode()).toBe("off");
  expect(document.body.textContent).toContain(translate("en", "settings.general.cleanerForced", { variable }));
});

test.each(["LLV_CLEANER", "LLV_TEMP_SWEEP"] as const)("a preview forced by %s is named and the switch still turns the cleaner off", async variable => {
  const state = { value: true as boolean | null, environment: { mode: "dry-run" as const, variable } };
  const server = serve(state);
  const toggle = await render();
  expect(mode()).toBe("dry-run");
  expect(document.body.textContent).toContain(translate("en", "settings.general.cleanerDryRun", { variable }));
  await act(async () => { toggle().click(); });
  expect(server.writes).toEqual([{ diskCleaner: false }]);
  expect(mode()).toBe("off");
});

test.each(["en", "uk"] as const)("%s: an unreadable setting stays disabled and reads again on request", async locale => {
  setLocale(locale);
  let fail = true;
  globalThis.fetch = (async () => fail ? Response.json({}, { status: 500 })
    : Response.json(answer(null, null))) as unknown as typeof fetch;
  const toggle = await render();
  expect(toggle().disabled).toBe(true);
  expect(document.querySelector('[role="alert"]')?.textContent).toBe(translate(locale, "settings.general.cleanerUnread"));
  fail = false;
  const retry = [...document.querySelectorAll<HTMLButtonElement>("button")].find(button => button.textContent === translate(locale, "settings.privacy.retry"))!;
  await act(async () => { retry.click(); });
  expect(toggle().disabled).toBe(false);
  expect(toggle().getAttribute("aria-checked")).toBe("true");
});
