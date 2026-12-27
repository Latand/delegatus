import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { Window as HappyWindow } from "happy-dom";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import type { ReactNode } from "react";

import { emptyStore } from "@/components/runtime/runtimeModel";
import { setLocale, translate } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";

/*
 * Folding the board's orchestrator panel (issue #1802).
 *
 * The seat already had a collapsed state; what it did not have was a control an
 * operator could find, and a folded bar worth leaving on screen. So the two
 * things asserted here are the ones the operator asked for: the fold is a
 * labelled button, and folding keeps the seat readable — its state word, the
 * marker for a reply that landed while it was away — WITHOUT throwing away what
 * was half-typed into the composer.
 *
 * The harness follows `../orchestrator/OrchestratorPanel.dom.test.tsx`: the
 * runtime plane and the log tail are stubbed so nothing polls, and the seat is
 * handed its read rather than fetching one.
 */

/* The Previous seats rows print clock times; read them in one zone. */
process.env.TZ = "UTC";

/* A desktop window: under 800px tall the seat store starts every project
   folded, which is not the state these cases are about. */
const dom = new HappyWindow({ url: "http://localhost/", width: 1440, height: 900 });
class TestResizeObserver { observe() {} unobserve() {} disconnect() {} }
Object.assign(globalThis, {
  window: dom,
  document: dom.document,
  navigator: dom.navigator,
  Node: dom.Node,
  HTMLElement: dom.HTMLElement,
  HTMLButtonElement: dom.HTMLButtonElement,
  HTMLSelectElement: dom.HTMLSelectElement,
  HTMLTextAreaElement: dom.HTMLTextAreaElement,
  Event: dom.Event,
  CustomEvent: dom.CustomEvent,
  MouseEvent: dom.MouseEvent,
  sessionStorage: dom.sessionStorage,
  localStorage: dom.localStorage,
  ResizeObserver: TestResizeObserver,
  IntersectionObserver: undefined,
  /* The feed inside the seat schedules its measuring on a frame. */
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (handle: number) => clearTimeout(handle),
});
(dom as unknown as { matchMedia: (q: string) => unknown }).matchMedia = (query: string) => ({
  matches: false, media: query, addEventListener() {}, removeEventListener() {},
});

const actualRuntimeHooks = await import("@/hooks/useRuntime");
const actualLogTail = await import("@/hooks/useLogTail");
mock.module("@/hooks/useRuntime", () => ({
  ...actualRuntimeHooks,
  useRuntimeBusState: () => ({ enabled: false, connection: "off", resyncedAt: null, lastEventAt: null, store: emptyStore() }),
  useRuntime: () => ({ enabled: false, connection: "off", resyncedAt: null, store: emptyStore() }),
  useRuntimeEnabled: () => false,
  useRuntimeSession: () => null,
  useRuntimeSessionForConversation: () => null,
  useRuntimeSessionByArtifact: () => null,
  useRuntimeReceiptsForArtifact: () => [],
  useRuntimeFlow: () => null,
  refreshRuntime: () => Promise.resolve(false),
}));
/* The seat's own conversation as the server describes it on each read. */
let entryFile: FileEntry;
/* The transcript lines the seat's feed reads; empty unless a case writes one. */
let tailLines: string[] = [];
mock.module("@/hooks/useLogTail", () => ({
  ...actualLogTail,
  useLogTail: () => ({
    lines: tailLines, linesStart: 0, size: 0, loading: false, error: null, tickTime: null,
    paused: false, setPaused: () => undefined, clear: () => undefined,
    hasMore: false, loadingOlder: false, loadOlder: async () => 0, prependGen: 0,
  }),
}));

const { KanbanSeat } = await import("./KanbanSeat");
const { SEAT_HEIGHT_VERSION, SEAT_STORAGE_KEY, SEAT_STORAGE_KEY_V1, SEAT_TOP_MIN_WIDTH } = await import("./kanbanSeatStore");
const { popoverLeft } = await import("./kanbanMenus");
const { MobilePreviousSeatsRow, MobilePreviousSeatsScreen } = await import("@/components/orchestrator/PreviousSeats");

const PROJECT = "atlas";
const CONVERSATION = "conversation_orch";
const LAST_REPLY = 1_760_000_100;

const seatFile = {
  path: "/transcripts/orch.jsonl",
  root: "claude-projects",
  name: "orch.jsonl",
  project: PROJECT,
  title: "Orchestrator",
  engine: "claude",
  kind: "session",
  fmt: "claude",
  parent: null,
  mtime: LAST_REPLY,
  size: 12,
  activity: "live",
  proc: "running",
  pid: 4_242,
  conversationId: CONVERSATION,
  model: "opus",
  lastAssistantMessageAt: LAST_REPLY,
  pendingQuestion: null,
  waitingInput: null,
} as FileEntry;

const seatRead = {
  status: {
    seat: {
      project: PROJECT,
      seatEpoch: 2,
      conversationId: CONVERSATION,
      path: seatFile.path,
      mandate: "run it",
      promptVersion: 3,
      predecessorConversationId: null,
      state: "active",
      intent: { clientRequestId: "req-aaaaaaaa", mode: "spawn", launchId: "launch-a", error: null },
      designatedAt: "2026-09-19T10:00:00.000Z",
      activatedAt: "2026-09-19T10:00:01.000Z",
    },
    pending: null,
    exists: true,
    viewerMcpRegistered: true,
  },
  failed: false,
  refresh: async () => undefined,
} as never;

const realFetch = globalThis.fetch;
beforeEach(() => {
  dom.localStorage.clear();
  dom.sessionStorage.clear();
  entryFile = seatFile;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.startsWith("/api/orchestrator/seat/status")) {
      return { ok: true, status: 200, json: async () => ({ project: PROJECT, designated: true, conversationId: CONVERSATION, engine: "claude", model: "opus", accountId: "spare", rotation: null, context: null }) } as Response;
    }
    if (url.startsWith("/api/conversations/entry?")) return Response.json({ file: entryFile, attention: { complete: true } });
    return { ok: true, status: 200, json: async () => ({}), text: async () => "" } as Response;
  }) as typeof fetch;
});

const roots = new Set<Root>();
afterEach(() => {
  for (const root of roots) flushSync(() => root.unmount());
  roots.clear();
  dom.document.body.replaceChildren();
  globalThis.fetch = realFetch;
  tailLines = [];
  setLocale("en");
});

/** An open seat reads its conversation again within six seconds. */
async function nextEntryRead(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 6_100));
  await settle();
}

