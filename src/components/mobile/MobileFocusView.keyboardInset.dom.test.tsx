import { afterAll, afterEach, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { createRoot, type Root } from "react-dom/client";
import { flushSync } from "react-dom";
import { Profiler } from "react";
import { setRuntimeBusForTests, type RuntimeBusState } from "@/hooks/runtimeBus";

import { emptyStore } from "@/components/runtime/runtimeModel";
import type { BranchGroup } from "@/components/projectModel";
import { MOBILE_COMPOSER_CHROME_PX } from "@/lib/composerScroll";
import { installComposerStorageForTests, type ComposerStorageForTests } from "@/test-helpers/composerStorage";
import type { FileEntry } from "@/lib/types";

/*
 * Issue #983 — the focus root must fit the KEYBOARD-SHRUNK viewport. iOS Safari
 * ignores interactive-widget=resizes-content, so with the keyboard open the
 * layout viewport (h-dvh body, this root's max-h-[100dvh]) keeps the full
 * screen height and the keyboard covers its bottom — composer controls
 * included. The browser then scrolls the WINDOW to reach the focused field and
 * re-asserts that scroll against any manual gesture (the reported snap-back).
 * Padding the keyboard's overlap away keeps everything inside the visible area
 * so the browser never has a reason to scroll the window at all.
 */

const actualRuntimeHooks = await import("@/hooks/useRuntime");
const readRealBus = actualRuntimeHooks.useRuntimeBusState;
let exerciseBus = false;
const inertRuntime = { enabled: false, connection: "offline" as const, resyncedAt: null, store: emptyStore() };
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => exerciseBus ? readRealBus() : ({ ...inertRuntime, lastEventAt: null }),
  useRuntime: () => inertRuntime,
  useRuntimeSession: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
}));

const { MobileFocusView } = await import("@/components/mobile/MobileFocusView");

/* A minimal visualViewport stand-in — happy-dom does not provide one. */
function makeVisualViewport(height: number) {
  const listeners = new Set<() => void>();
  const pans = new Set<() => void>();
  return {
    height,
    scale: 1,
    offsetTop: 0,
    addEventListener(type: string, cb: () => void) { if (type === "resize") listeners.add(cb); if (type === "scroll") pans.add(cb); },
    removeEventListener(type: string, cb: () => void) { if (type === "resize") listeners.delete(cb); if (type === "scroll") pans.delete(cb); },
    resizeTo(next: number) {
      this.height = next;
      for (const cb of [...listeners]) cb();
    },
    panTo(next: number) {
      this.offsetTop = next;
      for (const cb of [...pans]) cb();
    },
  };
}

const dom = new Window({ url: "http://localhost/", width: 390, height: 800 });
const G = globalThis as Record<string, unknown>;
const OVERRIDES: Record<string, unknown> = {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  matchMedia: (q: string) => ({ matches: /max-width/.test(String(q)), media: String(q), onchange: null, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; } }),
  requestAnimationFrame: (cb: (t: number) => void) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } },
  fetch: (async () => ({ ok: true, status: 200, json: async () => ({}), text: async () => "" })) as unknown as typeof fetch,
};
(dom as unknown as { matchMedia: unknown }).matchMedia = OVERRIDES.matchMedia;
const HAS: Record<string, boolean> = {};
const SAVED: Record<string, unknown> = {};
const settle = async () => { await new Promise((r) => setTimeout(r, 0)); await new Promise((r) => setTimeout(r, 0)); };
/* The composer keeps a complete submission in IndexedDB under a Web Lock;
   happy-dom has neither. Without them it mounts its storage-failure recovery
   panel above the field, and that panel's reserve, not the keyboard
   arithmetic, would decide the ceilings asserted below. */
let composerStorage: ComposerStorageForTests | null = null;

