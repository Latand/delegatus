import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import { OPEN_KEYS_EVENT, type OpenKeysRequest } from "@/components/keys/openKeys";
import { MemoryPanel, MemoryReadingProvider, MemoryStateWord } from "./MemoryPage";

/* Shared memory's page of the header menu, over a stub of the product's own
   endpoint. With no key and no sign-in at all, one quiet line names what would
   serve it and opens «Keys». */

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
    /* Nothing set up is a quiet line; only the cap keeps the amber box. */
    if (reason) expect(reason.className.includes("bg-warning-soft")).toBe(state === "capped");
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

for (const lang of ["en", "uk"] as const) test(`${lang}: with nothing set up, one line names all three ways, «Open Keys» asks for «Keys» on no particular key, and a key saved there lifts it`, async () => {
  setLocale(lang);
  let saved = false;
  serve(() => view(saved ? "working" : "noKey"));
  const asked: OpenKeysRequest[] = [];
  const listen = (event: Event) => asked.push((event as CustomEvent<OpenKeysRequest>).detail);
  window.addEventListener(OPEN_KEYS_EVENT, listen);
  try {
    const host = await render();
    const reason = host.querySelector("[data-memory-reason]")!;
    expect(reason.textContent).toBe(translate(lang, "memoryPage.reason.noKey") + translate(lang, "keys.open"));
    expect(reason.textContent).toMatch(/OpenAI.*ChatGPT.*OpenRouter/);
    expect(host.querySelectorAll("[data-memory-reason]")).toHaveLength(1);
    /* The field that was here moved to «Keys»: one place keys are entered. */
    expect(reason.querySelector("input")).toBeNull();
    const button = reason.querySelector<HTMLButtonElement>("[data-memory-enter-key]")!;
    expect(button.textContent).toBe(translate(lang, "keys.open"));
    await act(async () => { button.click(); });
    expect(asked).toEqual([{ key: null }]);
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

const TOLD = ["delivered", "noCandidates", "noMatches", "candidateTimeout", "late", "timeout", "failed", "cancelled", "invalidTurn", "unprovenOrigin", "ledgerPending", "memorySource"] as const;
for (const lang of ["en", "uk"] as const) test(`${lang}: the status row says what happened to the last message, in words of its own for each outcome`, async () => {
  setLocale(lang);
  const said: string[] = [];
  for (const reason of TOLD) {
    serve(() => ({ enabled: true, reasons: [], lastTurn: reason }));
    const host = await render();
    const line = host.querySelector("[data-memory-status] [data-memory-last-turn]")!.textContent!.trim();
    expect(line).toBe(translate(lang, `memory.last.${reason}`));
    expect(line).not.toMatch(/memory\.last|OpenRouter|OpenAI/);
    /* No line speaks of a delivery being confirmed, which the operator can neither see nor act on. */
    if (reason !== "unprovenOrigin") expect(line).not.toMatch(/confirm|підтверд/i);
    /* The pause by the installation's choice names the switch that sets it, on this same page. */
    if (reason === "memorySource") expect(line).toContain(translate(lang, "memorySource.title"));
    expect(host.querySelectorAll("[data-memory-status]")).toHaveLength(1);
    said.push(line);
    act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  }
  expect(new Set(said).size).toBe(TOLD.length);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: the last message's line is absent when the page already says why, or the news is old`, async () => {
  setLocale(lang);
  const silent: object[] = [
    /* Old news: memory works now, whatever stopped it then. */
    ...["noKey", "capped", "notOwner", "projectOff"].map((lastTurn) => ({ enabled: true, reasons: [], lastTurn })),
    /* The page's own state says it: off, nothing set up, the cap, another release. */
    { enabled: false, reasons: ["projectOff"], lastTurn: "timeout" },
    ...["noKey", "capped", "notOwner"].map((reason) => ({ enabled: true, reasons: [reason], lastTurn: "timeout" })),
    { enabled: true, status: "unavailable", lastTurn: "timeout" },
    /* Memory picked whose arrival is not known: nothing to know or do. */
    ...["prepared", "unconfirmed"].map((lastTurn) => ({ enabled: true, reasons: [], lastTurn })),
  ];
  for (const answer of silent) {
    serve(() => answer);
    const host = await render();
    expect(host.querySelector("[data-memory-last-turn]")).toBeNull();
    act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  }
});

for (const lang of ["en", "uk"] as const) test(`${lang}: the switch's line names who the next message goes to, and no one before that is known`, async () => {
  setLocale(lang);
  for (const [provider, line] of [
    ["openai", translate(lang, "memoryPage.explains", { provider: "OpenAI" })],
    ["openrouter", translate(lang, "memoryPage.explains", { provider: "OpenRouter" })],
    ["chatgpt-plan", translate(lang, "memoryPage.plan.explains")],
    [undefined, translate(lang, "openaiServices.what.memory")],
  ] as const) {
    serve(() => view("working", { provider }));
    const host = await render();
    expect(host.querySelector("[data-memory-setting] [role=status]")!.textContent).toBe(line);
    expect(host.querySelector("[data-memory-reason]")).toBeNull();
    expect(host.querySelector("[data-memory-enter-key]")).toBeNull();
    act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  }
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
