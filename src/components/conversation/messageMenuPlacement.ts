/**
 * Where an operator message's desktop menu stands (variant 1 of the
 * unconfirmed-delivery prototype: "desktop menu at the indicator").
 *
 * The menu always touches the indicator that opened it and never stands over
 * the words, bubbles or controls of any message, its own included. In order:
 *
 * - `below`: under the bubble, its right edge on the indicator's right edge
 *   (the indicator sits in the bubble's bottom-right corner, so the menu
 *   opens right under it);
 * - `beside-bottom` / `beside-top`: right of the indicator, level with its
 *   bottom or its top, where the reading column leaves room;
 * - `above`: over the bubble, right-aligned, only when the indicator reaches
 *   the bubble's top line (a one-line message), so the menu stays near it;
 * - `room`: none of those is clear, so the feed opens room under the bubble
 *   (the rows after it move down while the menu is open) and the menu stands
 *   in it, as `below`.
 *
 * Pure geometry: the caller reads the boxes from the page.
 */

export interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

export type MessageMenuMode = "below" | "beside-bottom" | "beside-top" | "above" | "room";

/** Between the menu and the indicator or the bubble. */
export const MENU_GAP = 4;
/** How far the menu keeps from the edges of the feed and the window. */
export const MENU_EDGE = 4;
/** Clearance kept around another message's words and controls. */
const CLEARANCE = 2;
/** `above` is offered only while its edge stays this close to the indicator. */
const ABOVE_REACH = 16;

/** The menu's top-left corner for `mode`. */
export function menuPosition(mode: MessageMenuMode, indicator: Box, bubble: Box, size: { width: number; height: number }): { left: number; top: number } {
  switch (mode) {
    case "beside-bottom": return { left: indicator.right + MENU_GAP, top: indicator.bottom - size.height };
    case "beside-top": return { left: indicator.right + MENU_GAP, top: indicator.top };
    case "above": return { left: indicator.right - size.width, top: bubble.top - MENU_GAP - size.height };
    default: return { left: indicator.right - size.width, top: bubble.bottom + MENU_GAP };
  }
}

/** The room `room` mode opens under the bubble: the menu and a gap each side. */
export function menuRoom(size: { height: number }): number {
  return Math.ceil(size.height) + 2 * MENU_GAP;
}

/** The distance between the menu's nearest edge and the indicator's box. */
export function menuDistance(menu: Box, indicator: Box): number {
  const dx = Math.max(0, indicator.left - menu.right, menu.left - indicator.right);
  const dy = Math.max(0, indicator.top - menu.bottom, menu.top - indicator.bottom);
  return Math.hypot(dx, dy);
}

/**
 * The first clear mode, or `room` when none is. `frame` is where the menu may
 * stand (the feed's visible box inside the window); `obstacles` are every box
 * it may not cover.
 */
export function chooseMenuMode({ indicator, bubble, size, frame, obstacles }: {
  indicator: Box;
  bubble: Box;
  size: { width: number; height: number };
  frame: Box;
  obstacles: readonly Box[];
}): MessageMenuMode {
  const modes: MessageMenuMode[] = ["below", "beside-bottom", "beside-top"];
  if (indicator.top - bubble.top + MENU_GAP <= ABOVE_REACH) modes.push("above");
  const clear = (mode: MessageMenuMode) => {
    const { left, top } = menuPosition(mode, indicator, bubble, size);
    const right = left + size.width, bottom = top + size.height;
    if (left < frame.left + MENU_EDGE || top < frame.top + MENU_EDGE || right > frame.right - MENU_EDGE || bottom > frame.bottom - MENU_EDGE) return false;
    return !obstacles.some((box) => box.left - CLEARANCE < right && box.right + CLEARANCE > left
      && box.top - CLEARANCE < bottom && box.bottom + CLEARANCE > top);
  };
  return modes.find(clear) ?? "room";
}
