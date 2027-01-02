import { soloReader } from "@/test-helpers/soloReader";
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import { OPEN_KEYS_EVENT, type OpenKeysRequest } from "@/components/keys/openKeys";
import type { MemorySourceView } from "@/lib/memory/viewTypes";
import { MemorySourceRow } from "./MemorySourceRow";
import { MemoryPanel, MemoryReadingProvider, MemoryStateWord } from "./MemoryPage";

/* Shared memory's page of the header menu, over a stub of the product's own
   endpoint. A missing key opens «Keys» on the OpenRouter key. */

soloReader();
const dom = new Window();
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator,
  localStorage: dom.localStorage, Node: dom.Node, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, CustomEvent: dom.CustomEvent });
installActEnv();
const originalFetch = globalThis.fetch;
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount()); root = undefined;
  globalThis.fetch = originalFetch; document.body.innerHTML = "";
  localStorage.clear(); setLocale("en");
});

const COUNTS = { decisions: 214, delivered: 61, prepared: 69, noCandidates: 48, noMatches: 97, skipped: 12, failed: 5 };
const ZERO = { decisions: 0, delivered: 0, prepared: 0, noCandidates: 0, noMatches: 0, skipped: 0, failed: 0 };
type Handler = (url: string, init?: RequestInit) => unknown;
/** Answers memory at `/api/memory/settings`; a Response passes through. */
function serve(memory: Handler) {
  globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
    const url = String(input);
    expect(url).toContain("/api/memory/settings");
    const answer = await memory(url, init);
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
}
async function render(project = "fixture-project") {
  const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => {
    root!.render(<MemoryReadingProvider project={project}><MemoryStateWord /><MemoryStateWord short /><MemoryPanel /></MemoryReadingProvider>);
  });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host;
}
const view = (state: "working" | "off" | "noKey" | "capped", extra: object = {}) => ({
  enabled: state !== "off",
  reasons: [...(state === "off" ? ["projectOff"] : []), ...(state === "noKey" || state === "capped" ? [state] : [])],
  keySource: state === "noKey" ? null : "file", capUsd: 5, spentUsd: state === "capped" ? 5 : state === "noKey" ? 0 : 1.214, month: "2026-10",
  counts: state === "noKey" ? ZERO : COUNTS, ...extra,
});
const switchOf = (host: HTMLElement) => host.querySelector<HTMLButtonElement>("[data-memory-switch]")!;

for (const lang of ["en", "uk"] as const) test(`${lang}: each state reads as a word beside its dot, and the page agrees with it`, async () => {
  setLocale(lang);
  for (const state of ["working", "off", "noKey", "capped"] as const) {
    serve(() => view(state));
    const host = await render();
    const word = host.querySelector("[data-memory-state]")!;
    expect(word.getAttribute("data-memory-state")).toBe(state);
    const date = lang === "uk" ? "1 листопада" : "November 1";
    expect(word.textContent).toBe(state === "working" ? translate(lang, "memoryState.working", { count: 61 })
      : state === "capped" ? translate(lang, "memoryState.capped", { date }) : translate(lang, `memoryState.${state}`));
    expect(host.querySelectorAll("[data-memory-state]")[1]!.textContent).toBe(translate(lang, "memoryState.short", { state: translate(lang, `memoryState.short.${state}`) }));
    expect(switchOf(host).getAttribute("aria-checked")).toBe(String(state !== "off"));
    const reason = host.querySelector("[data-memory-reason]");
    expect(reason?.getAttribute("data-memory-reason") ?? null).toBe(state === "noKey" || state === "capped" ? state : null);
    if (state === "capped") expect(reason!.textContent).toBe(translate(lang, "memoryPage.reason.capped", { cap: "$5", date }));
    /* A blocked switch that is on turns amber, so it does not read as working. */
    expect(switchOf(host).querySelector("span")!.className.includes("bg-warning")).toBe(state === "noKey" || state === "capped");
    /* A blocked month of zeros is hidden; the rest show three numbers. */
    expect(host.querySelector("[data-memory-numbers]") !== null).toBe(state !== "noKey");
    expect(host.textContent).not.toContain("Jev");
    expect(host.textContent).not.toMatch(/decisions|2026-10|\$\d+\.\d{3}/);
    act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  }
});

