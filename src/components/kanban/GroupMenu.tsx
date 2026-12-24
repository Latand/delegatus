"use client";

import { Check, ChevronDown } from "lucide-react";
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import { Z } from "@/components/layers";

import type { MenuGroup, MenuRow } from "./cardMenu";
import { useMenuDismiss } from "./kanbanMenus";
import { edgeAbove, inkUnder, MARKS } from "./wholeLines";

/*
 * The board's grouped menu (docs/design/board-rewrite/README.md): groups set
 * apart by a hairline, one icon and one short label a row, a section that
 * unfolds under its own row. `MenuRows` is the list alone, for the phone's
 * sheet; `GroupMenu` floats it beside the card, which stays in view.
 */

function Row({ row, depth = 0, expanded, onPress, onRefused }: { row: MenuRow; depth?: number; expanded?: boolean; onPress: (button: HTMLElement) => void; onRefused?: (why: string) => void }) {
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
      onClick={(event) => { if (!row.disabled) onPress(event.currentTarget); else if (row.why) onRefused?.(row.why); }}
    >
      {swatch ? null : <>
        {row.icon ? <row.icon aria-hidden /> : null}
        <span className="gm-label">{row.label}</span>
        {row.inside ? <ChevronDown className="gm-fold" aria-hidden /> : row.checked ? <Check className="gm-check" aria-hidden /> : null}
      </>}
      {row.why ? <span id={why} hidden>{row.why}</span> : null}
    </button>
  );
}

/** What a floating menu knows of its window. */
interface Float {
  /** Whether the menu has room for the sections open in it. */
  fits: () => boolean;
  /** Moves the menu so that a row stands where it was, as far as the window allows. */
  hold: (row: HTMLElement, top: number) => void;
}

