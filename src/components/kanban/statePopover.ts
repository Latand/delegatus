import { inkOf, type Edge, type Ink } from "./wholeLines";

/*
 * Where the state dot's popover stands (docs/design/board-rewrite/README.md):
 * inside the dot's own card, over empty space when there is room for it, else
 * over whole lines that say less than the state. It stands as three lines or
 * lies as one row, whichever hides less and stays nearer the dot.
 */

/** What the popover never covers: the state it explains, the question's button, the pictures and the ⋯. */
const KEPT = ".bc-head, .bc-say, .bc-plain, .bc-dot, .bc-answer, .bc-shots, .bc-more";
/** How far from the dot, above or below, a place is looked for. */
const REACH = 140;

const meets = (a: Edge, b: Edge) => a.left < b.right + 6 && a.right > b.left - 6 && a.top < b.bottom + 1 && a.bottom > b.top - 1;

export interface PopoverPlace { box: Edge; row: boolean }

/** Pure: the cheapest place for a popover of these sizes, or null when every place would cover something kept. */
export function popoverPlace(at: Edge, room: Edge, lines: readonly (Edge & { kept: boolean; title: boolean })[], sizes: ReadonlyArray<{ row: boolean; width: number; height: number }>): PopoverPlace | null {
  const kept = lines.filter((line) => line.kept);
  const loose = lines.filter((line) => !line.kept);
  let best: (PopoverPlace & { cost: number }) | null = null;
  for (const { row, width, height } of sizes) {
    const lefts = [at.left - 8, room.right - width, ...lines.flatMap((line) => [line.left - 11, line.right + 8])];
    for (const left of new Set(lefts.map(Math.round))) for (let top = Math.ceil(room.top); top + height <= room.bottom; top += 1) {
      const box = { left, right: left + width, top, bottom: top + height };
      const under = new Set<Edge>();
      let over = 0;
      for (let grew = true; grew;) {
        grew = false;
        for (const line of loose) if (!under.has(line) && meets(box, line)) {
          under.add(line); grew = true;
          over += line.title ? 1000 : 60;
          box.left = Math.min(box.left, line.left - 4); box.right = Math.max(box.right, line.right + 4);
          box.top = Math.min(box.top, line.top); box.bottom = Math.max(box.bottom, line.bottom);
        }
      }
      if (box.left < room.left || box.right > room.right || box.top < room.top || box.bottom > room.bottom || kept.some((line) => meets(box, line))) continue;
      const cost = over + Math.hypot(Math.max(box.left - at.right, at.left - box.right, 0), Math.max(box.top - at.bottom, at.top - box.bottom, 0));
      if (!best || cost < best.cost) best = { box, row, cost };
    }
  }
  return best && { box: best.box, row: best.row };
}

/** Measures the card and puts the popover where {@link popoverPlace} says. */
export function placeStatePopover(dot: HTMLElement, popover: HTMLElement): void {
  const card = dot.closest<HTMLElement>("[data-kanban-card]");
  if (!card) return;
  const own = card.getBoundingClientRect();
  const view = card.closest(".col-body")?.getBoundingClientRect() ?? own;
  const at = dot.getBoundingClientRect();
  const room = { left: own.left + 4, right: own.right - 4, top: Math.max(own.top + 3, view.top + 3, at.top - REACH), bottom: Math.min(own.bottom - 3, view.bottom - 3, at.bottom + REACH) };
  const lines = inkOf(card, popover).filter((line: Ink) => line.bottom > room.top && line.top < room.bottom)
    .map((line) => ({ left: line.left, right: line.right, top: line.top, bottom: line.bottom, kept: Boolean(line.holder.closest(KEPT)), title: Boolean(line.holder.closest(".bc-title")) }));
  popover.style.cssText = "visibility: hidden";
  const sizes = [false, true].map((row) => {
    popover.toggleAttribute("data-row", row);
    const { width, height } = popover.getBoundingClientRect();
    return { row, width, height };
  });
  const best = popoverPlace(at, room, lines, sizes);
  popover.toggleAttribute("data-row", best?.row ?? false);
  popover.style.cssText = best ? `left: ${best.box.left - at.left}px; top: ${best.box.top - at.top}px; min-width: ${best.box.right - best.box.left}px; min-height: ${best.box.bottom - best.box.top}px` : "";
}