async function settle(): Promise<void> {
  for (let round = 0; round < 4; round += 1) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function mountSeat(files: readonly FileEntry[] = [seatFile]): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(
    <KanbanSeat project={PROJECT} projectName="Atlas" projectCwd="/repos/atlas" files={files} boardId="board" seatRead={seatRead} />,
  ));
  return host as unknown as HTMLElement;
}

const foldButton = (host: HTMLElement) => host.querySelector("[data-seat-collapse]") as HTMLButtonElement;
const section = (host: HTMLElement) => host.querySelector(`[data-kanban-seat="${PROJECT}"]`) as HTMLElement;
const click = (element: HTMLElement) => flushSync(() => element.dispatchEvent(new dom.MouseEvent("click", { bubbles: true }) as unknown as Event));

test("the fold control is a labelled button, and folding is remembered in this browser", async () => {
  const host = mountSeat();
  await settle();

  const button = foldButton(host);
  /* Findable: the word rides the button, not only its tooltip. */
  expect(button.textContent).toContain(translate("en", "orchPanel.seatFoldWord"));
  expect(button.getAttribute("aria-expanded")).toBe("true");
  expect(section(host).className).not.toContain("folded");

  click(button);
  expect(section(host).getAttribute("data-collapsed")).toBe("1");
  expect(section(host).className).toContain("folded");
  expect(foldButton(host).textContent).toContain(translate("en", "orchPanel.seatUnfoldWord"));
  expect(JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}").collapsed).toEqual({ [PROJECT]: true });

  click(foldButton(host));
  expect(section(host).getAttribute("data-collapsed")).toBe("0");
});

test("the folded bar keeps the seat's state and the marker for a reply that landed while it was away", async () => {
  const host = mountSeat();
  await settle();

  const marker = () => host.querySelector("[data-seat-unread]");
  expect(marker()).toBeNull();

  click(foldButton(host));
  /* The state word survives the fold: the bar still says what the seat is
     doing, which is the whole reason to leave it on screen. */
  const badge = host.querySelector("[data-orchestrator-badge]");
  expect(badge).not.toBeNull();
  expect((badge?.textContent ?? "").trim().length).toBeGreaterThan(0);
  /* Nothing has replied since it was folded. */
  expect(marker()).toBeNull();

  /* A reply lands while the panel is away. */
  entryFile = { ...seatFile, lastAssistantMessageAt: LAST_REPLY + 60, mtime: LAST_REPLY + 60 };
  await nextEntryRead();
  expect(marker()?.textContent).toContain(translate("en", "orchPanel.seatUnreadReply"));

  /* Unfolding reads it, so the marker is gone when it folds again. */
  click(foldButton(host));
  await settle();
  click(foldButton(host));
  expect(marker()).toBeNull();
}, 20_000);

test("a draft typed into the seat's composer survives a fold and an unfold", async () => {
  const host = mountSeat();
  await settle();

  const composer = host.querySelector("textarea") as HTMLTextAreaElement;
  expect(composer).not.toBeNull();
  /* Typed the way this repo's other composer tests type: through the field's
     own React onChange, which is the handler a keystroke reaches. */
  const propsKey = Object.keys(composer).find((key) => key.startsWith("__reactProps$"))!;
  const props = (composer as unknown as Record<string, { onChange(event: unknown): void }>)[propsKey]!;
  flushSync(() => props.onChange({ target: { value: "half a thought" } }));
  expect(composer.value).toBe("half a thought");

  click(foldButton(host));
  click(foldButton(host));
  await settle();

  /* The panel is hidden by CSS while folded and never unmounted, so this is the
     same field with the same characters in it. */
  const after = host.querySelector("textarea") as HTMLTextAreaElement;
  expect(after).toBe(composer);
  expect(after.value).toBe("half a thought");
});

test("a folded seat whose read lands after the first render marks nothing until a reply actually moves", async () => {
  /* Production's path, which the cases above skip: the seat-read cache is empty
     after a reload, so the FIRST render of an already-folded seat has no status
     and no file — and therefore no reply timestamp. Whatever lands next is
     yesterday's reply, already read, and must not light the marker. */
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ collapsed: { [PROJECT]: true } }));
  const pendingRead = { status: null, failed: false, refresh: async () => undefined } as never;

  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  const render = (read: never, files: readonly FileEntry[]) => flushSync(() => root.render(
    <KanbanSeat project={PROJECT} projectName="Atlas" projectCwd="/repos/atlas" files={files} boardId="board" seatRead={read} />,
  ));

  render(pendingRead, [seatFile]);
  await settle();
  const marker = () => (host as unknown as HTMLElement).querySelector("[data-seat-unread]");
  expect(section(host as unknown as HTMLElement).getAttribute("data-collapsed")).toBe("1");
  expect(marker()).toBeNull();

  /* The read answers a turn later; the seat is still folded. */
  render(seatRead, [seatFile]);
  await settle();
  expect(marker()).toBeNull();

  /* Only now does a reply land — that one is unread. */
  entryFile = { ...seatFile, lastAssistantMessageAt: LAST_REPLY + 60, mtime: LAST_REPLY + 60 };
  await nextEntryRead();
  expect(marker()?.textContent).toContain(translate("en", "orchPanel.seatUnreadReply"));
}, 20_000);

/* ── #1841: placement, the collapsed shapes, and Previous seats ─────────── */

test("the seat docks at the side and back, remembered per browser, and each placement has its collapsed shape", async () => {
  const host = mountSeat();
  await settle();
  expect(section(host).getAttribute("data-placement")).toBe("top");
  const dock = () => host.querySelector("[data-seat-placement]") as HTMLButtonElement;
  expect(dock().getAttribute("aria-label")).toBe(translate("en", "orchPanel.dockSide"));

  /* Top, collapsed: the 40 px strip, without the project name or Rotate. */
  expect(foldButton(host).querySelector("svg")?.getAttribute("class")).toContain("lucide-chevron-up");
  click(foldButton(host));
  expect(host.querySelector("[data-seat-head]")?.getAttribute("data-seat-head")).toBe("strip");
  expect(host.querySelector(".seat-title .proj")).toBeNull();
  click(foldButton(host));
  expect(host.querySelector("[data-seat-head]")?.getAttribute("data-seat-head")).toBe("full");

  click(dock());
  expect(section(host).getAttribute("data-placement")).toBe("side");
  expect(section(host).className).toContain("side");
  expect(JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}").placement).toBe("side");
  expect(host.querySelector('[data-seat-grip="width"]')?.getAttribute("aria-orientation")).toBe("vertical");
  expect(dock().getAttribute("aria-label")).toBe(translate("en", "orchPanel.dockTop"));
  /* The fold's arrow points where the panel goes: left, into the rail. */
  expect(foldButton(host).querySelector("svg")?.getAttribute("class")).toContain("lucide-chevron-left");

  /* Side, collapsed: the rail is one button that expands it. */
  click(foldButton(host));
  const rail = host.querySelector("[data-seat-rail]") as HTMLButtonElement;
  expect(rail).not.toBeNull();
  expect(rail.getAttribute("aria-expanded")).toBe("false");
  expect(rail.querySelector("[data-seat-rail-state]")).not.toBeNull();
  expect(host.querySelector("[data-seat-head]")).toBeNull();
  click(rail);
  expect(section(host).getAttribute("data-collapsed")).toBe("0");
  expect(host.querySelector("[data-seat-rail]")).toBeNull();

  click(dock());
  expect(section(host).getAttribute("data-placement")).toBe("top");
});

