import { soloReader } from "@/test-helpers/soloReader";
import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import { setLocale, translate } from "@/lib/i18n";
import { mergeRoleDefinitions } from "@/lib/roles/store";
import type { MobileNav } from "@/components/mobile/mobileNav";

/* The header's ⋯ as the operator's mix: three icon cells, then Open on phone,
   Settings (a page with a back row, carrying memory's state) and Help and
   learning (in place), and on the phone the same between the board's rows. */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
const matchMediaStub = (query: string) => ({
  matches: false, media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
  dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement,
  HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, MouseEvent: dom.MouseEvent, PointerEvent: dom.Event,
  KeyboardEvent: dom.KeyboardEvent, CustomEvent: dom.CustomEvent, sessionStorage: dom.sessionStorage, localStorage: dom.localStorage, matchMedia: matchMediaStub,
});

const originalFetch = globalThis.fetch;
/* The «Keys» list as the route answers it: states and masked values, never a value. */
const KEYS = { staging: false, owner: true, keys: [
  { id: "openrouter", variable: "OPENROUTER_API_KEY", source: "file", masked: "sk-or-v1-••••••••0000" },
  { id: "openai", variable: "OPENAI_API_KEY", source: "env", masked: "sk-proj-••••••••2222" },
  { id: "elevenlabs", variable: "ELEVENLABS_API_KEY", source: "missing", masked: null },
  { id: "soniox", variable: "SONIOX_API_KEY", source: "missing", masked: null },
  { id: "fishaudio", variable: "FISH_AUDIO_API_KEY", source: "missing", masked: null },
  { id: "telegram", variable: "DELEGATUS_TELEGRAM_BOT_TOKEN", source: "missing", masked: null },
] };
const working = { enabled: true, reasons: [], keySource: "file", capUsd: 5, spentUsd: 1.214, month: "2026-10",
  counts: { decisions: 214, delivered: 61, prepared: 69, noCandidates: 48, noMatches: 97, skipped: 12, failed: 5 } };
/* What «Stop Delegatus» posted, and how the route answers it. */
const stopPosts: unknown[] = [];
let stopAnswer: () => Response = () => Response.json({ started: true, report: "stop-all.log" }, { status: 202 });
/* The agent mapping's reads: the shipped catalog, and the accounts as a case sets them (unanswered by default). */
const MAPPING_ROLES = mergeRoleDefinitions({}).map((role) => ({ ...role, promptPreview: role.promptScaffold, shipped: { config: role.config } }));
let accountsAnswer: () => Response = () => Response.json({}, { status: 404 });
const AGY_MISSING = () => Response.json({ cli: "missing", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "unknown", plan: null, checkedAt: null, authPresent: false }] });
let agyAnswer: () => Response = AGY_MISSING;
const agyProbes: string[] = [];
/* The personal Telegram account, signed out, with its API id and hash saved. */
const TELEGRAM_SIGNED_OUT = { phase: "disconnected", login: null, identity: null, credentialRef: null, credentialsConfigured: true, lastHealthCheckAt: null, error: null };
const telegramPosts: unknown[] = [];
let yearReads = 0;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  if (url.endsWith("/api/activity/year")) yearReads++;
  if (url.endsWith("/api/stop-all")) {
    stopPosts.push({ method: init?.method, body: JSON.parse(String(init?.body)) });
    return stopAnswer();
  }
  if (url.includes("/api/memory/settings")) return Response.json(working);
  if (url.endsWith("/api/keys")) return Response.json(KEYS);
  if (url.includes("/api/memory/source")) return Response.json({ choice: null, phase: null });
  if (url.includes("/api/roles")) return Response.json({ schemaVersion: 2, roles: MAPPING_ROLES });
  if (url.endsWith("/api/accounts")) return accountsAnswer();
  if (url.includes("/api/accounts/antigravity")) {
    if (init?.method === "POST") agyProbes.push(String(init.body));
    return agyAnswer();
  }
  if (/\/api\/telegram(\?|$)/.test(url)) {
    if (init?.method === "POST") telegramPosts.push(JSON.parse(String(init.body)));
    return Response.json({ telegram: TELEGRAM_SIGNED_OUT });
  }
  if (url.includes("/api/transcribe/backend")) return Response.json({ backend: "local", lockedByEnv: false, options: [] });
  if (url.includes("/api/operator/worker-limit")) return Response.json({ machine: { value: 8 }, project: { key: "atlas", value: null, effective: 8, source: "machine" }, running: { here: 7, machine: 19 } });
  return Response.json({}, { status: 404 });
}) as typeof fetch;

const { HeaderMenuPanel, HeaderMenuSheet } = await import("./HeaderMenu");
const { SidebarMenu } = await import("./SidebarMenu");
const { SettingsWindowHost } = await import("@/components/settings/SettingsWindow");
const { openVoiceCompanionSettings } = await import("@/components/voiceCompanion/VoiceCompanionSetting");
const { openTelemetrySettings } = await import("@/components/telemetry/TelemetrySettings");
const { MobileNavContext } = await import("@/components/mobile/mobileNav");
const { openKeys } = await import("@/components/keys/openKeys");
const { hidePhoneVoice, readPhoneVoice, resetPhoneVoiceForTests, setPhoneVoiceAvailable } = await import("@/components/voiceCompanion/phoneVoiceStore");
const { setTeamViewForTests } = await import("@/components/team/teamClient");
const { openSettings } = await import("@/components/settings/openSettings");
const { resetEngineAccountsStoresForTests } = await import("@/hooks/useEngineAccounts");

let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount()); root = undefined;
  document.body.innerHTML = ""; localStorage.clear(); setLocale("en"); resetPhoneVoiceForTests();
  stopPosts.length = 0; stopAnswer = () => Response.json({ started: true, report: "stop-all.log" }, { status: 202 });
  setTeamViewForTests(null);
  accountsAnswer = () => Response.json({}, { status: 404 });
  agyAnswer = AGY_MISSING;
  agyProbes.length = 0;
  resetEngineAccountsStoresForTests();
});
process.on("exit", () => { globalThis.fetch = originalFetch; });

