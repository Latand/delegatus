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
  getComputedStyle: dom.getComputedStyle.bind(dom),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  matchMedia: (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; } }),
});

const { LegatusLoad, loadPercents, loadPlace } = await import("./LegatusSeatLines");
const { OrchestratorGrid, cardActivity, cardTickMinutes, orchestratorCardState, remoteBoardUrl, sortGridCards } = await import("./OrchestratorGrid");
const { LegatusScreen } = await import("./LegatusScreen");
const { requestLegatusNeeds, resetDecisionSurfacesForTests } = await import("@/components/decisions/decisionSurface");
const { requestSeatTickPanel, resetPendingSeatTickPanel } = await import("@/components/orchestrator/openSeatTick");
type LegatusOrchestratorCard = import("@/lib/orchestrator/legatusScreen").LegatusOrchestratorCard;
type LegatusScreenRead = import("@/lib/orchestrator/legatusScreen").LegatusScreenRead;
type FileEntry = import("@/lib/types").FileEntry;

let root: Root | null = null;
const originalFetch = globalThis.fetch;
const calls: Array<{ url: string; method: string; body: unknown }> = [];
let startAnswer: () => Response = () => Response.json({ project: "legatus:install-1" });
let screenRead: LegatusScreenRead = { project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] };

beforeEach(() => {
  calls.length = 0;
  resetDecisionSurfacesForTests();
  resetPendingSeatTickPanel();
  startAnswer = () => Response.json({ project: "legatus:install-1" });
  screenRead = { project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] };
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === "/api/legatus" && method === "POST") return startAnswer();
    if (url === "/api/legatus") return Response.json(screenRead);
    if (url.startsWith("/api/projects/decisions?scope=all")) return Response.json({ project: "*", decisions: [] });
    if (url.startsWith("/api/legatus/decisions?")) return Response.json({ decisions: [], nextBefore: null });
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

test("the gauge places a reading against the 75–85 % band, and a missing reading stays unmeasured", () => {
  expect([74, 75, 85, 86].map(loadPlace)).toEqual(["below", "in", "in", "above"]);
  expect(loadPercents(null)).toEqual({ cpu: null, ram: null });
  expect(loadPercents({ ramTotal: 100, ramAvailable: 22, swapTotal: 0, swapUsed: 0, loadAverage: 6, cpuCores: 8, capturedAt: "" })).toEqual({ cpu: 75, ram: 78 });
  /* A host with no load average (Windows) measures RAM only. */
  expect(loadPercents({ ramTotal: 100, ramAvailable: 50, swapTotal: 0, swapUsed: 0, capturedAt: "" })).toEqual({ cpu: null, ram: 50 });
});

test("a card's state comes from its transcript on this machine and from its machine's word for a remote one", () => {
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "stalled"))).toBe("stalled");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "live"))).toBe("working");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "idle", "running"))).toBe("waiting");
  expect(orchestratorCardState(card("a"), file("/sessions/a.jsonl", "idle", "done"))).toBe("done");
  expect(orchestratorCardState(card("a"), null)).toBe("done");
  expect(orchestratorCardState(card("r", { remote: true, state: "working" }), null)).toBe("working");
});

const MINUTE = 60_000;
const T0 = Date.parse("2026-12-02T06:00:00.000Z");
/** A summary answer as the settings route and the Legatus read carry it. */
function tickOf(project: string, minutes: number | null, at = new Date(T0).toISOString()): LegatusOrchestratorCard["tick"] {
  return {
    view: "summary", project, changed: false, at, actor: { kind: "gateway", conversationId: null, project: null, seatEpoch: null },
    settings: { project, enabled: minutes !== null, wakeIntervalMinutes: minutes, reason: null, monitorPrompt: null, until: null, updatedAt: at, setBy: null },
    effective: { enabled: minutes !== null, wakeIntervalMinutes: minutes ?? 60, reason: null, monitorPrompt: null, until: null, isDefault: false, configured: true, lapsed: false, updatedAt: at },
    defaults: { project, enabled: true, wakeIntervalMinutes: null, reason: null, monitorPrompt: null, until: null, updatedAt: null, setBy: null },
    defaultWakeIntervalMinutes: 60, monitorPromptLength: 0, cardText: null,
    policy: { checkIntervalMinutes: 5, staleAfterMinutes: 15, retryGuardWakes: 2 },
    state: null, stateError: null, lastRun: null, lastDelivery: null, journalError: "not read",
  } as LegatusOrchestratorCard["tick"];
}
/** A seat on this machine: its tick, and the transcript whose last work was `minutes` before T0. */
function seatOf(project: string, every: number | null, workedMinutesAgo: number | null) {
  return {
    card: card(project, { tick: tickOf(project, every) }),
    file: workedMinutesAgo === null ? null : { ...file(`/sessions/${project}.jsonl`, "idle"), mtime: (T0 - workedMinutesAgo * MINUTE) / 1000 } as FileEntry,
  };
}
const gridOf = (seats: Array<ReturnType<typeof seatOf>>, extra: LegatusOrchestratorCard[] = [], props: { phone?: boolean } = {}) => (
  <div className="kb">
    <OrchestratorGrid
      cards={[...seats.map((seat) => seat.card), ...extra]}
      files={seats.flatMap((seat) => seat.file ? [seat.file] : [])}
      projectName={(project) => project}
      needsByProject={new Map()}
      onOpenProject={() => {}}
      {...props}
    />
  </div>
);
const names = (host: HTMLElement) => [...host.querySelectorAll("[data-legatus-card]")].map((node) => node.getAttribute("data-legatus-card")!);
const allButton = (host: HTMLElement) => host.querySelector("[data-legatus-grid-all]") as HTMLButtonElement | null;

