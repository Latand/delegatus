/**
 * Where an operator message's desktop menu stands: over the feed at the dot
 * that opened it, under the message's own controls, its right edge on theirs.
 * Near the feed's lower edge it opens upwards. It takes no room in the feed,
 * so opening it moves no line.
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

/** Between the menu and the controls it opened from. */
export const MENU_GAP = 4;
/** How far the menu keeps from the edges of the window. */
export const MENU_EDGE = 4;

/** The side the menu opens on: under the controls while the feed has the height for it there, else over them when it has it there. */
export function menuSide(controls: Box, height: number, feed: Box): MessageMenuSide {
  const under = feed.bottom - MENU_EDGE - controls.bottom - MENU_GAP;
  const over = controls.top - MENU_GAP - feed.top - MENU_EDGE;
  return height <= under || under >= over ? "below" : "above";
}

/** The menu's top-left corner, held inside the window. */
export function menuPosition(side: MessageMenuSide, controls: Box, size: { width: number; height: number }, view: { width: number; height: number }): { left: number; top: number } {
  const within = (at: number, room: number, own: number) => Math.round(Math.max(MENU_EDGE, Math.min(at, room - MENU_EDGE - own)));
  return {
    left: within(controls.right - size.width, view.width, size.width),
    top: within(side === "below" ? controls.bottom + MENU_GAP : controls.top - MENU_GAP - size.height, view.height, size.height),
  };
}