async function mount(node: React.ReactNode) {
  const host = document.createElement("div"); document.body.appendChild(host); root = createRoot(host);
  await act(async () => { root!.render(node); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  return host;
}
const click = async (element: Element | null) => {
  expect(element).not.toBeNull();
  await act(async () => { (element as HTMLElement).click(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
};

/* The phone's sheet state, as the navigation store keeps it: one sheet at a time. */
function phoneNav() {
  let sheet: string | null = null;
  const watchers = new Set<() => void>();
  const set = (next: string | null) => { sheet = next; for (const watcher of watchers) watcher(); };
  return {
    subscribe: (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; },
    getState: () => ({ sheet }),
    openSheet: (name: string) => set(name),
    closeSheet: () => set(null),
    leave: () => {},
  } as unknown as MobileNav;
}
const onPhone = (query: string) => ({ matches: query.includes("max-width"), media: query, addEventListener: () => {}, removeEventListener: () => {}, addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false });
/** Mounts the phone's menu with the window behind it, on a phone-sized window. */
async function mountPhone(extra: Partial<React.ComponentProps<typeof HeaderMenuSheet>> = {}) {
  const held = window.matchMedia;
  const view = window as unknown as { matchMedia: unknown };
  view.matchMedia = onPhone;
  (globalThis as unknown as { matchMedia: unknown }).matchMedia = onPhone;
  restoreMedia = () => { view.matchMedia = held; (globalThis as unknown as { matchMedia: unknown }).matchMedia = held; };
  const nav = phoneNav();
  await mount(
    <MobileNavContext.Provider value={nav}>
      <HeaderMenuSheet title="atlas" project="atlas" nav={nav} board={[]} onClose={() => {}} {...extra} />
      <SettingsWindowHost project="atlas" />
    </MobileNavContext.Provider>,
  );
  return nav;
}
let restoreMedia: () => void = () => {};
afterEach(() => { restoreMedia(); restoreMedia = () => {}; });
const inWindow = (selector: string) => document.querySelector<HTMLElement>(`[data-settings-window] ${selector}`);
const section = (id: string) => document.querySelector<HTMLElement>(`[data-settings-section-row='${id}']`);

for (const lang of ["en", "uk"] as const) test(`${lang}: at rest, three cells and three rows; Settings shows memory's state and opens the one window on its sections`, async () => {
  soloReader();
  setLocale(lang);
  let closed = 0;
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => { closed += 1; }} />);
  const cells = [...host.querySelectorAll("[data-header-menu-cells] > *")];
  expect(cells.map((cell) => cell.textContent)).toEqual([translate(lang, "headerMenu.cell.activity"), translate(lang, "headerMenu.cell.team"), translate(lang, "headerMenu.cell.update")]);
  expect(cells[0]!.getAttribute("href")).toBe("/activity");
  expect(cells[1]!.getAttribute("href")).toBe("/team");
  const settings = host.querySelector("[data-rail-menu-settings]")!;
  expect(settings.textContent).toContain(translate(lang, "headerMenu.settings"));
  expect(settings.querySelector("[data-memory-state]")!.textContent).toBe(translate(lang, "memoryState.short", { state: translate(lang, "memoryState.short.working") }));
  expect(settings.textContent).toContain("10");
  /* Nothing of the settings shows at rest, and no entry appears twice. */
  expect(host.querySelector("[data-rail-menu-agent-mapping]")).toBeNull();
  expect(host.querySelector("[data-rail-menu-memory]")).toBeNull();
  expect(closed).toBe(0);
});

for (const lang of ["en", "uk"] as const) test(`${lang}: Settings closes the menu and the window holds every entry of the old page, in sections, with a page's back row`, async () => {
  soloReader();
  setLocale(lang);
  let closed = 0;
  const host = await mount(<><HeaderMenuPanel project="atlas" onClose={() => { closed += 1; }} /><SettingsWindowHost project="atlas" /></>);
  expect(document.querySelector("[data-settings-window]")).toBeNull();
  await click(host.querySelector("[data-rail-menu-settings]"));
  expect(closed).toBe(1);
  expect([...document.querySelectorAll("[data-settings-section-row]")].map((row) => row.getAttribute("data-settings-section-row"))).toEqual(["general", "memory", "keys", "roles", "dictation", "privacy", "telegram", "voice", "linked", "relay"]);
  expect(section("general")!.getAttribute("aria-current")).toBe("page");
  expect(inWindow("[data-header-menu-language]")!.textContent).toContain(translate(lang, "rail.menuLanguage"));
  expect(inWindow("[data-header-menu-push]")).not.toBeNull();

  await click(section("memory"));
  expect(inWindow("[data-memory-state]")!.textContent).toBe(translate(lang, "memoryState.working", { count: 61 }));
  expect(inWindow("[data-memory-page]")).not.toBeNull();
  const memorySource = inWindow("[data-header-menu-memory-source]")!;
  expect(memorySource.querySelector("[data-memory-source-title]")!.textContent).toBe(translate(lang, "memorySource.title"));
  expect(memorySource.querySelector("[data-memory-source-line]")!.textContent).toBe(`${translate(lang, "memorySource.unchosen")} ${translate(lang, "memorySource.limit")}`);

  await click(section("keys"));
  expect(inWindow("[data-keys-state]")!.textContent).toBe(translate(lang, "keys.rowState", { set: 2, total: 6 }));

  await click(section("roles"));
  expect(inWindow("[data-rail-menu-agent-mapping]")!.textContent).toBe(translate(lang, "onboarding.mappingTitle"));
  expect(inWindow("[data-header-menu-workers]")!.textContent).toContain(translate(lang, "workers.hereRunning", { here: 7, machine: 19 }));
  expect(section("relay")!.textContent).toBe(translate(lang, "headerMenu.relay"));
});

test("the openers keep working: the install notice's event lands on Privacy, the companion's notice on Voice, and Escape closes the window", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openTelemetrySettings(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(section("privacy")!.getAttribute("aria-current")).toBe("page");
  expect(inWindow("[data-telemetry-settings]")).not.toBeNull();
  await act(async () => { openVoiceCompanionSettings(); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(section("voice")!.getAttribute("aria-current")).toBe("page");
  expect(inWindow("[data-voice-companion-settings]")).not.toBeNull();
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(document.querySelector("[data-settings-window]")).toBeNull();
});

test("a section that is a window of its own closes this one and calls its own opener", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  const heard: string[] = [];
  const hear = (event: Event) => heard.push(event.type);
  for (const name of ["delegatus:open-external-relay-settings", "delegatus:open-linked-settings"]) window.addEventListener(name, hear);
  try {
    const { openSettings } = await import("@/components/settings/openSettings");
    await act(async () => { openSettings("privacy"); });
    await click(section("relay"));
    expect(document.querySelector("[data-settings-window]")).toBeNull();
    await act(async () => { openSettings("privacy"); });
    await click(section("linked"));
    expect(document.querySelector("[data-settings-window]")).toBeNull();
    expect(heard).toHaveLength(2);
  } finally { for (const name of ["delegatus:open-external-relay-settings", "delegatus:open-linked-settings"]) window.removeEventListener(name, hear); }
});

test("phone: Settings takes the menu sheet's place; its list leads to Voice Delegatus and back", async () => {
  const nav = await mountPhone();
  await click(document.querySelector('[data-mobile2-sheet="menu"] [data-mobile2-menu-row="settings"]'));
  expect(nav.getState().sheet).toBe("settings");
  const sheet = () => document.querySelector<HTMLElement>("[data-mobile2-sheet='settings']")!;
  const row = sheet().querySelector('[data-mobile2-menu-row="voice-companion"]')!;
  expect(row.textContent).toBe(translate("en", "voiceCompanion.settings.label"));
  await click(row);
  expect(sheet().querySelector("[data-voice-companion-settings]")).not.toBeNull();
  expect(document.activeElement).toBe(sheet().querySelector("[data-settings-back]"));
  await click(sheet().querySelector("[data-settings-back]"));
  expect(document.activeElement).toBe(sheet().querySelector('[data-settings-section-row="voice"]'));
});

for (const lang of ["en", "uk"] as const) test(`${lang} phone: «Показати голос» stands directly above Settings only while the voice head is on and hidden, and a tap closes the sheet and shows the head`, async () => {
  setLocale(lang);
  dom.innerWidth = 390;
  let closed = 0;
  const nav = { closeSheet: () => {}, leave: () => {} } as unknown as MobileNav;
  await mount(<HeaderMenuSheet title="atlas" project="atlas" nav={nav} board={[]} onClose={() => { closed += 1; }} />);
  const keys = () => [...document.querySelectorAll("[data-mobile2-menu-row]")].map((row) => row.getAttribute("data-mobile2-menu-row"));
  const atRest = keys();
  expect(atRest).not.toContain("voice-show");
  /* Hidden while the companion is off: nothing to show. */
  await act(async () => hidePhoneVoice());
  expect(keys()).toEqual(atRest);
  /* Shown while on: the menu is as it was. */
  await act(async () => { resetPhoneVoiceForTests(); localStorage.clear(); setPhoneVoiceAvailable(true); });
  expect(keys()).toEqual(atRest);
  await act(async () => hidePhoneVoice());
  const withRow = keys();
  expect(withRow.indexOf("voice-show")).toBe(withRow.indexOf("settings") - 1);
  expect(withRow.filter((key) => key !== "voice-show")).toEqual(atRest);
  const row = document.querySelector('[data-mobile2-menu-row="voice-show"]')!;
  expect(row.textContent).toBe(translate(lang, "voiceCompanion.show"));
  expect(row.textContent).toBe(lang === "uk" ? "Показати голос" : "Show voice");
  await click(row);
  expect(closed).toBe(1);
  expect(readPhoneVoice()).toMatchObject({ hidden: false, side: "right", available: true });
  expect(keys()).not.toContain("voice-show");
});

test("desktop: the ⋯ menu never offers «Показати голос»", async () => {
  setPhoneVoiceAvailable(true);
  hidePhoneVoice();
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  expect(host.textContent).not.toContain(translate("en", "voiceCompanion.show"));
  await click(host.querySelector("[data-rail-menu-settings]"));
  expect(host.textContent).not.toContain(translate("en", "voiceCompanion.show"));
});

test("Help and learning opens in place under its own row", async () => {
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  const help = host.querySelector("[data-rail-menu-help]")!;
  expect(help.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-rail-menu-setup-guide]")).toBeNull();
  await click(help);
  expect(help.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("[data-rail-menu-year]")).toBeNull();
  expect(help.textContent).toEndWith("2");
  act(() => setTeamViewForTests({ mode: "solo" } as Parameters<typeof setTeamViewForTests>[0]));
  expect(help.textContent).toEndWith("3");
  const year = host.querySelector("[data-rail-menu-year]")!;
  expect(year.getAttribute("href")).toBe("/year");
  expect(year.previousElementSibling?.hasAttribute("data-rail-menu-interface-walk")).toBe(true);
  expect(yearReads).toBe(0);
  expect(host.querySelector("[data-header-menu-cells]")).not.toBeNull();
  expect(host.querySelector("[data-rail-menu-setup-guide]")!.textContent).toBe(translate("en", "onboarding.menu.guide"));
  expect(host.querySelector("[data-rail-menu-interface-walk]")!.textContent).toBe(translate("en", "onboarding.menu.walk"));
});

test("the overview has no project: Settings carries no memory state and the window no memory panel, but the installation's memory row", async () => {
  const host = await mount(<><HeaderMenuPanel project={null} onClose={() => {}} /><SettingsWindowHost project={null} /></>);
  const settings = host.querySelector("[data-rail-menu-settings]")!;
  expect(settings.querySelector("[data-memory-state]")).toBeNull();
  await click(settings);
  await click(section("memory"));
  expect(inWindow("[data-memory-page]")).toBeNull();
  expect(inWindow("[data-header-menu-memory-source] [data-memory-source-line]")!.textContent).toBe(`${translate("en", "memorySource.unchosen")} ${translate("en", "memorySource.limit")}`);
  expect(section("keys")).not.toBeNull();
});

for (const lang of ["en", "uk"] as const) test(`${lang}: «Keys» is a section with Import keys under it, and back returns to where it was`, async () => {
  setLocale(lang);
  await mount(<SettingsWindowHost project="atlas" />);
  const { openSettings } = await import("@/components/settings/openSettings");
  await act(async () => { openSettings("keys"); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const rows = [...document.querySelectorAll("[data-keys-row]")].map((row) => [row.getAttribute("data-keys-row"), row.getAttribute("data-keys-source")]);
  expect(rows).toEqual([["openrouter", "file"], ["openai", "env"], ["chatgpt-plan", null], ["elevenlabs", "missing"], ["soniox", "missing"], ["fishaudio", "missing"], ["telegram", "missing"]]);
  await click(document.querySelector("[data-keys-open-import]"));
  expect(inWindow("[data-header-menu-page='keys-import'] [data-keys-import-text]")).not.toBeNull();
  expect(inWindow("[data-settings-back]")!.textContent).toBe(`${translate(lang, "keys.title")}·${translate(lang, "keys.import")}`);
  expect(document.activeElement).toBe(inWindow("[data-settings-back]"));
  await click(inWindow("[data-settings-back]"));
  expect(inWindow("[data-header-menu-page='keys']")).not.toBeNull();
});

test("«Open Keys» from a place that asked for a key opens the window on «Keys», with that key's field open", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  expect(document.querySelector("[data-settings-window]")).toBeNull();
  await act(async () => { openKeys("soniox"); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(inWindow("[data-header-menu-page='keys']")).not.toBeNull();
  expect(inWindow("[data-keys-row='soniox'] [data-keys-field='soniox'] input")).not.toBeNull();
  expect(document.activeElement).toBe(inWindow("[data-keys-field='soniox'] input"));
  expect(document.querySelectorAll("[data-keys-field]")).toHaveLength(1);
});

test("«Open Keys» while the window shows another section turns it to «Keys»; a set key takes focus on its first button", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  const { openSettings } = await import("@/components/settings/openSettings");
  await act(async () => { openSettings("memory"); });
  await act(async () => { openKeys("openrouter"); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(inWindow("[data-header-menu-page='keys']")).not.toBeNull();
  expect(document.querySelector("[data-keys-field]")).toBeNull();
  expect(document.activeElement).toBe(inWindow("[data-keys-eye='openrouter']"));
});

test("phone: «Open Keys» opens the Settings sheet on «Keys» on that key", async () => {
  const nav = await mountPhone();
  await act(async () => { openKeys("fishaudio"); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  expect(nav.getState().sheet).toBe("settings");
  expect(document.querySelector("[data-mobile2-sheet='settings'] [data-keys-page]")).not.toBeNull();
  expect(document.querySelector("[data-keys-field='fishaudio'] input")).not.toBeNull();
});

test("phone: create cells, the board's rows, the header's cells and rows, and the project's rules as a page", async () => {
  dom.innerWidth = 390;
  const closes: string[] = [];
  const nav = { closeSheet: () => closes.push("close"), leave: (url: string) => closes.push(`leave ${url}`) } as unknown as MobileNav;
  const host = await mount(
    <HeaderMenuSheet
      title="atlas"
      project="atlas"
      nav={nav}
      board={[{ kind: "row", key: "tasks", label: "Tasks", onSelect: () => {} }]}
      create={[{ kind: "row", key: "new-task", label: "New task", onSelect: () => {} }]}
      rules={[{ kind: "row", key: "archive", label: "Archive", onSelect: () => {} }]}
      onClose={() => closes.push("close")}
    />,
  );
  const sheet = document.body;
  const rows = [...sheet.querySelectorAll("[data-mobile2-menu-row]")].map((row) => row.getAttribute("data-mobile2-menu-row"));
  expect(rows).toEqual(["new-task", "tasks", "activity", "team", "self-update", "settings", "help", "rules"]);
  expect(sheet.querySelector("[data-mobile2-menu-row='settings'] [data-memory-state]")).not.toBeNull();
  await click(sheet.querySelector("[data-mobile2-menu-row='help']"));
  expect([...sheet.querySelectorAll("[data-mobile2-menu-row]")].map((row) => row.getAttribute("data-mobile2-menu-row"))).toEqual(["back", "setup-guide", "interface-walk"]);
  await click(sheet.querySelector("[data-mobile2-menu-row='back']"));
  expect(sheet.querySelector("[data-header-menu-cells]")).not.toBeNull();
  await click(sheet.querySelector("[data-mobile2-menu-row='rules']"));
  expect([...sheet.querySelectorAll("[data-mobile2-menu-row]")].map((row) => row.getAttribute("data-mobile2-menu-row"))).toEqual(["back", "archive"]);
  expect(host).not.toBeNull();
});

test("phone: the General section holds sound, keep awake's place and Stop Delegatus, whose question is a page of its own", async () => {
  await mountPhone();
  await click(document.querySelector('[data-mobile2-sheet="menu"] [data-mobile2-menu-row="settings"]'));
  const sheet = () => document.querySelector<HTMLElement>("[data-mobile2-sheet='settings']")!;
  expect([...sheet().querySelectorAll("[data-settings-section-row]")].map((row) => row.getAttribute("data-settings-section-row"))).toEqual(["general", "memory", "keys", "roles", "dictation", "privacy", "telegram", "voice", "linked", "relay"]);
  await click(sheet().querySelector('[data-settings-section-row="general"]'));
  expect(sheet().textContent).toContain(translate("en", "mobile2.menu.sound"));
  await click(sheet().querySelector("[data-mobile2-menu-row='stop-all']"));
  expect(sheet().querySelector("[data-stop-all-text]")!.textContent).toBe(translate("en", "headerMenu.stopAll.confirm"));
  await click(sheet().querySelector("[data-stop-all-cancel]"));
  expect(sheet().querySelector("[data-stop-all-text]")).toBeNull();
  expect(sheet().querySelector("[data-mobile2-menu-row='stop-all']")).not.toBeNull();
});

test("Settings → Telegram: the desktop signs the personal account in from a page of its own; the phone keeps it on its accounts screen", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openSettings("telegram"); });
  await act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  const row = inWindow("[data-telegram-account-row]")!;
  expect(row.getAttribute("data-telegram-account-row")).toBe("disconnected");
  expect(row.textContent).toContain(translate("en", "telegram.status.disconnected"));
  await click(row.querySelector("button"));
  const connect = [...inWindow("[data-telegram-account-page]")!.querySelectorAll("button")].find((button) => button.textContent === translate("en", "telegram.connect"))!;
  await click(connect);
  expect(telegramPosts).toEqual([{ action: "start" }]);
  await act(async () => { root!.unmount(); });
  document.body.innerHTML = "";
  await mountPhone();
  await click(document.querySelector('[data-mobile2-sheet="menu"] [data-mobile2-menu-row="settings"]'));
  await click(document.querySelector('[data-mobile2-sheet="settings"] [data-settings-section-row="telegram"]'));
  expect(document.querySelector("[data-telegram-settings]")).not.toBeNull();
  expect(document.querySelector("[data-telegram-account-row]")).toBeNull();
});

test("desktop: Escape closes the menu from every page and hands focus back to ⋯", async () => {
  const host = await mount(<SidebarMenu project="atlas" />);
  const trigger = host.querySelector<HTMLButtonElement>("[data-rail-menu]")!;
  const escape = async () => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); };
  const pages: [string, string[]][] = [
    ["rest", []],
    ["help", ["[data-rail-menu-help]"]],
  ];
  for (const [name, path] of pages) {
    await click(trigger);
    for (const step of path) await click(host.querySelector(step));
    if (path.length) expect(document.activeElement === document.body).toBe(false);
    await escape();
    expect([name, host.querySelector("[data-rail-menu-panel]"), trigger.getAttribute("aria-expanded")]).toEqual([name, null, "false"]);
    expect([name, document.activeElement === trigger]).toEqual([name, true]);
  }
});

test("phone: a page takes focus on its back row, and back returns it to the row that opened the page", async () => {
  dom.innerWidth = 390;
  const nav = { closeSheet: () => {}, leave: () => {} } as unknown as MobileNav;
  await mount(
    <HeaderMenuSheet title="atlas" project="atlas" nav={nav} board={[]} rules={[{ kind: "row", key: "archive", label: "Archive", onSelect: () => {} }]} onClose={() => {}} />,
  );
  const row = (key: string) => document.querySelector<HTMLElement>(`[data-mobile2-sheet='menu'] [data-mobile2-menu-row='${key}']`);
  const press = async (key: string) => { row(key)!.focus(); await click(row(key)); };
  for (const path of [["help"], ["rules"]]) {
    for (const key of path) {
      await press(key);
      expect([key, document.activeElement?.getAttribute("data-mobile2-menu-row")]).toEqual([key, "back"]);
    }
    for (const key of [...path].reverse()) {
      await press("back");
      expect([key, document.activeElement === row(key)]).toEqual([key, true]);
    }
  }
});

/* «Stop Delegatus» (`delegatus stop --all`): the row asks first, posts only on
   the confirming press, and keeps the answer in place. */
for (const lang of ["en", "uk"] as const) test(`${lang}: Stop Delegatus asks, posts the confirmation once, and says the stop has started`, async () => {
  setLocale(lang);
  let closed = 0;
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => { closed += 1; }} />);
  const row = host.querySelector("[data-rail-menu-stop-all]")!;
  expect(row.textContent).toBe(translate(lang, "headerMenu.stopAll"));
  expect(row.getAttribute("aria-expanded")).toBe("false");
  expect(host.querySelector("[data-stop-all-go]")).toBeNull();

  await click(row);
  expect(row.getAttribute("aria-expanded")).toBe("true");
  expect(host.querySelector("[data-stop-all-text]")!.textContent).toBe(translate(lang, "headerMenu.stopAll.confirm"));
  await click(host.querySelector("[data-stop-all-cancel]"));
  expect(host.querySelector("[data-stop-all-text]")).toBeNull();
  expect(stopPosts).toEqual([]);

  await click(row);
  expect(host.querySelector("[data-stop-all-go]")!.textContent).toBe(translate(lang, "headerMenu.stopAll.go"));
  await click(host.querySelector("[data-stop-all-go]"));
  expect(stopPosts).toEqual([{ method: "POST", body: { confirm: true, lang } }]);
  const answer = host.querySelector("[data-stop-all-text]")!;
  expect(answer.textContent).toBe(translate(lang, "headerMenu.stopAll.started"));
  expect(answer.getAttribute("role")).toBe("status");
  expect(host.querySelector("[data-stop-all-go]")).toBeNull();
  /* A second press on the row changes nothing once the stop has started. */
  await click(row);
  expect(host.querySelector("[data-stop-all-text]")!.textContent).toBe(translate(lang, "headerMenu.stopAll.started"));
  expect(stopPosts).toHaveLength(1);
  expect(closed).toBe(0);
});

for (const [code, status, key] of [
  ["no-launcher", 409, "headerMenu.stopAll.noLauncher"],
  ["unavailable", 409, "headerMenu.stopAll.unavailable"],
  ["owner_required", 403, "headerMenu.stopAll.ownerOnly"],
  ["failed", 500, "headerMenu.stopAll.failed"],
  ["something-new", 500, "headerMenu.stopAll.failed"],
] as const) test(`a refused stop (${code}) is told in words, never as its code`, async () => {
  stopAnswer = () => Response.json({ error: "refused", code }, { status });
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  await click(host.querySelector("[data-rail-menu-stop-all]"));
  await click(host.querySelector("[data-stop-all-go]"));
  const answer = host.querySelector("[data-stop-all-text]")!;
  expect(answer.textContent).toBe(translate("en", key));
  expect(answer.textContent).not.toContain(code);
});

test("a stop the network never answers is told as not started", async () => {
  stopAnswer = () => { throw new TypeError("network down"); };
  const host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  await click(host.querySelector("[data-rail-menu-stop-all]"));
  await click(host.querySelector("[data-stop-all-go]"));
  expect(host.querySelector("[data-stop-all-text]")!.textContent).toBe(translate("en", "headerMenu.stopAll.failed"));
});

test("on a team install only the owner is offered Stop Delegatus", async () => {
  const view = (role: "owner" | "member") => ({ mode: "team", me: { id: "m1", name: "Ada", color: "blue", initials: "A", role, status: "active", telegram: null },
    members: [], methods: {} }) as unknown as Parameters<typeof setTeamViewForTests>[0];
  setTeamViewForTests(view("member"));
  let host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  expect(host.querySelector("[data-rail-menu-stop-all]")).toBeNull();
  await click(host.querySelector("[data-rail-menu-help]"));
  expect(host.querySelector("[data-rail-menu-year]")).toBeNull();
  act(() => setTeamViewForTests(view("owner")));
  expect(host.querySelector("[data-rail-menu-year]")).not.toBeNull();
  act(() => root?.unmount()); root = undefined; document.body.innerHTML = "";
  setTeamViewForTests(view("owner"));
  host = await mount(<HeaderMenuPanel project="atlas" onClose={() => {}} />);
  expect(host.querySelector("[data-rail-menu-stop-all]")).not.toBeNull();
});

for (const lang of ["en", "uk"] as const) test(`${lang} phone: Stop Delegatus stands in General, asks on a page of its own and posts the same confirmation`, async () => {
  setLocale(lang);
  await mountPhone();
  const sheet = () => document.querySelector<HTMLElement>("[data-mobile2-sheet='settings']")!;
  expect(document.querySelector('[data-mobile2-menu-row="stop-all"]')).toBeNull();
  await click(document.querySelector('[data-mobile2-sheet="menu"] [data-mobile2-menu-row="settings"]'));
  await click(sheet().querySelector('[data-settings-section-row="general"]'));
  const row = () => sheet().querySelector<HTMLElement>('[data-mobile2-menu-row="stop-all"]');
  expect(row()!.textContent).toBe(translate(lang, "headerMenu.stopAll"));
  await click(row());
  expect(sheet().querySelector("[data-settings-back]")!.textContent).toContain(translate(lang, "headerMenu.stopAll"));
  expect(sheet().querySelector("[data-stop-all-text]")!.textContent).toBe(translate(lang, "headerMenu.stopAll.confirm"));
  /* Cancel returns to the section, onto the row that opened the question. */
  await click(sheet().querySelector("[data-stop-all-cancel]"));
  expect(sheet().querySelector("[data-stop-all-text]")).toBeNull();
  expect(document.activeElement).toBe(row());
  expect(stopPosts).toEqual([]);
  await click(row());
  await click(sheet().querySelector("[data-stop-all-go]"));
  expect(stopPosts).toEqual([{ method: "POST", body: { confirm: true, lang } }]);
  expect(sheet().querySelector("[data-stop-all-text]")!.textContent).toBe(translate(lang, "headerMenu.stopAll.started"));
});

/*
 * «Agent mapping» is a page of «Roles and workers» (2026-12-02: the window had opened on its own, with no way back to
 * the section). It opens in the section's place under the back row; back, Escape and the phone's back gesture return
 * to the section at its scroll; its sign-in opens the Accounts page, whose back returns to the mapping.
 */
const SIGNED_IN = { id: "main", label: "Main", kind: "managed", authPresent: true, loginPending: false, loginState: "idle", deviceAuth: null };
const codexSignedOut = () => Response.json({ claude: { active: "main", cli: "found", accounts: [SIGNED_IN] }, codex: { active: "", cli: "found", accounts: [] } });
const settle = async () => { for (let round = 0; round < 6; round += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const escapeKey = async () => { await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); }); await settle(); };

for (const lang of ["en", "uk"] as const) test(`${lang}: desktop: the mapping opens in the section's place, and back, Escape and its Accounts page all lead back`, async () => {
  setLocale(lang);
  accountsAnswer = codexSignedOut;
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openSettings("roles"); });
  await settle();
  const scroller = inWindow("[data-settings-scroller]")!;
  scroller.scrollTop = 37;
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await settle();
  /* In the window, under the back row naming the section; the section list stays where it was. */
  expect(inWindow("[data-header-menu-page='agent-mapping']")).not.toBeNull();
  expect(inWindow("[data-agent-mapping]")).not.toBeNull();
  expect(inWindow("[data-settings-back]")!.textContent).toBe(`${translate(lang, "settings.section.roles")}·${translate(lang, "onboarding.mappingTitle")}`);
  expect(section("roles")!.getAttribute("aria-current")).toBe("page");
  expect(document.querySelector("[data-onboarding-dialog]")).toBeNull();
  expect(document.activeElement?.hasAttribute("data-settings-back")).toBe(true);
  /* Escape returns to the section, the row that opened the page focused, the scroll where it was. */
  await escapeKey();
  expect(document.querySelector("[data-settings-window]")).not.toBeNull();
  expect(inWindow("[data-header-menu-page='roles']")).not.toBeNull();
  expect(document.activeElement === inWindow("[data-rail-menu-agent-mapping]")).toBe(true);
  expect(inWindow("[data-settings-scroller]")!.scrollTop).toBe(37);
  /* The back row does the same. */
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await click(inWindow("[data-settings-back]"));
  expect(inWindow("[data-header-menu-page='roles']")).not.toBeNull();
  /* Codex answered with no account: its rows offer Sign in, which opens the Accounts page on Codex's row. */
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await settle();
  const signIn = inWindow("[data-mapping-row] [data-mapping-connect='codex']");
  await click(signIn);
  await settle();
  expect(inWindow("[data-header-menu-page='mapping-accounts']")).not.toBeNull();
  expect(inWindow("[data-header-menu-page='mapping-accounts'] [data-onboarding-engine='codex']")).not.toBeNull();
  expect(inWindow("[data-settings-back]")!.textContent).toBe(`${translate(lang, "onboarding.mappingTitle")}·${translate(lang, "onboarding.engines.heading")}`);
  /* Back from the accounts lands on the mapping, not the section; the next Escape on the section; the next closes. */
  await escapeKey();
  expect(inWindow("[data-header-menu-page='agent-mapping']")).not.toBeNull();
  await escapeKey();
  expect(inWindow("[data-header-menu-page='roles']")).not.toBeNull();
  await escapeKey();
  expect(document.querySelector("[data-settings-window]")).toBeNull();
});

