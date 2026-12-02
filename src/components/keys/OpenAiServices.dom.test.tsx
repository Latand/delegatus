import { afterEach, beforeEach, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Window } from "happy-dom";
import { act, useState, useSyncExternalStore } from "react";
import type { Root } from "react-dom/client";

import type { MobileNav } from "@/components/mobile/mobileNav";
import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";

/*
 * What a saved OpenAI key serves (docs/design/openai-key-services.md, variant 3):
 * the list under the OpenAI row and each feature's page, over the real
 * `/api/openai-services`, `/api/keys`, ChatGPT plan and voice settings routes
 * and the real provider policy, in a throw-away config directory. The routes
 * receive the page's browser session so the UI reads the same policy as the
 * next request.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent,
  PointerEvent: dom.Event, localStorage: dom.localStorage,
});

const { createRoot } = await import("react-dom/client");
const { NextRequest } = await import("next/server");
const { KeysMenuPage } = await import("./KeysSection");
const { OpenAiFeaturePage, SERVICE_FEATURES, resetOpenAiServicesForTests } = await import("./OpenAiServices");
const { HeaderMenuPanel, HeaderMenuSheet } = await import("@/components/headerMenu/HeaderMenu");
const { SettingsWindowHost } = await import("@/components/settings/SettingsWindow");
const { MobileNavContext } = await import("@/components/mobile/mobileNav");
const { OPEN_KEYS_EVENT, onOpenKeys, serviceSettled, settleKeys } = await import("./openKeys");
const { invalidateLiveToken, prewarmLiveToken, useDictation } = await import("@/hooks/useDictation");
const transcribeToken = await import("@/app/api/transcribe/token/route");
const transcribeBackend = await import("@/app/api/transcribe/backend/route");
const { MicButtonView } = await import("@/components/MicButton");
const { VoiceStep } = await import("@/components/onboarding/VoiceStep");
const { VoiceSection } = await import("@/components/settings/VoiceSection");
const VoiceCompanionSetting = () => <VoiceSection sub={null} go={() => {}} back={() => {}} />;
const services = await import("@/app/api/openai-services/route");
const keysList = await import("@/app/api/keys/route");
const planStatus = await import("@/app/api/chatgpt-plan/route");
const keyWrite = await import("@/app/api/keys/[id]/route");
const voiceSettings = await import("@/app/api/voice-companion/settings/route");
const asksYouRoute = await import("@/app/api/asks-you/route");
const memorySettings = await import("@/app/api/memory/settings/route");
const { AsksYouRow, usd } = await import("@/components/AsksYouRow");
const { resetAsksYouSettingForTests } = await import("@/components/asksYouSetting");
const { MemoryPanel, MemoryReadingProvider } = await import("@/components/memory/MemoryPage");
const { asksYouSettingView } = await import("@/lib/asks/view");
const { writeAsksYouSettings } = await import("@/lib/asks/settings");
const { setSharedMemoryEnabled } = await import("@/lib/memory/settings");
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { configFilePath } = await import("@/lib/configDir");
const { CLASSIFIER_MODEL, resolveService } = await import("@/lib/openaiServices/policy");
const { PlanSession } = await import("@/lib/chatgptPlan/session");
const { clientId: planClient, now: planNow, planFixture } = await import("@/lib/chatgptPlan/plan.fixture");
const { LIVE_BACKEND_MODEL } = await import("@/lib/voiceCompanion/sessionConfig");
const { writeTtsBackend } = await import("@/lib/ttsBackend");
const { writeTranscribeBackend } = await import("@/lib/transcribeBackend");
const { CompanionStorage } = await import("@/lib/voiceCompanion/storage");
const { claimInstall, createInvite, redeemJoin } = await import("@/lib/team/members");
const { MEMBER_COOKIE } = await import("@/lib/team/sessions");
const { resetTeamStoreForTests, teamStore } = await import("@/lib/team/store");
const { createManagedCodexAccount } = await import("@/lib/accounts/codex");

/* Placeholders built at run time from runs of one character; a row shows only a masked tail. */
const OPENAI = ["sk", "proj", "2".repeat(48)].join("-");
const OPENAI_NEXT = ["sk", "proj", "3".repeat(48)].join("-");
const OPENROUTER = ["sk", "or", "v1", "0".repeat(64)].join("-");

const variables = ["XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME", "LLV_STAGING", "LLV_TTS_BACKEND", "LLV_TRANSCRIBE_BACKEND",
  "OPENAI_API_KEY", "OPENROUTER_API_KEY", "ELEVENLABS_API_KEY", "SONIOX_API_KEY", "FISH_AUDIO_API_KEY"];
let tmp: string, saved: Record<string, string | undefined>;
const file = (name: string, value: string) => { const target = configFilePath(name); fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, value, { mode: 0o600 }); };
/* The invented installation: OpenRouter, ElevenLabs and Soniox keys saved; dictation on Soniox, read aloud on ElevenLabs, voice on Codex V3. */
function seed() {
  file("openrouter-api-key", OPENROUTER);
  file("elevenlabs-api-key", `sk_${"1".repeat(48)}\n`);
  file("soniox-api-key", `${"4".repeat(64)}\n`);
  writeTtsBackend("elevenlabs");
  writeTranscribeBackend("soniox");
  new CompanionStorage().updateSettings({ backend: "codex" });
}
beforeEach(() => {
  saved = Object.fromEntries(variables.map((name) => [name, process.env[name]]));
  for (const name of variables) delete process.env[name];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "openai-services-dom-"));
  for (const name of ["XDG_CONFIG_HOME", "LLV_STATE_DIR", "LLV_CODEX_HOME", "LLV_CLAUDE_HOME"]) process.env[name] = path.join(tmp, name);
  resetTeamStoreForTests();
  seed();
});

/* `presented`: the token a request carried in its bearer header, to name the key it was minted from. */
type Call = { url: string; method: string; body: unknown; presented: string | null };
let calls: Call[] = [];
/* A choice's save held until the test lets it go, to see the optimistic choice and to answer out of order. */
let holdPut: ((release: () => void) => void) | null = null;
/* A switch's save («Asks you», memory) held after its route has answered: the server has already kept or refused it. */
let holdSwitch: ((release: () => void) => void) | null = null;
let refuse: ((call: Call) => Response | null) | null = null;
/* A vendor's token answer held the same way: the token route has already read the policy, and a key or a choice changes before the mint lands. */
let holdMint: ((release: () => void) => void) | null = null;
/* Every request the pages or the mic send, from the call until its answer has been read whole, and how many holds it waits on now:
   a vendor call a route makes is the route's child, so holding it holds the route's request too. */
