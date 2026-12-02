import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { installActEnv } from "@/test-helpers/actEnv";

/* The mascot's shade behind the dark board: the switch on this device, and when it may glance at the mouse.
   Time is the test's own: the module's timers wait in `pending` until `pass` reaches them. */

const dom = new Window({ url: "http://localhost/", width: 1400, height: 800 });
installActEnv();
type Media = { matches: boolean; listeners: Set<() => void> };
const media: Record<string, Media> = {};
const matchMedia = (query: string) => {
  const entry = media[query] ??= { matches: false, listeners: new Set() };
  return { get matches() { return entry.matches; }, media: query, addEventListener: (_: string, run: () => void) => { entry.listeners.add(run); }, removeEventListener: (_: string, run: () => void) => { entry.listeners.delete(run); } };
};
(dom as unknown as { matchMedia: typeof matchMedia }).matchMedia = matchMedia;
Object.assign(globalThis, { window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Event: dom.Event, MouseEvent: dom.MouseEvent, localStorage: dom.localStorage, matchMedia });
const { BOARD_SHADE_KEY, GLANCE_HOLD_MS, GLANCE_NOTICE_MS, GLANCE_REST_MS, glanceTransform, setBoardShade, startGlances } = await import("@/lib/boardShade");
const { BoardShade } = await import("./BoardShade");
const { BoardShadeRow } = await import("@/components/settings/BoardShadeRow");
const { setLocale, translate } = await import("@/lib/i18n");

const REDUCED = "(prefers-reduced-motion: reduce)";
const DARK = "(prefers-color-scheme: dark)";
const DAY = 86_400_000;