test("the v1 seat record carries its collapsed flags into v2 once; its old-default height is dropped", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY_V1, JSON.stringify({ height: 300, collapsed: { [PROJECT]: true } }));
  const host = mountSeat();
  await settle();
  expect(section(host).getAttribute("data-collapsed")).toBe("1");
  expect(JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}")).toEqual({ height: null, collapsed: { [PROJECT]: true }, placement: "top", width: null });
});

/* ── #2179: the seat on top is dragged wider or narrower, per project ──── */

const keyOn = (element: HTMLElement, key: string) => flushSync(() => element.dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event));
const stored = () => JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}");

test("the seat on top has a width grip: the arrows store this project's width, a double-click puts the default back", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: null, collapsed: {}, placement: "top", width: null, topWidths: { "other-project": 900 } }));
  const host = mountSeat();
  await settle();
  const grip = host.querySelector('[data-seat-grip="top-width"]') as HTMLElement;
  expect(grip).not.toBeNull();
  expect(grip.getAttribute("role")).toBe("separator");
  expect(grip.getAttribute("aria-orientation")).toBe("vertical");
  expect(grip.getAttribute("tabindex")).toBe("0");
  expect(grip.getAttribute("aria-label")).toBe(translate("en", "kanban.seatResizeWidth"));
  expect(grip.getAttribute("aria-valuemin")).toBe(String(SEAT_TOP_MIN_WIDTH));
  /* Another project's width is not this one's: the default draws. */
  expect(section(host).className).not.toContain("sized");
  expect(section(host).style.getPropertyValue("--seat-top-w")).toBe("");

  /* happy-dom lays nothing out, so the step lands on the minimum. */
  keyOn(grip, "ArrowRight");
  await settle();
  expect(stored().topWidths).toEqual({ "other-project": 900, [PROJECT]: SEAT_TOP_MIN_WIDTH });
  expect(section(host).className).toContain("sized");
  expect(section(host).style.getPropertyValue("--seat-top-w")).toBe(`${SEAT_TOP_MIN_WIDTH}px`);

  flushSync(() => grip.dispatchEvent(new dom.MouseEvent("dblclick", { bubbles: true }) as unknown as Event));
  await settle();
  expect(stored().topWidths).toEqual({ "other-project": 900 });
  expect(section(host).className).not.toContain("sized");

  /* Folded, the strip takes no width and no grip. */
  click(foldButton(host));
  expect(host.querySelector('[data-seat-grip="top-width"]')).toBeNull();
});

test("a width stored for the seat on top draws on the next mount; at the side the width is the project's too", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: null, collapsed: {}, placement: "top", width: 440, topWidths: { [PROJECT]: 1200 }, heightV: SEAT_HEIGHT_VERSION }));
  const top = mountSeat();
  await settle();
  expect(section(top).style.getPropertyValue("--seat-top-w")).toBe("1200px");
  expect(top.querySelector('[data-seat-grip="width"]')).toBeNull();

  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: null, collapsed: {}, placement: "side", width: 440, topWidths: { [PROJECT]: 1200 }, heightV: SEAT_HEIGHT_VERSION }));
  const side = mountSeat();
  await settle();
  /* The width stored for every project is where a project with none of its own starts. */
  expect(section(side).style.getPropertyValue("--seat-w")).toBe("440px");
  expect(side.querySelector('[data-seat-grip="top-width"]')).toBeNull();
  const grip = side.querySelector('[data-seat-grip="width"]') as HTMLElement;
  keyOn(grip, "ArrowRight");
  await settle();
  expect(stored().sideWidths).toEqual({ [PROJECT]: 480 });
  expect(stored().width).toBe(440);
  expect(section(side).style.getPropertyValue("--seat-w")).toBe("480px");
});

test("a height dragged before the taller default is dropped; one dragged since is kept", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 300, collapsed: {}, placement: "top", width: null }));
  const stale = mountSeat();
  await settle();
  expect(section(stale).style.getPropertyValue("--seat-h")).toBe("");
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 420, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  const kept = mountSeat();
  await settle();
  expect(section(kept).style.getPropertyValue("--seat-h")).toBe("420px");
});

test("the height grip announces its floor, the window's stop and the height it sets, and its arrows reach past the window", async () => {
  /* Never dragged: the default, three quarters of the 900 px window; the stop is one and a half windows. */
  const fresh = mountSeat();
  await settle();
  const grip = fresh.querySelector('[data-seat-grip=""]') as HTMLElement;
  expect(grip.getAttribute("aria-valuemin")).toBe("160");
  expect(grip.getAttribute("aria-valuemax")).toBe("1350");
  expect(grip.getAttribute("aria-valuenow")).toBe("675");
  expect(section(fresh).style.getPropertyValue("--seat-h")).toBe("");

  /* A height near the stop steps over the old 75% stop and ends at the new one. */
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 1320, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  const tall = mountSeat();
  await settle();
  const tallGrip = tall.querySelector('[data-seat-grip=""]') as HTMLElement;
  expect(tallGrip.getAttribute("aria-valuenow")).toBe("1320");
  keyOn(tallGrip, "ArrowDown");
  await settle();
  expect(stored().height).toBe(1350);
  expect(section(tall).style.getPropertyValue("--seat-h")).toBe("1350px");
  expect(tallGrip.getAttribute("aria-valuenow")).toBe("1350");
  keyOn(tallGrip, "ArrowDown");
  await settle();
  expect(stored().height).toBe(1350);
  keyOn(tallGrip, "ArrowUp");
  await settle();
  expect(stored().height).toBe(1310);
});