export function MenuRows({ groups, onDone, onRefused, float }: {
  groups: readonly MenuGroup[];
  /** Closes the menu; true hands focus back to what opened it. */
  onDone: (refocus: boolean) => void;
  /** Says why a row cannot be chosen, where no pointer rests on it to read its tooltip. */
  onRefused?: (why: string) => void;
  /** With it, the sections above a pressed row stay open while they fit, so the row stays under the pointer; without it,
   * one section is open at a time. */
  float?: Float;
}) {
  /* The open sections, the one pressed last at the end. */
  const [sections, setSections] = useState<readonly string[]>([]);
  const order = groups.flatMap((group) => group.rows.map((row) => row.id));
  const toggle = (id: string, open: boolean, button: HTMLElement) => {
    if (open || !float) { setSections(open ? sections.filter((other) => other !== id) : [id]); return; }
    const above = sections.filter((other) => order.indexOf(other) < order.indexOf(id));
    const { top } = button.getBoundingClientRect();
    /* Drawn first, then measured: all of it happens inside the press, so only the outcome is painted. */
    flushSync(() => setSections([...above, id]));
    if (!above.length || float.fits()) return;
    flushSync(() => setSections([id]));
    float.hold(button, top);
  };
  const pick = (row: MenuRow) => { onDone(!row.keepFocus); row.onSelect?.(); };
  return groups.map((group) => (
    <div key={group.id} className="gm-group" role="group">
      {group.rows.map((row) => {
        const open = sections.includes(row.id);
        const swatches = row.inside?.filter((entry) => entry.swatch !== undefined) ?? [];
        return (
          <div key={row.id} role="none">
            <Row row={row} expanded={open} onRefused={onRefused} onPress={(button) => (row.inside ? toggle(row.id, open, button) : pick(row))} />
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
interface Spot { left: number; top: number; width: number }

/** Beside the card, to its right where there is room, else to its left, else under its first line; pure. */
export function menuBeside(card: Box, board: { left: number; right: number }): Spot {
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
export function menuUnder(button: Box, column: { left: number; right: number }, board: { left: number; right: number }): Spot {
  const whole = column.right - column.left;
  const width = whole >= COLUMN_MENU && whole <= 320 ? whole : COLUMN_MENU;
  return { left: Math.max(board.left + EDGE, Math.min(width === whole ? column.right : button.right, board.right - EDGE) - width), top: button.bottom + 4, width };
}

/** Where the menu opens: its top in a gap between lines, as near its place as the window allows. A column's menu
 * keeps its place under the button and moves only where the window leaves it no room. */
function openAt(menu: HTMLElement, root: HTMLElement, spot: Spot, beside: boolean): number {
  const top = Math.min(spot.top, window.innerHeight - EDGE - menu.offsetHeight);
  if (top === spot.top && !beside) return top;
  return Math.max(EDGE, edgeAbove(top, inkUnder(root, { left: spot.left, right: spot.left + spot.width, top: top - 80, bottom: top + 1 })));
}

/** The menu ends right after its last row wherever that falls, so a line its edge runs through is put out of sight: what
 * would show of it beyond the edge gets the colour of its card. */
function veilCutLines(menu: HTMLElement, root: HTMLElement, veil: HTMLElement): void {
  const box = menu.getBoundingClientRect();
  veil.replaceChildren(...inkUnder(root, box).flatMap((line) => {
    const left = Math.max(line.left, box.left), right = Math.min(line.right, box.right);
    return ([[line.top, Math.min(line.bottom, box.top)], [Math.max(line.top, box.bottom), line.bottom]] as const)
      .filter(([top, bottom]) => right > left && bottom - top > 0 && line.top < box.bottom && line.bottom > box.top)
      .map(([top, bottom]) => {
        const patch = document.createElement("i");
        Object.assign(patch.style, { left: `${left - 1}px`, top: `${top - 1}px`, width: `${right - left + 2}px`, height: `${bottom - top + 2}px`, background: groundOf(line.holder) });
        return patch;
      });
  }));
}

/** The colour an element's words stand on, or the one a mark of its own colour stands on. */
function groundOf(element: Element): string {
  for (let node: Element | null = element.matches(MARKS) ? element.parentElement : element; node; node = node.parentElement) {
    const { backgroundColor } = getComputedStyle(node);
    if (backgroundColor && !/^(transparent|rgba\(.*, 0\))$/.test(backgroundColor)) return backgroundColor;
  }
  return "";
}

export function GroupMenu({ anchor, label, groups, kind, onClose }: {
  anchor: HTMLElement;
  label: string;
  groups: readonly MenuGroup[];
  kind: "card" | "column";
  onClose: (refocus: boolean) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const veil = useRef<HTMLDivElement>(null);
  const [at, setAt] = useState<Spot | null>(null);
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
    setAt({ ...spot, top: openAt(menu, root, spot, kind === "card") });
  }, [anchor, kind]);
  /* A menu past the window's edge moves back as far as it needs. */
  const settle = useCallback((menu: HTMLElement, wanted: number) => {
    menu.style.top = `${Math.max(EDGE, Math.min(wanted, window.innerHeight - EDGE - menu.offsetHeight))}px`;
    veilCutLines(menu, menu.closest<HTMLElement>("[data-kanban-board]") ?? document.body, veil.current!);
  }, []);
  useLayoutEffect(() => {
    const menu = ref.current;
    if (!at || !menu) return;
    const stay = () => settle(menu, menu.getBoundingClientRect().top);
    stay();
    if (typeof ResizeObserver === "undefined") return;
    const watch = new ResizeObserver(stay);
    watch.observe(menu);
    return () => watch.disconnect();
  }, [at, settle]);
  const fits = useCallback(() => ref.current!.getBoundingClientRect().bottom <= window.innerHeight - EDGE && ref.current!.scrollHeight <= ref.current!.clientHeight + 1, []);
  const hold = useCallback((row: HTMLElement, top: number) => settle(ref.current!, ref.current!.getBoundingClientRect().top + top - row.getBoundingClientRect().top), [settle]);
  const placed = at !== null;
  useLayoutEffect(() => { if (placed) ref.current?.querySelector<HTMLElement>('[role^="menuitem"]:not([aria-disabled="true"])')?.focus({ preventScroll: true }); }, [placed]);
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
  return <>
    <div ref={veil} className={`gm-veil ${Z.popover}`} aria-hidden />
    <div ref={ref} className={`gm ${Z.popover}`} role="menu" aria-label={label} data-group-menu={kind} onKeyDown={onKeyDown}
      style={at ? { left: at.left, top: at.top, width: at.width } : { left: 0, top: 0, visibility: "hidden" }}>
      <MenuRows groups={groups} onDone={onClose} float={{ fits, hold }} />
    </div>
  </>;
}