test("seats with the tick on come first, the shortest interval first; at one interval the most recently active; then the rest by activity, then name", () => {
  const entry = (project: string, every: number | null, activity: number, over: Partial<LegatusOrchestratorCard> = {}) => ({
    card: card(project, over), state: "waiting" as const, name: project, needs: 0, every, activity,
  });
  const sorted = sortGridCards([
    entry("off-new", null, 900),
    entry("hour-old", 60, 100),
    entry("five-old", 5, 100),
    entry("off-old", null, 100),
    entry("five-new", 5, 800),
    /* A seat on another machine publishes no tick: it sorts by activity among the seats with none. */
    entry("remote-mid", null, 500, { remote: true, machine: "PC" }),
    entry("b-tie", null, 100),
    entry("a-tie", null, 100),
    entry("fifteen", 15, 1),
  ]);
  expect(sorted.map((item) => item.name)).toEqual(["five-new", "five-old", "fifteen", "hour-old", "off-new", "remote-mid", "a-tie", "b-tie", "off-old"]);
  /* The state is not an ordering key: a stalled seat with its tick off stays among the seats with none. */
  expect(sortGridCards([entry("stalled-off", null, 1), { ...entry("done-on", 30, 1), state: "done" as const }]).map((item) => item.name)).toEqual(["done-on", "stalled-off"]);
});

test("a card's tick facts are the effective reading the control uses: on at its interval, off or unread as none", () => {
  expect(cardTickMinutes(card("a", { tick: tickOf("a", 5) }))).toBe(5);
  expect(cardTickMinutes(card("a", { tick: tickOf("a", null) }))).toBeNull();
  expect(cardTickMinutes(card("a"))).toBeNull();
  expect(cardTickMinutes(card("r", { remote: true, machine: "PC", at: 5 }))).toBeNull();
  expect(cardActivity(card("r", { remote: true, at: 1234 }), null)).toBe(1234);
  expect(cardActivity(card("a"), { ...file("/sessions/a.jsonl", "idle"), mtime: 10, lastAgentWorkAt: 99_000 } as FileEntry)).toBe(99_000);
  expect(cardActivity(card("a"), { ...file("/sessions/a.jsonl", "idle"), mtime: 10 } as FileEntry)).toBe(10_000);
  expect(cardActivity(card("a"), file("/sessions/a.jsonl", "idle"))).toBe(0);
});

const mixed = () => [
  seatOf("c-hour", 60, 5), seatOf("a-five-old", 5, 90), seatOf("b-five-new", 5, 2), seatOf("d-off-new", null, 1),
  seatOf("e-fifteen", 15, 300), seatOf("f-off-old", null, 600), seatOf("g-off-none", null, null),
];
const remoteCard = card("repo-shared", { remote: true, machine: "PC", install: "install-pc", state: "working", url: null, path: null, conversationId: null, at: T0 - 30 * MINUTE });

test("the grid shows the order: ticks by interval then recent activity, then the seats with no tick by activity, a remote seat among them", async () => {
  const host = await render(gridOf(mixed(), [remoteCard]));
  /* Four ticking seats fill the unmeasured row of four; the rest wait under «All N». */
  expect(names(host)).toEqual(["b-five-new", "a-five-old", "e-fifteen", "c-hour"]);
  await click(allButton(host));
  expect(names(host)).toEqual(["b-five-new", "a-five-old", "e-fifteen", "c-hour", "d-off-new", "repo-shared", "f-off-old", "g-off-none"]);
});

test("phone: every seat with its tick on is visible at once and only the rest waits under «All N (M more)»", async () => {
  const host = await render(gridOf(mixed(), [remoteCard], { phone: true }));
  expect(names(host)).toEqual(["b-five-new", "a-five-old", "e-fifteen", "c-hour"]);
  expect(allButton(host)!.textContent).toBe("All 8 (4 more)");
  await click(allButton(host));
  expect(names(host)).toHaveLength(8);
  expect(allButton(host)!.textContent).toBe("Fewer");
  await click(allButton(host));
  expect(names(host)).toHaveLength(4);
});

test("phone: with no seat on a tick the first two cards show as before; with one, the first row is still filled; with all on, no «All N» at all", async () => {
  const off = Array.from({ length: 5 }, (_, index) => seatOf(`off-${index}`, null, index + 1));
  const none = await render(gridOf(off, [], { phone: true }));
  expect(names(none)).toEqual(["off-0", "off-1"]);
  expect(allButton(none)!.textContent).toBe("All 5 (3 more)");
  await act(async () => { root?.unmount(); });
  root = null;
  const one = await render(gridOf([seatOf("on", 30, 50), ...off], [], { phone: true }));
  expect(names(one)).toEqual(["on", "off-0"]);
  await act(async () => { root?.unmount(); });
  root = null;
  const every = await render(gridOf(Array.from({ length: 7 }, (_, index) => seatOf(`on-${index}`, 10 + index, index)), [], { phone: true }));
  expect(names(every)).toHaveLength(7);
  expect(allButton(every)).toBeNull();
});

