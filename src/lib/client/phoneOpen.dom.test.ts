import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { MAX_PHONE_OPEN_MS, validatePhoneOpen } from "@/lib/view/phoneOpen";

const dom = new Window({ url: "http://localhost/", width: 390, height: 844 });
let visibility = "visible";
Object.defineProperty(dom.document, "visibilityState", { configurable: true, get: () => visibility });
let frames: Array<() => void> = [];
let sent: Array<{ url: string; body: string }> = [];
let at = 0;
const replaced = {
  window: dom, document: dom.document, location: dom.location,
  requestAnimationFrame: (work: () => void) => { frames.push(work); return 0; },
  fetch: async (url: string, init: RequestInit) => { sent.push({ url, body: String(init.body) }); return new Response("{}"); },
  performance: { now: () => at },
};
const G = globalThis as unknown as Record<string, unknown>;
const before = Object.fromEntries(Object.keys(replaced).map((key) => [key, Object.getOwnPropertyDescriptor(G, key)]));
for (const [key, value] of Object.entries(replaced)) Object.defineProperty(G, key, { configurable: true, writable: true, value });
const { notePhoneBoard, PHONE_OPEN_PATH, watchPhoneOpen } = await import("./phoneOpen");

const open = (url = "/") => { dom.happyDOM.setURL(`http://localhost${url}`); watchPhoneOpen(); };
const COLUMNS = ["inbox", "assigned", "blocked", "done"];
const SCREEN = { width: 390, height: 844 };
type Board = HTMLElement & { show: (active: string) => void };
/** A phone's board as `MobileKanban` draws it: every column side by side, the
    open one on the screen. `cards` says where each column's titles stand. */
const board = (cards: Record<string, number[]>, { active = "inbox", saved = false } = {}): Board => {
  const page = dom.document.createElement("div");
  if (saved) page.setAttribute("data-saved-board", "");
  const root = dom.document.createElement("div") as unknown as Board;
  const box = (element: Element, make: () => { left: number; top: number; width: number; height: number }) => {
    element.getBoundingClientRect = () => {
      const { left, top, width, height } = element.isConnected && root.getAttribute("data-phone-kanban-active") !== "timeline" ? make() : { left: 0, top: 0, width: 0, height: 0 };
      return { left, top, width, height, right: left + width, bottom: top + height, x: left, y: top } as DOMRect;
    };
  };
  root.innerHTML = COLUMNS.map((status) => `<section data-phone-kanban-column="${status}">${(cards[status] ?? []).map(() => '<span data-phone-card-title="">Buy oat milk</span>').join("")}</section>`).join("");
  for (const [index, status] of COLUMNS.entries()) {
    const left = () => (index - COLUMNS.indexOf(root.getAttribute("data-phone-kanban-active")!)) * SCREEN.width;
    const column = root.querySelector(`[data-phone-kanban-column="${status}"]`)!;
    box(column, () => ({ left: left(), top: 100, width: SCREEN.width, height: SCREEN.height - 100 }));
    column.querySelectorAll("[data-phone-card-title]").forEach((title, place) => box(title, () => ({ left: left() + 12, top: cards[status]![place]!, width: 300, height: 20 })));
  }
  root.show = (status) => root.setAttribute("data-phone-kanban-active", status);
  root.show(active);
  page.append(root as unknown as InstanceType<typeof dom.Node>);
  dom.document.body.append(page);
  return root;
};
/** What stands on the screen gives way to another board. */
const replace = (old: Board, next: Board) => { old.parentElement!.remove(); return next; };
const paint = () => { for (const work of frames.splice(0)) work(); };

beforeEach(() => { paint(); dom.document.body.replaceChildren(); frames = []; sent = []; at = 1_234.6; visibility = "visible"; open(); });
afterEach(() => { visibility = "visible"; });
afterAll(() => {
  for (const [key, held] of Object.entries(before)) if (held) Object.defineProperty(G, key, held); else delete G[key];
  dom.close();
});

