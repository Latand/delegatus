import { describe, expect, test } from "bun:test";

import { chooseMenuMode, MENU_GAP, menuDistance, menuPosition, menuRoom, type Box } from "./messageMenuPlacement";

const box = (left: number, top: number, width: number, height: number): Box => ({ left, top, right: left + width, bottom: top + height });
const SIZE = { width: 160, height: 140 };
const extent = (at: { left: number; top: number }) => box(at.left, at.top, SIZE.width, SIZE.height);

/* A one-line bubble whose indicator sits in its bottom-right corner, as
   `UserMessageRow` draws it on a desktop. */
const bubble = box(800, 300, 300, 44);
const indicator = box(1064, 308, 36, 36);
const frame = box(0, 0, 1280, 700);

describe("the desktop menu of an operator message", () => {
  test("opens under the indicator, right-aligned to it, when nothing is below", () => {
    const mode = chooseMenuMode({ indicator, bubble, size: SIZE, frame, obstacles: [bubble] });
    expect(mode).toBe("below");
    const menu = extent(menuPosition(mode, indicator, bubble, SIZE));
    expect(menu.right).toBe(indicator.right);
    expect(menuDistance(menu, indicator)).toBe(MENU_GAP);
  });

  test("moves beside the indicator when the next message's words are below it", () => {
    const next = box(900, 360, 180, 20);
    const mode = chooseMenuMode({ indicator, bubble, size: SIZE, frame, obstacles: [bubble, next] });
    expect(mode).toBe("beside-bottom");
    const menu = extent(menuPosition(mode, indicator, bubble, SIZE));
    expect(menu.left).toBe(indicator.right + MENU_GAP);
    expect(menu.bottom).toBe(indicator.bottom);
  });

  test("opens over a one-line bubble when neither below nor beside is clear", () => {
    const next = box(900, 360, 180, 20);
    const narrow = box(0, 0, 1110, 700);
    const mode = chooseMenuMode({ indicator, bubble, size: SIZE, frame: narrow, obstacles: [bubble, next] });
    expect(mode).toBe("above");
    expect(menuDistance(extent(menuPosition(mode, indicator, bubble, SIZE)), indicator)).toBeLessThanOrEqual(16);
  });

  test("never opens over a tall bubble: its words are between the menu and the indicator", () => {
    const tall = box(500, 200, 600, 144);
    const lowIndicator = box(1064, 308, 36, 36);
    const next = box(900, 360, 180, 20);
    const narrow = box(0, 0, 1110, 700);
    const mode = chooseMenuMode({ indicator: lowIndicator, bubble: tall, size: SIZE, frame: narrow, obstacles: [tall, next] });
    expect(mode).toBe("room");
  });

  test("asks for room under the bubble when every side covers words or leaves the feed", () => {
    /* The first message of the feed, with the next one right under it and no
       room on the right: the case the operator-delivery frames caught. */
    const top = box(1105, 28, 159, 44);
    const at = box(1228, 36, 36, 36);
    const below = box(1140, 123, 88, 20);
    const mode = chooseMenuMode({ indicator: at, bubble: top, size: SIZE, frame: box(0, 0, 1280, 844), obstacles: [top, below] });
    expect(mode).toBe("room");
    expect(menuRoom(SIZE)).toBe(SIZE.height + 2 * MENU_GAP);
    expect(menuPosition("room", at, top, SIZE)).toEqual(menuPosition("below", at, top, SIZE));
  });

  test("keeps inside the feed: a menu that would cross its bottom edge is not clear", () => {
    const low = box(800, 600, 300, 44);
    const at = box(1064, 608, 36, 36);
    expect(chooseMenuMode({ indicator: at, bubble: low, size: SIZE, frame: box(0, 0, 1110, 700), obstacles: [low] })).toBe("above");
  });

  test("a word one pixel inside the menu's box blocks that side", () => {
    const menu = extent(menuPosition("below", indicator, bubble, SIZE));
    const word = box(menu.left - 40, menu.top + 10, 41, 18);
    expect(chooseMenuMode({ indicator, bubble, size: SIZE, frame, obstacles: [bubble, word] })).not.toBe("below");
  });
});
