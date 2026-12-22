import { expect, test } from "bun:test";

import { MENU_EDGE, MENU_GAP, menuPosition, menuSide } from "./messageMenuPlacement";

const feed = { left: 0, top: 80, right: 900, bottom: 700 };
const view = { width: 900, height: 800 };
const size = { width: 180, height: 140 };
const controls = (top: number) => ({ left: 820, top, right: 876, bottom: top + 28 });

test("the menu opens under its message's controls, its right edge on theirs", () => {
  expect(menuSide(controls(300), size.height, feed)).toBe("below");
  expect(menuPosition("below", controls(300), size, view)).toEqual({ left: 876 - 180, top: 328 + MENU_GAP });
});

test("near the feed's lower edge it opens upwards, clear of the controls", () => {
  const at = controls(640);
  expect(menuSide(at, size.height, feed)).toBe("above");
  expect(menuPosition("above", at, size, view).top + size.height).toBe(at.top - MENU_GAP);
});

test("with room on neither side it takes the larger one, and never leaves the window", () => {
  expect(menuSide(controls(200), 600, feed)).toBe("below");
  expect(menuSide(controls(560), 600, feed)).toBe("above");
  expect(menuPosition("above", controls(300), { width: 180, height: 600 }, view).top).toBe(MENU_EDGE);
  expect(menuPosition("below", { left: 0, top: 10, right: 30, bottom: 38 }, size, view).left).toBe(MENU_EDGE);
});