test("desktop: Dictation is a section of the window, with no hand-off and no dead end", async () => {
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openSettings("general"); });
  await click(section("dictation"));
  await settle();
  expect(document.querySelector("[data-settings-window]")).not.toBeNull();
  expect(section("dictation")!.getAttribute("aria-current")).toBe("page");
  expect(inWindow("[data-header-menu-page='dictation'] [data-onboarding-voice]")).not.toBeNull();
  expect(document.querySelector("[data-onboarding-dialog]")).toBeNull();
  /* The section list is the way on: Roles is a press away. */
  await click(section("roles"));
  expect(inWindow("[data-header-menu-page='roles']")).not.toBeNull();
});

/** The phone's navigation as the window sees it: one sheet, a close by the window's own hand, and a back gesture, which
    pops the sheet's history entry without asking the window. */
function gestureNav() {
  let state: { sheet: string | null; motion: string } = { sheet: null, motion: "load" };
  const watchers = new Set<() => void>();
  const set = (next: typeof state) => { state = next; for (const watcher of [...watchers]) watcher(); };
  const nav = {
    subscribe: (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; },
    getState: () => state,
    openSheet: (name: string) => set({ sheet: name, motion: "sheet" }),
    closeSheet: () => set({ sheet: null, motion: "sheet" }),
    leave: () => {},
    home: () => set({ sheet: null, motion: "act" }),
  };
  return { nav: nav as unknown as MobileNav, gesture: () => act(async () => { set({ sheet: null, motion: "sheet" }); }), home: () => act(async () => { nav.home(); }) };
}

