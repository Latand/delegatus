import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, hydrateRoot } from "react-dom/client";
import { renderToString } from "react-dom/server";

import { en } from "@/lib/i18n/en";
import { MOBILE_LAYOUT_QUERY } from "@/lib/attention/eligibility";
import { resetLocaleForTests } from "@/lib/i18n";
import { viewBus } from "@/hooks/viewPresenceBus";

/*
 * Issue #696, review finding 1 — the whole path, end to end.
 *
 * `catalogFailures` reached the overview board and the rail, but not the surface
 * an operator actually lands on: a project restored from `localStorage` or a
 * `#p=` hash opens `ProjectDashboard` directly, which rendered `SchemeSkeleton`
 * indefinitely when `/api/files` never succeeded. On a phone the rail is behind
 * a drawer, so nothing on screen named the failure at all.
 *
 * This mounts the real `Viewer` — restoring a project exactly as the app does —
 * against a failing fetch, and asserts what the operator sees.
 */

/** Flipped per test to drive `useIsMobile`. */
let phoneWidth = false;

/* React needs this before `act` will drive effects. */
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const dom = new Window({ url: "http://localhost/" });
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  location: dom.location,
  history: dom.history,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Element: dom.Element,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  MutationObserver: dom.MutationObserver,
  ResizeObserver: dom.ResizeObserver ?? class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
});

/* `useIsMobile` reads `window.matchMedia`, which resolves to happy-dom's own
   Window — so the stub has to live there, not only on globalThis. Phone width
   is what makes this defect invisible: the shell swaps the rail for a drawer,
   leaving the dashboard as the only surface on screen. */
const matchMedia = (query: string) => ({
  matches: phoneWidth && query === MOBILE_LAYOUT_QUERY,
  media: query,
  onchange: null,
  addListener: () => {},
  removeListener: () => {},
  addEventListener: () => {},
  removeEventListener: () => {},
  dispatchEvent: () => false,
});
Object.assign(globalThis, { matchMedia });
Object.assign(dom, { matchMedia });

/* The runtime bus is a separate plane; this test is about the catalog fetch.
   The constants ride along because other modules in the Viewer's import graph
   read them from the mocked module. */
mock.module("@/hooks/runtimeBus", () => ({
  SNAPSHOT_URL: "/api/runtime/snapshot",
  STREAM_URL: "/api/runtime/stream",
  STREAM_RECONNECTED_EVENT: "llv:stream-reconnected",
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({
    getState: () => ({ connection: "offline" }),
    subscribe: () => () => {},
    subscribeFilesRevision: () => () => {},
  }),
}));

const { Viewer } = await import("./Viewer");
const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");

const RESTORED_PROJECT = "restored-project";
const originalFetch = globalThis.fetch;

beforeEach(() => {
  phoneWidth = false;
  resetFilesClientCacheForTests();
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  dom.location.hash = "";
  resetLocaleForTests();
  document.body.replaceChildren();
});

afterEach(() => {
  unmountViewer();
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});

/** Everything `Viewer` fetches. Only `/api/files` is under test; every other
    endpoint 404s so its owner takes its own "no data" path rather than needing
    a hand-built fixture here. */
function stubFetch(filesResponse: (url: string) => Response) {
  let filesCalls = 0;
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("/api/files")) {
      filesCalls += 1;
      return filesResponse(url);
    }
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
  return () => filesCalls;
}

let mounted: { unmount: () => void } | null = null;

async function mountViewer(): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = root;
  await act(async () => { root.render(<Viewer />); });
  /* Let the failed hydration settle and publish its count. */
  await act(async () => { await Bun.sleep(60); });
  return host as unknown as HTMLElement;
}

/** Unmount before the next test, so this Viewer's timers stop with it. */
function unmountViewer() {
  if (!mounted) return;
  const root = mounted;
  mounted = null;
  act(() => { root.unmount(); });
}

/* The original load mismatch came from restoring browser state in the first
   hydration render. Exercise the real Viewer boundary, including the mount
   handoff into ViewerApp; hydrating BootShell alone cannot protect that gate. */
for (const phone of [false, true]) for (const restore of ["saved", "hash", "file"] as const) {
  test(`Viewer hydrates without warnings before ${restore} restoration on ${phone ? "phone" : "desktop"}`, async () => {
    phoneWidth = phone;
    const serverHtml = renderToString(<Viewer />);
    dom.localStorage.setItem("llvProject", restore === "hash" ? "other-project" : RESTORED_PROJECT);
    dom.localStorage.setItem("llv_lang", "uk");
    if (restore === "hash") dom.location.hash = `#p=${RESTORED_PROJECT}`;
    if (restore === "file") dom.location.hash = "#f=%2Ffixture.jsonl";
    /* Server output is independent of every browser-only preference. */
    expect(renderToString(<Viewer />)).toBe(serverHtml);
    expect(serverHtml).toContain("data-boot-shell");
    const calls = stubFetch(() => new Response("upstream is down", { status: 500 }));
    const host = document.createElement("div");
    host.innerHTML = serverHtml;
    document.body.append(host);
    const recoverable: unknown[] = [];
    const errors = spyOn(console, "error").mockImplementation(() => {});
    const warnings = spyOn(console, "warn").mockImplementation(() => {});
    try {
      await act(async () => {
        mounted = hydrateRoot(host, <Viewer />, { onRecoverableError: (error) => recoverable.push(error) });
      });
      await act(async () => { await Bun.sleep(60); });
      expect(recoverable).toEqual([]);
      expect(errors.mock.calls).toEqual([]);
      expect(warnings.mock.calls).toEqual([]);
      expect(host.querySelector("[data-boot-shell]")).toBeNull();
      expect(host.querySelector('[data-catalog-error="true"]')).toBeTruthy();
      expect(calls()).toBeGreaterThan(0);
      expect(viewBus.getContext().project).toBe(RESTORED_PROJECT);
      expect(dom.localStorage.getItem("llvProject")).toBe(restore === "hash" ? "other-project" : RESTORED_PROJECT);
    } finally {
      unmountViewer();
      errors.mockRestore();
      warnings.mockRestore();
    }
  });
}

