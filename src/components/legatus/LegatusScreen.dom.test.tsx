import { afterEach, beforeEach, expect, test } from "bun:test";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Window } from "happy-dom";

import { installActEnv } from "@/test-helpers/actEnv";

/*
 * The Legatus screen's parts (docs/design/legatus/build-plan.md, slice 4): the
 * load gauge's band, the orchestrator grid's order and its remote cards, the
 * not-started face with «Start Legatus», and the column «Needs you» opens.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installActEnv();
Object.assign(globalThis, {
  window: dom, document: dom.document, navigator: dom.navigator, Node: dom.Node, HTMLElement: dom.HTMLElement, Element: dom.Element,
  MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, PointerEvent: dom.PointerEvent, Event: dom.Event, CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage, sessionStorage: dom.sessionStorage, MutationObserver: dom.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }),
});

const { loadPercents, loadPlace } = await import("./LegatusSeatLines");
const { OrchestratorGrid, orchestratorCardState, remoteBoardUrl, sortGridCards } = await import("./OrchestratorGrid");
const { LegatusScreen } = await import("./LegatusScreen");
const { requestLegatusNeeds, resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");
type LegatusOrchestratorCard = import("@/lib/orchestrator/legatusScreen").LegatusOrchestratorCard;
type LegatusScreenRead = import("@/lib/orchestrator/legatusScreen").LegatusScreenRead;
type FileEntry = import("@/lib/types").FileEntry;

let root: Root | null = null;
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body: unknown }> = [];
let startAnswer: () => Response = () => Response.json({ project: "legatus:install-1" });
let screenRead: LegatusScreenRead = { project: null, seat: null, pending: false, orchestrators: [] };

beforeEach(() => {
  calls.length = 0;
  resetDecisionSurfacesForTests();
  startAnswer = () => Response.json({ project: "legatus:install-1" });
  screenRead = { project: null, seat: null, pending: false, orchestrators: [] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === "/api/legatus" && method === "POST") return startAnswer();
    if (url === "/api/legatus") return Response.json(screenRead);
    if (url.startsWith("/api/projects/decisions?scope=all")) return Response.json({ project: "*", decisions: [] });
    return new Response("not found", { status: 404 });
  }) as unknown as typeof fetch;
});
afterEach(async () => {
  if (root) await act(async () => { root?.unmount(); });
  root = null;
  globalThis.fetch = originalFetch;
  document.body.replaceChildren();
});

async function render(node: React.ReactNode): Promise<HTMLElement> {
  const host = document.createElement("div");
  document.body.appendChild(host);
  await act(async () => { root = createRoot(host); root.render(node); });
  return host;
}
const click = (element: Element | null) => act(async () => {
  if (!element) throw new Error("nothing to click");
  element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true, cancelable: true }) as never);
});
async function until(check: () => boolean, maxMs = 3_000): Promise<void> {
  const started = Date.now();
  while (!check()) {
    if (Date.now() - started > maxMs) throw new Error(`not reached within ${maxMs} ms`);
    await act(async () => { await Bun.sleep(10); });
  }
}

const card = (project: string, over: Partial<LegatusOrchestratorCard> = {}): LegatusOrchestratorCard => ({
  project, conversationId: `conversation_${project}`, path: `/sessions/${project}.jsonl`, engine: "codex", model: "gpt-6.2-sol",
  remote: false, machine: null, install: null, ...over,
});
const file = (path: string, activity: FileEntry["activity"], proc: FileEntry["proc"] = "running") => ({ path, activity, proc }) as FileEntry;

test("the gauge places a reading against the 75–80 % band, and a missing reading stays unmeasured", () => {
  expect([74, 75, 80, 81].map(loadPlace)).toEqual(["below", "in", "in", "above"]);
  expect(loadPercents(null)).toEqual({ cpu: null, ram: null });
  expect(loadPercents({ ramTotal: 100, ramAvailable: 22, swapTotal: 0, swapUsed: 0, loadAverage: 6, cpuCores: 8, capturedAt: "" })).toEqual({ cpu: 75, ram: 78 });
  /* A host with no load average (Windows) measures RAM only. */
  expect(loadPercents({ ramTotal: 100, ramAvailable: 50, swapTotal: 0, swapUsed: 0, capturedAt: "" })).toEqual({ cpu: null, ram: 50 });
});