for (const lang of ["en", "uk"] as const) test(`${lang}: the numbers, the month and the five counters behind Details`, async () => {
  setLocale(lang);
  serve(() => view("working"));
  const host = await render();
  const numbers = [...host.querySelectorAll("[data-memory-numbers] b")].map(node => node.textContent);
  expect(numbers).toEqual(["61", "214", "$1.21"]);
  expect(host.querySelector("[data-memory-numbers]")!.textContent).toContain(translate(lang, "memoryPage.spentOf", { cap: "$5" }));
  /* In the menu, Details ends the scope's line. */
  expect(host.querySelector("[data-memory-scope]")!.textContent).toBe(`${translate(lang, "memoryPage.scope", { month: lang === "uk" ? "жовтень" : "October" })} ${translate(lang, "memoryPage.details")}`);
  expect(host.querySelector("[data-memory-scope] [data-memory-details]")).not.toBeNull();
  expect(host.querySelector("[data-memory-table]")).toBeNull();
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-memory-details]")!.click(); });
  const cells = [...host.querySelectorAll("[data-memory-table] dt, [data-memory-table] dd")].map(node => node.textContent);
  expect(cells).toEqual([
    translate(lang, "memoryPage.picked"), "69", translate(lang, "memoryPage.noCandidates"), "48", translate(lang, "memoryPage.noMatches"), "97",
    translate(lang, "memoryPage.skipped"), "12", translate(lang, "memoryPage.failed"), "5",
  ]);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: without a key, «Open Keys» asks for «Keys» on the OpenRouter key, and a key saved there lifts the block`, async () => {
  setLocale(lang);
  let saved = false;
  serve(() => view(saved ? "working" : "noKey"));
  const asked: OpenKeysRequest[] = [];
  const listen = (event: Event) => asked.push((event as CustomEvent<OpenKeysRequest>).detail);
  window.addEventListener(OPEN_KEYS_EVENT, listen);
  try {
    const host = await render();
    const reason = host.querySelector("[data-memory-reason]")!;
    expect(reason.textContent).toContain(translate(lang, "memoryPage.reason.noKey"));
    /* The field that was here moved to «Keys»: one place keys are entered. */
    expect(reason.querySelector("input")).toBeNull();
    const button = reason.querySelector<HTMLButtonElement>("[data-memory-enter-key]")!;
    expect(button.textContent).toBe(translate(lang, "keys.open"));
    await act(async () => { button.click(); });
    expect(asked).toEqual([{ key: "openrouter" }]);
    expect(host.querySelector("input")).toBeNull();
    saved = true;
    await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); await new Promise(resolve => setTimeout(resolve, 0)); });
    expect(host.querySelector("[data-memory-state]")!.getAttribute("data-memory-state")).toBe("working");
    expect(host.querySelector("[data-memory-reason]")).toBeNull();
  } finally {
    window.removeEventListener(OPEN_KEYS_EVENT, listen);
  }
});

for (const lang of ["en", "uk"] as const) test(`${lang}: unavailable status keeps the saved switch usable through GET and PUT`, async () => {
  setLocale(lang);
  let enabled = true;
  serve((_url, init) => {
    if (init?.method === "PUT") enabled = JSON.parse(String(init.body)).enabled;
    return { enabled, status: "unavailable" };
  });
  const host = await render();
  const control = switchOf(host);
  expect(control.disabled).toBe(false); expect(control.getAttribute("aria-checked")).toBe("true");
  await act(async () => { control.click(); });
  expect(enabled).toBe(false); expect(control.getAttribute("aria-checked")).toBe("false"); expect(control.disabled).toBe(false);
  expect(host.querySelector("[data-memory-reason]")?.textContent).toBe(translate(lang, "memoryPage.reason.unknown"));
  expect(host.querySelector("[data-memory-state]")!.getAttribute("data-memory-state")).toBe("unknown");
  expect(host.querySelector("[data-memory-numbers]")).toBeNull();
});

for (const lang of ["en", "uk"] as const) test(`${lang}: a failed PUT says so under the switch and keeps the saved state and numbers`, async () => {
  setLocale(lang);
  serve((_url, init) => init?.method === "PUT" ? Response.json({ error: "write_failed" }, { status: 500 }) : view("working"));
  const host = await render();
  const numbers = host.querySelector("[data-memory-numbers]")!.textContent;
  await act(async () => { switchOf(host).click(); });
  expect(switchOf(host).disabled).toBe(false); expect(switchOf(host).getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-memory-setting]")!.textContent).toContain(translate(lang, "memory.save.failed"));
  expect(host.querySelector("[data-memory-state]")!.getAttribute("data-memory-state")).toBe("working");
  expect(host.querySelector("[data-memory-numbers]")!.textContent).toBe(numbers);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: staging without a key directs the page to production and offers no way to enter one`, async () => {
  setLocale(lang);
  serve(() => ({ ...view("noKey"), reasons: ["noKey", "notOwner"], staging: true }));
  const host = await render();
  expect(host.querySelector("[data-memory-reason]")!.textContent).toBe(translate(lang, "memoryPage.reason.noKeyStaging"));
  expect(host.querySelector("[data-memory-enter-key]")).toBeNull();
  expect(host.querySelector("input")).toBeNull();
});