async function mountPhoneSettings() {
  const held = window.matchMedia;
  const view = window as unknown as { matchMedia: unknown };
  view.matchMedia = onPhone;
  (globalThis as unknown as { matchMedia: unknown }).matchMedia = onPhone;
  restoreMedia = () => { view.matchMedia = held; (globalThis as unknown as { matchMedia: unknown }).matchMedia = held; };
  const phone = gestureNav();
  await mount(<MobileNavContext.Provider value={phone.nav}><SettingsWindowHost project="atlas" /></MobileNavContext.Provider>);
  return phone;
}
const sheet = () => document.querySelector<HTMLElement>("[data-mobile2-sheet='settings']");

for (const lang of ["en", "uk"] as const) test(`${lang}: phone: the mapping is a page of the sheet, and the back row and the back gesture return to the section at its scroll`, async () => {
  setLocale(lang);
  const phone = await mountPhoneSettings();
  await act(async () => { openSettings("roles"); });
  await settle();
  const body = sheet()!.querySelector<HTMLElement>("[data-mobile2-sheet-body]")!;
  body.scrollTop = 25;
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await settle();
  expect(sheet()!.querySelector("[data-header-menu-page='agent-mapping']")).not.toBeNull();
  expect(sheet()!.querySelector("[data-settings-back]")!.textContent).toBe(`${translate(lang, "settings.section.roles")}·${translate(lang, "onboarding.mappingTitle")}`);
  /* The card layout the phone asks for. */
  expect(sheet()!.querySelector("[data-agent-mapping]")?.getAttribute("data-mapping-layout")).toBe("card");
  /* The back gesture pops the sheet's entry: the window comes back on the section, at its scroll. */
  await phone.gesture();
  await settle();
  expect(sheet()).not.toBeNull();
  expect(sheet()!.querySelector("[data-header-menu-page='roles']")).not.toBeNull();
  expect(sheet()!.querySelector<HTMLElement>("[data-mobile2-sheet-body]")!.scrollTop).toBe(25);
  /* The back row from the mapping does the same. */
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await click(sheet()!.querySelector("[data-settings-back]"));
  expect(sheet()!.querySelector("[data-header-menu-page='roles']")).not.toBeNull();
  /* On the section itself the gesture closes the window, as before. */
  await phone.gesture();
  await settle();
  expect(sheet()).toBeNull();
});