test("a stalling orchestrator sorts first, this machine before others, and a remote card keeps its machine's word", () => {
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "stalled"))).toBe("stalled");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "live"))).toBe("working");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "idle", "running"))).toBe("waiting");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "idle", "done"))).toBe("done");
  expect(orchestratorCardState(card("a"), null)).toBe("done");
  expect(orchestratorCardState(card("r", { remote: true, state: "working" }), null)).toBe("working");
  const sorted = sortGridCards([
    { card: card("w"), state: "working", name: "w", needs: 0 },
    { card: card("r", { remote: true, machine: "PC" }), state: "working", name: "r", needs: 0 },
    { card: card("s"), state: "stalled", name: "s", needs: 0 },
    { card: card("d"), state: "done", name: "d", needs: 0 },
  ]);
  expect(sorted.map((entry) => entry.name)).toEqual(["s", "w", "r", "d"]);
});

test("a remote board address keeps only http(s) and names the project in its hash", () => {
  expect(remoteBoardUrl("https://pc.example.test/", "repo-shared")).toBe("https://pc.example.test/#p=repo-shared");
  expect(remoteBoardUrl("javascript:alert(1)", "repo-shared")).toBeNull();
  expect(remoteBoardUrl("not a url", "repo-shared")).toBeNull();
});

test("a remote card opens that machine's own Delegatus from › and from its menu; a local card opens its board; waiting forms are «Needs you N»", async () => {
  const opened: string[] = [];
  const windowOpen = dom.open;
  (dom as unknown as { open: (url: string) => null }).open = (url: string) => { opened.push(url); return null; };
  const boards: string[] = [];
  try {
    const host = await render(
      <div className="kb">
        <OrchestratorGrid
          cards={[card("repo-ledger"), card("repo-shared", { remote: true, machine: "PC", install: "install-pc", state: "working", url: "https://pc.example.test/", path: null, conversationId: null }),
            card("repo-shared", { remote: true, machine: "staging", install: "install-staging", state: "waiting", url: null, path: null, conversationId: null })]}
          files={[file("/sessions/repo-ledger.jsonl", "live")]}
          projectName={(project) => ({ "repo-ledger": "ledger", "repo-shared": "shared" })[project] ?? project}
          needsByProject={new Map([["repo-ledger", 2]])}
          onOpenProject={(project) => boards.push(project)}
        />
      </div>,
    );
    const cards = [...host.querySelectorAll("[data-legatus-card]")];
    expect(cards.map((node) => `${node.getAttribute("data-legatus-card")}:${node.getAttribute("data-legatus-card-remote")}`)).toEqual(["repo-ledger:0", "repo-shared:1", "repo-shared:1"]);
    /* The local card's badge is named for a screen reader; the remote cards carry none. */
    expect(cards[0]!.querySelector("[data-rail-needs]")!.getAttribute("aria-label")).toBe("Needs you 2");
    expect(cards[1]!.querySelector("[data-rail-needs]")).toBeNull();
    /* The remote tick is a static face with a lock: no switch to move. */
    expect(cards[1]!.querySelector("[data-legatus-remote-tick]")!.textContent).toBe("Its tick is set on PC");
    expect(cards[1]!.className).toContain("remote");

    await click(cards[0]!.querySelector("[data-legatus-card-open]"));
    expect(boards).toEqual(["repo-ledger"]);
    await click(cards[1]!.querySelector("[data-legatus-card-open]"));
    expect(opened).toEqual(["https://pc.example.test/#p=repo-shared"]);

    await click(cards[1]!.querySelector("[data-legatus-card-menu]"));
    const items = [...document.querySelectorAll('[role^="menuitem"]')];
    expect(items[0]!.textContent).toContain("Open shared on PC");
    expect(document.body.textContent).toContain("Its settings change on PC.");
    await click(items[0]!);
    expect(opened).toEqual(["https://pc.example.test/#p=repo-shared", "https://pc.example.test/#p=repo-shared"]);

    /* A machine this one never dials has no address: its › is disabled and says where to open it. */
    const unreachable = cards[2]!.querySelector("[data-legatus-card-open]") as HTMLButtonElement;
    expect(unreachable.disabled).toBe(true);
    expect(unreachable.getAttribute("aria-label")).toBe("staging dials this machine; open it there");
  } finally {
    (dom as unknown as { open: typeof windowOpen }).open = windowOpen;
  }
});

