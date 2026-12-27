import { popoverLeft, type KanbanMenuItem } from "./kanbanMenus";

/* The layout of a conversation's ⋯ (docs/design/compact-card-menu.md), as
   data: it takes the entries the board builds, marked by `id`, and says where
   every one of them goes. `compactMenu.tsx` draws what this returns; the test
   beside this file checks that no entry is lost. A card's and a column's menus
   are the short groups of `cardMenu.ts`. */

export type MenuAction = Extract<KanbanMenuItem, { type: "item" | "radio" | "check" }>;

export interface CompactLayout {
  /** The frequent actions as one row of icon cells. */
  quick: MenuAction[];
  /** Full rows that say what they do. */
  rows: MenuAction[];
  /** The rest, behind one row that opens in place. */
  more: MenuAction[];
}

const isAction = (item: KanbanMenuItem): item is MenuAction => item.type === "item" || item.type === "radio" || item.type === "check";
const QUICK = ["full", "copyLink", "link", "addAgent"];
/* Taking a card off the board is a full row that says what it does: as an icon
   cell it sat under the pane's own close button and read as it. */
const ROWS = ["closeOnBoard", "openCloudTask"];

/** The layout of one of the board's menus, or null where the menu stays the
    plain list: a pipeline's and a stage's (kept by the operator's word), and
    the short status, colour and create menus. */
export function compactLayout(kind: string | undefined, items: readonly KanbanMenuItem[]): CompactLayout | null {
  if (kind !== "reader") return null;
  const actions = items.filter(isAction);
  const named = (ids: readonly string[]) => ids.flatMap((id) => actions.filter((item) => item.id === id));
  return {
    quick: named(QUICK),
    rows: named(ROWS),
    more: actions.filter((item) => !item.id || !(QUICK.includes(item.id) || ROWS.includes(item.id))),
  };
}

export const MENU_GAP = 6;
export type MenuSide = "below" | "beside";

/** Where a menu goes so that no state of it covers its own button and every
    state hangs from the same top edge: below the button while the tallest
    state fits there, else beside it. The top never moves, so a section always
    opens under its own row, wherever on the screen the button is. */
export function menuPlacement(anchor: { left: number; right: number; top: number; bottom: number }, width: number, tallest: number, view: { width: number; height: number }): { side: MenuSide; left: number; top: number } {
  if (anchor.bottom + MENU_GAP + tallest <= view.height - 8) return { side: "below", left: popoverLeft(anchor, width, view.width), top: anchor.bottom + MENU_GAP };
  const before = anchor.left - MENU_GAP - width;
  return { side: "beside", left: before >= 8 ? before : Math.min(anchor.right + MENU_GAP, view.width - width - 8), top: Math.max(8, Math.min(anchor.top, view.height - 8 - tallest)) };
}