test("a tall height kept from a larger window announces this window's stop and stays stored for when the window grows", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 1300, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  const host = mountSeat();
  await settle();
  const grip = () => host.querySelector('[data-seat-grip=""]') as HTMLElement;
  expect(grip().getAttribute("aria-valuenow")).toBe("1300");
  try {
    flushSync(() => dom.happyDOM.setViewport({ width: 1440, height: 820 }));
    await settle();
    expect(grip().getAttribute("aria-valuemax")).toBe("1230");
    expect(grip().getAttribute("aria-valuenow")).toBe("1230");
    /* The stored height is untouched; the stylesheet draws it at this window's stop. */
    expect(stored().height).toBe(1300);
    expect(section(host).style.getPropertyValue("--seat-h")).toBe("1300px");
  } finally {
    flushSync(() => dom.happyDOM.setViewport({ width: 1440, height: 900 }));
  }
  await settle();
  expect(grip().getAttribute("aria-valuemax")).toBe("1350");
  expect(grip().getAttribute("aria-valuenow")).toBe("1300");
});

test("a height kept from a taller window steps from this window's stop: the first ArrowUp moves the seat", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 1300, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  flushSync(() => dom.happyDOM.setViewport({ width: 1440, height: 820 }));
  try {
    const host = mountSeat();
    await settle();
    const grip = host.querySelector('[data-seat-grip=""]') as HTMLElement;
    expect(grip.getAttribute("aria-valuenow")).toBe("1230");
    keyOn(grip, "ArrowUp");
    await settle();
    expect(stored().height).toBe(1190);
    expect(grip.getAttribute("aria-valuenow")).toBe("1190");
  } finally {
    flushSync(() => dom.happyDOM.setViewport({ width: 1440, height: 900 }));
  }
});

test("a dragged seat's composer may grow it up to the grip's stop; one nobody dragged keeps the default's cap", async () => {
  /* The stylesheet reads --seat-grow-to as the seat's max-height, the room
     `seatGrowth` and `seatComposerBudget` measure (kanbanBoard.css). */
  const fresh = mountSeat();
  await settle();
  expect(section(fresh).style.getPropertyValue("--seat-grow-to")).toBe("");
  flushSync(() => fresh.remove());
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 300, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  const dragged = mountSeat();
  await settle();
  expect(section(dragged).style.getPropertyValue("--seat-h")).toBe("300px");
  expect(section(dragged).style.getPropertyValue("--seat-grow-to")).toBe("var(--seat-stop-h)");
});

test("arrow keys on the grip wait for the seat's own height transition only, once, and stop waiting when the grip loses focus", async () => {
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ height: 1350, collapsed: {}, placement: "top", width: null, heightV: SEAT_HEIGHT_VERSION }));
  const host = mountSeat();
  await settle();
  const seatSection = section(host);
  const grip = host.querySelector('[data-seat-grip=""]') as HTMLElement;
  let scrolled = 0;
  grip.scrollIntoView = () => { scrolled += 1; };
  grip.focus();
  /* At the stop, as under reduced motion, the seat's height never transitions. */
  for (let press = 0; press < 5; press += 1) keyOn(grip, "ArrowDown");
  await settle();
  await settle();
  expect(stored().height).toBe(1350);
  scrolled = 0;
  const transitionEnd = (target: HTMLElement, propertyName: string) => {
    const event = new dom.Event("transitionend", { bubbles: true });
    Object.defineProperty(event, "propertyName", { value: propertyName });
    flushSync(() => target.dispatchEvent(event as unknown as Event));
  };
  /* A transition inside the card, a button's hover, bubbles up and moves nothing. */
  const child = seatSection.querySelector("button") as HTMLElement;
  transitionEnd(child, "background-color");
  transitionEnd(seatSection, "width");
  expect(scrolled).toBe(0);
  /* The seat's own height arriving keeps the grip in view once, not once per press. */
  transitionEnd(seatSection, "height");
  transitionEnd(seatSection, "height");
  expect(scrolled).toBe(1);

  keyOn(grip, "ArrowUp");
  await settle();
  await settle();
  scrolled = 0;
  /* Focus that left and came back without a key: the wait ended with the blur. */
  grip.blur();
  grip.focus();
  transitionEnd(seatSection, "height");
  expect(scrolled).toBe(0);
});

/* `currentTask` is the answer's own account of the live seat's notes task: its
   id, its title and whether it holds notes. Null stands for a seat whose launch
   minted no task at all. */
const CURRENT_TASK = { taskId: "task-current", title: "Current seat", hasNotes: true };
const withPrevious = (previous: unknown[], currentTask: unknown = CURRENT_TASK) => ({
  ...(seatRead as unknown as { status: object }),
  status: { ...(seatRead as unknown as { status: object }).status, previous, currentTask },
}) as never;

const PREVIOUS = [
  { conversationId: "conversation_prev_new", path: null, title: "Manager seat, release week", engine: "claude", heldFrom: "2026-09-18T14:02:00.000Z", heldTo: "2026-09-19T03:10:00.000Z", taskId: "task-new", hasNotes: true },
  { conversationId: "conversation_prev_old", path: null, title: null, engine: "codex", heldFrom: null, heldTo: "2026-09-18T14:02:00.000Z", taskId: "task-old", hasNotes: true },
];
const TASKS = [
  { id: "task-current", project: PROJECT, text: "Current seat", details: "current notes", status: "assigned", assignments: [] },
  { id: "task-new", project: PROJECT, text: "Manager seat, release week", details: "release notes\nline two", status: "assigned", assignments: [] },
  { id: "task-old", project: PROJECT, text: "Old", details: "old notes", status: "done", assignments: [] },
] as never[];

function mountWith(read: never): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(
    <KanbanSeat project={PROJECT} projectName="Atlas" projectCwd="/repos/atlas" files={[seatFile]} tasks={TASKS} boardId="board" seatRead={read} />,
  ));
  return host as unknown as HTMLElement;
}

