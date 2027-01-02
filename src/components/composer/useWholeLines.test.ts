import { expect, test } from "bun:test";

import { restAt } from "./useWholeLines";

/** Lines one under another, `gap` apart; a height in brackets is a thing that fell into those parts. */
const lines = (heights: readonly (number | readonly number[])[], gap = 0) => {
  let top = 0;
  return heights.flatMap((thing) => (typeof thing === "number" ? [thing] : thing).map((height, index, all) => {
    const line = { top, bottom: top + height, ends: index === all.length - 1 };
    top += height + (line.ends ? gap : 0);
    return line;
  }));
};
const left = { from: 0, atEnd: false, on: -1 };

test("a list ends on the last line that fits, and goes on by whole lines", () => {
  const six = lines([44, 44, 44, 44, 44, 44]);
  expect(restAt(six, 190, left)).toEqual({ first: 0, last: 3, top: 0 });
  expect(restAt(six, 190, { ...left, from: 100 })).toEqual({ first: 2, last: 5, top: 88 });
  expect(restAt(six, 190, { ...left, from: 74, atEnd: true })).toEqual({ first: 2, last: 5, top: 88 });
});

test("the opened list keeps its place, and the notices over it give up theirs", () => {
  const notices = lines([44, 44, 44, 156], 0);
  /* Room for the list and one notice, for the list alone, and for a little more than it. */
  expect(restAt(notices, 206, { ...left, on: 3 })).toEqual({ first: 2, last: 3, top: 88 });
  expect(restAt(notices, 156, { ...left, on: 3 })).toEqual({ first: 3, last: 3, top: 132 });
  expect(restAt(notices, 180, { ...left, on: 3 })).toEqual({ first: 3, last: 3, top: 132 });
});

test("scrolled on, a list leaves the lines it showed and never comes back to them", () => {
  const notices = lines([44, 44, 44, 156]);
  const before = restAt(notices, 170, left);
  expect(before).toEqual({ first: 0, last: 2, top: 0 });
  expect(restAt(notices, 170, { ...left, from: 60, before })).toEqual({ first: 3, last: 3, top: 132 });
  const onList = restAt(notices, 170, { ...left, on: 3 });
  expect(restAt(notices, 170, { ...left, from: 100, before: onList })).toEqual({ first: 0, last: 2, top: 0 });
});

test("a thing higher than the room falls into parts, and nothing ends inside it while a whole thing stands before it", () => {
  const queue = lines([24, 24, [18, 44, 44, 30]]);
  /* The header and the notice stand; the row's own parts come when they are scrolled to. */
  const head = restAt(queue, 115, left);
  expect(head).toEqual({ first: 0, last: 1, top: 0 });
  expect(restAt(queue, 115, { ...left, from: 60, before: head })).toEqual({ first: 2, last: 4, top: 48 });
  expect(restAt(queue, 115, { ...left, from: 69, atEnd: true })).toEqual({ first: 4, last: 5, top: 110 });
});

test("words no room can hold are read by scrolling through them", () => {
  const rest = restAt(lines([24, 400, 24]), 100, { ...left, from: 150 });
  expect(rest).toEqual({ first: 1, last: 1, top: 24 });
});
