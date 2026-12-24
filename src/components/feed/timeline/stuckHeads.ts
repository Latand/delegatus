import { firstRowPastTop, readingRows } from "../scrollMemory";

/* An answer's head sticks to the feed's top edge while its answer crosses it.
   The browser works out every sticky element in every frame of a scroll,
   wherever it stands, and the phone lays out all rows of a long conversation.
   So on the phone only the heads around that edge are sticky; in the others
   the same head stands in its place, and looks the same. */

/** Rows made sticky on each side of the edge. Each change is a layout, so
    there are enough of them for a good while of reading. */
const AROUND = 80;
/** They are chosen again once fewer than this are left ahead: more than one
    frame of a flick passes. */
const LEFT = 20;
/** A feed that flies this far in one frame shows no head long enough to read:
    the heads are chosen when it slows down. */
const FLYING_PX = 400;
const SLOWED_MS = 100;
const MARK = "data-near-top";
const flight = new WeakMap<HTMLElement, { top: number; slowed: ReturnType<typeof setTimeout> | null }>();
const marked = new WeakMap<HTMLElement, ReadonlySet<Element>>();

/** The row `count` rows away, and every row on the way to it. */
function walk(row: Element, step: "previousElementSibling" | "nextElementSibling", count: number, visit?: (row: Element) => void): Element {
  let at = row;
  for (let left = count; left > 0; left -= 1) {
    const next = at[step];
    if (!next) break;
    visit?.(next);
    at = next;
  }
  return at;
}

/** `landed` is for a feed put in its place at once: it is not in flight. */
export function stickHeadsNearTop(scroller: HTMLElement, landed = false): void {
  const top = scroller.scrollTop;
  const before = flight.get(scroller);
  if (before?.slowed) clearTimeout(before.slowed);
  const flying = !landed && before !== undefined && Math.abs(top - before.top) > FLYING_PX;
  flight.set(scroller, { top, slowed: flying ? setTimeout(() => stickHeadsNearTop(scroller), SLOWED_MS) : null });
  if (flying) return;
  const row = firstRowPastTop(readingRows(scroller), scroller.getBoundingClientRect().top);
  const was = marked.get(scroller);
  if (row && was?.has(row) && was.has(walk(row, "previousElementSibling", LEFT)) && was.has(walk(row, "nextElementSibling", LEFT))) return;
  const near = new Set<Element>(row ? [row] : []);
  if (row) for (const step of ["previousElementSibling", "nextElementSibling"] as const) walk(row, step, AROUND, (next) => near.add(next));
  for (const old of was ?? []) if (!near.has(old)) old.removeAttribute(MARK);
  for (const now of near) if (!was?.has(now)) now.setAttribute(MARK, "");
  marked.set(scroller, near);
}