test("desktop: the same rule, and the first row stays filled when fewer seats are on a tick than the row holds", async () => {
  const some = await render(gridOf([seatOf("on-1", 5, 1), seatOf("on-2", 5, 2), ...Array.from({ length: 4 }, (_, index) => seatOf(`off-${index}`, null, index + 3))]));
  /* Four columns when the row has not been measured: two ticking seats, then two of the rest. */
  expect(names(some)).toEqual(["on-1", "on-2", "off-0", "off-1"]);
  expect(allButton(some)!.textContent).toBe("All 6 (2 more)");
  await act(async () => { root?.unmount(); });
  root = null;
  const many = await render(gridOf([...Array.from({ length: 6 }, (_, index) => seatOf(`on-${index}`, 5 + index, index)), seatOf("off", null, 1)]));
  expect(names(many)).toHaveLength(6);
  expect(allButton(many)!.textContent).toBe("All 7 (1 more)");
});

test("a card does not jump while its menu is open: the order is held, the cards stay live, and the new order arrives when it closes", async () => {
  const seats = [seatOf("a", 5, 10), seatOf("b", 5, 20), seatOf("c", 30, 5)];
  const host = await render(gridOf(seats));
  expect(names(host)).toEqual(["a", "b", "c"]);
  const menu = host.querySelector('[data-legatus-card="b"] [data-legatus-card-menu]');
  await click(menu);
  /* b worked just now, so it would lead its interval, but the open menu holds the order. */
  const busier = [seatOf("a", 5, 10), { ...seatOf("b", 5, 0), file: { ...seats[1]!.file!, mtime: (T0 + MINUTE) / 1000 } }, seats[2]!];
  await act(async () => { root!.render(gridOf(busier)); });
  expect(names(host)).toEqual(["a", "b", "c"]);
  await click(host.querySelector('[data-legatus-card="b"] [data-legatus-card-menu]'));
  expect(names(host)).toEqual(["b", "a", "c"]);
});

test("«Fewer» stays while a card's menu or tick popover is open in the expanded grid", async () => {
  const off = Array.from({ length: 6 }, (_, index) => seatOf(`off-${index}`, null, index + 1));
  const host = await render(gridOf(off, [], { phone: true }));
  await click(allButton(host));
  const menu = () => host.querySelector('[data-legatus-card="off-1"] [data-legatus-card-menu]')!;
  await click(menu());
  expect(menu().getAttribute("aria-expanded")).toBe("true");
  expect(names(host)).toHaveLength(6);
  expect(allButton(host)?.textContent).toBe("Fewer");
  await click(menu());
  await act(async () => { requestSeatTickPanel("off-1"); });
  expect(document.querySelector('[data-seat-tick-popover="off-1"]')).not.toBeNull();
  expect(names(host)).toHaveLength(6);
  expect(allButton(host)?.textContent).toBe("Fewer");
});

test("a tick popover asked for before the grid mounts opens over a grid that keeps its cards", async () => {
  requestSeatTickPanel("off-1");
  const host = await render(gridOf(Array.from({ length: 6 }, (_, index) => seatOf(`off-${index}`, null, index + 1)), [], { phone: true }));
  expect(document.querySelector('[data-seat-tick-popover="off-1"]')).not.toBeNull();
  expect(names(host)).toEqual(["off-0", "off-1"]);
  expect(allButton(host)!.textContent).toBe("All 6 (4 more)");
});