test("phone: a close by the window's own hand or the Viewer moving elsewhere stays a close, even on the mapping", async () => {
  const phone = await mountPhoneSettings();
  await act(async () => { openSettings("roles"); });
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await click(sheet()!.querySelector("[data-mobile2-close]"));
  await settle();
  expect(sheet()).toBeNull();
  await act(async () => { openSettings("roles"); });
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await phone.home();
  await settle();
  expect(sheet()).toBeNull();
});

test("phone: Dictation opens as a section page with the sheet's back row, not as a window of its own", async () => {
  await mountPhoneSettings();
  await act(async () => { openSettings(null); });
  await settle();
  expect(sheet()!.querySelector("[data-settings-section-row='dictation'] [data-settings-hand-off]")).toBeNull();
  await click(sheet()!.querySelector("[data-settings-section-row='dictation']"));
  await settle();
  expect(sheet()!.querySelector("[data-header-menu-page='dictation'] [data-onboarding-voice]")).not.toBeNull();
  expect(document.querySelector("[data-onboarding-dialog]")).toBeNull();
  await click(sheet()!.querySelector("[data-settings-back]"));
  expect(sheet()!.querySelector("[data-header-menu-page='settings-sections']")).not.toBeNull();
});

/* The last row on Codex stands in the rarely used group, which is closed until opened. */
async function lowerCodexRow(root: () => HTMLElement) {
  await click(root().querySelector("[data-mapping-group='rare'] button[aria-expanded]"));
  const buttons = [...root().querySelectorAll<HTMLElement>("[data-mapping-row] [data-mapping-connect='codex']")];
  expect(buttons.length).toBeGreaterThan(1);
  const button = buttons.at(-1)!;
  return { button, row: button.closest("[data-mapping-row]")!.getAttribute("data-mapping-row")! };
}
const connectOf = (root: () => HTMLElement, row: string) => root().querySelector<HTMLElement>(`[data-mapping-row='${row}'] [data-mapping-connect='codex']`);

