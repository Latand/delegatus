import { afterEach, beforeEach, expect, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";

import type { AsksYouSettingView } from "@/lib/asks/types";

/* The "Asks you" switch (docs/research/attention-classifier.md §7): off by
   default, its hint says what leaves the machine and to whom, it cannot be
   turned on with no key and no sign-in at all, and once on it shows this
   month's spend against the cap. */

const dom = new HappyWindow({ url: "http://127.0.0.1:8899/" });
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, CustomEvent: dom.CustomEvent });

const { AsksYouRow } = await import("./AsksYouRow");
const { OPEN_KEYS_EVENT, settleKeys } = await import("./keys/openKeys");
const { setLocale, translate } = await import("@/lib/i18n");
const { resetAsksYouSettingForTests } = await import("./asksYouSetting");

const realFetch = globalThis.fetch;
let root: Root | null = null;
let view: AsksYouSettingView;
let writes: unknown[] = [];
let onLeave: (() => void) | undefined;

function settingView(overrides: Partial<AsksYouSettingView> = {}): AsksYouSettingView {
  return { enabled: false, keySource: "file", keyPath: "$HOME/.config/agent-log-viewer/openrouter-api-key", month: "2026-09", spentUsd: 0, capUsd: 1, calls: 0, capped: 0, ...overrides };
}

beforeEach(() => {
  writes = [];
  view = settingView();
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input) !== "/api/asks-you") return new Response("{}", { status: 404 });
    if (init?.method === "PUT") {
      const body = JSON.parse(String(init.body)) as { enabled: boolean };
      writes.push(body);
      view = { ...view, enabled: body.enabled };
    }
    return new Response(JSON.stringify({ ok: true, ...view }));
  }) as typeof fetch;
});

afterEach(() => {
  flushSync(() => root?.unmount());
  root = null;
  resetAsksYouSettingForTests();
  settleKeys();
  setLocale("en");
  onLeave = undefined;
  globalThis.fetch = realFetch;
  document.body.replaceChildren();
});

function mount(): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root!.render(<AsksYouRow variant="menu" onLeave={() => onLeave?.()} />));
  return host;
}

async function settle(): Promise<void> {
  for (let index = 0; index < 5; index += 1) await Bun.sleep(5);
}

test("is off by default and says what turning it on sends, and where", async () => {
  const host = mount();
  await settle();
  const toggle = host.querySelector("[data-asks-you-switch]") as HTMLButtonElement;
  expect(host.querySelector("[data-asks-you]")!.getAttribute("data-asks-you")).toBe("off");
  expect(toggle.getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain("Off, for all projects. When on, the last message of each agent's turn is sent to OpenRouter");
  expect(host.querySelector("[data-asks-you-keys]")).toBeNull();

  toggle.click();
  await settle();
  expect(writes).toEqual([{ enabled: true }]);
  expect(toggle.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("This month $0.00 of $1.00.");
});

for (const lang of ["en", "uk"] as const) for (const [provider, name] of [["openai", "OpenAI"], ["openrouter", "OpenRouter"], ["chatgpt-plan", "ChatGPT"]] as const) test(`${lang}: with ${provider} serving, the line names it, off and on, and asks for no key`, async () => {
  setLocale(lang);
  view = settingView({ provider, keySource: provider === "chatgpt-plan" ? "plan" : "file", planAvailable: provider === "chatgpt-plan", spentUsd: 0.5 });
  const host = mount();
  await settle();
  expect(host.textContent).toContain(translate(lang, "asksYou.off", { provider: name }));
  const toggle = host.querySelector("[data-asks-you-switch]") as HTMLButtonElement;
  expect(toggle.disabled).toBe(false);
  toggle.click();
  await settle();
  const money = new Intl.NumberFormat(lang, { style: "currency", currency: "USD" });
  /* The plan adds no charge, so its line shows no spend. */
  expect(host.textContent).toContain(provider === "chatgpt-plan" ? translate(lang, "asksYou.onPlan") : translate(lang, "asksYou.on", { provider: name, spent: money.format(0.5), cap: money.format(1) }));
  expect(host.querySelector("[data-asks-you-keys]")).toBeNull();
  for (const other of ["OpenAI", "OpenRouter", "ChatGPT"].filter((candidate) => candidate !== name)) expect(host.textContent).not.toContain(other);
});

for (const lang of ["en", "uk"] as const) for (const enabled of [false, true]) test(`${lang}: with nothing set up (${enabled ? "on" : "off"}), one line names all three ways and «Open Keys» asks for no particular key`, async () => {
  setLocale(lang);
  view = settingView({ enabled, provider: null, keySource: null, keyPath: "" });
  const asked: unknown[] = [];
  onLeave = () => asked.push("menu closed");
  const listen = (event: Event) => asked.push((event as CustomEvent).detail);
  window.addEventListener(OPEN_KEYS_EVENT, listen);
  try {
    const host = mount();
    await settle();
    expect(host.querySelector("[role=status]")!.textContent).toBe(translate(lang, "asksYou.noKey"));
    expect(host.textContent).toMatch(/OpenAI.*ChatGPT.*OpenRouter/);
    expect(host.textContent).not.toMatch(/OPENROUTER_API_KEY|openrouter-api-key/);
    const toggle = host.querySelector("[data-asks-you-switch]") as HTMLButtonElement;
    /* Off it cannot be turned on; on it can still be turned off, and reads as not working. */
    expect(toggle.disabled).toBe(!enabled);
    expect(toggle.querySelector("span")!.className.includes("bg-warning")).toBe(enabled);
    const open = host.querySelector("[data-asks-you-keys]") as HTMLButtonElement;
    expect(open.textContent).toBe(translate(lang, "keys.open"));
    open.click();
    /* The menu is closed first, so it does not stand over the window that opens. */
    expect(asked).toEqual(["menu closed", { key: null }]);
  } finally { window.removeEventListener(OPEN_KEYS_EVENT, listen); }
});

test("a spent cap says so", async () => {
  view = settingView({ enabled: true, provider: "openai", spentUsd: 1, capped: 3 });
  const host = mount();
  await settle();
  expect(host.textContent).toContain("This month's cap is reached ($1.00 of $1.00)");
});

test("a spent cap says nothing while a signed-in plan takes the messages", async () => {
  view = settingView({ enabled: true, provider: "chatgpt-plan", keySource: "plan", planAvailable: true, spentUsd: 1, capped: 3 });
  const host = mount();
  await settle();
  expect(host.textContent).toContain(translate("en", "asksYou.onPlan"));
  expect(host.textContent).not.toContain("cap is reached");
});
