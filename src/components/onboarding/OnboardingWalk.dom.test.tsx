import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

/*
 * #2166 §3.8: the interface walk. It starts by itself once, when the current
 * project's seat is live on an install that is not an `existing-install` and
 * whose walk never ran; Skip, Escape and the last button write `walk`, and the
 * menu row starts it again. Where it cannot start, the menu row never opens the
 * guide: it says what is missing and offers the one action that supplies it.
 */

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
/* The project rows the Overview's entry offers come from the guide's own step, which loads the rail's modules. */
const matchMediaStub = (query: string) => ({
  matches: false, media: String(query), onchange: null,
  addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent() { return false; },
});
(dom as unknown as { matchMedia: typeof matchMediaStub }).matchMedia = matchMediaStub;
Object.assign(globalThis, {
  matchMedia: matchMediaStub,
  HTMLInputElement: dom.HTMLInputElement,
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  Event: dom.Event,
  KeyboardEvent: dom.KeyboardEvent,
  MouseEvent: dom.MouseEvent,
  CustomEvent: dom.CustomEvent,
  localStorage: dom.localStorage,
  sessionStorage: dom.sessionStorage,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const LIVE_SEAT = {
  seat: {
    project: "todo-cli", seatEpoch: 1, conversationId: "conv-seat", path: "/tmp/seat.jsonl", mandate: "m", promptVersion: 27,
    state: "active", intent: { clientRequestId: "r1", mode: "spawn" }, designatedAt: "2026-09-25T10:00:00.000Z",
  },
  pending: null,
  exists: true,
  viewerMcpRegistered: true,
  previous: [],
};

let seatBody: unknown = { seat: null, pending: null, exists: false, previous: [] };
let seatFails = false;
let pendingRead: Promise<Response> | null = null;
const puts: unknown[] = [];
Object.assign(globalThis, {
  fetch: (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/api/orchestrator/seat")) return pendingRead ?? Promise.resolve(seatFails ? new Response("{}", { status: 500 }) : new Response(JSON.stringify(seatBody), { status: 200 }));
    if (url.includes("/api/onboarding") && init?.method === "PUT") {
      const patch = JSON.parse(String(init.body)) as { walk?: string };
      puts.push(patch);
      return Promise.resolve(new Response(JSON.stringify({ marker: { ...marker("fresh"), walk: patch.walk ?? null } }), { status: 200 }));
    }
    return Promise.resolve(new Response("{}", { status: 404 }));
  },
});

const { OnboardingWalk, walkLayout, WALK_EDGE } = await import("./OnboardingWalk");
const { publishOnboarding, resetOnboardingSnapshotForTests } = await import("./useOnboarding");
const { startInterfaceWalk } = await import("./walkStop");
const { resetOrchestratorSeatCacheForTests } = await import("@/components/orchestrator/useOrchestratorSeat");
const { ORCHESTRATOR_DRAFT_EVENT, takePendingSeatOpen } = await import("@/components/orchestrator/draftPrefill");
type Marker = import("@/lib/onboarding/marker").OnboardingMarker;

function marker(kind: "fresh" | "existing", walk: Marker["walk"] = null): Marker {
  return {
    schemaVersion: 1, completedAt: "2026-09-25T10:00:00.000Z", dismissedAt: kind === "existing" ? "2026-09-25T10:00:00.000Z" : null,
    reason: kind === "existing" ? "existing-install" : null, steps: {} as Marker["steps"], lastHealth: null, walk,
  };
}

afterAll(() => { void dom.happyDOM.close(); });

const selections: string[] = [];
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  resetOrchestratorSeatCacheForTests();
  resetOnboardingSnapshotForTests();
  puts.length = 0;
  pendingRead = null;
  seatFails = false;
  seatBody = { seat: null, pending: null, exists: false, previous: [] };
  selections.length = 0;
  document.body.innerHTML = "";
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 5)); });
}

const PROJECTS = [
  { project: "repo-todo-cli", name: "todo-cli", cwd: "/repo/todo-cli", conversations: 3 },
  { project: "repo-notes", name: "notes", cwd: "/repo/notes", conversations: 1 },
];

async function mount(props: { project: string | null; mobile?: boolean; projects?: typeof PROJECTS }): Promise<void> {
  function show(project: string | null) {
    root.render(<OnboardingWalk onSelectProject={(next) => {
      selections.push(next);
      show(next);
    }} project={project} mobile={props.mobile ?? false} projects={props.projects ?? PROJECTS} />);
  }
  act(() => show(props.project));
  await settle();
}