test("desktop: back from the sign-in lands on the row that was left, at its scroll, with its Sign in focused", async () => {
  accountsAnswer = codexSignedOut;
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openSettings("roles"); });
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await settle();
  const surface = () => document.querySelector<HTMLElement>("[data-settings-window]")!;
  const { button, row } = await lowerCodexRow(surface);
  inWindow("[data-settings-scroller]")!.scrollTop = 310;
  await click(button);
  await settle();
  expect(inWindow("[data-header-menu-page='mapping-accounts']")).not.toBeNull();
  /* Back, read before any answer lands: the rows are already there, the rare group still open. */
  await act(async () => { (inWindow("[data-settings-back]") as HTMLElement).click(); });
  expect(inWindow("[data-agent-mapping='loading']")).toBeNull();
  /* Antigravity is read anew, and what was known of it stays meanwhile: no line comes and goes above the rows. */
  expect(inWindow("[data-mapping-accounts]")).toBeNull();
  expect(connectOf(surface, row)).not.toBeNull();
  expect(inWindow("[data-settings-scroller]")!.scrollTop).toBe(310);
  expect(document.activeElement === connectOf(surface, row)).toBe(true);
  /* Leaving for the section and opening the page again starts it fresh. */
  await click(inWindow("[data-settings-back]"));
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await settle();
  expect(inWindow("[data-mapping-group='rare'] button[aria-expanded]")!.getAttribute("aria-expanded")).toBe("false");
});