test("a project restored from localStorage names the catalog failure instead of loading forever", async () => {
  dom.localStorage.setItem("llvProject", RESTORED_PROJECT);
  const calls = stubFetch(() => new Response("upstream is down", { status: 500 }));

  const host = await mountViewer();

  /* The fetch really was attempted and really did fail. */
  expect(calls()).toBeGreaterThan(0);
  /* The operator is told, on the surface they landed on. */
  expect(host.querySelector('[data-catalog-error="true"]')).toBeTruthy();
  expect(host.textContent).toContain(en["catalog.errorTitle"]);
  expect(host.textContent).toContain(en["catalog.retry"]);
  /* And never the affirmative idle copy for a catalog nobody could read. */
  expect(host.textContent).not.toContain(en["common.nothingRunning"]);
  expect(host.textContent).not.toContain(en["overview.firstRunTitle"]);
});

for (const hash of ["#p=hidden", "#f=%2Fhidden.jsonl"]) {
  test(`an access key refusal keeps the catalog error for ${hash}`, async () => {
    dom.location.hash = hash;
    const calls = stubFetch(() => new Response("access denied: key required", { status: 403 }));
    const host = await mountViewer();
    expect(calls()).toBeGreaterThan(0);
    expect(host.querySelector("[data-project-access-denied]")).toBeNull();
    expect(host.querySelector("[data-catalog-error]")).toBeTruthy();
  });
}

for (const hash of ["#p=hidden", "#p=unknown", "#f=%2Fhidden.jsonl", "#f=%2Funknown.jsonl"]) {
  test(`a refused link shows only the same access notice for ${hash}`, async () => {
    dom.location.hash = hash;
    stubFetch(url => url.includes("project=") && hash.startsWith("#p=") || url.includes("path=")
      ? new Response(null, { status: 403, headers: { "x-llv-workspace-error": "workspace_forbidden" } }) : Response.json([]));
    const host = await mountViewer();
    expect(host.textContent).toBe(en["viewer.noProjectAccess"] + en["viewer.backToOverview"]);
    await act(async () => host.querySelector("button")!.click());
    expect(host.querySelector("[data-project-access-denied]")).toBeNull();
  });
}

test("a confirmed member's open board learns from its presence request that the project is out of reach", async () => {
  const { setTeamViewForTests } = await import("@/components/team/teamClient");
  setTeamViewForTests({ mode: "team", members: [], me: {
    id: "member", name: "member", role: "member", initials: "A", status: "active", color: "teal", telegram: null,
  }, methods: { approval: false, telegram: { available: false, botUsername: null }, passkey: { available: false } } });
  try {
    dom.location.hash = "#p=hidden";
    stubFetch(url => url.includes("project=")
      ? new Response(null, { status: 403, headers: { "x-llv-workspace-error": "workspace_forbidden" } }) : Response.json([]));
    const host = await mountViewer();
    expect(host.querySelector("[data-project-access-denied]")).not.toBeNull();
  } finally { act(() => setTeamViewForTests(null)); }
});

test("a project restored from a #p= hash gets the same failure treatment", async () => {
  dom.location.hash = `#p=${encodeURIComponent(RESTORED_PROJECT)}`;
  const calls = stubFetch(() => new Response("upstream is down", { status: 500 }));

  const host = await mountViewer();

  expect(calls()).toBeGreaterThan(0);
  expect(host.querySelector('[data-catalog-error="true"]')).toBeTruthy();
  expect(host.textContent).toContain(en["catalog.errorTitle"]);
  dom.location.hash = "";
});

test("on a phone, where the rail is behind a drawer, the failure is still named", async () => {
  /* The review's core point: with the rail hidden the dashboard is the only
     surface on screen, so before the fix a dead server was indistinguishable
     from a slow load — no failure was visible ANYWHERE. */
  phoneWidth = true;
  dom.localStorage.setItem("llvProject", RESTORED_PROJECT);
  stubFetch(() => new Response("upstream is down", { status: 500 }));

  const host = await mountViewer();

  /* The rail really is gone. */
  expect(host.querySelector("[data-rail-brand]")).toBeNull();
  /* And the failure is named anyway, with its recovery action. */
  expect(host.querySelector('[data-catalog-error="true"]')).toBeTruthy();
  expect(host.textContent).toContain(en["catalog.errorTitle"]);
  expect(host.textContent).toContain(en["catalog.retry"]);
  expect(host.textContent).not.toContain(en["common.nothingRunning"]);
});

test("a healthy catalog on the same restored project shows no failure at all", async () => {
  dom.localStorage.setItem("llvProject", RESTORED_PROJECT);
  stubFetch(() => new Response(JSON.stringify({ files: [], projectCatalog: [] })));

  const host = await mountViewer();

  expect(host.querySelector('[data-catalog-error="true"]')).toBeNull();
  expect(host.textContent).not.toContain(en["catalog.errorTitle"]);
});
