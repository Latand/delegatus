import { expect, test } from "bun:test";

import { clearRight, type Box } from "./wayBackPlace";

const feed: Box = { left: 0, right: 390, top: 0, bottom: 600 };
const at = (left: number, right: number): Box => ({ left, right, top: 560, bottom: 600 });
const among = (...controls: Box[]) => (left: number, right: number) =>
  controls.filter((control) => control.left < right && control.right > left).sort((a, b) => a.left - b.left)[0] ?? null;

test("the way back keeps its corner while nothing is under it", () => {
  expect(clearRight(feed, 90, among())).toBe(8);
  expect(clearRight(feed, 90, among(at(20, 60)))).toBe(8);
});

test("it steps left of the controls at the edge, one after another", () => {
  expect(clearRight(feed, 90, among(at(340, 384)))).toBe(54);
  /* Clear of the first, it would lie on the next. */
  expect(clearRight(feed, 90, among(at(340, 384), at(230, 274)))).toBe(164);
});

test("with no room left it stays in its corner", () => {
  expect(clearRight(feed, 90, among(at(60, 100), at(130, 174), at(200, 244), at(280, 384)))).toBe(8);
});