test("a screen of thirty seats makes one read on opening and one per poll, and no settings request per card", async () => {
  const timers: Array<{ fn: () => void; ms: number }> = [];
  const realSetInterval = globalThis.setInterval;
  const realClearInterval = globalThis.clearInterval;
  globalThis.setInterval = ((fn: () => void, ms: number) => { timers.push({ fn, ms }); return timers.length as unknown as ReturnType<typeof setInterval>; }) as unknown as typeof setInterval;
  globalThis.clearInterval = (() => {}) as unknown as typeof clearInterval;
  const settingsUrl = "/api/monitor/seat-tick/settings";
  async function requestsFor(count: number): Promise<{ opening: number; settings: number; legatus: number }> {
    screenRead = { project: null, seat: null, pending: false, owner: true, workers: null,
      orchestrators: Array.from({ length: count }, (_, index) => card(`seat-${index}`, { path: null, tick: tickOf(`seat-${index}`, 5 + index) })) };
    calls.length = 0;
    timers.length = 0;
    const host = await render(<LegatusScreen {...screenProps} />);
    await until(() => host.querySelectorAll("[data-legatus-card]").length > 0);
    await act(async () => { await Bun.sleep(20); });
    const opening = calls.length;
    /* One poll period of the longest cadence the chip ever had: the 60 s timers once, the screen's own 10 s timer six times. */
    await act(async () => {
      for (const timer of [...timers]) for (let tick = 0; tick < Math.floor(60_000 / timer.ms); tick += 1) timer.fn();
      await Bun.sleep(20);
    });
    const result = { opening, settings: calls.filter((call) => call.url.startsWith(settingsUrl)).length, legatus: calls.filter((call) => call.url === "/api/legatus" && call.method === "GET").length };
    await act(async () => { root?.unmount(); });
    root = null;
    return result;
  }
  try {
    const small = await requestsFor(3);
    const large = await requestsFor(30);
    expect(large.settings).toBe(0);
    expect(large.legatus).toBeGreaterThanOrEqual(1);
    /* The request count does not grow with the cards shown. */
    expect(large.opening).toBe(small.opening);
    expect(large.legatus).toBe(small.legatus);
  } finally {
    globalThis.setInterval = realSetInterval;
    globalThis.clearInterval = realClearInterval;
  }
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
    /* The remote tick is one plain line with a lock: no switch to move, no box, the machine in its title. */
    const remoteTick = cards[1]!.querySelector("[data-legatus-remote-tick]") as HTMLElement;
    expect(remoteTick.textContent).toBe("Tick set there");
    expect(remoteTick.getAttribute("title")).toBe("Its tick is set there: PC");
    expect(remoteTick.className).not.toContain("border");
    /* The product's remote look: the pinstripe surface whose edge colour it defines. */
    expect(cards[1]!.classList.contains("remote")).toBe(true);
    expect(cards[1]!.classList.contains("remote-surface")).toBe(true);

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

test("phone: a card's name is its way in, with one control beside it, so two cards to a row keep one height", async () => {
  const boards: string[] = [];
  const host = await render(
    <div className="kb">
      <OrchestratorGrid
        cards={[card("repo-ledger"), card("repo-shared", { remote: true, machine: "staging", install: "install-staging", state: "waiting", url: null, path: null, conversationId: null })]}
        files={[file("/sessions/repo-ledger.jsonl", "live")]}
        projectName={(project) => ({ "repo-ledger": "ledger", "repo-shared": "shared" })[project] ?? project}
        needsByProject={new Map([["repo-ledger", 2]])}
        phone
        onOpenProject={(project) => boards.push(project)}
      />
    </div>,
  );
  const cards = [...host.querySelectorAll("[data-legatus-card]")];
  for (const node of cards) {
    const open = node.querySelector("[data-legatus-card-open]") as HTMLButtonElement;
    /* One open control, the name's own button; the row's other control is ⋯. */
    expect(node.querySelectorAll("[data-legatus-card-open]")).toHaveLength(1);
    expect(open.querySelector("[data-legatus-card-name]")).not.toBeNull();
    expect([...node.querySelector("[data-legatus-card-controls]")!.querySelectorAll("button")].map((button) => button.hasAttribute("data-legatus-card-menu"))).toEqual([true]);
  }
  /* The count leaves the name's row on a phone and stays on the card, named for a screen reader. */
  expect(cards[0]!.querySelector("[data-legatus-card-controls] [data-rail-needs]")).toBeNull();
  expect(cards[0]!.querySelector("[data-rail-needs]")!.getAttribute("aria-label")).toBe("Needs you 2");
  await click(cards[0]!.querySelector("[data-legatus-card-open]"));
  expect(boards).toEqual(["repo-ledger"]);
  /* A machine this one never dials: the name stays readable and says where to open it. */
  const unreachable = cards[1]!.querySelector("[data-legatus-card-open]") as HTMLButtonElement;
  expect(unreachable.disabled).toBe(true);
  expect(unreachable.getAttribute("aria-label")).toBe("staging dials this machine; open it there");
});

const screenProps = {
  files: [] as FileEntry[], projectDisplayNames: {}, needsByProject: new Map<string, number>(), waitingCount: 0, now: Date.parse("2026-12-01T12:00:00Z"),
  onOpenProject: () => {},
};

test("a missing explicitly selected Claude command offers an installation action", async () => {
  const host = await render(<LegatusScreen {...screenProps} initial={{ project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] }} initialSystem={null} />);
  startAnswer = () => Response.json({ code: "ENGINE_NOT_CONNECTED", details: { engine: "claude", reason: "cli-missing" } }, { status: 409 });
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-start-error]")));
  expect(host.querySelector("[data-legatus-start-error]")?.textContent).toBe("Claude Code is missing. Install the Claude CLI.");
});

test("a lost automatic start answer replays its key and shows the Claude notice once", async () => {
  const host = await render(<LegatusScreen {...screenProps} initial={{ project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] }} initialSystem={null} />);
  startAnswer = () => { throw new Error("lost answer"); };
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-start-error]")));
  startAnswer = () => Response.json({ ok: true, replayed: true, fallback: "claude" });
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-fallback]")));
  const bodies = calls.filter(call => call.method === "POST").map(call => call.body);
  expect(bodies).toHaveLength(2);
  expect(bodies[1]).toEqual(bodies[0]);
  expect(host.querySelectorAll("[data-legatus-fallback]")).toHaveLength(1);
});

