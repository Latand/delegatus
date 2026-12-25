import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

import { MAX_PHONE_OPEN_MS, validatePhoneOpen } from "@/lib/view/phoneOpen";

const dom = new Window({ url: "http://localhost/" });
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
const { noteBoardRows, notePhoneBoard, PHONE_OPEN_PATH, watchPhoneOpen } = await import("./phoneOpen");

const open = (url = "/") => { dom.happyDOM.setURL(`http://localhost${url}`); watchPhoneOpen(); };
const board = (cards: number) => {
  const root = dom.document.createElement("div");
  root.innerHTML = '<span data-phone-card-title="">Buy oat milk</span>'.repeat(cards);
  return root as unknown as HTMLElement;
};
const paint = () => { for (const work of frames.splice(0)) work(); };

beforeEach(() => { frames = []; sent = []; at = 1_234.6; visibility = "visible"; open(); });
afterEach(() => { visibility = "visible"; });
afterAll(() => {
  for (const [key, held] of Object.entries(before)) if (held) Object.defineProperty(G, key, held); else delete G[key];
  dom.close();
});

test("the first card is reported once, with the source of the rows on the screen and the time of its frame", () => {
  notePhoneBoard(null);
  notePhoneBoard(board(0));
  expect(frames).toHaveLength(0);
  notePhoneBoard(board(2));
  noteBoardRows(true);
  at = 2_000.4;
  paint();
  notePhoneBoard(board(3));
  paint();
  expect(sent.map((request) => request.url)).toEqual([PHONE_OPEN_PATH]);
  // The server's own reader accepts what the browser writes.
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body))).toEqual({ schemaVersion: 1, saved: true, ms: 2_000, hidden: false });
  expect(sent[0]!.body).not.toContain("milk");
});

test("rows from the server say so, and a very long open stays inside the server's limit", () => {
  noteBoardRows(true);
  noteBoardRows(false);
  notePhoneBoard(board(1));
  at = MAX_PHONE_OPEN_MS * 2;
  paint();
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body))).toEqual({ schemaVersion: 1, saved: false, ms: MAX_PHONE_OPEN_MS, hidden: false });
});

test("a page that was in the background says so", () => {
  visibility = "hidden";
  dom.document.dispatchEvent(new dom.Event("visibilitychange"));
  visibility = "visible";
  dom.document.dispatchEvent(new dom.Event("visibilitychange"));
  notePhoneBoard(board(1));
  paint();
  expect(validatePhoneOpen(JSON.parse(sent[0]!.body)).hidden).toBe(true);
});

test("only an address that opens a board counts", () => {
  for (const [url, counts] of [["/", true], ["/#p=atlas", true], ["/#c=conversation_1", false], ["/#task=1", false], ["/#p=atlas&f=/x.jsonl", false], ["/activity", false]] as const) {
    sent = [];
    open(url);
    notePhoneBoard(board(1));
    paint();
    expect([url, sent.length]).toEqual([url, counts ? 1 : 0]);
  }
});
