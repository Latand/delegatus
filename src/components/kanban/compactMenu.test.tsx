import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

import { BoardMenu } from "./compactMenu";
import type { MenuAction } from "./compactMenuModel";
import type { KanbanMenuItem } from "./kanbanMenus";

/* What the first render of a compact menu holds, read as markup. How tall
   each state is, is the browser
   driver's to measure (kanbanBoard.browser.test.tsx, the menus block). */

const item = (id: string, label: string, extra: Partial<MenuAction> = {}): KanbanMenuItem => ({ type: "item", id, label, onSelect: () => {}, ...extra });
const render = (kind: string, items: KanbanMenuItem[]) => {
  const markup = renderToStaticMarkup(<BoardMenu anchor={null as never} label="menu" items={items} onClose={() => {}} kind={kind} />);
  /* The states laid out unseen for measuring are dropped before the first paint. */
  return markup.slice(0, markup.indexOf('class="cm-probe"') === -1 ? undefined : markup.indexOf('class="cm-probe"'));
};

test("a refused cell says why in words under the cells, and a cell with nothing to add draws no line", () => {
  const refused = render("reader", [item("full", "Full pane"), item("link", "Link to another task…", { disabled: true, why: "The conversation has no id yet" })]);
  expect(refused).toMatch(/<p class="cm-note" data-cm-note="link">[^<]+: The conversation has no id yet<\/p>/);
  expect(render("reader", [item("full", "Full pane")])).not.toContain("data-cm-note");
});

test("«More» opens in place and holds what is neither a cell nor a row", () => {
  const shown = render("reader", [item("full", "Full pane"), item("stopHost", "Stop host")]);
  const more = shown.match(/<button[^>]*data-cm-section="more"[^]*?<\/button>/)?.[0] ?? "";
  expect(more).toContain('aria-expanded="false"');
  expect(more).toContain("lucide-chevron-down");
  expect(shown).not.toContain("Stop host");
});

test("Remove from the board is a full row with its explanation in a conversation's menu", () => {
  const shown = render("reader", [item("full", "Full pane"), item("closeOnBoard", "Remove from the board", { why: "The agent keeps working." })]);
  expect(shown).toContain('<span class="lbl">Remove from the board<span class="why">The agent keeps working.</span></span>');
  expect(shown.match(/class="cm-quick"[^]*?<\/div>/)?.[0]).not.toContain("closeOnBoard");
});

test("a pipeline's and a stage's menu are the plain list they were", () => {
  for (const kind of ["pipeline", "stage"]) {
    const markup = renderToStaticMarkup(<BoardMenu anchor={null as never} label="menu" items={[item("pause", "Pause", { why: "The pipeline does not move on." })]} onClose={() => {}} kind={kind} />);
    /* Each row names its entry for a driver (`data-menu-item`), as the compact rows do. */
    expect(markup).toBe('<div class="menu" role="menu" aria-label="menu"><button type="button" role="menuitem" data-menu-item="pause"><span class="lbl">Pause<span class="why">The pipeline does not move on.</span></span></button></div>');
  }
});
