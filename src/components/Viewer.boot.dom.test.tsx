/** Hydration can finish while the current reader's answer is still held. */
import { afterEach, beforeEach, expect, jest, mock, setSystemTime, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { hydrateRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";

import type { TeamView } from "@/lib/team/contract";
import { WORKSPACE_ROUTES } from "@/lib/team/workspaceRoutes";
import { installActEnv } from "@/test-helpers/actEnv";

installActEnv();
mock.module("@/hooks/runtimeBus", () => ({
  SNAPSHOT_URL: "/api/runtime/snapshot", STREAM_URL: "/api/runtime/stream", STREAM_RECONNECTED_EVENT: "llv:stream-reconnected",
  isRuntimeUiEnabled: () => false,
  getRuntimeBus: () => ({ getState: () => ({ connection: "offline" }), subscribe: () => () => {}, subscribeFilesRevision: () => () => {} }),
}));
const { Viewer } = await import("./Viewer");
const { openReader, readTeamAuthority, resetTeamClientForTests, subscribeTeamAuthority, TEAM_ROLE_KEY } = await import("./team/teamClient");
const { setWorkspacesForTests, WORKSPACE_STORAGE_KEY } = await import("./team/workspacesClient");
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

const methods = { approval: true, telegram: { available: false, botUsername: null }, passkey: { available: false } };
const SOLO = { mode: "solo", me: null, members: [], methods } satisfies TeamView;
const MEMBER = {
  mode: "team", me: { id: "m", name: "M", initials: "M", role: "member", color: "teal", status: "active", telegram: null },
  members: [], methods,
} satisfies TeamView;
const OWNER = { ...MEMBER, me: { ...MEMBER.me, role: "owner" } } satisfies TeamView;
const nativeFetch = globalThis.fetch;
let asked: string[], heads: string[], answerTeam: (view: TeamView) => void, root: Root | null;
let firstFailure: Response | undefined;
let managesWorkspace: boolean;

beforeEach(() => {
  jest.useFakeTimers();
  setSystemTime(new Date("2026-12-25T12:00:00Z"));
  resetTeamClientForTests();
  setWorkspacesForTests(null);
  resetFilesClientCacheForTests();
  dom.localStorage.clear();
  dom.location.hash = "";
  asked = [];
  heads = [];
  streams.length = 0;
  root = null;
  managesWorkspace = false;
  firstFailure = undefined;
  const team = new Promise<TeamView>(resolve => { answerTeam = resolve; });
  const fetcher = async (input: unknown, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input).replace(/^http:\/\/localhost/, "");
    asked.push(url);
    if (init?.method === "HEAD") heads.push(url);
    if (url === "/api/team") {
      if (firstFailure) {
        const response = firstFailure;
        firstFailure = undefined;
        return response;
      }
      return Response.json(await team);
    }
    if (url.startsWith("/api/team/workspaces")) {
      const reader = (await team).me;
      return Response.json({
        mode: "team", reader, canManage: reader?.role === "owner", managedWorkspaceIds: managesWorkspace ? ["w1"] : [],
        workspaces: [
          { id: "w1", name: "Team One", color: "teal", projects: ["atlas"] },
          { id: "w2", name: "Team Two", color: "sky", projects: ["cedar"] },
        ],
      });
    }
    if (url.startsWith("/api/files")) return Response.json({ files: [], projectCatalog: [
      { project: "atlas", conversations: 1, smt: 1 },
      { project: "cedar", conversations: 1, smt: 1 },
    ] });
    return Response.json({}, { status: 503 });
  };
  // Browser fetch() goes through the same window.fetch that the team client
  // wraps. Record only requests that would reach the network.
  window.fetch = fetcher as never;
  globalThis.fetch = ((input, init) => window.fetch(input, init)) as typeof fetch;
});
afterEach(async () => {
  await act(async () => { root?.unmount(); });
  globalThis.fetch = nativeFetch;
  dom.document.body.innerHTML = "";
  jest.useRealTimers();
  setSystemTime();
});

const ownerReads = () => [...asked, ...streams].map(url => url.split("?")[0]!)
  .filter(path => WORKSPACE_ROUTES[path as keyof typeof WORKSPACE_ROUTES] === "owner");

async function advance(ms: number) {
  await act(async () => { jest.advanceTimersByTime(ms); });
}

async function boot() {
  dom.document.body.innerHTML = `<div id="app">${served}</div>`;
  const host = dom.document.getElementById("app")!;
  expect(host.querySelector("[data-boot-shell]")).not.toBeNull();
  await act(async () => {
    root = hydrateRoot(host as never, <Viewer />, { onRecoverableError() {} });
  });
  await advance(0);
  expect(asked).toContain("/api/team");
  expect(host.querySelector("[data-boot-shell]")).toBeNull();
  expect(asked).toContain("/api/files?view=summary");
  expect(readTeamAuthority().view).toBeNull();
  expect(ownerReads()).toEqual([]);
  expect(heads).toEqual([]);
}

async function confirm(reader: TeamView) {
  await act(async () => {
    const confirmed = new Promise<void>(resolve => {
      const stop = subscribeTeamAuthority(() => {
        if (!readTeamAuthority().view) return;
        stop();
        resolve();
      });
    });
    answerTeam(reader);
    await confirmed;
  });
  // Flush the presence publisher's scheduled first POST after React commits.
  await advance(0);
  expect(readTeamAuthority().view).toEqual(reader);
}

for (const role of ["whole", "member", null]) test(`a member opens the board while /api/team is pending without owner reads (last role: ${role})`, async () => {
  if (role) dom.localStorage.setItem(TEAM_ROLE_KEY, role);
  await boot();
  await confirm(MEMBER);
  expect(dom.localStorage.getItem(TEAM_ROLE_KEY)).toBe("member");
  expect(dom.document.querySelector("[data-system]")).toBeNull();
  expect(dom.document.querySelector('[data-rail-project="atlas"]')).not.toBeNull();
  expect(ownerReads()).toEqual([]);
  expect(heads).toEqual([]);
});

for (const reader of [SOLO, OWNER]) test(`confirmation starts the installation feeds and Overview presence (${reader.mode})`, async () => {
  await boot();
  await confirm(reader);
  expect(ownerReads()).toEqual(expect.arrayContaining(["/api/attention", "/api/view/presence", "/api/self-update/events"]));
  expect(heads).toEqual(["/api/files?project=__overview__"]);
  expect(dom.document.querySelector("[data-system]")).not.toBeNull();
  expect(dom.localStorage.getItem(TEAM_ROLE_KEY)).toBe("whole");
});

for (const failure of ["missing", "unknown role"]) test(`a ${failure} team answer keeps installation reads closed through retry`, async () => {
  dom.localStorage.setItem(TEAM_ROLE_KEY, "whole");
  firstFailure = failure === "missing" ? new Response(null, { status: 404 }) : Response.json({ ...MEMBER, me: { ...MEMBER.me, role: "unknown" } });
  await boot();
  await advance(2_000);
  expect(asked.filter(url => url === "/api/team")).toHaveLength(2);
  await confirm(MEMBER);
  expect(ownerReads()).toEqual([]);
  expect(heads).toEqual([]);
});

test("a failed opening read before hydration still retries and starts the confirmed owner's feeds", async () => {
  dom.localStorage.setItem(TEAM_ROLE_KEY, "whole");
  firstFailure = new Response(null, { status: 503 });
  Object.assign(window, { __llvEarlyReader: { at: Date.now(), stop: new AbortController(), answer: Promise.resolve(null) } });
  await act(async () => { openReader(); });
  expect(asked).toContain("/api/team");
  await boot();
  await advance(2_000);
  expect(asked.filter(url => url === "/api/team")).toHaveLength(2);
  await confirm(OWNER);
  expect(ownerReads()).toEqual(expect.arrayContaining(["/api/attention", "/api/view/presence"]));
});

test("a member keeps a saved second workspace", async () => {
  dom.localStorage.setItem(WORKSPACE_STORAGE_KEY, "w2");
  await boot();
  await confirm(MEMBER);
  expect(dom.document.querySelector("[data-rail-filter]")?.textContent).toContain("Team Two");
  expect(dom.document.querySelector('[data-rail-project="cedar"]')).not.toBeNull();
  expect(dom.document.querySelector('[data-rail-project="atlas"]')).toBeNull();
});

for (const saved of ["unassigned", "gone", "all", "w1"]) test(`a member sees atlas on arrival with stored workspace ${saved}`, async () => {
  dom.localStorage.setItem(WORKSPACE_STORAGE_KEY, saved);
  await boot();
  await confirm(MEMBER);
  expect(dom.document.querySelector("[data-rail-filter]")?.textContent).toContain(saved === "all" ? "All workspaces" : "Team One");
  expect(dom.document.querySelector('[data-rail-project="atlas"]')).not.toBeNull();
  expect(dom.localStorage.getItem(WORKSPACE_STORAGE_KEY)).toBe(saved);
});

for (const reader of [OWNER, MEMBER]) test(`a ${reader === OWNER ? "team owner" : "workspace manager"} keeps the saved Unassigned filter`, async () => {
  managesWorkspace = reader === MEMBER;
  dom.localStorage.setItem(WORKSPACE_STORAGE_KEY, "unassigned");
  await boot();
  await confirm(reader);
  expect(dom.document.querySelector("[data-rail-filter]")?.textContent).toContain("Unassigned");
  expect(dom.document.querySelector('[data-rail-project="atlas"]')).toBeNull();
});

test("a project another reader stored here does not open for a member", async () => {
  dom.localStorage.setItem("llvProject", "repo-foreign");
  await boot();
  await confirm(MEMBER);
  expect(dom.document.querySelector('[data-rail-project="repo-foreign"]')).toBeNull();
  expect(dom.document.body.textContent).not.toContain("repo-foreign");
});