beforeAll(() => {
  for (const key of Object.keys(OVERRIDES)) { HAS[key] = key in G; SAVED[key] = G[key]; G[key] = OVERRIDES[key]; }
  composerStorage = installComposerStorageForTests();
  (dom.HTMLElement.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = () => {};
  /* Text always overflows, so the composer textarea lands exactly on its grow
     ceiling — the number the integrated geometry tests assert on. */
  Object.defineProperty(dom.HTMLElement.prototype, "scrollHeight", { configurable: true, get: () => 2000 });
});
afterAll(async () => {
  await settle();
  composerStorage?.uninstall();
  composerStorage = null;
  delete (dom.HTMLElement.prototype as unknown as { scrollHeight?: unknown }).scrollHeight;
  for (const key of Object.keys(OVERRIDES)) { if (HAS[key]) G[key] = SAVED[key]; else delete G[key]; }
  mock.module("@/hooks/useRuntime", () => actualRuntimeHooks);
});

let roots: Root[] = [];
beforeEach(() => { dom.document.body.replaceChildren(); roots = []; });
afterEach(async () => {
  for (const r of roots) flushSync(() => r.unmount());
  roots = [];
  await settle();
  dom.sessionStorage.clear();
  composerStorage?.reset();
  delete (dom as unknown as Record<string, unknown>).visualViewport;
  delete G.visualViewport;
});

function mount(node: React.ReactElement): Root {
  const host = dom.document.createElement("div");
  dom.document.body.appendChild(host);
  const root = createRoot(host as unknown as Element);
  flushSync(() => root.render(node));
  return root;
}

function entry(overrides: Partial<FileEntry> & { path: string }): FileEntry {
  return {
    root: "claude-projects", name: overrides.path, project: "demo", title: overrides.path,
    engine: "claude", kind: "session", fmt: "claude", parent: null, mtime: 1_000, size: 10,
    activity: "idle", proc: null, pid: null, model: null, pendingQuestion: null, waitingInput: null,
    ...overrides,
  };
}

function view() {
  const conversation = entry({ path: "/session", title: "Main session", activity: "live", mtime: 9_000 });
  const group: BranchGroup = { key: conversation.path, columns: [{ file: conversation, tasks: [] }], returnable: [], finished: [], smt: conversation.mtime };
  return (
    <MobileFocusView
      project="demo" groups={[group]} manual={[]} files={[conversation]} flows={[]}
      pipelines={[]} surfacePipelines={[]} tasks={[]} drafts={[]}
      loaded focus={null} onSelect={() => {}} onClose={() => {}} onDraftClose={() => {}} onDraftSpawned={() => {}}
    />
  );
}

function shell(): HTMLElement {
  return dom.document.querySelector('[data-testid="mobile-chat-shell"]') as unknown as HTMLElement;
}

test("keyboard open: the focus root pads the keyboard's overlap out of its height (#983)", async () => {
  /* Layout viewport 800px, visible area 448px: the keyboard covers 352px of
     the layout the root would otherwise fill. That overlap becomes bottom
     padding, so the composer's controls land above the keyboard and the
     browser has nothing to scroll the window for. */
  const vv = makeVisualViewport(448);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();

  expect(shell()).not.toBeNull();
  expect(shell().style.paddingBottom).toBe("352px");
  /* The window-scroll prevention contract stays: a fixed-height root that
     clips its own overflow, never a scrollable document. */
  expect(shell().className).toContain("max-h-[100dvh]");
  expect(shell().className).toContain("overflow-hidden");
});

test("keyboard closes: the visualViewport resize returns the full-height root (#983)", async () => {
  const vv = makeVisualViewport(448);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();
  expect(shell().style.paddingBottom).toBe("352px");

  flushSync(() => vv.resizeTo(800));
  expect(shell().style.paddingBottom).toBe("");
});

test("a page the browser panned to reach the caret still ends at the keyboard, with its bar in sight", async () => {
  const vv = makeVisualViewport(455);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();
  expect([shell().style.paddingTop, shell().style.paddingBottom]).toEqual(["", "345px"]);
  /* 82 px of pan: the visible area is 82 to 537, and the column fills exactly that. */
  flushSync(() => vv.panTo(82));
  expect([shell().style.paddingTop, shell().style.paddingBottom]).toEqual(["82px", "263px"]);
  /* Safari can report more than there is to pan through. */
  flushSync(() => vv.panTo(400));
  expect([shell().style.paddingTop, shell().style.paddingBottom]).toEqual(["345px", ""]);
  flushSync(() => vv.panTo(0));
  expect([shell().style.paddingTop, shell().style.paddingBottom]).toEqual(["", "345px"]);
  /* A pinch zoom pans by the operator's own hand. */
  vv.scale = 2;
  vv.height = 400;
  flushSync(() => vv.panTo(120));
  expect([shell().style.paddingTop, shell().style.paddingBottom]).toEqual(["", ""]);
});

test("a page the browser scrolled as a whole, and a pan that outlived the keyboard, go back to the top; a pinch zoom is left alone", async () => {
  const vv = makeVisualViewport(455);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  const asked: [number, number][] = [];
  const page = dom as unknown as { scrollTo: (x: number, y: number) => void; scrollY: number };
  const own = { scrollTo: page.scrollTo, scrollY: Object.getOwnPropertyDescriptor(dom, "scrollY") };
  let scrollY = 0;
  page.scrollTo = (x, y) => { asked.push([x, y]); scrollY = y; };
  Object.defineProperty(dom, "scrollY", { configurable: true, get: () => scrollY });
  try {
    roots.push(mount(view()));
    await settle();
    /* With the keyboard up a pan is padded; Safari keeps it. */
    vv.offsetTop = 82;
    flushSync(() => vv.panTo(82));
    expect(asked).toEqual([]);
    scrollY = 82;
    dom.dispatchEvent(new dom.Event("scroll"));
    expect(asked).toEqual([[0, 0]]);
    flushSync(() => vv.resizeTo(800));
    expect(asked).toEqual([[0, 0], [0, 0]]);
    vv.scale = 2;
    scrollY = 40;
    dom.dispatchEvent(new dom.Event("scroll"));
    expect(asked).toHaveLength(2);
  } finally {
    page.scrollTo = own.scrollTo;
    if (own.scrollY) Object.defineProperty(dom, "scrollY", own.scrollY); else delete (dom as unknown as Record<string, unknown>).scrollY;
  }
});

test("no visualViewport: the root keeps today's exact layout (#983 fallback)", async () => {
  roots.push(mount(view()));
  await settle();

  expect(shell()).not.toBeNull();
  expect(shell().style.paddingBottom).toBe("");
  expect(shell().className).toContain("h-full");
  expect(shell().className).toContain("max-h-[100dvh]");
});

/* The reported conditions COMBINED (#983 round 2): a long draft, inside the
   overflow-clipped shell, with the picker row present, at keyboard-open
   heights. happy-dom has no layout engine — getBoundingClientRect is all
   zeros — so rendered control bounds cannot be asserted here; what CAN be is
   the arithmetic that decides them: the textarea's ceiling plus the mandatory
   chrome fits the visible height, and the root's height is driven by the
   visual viewport, so the clipped shell has everything inside it. */
const LONG_DRAFT = "line\n".repeat(60);

function composerTextarea(): HTMLTextAreaElement {
  return dom.document.querySelector("textarea") as unknown as HTMLTextAreaElement;
}

test("integrated, portrait keyboard: long draft caps at 160px and the chrome fits (#983 round 2)", async () => {
  dom.sessionStorage.setItem("llvDraft:/session", LONG_DRAFT);
  const vv = makeVisualViewport(400);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();

  /* The root yields the keyboard's 400px overlap, so its content box IS the
     visible area. */
  expect(shell().style.paddingBottom).toBe("400px");
  const textarea = composerTextarea();
  expect(textarea).not.toBeNull();
  expect(textarea.value).toBe(LONG_DRAFT);
  /* No storage-failure alert takes room from the field (see composerStorage). */
  expect(dom.document.querySelector('[role="alert"]')).toBeNull();
  expect(textarea.style.height).toBe("160px");
  expect(160 + MOBILE_COMPOSER_CHROME_PX).toBeLessThanOrEqual(400);
});

test("integrated, a 280px visible viewport: the whole composer unit still fits it (#983 round 2, #1483)", async () => {
  dom.sessionStorage.setItem("llvDraft:/session", LONG_DRAFT);
  const vv = makeVisualViewport(280);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();

  expect(shell().style.paddingBottom).toBe("520px");
  const textarea = composerTextarea();
  expect(textarea).not.toBeNull();
  expect(textarea.value).toBe(LONG_DRAFT);
  expect(dom.document.querySelector('[role="alert"]')).toBeNull();
  /* #983 reserved 156px of chrome here — a docked focus strip, a separate
     conversation header and a 44px picker row under the input — and shrank the
     field to 124px to pay for it. Mobile v2 renders none of the three, so the
     reserve is the bar plus the composer box's own chrome (#1483) and the
     shared 160px cap fits inside 280 again. */
  expect(textarea.style.height).toBe("160px");
  expect(160 + MOBILE_COMPOSER_CHROME_PX).toBeLessThanOrEqual(280);
  /* Past the ceiling the field scrolls internally (issue #177 item 3
     preserved), never the window. */
  expect(textarea.className).toContain("overflow-y-auto");
});

test("a layout-resizing keyboard (resizes-content honored) needs no inset (#983)", async () => {
  /* Android Chrome honors the app's interactive-widget=resizes-content: the
     layout viewport itself shrinks, both viewports agree, and double-shrinking
     the root would waste half the screen. */
  const vv = makeVisualViewport(800);
  (dom as unknown as Record<string, unknown>).visualViewport = vv;
  G.visualViewport = vv;
  roots.push(mount(view()));
  await settle();

  expect(shell().style.paddingBottom).toBe("");
});


test("a foreign session frame keeps the focused phone conversation and its field at rest", async () => {
  const listeners = new Set<() => void>();
  let state: RuntimeBusState = { enabled: true, structuredHostsEnabled: true, connection: "live", resyncedAt: null, lastEventAt: 1, store: emptyStore() };
  exerciseBus = true;
  setRuntimeBusForTests({ getState: () => state, start() {}, stop() {}, refresh: async () => true,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    subscribeFilesRevision: () => () => {} });
  let commits = 0;
  const root = mount(<Profiler id="phone focus" onRender={() => { commits++; }}>{view()}</Profiler>);
  try {
    await settle();
    const field = dom.document.querySelector("textarea")!;
    field.focus();
    await settle();
    const before = commits;
    flushSync(() => {
      state = { ...state, lastEventAt: 2, store: { ...state.store, cursor: 1, scopeHeads: { "session:foreign": 2 } } };
      for (const listener of listeners) listener();
    });
    expect(commits).toBe(before);
    expect(dom.document.activeElement).toBe(field);
    flushSync(() => {
      state = { ...state, connection: "offline" };
      for (const listener of listeners) listener();
    });
    expect(commits).toBeGreaterThan(before);
    expect(dom.document.activeElement).toBe(field);
  } finally {
    flushSync(() => root.unmount());
    exerciseBus = false;
    setRuntimeBusForTests(null);
  }
});