test("a one-time Claude choice survives a lost answer without exposing diagnostics", async () => {
  const host = await render(<LegatusScreen {...screenProps} initial={{ project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] }} initialSystem={null} />);
  startAnswer = () => Response.json({ error: "private details", codexFailure: "timeout", offerClaude: true }, { status: 409 });
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-claude]")));
  expect(host.querySelector("[role=alert]")?.textContent).toBe("Codex timed out. Try again.");
  startAnswer = () => { throw new Error("private details"); };
  await click(host.querySelector("[data-legatus-claude]"));
  await until(() => Boolean(host.querySelector("[data-legatus-start-error]")));
  expect(host.textContent).not.toContain("private details");
  startAnswer = () => Response.json({ ok: true });
  await click(host.querySelector("[data-legatus-start]"));
  await until(() => calls.filter(call => call.method === "POST").length === 3);
  const bodies = calls.filter(call => call.method === "POST").map(call => call.body);
  expect(bodies[1]).toMatchObject({ engine: "claude" });
  expect(bodies[2]).toEqual(bodies[1]);
});

test("not started: the screen says so, «Start Legatus» sends one key per press until it is answered, and the forms still wait in the column", async () => {
  startAnswer = () => Response.json({ error: "the host has not answered yet" }, { status: 503 });
  const host = await render(<LegatusScreen {...screenProps} initial={{ project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] }} initialSystem={null} />);
  expect(host.querySelector("[data-legatus-screen]")!.getAttribute("data-legatus-screen")).toBe("not-started");
  expect(host.querySelector("[data-legatus-not-started]")!.textContent).toContain("Legatus is not running");
  /* The column is there before Legatus runs: «Needs you», «Reports», «Answered for you». */
  expect([...host.querySelectorAll("[data-decision-tab]")].map((tab) => tab.getAttribute("data-decision-tab"))).toEqual(["decisions", "reports", "answered"]);
  await until(() => Boolean(host.querySelector("[data-decision-list-empty]")));

  await click(host.querySelector("[data-legatus-start]"));
  await until(() => Boolean(host.querySelector("[data-legatus-start-error]")));
  expect(host.querySelector("[data-legatus-start-error]")!.textContent).toBe("Couldn’t confirm the start. Try again.");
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
  const host = await render(<LegatusScreen {...screenProps} waitingCount={3} initial={{ project: null, seat: null, pending: false, owner: true, workers: null, orchestrators: [] }} initialSystem={null} />);
  expect(host.querySelector('[data-decision-tab="decisions"] [data-decision-tab-count]')!.textContent).toBe("3");
  await click(host.querySelector('[data-decision-tab="answered"]'));
  expect(host.querySelector('[data-decision-tab="answered"] [data-decision-tab-count]')).toBeNull();
  await until(() => Boolean(host.querySelector("[data-decision-answered-empty]")));
  expect(calls.some((call) => call.url === "/api/legatus/decisions?limit=50")).toBe(true);
  expect(host.querySelector("[data-decision-answered-empty]")!.textContent).toBe("Nobody has answered anything for you yet.");
  await click(host.querySelector('[data-decision-tab="reports"]'));
  expect(host.querySelector("[data-legatus-reports-none]")).not.toBeNull();
  await act(async () => { requestLegatusNeeds(); });
  await until(() => host.querySelector('[data-decision-tab="decisions"]')!.getAttribute("aria-selected") === "true");
});

test("CPU and RAM are two calm meters on one grid: a thin track, the band under one continuous fill, no handle, the number at the right, red only above the band", async () => {
  const host = await render(<LegatusLoad system={{ ramTotal: 100, ramAvailable: 6, swapTotal: 0, swapUsed: 0, loadAverage: 6.4, cpuCores: 8, capturedAt: "" }} />);
  const grid = host.querySelector("[data-legatus-load] .grid")!;
  /* Label, track, number for each row, in one three-column grid: the labels and the numbers line up. */
  expect([...grid.children].map((cell) => cell.getAttribute("data-legatus-meter-label") ?? cell.getAttribute("data-legatus-meter") ?? cell.getAttribute("data-legatus-meter-value")))
    .toEqual(["CPU", "CPU", "CPU", "RAM", "RAM", "RAM"]);
  const meter = (label: string) => host.querySelector(`[data-legatus-meter="${label}"]`) as HTMLElement;
  for (const label of ["CPU", "RAM"]) {
    expect(meter(label).className).toContain("h-[4px]");
    /* The band is a segment of the track with no edge of its own: nothing reads as a handle. */
    const band = meter(label).querySelector("[data-load-band]") as HTMLElement;
    expect(band.className).not.toMatch(/border|rounded-full|shadow/);
    expect(band.style.left).toBe("75%");
    expect(band.style.width).toBe("10%");
    /* The band lies under the fill, so the fill is drawn after it and is never cut by it. */
    const parts = [...meter(label).children].map((part) => part.hasAttribute("data-load-band") ? "band" : part.hasAttribute("data-load-fill") ? "fill" : part.hasAttribute("data-load-band-in-fill") ? "tone" : "?");
    expect(parts).toEqual(["band", "fill", "tone"]);
  }
  /* Inside the fill the band is a lighter tone over exactly the covered part: 80 % covers 75–80, 94 % the whole band. */
  expect((meter("CPU").querySelector("[data-load-band-in-fill]") as HTMLElement).style.width).toBe("5%");
  expect((meter("RAM").querySelector("[data-load-band-in-fill]") as HTMLElement).style.width).toBe("10%");
  /* 80 % sits in the band: the muted fill. 94 % is above it: red, in the fill and the number. */
  expect(meter("CPU").getAttribute("data-load-place")).toBe("in");
  expect((meter("CPU").querySelector("[data-load-fill]") as HTMLElement).style.backgroundColor).toBe("var(--color-muted)");
  expect(host.querySelector('[data-legatus-meter-value="CPU"]')!.className).not.toContain("text-danger");
  expect(meter("RAM").getAttribute("data-load-place")).toBe("above");
  expect((meter("RAM").querySelector("[data-load-fill]") as HTMLElement).style.backgroundColor).toBe("var(--color-danger)");
  expect(host.querySelector('[data-legatus-meter-value="RAM"]')!.textContent).toBe("94 %");
  expect(host.querySelector('[data-legatus-meter-value="RAM"]')!.className).toContain("text-danger");
  expect(meter("RAM").getAttribute("aria-valuetext")).toBe("94 % · above the target");
  expect(host.querySelector("[data-legatus-load]")!.textContent).toContain("Target 75–85 %");
});