const popover = () => document.querySelector<HTMLElement>("[data-walk-popover]");
const click = (element: Element | null) => act(() => { (element as HTMLElement).click(); });

test("a fresh install starts the walk once its seat is live, and Skip writes walk: skipped", async () => {
  seatBody = { seat: null, pending: null, exists: false, previous: [] };
  act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: false }));
  await mount({ project: "todo-cli" });
  expect(popover()).toBeNull();

  /* The seat turns live: the next read says so. */
  act(() => root.unmount());
  resetOrchestratorSeatCacheForTests();
  seatBody = LIVE_SEAT;
  const drafts: unknown[] = [];
  const onDraft = (event: Event) => drafts.push((event as CustomEvent).detail);
  window.addEventListener(ORCHESTRATOR_DRAFT_EVENT, onDraft);
  root = createRoot(host);
  await mount({ project: "todo-cli" });
  window.removeEventListener(ORCHESTRATOR_DRAFT_EVENT, onDraft);
  expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
  expect(popover()?.textContent).toContain("This is your orchestrator");
  /* The desktop opens the project's Board with its seat expanded, through the guide's own "Open it" request. */
  expect(drafts).toEqual([{ project: "todo-cli", launch: null }]);
  /* Focus moves into the popover. */
  expect(document.activeElement?.hasAttribute("data-walk-primary")).toBe(true);

  click(document.querySelector("[data-walk-skip]"));
  await settle();
  expect(popover()).toBeNull();
  expect(puts).toEqual([{ walk: "skipped" }]);

  /* A reload: the marker now says skipped, and the live seat starts nothing. */
  act(() => root.unmount());
  root = createRoot(host);
  await mount({ project: "todo-cli" });
  expect(popover()).toBeNull();
});

test("the walk waits while the setup guide is open", async () => {
  seatBody = LIVE_SEAT;
  act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: true }));
  await mount({ project: "todo-cli" });
  expect(popover()).toBeNull();
  act(() => publishOnboarding({ guideOpen: false }));
  await settle();
  expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
});

test("an existing install never starts it by itself; the menu row does", async () => {
  seatBody = LIVE_SEAT;
  act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
  await mount({ project: "todo-cli" });
  expect(popover()).toBeNull();
  act(() => startInterfaceWalk());
  await settle();
  expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
});

/* ── The entry states: what the menu row says where the tour cannot start ── */

const LAYOUTS = [{ name: "desktop", mobile: false }, { name: "phone", mobile: true }] as const;
const entry = () => document.querySelector<HTMLElement>("[data-walk-entry]");

function watchEvents() {
  const opened: unknown[] = [];
  const drafts: unknown[] = [];
  const onOpen = (event: Event) => opened.push((event as CustomEvent).detail);
  const onDraft = (event: Event) => drafts.push((event as CustomEvent).detail);
  window.addEventListener("llv:open-onboarding", onOpen);
  window.addEventListener(ORCHESTRATOR_DRAFT_EVENT, onDraft);
  return { opened, drafts, stop: () => { window.removeEventListener("llv:open-onboarding", onOpen); window.removeEventListener(ORCHESTRATOR_DRAFT_EVENT, onDraft); } };
}

/** The menu's own button, where the page leaves focus when the entry is left. */
function menuButton(mobile: boolean): HTMLButtonElement {
  const button = document.createElement("button");
  if (mobile) button.setAttribute("data-mobile2-open", "menu");
  else button.setAttribute("data-rail-menu", "");
  document.body.appendChild(button);
  return button;
}

/** Another read of the seat, as the next poll tick or a return to the tab makes it. */
async function readSeatAgain(): Promise<void> {
  document.dispatchEvent(new dom.Event("visibilitychange") as unknown as Event);
  await settle();
}