type Owned = { held: number; parent: Owned | null };
const within = new AsyncLocalStorage<Owned>();
const owned = new Map<Promise<unknown>, Owned>();
const holds = new Set<() => void>();
let parked = () => {};
function own<T>(work: Promise<T>, state: Owned = { held: 0, parent: null }): Promise<T> {
  owned.set(work, state);
  work.then(() => owned.delete(work), () => owned.delete(work));
  return work;
}
/* The page reads an answer through these; each read is owned too, so the step after it starts while a request is still counted. */
function owning(response: Response): Response {
  for (const read of ["json", "text", "arrayBuffer"] as const) {
    const original = response[read].bind(response);
    Object.defineProperty(response, read, { value: () => own(original()) });
  }
  return response;
}
const hold = (state: Owned, gate: (release: () => void) => void) => new Promise<void>((resolve) => {
  const go = () => { holds.delete(go); for (let at: Owned | null = state; at; at = at.parent) at.held--; resolve(); };
  holds.add(go);
  for (let at: Owned | null = state; at; at = at.parent) at.held++;
  parked();
  gate(go);
});
/* The live tokens the token route minted at the vendors, each with the key it was minted from. */
const minted = new Map<string, string>();
const bearer = (init?: RequestInit) => {
  const headers = (init?.headers ?? {}) as Record<string, string>;
  return (headers.authorization ?? headers.Authorization ?? "").replace(/^Bearer /, "");
};
const origin = "http://127.0.0.1";
let memberCookie: string | undefined;
const browserRequest = (url: string, init?: RequestInit) => new NextRequest(origin + url, {
  method: init?.method ?? "GET",
  headers: { host: "127.0.0.1", origin, cookie: memberCookie ?? `llv_operator=${soloBrowserSession()}`, "content-type": String((init?.headers as Record<string, string> | undefined)?.["content-type"] ?? "application/json") },
  body: typeof init?.body === "string" ? init.body : undefined,
});
async function route(url: string, call: Call, state: Owned, init?: RequestInit): Promise<Response> {
  const refused = refuse?.(call);
  if (refused) return refused;
  if (url === "/api/openai-services") return call.method === "PUT" ? services.PUT(browserRequest(url, init)) : services.GET(browserRequest(url, init));
  if (url === "/api/keys") return keysList.GET(browserRequest(url, init));
  if (url === "/api/chatgpt-plan" && call.method === "GET") return planStatus.GET(browserRequest(url, init));
  if (url === "/api/chatgpt-plan" && call.method === "DELETE") return planStatus.DELETE(browserRequest(url, init));
  if (url.startsWith("/api/keys/")) {
    const params = { params: Promise.resolve({ id: url.slice("/api/keys/".length) }) };
    return call.method === "DELETE" ? keyWrite.DELETE(browserRequest(url, init), params) : keyWrite.PUT(browserRequest(url, init), params);
  }
  if (url === "/api/voice-companion/settings") return call.method === "PUT" ? voiceSettings.PUT(browserRequest(url, init)) : voiceSettings.GET(browserRequest(url, init));
  if (url === "/api/transcribe/token") return transcribeToken.POST(browserRequest(url, init));
  if (url === "/api/asks-you") return call.method === "PUT" ? asksYouRoute.PUT(browserRequest(url, init)) : asksYouRoute.GET();
  if (url.startsWith("/api/memory/settings")) return call.method === "PUT" ? memorySettings.PUT(browserRequest(url, init)) : memorySettings.GET(browserRequest(url, init));
  if (url === "/api/transcribe/backend") return call.method === "POST" ? transcribeBackend.POST(browserRequest(url, init)) : transcribeBackend.GET();
  /* Vendor stand-ins: only the transports leave this process in production. */
  if (holdMint && (url === "https://api.openai.com/v1/realtime/client_secrets" || url.startsWith("https://api.elevenlabs.io/"))) await hold(state, holdMint);
  if (url === "https://api.openai.com/v1/realtime/client_secrets") {
    const value = ["client", "secret", String(minted.size + 1)].join("-");
    minted.set(value, bearer(init));
    return Response.json({ value, expires_at: Math.floor(Date.now() / 1000) + 120 });
  }
  if (url === "https://api.openai.com/v1/realtime/calls") return new Response("v=0 answer-fixture");
  if (url.startsWith("https://api.elevenlabs.io/")) {
    const token = ["elevenlabs", "token", String(minted.size + 1)].join("-");
    minted.set(token, ((init?.headers ?? {}) as Record<string, string>)["xi-api-key"] ?? "");
    return Response.json({ token });
  }
  if (url === "/api/transcribe/diagnostics") return new Response(null, { status: 204 });
  if (url === "/api/transcribe") return Response.json({ text: "recorded speech" });
  return Response.json({ error: "not_found" }, { status: 404 });
}
async function answer(url: string, call: Call, state: Owned, init?: RequestInit): Promise<Response> {
  if (holdPut && (url === "/api/openai-services" && call.method === "PUT" || url === "/api/transcribe/backend" && call.method === "POST")) await hold(state, holdPut);
  const response = await route(url, call, state, init).then(owning);
  if (holdSwitch && call.method === "PUT" && (url === "/api/asks-you" || url.startsWith("/api/memory/settings"))) await hold(state, holdSwitch);
  return response;
}
function serve() {
  calls = [];
  globalThis.fetch = ((input: unknown, init?: RequestInit) => {
    const url = String(input);
    let body: unknown = null;
    if (typeof init?.body === "string") { try { body = JSON.parse(init.body); } catch { body = init.body; } }
    const call = { url, method: init?.method ?? "GET", body, presented: bearer(init) || null };
    calls.push(call);
    const state: Owned = { held: 0, parent: within.getStore() ?? null };
    return own(within.run(state, () => answer(url, call, state, init)), state);
  }) as typeof fetch;
}
/* Settled once every owned request has finished or is held by the test, after the code each answer resumed has run: one task turn lets that code send its next request. */
async function drain() {
  for (;;) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    const running = [...owned].filter(([, state]) => state.held === 0).map(([work]) => work);
    if (running.length === 0) return;
    await Promise.race([Promise.allSettled(running), new Promise<void>((resolve) => { parked = resolve; })]);
  }
}

const originalFetch = globalThis.fetch;
let roots: Root[] = [];
afterEach(async () => {
  /* Nothing the test sent may still write into its directory once the environment goes back. */
  holdPut = null; holdMint = null; holdSwitch = null;
  for (const go of [...holds]) go();
  await act(drain);
  act(() => { for (const root of roots) root.unmount(); }); roots = [];
  await act(drain);
  invalidateLiveToken(); minted.clear(); resetAsksYouSettingForTests(); resetOpenAiServicesForTests();
  /* An «Open Keys» request no menu took would open the next test's menu on «Keys». */
  settleKeys();
  document.body.innerHTML = ""; setLocale("en");
  globalThis.fetch = originalFetch; refuse = null; memberCookie = undefined;
  resetTeamStoreForTests();
  for (const [name, value] of Object.entries(saved)) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }
  fs.rmSync(tmp, { recursive: true, force: true });
});

