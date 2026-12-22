/**
 * Where an operator message's desktop menu stands: over the feed under the
 * status line that opened it, its left edge on the line's. Near the feed's
 * lower edge it opens upwards. It takes no room in the feed, so opening it
 * moves no line.
 *
 * Pure geometry: the caller reads the boxes from the page.
 */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type MessageMenuSide = "below" | "above";

/** Between the menu and the line it opened from. */
export const MENU_GAP = 4;
/** How far the menu keeps from the edges of its frame. */
export const MENU_EDGE = 4;

/** The side the menu opens on: under the line while the feed has the height for it there, else over it when it has it there. */
export function menuSide(line: Box, height: number, feed: Box): MessageMenuSide {
  const under = feed.bottom - MENU_EDGE - line.bottom - MENU_GAP;
  const over = line.top - MENU_GAP - feed.top - MENU_EDGE;
  return height <= under || under >= over ? "below" : "above";
}

/** The menu's top-left corner, held inside `frame`. */
export function menuPosition(side: MessageMenuSide, line: Box, size: { width: number; height: number }, frame: Box): { left: number; top: number } {
  const within = (at: number, start: number, end: number, own: number) => Math.round(Math.max(start + MENU_EDGE, Math.min(at, end - MENU_EDGE - own)));
  return {
    left: within(line.left, frame.left, frame.right, size.width),
    top: within(side === "below" ? line.bottom + MENU_GAP : line.top - MENU_GAP - size.height, frame.top, frame.bottom, size.height),
  };
}