test("phone: Escape steps back from the Accounts page to the mapping and from the mapping to the section at its scroll, then closes", async () => {
  accountsAnswer = codexSignedOut;
  await mountPhoneSettings();
  await act(async () => { openSettings("roles"); });
  await settle();
  const body = () => sheet()!.querySelector<HTMLElement>("[data-mobile2-sheet-body]")!;
  body().scrollTop = 25;
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await settle();
  await click(sheet()!.querySelector("[data-mapping-row] [data-mapping-connect='codex']"));
  await settle();
  expect(sheet()!.querySelector("[data-header-menu-page='mapping-accounts']")).not.toBeNull();
  await escapeKey();
  expect(sheet()!.querySelector("[data-header-menu-page='agent-mapping']")).not.toBeNull();
  await escapeKey();
  expect(sheet()!.querySelector("[data-header-menu-page='roles']")).not.toBeNull();
  expect(body().scrollTop).toBe(25);
  await escapeKey();
  expect(sheet()).toBeNull();
});

test("phone: the back gesture on the Accounts page brings the mapping back on the row that was left", async () => {
  accountsAnswer = codexSignedOut;
  const phone = await mountPhoneSettings();
  await act(async () => { openSettings("roles"); });
  await click(sheet()!.querySelector("[data-mobile2-menu-row='agent-mapping']"));
  await settle();
  const { button, row } = await lowerCodexRow(() => sheet()!);
  sheet()!.querySelector<HTMLElement>("[data-mobile2-sheet-body]")!.scrollTop = 420;
  await click(button);
  await settle();
  /* The gesture takes the sheet down and the window brings it back: a new sheet, the table as it was. */
  await phone.gesture();
  await settle();
  expect(sheet()!.querySelector("[data-header-menu-page='agent-mapping']")).not.toBeNull();
  expect(sheet()!.querySelector<HTMLElement>("[data-mobile2-sheet-body]")!.scrollTop).toBe(420);
  expect(document.activeElement === connectOf(() => sheet()!, row)).toBe(true);
});