const real = { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
let now = 0, ids = 0;
const pending = new Map<number, { at: number; run: () => void }>();
function takeClock() {
  now = 0; pending.clear();
  globalThis.setTimeout = ((run: () => void, ms = 0) => { pending.set(++ids, { at: now + ms, run }); return ids; }) as unknown as typeof setTimeout;
  globalThis.clearTimeout = ((id: number) => { pending.delete(id); }) as unknown as typeof clearTimeout;
}
function pass(ms: number) {
  const end = now + ms;
  for (;;) {
    const due = [...pending].filter(([, timer]) => timer.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
    if (!due) break;
    pending.delete(due[0]); now = due[1].at; due[1].run();
  }
  now = end;
}

/** The window's `pointermove` listeners: none between glances. */
const ears = new Set<unknown>();
const add = dom.addEventListener.bind(dom), remove = dom.removeEventListener.bind(dom);
dom.addEventListener = ((type: string, run: never, ...rest: never[]) => { if (type === "pointermove") ears.add(run); add(type, run, ...rest); }) as typeof dom.addEventListener;
dom.removeEventListener = ((type: string, run: never, ...rest: never[]) => { if (type === "pointermove") ears.delete(run); remove(type, run, ...rest); }) as typeof dom.removeEventListener;

const move = (x: number, y: number, pointerType = "mouse") => {
  const event = new dom.Event("pointermove");
  Object.assign(event, { clientX: x, clientY: y, pointerType });
  dom.dispatchEvent(event);
};
const change = (query: string, matches: boolean) => { media[query]!.matches = matches; for (const run of media[query]!.listeners) run(); };
let hidden = false;
Object.defineProperty(dom.document, "hidden", { configurable: true, get: () => hidden });
const tab = (next: boolean) => { hidden = next; dom.document.dispatchEvent(new dom.Event("visibilitychange")); };

let root: Root | undefined;
let stop: (() => void) | undefined;
beforeEach(() => {
  hidden = false; ears.clear();
  for (const key of Object.keys(media)) delete media[key];
  matchMedia(REDUCED); matchMedia(DARK); media[DARK]!.matches = true;
  dom.localStorage.clear(); delete document.documentElement.dataset.theme;
});
afterEach(async () => {
  stop?.(); stop = undefined;
  globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout;
  if (root) await act(async () => root!.unmount());
  root = undefined; document.body.innerHTML = "";
});
afterAll(() => { globalThis.setTimeout = real.setTimeout; globalThis.clearTimeout = real.clearTimeout; });

async function mount(node: React.ReactNode) {
  const host = document.createElement("div"); document.body.append(host); root = createRoot(host);
  await act(async () => { root!.render(node); });
  return host;
}
function glances(random = 0) {
  takeClock();
  const layer = document.createElement("div");
  stop = startGlances(layer, () => random);
  return layer;
}

for (const lang of ["en", "uk"] as const) test(`${lang}: on by default, and the switch in Settings takes it off this device and puts it back`, async () => {
  setLocale(lang);
  const host = await mount(<><BoardShade /><BoardShadeRow /></>);
  const shade = () => host.querySelector("[data-board-shade]");
  const control = host.querySelector<HTMLButtonElement>("[role=switch]")!;
  expect(shade()!.getAttribute("aria-hidden")).toBe("true");
  expect(control.getAttribute("aria-label")).toBe(translate(lang, "settings.appearance.shade"));
  expect(control.getAttribute("aria-checked")).toBe("true");
  await act(async () => { control.click(); });
  expect(shade()).toBeNull();
  expect(control.getAttribute("aria-checked")).toBe("false");
  expect(dom.localStorage.getItem(BOARD_SHADE_KEY)).toBe("off");
  expect(ears.size).toBe(0);
  await act(async () => { control.click(); });
  expect(shade()).not.toBeNull();
  expect(dom.localStorage.getItem(BOARD_SHADE_KEY)).toBe("on");
});

test("a device that turned it off starts without it, and another tab's choice is taken", async () => {
  dom.localStorage.setItem(BOARD_SHADE_KEY, "off");
  const host = await mount(<BoardShade />);
  expect(host.innerHTML).toBe("");
  dom.localStorage.setItem(BOARD_SHADE_KEY, "on");
  await act(async () => { dom.dispatchEvent(new dom.Event("storage")); });
  expect(host.querySelector("[data-board-shade]")).not.toBeNull();
});

test("a browser that refuses to store the choice keeps it for the session", async () => {
  const host = await mount(<BoardShade />);
  const own = Object.getOwnPropertyDescriptor(dom, "localStorage");
  Object.defineProperty(dom, "localStorage", { configurable: true, get: () => { throw new Error("storage is off"); } });
  try {
    await act(async () => { setBoardShade(false); });
    expect(host.innerHTML).toBe("");
    await act(async () => { setBoardShade(true); });
    expect(host.querySelector("[data-board-shade]")).not.toBeNull();
  } finally { if (own) Object.defineProperty(dom, "localStorage", own); else delete (dom as unknown as Record<string, unknown>).localStorage; }
});

test("the lean points at the mouse and stays within a few pixels and degrees", () => {
  expect(glanceTransform(700, 400, 1400, 800)).toBe("translate3d(0.0px, 0.0px, 0) rotate(0.00deg)");
  expect(glanceTransform(0, 0, 1400, 800)).toBe("translate3d(-26.0px, -14.0px, 0) rotate(-4.00deg)");
  expect(glanceTransform(5000, 5000, 1400, 800)).toBe("translate3d(26.0px, 14.0px, 0) rotate(4.00deg)");
  expect(glanceTransform(10, 10, 0, 0)).toBe("translate3d(0.0px, 0.0px, 0) rotate(0.00deg)");
});

test("one glance: it notices the mouse, looks where it got to, holds, comes back and rests deaf to the mouse", () => {
  const layer = glances(0.5);
  expect(ears.size).toBe(1);
  move(100, 100);
  pass(GLANCE_NOTICE_MS - 1);
  move(1400, 800);
  expect(layer.style.transform).toBe("");
  pass(1);
  expect(layer.style.transform).toBe(glanceTransform(1400, 800, 1400, 800));
  expect(ears.size).toBe(0);
  move(0, 0);
  pass(GLANCE_HOLD_MS - 1);
  expect(layer.style.transform).toBe(glanceTransform(1400, 800, 1400, 800));
  pass(1);
  expect(layer.style.transform).toBe("");
  pass(GLANCE_REST_MS * 1.5 - 1);
  expect(ears.size).toBe(0);
  pass(1);
  expect(ears.size).toBe(1);
  expect(pending.size).toBe(0);
});

test("a mouse that never stops moves it twice per cycle, far under two writes a second", () => {
  const layer = glances(0);
  const writes: number[] = [];
  let last = layer.style.transform;
  for (let at = 0; at < 60_000; at += 10) {
    move(at % 1400, at % 800);
    pass(10);
    if (layer.style.transform !== last) { writes.push(now); last = layer.style.transform; }
  }
  expect(writes.length).toBeGreaterThan(6);
  expect(writes.length).toBeLessThanOrEqual(14);
  expect(Math.min(...writes.slice(1).map((at, i) => at - writes[i]!))).toBeGreaterThanOrEqual(GLANCE_HOLD_MS);
});

test("a finger or a pen is no mouse", () => {
  const layer = glances();
  move(1400, 800, "touch"); move(1400, 800, "pen");
  pass(DAY);
  expect(layer.style.transform).toBe("");
});

test("reduced motion, the light theme and a hidden tab hold it still, mid-glance too", () => {
  const layer = glances();
  const glance = () => { move(1400, 800); pass(GLANCE_NOTICE_MS); };
  const still = () => { expect(layer.style.transform).toBe(""); expect(ears.size).toBe(0); expect(pending.size).toBe(0); };
  for (const [off, on] of [
    [() => tab(true), () => tab(false)],
    [() => change(REDUCED, true), () => change(REDUCED, false)],
    [() => change(DARK, false), () => change(DARK, true)],
  ] as const) {
    glance();
    expect(layer.style.transform).not.toBe("");
    off(); still();
    glance(); still();
    on();
    expect(ears.size).toBe(1);
  }
  stop!(); stop = undefined; still();
  tab(false);
  expect(ears.size).toBe(0);
  for (const query of [REDUCED, DARK]) expect(media[query]!.listeners.size).toBe(0);
});

test("a pinned theme outranks the system's", () => {
  document.documentElement.dataset.theme = "light";
  glances();
  expect(ears.size).toBe(0);
  stop!();
  document.documentElement.dataset.theme = "dark";
  media[DARK]!.matches = false;
  glances();
  expect(ears.size).toBe(1);
});