test("Previous seats: closed by default, counted, newest first under the live seat, one Notes row open at a time", async () => {
  const host = mountWith(withPrevious(PREVIOUS));
  await settle();
  expect(host.querySelector(".lock")).toBeNull();
  const control = host.querySelector("[data-previous-seats]") as HTMLButtonElement;
  expect(control.getAttribute("data-previous-seats")).toBe("2");
  expect(control.getAttribute("aria-label")).toBe(translate("en", "orchPanel.previousSeatsAria", { count: 2 }));
  expect(dom.document.querySelector("[data-previous-seats-popover]")).toBeNull();

  click(control);
  const popover = dom.document.querySelector("[data-previous-seats-popover]") as unknown as HTMLElement;
  expect(popover).not.toBeNull();
  const rows = [...popover.querySelectorAll("[data-seat-row]")].map((row) => row.getAttribute("data-seat-row"));
  expect(rows).toEqual([CONVERSATION, "conversation_prev_new", "conversation_prev_old"]);
  const newest = popover.querySelector('[data-seat-row="conversation_prev_new"]') as HTMLElement;
  expect(newest.querySelector("a")?.getAttribute("href")).toBe("#c=conversation_prev_new");
  expect(newest.textContent).toContain("Manager seat, release week");
  /* A revocation with no recorded start says only when it ended. */
  expect(popover.querySelector('[data-seat-row="conversation_prev_old"]')?.textContent).toContain("until ");
  /* No title on the revocation: the seat task's own title stands in. */
  expect(popover.querySelector('[data-seat-row="conversation_prev_old"]')?.textContent).toContain("Old");
  expect(popover.querySelector('[data-seat-row="conversation_prev_new"]')?.textContent).toContain("18 Sep 14:02 – 19 Sep 03:10 · 13 h");

  click(newest.querySelector("[data-seat-notes-toggle]") as HTMLElement);
  expect(popover.querySelectorAll("[data-seat-notes]").length).toBe(1);
  /* The open row's toggle says so; its chevron turns on that state. */
  expect(newest.querySelector("[data-seat-notes-toggle]")?.getAttribute("aria-expanded")).toBe("true");
  expect(newest.querySelector("[data-seat-notes-toggle] svg")).not.toBeNull();
  expect(newest.querySelector("[data-seat-notes]")?.textContent).toBe("release notes\nline two");
  click(popover.querySelector('[data-seat-row="conversation_prev_old"] [data-seat-notes-toggle]') as HTMLElement);
  expect(popover.querySelectorAll("[data-seat-notes]").length).toBe(1);
  expect(popover.querySelector('[data-seat-row="conversation_prev_old"] [data-seat-notes]')?.textContent).toBe("old notes");

  /* Escape closes it. */
  flushSync(() => (document as Document).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
  expect(dom.document.querySelector("[data-previous-seats-popover]")).toBeNull();
});

test("Previous seats is hidden at zero, and reads Seat notes when only the live seat has notes", async () => {
  const bare = mountWith(withPrevious([], null));
  await settle();
  expect(bare.querySelector("[data-previous-seats]")).toBeNull();
  const notesOnly = mountWith(withPrevious([]));
  await settle();
  const control = notesOnly.querySelector("[data-previous-seats]") as HTMLButtonElement;
  expect(control.textContent).toContain(translate("en", "orchPanel.seatNotesOnly"));
});

/* «A seat with no notes draws no Notes button» — and a page that does not
   carry the seat's task cannot answer that by guessing, so the status read
   answers it: `hasNotes`. */
test("a seat whose task holds no notes draws no Notes control (#1841)", async () => {
  const quiet = { taskId: "task-quiet", title: "Quiet seat", hasNotes: false };
  /* The live seat alone, with a task that has no notes: nothing to open. */
  const alone = mountWith(withPrevious([], quiet));
  await settle();
  expect(alone.querySelector("[data-previous-seats]")).toBeNull();

  /* With previous seats the control is theirs, and the Current row offers no
     notes it does not have. */
  const host = mountWith(withPrevious(PREVIOUS, quiet));
  await settle();
  const control = host.querySelector("[data-previous-seats]") as HTMLButtonElement;
  click(control);
  const popover = dom.document.querySelector("[data-previous-seats-popover]") as unknown as HTMLElement;
  const currentRow = popover.querySelector('[data-seat-row="' + CONVERSATION + '"]') as HTMLElement;
  expect(currentRow.textContent).toContain("Quiet seat");
  expect(currentRow.querySelector("[data-seat-notes-toggle]")).toBeNull();
  /* The retired seats keep theirs. */
  expect(popover.querySelector('[data-seat-row="conversation_prev_new"] [data-seat-notes-toggle]')).not.toBeNull();
  flushSync(() => (document as Document).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
});

test("the popover sits under its control when right-aligning it would cross the panel's left edge", () => {
  /* Side placement at 1440: the panel starts at 248, the control ends at 394. */
  expect(popoverLeft({ left: 300, right: 394 }, 340, 1440, 248)).toBe(300);
  /* Top, expanded: right-aligned, as every other popover. */
  expect(popoverLeft({ left: 900, right: 1040 }, 340, 1440, 248)).toBe(700);
  /* Never past the viewport. */
  expect(popoverLeft({ left: 1300, right: 1330 }, 340, 1440, 1200)).toBe(1092);
  expect(popoverLeft({ left: 20, right: 60 }, 340, 1440)).toBe(8);
});

function mountNode(node: ReactNode): HTMLElement {
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(node));
  return host as unknown as HTMLElement;
}

test("phone: the sheet row reads Seat notes with the live seat alone, and the list carries the live seat first", () => {
  const status = (read: never) => (read as unknown as { status: never }).status;
  /* No previous seats: the live seat's notes are still reachable. */
  const alone = mountNode(<MobilePreviousSeatsRow project="atlas" status={status(withPrevious([]))} onOpen={() => {}} />);
  const row = alone.querySelector("[data-mobile-previous-seats]") as HTMLElement;
  expect(row.getAttribute("data-mobile-previous-seats")).toBe("0");
  expect(row.textContent).toContain(translate("en", "orchPanel.seatNotesOnly"));
  expect(row.querySelector("svg.lucide-chevron-right")).not.toBeNull();
  /* Neither a task for the live seat nor a previous one: no row. */
  expect(mountNode(<MobilePreviousSeatsRow project="atlas" status={status(withPrevious([], null))} onOpen={() => {}} />).querySelector("[data-mobile-previous-seats]")).toBeNull();

  /* A live seat whose task holds no notes: no row on the sheet either, since
     the list would have nothing for it to open. */
  expect(mountNode(<MobilePreviousSeatsRow project="atlas" status={status(withPrevious([], { taskId: "task-quiet", title: "Quiet seat", hasNotes: false }))} onOpen={() => {}} />)
    .querySelector("[data-mobile-previous-seats]")).toBeNull();

  const list = mountNode(<MobilePreviousSeatsScreen project="atlas" status={status(withPrevious(PREVIOUS))} onBack={() => {}} />);
  const rows = [...list.querySelectorAll("[data-seat-row]")].map((node) => [node.getAttribute("data-seat-row"), node.getAttribute("data-seat-current")]);
  expect(rows).toEqual([[CONVERSATION, "1"], ["conversation_prev_new", "0"], ["conversation_prev_old", "0"]]);
  /* The phone carries no task list, so the live seat is named by the answer
     rather than falling back to «Untitled» beside named previous seats. */
  const currentRow = list.querySelector('[data-seat-row="' + CONVERSATION + '"]') as HTMLElement;
  expect(currentRow.textContent).toContain("Current seat");
  expect(currentRow.textContent).not.toContain(translate("en", "orchPanel.seatUntitled"));
  expect(currentRow.querySelector("[data-seat-notes-toggle]")).not.toBeNull();
  /* Back names the sheet it returns to. */
  expect(list.querySelector("[data-mobile-previous-back]")?.textContent?.trim()).toBe(translate("en", "orchPanel.title"));

  /* And a retired seat with no notes draws no button on the phone either. */
  const quietPrevious = mountNode(<MobilePreviousSeatsScreen project="atlas" status={status(withPrevious([{ ...PREVIOUS[0], hasNotes: false }]))} onBack={() => {}} />);
  expect(quietPrevious.querySelector('[data-seat-row="conversation_prev_new"] [data-seat-notes-toggle]')).toBeNull();
});

test("a request for the tick panel unfolds a folded seat, and the chip that mounts with its header opens it", async () => {
  /* The tick notice on the board asks for this project's panel. The chip lives
     in the seat's header, which a folded seat does not draw, so the seat
     unfolds first and the chip answers the request it finds waiting. */
  const { requestSeatTickPanel, resetPendingSeatTickPanel } = await import("@/components/orchestrator/openSeatTick");
  resetPendingSeatTickPanel();
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ collapsed: { [PROJECT]: true } }));
  const host = mountSeat();
  await settle();
  expect(section(host).getAttribute("data-collapsed")).toBe("1");
  expect(host.querySelector("[data-seat-tick-chip]")).toBeNull();

  flushSync(() => requestSeatTickPanel(PROJECT));
  await settle();
  expect(section(host).getAttribute("data-collapsed")).toBe("0");
  expect(host.querySelector("[data-seat-tick-chip]")).not.toBeNull();
  expect(dom.document.querySelector("[data-seat-tick-popover]")).not.toBeNull();
  /* The fold is the operator's stored choice and the request changed it. */
  expect(JSON.parse(dom.localStorage.getItem(SEAT_STORAGE_KEY) ?? "{}").collapsed).toEqual({ [PROJECT]: false });
});

