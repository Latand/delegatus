import { expect, test } from "bun:test";

import { MENU_EDGE, MENU_GAP, menuPosition, menuSide } from "./messageMenuPlacement";

const feed = { left: 200, top: 80, right: 900, bottom: 700 };
const frame = { left: 200, top: 0, right: 900, bottom: 800 };
const size = { width: 180, height: 140 };
const line = (top: number, left = 248) => ({ left, top, right: left + 200, bottom: top + 28 });

test("the menu opens under its message's status line, its left edge on the line's", () => {
  expect(menuSide(line(300), size.height, feed)).toBe("below");
  expect(menuPosition("below", line(300), size, frame)).toEqual({ left: 248, top: 328 + MENU_GAP });
});

test("near the feed's lower edge it opens upwards, clear of the line", () => {
  const at = line(640);
  expect(menuSide(at, size.height, feed)).toBe("above");
  expect(menuPosition("above", at, size, frame).top + size.height).toBe(at.top - MENU_GAP);
});

test("with room on neither side it takes the larger one, and never leaves the feed's width or the window", () => {
  expect(menuSide(line(200), 600, feed)).toBe("below");
  expect(menuSide(line(560), 600, feed)).toBe("above");
  expect(menuPosition("above", line(300), { width: 180, height: 600 }, frame).top).toBe(MENU_EDGE);
  expect(menuPosition("below", line(300, 800), size, frame).left + size.width).toBe(900 - MENU_EDGE);
  expect(menuPosition("below", line(300, 100), size, frame).left).toBe(200 + MENU_EDGE);
});
