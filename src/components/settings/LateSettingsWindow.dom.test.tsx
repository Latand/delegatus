import { afterEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";
import type { MobileNav } from "@/components/mobile/mobileNav";
import * as partModule from "@/lib/client/part";

/* The Settings window's first opening, while the window itself downloads: it
   must land on the section that was asked for, on both surfaces. */

const dom = new Window({ url: "http://127.0.0.1:8899/", width: 1280, height: 800 });
installActEnv();
let phone = false;
const matchMedia = (query: string) => ({ matches: phone && query.includes("max-width"), media: query, onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false });
Object.assign(dom, { matchMedia });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, matchMedia,
  Node: dom.Node, Element: dom.Element, HTMLElement: dom.HTMLElement, HTMLInputElement: dom.HTMLInputElement, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
});
globalThis.fetch = (async () => Response.json({}, { status: 404 })) as unknown as typeof fetch;

/* The module is mocked below; these are its own functions. */
const parts = { ...partModule };

/* The page declares the part once; each case gets it anew, and says when it arrives. */
let current: partModule.Part<unknown>;
let download: () => Promise<unknown>;
let arrive = () => {};
let declared = false;
mock.module("@/lib/client/part", () => ({
  ...parts,
  part: (fetchPart: () => Promise<unknown>) => {
    /* Parts of the window itself are declared later and stay as they are. */
    if (declared) return parts.part(fetchPart);
    download = fetchPart;
    return { load: () => current.load(), state: () => current.state(), subscribe: (listener: () => void) => current.subscribe(listener) };
  },
}));
const { LateSettingsWindow } = await import("./LateSettingsWindow");
declared = true;
const { openSettings } = await import("./openSettings");
const { openKeys } = await import("@/components/keys/openKeys");
const { MobileNavContext } = await import("@/components/mobile/mobileNav");
await import("./SettingsWindow");

function phoneNav(sheet: string | null = null) {
  const watchers = new Set<() => void>();
  const set = (next: string | null) => { sheet = next; for (const watcher of watchers) watcher(); };
  return {
    subscribe: (watcher: () => void) => { watchers.add(watcher); return () => { watchers.delete(watcher); }; },
    getState: () => ({ sheet }),
    openSheet: (name: string) => set(name),
    closeSheet: () => set(null),
  } as unknown as MobileNav;
}

let root: Root | null = null;
async function mount(nav = phoneNav()) {
  current = parts.createPart(async () => { await new Promise<void>((resolve) => { arrive = resolve; }); return download(); });
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root!.render(<MobileNavContext.Provider value={nav}><button id="opener" type="button" /><LateSettingsWindow project={null} /></MobileNavContext.Provider>); });
  (document.getElementById("opener") as HTMLElement).focus();
  return nav;
}
const settle = (run: () => void = () => {}) => act(async () => { run(); await new Promise((done) => setTimeout(done, 20)); });
const frame = () => document.querySelector("[data-late-dialog]");
const shown = () => document.querySelector("[data-settings-window] [data-settings-title]")?.textContent;
const sheets = () => [...document.querySelectorAll("[data-mobile2-sheet='settings']")];
const uiPage = () => document.querySelector("[data-header-menu-page]")?.getAttribute("data-header-menu-page");
afterEach(async () => { await act(async () => { root?.unmount(); }); root = null; phone = false; document.body.innerHTML = ""; });

test("the first opening shows the frame, then the window on the section that was asked for", async () => {
  await mount();
  expect(current.state()).toEqual({ ready: false, failure: null });
  await settle(() => openSettings("privacy"));
  expect(frame()?.getAttribute("aria-label")).toBe("Settings");
  expect(shown()).toBeUndefined();
  await settle(() => arrive());
  expect(frame()).toBeNull();
  expect(shown()).toBe("Privacy");
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(shown()).toBeUndefined();
  expect(document.activeElement?.id).toBe("opener");
  /* From here the window answers by itself. */
  await settle(() => openSettings("memory"));
  expect(shown()).toBe("Shared memory");
  expect(document.querySelectorAll("[role=dialog]")).toHaveLength(1);
});

test("a window closed while it downloads stays closed, and the last request wins", async () => {
  await mount();
  await settle(() => openSettings("privacy"));
  await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
  expect(frame()).toBeNull();
  expect(document.activeElement?.id).toBe("opener");
  await settle(() => arrive());
  expect(shown()).toBeUndefined();

  await act(async () => { root!.unmount(); });
  document.body.innerHTML = "";
  await mount();
  await settle(() => openSettings("memory"));
  await settle(() => openKeys("openrouter"));
  await settle(() => arrive());
  expect(shown()).toBe("Keys");
});

test("on the phone the frame is the sheet itself, and Back takes the request away", async () => {
  phone = true;
  const nav = await mount();
  await settle(() => openSettings("privacy"));
  expect(sheets()).toHaveLength(1);
  expect(uiPage()).toBeUndefined();
  await settle(() => nav.closeSheet());
  expect(sheets()).toHaveLength(0);
  await settle(() => arrive());
  expect(sheets()).toHaveLength(0);
  await settle(() => openSettings(null));
  expect(uiPage()).toBe("settings-sections");
});

test("on the phone the window takes the frame's place on its section, and a reload finds the open sheet again", async () => {
  phone = true;
  await mount();
  await settle(() => openSettings("privacy"));
  await settle(() => arrive());
  expect(sheets()).toHaveLength(1);
  expect(document.querySelector("[data-settings-title]")?.textContent).toBe("Privacy");

  await act(async () => { root!.unmount(); });
  document.body.innerHTML = "";
  await mount(phoneNav("settings"));
  expect(sheets()).toHaveLength(1);
  await settle(() => arrive());
  expect(uiPage()).toBe("settings-sections");
});
