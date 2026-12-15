import { afterAll, beforeEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const dom = new Window({ url: "http://localhost/", width: 1440, height: 900 });
Object.assign(globalThis, {
  window: dom, document: dom.document, Node: dom.Node, NodeFilter: dom.NodeFilter, HTMLElement: dom.HTMLElement,
  getComputedStyle: dom.getComputedStyle.bind(dom), innerWidth: 1440, innerHeight: 900,
});

const { windowTextScanner } = await import("./spendPopoverPlacement");

/* happy-dom lays nothing out: every element and every text stands at one box inside the window, so a read reports each node it scanned. */
const BOX = { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20, x: 10, y: 10 };
const elementRect = dom.Element.prototype.getBoundingClientRect;
const rangeRects = dom.Range.prototype.getClientRects;
dom.Element.prototype.getBoundingClientRect = function () { return BOX as never; };
dom.Range.prototype.getClientRects = function () { return [BOX] as never; };
afterAll(() => {
  dom.Element.prototype.getBoundingClientRect = elementRect;
  dom.Range.prototype.getClientRects = rangeRects;
});

/** A board with a tab row, a column header and `cards` cards, each with a title, a line of text and a button. */
function board(cards: number) {
  const body = document.body;
  body.innerHTML = "";
  const tabs = document.createElement("nav");
  for (let at = 0; at < 4; at += 1) { const tab = document.createElement("button"); tab.textContent = `Tab ${at}`; tabs.append(tab); }
  const section = document.createElement("section");
  section.dataset.kanbanBoard = "";
  const head = document.createElement("div");
  head.className = "col-head";
  head.textContent = "Assigned";
  section.append(head);
  for (let at = 0; at < cards; at += 1) {
    const card = document.createElement("article");
    card.dataset.kanbanCard = `t-${at}`;
    card.innerHTML = `<div class="title">Card ${at}</div><p>Line ${at} <em>of text</em></p><button>Open</button><span class="marks">12 %</span>`;
    section.append(card);
  }
  body.append(tabs, section);
  const own = document.querySelector<HTMLElement>('[data-kanban-card="t-3"]')!;
  const bubble = document.createElement("div");
  bubble.textContent = "the bubble's own text";
  body.append(bubble);
  return { own, bubble, marks: own.querySelector(".marks")! };
}

const sizes = (read: ReturnType<ReturnType<typeof windowTextScanner>["read"]>) => Object.fromEntries(Object.entries(read).map(([group, boxes]) => [group, boxes.length]));

let walkers = 0;
const createTreeWalker = dom.document.createTreeWalker.bind(dom.document);
beforeEach(() => {
  walkers = 0;
  (dom.document as unknown as { createTreeWalker: typeof createTreeWalker }).createTreeWalker = (...args: Parameters<typeof createTreeWalker>) => { walkers += 1; return createTreeWalker(...args); };
});

test("a walk stopped by its clock at every slice goes on where it stopped, reads what one whole walk reads, and leaves the first read only geometry", () => {
  const { own, bubble, marks } = board(40);
  const whole = windowTextScanner(own, bubble, undefined, marks);
  expect(whole.scan()).toBe(true);
  const expected = sizes(whole.read());
  /* Every group the board has is read: the tab row, the header, the card's own title and text, the neighbours', and nothing of the bubble's. */
  expect(expected).toMatchObject({ chrome: 4, foreign: 40, ownTitle: 1, own: 4, neighbours: 39 * 4, controls: 5, neighbourControls: 39 });

  const sliced = windowTextScanner(own, bubble, undefined, marks);
  let calls = 1;
  /* A clock already past: each call takes the least it may, and the walk still ends. */
  while (!sliced.scan(-Infinity)) { calls += 1; if (calls > 1_000) throw new Error("the walk makes no progress past its clock"); }
  expect(calls).toBeGreaterThan(3);
  walkers = 0;
  expect(sizes(sliced.read())).toEqual(expected);
  /* Every card that shows was scanned by the walk: the read measures and walks nothing. */
  expect(walkers).toBe(0);
});

test("a walk whose place left the document between two slices starts again and reads the document as it now stands", () => {
  const { own, bubble, marks } = board(4);
  /* A block of loose text before the board, longer than one slice: the first slice stops inside it. */
  const block = document.createElement("div");
  for (let at = 0; at < 100; at += 1) { const line = document.createElement("span"); line.textContent = `line ${at}`; block.append(line); }
  document.body.prepend(block);
  const sliced = windowTextScanner(own, bubble, undefined, marks);
  expect(sliced.scan(-Infinity)).toBe(false);
  block.remove();
  let calls = 0;
  while (!sliced.scan(-Infinity)) { calls += 1; if (calls > 1_000) throw new Error("the walk makes no progress past its clock"); }
  const fresh = windowTextScanner(own, bubble, undefined, marks);
  fresh.scan();
  const read = sizes(sliced.read());
  expect(read).toEqual(sizes(fresh.read()));
  /* What stands after the removed block is read: the tab row, the header and the cards. */
  expect(read).toMatchObject({ chrome: 4, foreign: 4, neighbours: 12 });
});

test("a read before the walk is done finishes it first", () => {
  const { own, bubble, marks } = board(10);
  const whole = windowTextScanner(own, bubble, undefined, marks);
  whole.scan();
  const early = windowTextScanner(own, bubble, undefined, marks);
  expect(early.scan(-Infinity)).toBe(false);
  expect(sizes(early.read())).toEqual(sizes(whole.read()));
});