test("the mapping in Settings runs the one automatic check on an agy with no recorded sign-in, and blames it for nothing", async () => {
  accountsAnswer = codexSignedOut;
  agyAnswer = () => Response.json({ cli: "found", active: "default", accounts: [{ id: "default", label: "Default", kind: "legacy", auth: "unknown", plan: null, checkedAt: null, authPresent: false }] });
  await mount(<SettingsWindowHost project="atlas" />);
  await act(async () => { openSettings("roles"); });
  await click(inWindow("[data-rail-menu-agent-mapping]"));
  await settle();
  expect(agyProbes).toEqual([JSON.stringify({ action: "probe" })]);
  expect(inWindow("[data-engine-state-dot='antigravity']")).toBeNull();
  expect(inWindow("[data-mapping-connect='antigravity']")).toBeNull();
  expect(inWindow("[data-mapping-banner-connect='antigravity']")).toBeNull();
  expect(inWindow("[data-mapping-accounts]")).toBeNull();
  /* Codex, confirmed signed out, still says so. */
  expect(inWindow("[data-engine-state-dot='codex']")).not.toBeNull();
});

test("phone overview resolves Help for the owner and leaves for the year without loading the report", async () => {
  const links: string[] = [];
  const nav = { leave: (url: string) => links.push(url) } as unknown as MobileNav;
  await mount(<HeaderMenuSheet title="Board" project={null} nav={nav} board={[]} onClose={() => {}} />);
  const row = (key: string) => document.querySelector(`[data-mobile2-menu-row='${key}']`);
  const view = (role: string) => ({ mode: "team", me: { role } }) as Parameters<typeof setTeamViewForTests>[0];
  act(() => setTeamViewForTests(view("member")));
  expect(row("help")?.textContent).toEndWith("2");
  await click(row("help"));
  expect(row("year")).toBeNull();
  act(() => setTeamViewForTests(view("owner")));
  expect(row("year")?.previousElementSibling).toBe(row("interface-walk"));
  await click(row("year"));
  expect(links).toEqual(["/year"]);
  expect(yearReads).toBe(0);
});