test("the first card is reported once, with the source of its rows and the time of its frame", () => {
  notePhoneBoard(null);
  notePhoneBoard(board({}));
  expect(frames).toHaveLength(0);
  const shown = board({ inbox: [120, 160] }, { saved: true });
  notePhoneBoard(shown);
  notePhoneBoard(shown);
  expect(frames).toHaveLength(1);
  at = 2_000.4;
  paint();
  notePhoneBoard(shown);
  expect(frames).toHaveLength(0);
  expect(sent.map((request) => request.url)).toEqual([PHONE_OPEN_PATH]);
  // The server's own reader accepts what the browser writes.
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body))).toEqual({ schemaVersion: 1, saved: true, ms: 2_000, hidden: false });
  expect(sent[0]!.body).not.toContain("milk");
});

test("rows from the server say so, and a very long open stays inside the server's limit", () => {
  // Saved rows standing elsewhere on the page are not the rows of this card.
  board({}, { saved: true });
  notePhoneBoard(board({ inbox: [120] }));
  at = MAX_PHONE_OPEN_MS * 2;
  paint();
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body))).toEqual({ schemaVersion: 1, saved: false, ms: MAX_PHONE_OPEN_MS, hidden: false });
});

test.each([
  ["in a column beside the open one", { done: [120] }, "assigned"],
  ["behind the timeline", { inbox: [120] }, "timeline"],
  ["under the fold of the open column", { inbox: [900] }, "inbox"],
  ["scrolled above the open column", { inbox: [40] }, "inbox"],
] as Array<[string, Record<string, number[]>, string]>)("a card %s is not the first one seen, and leaves the report to the one that is", (_name, cards, active) => {
  const hiding = board(cards, { active, saved: true });
  notePhoneBoard(hiding);
  paint();
  expect(sent).toEqual([]);
  at = 5_000;
  notePhoneBoard(replace(hiding, board({ inbox: [120] })));
  paint();
  expect(sent.map((request) => JSON.parse(request.body))).toEqual([{ schemaVersion: 1, saved: false, ms: 5_000, hidden: false }]);
});

test("the column that opens later has its card reported", () => {
  const shown = board({ done: [120] }, { active: "assigned" });
  notePhoneBoard(shown);
  paint();
  shown.show("done");
  notePhoneBoard(shown);
  paint();
  expect(sent).toHaveLength(1);
});

test("a board taken down before its frame reports nothing, and one put in its place reports its own rows", () => {
  const first = board({ inbox: [120] }, { saved: true });
  notePhoneBoard(first);
  first.parentElement!.remove();
  paint();
  expect(sent).toEqual([]);

  const second = board({ inbox: [120] }, { saved: true });
  notePhoneBoard(second);
  notePhoneBoard(replace(second, board({ inbox: [120] })));
  paint();
  expect(sent.map((request) => (JSON.parse(request.body) as { saved: boolean }).saved)).toEqual([false]);
});

test("a page that was in the background says so", () => {
  visibility = "hidden";
  dom.document.dispatchEvent(new dom.Event("visibilitychange"));
  visibility = "visible";
  dom.document.dispatchEvent(new dom.Event("visibilitychange"));
  notePhoneBoard(board({ inbox: [120] }));
  paint();
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body)).hidden).toBe(true);
});

test("only an address that opens a board counts", () => {
  for (const [url, counts] of [["/", true], ["/#p=atlas", true], ["/#c=conversation_1", false], ["/#task=1", false], ["/#p=atlas&f=/x.jsonl", false], ["/activity", false]] as const) {
    sent = [];
    open(url);
    notePhoneBoard(board({ inbox: [120] }));
    paint();
    expect([url, sent.length]).toEqual([url, counts ? 1 : 0]);
  }
});

test("the first visible track counts on a board without a column pager", () => {
  const root = board({ assigned: [120] }, { active: "assigned" });
  const list = root.querySelector("[data-phone-kanban-column=assigned]")!;
  list.removeAttribute("data-phone-kanban-column");
  list.setAttribute("data-board", "");
  root.setAttribute("data-tracks", "");
  notePhoneBoard(root);
  paint();
  expect(sent.map(request => request.url)).toEqual([PHONE_OPEN_PATH]);
});
