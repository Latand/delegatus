import { describe, expect, test } from "bun:test";

import { compactLayout, MENU_GAP, menuPlacement, type MenuAction } from "./compactMenuModel";
import type { KanbanMenuItem } from "./kanbanMenus";

const act = (id: string, extra: Partial<MenuAction> = {}): KanbanMenuItem => ({ type: "item", id, label: id, onSelect: () => {}, ...extra });
const sep: KanbanMenuItem = { type: "sep" };
const names = (actions: readonly MenuAction[]) => actions.map((action) => action.label);

describe("the conversation menu's layout", () => {
  test("every entry the board builds is kept, once, an unnamed one included", () => {
    const items = [act("full"), act("copyLink"), act("handoff"), sep, act("link"), act("unlink", { disabled: true }), act("addAgent"), sep, act("closeOnBoard"), sep, act("stopHost"), { type: "item", label: "nameless", onSelect: () => {} } as KanbanMenuItem];
    const layout = compactLayout("reader", items)!;
    expect(names(layout.quick)).toEqual(["full", "copyLink", "link"]);
    /* Remove from the board is never an icon cell: there it read as the pane's own close. */
    expect(names(layout.rows)).toEqual(["addAgent", "closeOnBoard"]);
    expect(names(layout.more)).toEqual(["handoff", "unlink", "stopHost", "nameless"]);
  });

  test("a pipeline's and a stage's menu, and the short ones, stay the plain list", () => {
    for (const kind of ["pipeline", "stage", "status", "colour", "create", undefined]) expect(compactLayout(kind, [act("pause")])).toBeNull();
  });
});

describe("where a compact menu stands", () => {
  const WIDTH = 300;

  test("below its button while the tallest state fits there, beside it otherwise, hung from its top edge", () => {
    const view = { width: 1440, height: 900 };
    const high = { left: 700, right: 724, top: 200, bottom: 224 };
    expect(menuPlacement(high, WIDTH, 342, view)).toEqual({ side: "below", left: 724 - WIDTH, top: 224 + MENU_GAP });
    /* A button low in the window: the menu stands before it and reaches up as far as its tallest state needs. */
    const low = { left: 700, right: 724, top: 800, bottom: 824 };
    expect(menuPlacement(low, WIDTH, 342, view)).toEqual({ side: "beside", left: 700 - MENU_GAP - WIDTH, top: 900 - 8 - 342 });
    /* At the left edge there is no room before the button, so the menu goes after it. */
    expect(menuPlacement({ left: 20, right: 44, top: 640, bottom: 664 }, WIDTH, 342, { width: 1000, height: 700 })).toMatchObject({ side: "beside", left: 44 + MENU_GAP });
  });

  test("no state covers the button or leaves the window, wherever the button is", () => {
    for (const view of [{ width: 1440, height: 900 }, { width: 1000, height: 700 }]) {
      for (let top = 0; top <= view.height - 24; top += 7) for (const left of [8, 300, view.width - 40]) for (const tallest of [69, 257, 276, 328, 342, 360]) {
        const anchor = { left, right: left + 24, top, bottom: top + 24 };
        const spot = menuPlacement(anchor, WIDTH, tallest, view);
        /* Every state hangs from `top`, so the tallest one is the box that could reach the button. */
        const box = { left: spot.left, right: spot.left + WIDTH, top: spot.top, bottom: spot.top + tallest };
        const covers = box.left < anchor.right && box.right > anchor.left && box.top < anchor.bottom && box.bottom > anchor.top;
        expect([view.height, top, left, tallest, covers]).toEqual([view.height, top, left, tallest, false]);
        expect(box.top).toBeGreaterThanOrEqual(8);
        expect(box.bottom).toBeLessThanOrEqual(view.height - 8);
        expect(box.left).toBeGreaterThanOrEqual(8);
        expect(box.right).toBeLessThanOrEqual(view.width - 8);
      }
    }
  });
});