test("a request for another project's tick panel leaves this seat folded", async () => {
  const { requestSeatTickPanel, resetPendingSeatTickPanel } = await import("@/components/orchestrator/openSeatTick");
  resetPendingSeatTickPanel();
  dom.localStorage.setItem(SEAT_STORAGE_KEY, JSON.stringify({ collapsed: { [PROJECT]: true } }));
  const host = mountSeat();
  await settle();
  flushSync(() => requestSeatTickPanel("another-project"));
  await settle();
  expect(section(host).getAttribute("data-collapsed")).toBe("1");
  expect(dom.document.querySelector("[data-seat-tick-popover]")).toBeNull();
});

/* ── #3029: the strip that returns the page to the seat ─────────────────── */

type ObserverCallback = (entries: Array<{ isIntersecting: boolean; boundingClientRect: { top: number }; rootBounds: { top: number } | null }>) => void;

/** Puts a stub IntersectionObserver in place and returns what the seat asked it to watch. */
function stubObserver() {
  const watched: Array<{ options: IntersectionObserverInit | undefined; target: Element | null; report: ObserverCallback; disconnected: boolean }> = [];
  class StubObserver {
    entry = { options: undefined as IntersectionObserverInit | undefined, target: null as Element | null, report: (() => undefined) as ObserverCallback, disconnected: false };
    constructor(callback: ObserverCallback, options?: IntersectionObserverInit) {
      this.entry.options = options;
      this.entry.report = callback;
      watched.push(this.entry);
    }
    observe(target: Element) { this.entry.target = target; }
    unobserve() {}
    disconnect() { this.entry.disconnected = true; }
  }
  (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = StubObserver;
  return watched;
}

const returnStrip = (host: HTMLElement) => host.querySelector("[data-seat-return]") as HTMLElement | null;
const returnButton = (host: HTMLElement) => returnStrip(host)?.querySelector("button") as HTMLButtonElement;

test("the return strip is the first node of the seat on top, hidden until the seat's head leaves the page", async () => {
  const host = mountSeat();
  await settle();

  /* The first child of the page: sticky inside it, ahead of the skip link and the seat. */
  expect(host.firstElementChild).toBe(returnStrip(host));
  expect(returnStrip(host)?.hasAttribute("data-shown")).toBe(false);
  expect(returnButton(host).getAttribute("aria-label")).toBe(translate("en", "orchPanel.seatReturnAria"));
  expect(returnStrip(host)?.textContent).toContain(translate("en", "orchPanel.seatReturn"));
  expect(returnStrip(host)?.textContent).toContain(translate("en", "orchPanel.seatReturnHint"));
});

test("the return strip is labelled in uk", async () => {
  setLocale("uk");
  const host = mountSeat();
  await settle();
  expect(returnButton(host).getAttribute("aria-label")).toBe("Прокрутити до чату оркестратора");
  expect(returnStrip(host)?.textContent).toBe("До оркестраторагортайте тут або натисніть");
});

test("the return strip shows while the head sits above the strip and hides when it comes back", async () => {
  const watched = stubObserver();
  try {
    const host = mountSeat();
    await settle();
    /* The seat's own observer is the one watching its head; the feed inside it runs others. */
    const mine = watched.filter((entry) => entry.target === host.querySelector("[data-seat-head]"));
    expect(mine).toHaveLength(1);
    const watch = mine[0]!;
    expect(watch.options?.root).toBe(section(host).parentElement as unknown as Element);
    expect(watch.options?.rootMargin).toBe("-32px 0px 0px 0px");

    flushSync(() => watch.report([{ isIntersecting: false, boundingClientRect: { top: -400 }, rootBounds: { top: 0 } }]));
    expect(returnStrip(host)?.hasAttribute("data-shown")).toBe(true);

    /* The head back in view. */
    flushSync(() => watch.report([{ isIntersecting: true, boundingClientRect: { top: 10 }, rootBounds: { top: 0 } }]));
    expect(returnStrip(host)?.hasAttribute("data-shown")).toBe(false);

    /* Out of the root because it is below the strip, not above it (a page shorter than the seat): no strip. */
    flushSync(() => watch.report([{ isIntersecting: false, boundingClientRect: { top: 900 }, rootBounds: { top: 0 } }]));
    expect(returnStrip(host)?.hasAttribute("data-shown")).toBe(false);
  } finally {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = undefined;
  }
});

test("a click scrolls the page to its top and puts the cursor in the composer without scrolling again", async () => {
  const host = mountSeat();
  await settle();
  const page = section(host).parentElement as unknown as HTMLElement & { scrollTo: (options: ScrollToOptions) => void };
  const scrolls: ScrollToOptions[] = [];
  page.scrollTo = ((options: ScrollToOptions) => { scrolls.push(options); }) as typeof page.scrollTo;
  const composer = host.querySelector("[data-orchestrator-conversation] textarea") as HTMLTextAreaElement;
  const focused: Array<FocusOptions | undefined> = [];
  const realFocus = composer.focus.bind(composer);
  composer.focus = (options?: FocusOptions) => { focused.push(options); realFocus(options); };

  click(returnButton(host));

  expect(scrolls).toEqual([{ top: 0, behavior: "smooth" }]);
  expect(focused).toEqual([{ preventScroll: true }]);
  expect(dom.document.activeElement as unknown as HTMLElement).toBe(composer);
  /* Returning never changes the folded state. */
  expect(section(host).getAttribute("data-collapsed")).toBe("0");
});

test("a strip that holds focus when it hides hands focus to the composer instead of dropping it to the body", async () => {
  const watched = stubObserver();
  try {
    const host = mountSeat();
    await settle();
    const watch = watched.find((entry) => entry.target === host.querySelector("[data-seat-head]"))!;
    flushSync(() => watch.report([{ isIntersecting: false, boundingClientRect: { top: -400 }, rootBounds: { top: 0 } }]));
    returnButton(host).focus();
    expect(dom.document.activeElement as unknown as HTMLElement).toBe(returnButton(host));

    /* The page was scrolled up by the wheel: the head is back and the strip hides. */
    flushSync(() => watch.report([{ isIntersecting: true, boundingClientRect: { top: 10 }, rootBounds: { top: 0 } }]));
    expect(returnStrip(host)?.hasAttribute("data-shown")).toBe(false);
    expect(dom.document.activeElement as unknown as HTMLElement).toBe(host.querySelector("[data-orchestrator-conversation] textarea") as HTMLElement);
  } finally {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = undefined;
  }
});

test("a strip that hides while focus is elsewhere leaves focus where it was", async () => {
  const watched = stubObserver();
  try {
    const host = mountSeat();
    await settle();
    const watch = watched.find((entry) => entry.target === host.querySelector("[data-seat-head]"))!;
    flushSync(() => watch.report([{ isIntersecting: false, boundingClientRect: { top: -400 }, rootBounds: { top: 0 } }]));
    const fold = foldButton(host);
    fold.focus();
    flushSync(() => watch.report([{ isIntersecting: true, boundingClientRect: { top: 10 }, rootBounds: { top: 0 } }]));
    expect(dom.document.activeElement as unknown as HTMLElement).toBe(fold);
  } finally {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = undefined;
  }
});

test("the return strip is absent while the seat is folded or docked at the side, and the fold still works", async () => {
  const host = mountSeat();
  await settle();
  expect(returnStrip(host)).not.toBeNull();

  click(foldButton(host));
  expect(returnStrip(host)).toBeNull();
  click(foldButton(host));
  expect(returnStrip(host)).not.toBeNull();
  expect(section(host).getAttribute("data-collapsed")).toBe("0");

  click(host.querySelector("[data-seat-placement]") as HTMLElement);
  expect(section(host).getAttribute("data-placement")).toBe("side");
  expect(returnStrip(host)).toBeNull();
});

/* ── Slice 14a: the words on Legatus's own seat ──────────────────────────── */

const LEGATUS = "legatus:install-1";
/** Everything a person reads or hears from the page: text, accessible names, tooltips and placeholders. */
const spoken = () => {
  const body = dom.document.body as unknown as HTMLElement;
  const named = [...body.querySelectorAll("[aria-label],[title],[placeholder]")]
    .flatMap((node) => ["aria-label", "title", "placeholder"].map((name) => node.getAttribute(name) ?? ""));
  return [body.textContent ?? "", ...named].join("\n");
};
const ORCHESTRATOR_WORD = /orchestrator|оркестр/i;

function mountRotated(project: string, projectName: string): HTMLElement {
  const file = { ...seatFile, project, proc: "done", pid: null, activity: "idle", title: "Watch every seat" } as unknown as FileEntry;
  entryFile = file;
  const rotated = withPrevious([{ ...PREVIOUS[0], title: null, taskId: null, hasNotes: false }], null) as unknown as { status: { seat: object } };
  const read = { ...(seatRead as unknown as object), status: { ...rotated.status, seat: { ...rotated.status.seat, project, predecessorConversationId: "conversation_prev_new" } } } as never;
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  const root = createRoot(host as unknown as HTMLElement);
  roots.add(root);
  flushSync(() => root.render(<KanbanSeat project={project} projectName={projectName} files={[file]} boardId="board" seatRead={read} />));
  return host as unknown as HTMLElement;
}

for (const locale of ["en", "uk"] as const) {
  test(`a rotated, finished Legatus seat says Legatus in its header, its previous seats and its feed (${locale})`, async () => {
    setLocale(locale);
    tailLines = [JSON.stringify({ type: "assistant", timestamp: "2026-09-19T10:05:00.000Z", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } })];
    const name = translate(locale, "legatus.title");
    const host = mountRotated(LEGATUS, name);
    await settle();
    const control = host.querySelector("[data-previous-seats]") as HTMLButtonElement;
    expect(control.querySelector(".word")!.textContent).toBe(locale === "uk" ? "Попередні легати" : "Previous Legatus seats");
    expect(control.getAttribute("aria-label")).toBe(locale === "uk" ? "Попередні легати: 1" : "Previous Legatus seats, 1");
    expect(host.textContent).toContain(translate(locale, "legatus.form.orchPanel.resumable"));
    expect(host.querySelector('[data-orchestrator-conversation] [data-role-avatar]')!.getAttribute("data-role-avatar")).toBe("legatus");
    click(control);
    const popover = dom.document.querySelector("[data-previous-seats-popover]") as unknown as HTMLElement;
    expect(popover.querySelector('[data-seat-row="conversation_prev_new"] .title')!.textContent).toBe(locale === "uk" ? "Легат" : "Legatus seat");
    expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
    flushSync(() => (document as Document).dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Escape", bubbles: true }) as unknown as Event));
    /* The side rail draws the holder's own mark, and the replacement draft names it. */
    click(host.querySelector("[data-seat-placement]") as HTMLElement);
    click(host.querySelector("[data-seat-collapse]") as HTMLElement);
    expect(host.querySelector("[data-seat-rail] [data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
    expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
    click(host.querySelector("[data-seat-rail]") as HTMLElement);
    click(host.querySelector("[data-orchestrator-rotate]") as HTMLElement);
    await settle();
    expect(host.querySelector('[data-orchestrator-draft="rotate"] h2')!.textContent).toBe(translate(locale, "legatus.form.orchPanel.rotateHeading"));
    expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
  });

  test(`a rotated project seat keeps the orchestrator's words and headset (${locale})`, async () => {
    setLocale(locale);
    tailLines = [JSON.stringify({ type: "assistant", timestamp: "2026-09-19T10:05:00.000Z", uuid: "a1", message: { role: "assistant", content: [{ type: "text", text: "Done." }] } })];
    const host = mountRotated(PROJECT, "Atlas");
    await settle();
    const control = host.querySelector("[data-previous-seats]") as HTMLButtonElement;
    expect(control.querySelector(".word")!.textContent).toBe(translate(locale, "orchPanel.previousSeats"));
    expect(host.textContent).toContain(translate(locale, "orchPanel.resumable"));
    expect(host.querySelector('[data-orchestrator-conversation] [data-role-avatar]')!.getAttribute("data-role-avatar")).toBe("orchestrator");
    click(control);
    const popover = dom.document.querySelector("[data-previous-seats-popover]") as unknown as HTMLElement;
    expect(popover.querySelector('[data-seat-row="conversation_prev_new"] .title')!.textContent).toBe(translate(locale, "orchPanel.seatUntitled"));
    expect(host.querySelector("[data-orchestrator-panel]")!.getAttribute("aria-label")).toBe(translate(locale, "orchPanel.regionAria", { project: "Atlas" }));
  });

  test(`the phone's previous-seats list of a Legatus seat names Legatus (${locale})`, () => {
    setLocale(locale);
    const status = (withPrevious([{ ...PREVIOUS[0], title: null, taskId: null, hasNotes: false }], null) as unknown as { status: { seat: object } }).status;
    const legatus = { ...status, seat: { ...status.seat, project: LEGATUS } } as never;
    const list = mountNode(<MobilePreviousSeatsScreen project={LEGATUS} status={legatus} onBack={() => {}} />);
    expect(list.querySelector("[data-mobile-previous-back]")!.textContent!.trim()).toBe(translate(locale, "legatus.title"));
    expect(list.textContent).toContain(locale === "uk" ? "Попередні легати" : "Previous Legatus seats");
    const row = mountNode(<MobilePreviousSeatsRow project={LEGATUS} status={legatus} onOpen={() => {}} />);
    expect(row.querySelector("[data-mobile-previous-seats]")!.getAttribute("aria-label")).toBe(locale === "uk" ? "Попередні легати: 1" : "Previous Legatus seats, 1");
    expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
  });
}

test("the retired seat's banner and the feed's seat speaker follow whose seat it was", async () => {
  const { RetiredOrchestratorBanner } = await import("@/components/orchestrator/RetiredOrchestratorBanner");
  const { SeatSpeakerLine } = await import("@/components/conversation/DeputyBlock");
  const { ConversationRoleScope } = await import("@/components/brand/RoleAvatar");
  const retirement = { successorConversationId: "conversation_next", pending: false };
  const legatus = mountNode(<><RetiredOrchestratorBanner project={LEGATUS} retirement={retirement} /><ConversationRoleScope value="legatus"><SeatSpeakerLine ask={null} /></ConversationRoleScope></>);
  expect(legatus.textContent).toContain("Previous Legatus");
  expect(legatus.textContent).toContain("Open current Legatus");
  expect(legatus.querySelector("[data-seat-speaker-name]")!.textContent).toBe("Legatus");
  expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
  const project = mountNode(<><RetiredOrchestratorBanner project={PROJECT} retirement={retirement} /><ConversationRoleScope value="orchestrator"><SeatSpeakerLine ask={null} /></ConversationRoleScope></>);
  expect(project.textContent).toContain(translate("en", "retiredOrchestrator.title"));
  expect(project.querySelector("[data-seat-speaker-name]")!.textContent).toBe(translate("en", "roleCopy.orchestrator.name"));
});

for (const locale of ["en", "uk"] as const) {
  test(`the project bar's seat toggle carries the holder's name (${locale})`, async () => {
    const { BarPanelToggles } = await import("@/components/ProjectBar");
    setLocale(locale);
    const toggle = { open: false, onToggle: () => {} };
    const legatus = mountNode(<BarPanelToggles project={LEGATUS} orchestrator={toggle} />).querySelector("[data-orchestrator-toggle]")!;
    expect(legatus.textContent).toBe(translate(locale, "legatus.title"));
    expect(legatus.getAttribute("aria-label")).toBe(locale === "uk" ? "Панель Легата" : "Legatus panel");
    const project = mountNode(<BarPanelToggles project={PROJECT} orchestrator={toggle} />).querySelector("[data-orchestrator-toggle]")!;
    expect(project.textContent).toBe(translate(locale, "orchPanel.title"));
    expect(project.getAttribute("aria-label")).toBe(translate(locale, "orchPanel.toggleAria"));
  });
}

for (const locale of ["en", "uk"] as const) {
  test(`the phone board of Legatus's project says Legatus in its footer and draws its helmet (${locale})`, async () => {
    const { MobileBoardDock } = await import("@/components/mobile/MobileBoard");
    setLocale(locale);
    const legatus = mountNode(<MobileBoardDock project={LEGATUS} onTell={() => {}} />);
    expect(legatus.querySelector("[data-mobile2-board-dock]")!.getAttribute("aria-label")).toBe(locale === "uk" ? "Скажіть Легатові, що треба зробити" : "Tell Legatus what should get done");
    expect(legatus.querySelector("img[data-role-avatar]")!.getAttribute("data-role-avatar")).toBe("legatus");
    expect(spoken()).not.toMatch(ORCHESTRATOR_WORD);
    const project = mountNode(<MobileBoardDock project={PROJECT} onTell={() => {}} />);
    expect(project.querySelector("[data-mobile2-board-dock]")!.getAttribute("aria-label")).toBe(translate(locale, "mobile2.board.tellOrchestratorLabel"));
    expect(project.querySelector("img[data-role-avatar]")).toBeNull();
  });
}