for (const { name, mobile } of LAYOUTS) {
  test(`${name}: on the Overview the tour says it needs an open project and never opens the guide`, async () => {
    const events = watchEvents();
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: null, mobile });
    act(() => startInterfaceWalk());
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("project");
    expect(entry()?.textContent).toContain("The tour needs an open project.");
    expect(popover()).toBeNull();
    /* The guide's project rows, one for each project. */
    expect(document.querySelectorAll("[data-onboarding-project]")).toHaveLength(2);

    /* Choosing one opens it; the shell then shows it and the tour goes on with its seat. */
    seatBody = LIVE_SEAT;
    click(document.querySelector('[data-onboarding-project="repo-todo-cli"]'));
    expect(selections).toEqual(["repo-todo-cli"]);
    expect(events.drafts).toEqual([]);
    await settle();
    expect(entry()).toBeNull();
    expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
    expect(events.opened).toEqual([]);
    events.stop();
  });

  test(`${name}: with one project the Overview opens it and goes on with the tour`, async () => {
    const events = watchEvents();
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: null, mobile, projects: [PROJECTS[0]!] });
    act(() => startInterfaceWalk());
    await settle();
    expect(document.querySelector("[data-onboarding-project]")).toBeNull();
    const open = document.querySelector<HTMLElement>("[data-walk-entry-open]");
    expect(open?.textContent).toBe("Open todo-cli");
    seatBody = LIVE_SEAT;
    click(open);
    expect(selections).toEqual(["repo-todo-cli"]);
    expect(events.drafts).toEqual([]);
    await settle();
    expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
    expect(events.opened).toEqual([]);
    events.stop();
  });

  test(`${name}: changing the catalog keeps focus in the picker until Escape`, async () => {
    const trigger = menuButton(mobile);
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: null, mobile });
    trigger.focus();
    act(() => startInterfaceWalk());
    const search = document.querySelector<HTMLInputElement>('input[type="search"]');
    expect(search).not.toBeNull();
    expect(document.activeElement).toBe(search);
    await mount({ project: null, mobile, projects: [PROJECTS[0]!] });
    const open = document.querySelector("[data-walk-entry-open]");
    expect(open).not.toBeNull();
    expect(document.activeElement).toBe(open);
    await mount({ project: null, mobile, projects: [] });
    expect(document.activeElement).toBe(document.querySelector("[data-walk-entry-guide]"));
    const close = document.querySelector<HTMLElement>("[data-walk-entry-close]")!;
    close.focus();
    await mount({ project: null, mobile });
    expect(document.activeElement).toBe(close);
    act(() => { close.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(document.activeElement).toBe(trigger);
    expect(entry()).toBeNull();
    expect(selections).toEqual([]);
  });

  for (const result of ["failure", "vacant", "live"] as const) {
    test(`${name}: reopening a formerly live project waits for validation (${result})`, async () => {
      act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
      seatBody = LIVE_SEAT;
      await mount({ project: PROJECTS[0]!.project, mobile });
      act(() => startInterfaceWalk());
      await settle();
      click(document.querySelector("[data-walk-skip]"));
      await mount({ project: null, mobile, projects: [PROJECTS[0]!] });
      act(() => startInterfaceWalk());
      const read = Promise.withResolvers<Response>();
      pendingRead = read.promise;
      click(document.querySelector("[data-walk-entry-open]"));
      await settle();
      expect(popover()).toBeNull();
      expect(entry()).toBeNull();
      read.resolve(result === "failure" ? new Response(null, { status: 503 })
        : Response.json(result === "live" ? LIVE_SEAT : { seat: null, pending: null, exists: false, previous: [] }));
      await settle();
      if (result === "live") {
        expect(popover()?.dataset.walkPopover).toBe("1");
        click(document.querySelector("[data-walk-skip]"));
        await settle();
        expect(popover()).toBeNull();
      } else {
        expect(popover()).toBeNull();
        expect(entry()?.dataset.walkEntry).toBe(result === "failure" ? "unreadable" : "seat");
      }
    });
  }

  for (const exit of ["Escape", "Skip"] as const) {
    test(`${name}: a second menu request at step two cannot restart the walk after ${exit}`, async () => {
      seatBody = LIVE_SEAT;
      act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
      await mount({ project: PROJECTS[0]!.project, mobile });
      act(() => startInterfaceWalk());
      await settle();
      click(document.querySelector("[data-walk-primary]"));
      act(() => startInterfaceWalk());
      await settle();
      expect(popover()?.dataset.walkPopover).toBe("2");
      if (exit === "Skip") click(document.querySelector("[data-walk-skip]"));
      else act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      await settle();
      expect(popover()).toBeNull();
      expect(entry()).toBeNull();
      expect(puts).toEqual([{ walk: "skipped" }]);
    });
  }

  test(`${name}: a retry belongs to one project and an old response cannot finish a newer retry`, async () => {
    const retry = () => document.querySelector<HTMLElement>("[data-walk-entry-retry]")!;
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    seatFails = true;
    await mount({ project: PROJECTS[0]!.project, mobile });
    act(() => startInterfaceWalk());
    await settle();
    const old = Promise.withResolvers<Response>();
    pendingRead = old.promise;
    click(retry());
    expect(retry().getAttribute("aria-busy")).toBe("true");
    await mount({ project: null, mobile });
    pendingRead = null;
    await mount({ project: PROJECTS[1]!.project, mobile });
    act(() => startInterfaceWalk());
    await settle();
    expect(retry().getAttribute("aria-busy")).toBe("false");
    const current = Promise.withResolvers<Response>();
    pendingRead = current.promise;
    click(retry());
    old.resolve(Response.json(LIVE_SEAT));
    await settle();
    expect(retry().getAttribute("aria-busy")).toBe("true");
    expect(popover()).toBeNull();
    current.resolve(Response.json({ ...LIVE_SEAT, seat: { ...LIVE_SEAT.seat, project: PROJECTS[1]!.project } }));
    await settle();
    expect(popover()?.dataset.walkPopover).toBe("1");
  });

  test(`${name}: a project without a live orchestrator says so and Create leads to the create action; the tour starts once it is live`, async () => {
    const events = watchEvents();
    seatBody = { seat: null, pending: null, exists: false, previous: [] };
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    act(() => startInterfaceWalk());
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("seat");
    expect(entry()?.textContent).toContain("The tour shows the orchestrator at work");
    expect(popover()).toBeNull();
    const create = document.querySelector<HTMLElement>("[data-walk-entry-create]");
    expect(create?.textContent).toBe("Create the orchestrator");
    click(create);
    /* The project's own create draft, not a spawn of this component's. */
    expect(events.drafts).toEqual([{ project: "repo-todo-cli", launch: null, create: true }]);
    expect(takePendingSeatOpen("repo-todo-cli")).toBe("tour");
    expect(takePendingSeatOpen("repo-todo-cli")).toBeNull();
    expect(entry()).toBeNull();
    expect(popover()).toBeNull();
    expect(events.opened).toEqual([]);
    /* Nothing starts while the seat is not live. */
    await readSeatAgain();
    expect(popover()).toBeNull();
    seatBody = LIVE_SEAT;
    await readSeatAgain();
    expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
    events.stop();
  });

  test(`${name}: leaving the project cancels the wait for its orchestrator`, async () => {
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    act(() => startInterfaceWalk());
    await settle();
    click(document.querySelector("[data-walk-entry-create]"));
    await mount({ project: null, mobile });
    seatBody = LIVE_SEAT;
    await mount({ project: "repo-todo-cli", mobile });
    expect(popover()).toBeNull();
    expect(entry()).toBeNull();
    act(() => startInterfaceWalk());
    await settle();
    expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
  });

  test(`${name}: a failed seat read says so and Try again reads again and starts the tour on success`, async () => {
    const events = watchEvents();
    seatFails = true;
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    act(() => startInterfaceWalk());
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("unreadable");
    expect(entry()?.textContent).toContain("could not be read");
    const retry = () => document.querySelector<HTMLElement>("[data-walk-entry-retry]");
    expect(retry()?.textContent).toBe("Try again");
    click(retry());
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("unreadable");
    seatFails = false;
    seatBody = LIVE_SEAT;
    click(retry());
    await settle();
    expect(entry()).toBeNull();
    expect(popover()?.getAttribute("data-walk-popover")).toBe("1");
    expect(events.opened).toEqual([]);
    events.stop();
  });

  test(`${name}: closing during a retry ignores a late live answer`, async () => {
    seatFails = true;
    const trigger = menuButton(mobile);
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    act(() => startInterfaceWalk());
    await settle();
    const read = Promise.withResolvers<Response>();
    pendingRead = read.promise;
    click(document.querySelector("[data-walk-entry-retry]"));
    expect(document.querySelector("[data-walk-entry-retry]")?.getAttribute("aria-busy")).toBe("true");
    click(document.querySelector("[data-walk-entry-close]"));
    read.resolve(Response.json(LIVE_SEAT));
    await settle();
    expect(document.activeElement).toBe(trigger);
    expect(entry()).toBeNull();
    expect(popover()).toBeNull();
    expect(puts).toEqual([]);
  });

  test(`${name}: a read that answers without a live seat after Try again moves to the create offer`, async () => {
    seatFails = true;
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    act(() => startInterfaceWalk());
    await settle();
    seatFails = false;
    seatBody = { seat: null, pending: null, exists: false, previous: [] };
    click(document.querySelector("[data-walk-entry-retry]"));
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("seat");
  });

  test(`${name}: a failed poll supersedes a cached vacancy, and dismissal cancels a first-run tour`, async () => {
    act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: false }));
    await mount({ project: "repo-todo-cli", mobile });
    seatFails = true;
    await readSeatAgain();
    act(() => startInterfaceWalk());
    await settle();
    expect(entry()?.getAttribute("data-walk-entry")).toBe("unreadable");
    click(document.querySelector("[data-walk-entry-close]"));
    seatFails = false;
    seatBody = LIVE_SEAT;
    await readSeatAgain();
    expect(popover()).toBeNull();
    expect(puts).toEqual([]);
  });

  for (const state of ["project", "seat", "unreadable"] as const) {
    for (const way of ["Escape", "close"] as const) {
      test(`${name}: ${way} leaves the ${state} entry without starting anything and focus returns to the menu`, async () => {
        const events = watchEvents();
        const trigger = menuButton(mobile);
        if (state === "unreadable") seatFails = true;
        else seatBody = { seat: null, pending: null, exists: false, previous: [] };
        act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
        await mount({ project: state === "project" ? null : "repo-todo-cli", mobile });
        trigger.focus();
        act(() => startInterfaceWalk());
        await settle();
        expect(entry()?.getAttribute("data-walk-entry")).toBe(state);
        /* Focus moved into the dialog. */
        expect(entry()?.contains(document.activeElement)).toBe(true);
        if (way === "Escape") act(() => { document.activeElement?.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
        else click(document.querySelector("[data-walk-entry-close]"));
        await settle();
        expect(entry()).toBeNull();
        expect(popover()).toBeNull();
        expect(document.activeElement).toBe(trigger);
        expect(events.opened).toEqual([]);
        expect(events.drafts).toEqual([]);
        expect(selections).toEqual([]);
        expect(puts).toEqual([]);
        /* Left means left: a seat that turns live afterwards starts nothing. */
        seatFails = false;
        seatBody = LIVE_SEAT;
        await readSeatAgain();
        expect(popover()).toBeNull();
        events.stop();
      });
    }
  }

  test(`${name}: an empty Overview opens the guide only when pressed`, async () => {
    const events = watchEvents();
    act(() => publishOnboarding({ loaded: true, marker: marker("existing"), guideOpen: false }));
    await mount({ project: null, mobile, projects: [] });
    act(() => startInterfaceWalk());
    await settle();
    expect(entry()?.textContent).toContain("The tour needs an open project.");
    expect(events.opened).toEqual([]);
    expect(entry()?.textContent).toContain("No projects are available.");
    expect(document.querySelector("form, [data-onboarding-project], [data-walk-entry-open]")).toBeNull();
    expect(popover()).toBeNull();
    click(document.querySelector("[data-walk-entry-guide]"));
    expect(events.opened).toEqual([{ mode: "guide", step: null }]);
    events.stop();
  });
}

test("three stops, then Give it the first task focuses the seat composer and writes walk: done", async () => {
  const seat = document.createElement("section");
  seat.setAttribute("data-walk-anchor", "seat");
  seat.innerHTML = '<div data-orchestrator-conversation="conv-seat"><form><textarea></textarea></form></div>';
  document.body.appendChild(seat);
  seatBody = LIVE_SEAT;
  act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: false }));
  await mount({ project: "todo-cli" });
  click(document.querySelector("[data-walk-primary]"));
  expect(popover()?.getAttribute("data-walk-popover")).toBe("2");
  expect(popover()?.textContent).toContain("Its work shows up on the board");
  click(document.querySelector("[data-walk-primary]"));
  expect(popover()?.getAttribute("data-walk-popover")).toBe("3");
  expect(popover()?.textContent).toContain("Show this again from the menu: Interface walk.");
  expect(document.querySelector("[data-walk-primary]")?.textContent).toBe("Give it the first task");
  click(document.querySelector("[data-walk-primary]"));
  await settle();
  expect(popover()).toBeNull();
  expect(puts).toEqual([{ walk: "done" }]);
  expect(document.activeElement).toBe(seat.querySelector("textarea"));
});

