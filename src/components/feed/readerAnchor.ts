import { firstRowPastTop, readingRows } from "./scrollMemory";

/* The place being read, and how far the page moved under it. */

export interface ViewportAnchor {
  path: string;
  key: string;
  offset: number;
}

export function feedRows(scroller: HTMLElement): HTMLElement[] {
  return Array.from(scroller.querySelectorAll<HTMLElement>("[data-feed-key]"));
}

export function viewportAnchor(scroller: HTMLElement, path: string): ViewportAnchor | null {
  const viewportTop = scroller.getBoundingClientRect().top;
  const row = firstRowPastTop(readingRows(scroller), viewportTop);
  const key = row?.dataset.feedKey;
  return row && key ? { path, key, offset: row.getBoundingClientRect().top - viewportTop } : null;
}

export function rowForAnchor(scroller: HTMLElement, key: string): HTMLElement | null {
  /* The browser's own attribute lookup, not a pass over every row in script. */
  return scroller.querySelector<HTMLElement>(`[data-feed-key="${key.replace(/["\\]/g, "\\$&")}"]`);
}

/* The reader's own anchor: the row at the top edge, plus the block inside it
   that the edge crosses. A message or a tool run can be taller than the
   screen, and the reader rests deep inside it; a late image above the reader
   in that same row leaves the row's top where it was, so only the block
   under the reader can say that the content moved. The block is held as an
   element, never in the scroll memory, which outlives the page's nodes.

   Offsets are in the scroller's own layout pixels, the unit of `scrollTop`.
   A pane under the canvas's zoom changes every rectangle without a scroll
   event, so an offset kept in window pixels would read the next zoom as the
   content having moved. */
export interface ReaderAnchor {
  path: string;
  key: string;
  offset: number;
  /** The row itself: a live row's key changes when its record lands. */
  row: HTMLElement;
  inner: { el: Element | Text; offset: number } | null;
}

/** On-screen height over layout height: 1 on the phone, below 1 for a pane
    under the canvas's zoom. */
export function layoutScale(scroller: HTMLElement): number {
  const scale = scroller.offsetHeight ? scroller.getBoundingClientRect().height / scroller.offsetHeight : 1;
  return scale > 0 ? scale : 1;
}

/** A closed `<details>` leaves its summary's other label in the DOM with no
    box, and its rectangle then reads as zeros. */
export function hasBox(el: Element | Text): boolean {
  return boxed(el).getClientRects().length > 0;
}

const isText = (node: Node): node is Text => node.nodeType === 3;

/** Plain words have no element of their own: their box is their range's. */
function boxed(el: Element | Text): Element | Range {
  if (!isText(el)) return el;
  const range = el.ownerDocument.createRange();
  range.selectNodeContents(el);
  return range;
}

function topOf(el: Element | Text): number {
  return boxed(el).getBoundingClientRect().top;
}

const INNER_DEPTH = 10;
const STUCK = ".tl-node, .tl-head";
const INNER_CHILD_CAP = 400;

function innerBlock(row: HTMLElement, top: number, scale: number): { el: Element; offset: number } | null {
  let node: Element = row;
  for (let depth = 0; depth < INNER_DEPTH; depth += 1) {
    if (!node.children.length || node.children.length > INNER_CHILD_CAP) break;
    /* An answer's head sticks to the top edge and says nothing of the text
       that moves under it. */
    const next = firstRowPastTop(Array.from(node.children).filter((child) => !child.matches(STUCK)), top);
    if (!next) break;
    /* Only a block laid out in flow can anchor: an inline run has no box of
       its own, and a sticky or positioned one does not move with the content. */
    const style = getComputedStyle(next);
    if (style.display === "inline" || style.display === "contents" || (style.position !== "static" && style.position !== "relative")) break;
    node = next;
  }
  return node === row ? null : { el: node, offset: (node.getBoundingClientRect().top - top) / scale };
}

const FIGURE = ".tl-prose > [data-feed-component], .tl-prose > [data-feed-component-reserved], .tl-prose > [data-feed-component-open]";

/** The words under a figure the top edge crosses. A figure takes its own height
    late (a diagram once it is drawn, a block once it closes), and with its top
    off the screen it is the text below it that is being read. */
function underFigure(row: HTMLElement, inner: Element | null, next: HTMLElement | undefined, top: number, height: number): { row: HTMLElement; el: Element | Text | null } | null {
  const figure = inner?.closest(FIGURE);
  if (!figure || !row.contains(figure) || topOf(figure) >= top) return null;
  const read = (el: Element | Text) => topOf(el) < top + height;
  for (let el = figure.nextSibling as Element | Text | null; el; el = el.nextSibling as Element | Text | null) {
    if ((isText(el) && !el.data.trim()) || !hasBox(el)) continue;
    return read(el) ? { row, el } : null;
  }
  return next && hasBox(next) && read(next) ? { row: next, el: null } : null;
}