test("phone: the Legatus card reads head, facts, «Needs you», then its section, on one left edge", async () => {
  const path = "/sessions/legatus.jsonl";
  screenRead = { project: "legatus:install-1", seat: { conversationId: "conversation_legatus", path, engine: "codex", model: "gpt-6.2-sol", designatedAt: "2026-12-01T10:00:00Z" },
    pending: false, owner: true, orchestrators: [], workers: { running: 14, limit: 30 } };
  const seatFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (String(input).startsWith("/api/orchestrator/seat")) return Response.json({
      seat: { project: "legatus:install-1", seatEpoch: 1, conversationId: "conversation_legatus", path, designatedAt: "2026-12-01T10:00:00Z", state: "active", mandate: "Coordinate the seats.",
        intent: { clientRequestId: "legatus-start-1", mode: "spawn", launchId: null, error: null } },
      pending: null, exists: true, viewerMcpRegistered: true });
    return seatFetch(input, init);
  }) as typeof fetch;
  const seatFile = { path, conversationId: "conversation_legatus", project: "legatus:install-1", title: "Legatus", engine: "codex", model: "gpt-6.2-sol",
    activity: "live", proc: "running", pid: 1, mtime: 1_764_583_000, kind: "session", fmt: "codex", root: "codex-sessions", parent: null, size: 1,
    lastTurn: { startedAt: 1_764_583_000_000, endedAt: null }, ctx: { pct: 40 } } as unknown as FileEntry;
  const host = await render(<LegatusScreen {...screenProps} files={[seatFile]} waitingCount={2} phone initial={screenRead} initialSystem={null} />);
  await until(() => Boolean(host.querySelector("[data-mobile2-legatus-body]")));
  const card = host.querySelector("[data-mobile2-seat-card]")!;
  /* The head: the mark, «Legatus», the state as a dot and its word, the settings. No pill, no context bar. */
  expect(card.querySelector("[data-legatus-mark] img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
  expect(card.textContent).toContain("Legatus");
  const state = card.querySelector("[data-mobile2-seat-state-word]") as HTMLElement;
  expect(state).not.toBeNull();
  expect(state.className).not.toContain("rounded-full");
  expect(card.querySelector("[data-mobile2-seat-controls]")).not.toBeNull();
  expect(card.querySelector('[role="meter"][aria-label*="ontext"], [data-mobile2-meter]')).toBeNull();
  /* Under it, in this order: the facts row, the action, the section. */
  const body = card.querySelector("[data-mobile2-legatus-body]")!;
  expect([...body.children].map((child) => child.hasAttribute("data-legatus-facts") ? "facts" : child.hasAttribute("data-legatus-needs-action") ? "action" : child.hasAttribute("data-legatus-lines") ? "section" : "?"))
    .toEqual(["facts", "action", "section"]);
  const facts = body.querySelector("[data-legatus-facts]")!;
  expect(facts.querySelector('[data-legatus-fact="tick"]')!.textContent).toMatch(/^Tick /);
  expect(facts.textContent).toContain("Codex");
  expect(facts.querySelector('[data-legatus-fact="workers"]')!.textContent).toBe("workers 14 / 30");
  /* The action is on the left edge, named with its count; the tick's wake line is the facts row's, not repeated in the section. */
  const action = body.querySelector("[data-legatus-needs-action]") as HTMLElement;
  expect(action.className).toContain("self-start");
  expect(action.getAttribute("aria-label")).toBe("Needs you · 2");
  expect(body.querySelector("[data-legatus-lines] [data-legatus-tick]")).toBeNull();
  expect(body.querySelector("[data-legatus-lines] [data-legatus-load]")).not.toBeNull();
});

