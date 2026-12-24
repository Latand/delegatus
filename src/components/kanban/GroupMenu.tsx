"use client";

import { Check, ChevronDown } from "lucide-react";
import { Fragment, useEffect, useId, useLayoutEffect, useRef, useState } from "react";

import { Z } from "@/components/layers";
import { BranchName } from "@/components/pipelines/BranchName";

import type { MenuGroup, MenuRow } from "./cardMenu";
import { useMenuDismiss } from "./kanbanMenus";
import { edgeAbove, edgeBelow, inkUnder } from "./wholeLines";

/*
 * The board's grouped menu (docs/design/board-rewrite/README.md): groups set
 * apart by a hairline, one icon and one short label a row, a section that
 * unfolds under its own row. `MenuRows` is the list alone, for the phone's
 * sheet; `GroupMenu` floats it beside the card, which stays in view.
 */

function Row({ row, depth = 0, expanded, onPress, onRefused }: { row: MenuRow; depth?: number; expanded?: boolean; onPress: () => void; onRefused?: (why: string) => void }) {
  const why = useId();
  const swatch = row.swatch !== undefined;
  const choice = row.checked !== undefined;
  return (
    <button
      type="button"
      role={choice ? (row.id === "keepWide" ? "menuitemcheckbox" : "menuitemradio") : "menuitem"}
      className={swatch ? "gm-swatch" : "gm-row"}
      data-menu-row={row.id}
      data-depth={depth || undefined}
      data-tone={row.tone}
      aria-checked={choice ? row.checked : undefined}
      aria-disabled={row.disabled || undefined}
      aria-expanded={row.inside ? Boolean(expanded) : undefined}
      aria-label={swatch ? row.label : undefined}
      aria-describedby={row.why ? why : undefined}
      title={row.why ?? (swatch ? row.label : undefined)}
      data-none={swatch && !row.swatch ? "" : undefined}
      style={row.swatch ? ({ "--c": row.swatch } as React.CSSProperties) : undefined}
      onClick={() => { if (!row.disabled) onPress(); else if (row.why) onRefused?.(row.why); }}
    >
      {swatch ? null : <>
        {row.icon ? <row.icon aria-hidden /> : null}
        <span className="gm-label">{row.label}{row.lines?.map((line, index) => <Fragment key={line}><span className="gm-line">{line}</span>{index === 0 && row.branch ? <BranchName branch={row.branch} className="gm-line" /> : null}</Fragment>)}</span>
        {row.inside ? <ChevronDown className="gm-fold" aria-hidden /> : row.checked ? <Check className="gm-check" aria-hidden /> : null}
      </>}
      {row.why ? <span id={why} hidden>{row.why}</span> : null}
    </button>
  );
}

