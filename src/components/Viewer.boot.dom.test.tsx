/**
 * Who reads the board, before the server says so.
 *
 * The board stands as soon as the page hydrates, whatever `/api/team` does. A
 * browser its owner last read starts everything at once; any other keeps back
 * the streams and polls only the owner may read, until the answer.
 */
import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window } from "happy-dom";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";

mock.module("@/hooks/runtimeBus", () => ({
  SNAPSHOT_URL: "/api/runtime/snapshot", STREAM_URL: "/api/runtime/stream", STREAM_RECONNECTED_EVENT: "llv:stream-reconnected",
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({ getState: () => ({ connection: "offline" }), subscribe: () => () => {}, subscribeFilesRevision: () => () => {} }),
}));
const { Viewer } = await import("./Viewer");
const { resetTeamClientForTests, setTeamViewForTests, TEAM_ROLE_KEY } = await import("./team/teamClient");
const { resetFilesClientCacheForTests } = await import("@/hooks/useFiles");
const served = renderToString(<Viewer />);

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
const observer = class { observe() {} unobserve() {} disconnect() {} takeRecords() { return []; } };
const streams: string[] = [];
class Source { constructor(url: string) { streams.push(url); } addEventListener() {} removeEventListener() {} close() {} }
Object.assign(dom, { ResizeObserver: observer, IntersectionObserver: observer, EventSource: Source });
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, location: dom.location, history: dom.history, localStorage: dom.localStorage, sessionStorage: dom.sessionStorage,
  Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element, Event: dom.Event, CustomEvent: dom.CustomEvent, KeyboardEvent: dom.KeyboardEvent, MouseEvent: dom.MouseEvent,
  MutationObserver: dom.MutationObserver, ResizeObserver: observer, IntersectionObserver: observer, EventSource: Source, matchMedia: dom.matchMedia.bind(dom), getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (run: () => void) => setTimeout(run, 0), cancelAnimationFrame: clearTimeout,
});
(dom.HTMLElement.prototype as unknown as { animate: () => unknown }).animate = () => ({ finished: Promise.resolve(), cancel() {}, finish() {}, addEventListener() {}, removeEventListener() {} });

const SOLO = { mode: "solo", me: null, members: [], methods: {} };
const MEMBER = { mode: "team", me: { id: "m", name: "M", role: "member", color: "teal" }, members: [], methods: {} };
const nativeFetch = globalThis.fetch;
let asked: string[], answerTeam: (view: unknown) => void, root: Root | null;
beforeEach(() => {
  resetFilesClientCacheForTests();
  resetTeamClientForTests();
  dom.localStorage.clear();
  dom.location.hash = "";
  asked = [];
  streams.length = 0;
  root = null;
  const team = new Promise<unknown>(resolve => { answerTeam = resolve; });
  const fetcher = async (input: unknown) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^http:\/\/localhost/, "");
    asked.push(url);
    if (url === "/api/team") return Response.json(await team);
    if (url.startsWith("/api/files")) return Response.json({ files: [], projectCatalog: [{ project: "atlas", conversations: 1, smt: 1 }] });
    return Response.json({}, { status: 503 });
  };
  globalThis.fetch = fetcher as never;
  (dom as unknown as { fetch: unknown }).fetch = fetcher;
});
afterEach(async () => {
  root?.unmount();
  await Bun.sleep(20);
  setTeamViewForTests(null);
  globalThis.fetch = nativeFetch;
  dom.document.body.innerHTML = "";
});

/** Milliseconds until the board stands in the shell's place, or -1. */
async function boot(): Promise<number> {
  dom.document.body.innerHTML = `<div id="app">${served}</div>`;
  const host = dom.document.getElementById("app")!;
  expect(host.querySelector("[data-boot-shell]")).not.toBeNull();
  const from = performance.now();
  root = hydrateRoot(host as never, <Viewer />, { onRecoverableError() {} });
  while (performance.now() - from < 5_000) {
    if (!host.querySelector("[data-boot-shell]")) return performance.now() - from;
    await Bun.sleep(5);
  }
  return -1;
}
/** The streams and polls that belong to the owner. */
const RECURRING = ["/api/attention", "/api/self-update", "/api/self-update/events", "/api/view/presence", "/api/streams", "/api/limits", "/api/resources", "/api/runtime/deployments", "/api/operator/settings"];
const ownerReads = () => [...asked, ...streams].map(url => url.split("?")[0]!).filter(url => RECURRING.includes(url));

for (const role of ["whole", "member", null]) test(`the board stands without waiting for /api/team (last read by: ${role ?? "nobody known"})`, async () => {
  if (role) dom.localStorage.setItem(TEAM_ROLE_KEY, role);
  const stood = await boot();
  expect(asked).toContain("/api/team");
  expect(stood).toBeGreaterThanOrEqual(0);
  // The team never answers here; the former bound was 1500 ms.
  expect(stood).toBeLessThan(1_200);
});

test("an owner's browser starts the owner's reads while /api/team hangs", async () => {
  dom.localStorage.setItem(TEAM_ROLE_KEY, "whole");
  await boot();
  await Bun.sleep(100);
  expect(ownerReads()).toEqual(expect.arrayContaining(["/api/attention", "/api/view/presence"]));
});

for (const role of ["member", null]) test(`a member starts no read of the owner's, before or after the answer (last read by: ${role ?? "nobody known"})`, async () => {
  if (role) dom.localStorage.setItem(TEAM_ROLE_KEY, role);
  await boot();
  await Bun.sleep(100);
  expect(asked.some(url => url.startsWith("/api/files"))).toBe(true);
  expect(ownerReads()).toEqual([]);
  answerTeam(MEMBER);
  await Bun.sleep(100);
  expect(ownerReads()).toEqual([]);
  expect(dom.localStorage.getItem(TEAM_ROLE_KEY)).toBe("member");
});

const OWNER = { ...MEMBER, me: { ...MEMBER.me, role: "owner" } };
for (const reader of [SOLO, OWNER]) test(`a first visit starts the owner's reads on confirmation (${reader.mode})`, async () => {
  await boot();
  await Bun.sleep(50);
  expect(ownerReads()).toEqual([]);
  answerTeam(reader);
  await Bun.sleep(100);
  expect(ownerReads()).toEqual(expect.arrayContaining(["/api/attention", "/api/view/presence"]));
  expect(dom.document.querySelector("[data-system]")).not.toBeNull();
  expect(dom.localStorage.getItem(TEAM_ROLE_KEY)).toBe("whole");
});

test("a project another reader stored here does not open for a member", async () => {
  dom.localStorage.setItem("llvProject", "repo-foreign");
  await boot();
  answerTeam(MEMBER);
  await Bun.sleep(100);
  expect(dom.document.querySelector('[data-rail-project="repo-foreign"]')).toBeNull();
  expect(dom.document.body.textContent).not.toContain("repo-foreign");
});