test("Escape skips from any stop, wherever focus is", async () => {
  seatBody = LIVE_SEAT;
  act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: false }));
  await mount({ project: "todo-cli" });
  click(document.querySelector("[data-walk-primary]"));
  act(() => { document.body.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as unknown as Event); });
  await settle();
  expect(popover()).toBeNull();
  expect(puts).toEqual([{ walk: "skipped" }]);
});

test("the phone's third stop gives the dock the press, which opens the seat's conversation", async () => {
  const dock = document.createElement("button");
  dock.setAttribute("data-walk-anchor", "seat");
  let pressed = 0;
  dock.addEventListener("click", () => { pressed += 1; });
  document.body.appendChild(dock);
  seatBody = LIVE_SEAT;
  act(() => publishOnboarding({ loaded: true, marker: marker("fresh"), guideOpen: false }));
  await mount({ project: "todo-cli", mobile: true });
  expect(popover()?.textContent).toContain("Tap here to write to it");
  click(document.querySelector("[data-walk-primary]"));
  click(document.querySelector("[data-walk-primary]"));
  expect(popover()?.textContent).toContain("a count appears here");
  click(document.querySelector("[data-walk-primary]"));
  await settle();
  expect(pressed).toBe(1);
});

/* ── Placement ─────────────────────────────────────────────────────────── */