const screenProps = {
  files: [] as FileEntry[], projectDisplayNames: {}, needsByProject: new Map<string, number>(), waitingCount: 0, now: Date.parse("2026-12-01T12:00:00Z"),
  onOpenProject: () => {},
};

test("not started: the screen says so, «Start Legatus» sends one key per press until it is answered, and the forms still wait in the column", async () => {
  startAnswer = () => Response.json({ error: "the host has not answered yet" }, { status: 503 });
  const host = await render(<LegatusScreen {...screenProps} initial={{ project: null, seat: null, pending: false, orchestrators: [] }} initialSystem={null} />);
  expect(host.querySelector("[data-legatus-screen]")!.getAttribute("data-legatus-screen")).toBe("not-started");
  expect(host.querySelector("[data-legatus-not-started]")!.textContent).toContain("Legatus is not running");
  /* The column is there before Legatus runs: «Needs you», «Reports», «Answered for you». */
  expect([...host.querySelectorAll("[data-decision-tab]")].map((tab) => tab.getAttribute("data-decision-tab"))).toEqual(["decisions", "reports", "answered"]);
  await until(() => Boolean(host.querySelector("[data-decision-list-empty]")));

  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-start-error]")));
  expect(host.querySelector("[data-legatus-start-error]")!.textContent).toBe("Legatus did not start: the host has not answered yet");
  const first = calls.filter((call) => call.method === "POST").map((call) => (call.body as { clientRequestId: string }).clientRequestId);
  expect(first).toHaveLength(1);
  expect(first[0]).toMatch(/^legatus-start-[0-9a-f-]{36}$/);
  /* The same press, retried after an unknown outcome, replays its own key. */
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => calls.filter((call) => call.method === "POST").length === 2);
  const keys = calls.filter((call) => call.method === "POST").map((call) => (call.body as { clientRequestId: string }).clientRequestId);
  expect(keys[1]).toBe(keys[0]);
  /* A refusal is final for that key, and says who may start Legatus. */
  startAnswer = () => Response.json({ error: "only the owner starts Legatus" }, { status: 403 });
  await until(() => !(host.querySelector("[data-legatus-start]") as HTMLButtonElement).disabled);
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => host.querySelector("[data-legatus-start-error]")?.textContent === "Only the owner of this installation starts Legatus.");
  startAnswer = () => Response.json({ project: "legatus:install-1" });
  await until(() => !(host.querySelector("[data-legatus-start]") as HTMLButtonElement).disabled);
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => calls.filter((call) => call.method === "POST").length === 4);
  const last = calls.filter((call) => call.method === "POST").map((call) => (call.body as { clientRequestId: string }).clientRequestId);
  expect(last[3]).not.toBe(last[0]);
  /* An accepted start reads the screen again. */
  await until(() => calls.some((call) => call.url === "/api/legatus" && call.method === "GET"));
});

test("«Answered for you» carries no count and says nobody answered yet; «Needs you» pressed elsewhere brings the column back to it", async () => {
  const host = await render(<LegatusScreen {...screenProps} waitingCount={3} initial={{ project: null, seat: null, pending: false, orchestrators: [] }} initialSystem={null} />);
  expect(host.querySelector('[data-decision-tab="decisions"] [data-decision-tab-count]')!.textContent).toBe("3");
  await click(host.querySelector('[data-decision-tab="answered"]'));
  expect(host.querySelector('[data-decision-tab="answered"] [data-decision-tab-count]')).toBeNull();
  expect(host.querySelector("[data-decision-answered-empty]")!.textContent).toBe("Nobody has answered anything for you yet.");
  await click(host.querySelector('[data-decision-tab="reports"]'));
  expect(host.querySelector("[data-legatus-reports-none]")).not.toBeNull();
  await act(async () => { requestLegatusNeeds(); });
  await until(() => host.querySelector('[data-decision-tab="decisions"]')!.getAttribute("aria-selected") === "true");
});