/** The Legatus seat as running, with its own seat route, its transcript's file and an incident that waits on one form. */
const LEGATUS_PATH = "/sessions/legatus.jsonl";
const FORM = `pr_${"a".repeat(32)}`;
function runningLegatus(incident: LegatusScreenRead["incident"]): { read: LegatusScreenRead; files: FileEntry[] } {
  const seatFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (url.startsWith("/api/orchestrator/seat")) return Response.json({
      seat: { project: "legatus:install-1", seatEpoch: 1, conversationId: "conversation_legatus", path: LEGATUS_PATH, designatedAt: "2026-12-01T10:00:00Z", state: "active", mandate: "Coordinate the seats.",
        intent: { clientRequestId: "legatus-start-1", mode: "spawn", launchId: null, error: null } },
      pending: null, exists: true, viewerMcpRegistered: true });
    if (url.startsWith("/api/projects/decisions")) return Response.json({ project: "*", decisions: ["Move the release?", "Roll the release back?"].map((title, index) => ({
      id: index ? FORM : `pr_${"b".repeat(32)}`, title, project: "legatus:install-1", taskId: null, createdAt: `2026-12-01T11:${index ? "20" : "40"}:00.000Z`, source: { conversationId: null }, variants: [],
      questions: [{ id: "choice", text: title, options: [{ label: "Yes", recommended: true }, { label: "No" }] }] })) });
    return seatFetch(input, init);
  }) as typeof fetch;
  return {
    read: { project: "legatus:install-1", seat: { conversationId: "conversation_legatus", path: LEGATUS_PATH, engine: "codex", model: "gpt-6.2-sol", designatedAt: "2026-12-01T10:00:00Z" },
      pending: false, owner: true, orchestrators: [], workers: { running: 14, limit: 30 }, incident },
    files: [{ path: LEGATUS_PATH, conversationId: "conversation_legatus", project: "legatus:install-1", title: "Legatus", engine: "codex", model: "gpt-6.2-sol",
      activity: "live", proc: "running", pid: 1, mtime: 1_764_583_000, kind: "session", fmt: "codex", root: "codex-sessions", parent: null, size: 1,
      lastTurn: { startedAt: 1_764_583_000_000, endedAt: null }, ctx: { pct: 40 } } as unknown as FileEntry],
  };
}
const INCIDENT = { since: "2026-12-01T11:26:00.000Z", what: "Viewer memory grows 1.2 GB an hour.", doing: "holds two new lanes on that server.", form: { reviewId: FORM, title: "Roll the release back?" } };

test.each([false, true])("the standing quota reason follows recovery and a second episode (phone=%s)", async phone => {
  const { read, files } = runningLegatus(null);
  const screen = (quotaWait: LegatusScreenRead["quotaWait"]) => ({ read: { ...read, quotaWait }, failed: false, refresh: async () => {} });
  const view = (quotaWait: LegatusScreenRead["quotaWait"]) => <LegatusScreen {...screenProps} files={files} phone={phone}
    screen={screen(quotaWait)} initialSystem={null} />;
  const host = await render(view("no-candidate"));
  const reason = () => host.querySelector('[data-legatus-quota-wait][role="status"]');
  expect(reason()?.textContent).toContain("No allowed account has verified quota headroom");
  await act(async () => root?.render(view(null)));
  expect(reason()).toBeNull();
  await act(async () => root?.render(view("no-candidate")));
  expect(reason()?.textContent).toContain("No allowed account has verified quota headroom");
});

test("phone: an open incident is its own section under the card's action, takes the state word, and its link opens the blocking form in the column", async () => {
  const { read, files } = runningLegatus(INCIDENT);
  const host = await render(<LegatusScreen {...screenProps} files={files} waitingCount={2} phone initial={read} initialSystem={null} />);
  await until(() => host.querySelector("[data-mobile2-seat-state-word]")?.textContent === "incident" && Boolean(host.querySelector('[data-decision-card="open"]')));
  const word = host.querySelector("[data-mobile2-seat-state-word]")!;
  expect(word.getAttribute("data-mobile2-seat-badge")).toBe("danger");
  expect(word.querySelector(".bg-danger")).not.toBeNull();
  expect([...host.querySelector("[data-mobile2-legatus-body]")!.children].map((child) => child.hasAttribute("data-legatus-facts") ? "facts" : child.hasAttribute("data-legatus-needs-action") ? "action"
    : child.hasAttribute("data-legatus-incident") ? "incident" : child.hasAttribute("data-legatus-lines") ? "section" : "?")).toEqual(["facts", "action", "incident", "section"]);
  const section = host.querySelector("[data-legatus-incident]")!;
  expect(section.querySelector("[data-legatus-incident-what]")!.textContent).toMatch(/^Incident since .+\. Viewer memory grows 1\.2 GB an hour\.$/);
  expect(section.querySelector("[data-legatus-incident-doing]")!.textContent).toBe("What Legatus does: holds two new lanes on that server.");
  /* The newest form is open by default; the link opens the one that blocks, from another tab too. */
  expect(host.querySelector('[data-decision-card="open"]')!.getAttribute("data-decision-review")).not.toBe(FORM);
  await click(host.querySelector('[data-decision-tab="reports"]'));
  await click(section.querySelector("[data-legatus-incident-form]"));
  await until(() => host.querySelector('[data-decision-card="open"]')?.getAttribute("data-decision-review") === FORM);
  expect(host.querySelector("[data-decision-sheet]")).toBeNull();
});