const inside = (pop: { left: number; top: number; width: number }, height: number, viewport: { width: number; height: number }) =>
  pop.left >= 0 && pop.top >= 0 && pop.left + pop.width <= viewport.width && pop.top + height <= viewport.height;

test("the spotlight stays in its pane and the popover on screen", () => {
  const viewport = { width: 1280, height: 800 };
  const pane = { left: 248, top: 0, right: 1280, bottom: 800 };
  /* The board frame starts flush with the pane: the 4 px margin is clipped, never drawn over the rail. */
  const board = walkLayout({ anchor: { left: 248, top: 380, right: 1280, bottom: 800 }, pane, viewport, popHeight: 210, phone: false });
  expect(board.hole).toEqual({ left: 248, top: 376, right: 1280, bottom: 800 });
  expect(inside(board.pop, 210, viewport)).toBe(true);
  expect(board.pop.left).toBeGreaterThanOrEqual(pane.left + WALK_EDGE);
  /* No room below, and the board holds it: over the board's lower part, without a pointer (mockup walk-2). */
  expect(board.pop.top).toBe(800 - 210 - WALK_EDGE);
  expect(board.arrow).toBeNull();
  /* A short anchor with no room below: above it, pointing down. */
  const low = walkLayout({ anchor: { left: 400, top: 700, right: 900, bottom: 760 }, pane, viewport, popHeight: 210, phone: false });
  expect(low.pop.top).toBe(696 - WALK_EDGE - 210);
  expect(low.arrow?.edge).toBe("bottom");

  /* The composer: the popover under it, pointing up at it. */
  const composer = walkLayout({ anchor: { left: 278, top: 326, right: 1250, bottom: 376 }, pane, viewport, popHeight: 170, phone: false });
  expect(composer.pop.top).toBe(376 + 4 + WALK_EDGE);
  expect(composer.arrow?.edge).toBe("top");

  /* The island in the corner: right-aligned, under it. */
  const needs = walkLayout({ anchor: { left: 1160, top: 8, right: 1268, bottom: 36 }, pane, viewport, popHeight: 230, phone: false });
  expect(needs.pop.left + needs.pop.width).toBeLessThanOrEqual(1280 - WALK_EDGE);
  expect(inside(needs.pop, 230, viewport)).toBe(true);

  /* The phone: the full width less 12 px on each side, above the dock. */
  const phone = { width: 390, height: 844 };
  const dock = walkLayout({ anchor: { left: 12, top: 780, right: 378, bottom: 824 }, pane: { left: 0, top: 0, right: 390, bottom: 844 }, viewport: phone, popHeight: 190, phone: true });
  expect(dock.pop).toEqual({ left: 12, top: 780 - 4 - WALK_EDGE - 190, width: 366 });
  expect(dock.arrow?.edge).toBe("bottom");

  /* A missing anchor: centred, no spotlight. */
  const missing = walkLayout({ anchor: null, pane, viewport, popHeight: 200, phone: false });
  expect(missing.hole).toBeNull();
  expect(missing.pop).toEqual({ left: 470, top: 300, width: 340 });
});