for (const enabled of [true, false]) test(`a previous release response keeps the project switch usable (${enabled})`, async () => {
  serve(() => ({ enabled, capUsd: 1, spentUsd: .002 }));
  const host = await render();
  const control = switchOf(host);
  expect(control.getAttribute("aria-checked")).toBe(String(enabled)); expect(control.disabled).toBe(false);
  expect(host.querySelector("[data-memory-reason]")?.textContent).toBe(translate("en", "memoryPage.reason.unknown"));
  expect(host.querySelector("[data-memory-numbers]")).toBeNull();
});

test("a completed toggle survives an older refresh, and a refresh asked for during a write runs once it settles", async () => {
  const state = (enabled: boolean) => ({ enabled, reasons: enabled ? [] : ["projectOff"], capUsd: 1, spentUsd: 0, month: "2026-10", counts: COUNTS });
  let getCalls = 0;
  let resolveStale!: (response: Response) => void, resolveWrite!: (response: Response) => void;
  const stale = new Promise<Response>(resolve => { resolveStale = resolve; });
  const write = new Promise<Response>(resolve => { resolveWrite = resolve; });
  /* The second read is the stale one; a read after the write answers what the write left. */
  serve((_url, init) => init?.method === "PUT" ? write : (++getCalls === 1 ? state(false) : getCalls === 2 ? stale : state(true)));
  const host = await render();
  expect(switchOf(host).getAttribute("aria-checked")).toBe("false");
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  expect(getCalls).toBe(2);
  await act(async () => { switchOf(host).click(); });
  /* Drawn at once and left usable (audit B19). */
  expect(switchOf(host).getAttribute("aria-checked")).toBe("true");
  expect(switchOf(host).disabled).toBe(false);
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  expect(getCalls).toBe(2);
  await act(async () => { resolveWrite(Response.json(state(true))); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(switchOf(host).getAttribute("aria-checked")).toBe("true");
  /* The refresh asked for during the write runs once it settles, and only once. */
  expect(getCalls).toBe(3);
  await act(async () => { resolveStale(Response.json(state(false))); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(switchOf(host).getAttribute("aria-checked")).toBe("true");
  expect(host.querySelector("[data-memory-state]")!.getAttribute("data-memory-state")).toBe("working");
});

for (const lang of ["en", "uk"] as const) test(`${lang}: a refresh that fails after a good read says so on the page and on both rows, and the next good read clears it`, async () => {
  setLocale(lang);
  let fail = false;
  serve(() => fail ? Response.json({ error: "read_failed" }, { status: 500 }) : view("working"));
  const host = await render();
  const words = () => [...host.querySelectorAll("[data-memory-state]")].map((word) => word.getAttribute("data-memory-state"));
  expect(words()).toEqual(["working", "working"]);
  expect(host.querySelector("[role=alert]")).toBeNull();

  fail = true;
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(words()).toEqual(["unknown", "unknown"]);
  expect(host.querySelector("[data-memory-page]")!.getAttribute("data-memory-tone")).toBe("unknown");
  expect(host.querySelector("[data-memory-page] [role=alert]")?.textContent).toBe(translate(lang, "memoryPage.reason.unknown"));
  expect(host.querySelector("[data-memory-numbers]")).toBeNull();
  /* The switch still shows the last setting read. */
  expect(switchOf(host).getAttribute("aria-checked")).toBe("true");

  fail = false;
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(words()).toEqual(["working", "working"]);
  expect(host.querySelector("[data-memory-page] [role=alert]")).toBeNull();
  expect(host.querySelector("[data-memory-reason]")).toBeNull();
  expect(host.querySelector("[data-memory-numbers]")).not.toBeNull();
});

for (const lang of ["en", "uk"] as const) for (const reason of ["noCandidates", "noMatches", "candidateTimeout", "late", "timeout", "failed", "unprovenOrigin", "delivered"] as const) test(`${lang}: the existing status row explains the last turn (${reason})`, async () => {
  setLocale(lang);
  serve(() => ({ enabled: true, reasons: [], lastTurn: reason }));
  const host = await render();
  expect(host.querySelector("[data-memory-status] [data-memory-last-turn]")?.textContent?.trim()).toBe(translate(lang, `memory.last.${reason}`));
  expect(host.querySelectorAll("[data-memory-status]")).toHaveLength(1);
});

/* Audit B19: the switch flips at once; a refusal flips it back and the row says so. */
test("a refused toggle flips the switch back and marks the row failed", async () => {
  let refuse: () => void = () => {};
  const puts: unknown[] = [];
  serve((_url, init) => init?.method === "PUT"
    ? (puts.push(JSON.parse(String(init.body))), new Promise<Response>((resolve) => { refuse = () => resolve(Response.json({ error: "busy" }, { status: 503 })); }))
    : view("off"));
  const host = await render();
  expect(switchOf(host).getAttribute("aria-checked")).toBe("false");
  await act(async () => { switchOf(host).click(); });
  expect(switchOf(host).getAttribute("aria-checked")).toBe("true");
  await act(async () => { switchOf(host).click(); });
  expect(puts).toEqual([{ project: "fixture-project", enabled: true }]);
  await act(async () => { refuse(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  expect(switchOf(host).getAttribute("aria-checked")).toBe("false");
  expect(host.textContent).toContain(translate("en", "memory.save.failed"));
});

/* The installation's own memory is on (memory-source-switch.md §2, item 8): the hook offers nothing. */
for (const lang of ["en", "uk"] as const) test(`${lang}: while Delegatus memory is on, the header, the hint and the last-message line say one thing once`, async () => {
  setLocale(lang);
  for (const { enabled, reasons, lastTurn } of [
    { enabled: true, reasons: ["memorySource"], lastTurn: "memorySource" },
    { enabled: true, reasons: ["memorySource"], lastTurn: "noMatches" },
    { enabled: true, reasons: ["memorySource", "noKey"], lastTurn: "noKey" },
    { enabled: false, reasons: ["projectOff", "memorySource"], lastTurn: "delivered" },
  ]) {
    serve(() => view("working", { enabled, reasons, lastTurn, provider: "openrouter", counts: ZERO, spentUsd: 0 }));
    const host = await render();
    const [word, short] = [...host.querySelectorAll("[data-memory-state]")];
    expect(word!.textContent).toBe(translate(lang, "memoryState.paused"));
    expect(short!.textContent).toBe(translate(lang, "memoryState.short", { state: translate(lang, "memoryState.short.paused") }));
    expect(word!.querySelector("span")!.className).not.toContain("bg-success");
    expect(host.querySelectorAll("[data-memory-paused]")).toHaveLength(1);
    expect(host.querySelector("[data-memory-setting] [role=status]")!.textContent).toBe(translate(lang, "memoryPage.paused"));
    expect(host.querySelector("[data-memory-last-turn]")).toBeNull();
    expect(host.querySelector("[data-memory-reason]")).toBeNull();
    expect(host.querySelector("[data-memory-numbers]")).toBeNull();
    expect(host.textContent).not.toMatch(/model|модел|Working|Працює|OpenRouter/);
    /* The project's own switch keeps its setting and stays usable for when picking resumes. */
    expect(switchOf(host).getAttribute("aria-checked")).toBe(String(enabled));
    expect(switchOf(host).disabled).toBe(false);
    expect(switchOf(host).querySelector("span")!.className.includes("bg-accent")).toBe(false);
    act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  }
});

/* The source's row stands under the page in the Settings window, and only its own reads see an import finish. */
const OFF: MemorySourceView = { choice: "engines", phase: null };
const IMPORTING: MemorySourceView = { choice: "delegatus", phase: "importing" };
const DRAINING: MemorySourceView = { choice: "delegatus", phase: "draining" };
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
/** The Settings window's memory section: `open` shows it, as pressing its row does. */
async function settings(source: () => unknown, memory: () => unknown) {
  globalThis.fetch = (async (input: unknown) => {
    const answer = await (String(input) === "/api/memory/source" ? source() : memory());
    return answer instanceof Response ? answer : Response.json(answer);
  }) as typeof fetch;
  const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  const draw = (open: boolean) => act(async () => {
    root!.render(<MemoryReadingProvider project="fixture-project"><MemoryStateWord />{open ? <><MemoryPanel /><MemorySourceRow readEveryMs={20} /></> : null}</MemoryReadingProvider>);
  });
  await draw(false); await settle();
  return { host, open: async () => { await draw(true); await settle(); }, poll: () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); }) };
}
const toneOf = (host: HTMLElement) => host.querySelector("[data-memory-state]")!.getAttribute("data-memory-state");
const failed = () => Response.json({ error: "read_failed" }, { status: 500 });
function expectPaused(host: HTMLElement, lang: "en" | "uk") {
  expect(toneOf(host)).toBe("paused");
  expect(host.querySelector("[data-memory-paused]")!.textContent).toBe(translate(lang, "memoryPage.paused"));
  expect(host.querySelector("[data-memory-last-turn]")).toBeNull();
  expect(host.querySelector("[data-memory-reason]")).toBeNull();
  expect(host.querySelector("[data-memory-page]")!.textContent).not.toMatch(/model|модел|Working|Працює|OpenRouter|OpenAI/);
}

for (const lang of ["en", "uk"] as const) test(`${lang}: an import that finishes with no press pauses the page on the row's first read, before the settings answer`, async () => {
  setLocale(lang);
  let source = IMPORTING, reads = 0;
  const later = Promise.withResolvers<unknown>();
  const { host, open } = await settings(() => source, () => ++reads === 1 ? view("working", { lastTurn: "late" }) : later.promise);
  expect(toneOf(host)).toBe("working");
  source = DRAINING;
  await open();
  expectPaused(host, lang);
  expect(reads).toBe(2);
  later.resolve(view("working", { reasons: ["memorySource"], lastTurn: "late", counts: ZERO }));
  await settle();
  expectPaused(host, lang);
});

test("an import that finishes while the page is open pauses it on the next poll, and a settings answer asked for earlier cannot undo it", async () => {
  let source = IMPORTING, reads = 0;
  const stale = Promise.withResolvers<unknown>();
  const { host, open, poll } = await settings(() => source, () => ++reads === 2 ? stale.promise : view("working", { reasons: source === DRAINING ? ["memorySource"] : [], lastTurn: "late" }));
  await open();
  expect(toneOf(host)).toBe("working");
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  source = DRAINING;
  await poll();
  expectPaused(host, "en");
  stale.resolve(view("working", { lastTurn: "late" }));
  await settle();
  expectPaused(host, "en");
  /* Unchanged polls ask for nothing more. */
  const asked = reads;
  await poll();
  expect(reads).toBe(asked);
});

test("picking resumes when the row sees the source switched back, and the pause it ended is not told as news", async () => {
  let source = DRAINING;
  const { host, open, poll } = await settings(() => source, () => view("working", { reasons: source === DRAINING ? ["memorySource"] : [], lastTurn: "memorySource" }));
  await open();
  expectPaused(host, "en");
  source = OFF;
  await poll();
  expect(toneOf(host)).toBe("working");
  expect(host.querySelector("[data-memory-setting] [role=status]")!.textContent).toBe(translate("en", "memoryPage.explains"));
  expect(host.querySelector("[data-memory-last-turn]")).toBeNull();
});

for (const lang of ["en", "uk"] as const) for (const [name, answer] of [["unavailable", () => ({ enabled: true, status: "unavailable" })], ["refused", failed]] as const) {
  test(`${lang}: settings ${name}: a known pause holds, and without one the page names no model`, async () => {
    setLocale(lang);
    /* The source's own row knows of the pause. */
    const known = await settings(() => DRAINING, answer);
    await known.open();
    expectPaused(known.host, lang);
    expect(known.host.querySelector("[data-memory-numbers]")).toBeNull();
    act(() => root?.unmount()); document.body.innerHTML = "";
    /* An earlier OpenAI reading knew of it, and the source has not said otherwise. */
    let reads = 0;
    const earlier = await settings(() => DRAINING, () => ++reads === 1 ? view("working", { reasons: ["memorySource"], provider: "openai" }) : answer());
    await earlier.open();
    await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
    await settle();
    expect(reads).toBe(2);
    expectPaused(earlier.host, lang);
    act(() => root?.unmount()); document.body.innerHTML = "";
    /* Nobody has said whether picking runs. */
    for (const source of [() => OFF, failed]) {
      const { host, open } = await settings(source, answer);
      await open();
      expect(toneOf(host)).toBe("unknown");
      expect(host.querySelector("[data-memory-page] [data-memory-reason]")!.textContent).toBe(translate(lang, "memoryPage.reason.unknown"));
      expect(host.querySelector("[data-memory-page]")!.textContent).not.toMatch(/model|модел|OpenRouter|OpenAI/);
      act(() => root?.unmount()); document.body.innerHTML = "";
    }
    root = undefined;
  });
}

test("until the first settings answer the page says it is loading and names no model", async () => {
  serve(() => new Promise(() => undefined));
  const host = await render();
  expect(host.querySelector("[data-memory-setting] [role=status]")!.textContent).toBe(translate("en", "common.loading"));
  expect(host.textContent).not.toMatch(/model|OpenRouter/);
});