test("desktop: the header is the state and one facts row, the incident stands under it, and its link opens the blocking form in the seat's column", async () => {
  const { read, files } = runningLegatus(INCIDENT);
  const host = await render(<LegatusScreen {...screenProps} files={files} waitingCount={2} initial={read} initialSystem={null} />);
  await until(() => host.querySelector('[data-legatus-seat] [data-orchestrator-badge="incident"]') !== null);
  const head = host.querySelector("[data-seat-head]")!;
  expect(head.querySelector(".seat-title .state.failed")!.textContent).toBe("incident");
  expect(head.querySelector(".seat-meta [data-legatus-facts]")!.textContent).toMatch(/^Tick .*Codexworkers 14 \/ 30$/);
  expect(head.querySelector("[role=slider], [data-orchestrator-controls]")).toBeNull();
  expect(head.nextElementSibling!.hasAttribute("data-legatus-incident")).toBe(true);
  await click(host.querySelector("[data-legatus-incident-form]"));
  await until(() => host.querySelector('[data-legatus-seat] [data-decision-card="open"]')?.getAttribute("data-decision-review") === FORM);
});

test("with no open incident there is no section and the seat says its own word; an incident with no form has no link", async () => {
  const calm = runningLegatus(null);
  const host = await render(<LegatusScreen {...screenProps} files={calm.files} waitingCount={0} phone initial={calm.read} initialSystem={null} />);
  await until(() => Boolean(host.querySelector("[data-mobile2-seat-state-word]")));
  expect(host.querySelector("[data-legatus-incident]")).toBeNull();
  expect(host.querySelector("[data-mobile2-seat-state-word]")!.textContent).not.toBe("incident");
  await act(async () => { root?.unmount(); });
  root = null;
  const alone = runningLegatus({ ...INCIDENT, form: null });
  const second = await render(<LegatusScreen {...screenProps} files={alone.files} waitingCount={0} phone initial={alone.read} initialSystem={null} />);
  await until(() => Boolean(second.querySelector("[data-legatus-incident]")));
  expect(second.querySelector("[data-legatus-incident-form]")).toBeNull();
});

test("phone: a seat read that names no seat never turns the Legatus card into a project's create invitation", async () => {
  screenRead = { project: "legatus:install-1", seat: { conversationId: "conversation_legatus", path: "/sessions/legatus.jsonl", engine: "codex", model: null, designatedAt: null },
    pending: false, owner: true, orchestrators: [], workers: null };
  const seatFetch = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => String(input).startsWith("/api/orchestrator/seat")
    ? Response.json({ seat: null, pending: null, exists: true, viewerMcpRegistered: true })
    : seatFetch(input, init)) as typeof fetch;
  const host = await render(<LegatusScreen {...screenProps} phone initial={screenRead} initialSystem={null} />);
  await until(() => host.querySelector("[data-mobile2-seat-card]")?.getAttribute("data-mobile2-seat-state") === "draft");
  const card = host.querySelector("[data-mobile2-seat-card]")!;
  expect(card.getAttribute("data-mobile2-seat-shape")).toBe("seat");
  expect(card.textContent).toContain("Legatus");
  expect(card.querySelector("[data-mobile2-seat-invitation]")).toBeNull();
  expect(card.querySelector('[data-mobile2-open="rotate"]')).toBeNull();
  /* Its facts, action and section still stand; no workers fact without a reading. */
  expect(card.querySelector("[data-legatus-facts] [data-legatus-fact='workers']")).toBeNull();
  expect(card.querySelector("[data-legatus-needs-action]")!.getAttribute("aria-label")).toBe("Needs you");
});

test("a workspace member: the screen names the owner, never says Legatus is stopped and offers no start, desktop and phone; their forms still wait in the column, without «Answered for you»", async () => {
  const member = { project: "legatus:install-1", seat: null, pending: false, owner: false, workers: null, orchestrators: [] };
  for (const phone of [false, true]) {
    const host = await render(<LegatusScreen {...screenProps} waitingCount={2} phone={phone} initial={member} initialSystem={null} />);
    expect(host.querySelector("[data-legatus-screen]")!.getAttribute("data-legatus-screen")).toBe("member");
    expect(host.querySelector("[data-legatus-start]")).toBeNull();
    expect(host.querySelector("[data-legatus-not-started]")).toBeNull();
    expect(host.textContent).not.toContain("Legatus is not running");
    expect(host.querySelector("[data-legatus-owner-runs]")!.textContent).toBe("The owner runs LegatusThe owner of this installation starts Legatus and reads its chat. The forms of your projects wait in the column below.");
    expect(host.querySelector('[data-legatus-column] [data-decision-tab="decisions"] [data-decision-tab-count]')!.textContent).toBe("2");
    /* Legatus's decisions are the owner's: a member is not offered the tab, and nothing reads the log. */
    expect([...host.querySelectorAll("[data-legatus-column] [data-decision-tab]")].map((tab) => tab.getAttribute("data-decision-tab"))).toEqual(["decisions", "reports"]);
    expect(calls.some((call) => call.url.startsWith("/api/legatus/decisions"))).toBe(false);
    await act(async () => { root?.unmount(); });
    root = null;
  }
});