const settle = () => act(drain);
async function mount(node: React.ReactNode) {
  const host = document.createElement("div"); document.body.appendChild(host);
  const root = createRoot(host); roots.push(root);
  await act(async () => { root.render(node); });
  await settle();
  return host;
}
const click = async (element: Element | null | undefined) => {
  expect(element).toBeTruthy();
  await act(async () => { (element as HTMLElement).click(); });
  await settle();
};
/* Visible words with every space, the no-break ones included, as one space. */
const norm = (text: string) => text.replace(/\s+/g, " ").trim();
const words = (element: Element | null | undefined) => norm(element?.textContent ?? "");
const say = (lang: "en" | "uk", key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => norm(translate(lang, key, params));
/* What the page says serves a feature: its selected choice. */
const SERVING_NAMES: Record<string, string> = { api: "OpenAI", openai: "OpenAI", codex: "Codex V3", soniox: "Soniox", elevenlabs: "ElevenLabs", openrouter: "OpenRouter", fishaudio: "Fish Audio", chatgpt: "ChatGPT", local: "Local" };
const serving = (page: Element) => SERVING_NAMES[page.querySelector("[data-openai-option][data-selected]")?.getAttribute("data-openai-option") ?? ""];
/** Each feature row as «feature: what serves it now», with «!» for a held choice. */
const listed = (host: HTMLElement) => [...host.querySelectorAll("[data-openai-service]")].map((row) =>
  `${row.getAttribute("data-openai-service")}: ${words(row.querySelector("[data-openai-service-now]"))}${row.hasAttribute("data-held") ? "!" : ""}`);
const option = (host: HTMLElement, id: string) => host.querySelector<HTMLElement>(`[data-openai-option='${id}']`)!;
const radio = (host: HTMLElement, id: string) => option(host, id).querySelector<HTMLInputElement>("input[type=radio]")!;
async function saveOpenAiKey(host: HTMLElement, value = OPENAI, id = "openai") {
  if (host.querySelector(`[data-keys-add='${id}']`)) await click(host.querySelector(`[data-keys-add='${id}']`));
  else { await click(host.querySelector(`[data-keys-more='${id}']`)); await click(host.querySelector(`[data-keys-row='${id}'] [data-keys-menu-item='replace']`)); }
  const input = host.querySelector<HTMLInputElement>(`[data-keys-field='${id}'] input`)!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.Event("input", { bubbles: true }) as unknown as Event);
  });
  await act(async () => { host.querySelector(`[data-keys-field='${id}'] form`)!.dispatchEvent(new dom.Event("submit", { bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
}
async function removeOpenAiKey(host: HTMLElement) {
  await click(host.querySelector("[data-keys-more='openai']"));
  await click(host.querySelector("[data-keys-menu-item='remove']"));
  expect(words(host.querySelector("[data-keys-remove] p"))).toBe(say("en", "keys.removeConfirm"));
  await click(host.querySelector("[data-keys-remove-go]"));
  await settle();
}

for (const lang of ["en", "uk"] as const) for (const size of ["menu", "sheet"] as const) test(`${lang} ${size}: the six features list under the OpenAI row and name what serves each now; the three classifiers follow a saved key and the other choices stay`, async () => {
  setLocale(lang);
  serve();
  const opened: string[] = [];
  const host = await mount(<KeysMenuPage size={size} onImport={() => {}} onOpenService={(feature) => opened.push(feature)} />);
  const plan = host.querySelector("[data-keys-row='openai']")!.nextElementSibling!;
  expect(plan.getAttribute("data-keys-row")).toBe("chatgpt-plan");
  expect(plan.getAttribute("data-chatgpt-plan-state")).toBe("off_unconfigured");
  expect(plan.nextElementSibling?.hasAttribute("data-openai-services")).toBe(true);
  expect(words(host.querySelector("[data-openai-services] p"))).toBe(say(lang, "openaiServices.group"));
  expect(listed(host)).toEqual(["asks: OpenRouter", "memory: OpenRouter", "rules: OpenRouter", "dictation: Soniox", "read: ElevenLabs", "voice: Codex V3"]);
  expect(host.querySelector("[data-openai-services-codex]")).toBeNull();
  await saveOpenAiKey(host);
  expect(host.querySelector("[data-keys-row='openai']")!.getAttribute("data-keys-source")).toBe("file");
  expect(listed(host)).toEqual(["asks: OpenAI", "memory: OpenAI", "rules: OpenAI", "dictation: Soniox", "read: ElevenLabs", "voice: Codex V3"]);
  expect(words(host.querySelector("[data-openai-services-codex]"))).toBe(say(lang, "openaiServices.codex"));
  /* The classifiers use key routing until chosen explicitly; no opt-in was saved. */
  expect(JSON.parse(fs.readFileSync(configFilePath("openai-services.json"), "utf8")).openai).toEqual({});
  await click(host.querySelector("[data-openai-service='dictation']"));
  expect(opened).toEqual(["dictation"]);
  expect(host.innerHTML).not.toContain("2".repeat(16));
});

test("pick OpenAI, remove the key, save it again: the list, the page and the policy agree at every step", async () => {
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await saveOpenAiKey(keys);
  for (const feature of ["dictation", "voice"] as const) {
    const page = await mount(<OpenAiFeaturePage feature={feature} />);
    const id = feature === "voice" ? "api" : "openai";
    expect(radio(page, id).disabled).toBe(false);
    /* Optimistic: the choice moves before the server answers. */
    let release = () => {};
    holdPut = (go) => { release = go; };
    await click(radio(page, id));
    expect(serving(page)).toBe("OpenAI");
    expect(radio(page, id).checked).toBe(true);
    holdPut = null;
    await act(async () => { release(); });
    await settle();
    expect(calls.filter((call) => call.method === "PUT" && call.url === "/api/openai-services").at(-1)!.body).toEqual({ feature, provider: id });
    expect(resolveService(feature).effective).toBe(id);
  }
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  await settle();
  expect(listed(keys)).toEqual(["asks: OpenAI", "memory: OpenAI", "rules: OpenAI", "dictation: OpenAI", "read: ElevenLabs", "voice: OpenAI"]);
  /* «Asks you» picked explicitly: away to OpenRouter and back, so the removal below holds a saved choice. */
  const picked = await mount(<OpenAiFeaturePage feature="asks" />);
  await click(radio(picked, "openrouter"));
  await click(radio(picked, "openai"));

  await removeOpenAiKey(keys);
  expect(keys.querySelector("[data-keys-row='openai']")!.getAttribute("data-keys-source")).toBe("missing");
  expect(words(keys.querySelector("[data-keys-row='openai'] [data-keys-note='removed']"))).toBe(say("en", "keys.removedNote"));
  /* A classifier with another provider reads as working; its held choice asks for nothing. */
  expect(listed(keys)).toEqual(["asks: OpenRouter!", "memory: OpenRouter", "rules: OpenRouter", "dictation: Soniox, no key!", "read: ElevenLabs", "voice: Codex V3, no key!"]);
  expect(keys.querySelector("[data-openai-service='asks'] [data-openai-service-now]")!.className).not.toContain("text-warning");
  expect(keys.querySelector("[data-openai-services-codex]")).toBeNull();
  const dictation = resolveService("dictation");
  expect(dictation).toMatchObject({ requested: "openai", effective: "soniox", held: true });
  /* The baseline's own credential, read in the same resolution. */
  expect(typeof dictation.apiKey).toBe("string");

  /* The page of a held feature: its previous provider serves it, and OpenAI waits for the key, amber, with the way to it. */
  const held = await mount(<OpenAiFeaturePage feature="dictation" />);
  expect(serving(held)).toBe("Soniox");
  expect(radio(held, "soniox").checked).toBe(true);
  expect(radio(held, "openai").disabled).toBe(true);
  expect(words(option(held, "openai").querySelector("[data-openai-option-reason='held']"))).toBe(say("en", "openaiServices.held"));
  const asked: unknown[] = [];
  window.addEventListener(OPEN_KEYS_EVENT, (event) => asked.push((event as CustomEvent).detail));
  const addKey = option(held, "openai").querySelector("[data-openai-add-key]")!;
  /* Beside the label, never inside it. */
  expect(addKey.closest("label")).toBeNull();
  await click(addKey);
  expect(asked).toEqual([{ key: "openai" }]);

  await saveOpenAiKey(keys);
  expect(listed(keys)).toEqual(["asks: OpenAI", "memory: OpenAI", "rules: OpenAI", "dictation: OpenAI", "read: ElevenLabs", "voice: OpenAI"]);
  expect(resolveService("voice").effective).toBe("api");
});

test("without a key the OpenAI choice is disabled with its reason and the way to the key, and a key-less provider says which key", async () => {
  serve();
  fs.rmSync(configFilePath("elevenlabs-api-key"));
  writeTtsBackend("soniox");
  const page = await mount(<OpenAiFeaturePage feature="read" />);
  expect([...page.querySelectorAll("[data-openai-option]")].map((node) => node.getAttribute("data-openai-option"))).toEqual(["elevenlabs", "soniox", "fishaudio", "openai"]);
  expect(serving(page)).toBe("Soniox");
  expect(radio(page, "openai").disabled).toBe(true);
  expect(words(option(page, "openai").querySelector("[data-openai-option-reason='unavailable']"))).toBe("No OpenAI key yet");
  expect(option(page, "openai").querySelector("[data-openai-add-key]")).not.toBeNull();
  expect(radio(page, "elevenlabs").disabled).toBe(true);
  expect(words(option(page, "elevenlabs").querySelector("[data-openai-option-reason]"))).toBe("No ElevenLabs key yet");
  /* Each option that lacks a key has its own way to it. */
  expect(option(page, "elevenlabs").querySelector("[data-openai-add-key]")?.getAttribute("data-openai-add-key")).toBe("elevenlabs");
  const asked: unknown[] = [];
  const listen = (event: Event) => asked.push((event as CustomEvent).detail);
  window.addEventListener(OPEN_KEYS_EVENT, listen);
  await click(option(page, "elevenlabs").querySelector("[data-openai-add-key]")!);
  window.removeEventListener(OPEN_KEYS_EVENT, listen);
  expect(asked).toEqual([{ key: "elevenlabs" }]);
  expect(radio(page, "soniox").checked).toBe(true);
});

test("read aloud on its legacy OpenAI default with no key: OpenAI stays checked and disabled, and no other provider is claimed", async () => {
  serve();
  fs.rmSync(configFilePath("tts-backend"));
  const page = await mount(<OpenAiFeaturePage feature="read" />);
  expect(serving(page)).toBe("OpenAI");
  expect(radio(page, "openai").checked).toBe(true);
  expect(radio(page, "openai").disabled).toBe(true);
  expect(words(option(page, "openai").querySelector("[data-openai-option-reason]"))).toBe("No OpenAI key yet");
});

test("a refused choice goes back to what the server last confirmed and says so in place", async () => {
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  const page = await mount(<OpenAiFeaturePage feature="memory" />);
  refuse = (call) => call.method === "PUT" ? Response.json({ error: "write_failed", code: "write_failed" }, { status: 500 }) : null;
  await click(radio(page, "openrouter"));
  expect(radio(page, "openai").checked).toBe(true);
  expect(serving(page)).toBe("OpenAI");
  expect(words(page.querySelector("[data-openai-feature-error][role=alert]"))).toBe(say("en", "openaiServices.saveFailed"));
  expect(resolveService("memory").effective).toBe("openai");
});

test("two quick choices reach the server in the order pressed: the page and the policy end on the last one", async () => {
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  const releases: Array<() => void> = [];
  holdPut = (go) => { releases.push(go); };
  await click(radio(page, "openai"));
  await click(radio(page, "elevenlabs"));
  expect(radio(page, "elevenlabs").checked).toBe(true);
  /* The second choice waits for the first: one write at a time. */
  expect(releases.length).toBe(1);
  await act(async () => { releases[0](); });
  await settle();
  expect(radio(page, "elevenlabs").checked).toBe(true);
  expect(releases.length).toBe(2);
  await act(async () => { releases[1](); });
  await settle();
  expect(calls.filter((call) => call.method === "PUT").map((call) => (call.body as { provider: string }).provider)).toEqual(["openai", "elevenlabs"]);
  expect(radio(page, "elevenlabs").checked).toBe(true);
  expect(serving(page)).toBe("ElevenLabs");
  expect(resolveService("dictation").effective).toBe("elevenlabs");
});

/* The ⋯ menu itself, on the desktop and in the phone's sheet: «Back» from a feature's page unmounts it, and the Keys list or the page opened again must still know the choice it made. */
/* The phone's sheet state, as the navigation store keeps it, and a window sized as a phone. */
function phoneNav() {
  let sheet: string | null = null;
  const watchers = new Set<() => void>();
  const set = (next: string | null) => { sheet = next; for (const watcher of watchers) watcher(); };
  return { subscribe: (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; }, getState: () => ({ sheet }), openSheet: (name: string) => set(name), closeSheet: () => set(null), leave: () => {} } as unknown as MobileNav;
}
const desktopMedia = window.matchMedia;
afterEach(() => {
  (window as unknown as { matchMedia: unknown }).matchMedia = desktopMedia;
  (globalThis as unknown as { matchMedia: unknown }).matchMedia = desktopMedia;
});
function phoneViewport() {
  const stub = (query: string) => ({ matches: true, media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } });
  (window as unknown as { matchMedia: unknown }).matchMedia = stub;
  (globalThis as unknown as { matchMedia: unknown }).matchMedia = stub;
}
/* The menu steps aside for the window, as the rail and the phone's sheet have it. */
function DesktopMenu({ project }: { project: string | null }) {
  const [open, setOpen] = useState(true);
  return <>{open ? <HeaderMenuPanel project={project} onClose={() => setOpen(false)} /> : null}<SettingsWindowHost project={project} /></>;
}
function PhoneMenu({ project, nav }: { project: string | null; nav: MobileNav }) {
  const sheet = useSyncExternalStore(nav.subscribe, () => nav.getState().sheet);
  return <>{sheet === "settings" ? null : <HeaderMenuSheet title="atlas" project={project} nav={nav} board={[]} onClose={() => {}} />}<SettingsWindowHost project={project} /></>;
}
const surfaces = {
  desktop: {
    node: (project: string | null = null) => <DesktopMenu project={project} />,
    keys: ["[data-rail-menu-settings]", "[data-rail-menu-keys]"],
    memory: ["[data-rail-menu-settings]", "[data-rail-menu-memory]"],
    back: "[data-settings-back]",
  },
  phone: {
    node: (project: string | null = null) => {
      phoneViewport();
      const nav = phoneNav();
      return <MobileNavContext.Provider value={nav}><PhoneMenu project={project} nav={nav} /></MobileNavContext.Provider>;
    },
    keys: ["[data-mobile2-menu-row='settings']", "[data-settings-section-row='keys']"],
    memory: ["[data-mobile2-menu-row='settings']", "[data-settings-section-row='memory']"],
    back: "[data-settings-back]",
  },
} as const;
async function openMenuOnKeys(where: keyof typeof surfaces) {
  await mount(surfaces[where].node());
  for (const selector of surfaces[where].keys) await click(document.querySelector(selector));
  expect(document.querySelector("[data-openai-services]")).not.toBeNull();
}
const back = (where: keyof typeof surfaces) => click(document.querySelector(surfaces[where].back));
const openFeature = (feature: string) => click(document.querySelector(`[data-openai-service='${feature}']`));
const asksRow = () => words(document.querySelector("[data-openai-service='asks'] [data-openai-service-now]"));
const page = () => document.querySelector<HTMLElement>("[data-openai-feature-page]")!;
const puts = () => calls.filter((call) => call.method === "PUT" && call.url === "/api/openai-services").map((call) => (call.body as { provider: string }).provider);

for (const where of ["desktop", "phone"] as const) test(`${where}: a choice still saving when «Back» is pressed shows in the Keys row, which names the provider the server confirmed once it lands or is refused`, async () => {
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  await openMenuOnKeys(where);
  expect(asksRow()).toBe("OpenAI");
  const releases: Array<() => void> = [];
  holdPut = (go) => { releases.push(go); };
  await openFeature("asks");
  await click(radio(page(), "openrouter"));
  await back(where);
  /* Pending: the list names the choice made on the page it left. */
  expect(asksRow()).toBe("OpenRouter");
  expect(releases.length).toBe(1);
  await act(async () => { releases.shift()!(); });
  await settle();
  expect(resolveService("asks").effective).toBe("openrouter");
  expect(asksRow()).toBe("OpenRouter");
  await openFeature("asks");
  expect(serving(page())).toBe("OpenRouter");

  /* A refused choice after «Back»: the list goes back to what the server confirmed. */
  refuse = (call) => call.method === "PUT" ? Response.json({ error: "write_failed", code: "write_failed" }, { status: 500 }) : null;
  await click(radio(page(), "openai"));
  await back(where);
  expect(asksRow()).toBe("OpenAI");
  await act(async () => { releases.shift()!(); });
  await settle();
  expect(resolveService("asks").effective).toBe("openrouter");
  expect(asksRow()).toBe("OpenRouter");
  await openFeature("asks");
  expect(serving(page())).toBe("OpenRouter");
  expect(radio(page(), "openrouter").checked).toBe(true);
});

for (const where of ["desktop", "phone"] as const) test(`${where}: choices made before and after «Back» and reopening reach the server in the order pressed, whatever order their saves are let go`, async () => {
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  await openMenuOnKeys(where);
  const releases: Array<() => void> = [];
  holdPut = (go) => { releases.push(go); };
  await openFeature("asks");
  await click(radio(page(), "openrouter"));
  await click(radio(page(), "openai"));
  await back(where);
  expect(asksRow()).toBe("OpenAI");
  await openFeature("asks");
  /* The reopened page shows the last press, still on its way. */
  expect(serving(page())).toBe("OpenAI");
  await click(radio(page(), "openrouter"));
  expect(serving(page())).toBe("OpenRouter");
  /* Let the saves go newest first, as far as any is held. */
  while (releases.length) {
    await act(async () => { releases.pop()!(); });
    await settle();
    expect(serving(page())).toBe("OpenRouter");
  }
  expect(puts()).toEqual(["openrouter", "openai", "openrouter"]);
  expect(resolveService("asks").effective).toBe("openrouter");
  expect(radio(page(), "openrouter").checked).toBe(true);
  await back(where);
  expect(asksRow()).toBe("OpenRouter");
});

test("a choice fixed by its variable disables every radio and shows that feature's lock sentence", async () => {
  process.env.LLV_TRANSCRIBE_BACKEND = "soniox";
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  expect(words(page.querySelector("[data-openai-feature-locked]"))).toBe(say("en", "onboarding.voice.locked"));
  expect([...page.querySelectorAll<HTMLInputElement>("[data-openai-option] input")].every((input) => input.disabled)).toBe(true);
  expect(calls.some((call) => call.method === "PUT")).toBe(false);
});

test("Voice Delegatus keeps its own «Show the voice» switch on its page", async () => {
  serve();
  const page = await mount(<OpenAiFeaturePage feature="voice" />);
  const enable = page.querySelector<HTMLButtonElement>("[data-openai-voice-enable]")!;
  expect(enable.getAttribute("aria-checked")).toBe("false");
  await click(enable);
  expect(new CompanionStorage().settings().enabled).toBe(true);
  expect(enable.getAttribute("aria-checked")).toBe("true");
  /* The switch shows the voice; it does not move the backend. */
  expect(resolveService("voice").effective).toBe("codex");
});

test("a team member's page has no list: the route refuses and the rest of «Keys» stays", async () => {
  const store = teamStore();
  const device = { surface: "desktop", browser: "chrome" } as const;
  const owner = claimInstall(store, "Owner fixture", device);
  const member = redeemJoin(store, createInvite(store, owner.member, null).code, "Member fixture", device);
  memberCookie = `${MEMBER_COOKIE}=${member.cookie}`;
  serve();
  const host = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  expect(host.querySelectorAll("[data-keys-source]")).toHaveLength(6);
  const plan = host.querySelector("[data-keys-row='chatgpt-plan']")!;
  expect(words(plan)).toContain(say("en", "chatgptPlan.ownerOnly"));
  expect(plan.querySelector("button")).toBeNull();
  expect(calls.some((call) => call.url === "/api/openai-services")).toBe(true);
  expect(host.querySelector("[data-openai-services]")).toBeNull();
});

test("a removal the server refuses keeps the key and says so in place", async () => {
  serve();
  file("openai-api-key", `${OPENAI}\n`);
  refuse = (call) => call.method === "DELETE" ? Response.json({ error: "the key could not be removed", code: "write_failed" }, { status: 500 }) : null;
  const host = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await removeOpenAiKey(host);
  expect(host.querySelector("[data-keys-row='openai']")!.getAttribute("data-keys-source")).toBe("file");
  expect(words(host.querySelector("[data-keys-remove-error][role=alert]"))).toBe(say("en", "keys.removeFailed"));
  expect(fs.readFileSync(configFilePath("openai-api-key"), "utf8")).toBe(`${OPENAI}\n`);
});

test("only a key saved here can be removed: a key set by its variable offers no Remove", async () => {
  process.env.OPENAI_API_KEY = OPENAI;
  serve();
  const host = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await click(host.querySelector("[data-keys-more='openai']"));
  expect([...host.querySelectorAll("[data-keys-row='openai'] [data-keys-menu-item]")].map((item) => item.getAttribute("data-keys-menu-item"))).toEqual(["masked"]);
  await click(host.querySelector("[data-keys-more='openrouter']"));
  expect([...host.querySelectorAll("[data-keys-row='openrouter'] [data-keys-menu-item]")].map((item) => item.getAttribute("data-keys-menu-item"))).toEqual(["masked", "replace"]);
});

/* ---- A held choice can be let go --------------------------------------- */

const fallbacks = { asks: "openrouter", memory: "openrouter", rules: "openrouter", dictation: "soniox", read: "elevenlabs", voice: "codex" } as const;
const fallbackNames = { asks: "OpenRouter", memory: "OpenRouter", rules: "OpenRouter", dictation: "Soniox", read: "ElevenLabs", voice: "Codex V3" } as const;
const openaiOf = (feature: keyof typeof fallbacks) => feature === "voice" ? "api" : "openai";

test("on every feature page a held choice can be let go: the provider serving it now is kept, and a saved key moves nothing back", async () => {
  /* Voice Delegatus's previous provider needs a Codex sign-in to be chosen. */
  fs.writeFileSync(path.join(createManagedCodexAccount("Fixture").home, "auth.json"), "{}\n");
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await saveOpenAiKey(keys);
  for (const feature of SERVICE_FEATURES) {
    const page = await mount(<OpenAiFeaturePage feature={feature} />);
    // The classifiers already use OpenAI by key routing; first choose their other
    // provider so choosing OpenAI records an explicit preference, like every other row.
    if (feature === "asks" || feature === "memory" || feature === "rules") await click(radio(page, "openrouter"));
    await click(radio(page, openaiOf(feature)));
  }
  await removeOpenAiKey(keys);
  expect(listed(keys).every((row) => row.endsWith("!"))).toBe(true);

  for (const feature of SERVICE_FEATURES) {
    const page = await mount(<OpenAiFeaturePage feature={feature} />);
    const previous = fallbacks[feature];
    expect(serving(page)).toBe(fallbackNames[feature]);
    expect(radio(page, previous).checked).toBe(true);
    expect(page.querySelector("[data-openai-option-reason='held']")).not.toBeNull();
    const puts = calls.filter((call) => call.method === "PUT").length;
    /* Keep the fallback explicitly. */
    await click(radio(page, previous));
    expect(calls.filter((call) => call.method === "PUT").slice(puts).map((call) => call.body)).toEqual([{ feature, provider: previous }]);
    expect(resolveService(feature)).toMatchObject({ requested: previous, effective: previous, held: false });
    expect(radio(page, previous).checked).toBe(true);
    expect(page.querySelector("[data-openai-option-reason='held']")).toBeNull();
    expect(page.querySelector("[data-openai-feature-error]")).toBeNull();
    /* Pressed again, a choice already kept sends nothing. */
    await click(radio(page, previous));
    expect(calls.filter((call) => call.method === "PUT").length).toBe(puts + 1);
  }
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  await settle();
  expect(listed(keys)).toEqual(["asks: OpenRouter", "memory: OpenRouter", "rules: OpenRouter", "dictation: Soniox", "read: ElevenLabs", "voice: Codex V3"]);
  expect(JSON.parse(fs.readFileSync(configFilePath("openai-services.json"), "utf8")).openai).toEqual({});

  await saveOpenAiKey(keys);
  expect(listed(keys)).toEqual(["asks: OpenRouter", "memory: OpenRouter", "rules: OpenRouter", "dictation: Soniox", "read: ElevenLabs", "voice: Codex V3"]);
  for (const feature of SERVICE_FEATURES) expect(resolveService(feature)).toMatchObject({ requested: fallbacks[feature], effective: fallbacks[feature], held: false });
});

test("the voice settings dialog lets a held API choice go: its checked Codex is sent, and a saved key keeps the call on Codex", async () => {
  fs.writeFileSync(path.join(createManagedCodexAccount("Fixture").home, "auth.json"), "{}\n");
  new CompanionStorage().updateSettings({ enabled: true });
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await saveOpenAiKey(keys);
  const voicePuts = () => calls.filter((call) => call.method === "PUT" && call.url === "/api/voice-companion/settings").map((call) => call.body);
  const backendSelect = (dialog: HTMLElement) => dialog.querySelector<HTMLSelectElement>("[data-voice-backend-select]")!;
  const chooseBackend = async (dialog: HTMLElement, id: "api" | "codex") => {
    await act(async () => { backendSelect(dialog).value = id; backendSelect(dialog).dispatchEvent(new dom.Event("change", { bubbles: true }) as unknown as Event); });
    await settle();
  };
  const stored = () => { const { backend, requestedBackend, held } = new CompanionStorage().settings(); return { backend, requestedBackend, held }; };

  /* Unheld, nothing offers to stay: the select shows the backend, and the other value is the choice. */
  let dialog = await mount(<VoiceCompanionSetting />);
  expect(backendSelect(dialog).value).toBe("codex");
  expect(dialog.querySelector("[data-voice-companion-stay]")).toBeNull();
  expect(voicePuts()).toEqual([]);
  await chooseBackend(dialog, "api");
  expect(voicePuts()).toEqual([{ backend: "api" }]);
  expect(stored()).toEqual({ backend: "api", requestedBackend: "api", held: false });

  await removeOpenAiKey(keys);
  expect(stored()).toEqual({ backend: "codex", requestedBackend: "api", held: true });
  dialog = await mount(<VoiceCompanionSetting />);
  expect(backendSelect(dialog).value).toBe("codex");
  /* The Codex serving it now is the one the select shows, and a select fires nothing on its own value: staying is a press of its own, sent to the server. */
  await click(dialog.querySelector("[data-voice-companion-stay]"));
  expect(voicePuts()).toEqual([{ backend: "api" }, { backend: "codex" }]);
  expect(stored()).toEqual({ backend: "codex", requestedBackend: "codex", held: false });
  expect(backendSelect(dialog).value).toBe("codex");
  expect(dialog.querySelector("[data-voice-companion-setting-error]")).toBeNull();
  /* A choice already kept offers nothing more. */
  expect(dialog.querySelector("[data-voice-companion-stay]")).toBeNull();

  await saveOpenAiKey(keys);
  expect(stored()).toEqual({ backend: "codex", requestedBackend: "codex", held: false });
  dialog = await mount(<VoiceCompanionSetting />);
  expect(backendSelect(dialog).value).toBe("codex");
});

/* ---- The mic spends no token minted under an earlier key or choice ------ */

/* Built on the page's own events: the hook listens with happy-dom's Event, which a native EventTarget refuses. */
const Target = dom.EventTarget as unknown as typeof EventTarget;
class ChannelFixture extends Target {
  sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close() { this.dispatchEvent(new dom.Event("close") as unknown as Event); }
  emit(value: unknown) { this.dispatchEvent(new dom.MessageEvent("message", { data: JSON.stringify(value) }) as unknown as Event); }
}
/* Set to keep the offer, or the microphone, waiting while the test changes a key or a choice. */
let offerGate: Promise<void> | null = null;
let micGate: Promise<void> | null = null;
const gate = () => { let open = () => {}; const shut = new Promise<void>((resolve) => { open = resolve; }); return { shut, open }; };
class PeerFixture extends Target {
  static all: PeerFixture[] = [];
  channel = new ChannelFixture();
  closed = false;
  connectionState = "new";
  constructor() { super(); PeerFixture.all.push(this); }
  createDataChannel() { return this.channel; }
  addTrack() {}
  async createOffer() { await offerGate; return { type: "offer", sdp: "v=0 offer-fixture" }; }
  async setLocalDescription() {}
  async setRemoteDescription() { queueMicrotask(() => this.channel.dispatchEvent(new dom.Event("open") as unknown as Event)); }
  close() { this.closed = true; }
}
class SocketFixture extends Target {
  static CONNECTING = 0; static OPEN = 1;
  static urls: string[] = [];
  static latest: SocketFixture | null = null;
  readyState = 0;
  constructor(url: string) { super(); SocketFixture.urls.push(url); SocketFixture.latest = this; }
  send() {}
  close() { this.readyState = 3; }
}
class AudioFixture {
  sampleRate = 16000;
  destination = {};
  static processors: Array<{ onaudioprocess: ((event: unknown) => void) | null }> = [];
  createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
  createScriptProcessor() { const processor = { connect() {}, disconnect() {}, onaudioprocess: null }; AudioFixture.processors.push(processor); return processor; }
  createAnalyser() { return { frequencyBinCount: 64, getByteFrequencyData() {} }; }
  async close() {}
}
class RecorderFixture {
  static isTypeSupported() { return true; }
  state = "inactive";
  ondataavailable?: (event: { data: Blob }) => void;
  onstop?: () => void;
  start() { this.state = "recording"; }
  constructor(readonly stream: unknown) {}
  stop() { this.state = "inactive"; this.ondataavailable?.({ data: new Blob(["a".repeat(3000)]) }); this.onstop?.(); }
}
const track = { enabled: true, stop() {} };
const micStream = { getTracks: () => [track], getAudioTracks: () => [track] };
/* The browser media a press reaches, present for one test only. */
async function withMic(run: (mic: () => ReturnType<typeof useDictation>) => Promise<void>) {
  const fixtures: Record<string, unknown> = {
    RTCPeerConnection: PeerFixture, WebSocket: SocketFixture, AudioContext: AudioFixture, MediaRecorder: RecorderFixture,
    requestAnimationFrame: () => 1, cancelAnimationFrame: () => {},
  };
  const before = new Map(Object.keys(fixtures).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(fixtures)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  Object.defineProperty(dom.navigator, "mediaDevices", { configurable: true, value: { getUserMedia: async () => { await micGate; return micStream; } } });
  AudioFixture.processors = [];
  PeerFixture.all = []; SocketFixture.urls = []; SocketFixture.latest = null; offerGate = null; micGate = null;
  const observed: { current?: ReturnType<typeof useDictation> } = {};
  const hold = (hook: ReturnType<typeof useDictation>) => { observed.current = hook; };
  function Mic() { hold(useDictation({ onError() {}, onUnclaimedText() {}, onLiveCommit() {} })); return null; }
  try {
    await mount(<Mic />);
    await run(() => observed.current!);
  } finally {
    await act(drain);
    act(() => { for (const root of roots) root.unmount(); }); roots = [];
    for (const [key, descriptor] of before) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key); }
    Reflect.deleteProperty(dom.navigator, "mediaDevices");
  }
}
const press = async (mic: () => ReturnType<typeof useDictation>) => { await act(async () => { await mic().start(); }); await settle(); };
/* A press whose microphone or offer is held: it starts now and is awaited by `finish` once the gate opens. */
async function pressHeld(mic: () => ReturnType<typeof useDictation>) {
  let started: Promise<void> = Promise.resolve();
  await act(async () => { started = mic().start(); });
  await settle();
  return async (open: () => void) => { await act(async () => { open(); await started; }); await settle(); };
}
const release = async (mic: () => ReturnType<typeof useDictation>) => {
  let text = null as string | null;
  await act(async () => {
    for (const processor of AudioFixture.processors) processor.onaudioprocess?.({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(0.25) } });
    const stopped = mic().stop();
    const peer = PeerFixture.all.at(-1);
    if (peer && !peer.closed) {
      peer.channel.emit({ type: "input_audio_buffer.committed", item_id: "item" });
      peer.channel.emit({ type: "conversation.item.input_audio_transcription.completed", item_id: "item", transcript: "live speech" });
    }
    text = await stopped;
  });
  await settle();
  return text;
};
/* Each OpenAI session the mic opened, and each ElevenLabs socket, named by the key its token was minted from. */
const openAiSessions = () => calls.filter((call) => call.url === "https://api.openai.com/v1/realtime/calls").map((call) => minted.get(call.presented ?? "") ?? "unminted");
const elevenLabsSessions = () => SocketFixture.urls.map((url) => minted.get(new URL(url).searchParams.get("token") ?? "") ?? "unminted");
const prewarm = async () => { await act(async () => { prewarmLiveToken(); }); await settle(); };
const ELEVENLABS = `sk_${"1".repeat(48)}`;
const ELEVENLABS_NEXT = `sk_${"5".repeat(48)}`;
async function onOpenAi() {
  file("openai-api-key", `${OPENAI}\n`);
  await services.PUT(browserRequest("/api/openai-services", { method: "PUT", body: JSON.stringify({ feature: "dictation", provider: "openai" }) }));
  expect(resolveService("dictation").effective).toBe("openai");
}
async function onElevenLabs() {
  file("openai-api-key", `${OPENAI}\n`);
  writeTranscribeBackend("elevenlabs");
  expect(resolveService("dictation").effective).toBe("elevenlabs");
}
const keyRoute = (id: string, init: RequestInit) => own(keyWrite[init.method === "DELETE" ? "DELETE" : "PUT"](browserRequest(`/api/keys/${id}`, init), { params: Promise.resolve({ id }) }));

for (const where of ["here", "on another tab"] as const) {
  test(`a key removed ${where} after the mic warmed a secret: the next press records instead of reaching OpenAI`, () => withMic(async (mic) => {
    await onOpenAi();
    serve();
    const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
    await prewarm();
    expect([...minted.values()]).toEqual([OPENAI]);
    if (where === "here") await removeOpenAiKey(keys);
    else await keyRoute("openai", { method: "DELETE" });
    expect(resolveService("dictation")).toMatchObject({ effective: "soniox", held: true });
    await press(mic);
    expect(openAiSessions()).toEqual([]);
    expect(await release(mic)).toBe("recorded speech");
  }));

  test(`a key replaced ${where} after the mic warmed a secret: the next press speaks to OpenAI with the new key only`, () => withMic(async (mic) => {
    await onOpenAi();
    serve();
    const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
    await prewarm();
    if (where === "here") await saveOpenAiKey(keys, OPENAI_NEXT);
    else await keyRoute("openai", { method: "PUT", body: JSON.stringify({ value: OPENAI_NEXT }) });
    expect(fs.readFileSync(configFilePath("openai-api-key"), "utf8").trim()).toBe(OPENAI_NEXT);
    await press(mic);
    expect(openAiSessions()).toEqual([OPENAI_NEXT]);
    expect(await release(mic)).toBe("live speech");
  }));
}

test("an ElevenLabs key replaced here after the mic warmed its token: the press uses a token from the new key", () => withMic(async (mic) => {
  await onElevenLabs();
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await prewarm();
  expect([...minted.values()]).toEqual([ELEVENLABS]);
  await saveOpenAiKey(keys, ELEVENLABS_NEXT, "elevenlabs");
  await press(mic);
  expect(elevenLabsSessions()).toEqual([ELEVENLABS_NEXT]);
}));

test("dictation moved off OpenAI on its page after the mic warmed a secret: the press goes to the provider chosen", () => withMic(async (mic) => {
  await onOpenAi();
  serve();
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  await prewarm();
  await click(radio(page, "elevenlabs"));
  expect(resolveService("dictation").effective).toBe("elevenlabs");
  await press(mic);
  expect(openAiSessions()).toEqual([]);
  expect(elevenLabsSessions()).toEqual([ELEVENLABS]);
}));

test("dictation moved onto OpenAI on its page while the mic's ElevenLabs mint is still on its way: the press speaks to OpenAI", () => withMic(async (mic) => {
  await onElevenLabs();
  serve();
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  let letGo = () => {};
  holdMint = (go) => { letGo = go; };
  await prewarm();
  holdMint = null;
  await click(radio(page, "openai"));
  expect(resolveService("dictation").effective).toBe("openai");
  await act(async () => { letGo(); });
  await settle();
  await press(mic);
  expect(elevenLabsSessions()).toEqual([]);
  expect(openAiSessions()).toEqual([OPENAI]);
  expect(await release(mic)).toBe("live speech");
}));

/* Every place dictation's provider is chosen drops the warm token, before its save and again once the save lands. */
const selectors = {
  "on its page": async () => {
    const host = await mount(<OpenAiFeaturePage feature="dictation" />);
    await click(radio(host, "openai"));
  },
  "in the mic's own menu": async () => {
    const host = await mount(<MicButtonView phase="idle" elapsed={0} maxSeconds={300} remaining={300} capStopped={false} srMessage="" liveText=""
      canvasRef={{ current: null }} start={async () => {}} stop={async () => null} discard={() => {}} onText={() => {}} />);
    const button = host.querySelector<HTMLButtonElement>("button[data-mic-phase]")!;
    await act(async () => { button.dispatchEvent(new dom.MouseEvent("contextmenu", { bubbles: true, cancelable: true }) as unknown as Event); });
    await settle();
    await click([...document.querySelectorAll<HTMLElement>("[data-mic-backend-menu] [role=menuitemradio]")].find((item) => words(item).startsWith("OpenAI")));
  },
  "in the setup guide's voice step": async () => {
    const host = await mount(<VoiceStep onSkip={() => {}} />);
    await click(host.querySelector("[data-voice-backend=openai] input[type=radio]"));
  },
};
for (const [where, choose] of Object.entries(selectors)) for (const when of ["after the mic warmed", "while the choice is saved, when the mic warms"] as const) {
  test(`dictation moved onto OpenAI ${where} ${when} an ElevenLabs token: the press speaks to OpenAI`, () => withMic(async (mic) => {
    await onElevenLabs();
    serve();
    let save = () => {};
    if (when === "after the mic warmed") await prewarm();
    else holdPut = (go) => { save = go; };
    await choose();
    if (when !== "after the mic warmed") {
      holdPut = null;
      /* The server still serves ElevenLabs: the warm token is minted from the choice being replaced. */
      await prewarm();
      await act(async () => { save(); });
      await settle();
    }
    /* The first token was ElevenLabs'; the mic's own button may warm another once it has focus. */
    expect([...minted.values()][0]).toBe(ELEVENLABS);
    expect(resolveService("dictation").effective).toBe("openai");
    await press(mic);
    expect(elevenLabsSessions()).toEqual([]);
    expect(openAiSessions()).toEqual([OPENAI]);
  }));
}

test("dictation moved onto OpenAI while a press waits on the mic's pending ElevenLabs mint: the press speaks to OpenAI", () => withMic(async (mic) => {
  await onElevenLabs();
  serve();
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  let letGo = () => {};
  holdMint = (go) => { letGo = go; };
  await prewarm();
  holdMint = null;
  const finish = await pressHeld(mic);
  await click(radio(page, "openai"));
  await finish(letGo);
  expect(elevenLabsSessions()).toEqual([]);
  expect(openAiSessions()).toEqual([OPENAI]);
  expect(await release(mic)).toBe("live speech");
}));

/* A held OpenAI choice over a baseline, and the key saved again by another tab or device: its route runs, and no event reaches this page. */
async function heldOn(baseline: "elevenlabs" | "local") {
  file("openai-api-key", `${OPENAI}\n`);
  writeTranscribeBackend(baseline);
  await services.PUT(browserRequest("/api/openai-services", { method: "PUT", body: JSON.stringify({ feature: "dictation", provider: "openai" }) }));
  await keyRoute("openai", { method: "DELETE" });
  expect(resolveService("dictation")).toMatchObject({ effective: baseline, requested: "openai", held: true });
}
const restoreElsewhere = async () => {
  await act(async () => { expect((await keyRoute("openai", { method: "PUT", body: JSON.stringify({ value: OPENAI }) })).status).toBe(200); });
  expect(resolveService("dictation")).toMatchObject({ effective: "openai", held: false });
};

test("the OpenAI key saved again on another tab after the mic warmed the held choice's ElevenLabs token: the press speaks to OpenAI", () => withMic(async (mic) => {
  await heldOn("elevenlabs");
  serve();
  await prewarm();
  expect([...minted.values()]).toEqual([ELEVENLABS]);
  await restoreElsewhere();
  await press(mic);
  expect(elevenLabsSessions()).toEqual([]);
  expect(openAiSessions()).toEqual([OPENAI]);
  expect(await release(mic)).toBe("live speech");
}));

test("the OpenAI key saved again on another tab while the mic's ElevenLabs mint is on its way: the press waiting on it speaks to OpenAI", () => withMic(async (mic) => {
  await heldOn("elevenlabs");
  serve();
  let letGo = () => {};
  holdMint = (go) => { letGo = go; };
  await prewarm();
  holdMint = null;
  const finish = await pressHeld(mic);
  await restoreElsewhere();
  await finish(letGo);
  expect([...minted.values()][0]).toBe(ELEVENLABS);
  expect(elevenLabsSessions()).toEqual([]);
  expect(openAiSessions()).toEqual([OPENAI]);
  expect(await release(mic)).toBe("live speech");
}));

test("the OpenAI key saved again on another tab after the mic learned the held choice has no live mode: the press speaks to OpenAI live", () => withMic(async (mic) => {
  await heldOn("local");
  serve();
  await prewarm();
  expect(calls.filter((call) => call.url === "/api/transcribe/token")).toHaveLength(1);
  expect(minted.size).toBe(0);
  await restoreElsewhere();
  await press(mic);
  expect(openAiSessions()).toEqual([OPENAI]);
  expect(await release(mic)).toBe("live speech");
}));

test("with the OpenAI choice still held, the press spends the warm ElevenLabs token and mints nothing more", () => withMic(async (mic) => {
  await heldOn("elevenlabs");
  serve();
  await prewarm();
  await press(mic);
  expect(elevenLabsSessions()).toEqual([ELEVENLABS]);
  expect(minted.size).toBe(1);
  expect(openAiSessions()).toEqual([]);
}));

test("an ElevenLabs dictation already speaking keeps its socket when the OpenAI key is saved again on another tab", () => withMic(async (mic) => {
  await heldOn("elevenlabs");
  serve();
  await press(mic);
  const socket = SocketFixture.latest!;
  expect(elevenLabsSessions()).toEqual([ELEVENLABS]);
  await restoreElsewhere();
  expect(socket.readyState).not.toBe(3);
  expect(SocketFixture.urls).toHaveLength(1);
  expect(openAiSessions()).toEqual([]);
}));

test("a mint retired by a key change lands after the next prewarm's: the press spends the newer token and mints nothing more", () => withMic(async (mic) => {
  await onElevenLabs();
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  const letGo: Array<() => void> = [];
  holdMint = (go) => { letGo.push(go); };
  await prewarm();
  await saveOpenAiKey(keys, ELEVENLABS_NEXT, "elevenlabs");
  await prewarm();
  holdMint = null;
  expect([...minted.values()]).toEqual([]);
  await act(async () => { letGo[1](); }); await settle();
  await act(async () => { letGo[0](); }); await settle();
  expect([...minted.values()]).toEqual([ELEVENLABS_NEXT, ELEVENLABS]);
  await press(mic);
  expect(elevenLabsSessions()).toEqual([ELEVENLABS_NEXT]);
  expect(minted.size).toBe(2);
}));

test("dictation moved onto OpenAI while the press waits for the microphone: the ElevenLabs token it took is not spent", () => withMic(async (mic) => {
  await onElevenLabs();
  serve();
  const page = await mount(<OpenAiFeaturePage feature="dictation" />);
  const microphone = gate();
  micGate = microphone.shut;
  const finish = await pressHeld(mic);
  expect([...minted.values()]).toEqual([ELEVENLABS]);
  await click(radio(page, "openai"));
  await finish(microphone.open);
  expect(elevenLabsSessions()).toEqual([]);
  expect(await release(mic)).toBe("recorded speech");
}));

test("the key removed while the press prepares its OpenAI offer: the offer never reaches OpenAI", () => withMic(async (mic) => {
  await onOpenAi();
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  const offer = gate();
  offerGate = offer.shut;
  const finish = await pressHeld(mic);
  expect([...minted.values()]).toEqual([OPENAI]);
  await removeOpenAiKey(keys);
  await finish(offer.open);
  expect(openAiSessions()).toEqual([]);
  expect(await release(mic)).toBe("recorded speech");
}));

test("a dictation already speaking to OpenAI keeps going when the key is removed, and ends with its transcript", () => withMic(async (mic) => {
  await onOpenAi();
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  await press(mic);
  expect(openAiSessions()).toEqual([OPENAI]);
  await removeOpenAiKey(keys);
  expect(PeerFixture.all.at(-1)!.closed).toBe(false);
  expect(await release(mic)).toBe("live speech");
  expect(PeerFixture.all.at(-1)!.closed).toBe(true);
}));

/* ---- The classifiers' own explanations name the provider the next message goes to ---- */

/* A signed-in ChatGPT plan in its own throw-away store, behind the real plan route and the real policy. */
async function withPlan(run: () => Promise<void>) {
  const globals = globalThis as typeof globalThis & { __delegatusChatGPTPlan?: InstanceType<typeof PlanSession> };
  const prior = globals.__delegatusChatGPTPlan;
  const client = process.env.LLV_CHATGPT_PLAN_CLIENT_ID;
  process.env.LLV_CHATGPT_PLAN_CLIENT_ID = planClient;
  const plan = planFixture(() => new Response(null, { status: 200 }));
  plan.seed({ models: [CLASSIFIER_MODEL, LIVE_BACKEND_MODEL], acknowledged: true });
  globals.__delegatusChatGPTPlan = new PlanSession(plan.store, plan.oidc, () => planNow);
  try { await run(); }
  finally {
    globals.__delegatusChatGPTPlan = prior;
    if (client === undefined) delete process.env.LLV_CHATGPT_PLAN_CLIENT_ID; else process.env.LLV_CHATGPT_PLAN_CLIENT_ID = client;
    plan.dispose();
  }
}

const PROJECT = "fixture-project";
/* The muted line each switch is described by. */
const hintOf = (host: HTMLElement, switchSelector: string) =>
  words(document.getElementById(host.querySelector(switchSelector)?.getAttribute("aria-describedby") ?? ""));
/* «Asks you» and the memory page as the menu draws them, each from its own route read. */
async function explanations() {
  resetAsksYouSettingForTests();
  const host = await mount(<><AsksYouRow variant="menu" /><MemoryReadingProvider project={PROJECT}><MemoryPanel /></MemoryReadingProvider></>);
  const shown = { asks: hintOf(host, "[data-asks-you-switch]"), memory: hintOf(host, "[data-memory-switch]") };
  act(() => { roots.pop()!.unmount(); });
  host.remove();
  return shown;
}
for (const lang of ["en", "uk"] as const) for (const enabled of [false, true]) test(`${lang}, ${enabled ? "on" : "off"}: «Asks you» and the memory page name OpenAI once it serves them, and OpenRouter again after the key is removed`, async () => {
  setLocale(lang);
  writeAsksYouSettings({ enabled });
  setSharedMemoryEnabled(PROJECT, enabled);
  serve();
  const expected = (provider: "openrouter" | "openai") => {
    const view = asksYouSettingView();
    expect(view.provider).toBe(provider);
    const name = provider === "openai" ? "OpenAI" : "OpenRouter";
    const values = { provider: name, spent: usd(view.spentUsd, lang), cap: usd(view.capUsd, lang) };
    return { asks: say(lang, enabled ? "asksYou.on" : "asksYou.off", values), memory: say(lang, "memoryPage.explains", { provider: name }) };
  };

  expect(await explanations()).toEqual(expected("openrouter"));

  /* Saving the key is enough: nothing is chosen anywhere. */
  await keyRoute("openai", { method: "PUT", body: JSON.stringify({ value: OPENAI }) });
  const onOpenAi = await explanations();
  expect(onOpenAi).toEqual(expected("openai"));
  expect(`${onOpenAi.asks} ${onOpenAi.memory}`).not.toMatch(/OpenRouter|Jev/);

  /* Chosen explicitly, away and back, so the removal holds a saved choice. */
  for (const provider of ["openrouter", "openai"]) for (const feature of ["asks", "memory"]) await services.PUT(browserRequest("/api/openai-services", { method: "PUT", body: JSON.stringify({ feature, provider }) }));
  await keyRoute("openai", { method: "DELETE" });
  expect(resolveService("asks")).toMatchObject({ effective: "openrouter", held: true });
  expect(await explanations()).toEqual(expected("openrouter"));

  await keyRoute("openai", { method: "PUT", body: JSON.stringify({ value: OPENAI }) });
  expect(await explanations()).toEqual(expected("openai"));
});

/* The menu keeps one memory reading across its pages, so the memory page opened again after a choice under «Keys» is the same mount, read before the choice. */
const memoryReads = () => calls.filter((call) => call.method === "GET" && call.url.startsWith("/api/memory/settings")).length;
async function openMemoryPage(where: keyof typeof surfaces) {
  for (const selector of surfaces[where].memory.slice(1)) await click(document.querySelector(selector));
  expect(document.querySelector("[data-memory-page]")).not.toBeNull();
}
async function chooseMemoryUnderKeys(where: keyof typeof surfaces, provider: "openai" | "openrouter") {
  /* The phone's sheet returns to its section list; the desktop keeps the list beside the section. */
  if (where === "phone") await back(where);
  await click(document.querySelector(surfaces[where].keys[1]));
  await openFeature("memory");
  await click(radio(page(), provider));
  expect(resolveService("memory").effective).toBe(provider);
  await back(where);
  if (where === "phone") await back(where);
  await openMemoryPage(where);
}
for (const lang of ["en", "uk"] as const) for (const where of ["desktop", "phone"] as const) test(`${lang} ${where}: the memory page opened again after memory's provider is chosen under «Keys» names that provider, without a remount or a timer`, async () => {
  setLocale(lang);
  file("openai-api-key", `${OPENAI}\n`);
  serve();
  await mount(surfaces[where].node(PROJECT));
  await click(document.querySelector(surfaces[where].memory[0]));
  await openMemoryPage(where);
  const hint = () => hintOf(document.body, "[data-memory-switch]");
  const names = (provider: string) => say(lang, "memoryPage.explains", { provider });
  expect(hint()).toBe(names("OpenAI"));
  const before = memoryReads();
  await chooseMemoryUnderKeys(where, "openrouter");
  expect(hint()).toBe(names("OpenRouter"));
  await chooseMemoryUnderKeys(where, "openai");
  expect(hint()).toBe(names("OpenAI"));
  /* One read per settled choice, from the reading the menu mounted with. */
  expect(memoryReads()).toBe(before + 2);
});

for (const where of ["desktop", "phone"] as const) test(`${where}: with only an OpenAI key and no choice made, memory works: no key line, and nothing asks for another provider`, async () => {
  fs.rmSync(configFilePath("openrouter-api-key"));
  file("openai-api-key", `${OPENAI}\n`);
  setSharedMemoryEnabled(PROJECT, true);
  serve();
  await mount(surfaces[where].node(PROJECT));
  await click(document.querySelector(surfaces[where].memory[0]));
  await openMemoryPage(where);
  expect(document.querySelector("[data-memory-page]")!.getAttribute("data-memory-tone")).not.toBe("noKey");
  expect(document.querySelector("[data-memory-reason]")).toBeNull();
  expect(document.querySelector("[data-memory-enter-key]")).toBeNull();
  expect(hintOf(document.body, "[data-memory-switch]")).toBe(say("en", "memoryPage.explains", { provider: "OpenAI" }));
  if (where === "phone") await back(where);
  await click(document.querySelector(surfaces[where].keys[1]));
  await openFeature("memory");
  expect(serving(page())).toBe("OpenAI");
  expect([...page().querySelectorAll("[data-openai-option]")].map((node) => node.getAttribute("data-openai-option"))).toEqual(["openai", "chatgpt-plan", "openrouter"]);
  for (const id of ["chatgpt-plan", "openrouter"]) {
    expect(radio(page(), id).disabled).toBe(true);
    expect(words(option(page(), id).querySelector("[data-openai-option-reason]"))).toBe(say("en", "openaiServices.notSetUp"));
  }
  expect(page().querySelector("[data-openai-add-key]")).toBeNull();
});

for (const lang of ["en", "uk"] as const) test(`${lang}: with nothing set up the three classifiers name no provider, no choice is checked, and a saved key brings them up`, async () => {
  setLocale(lang);
  fs.rmSync(configFilePath("openrouter-api-key"));
  serve();
  const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
  const none = say(lang, "openaiServices.notSetUp");
  expect(listed(keys).slice(0, 3)).toEqual([`asks: ${none}`, `memory: ${none}`, `rules: ${none}`]);
  const feature = await mount(<OpenAiFeaturePage feature="asks" />);
  expect([...feature.querySelectorAll<HTMLInputElement>("[data-openai-option] input")].map((input) => [input.checked, input.disabled])).toEqual([[false, true], [false, true], [false, true]]);
  expect([...feature.querySelectorAll("[data-openai-add-key]")].map((node) => node.getAttribute("data-openai-add-key"))).toEqual(["openai", "openrouter"]);
  /* The plan's row has its own way in, which asks «Keys» for the plan's row. */
  const signIn = option(feature, "chatgpt-plan").querySelector("[data-openai-plan-sign-in]")!;
  expect(words(signIn)).toBe(say(lang, "openaiServices.planSignIn"));
  const asked: unknown[] = [];
  const off = onOpenKeys(({ key }) => asked.push(key));
  await click(signIn);
  off(); settleKeys();
  expect(asked).toEqual(["chatgpt-plan"]);
  await saveOpenAiKey(keys);
  expect(listed(keys).slice(0, 3)).toEqual(["asks: OpenAI", "memory: OpenAI", "rules: OpenAI"]);
  expect(radio(feature, "openai").checked).toBe(true);
  expect(feature.querySelector("[data-openai-add-key], [data-openai-plan-sign-in]")).toBeNull();
});

for (const away of ["openai", "chatgpt-plan"] as const) test(`a held ${away} choice offers its way back while another provider runs it, and no other option does`, async () => {
  file("openai-services.json", JSON.stringify({ version: 1, openai: {}, classifiers: { memory: away } }));
  serve();
  const feature = await mount(<OpenAiFeaturePage feature="memory" />);
  expect(radio(feature, "openrouter").checked).toBe(true);
  expect(words(option(feature, away).querySelector("[data-openai-option-reason='held']"))).toBe(say("en", "openaiServices.savedAway"));
  const offers = [...feature.querySelectorAll<HTMLElement>("[data-openai-add-key], [data-openai-plan-sign-in]")];
  expect(offers.map((node) => node.closest("[data-openai-option]")!.getAttribute("data-openai-option"))).toEqual([away]);
  const asked: unknown[] = [];
  const off = onOpenKeys(({ key }) => asked.push(key));
  await click(offers[0]!);
  off(); settleKeys();
  expect(asked).toEqual([away]);
});

test("a saved choice whose key is gone says so quietly on its page while another provider runs it", async () => {
  file("openai-api-key", `${OPENAI}\n`);
  serve();
  const feature = await mount(<OpenAiFeaturePage feature="memory" />);
  await click(radio(feature, "openrouter"));
  await click(radio(feature, "openai"));
  await keyRoute("openai", { method: "DELETE" });
  await act(async () => { window.dispatchEvent(new Event("delegatus:provider-key-changed")); });
  await settle();
  expect(serving(feature)).toBe("OpenRouter");
  const reason = option(feature, "openai").querySelector("[data-openai-option-reason='held']")!;
  expect(words(reason)).toBe(say("en", "openaiServices.savedAway"));
  expect(reason.className).not.toContain("text-warning");
  expect([...feature.querySelectorAll("[data-openai-add-key]")].map((node) => node.getAttribute("data-openai-add-key"))).toEqual(["openai"]);
  expect(radio(feature, "openrouter").checked).toBe(true);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: a ChatGPT sign-in alone serves the three classifiers, and signing out under «Keys» is read again by the list`, async () => {
  setLocale(lang);
  fs.rmSync(configFilePath("openrouter-api-key"));
  await withPlan(async () => {
    setSharedMemoryEnabled(PROJECT, true);
    serve();
    const keys = await mount(<KeysMenuPage onImport={() => {}} onOpenService={() => {}} />);
    const plan = say(lang, "chatgptPlan.title");
    expect(listed(keys).slice(0, 3)).toEqual([`asks: ${plan}`, `memory: ${plan}`, `rules: ${plan}`]);
    const feature = await mount(<OpenAiFeaturePage feature="memory" />);
    expect(radio(feature, "chatgpt-plan").checked).toBe(true);
    expect(words(option(feature, "chatgpt-plan"))).toContain(say(lang, "openaiServices.note.plan"));
    expect(feature.querySelector("[data-openai-add-key]")).toBeNull();
    expect(await explanations()).toEqual({ asks: say(lang, "asksYou.off", { provider: "ChatGPT" }), memory: say(lang, "memoryPage.plan.explains") });
    await click(keys.querySelector("[data-chatgpt-plan-menu]"));
    await click(keys.querySelector("[data-keys-menu-item='plan-sign-out']"));
    await settle();
    const none = say(lang, "openaiServices.notSetUp");
    expect(listed(keys).slice(0, 3)).toEqual([`asks: ${none}`, `memory: ${none}`, `rules: ${none}`]);
  });
});

for (const outcome of ["kept", "refused"] as const) test(`«Asks you» left mounted beside the asks page names the provider the server holds once a choice is ${outcome}`, async () => {
  file("openai-api-key", `${OPENAI}\n`);
  serve();
  const row = await mount(<AsksYouRow variant="menu" />);
  const feature = await mount(<OpenAiFeaturePage feature="asks" />);
  const hint = () => hintOf(row, "[data-asks-you-switch]");
  expect(hint()).toBe(say("en", "asksYou.off", { provider: "OpenAI" }));
  if (outcome === "refused") {
    await click(radio(feature, "openrouter"));
    refuse = (call) => call.method === "PUT" ? Response.json({ error: "write_failed", code: "write_failed" }, { status: 500 }) : null;
    await click(radio(feature, "openai"));
    expect(resolveService("asks").effective).toBe("openrouter");
  } else {
    await click(radio(feature, "openrouter"));
  }
  expect(hint()).toBe(say("en", "asksYou.off", { provider: "OpenRouter" }));
});

for (const outcome of ["kept", "refused"] as const) test(`a provider chosen under «Keys» while the «Asks you» and memory switches are saving is named by both once the save is ${outcome}`, async () => {
  file("openai-api-key", `${OPENAI}\n`);
  serve();
  const host = await mount(<><AsksYouRow variant="menu" /><MemoryReadingProvider project={PROJECT}><MemoryPanel /></MemoryReadingProvider></>);
  const hint = { asks: () => hintOf(host, "[data-asks-you-switch]"), memory: () => hintOf(host, "[data-memory-switch]") };
  const checked = (selector: string) => host.querySelector(selector)!.getAttribute("aria-checked");
  const memoryNames = (provider: string) => say("en", "memoryPage.explains", { provider });
  expect([hint.asks(), hint.memory()]).toEqual([say("en", "asksYou.off", { provider: "OpenAI" }), memoryNames("OpenAI")]);
  const values = () => { const view = asksYouSettingView(); return { spent: usd(view.spentUsd, "en"), cap: usd(view.capUsd, "en") }; };
  const released: (() => void)[] = [];
  holdSwitch = (release) => released.push(release);
  if (outcome === "refused") refuse = (call) => call.method === "PUT" && call.url !== "/api/openai-services" ? Response.json({ error: "write_failed" }, { status: 500 }) : null;
  await click(host.querySelector("[data-asks-you-switch]"));
  await click(host.querySelector("[data-memory-switch]"));
  expect(released).toHaveLength(2);
  /* Both are chosen under «Keys» while the switches' answers, computed before the choice, are still on their way. */
  for (const feature of ["asks", "memory"]) await services.PUT(browserRequest("/api/openai-services", { method: "PUT", body: JSON.stringify({ feature, provider: "openrouter" }) }));
  await act(async () => { serviceSettled("asks"); serviceSettled("memory"); });
  await settle();
  holdSwitch = null;
  for (const release of released.splice(0)) release();
  await settle();
  expect(resolveService("asks").effective).toBe("openrouter");
  expect(resolveService("memory").effective).toBe("openrouter");
  const asksOn = () => say("en", "asksYou.on", { provider: "OpenRouter", ...values() });
  if (outcome === "kept") {
    expect([checked("[data-asks-you-switch]"), checked("[data-memory-switch]")]).toEqual(["true", "true"]);
    expect([hint.asks(), hint.memory()]).toEqual([asksOn(), memoryNames("OpenRouter")]);
    return;
  }
  /* Refused: each switch is off as the server holds it and says so in place. */
  expect(asksYouSettingView().enabled).toBe(false);
  expect([checked("[data-asks-you-switch]"), checked("[data-memory-switch]")]).toEqual(["false", "false"]);
  expect(hint.asks()).toBe(say("en", "asksYou.failed"));
  expect(hint.memory()).toBe(say("en", "memory.save.failed"));
  /* The view each switch holds is the server's newer one: pressed again, the switch flips at once and names OpenRouter. */
  refuse = null;
  holdSwitch = (release) => released.push(release);
  await click(host.querySelector("[data-asks-you-switch]"));
  await click(host.querySelector("[data-memory-switch]"));
  expect([hint.asks(), hint.memory()]).toEqual([asksOn(), memoryNames("OpenRouter")]);
});
