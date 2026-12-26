import { afterEach, expect, jest, test } from "bun:test";
import { Window } from "happy-dom";

import { stickHeadsNearTop } from "./stuckHeads";

afterEach(() => { jest.useRealTimers(); });

test("only the rows around the top edge keep a sticky head, wherever the reader goes", () => {
  const document = new Window().document;
  const scroller = document.createElement("div");
  let scrolled = 0;
  Object.defineProperty(scroller, "scrollTop", { get: () => scrolled });
  const boxed = (element: unknown, top: () => number, height: number) => {
    (element as { getBoundingClientRect(): object }).getBoundingClientRect = () => ({ top: top(), bottom: top() + height, height });
  };
  boxed(scroller, () => 0, 800);
  for (let index = 0; index < 400; index += 1) {
    const row = document.createElement("div");
    row.setAttribute("data-feed-key", String(index));
    boxed(row, () => index * 50 - scrolled, 50);
    scroller.appendChild(row);
  }
  document.body.appendChild(scroller);
  const near = () => [...scroller.querySelectorAll("[data-near-top]")].map((row) => Number(row.getAttribute("data-feed-key")));
  jest.useFakeTimers();
  let at0 = 0;
  for (const at of [0, 5_000, 5_050, 8_000, 19_000, 40]) {
    scrolled = at;
    const was = near();
    stickHeadsNearTop(scroller as unknown as HTMLElement);
    /* A feed that flies past keeps the marks it had until it slows down. */
    if (was.length && Math.abs(at - at0) > 400) expect(near()).toEqual(was);
    at0 = at;
    jest.advanceTimersByTime(100);
    const first = Math.floor(at / 50), marks = near();
    /* The edge's own row, and every row a frame of a flick can bring there. */
    for (let row = Math.max(0, first - 20); row <= Math.min(399, first + 20); row += 1) expect(marks).toContain(row);
    expect(marks.length).toBeLessThanOrEqual(161);
  }
  scroller.replaceChildren();
  stickHeadsNearTop(scroller as unknown as HTMLElement);
  expect(near()).toEqual([]);
});