export function MenuRows({ groups, onDone, onRefused }: {
  groups: readonly MenuGroup[];
  /** Closes the menu; true hands focus back to what opened it. */
  onDone: (refocus: boolean) => void;
  /** Says why a row cannot be chosen, where no pointer rests on it to read its tooltip. */
  onRefused?: (why: string) => void;
}) {
  const [section, setSection] = useState<string | null>(null);
  const pick = (row: MenuRow) => { onDone(!row.keepFocus); row.onSelect?.(); };
  return groups.map((group) => (
    <div key={group.id} className="gm-group" role="group" aria-label={group.title}>
      {group.title ? <div className="gm-title" role="presentation">{group.title}</div> : null}
      {group.rows.map((row) => {
        const open = section === row.id;
        const swatches = row.inside?.filter((entry) => entry.swatch !== undefined) ?? [];
        return (
          <div key={row.id} role="none">
            <Row row={row} expanded={open} onRefused={onRefused} onPress={() => (row.inside ? setSection(open ? null : row.id) : pick(row))} />
            {open ? (
              <div className="gm-inside" role="group" aria-label={row.label} data-menu-section={row.id}>
                {swatches.length ? <div className="gm-swatches">{swatches.map((entry) => <Row key={entry.id} row={entry} depth={1} onRefused={onRefused} onPress={() => pick(entry)} />)}</div> : null}
                {row.inside!.filter((entry) => entry.swatch === undefined).map((entry) => <Row key={entry.id} row={entry} depth={1} onRefused={onRefused} onPress={() => pick(entry)} />)}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  ));
}

/** The arrow keys, Home and End walk the rows of the menu they were pressed in. */
export function menuKeys(event: React.KeyboardEvent<HTMLElement>): void {
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>('[role^="menuitem"]')];
  const now = rows.indexOf(document.activeElement as HTMLElement);
  const step = event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : event.key === "ArrowUp" || event.key === "ArrowLeft" ? -1 : 0;
  if (step) { event.preventDefault(); rows[(now + step + rows.length) % rows.length]?.focus(); }
  else if (event.key === "Home") { event.preventDefault(); rows[0]?.focus(); }
  else if (event.key === "End") { event.preventDefault(); rows.at(-1)?.focus(); }
}

interface Box { left: number; right: number; top: number; bottom: number }

/** Beside the card, to its right where there is room, else to its left, else under its first line; pure. */
export function menuBeside(card: Box, board: { left: number; right: number }): { left: number; top: number; width: number } {
  const room = board.right - 8 - card.right;
  if (room >= 240) return { left: card.right + 2, top: card.top - 11, width: Math.min(320, room - 2) };
  const before = card.left - 2 - (board.left + 8);
  if (before >= 240) { const width = Math.min(320, before); return { left: card.left - 2 - width, top: card.top, width }; }
  const width = Math.min(320, Math.max(240, card.right - card.left));
  return { left: Math.max(board.left + 8, Math.min(card.right, board.right - 8) - width), top: card.top + 40, width };
}

const EDGE = 8;
const COLUMN_MENU = 236;

/** Under a column's ⋯: as wide as a narrow column, so the cards below are covered line by line and never in the middle of a word; pure. */
export function menuUnder(button: Box, column: { left: number; right: number }, board: { left: number; right: number }): { left: number; top: number; width: number } {
  const whole = column.right - column.left;
  const width = whole >= COLUMN_MENU && whole <= 320 ? whole : COLUMN_MENU;
  return { left: Math.max(board.left + EDGE, Math.min(width === whole ? column.right : button.right, board.right - EDGE) - width), top: button.bottom + 4, width };
}

/** The menu's top, both its edges let out to the next gap between lines, so what it stands over is covered whole.
 * A column's menu keeps its place under the button and moves only where the window leaves it no room. */
function fitMenu(menu: HTMLElement, root: HTMLElement, spot: { left: number; top: number; width: number }, beside: boolean): number {
  menu.style.minHeight = "";
  const height = menu.offsetHeight;
  const under = inkUnder(root, { left: spot.left, right: spot.left + spot.width, top: Math.min(spot.top, window.innerHeight - EDGE - height) - 80, bottom: window.innerHeight });
  const lowest = edgeAbove(window.innerHeight - EDGE, under);
  const highest = Math.min(spot.top, lowest - height);
  const top = Math.max(EDGE, highest < spot.top || beside ? edgeAbove(highest, under) : highest);
  menu.style.minHeight = `${Math.max(height, Math.min(lowest, edgeBelow(top + height, under)) - top)}px`;
  return top;
}

export function GroupMenu({ anchor, label, groups, kind, onClose }: {
  anchor: HTMLElement;
  label: string;
  groups: readonly MenuGroup[];
  kind: "card" | "column";
  onClose: (refocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<{ left: number; top: number; width: number } | null>(null);
  useMenuDismiss(ref, anchor, onClose);
  /* The place is chosen once, when the menu opens. */
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!menu) return;
    const root = menu.closest<HTMLElement>("[data-kanban-board]") ?? document.body;
    const view = root.getBoundingClientRect();
    const board = { left: Math.max(0, view.left), right: Math.min(window.innerWidth, view.right || window.innerWidth) };
    const button = anchor.getBoundingClientRect();
    const card = kind === "card" ? anchor.closest<HTMLElement>(".card")?.getBoundingClientRect() : null;
    const spot = card ? menuBeside(card, board) : menuUnder(button, anchor.closest<HTMLElement>(".column")?.getBoundingClientRect() ?? button, board);
    menu.style.width = `${spot.width}px`;
    const top = fitMenu(menu, root, spot, kind === "card");
    setAt({ ...spot, top });
  }, [anchor, kind]);
  /* An unfolded section lifts the menu as far as it needs; folding it puts the menu back. */
  useEffect(() => {
    const menu = ref.current;
    if (!at || !menu || typeof ResizeObserver === "undefined") return;
    const root = menu.closest<HTMLElement>("[data-kanban-board]") ?? document.body;
    const watch = new ResizeObserver(() => { menu.style.top = `${fitMenu(menu, root, at, kind === "card")}px`; });
    watch.observe(menu);
    return () => watch.disconnect();
  }, [at, kind]);
  useLayoutEffect(() => { if (at) ref.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true }); }, [at]);
  /* The card stays outlined while its menu is open. An attribute, so no card renders for it. */
  useEffect(() => {
    const card = kind === "card" ? anchor.closest<HTMLElement>(".card") : null;
    anchor.setAttribute("aria-expanded", "true");
    card?.setAttribute("data-menu-open", "");
    return () => { anchor.setAttribute("aria-expanded", "false"); card?.removeAttribute("data-menu-open"); };
  }, [anchor, kind]);
  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.key === "Tab") { event.preventDefault(); onClose(true); } else menuKeys(event);
  };
  return (
    <div ref={ref} className={`gm ${Z.popover}`} role="menu" aria-label={label} data-group-menu={kind} onKeyDown={onKeyDown}
      style={at ? { left: at.left, top: at.top, width: at.width } : { left: 0, top: 0, visibility: "hidden" }}>
      <MenuRows groups={groups} onDone={onClose} />
    </div>
  );
}