export function readerAnchorAt(scroller: HTMLElement, path: string): ReaderAnchor | null {
  const viewportTop = scroller.getBoundingClientRect().top;
  const rows = readingRows(scroller);
  const row = firstRowPastTop(rows, viewportTop);
  const scale = layoutScale(scroller);
  if (!row?.dataset.feedKey) return null;
  const inner = innerBlock(row, viewportTop, scale);
  const at = (el: Element | Text) => (topOf(el) - viewportTop) / scale;
  const under = underFigure(row, inner?.el ?? null, rows[rows.indexOf(row) + 1], viewportTop, scroller.clientHeight * scale);
  const held = under?.row ?? row;
  return { path, key: held.dataset.feedKey ?? row.dataset.feedKey, offset: at(held), row: held, inner: under ? under.el && { el: under.el, offset: at(under.el) } : inner };
}

/** The anchor of a press on a control that stands under the text it closes
    (`data-closes-above`): the control itself, because the row's top is off the
    screen and what is read next starts at the control. Null while the row's top
    is in sight, where the row keeps the place. */
export function closingAnchor(scroller: HTMLElement, control: Element, path: string): ReaderAnchor | null {
  const row = control.closest<HTMLElement>("[data-feed-key]");
  const top = scroller.getBoundingClientRect().top;
  if (!row?.dataset.feedKey || row.getBoundingClientRect().top >= top) return null;
  const scale = layoutScale(scroller);
  return { path, key: row.dataset.feedKey, offset: (row.getBoundingClientRect().top - top) / scale, row,
    inner: { el: control, offset: (control.getBoundingClientRect().top - top) / scale } };
}

/** How far the reader's anchor has moved from where it was taken, in layout
    pixels. A block with no box is as good as gone and the row stands in for
    it; null when neither the block nor its row can say. */
export function anchorDrift(scroller: HTMLElement, anchor: ReaderAnchor): number | null {
  if (!hasBox(scroller)) return null;
  const top = scroller.getBoundingClientRect().top;
  const scale = layoutScale(scroller);
  const inner = anchor.inner;
  if (inner && inner.el.isConnected && scroller.contains(inner.el) && hasBox(inner.el)) {
    return (topOf(inner.el) - top) / scale - inner.offset;
  }
  const row = anchor.row.isConnected && scroller.contains(anchor.row) ? anchor.row : rowForAnchor(scroller, anchor.key);
  return row && hasBox(row) ? (row.getBoundingClientRect().top - top) / scale - anchor.offset : null;
}

/** The anchor after the reader's own travel of `distance` layout pixels. */
export function anchorAfterTravel(anchor: ReaderAnchor, distance: number): ReaderAnchor {
  return {
    ...anchor,
    offset: anchor.offset - distance,
    inner: anchor.inner && { el: anchor.inner.el, offset: anchor.inner.offset - distance },
  };
}

/** Where the feed's content ends, in the scroller's layout pixels, with the
    padding it keeps under the last row. A blank held below it
    (`tailSpacer`) is not counted. */
export function contentEnd(scroller: HTMLElement, content: HTMLElement): number {
  const scale = layoutScale(scroller);
  const top = scroller.getBoundingClientRect().top + scroller.clientTop * scale;
  const padding = Number.parseFloat(getComputedStyle(scroller).paddingBottom) || 0;
  return (content.getBoundingClientRect().bottom - top) / scale + scroller.scrollTop + padding;
}

/** Where a followed feed stands: its first visible row, how far that row is
    from the top edge, and how much content is under the row's top. */
export interface FollowedPlace {
  el: HTMLElement;
  offset: number;
  below: number;
  height: number;
  /** Blank under the last row already keeps this place. */
  held: boolean;
  /** The conversation's first row is in view, and it stays there. */
  start: boolean;
}

export function followedPlace(scroller: HTMLElement, content: HTMLElement, held: boolean): FollowedPlace | null {
  if (!hasBox(scroller)) return null;
  const top = scroller.getBoundingClientRect().top, scale = layoutScale(scroller);
  /* A row with a hair left under the edge has left the screen. */
  const el = firstRowPastTop(Array.from(content.children) as HTMLElement[], top + scale);
  if (!el || !hasBox(el)) return null;
  const offset = (el.getBoundingClientRect().top - top) / scale;
  return { el, offset, below: contentEnd(scroller, content) - scroller.scrollTop - offset, height: scroller.clientHeight, held, start: scroller.scrollTop <= 0 };
}

/**
 * Where a followed feed has to stand so a fold moves nothing. Rows that fold
 * take their height from under the text above them, and a feed glued to its end
 * would pull that text down. `stay` is the offset that keeps the place, `blank`
 * what is missing under the last row to reach it. Null: glue as usual.
 */
export function keptPlace(scroller: HTMLElement, content: HTMLElement, place: FollowedPlace): { stay: number; blank: number } | null {
  if (place.height !== scroller.clientHeight || !content.contains(place.el) || !hasBox(place.el)) return null;
  const scale = layoutScale(scroller);
  const box = place.el.getBoundingClientRect();
  /* The row that folded is itself above the edge: nothing over it was read. */
  if (place.offset + box.height / scale <= 1) return null;
  const at = (box.top - scroller.getBoundingClientRect().top) / scale;
  const end = contentEnd(scroller, content);
  /* At the start nothing is above the place: a row that lands there is shown. */
  const stay = place.start ? 0 : scroller.scrollTop + at - place.offset;
  if (!place.held && end - scroller.scrollTop - at >= place.below - 1) return { stay, blank: Math.min(0, stay + scroller.clientHeight - end) };
  return { stay, blank: stay + scroller.clientHeight - end };
}
