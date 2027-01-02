/**
 * The row a scrolled feed cuts at its top edge (#1978).
 *
 * The phone's conversation scroller starts right under the pane's task strip,
 * so whichever row straddles that edge is drawn sliced against the strip — at
 * rest, with nothing moving. These helpers find that row so the feed can come
 * to rest with the first visible row starting at the edge.
 *
 * A row is a feed row (`[data-feed-key]`, the unit the scroll anchor already
 * uses), or a row inside one: a list item (a run's numbered calls, an
 * answer's bullets) or a tool line. The first one crossing the edge that fits
 * well inside the viewport is aligned, outer before inner, so an opened run
 * taller than the screen hands the edge to the call inside it. When no crossing row fits (one long answer taller than the
 * screen), the fallback is ink: the client rects of the text under the edge,
 * plus the box of a row-sized control there, so at least no line is sliced.
 */

import { firstRowPastTop, readingRows } from "./feed/scrollMemory";

/** How far the straddling ink reaches above the edge (`hidden`) and below it
    (`shown`), in CSS px. Null when no glyph crosses the edge. */
export interface EdgeCut {
  hidden: number;
  shown: number;
}

/* Probe columns across the scroller's content box. A line that starts or ends
   mid-width (a short status line, an indented output) is still crossed by one
   of them; seven keeps the probe a handful of hit tests. */
const PROBE_COLUMNS = [0.04, 0.18, 0.32, 0.5, 0.68, 0.82, 0.96];
/* The coarse-pointer tap target, with room for a label: the tallest control
   that is still a row. */
const MAX_CONTROL_PX = 64;

/* A row taller than this share of the viewport is not aligned whole: moving
   to either of its edges could cost more than half a screen. */
const ROW_FIT = 0.75;
/* A row box has to start at the edge, not near it: half a device pixel above
   still reads as the strip's border cutting it. */
const EXACT = 0.01;
/* The browser keeps scroll offsets on whole CSS pixels while rows lay out on
   fractional ones, so the boundary between two rows can sit up to a pixel
   off any reachable position. A row showing no more than that under the edge
   is its predecessor's sliver, not a visible row; counting it would make the
   feed step back and forth by a pixel forever. */
const SLIVER_PX = 1;

/* Back (revealing the cut row) rounds up, so the row starts below the edge.
   Forward clears the row and its controls to the ink's half-pixel tolerance. */
const backPx = (value: number) => Math.ceil(value - EXACT);

const ROW_SELECTOR = "[data-feed-key], li, [data-tool-row]";
/* Rows of a run or a list sit a few pixels apart; an edge in that gap is on a
   boundary, and the ink fallback must not be asked what it cuts there. */
const ROW_GAP_PX = 8;
const ON_BOUNDARY: EdgeCut = { hidden: 0, shown: 0 };
/* The padding and border a container keeps under its last row. */
const FRAME_PX = 16;

/* The rows an edge reading has to look at, in document order. Feed rows stack
   top to bottom, so the one under the edge is found by bisection: a reading
   costs a handful of layout reads however long the history above the reader
   is, instead of one per row from the first. Measured from the top at every
   rest, a history of thousands of rows held the phone for a second at a time.
   Reading starts one feed row early, so a row between two feed rows (a live
   turn, a deputy) that straddles the edge is still seen. Without feed rows the
   whole list is read. */
function rowsAtEdge(scroller: HTMLElement, feed: HTMLElement[], under: HTMLElement | null): HTMLElement[] {
  const rows = Array.from(scroller.querySelectorAll<HTMLElement>(ROW_SELECTOR));
  const first = feed[Math.max(0, (under ? feed.indexOf(under) : feed.length) - 1)];
  const start = first ? rows.indexOf(first) : 0;
  return start > 0 ? rows.slice(start) : rows;
}

/* An answer's head stays at the feed's top while its text goes by under it, so
   that text comes to rest at the head's lower edge. The answer's own row is
   still aligned to the feed's: `answer` is that row, null while no head
   covers the edge. */
function topEdge(scroller: HTMLElement): { bare: number; edge: number; answer: HTMLElement | null; head: HTMLElement | null; rows: HTMLElement[]; pushed?: EdgeCut } {
  const bare = scroller.getBoundingClientRect().top + scroller.clientTop;
  const feed = readingRows(scroller);
  const under = firstRowPastTop(feed, bare + SLIVER_PX) ?? null;
  const rows = rowsAtEdge(scroller, feed, under);
  const head = under?.querySelector<HTMLElement>("[data-answer-head]");
  if (under && head && under.getBoundingClientRect().top < bare - EXACT) {
    const box = head.getBoundingClientRect();
    /* The end of its answer pushes the head out: the head is what is cut. */
    if (box.top < bare - SLIVER_PX && box.bottom > bare + SLIVER_PX) return { bare, edge: box.bottom, answer: under, head, rows, pushed: { hidden: backPx(bare - box.top), shown: Math.ceil(box.bottom - bare - EXACT) } };
    if (box.top <= bare + SLIVER_PX && box.bottom > bare) return { bare, edge: box.bottom, answer: under, head, rows };
  }
  return { bare, edge: bare, answer: null, head: null, rows };
}

/** The first row crossing the top edge that fits; a zero cut when the edge
    already sits on a row boundary; null when it falls inside a row too tall
    to align, which leaves the edge to the ink. */
export function rowEdgeCut(scroller: HTMLElement): EdgeCut | null {
  if (scroller.scrollHeight <= scroller.clientHeight) return null;
  const top = topEdge(scroller);
  if (top.pushed) return top.pushed;
  const fit = scroller.clientHeight * ROW_FIT;
  /* Crossing rows too tall to align: the rows around the one that fits. */
  const around: number[] = [];
  for (const row of top.rows) {
    const edge = row === top.answer ? top.bare : top.edge;
    const rect = row.getBoundingClientRect();
    if (rect.bottom <= edge + SLIVER_PX) continue;
    /* The next row starts at the edge or a row gap below it: the edge sits on
       a boundary, even when the row around it is too tall to count. */
    if (rect.top >= edge - EXACT) return rect.top - edge <= ROW_GAP_PX ? ON_BOUNDARY : null;
    if (rect.height > fit) {
      around.push(rect.bottom);
      continue;
    }
    /* Leaving forward clears the frame of a row it closes too (a run's card
       ends a few pixels under its last call), or that frame's edge stays
       behind as a sliver of a cut row. */
    let bottom = around.reduce((lowest, end) => (end >= rect.bottom && end - rect.bottom <= FRAME_PX ? Math.max(lowest, end) : lowest), rect.bottom);
    // Negative action margins can put a tap target below its row's box.
    // Leaving that row clears the target too, including fractional pixels.
    for (const control of row.querySelectorAll("button")) {
      const box = control.getBoundingClientRect();
      if (box.height <= MAX_CONTROL_PX && box.bottom - rect.bottom <= FRAME_PX) bottom = Math.max(bottom, box.bottom);
    }
    return { hidden: backPx(edge - rect.top), shown: Math.ceil(bottom - edge - 0.5) };
  }
  return null;
}

/* How far from the edge the ink fallback looks, and so the longest move it
   makes. Every move it chooses lands inside this band, so whatever could
   cross the edge after the move was already counted before it. */
const BAND_PX = 96;
/* A band walk skips any subtree whose box misses the band, and still stops
   here: a long output with highlighting is thousands of spans. */
const MAX_BAND_NODES = 2_000;

type Span = { top: number; bottom: number };

/* A control that is a line of the text it stands in, with a press target
   taller than that line (`data-line-target`): it is read by its words, or the
   target would hold the text line above it as part of one tall control. */
const isControl = (element: Element) => element.tagName === "BUTTON" && !element.hasAttribute("data-line-target");

/* Text lines and row-sized controls that intersect the band, from the
   subtrees of `roots` whose boxes reach it. A line is trimmed to the boxes of
   the overflow containers it sits in below the feed itself (a long output
   scrolls inside its own capped box), so text clipped out of sight is never
   counted as crossing the edge. */
function bandInk(roots: readonly Element[], scroller: Element, low: number, high: number, head?: Element | null): Span[] {
  const spans: Span[] = [];
  const range = document.createRange();
  let visited = 0;
  const keep = (top: number, bottom: number, clip: Span) => {
    const t = Math.max(top, clip.top);
    const b = Math.min(bottom, clip.bottom);
    if (b > t && b > low && t < high) spans.push({ top: t, bottom: b });
  };
  const visit = (element: Element, clip: Span) => {
    if (visited >= MAX_BAND_NODES) return;
    visited += 1;
    const rect = element.getBoundingClientRect();
    /* `display: contents` has no box of its own; its children still do. */
    const boxed = rect.width > 0 || rect.height > 0;
    if (boxed && !(rect.bottom > low && rect.top < high)) return;
    if (isControl(element)) {
      if (rect.height <= MAX_CONTROL_PX) keep(rect.top, rect.bottom, clip);
      return;
    }
    let inner = clip;
    if (boxed && element !== scroller) {
      const style = getComputedStyle(element);
      if (style.overflowY !== "visible") inner = { top: Math.max(clip.top, rect.top), bottom: Math.min(clip.bottom, rect.bottom) };
    }
    if (inner.bottom <= inner.top) return;
    for (const child of element.childNodes) {
      if (child === head) continue;
      if (child.nodeType === Node.TEXT_NODE) {
        if (!child.textContent?.trim()) continue;
        range.selectNodeContents(child);
        for (const line of range.getClientRects()) {
          if (line.height > 0 && line.width > 0) keep(line.top, line.bottom, inner);
        }
      } else if (child.nodeType === Node.ELEMENT_NODE) {
        visit(child as Element, inner);
      }
    }
  };
  /* A root's own overflow ancestors below the feed clip it as well. */
  for (const root of roots) {
    let clip: Span = { top: -Infinity, bottom: Infinity };
    for (let parent = root.parentElement; parent && parent !== scroller; parent = parent.parentElement) {
      if (getComputedStyle(parent).overflowY !== "visible") {
        const box = parent.getBoundingClientRect();
        clip = { top: Math.max(clip.top, box.top), bottom: Math.min(clip.bottom, box.bottom) };
      }
    }
    visit(root, clip);
  }
  return spans;
}

/** The ink crossing the top edge, as the shortest move back (`hidden`) and
    forward (`shown`) that leaves NO line and no control crossing it: moving
    past a cut control can land on a line and aligning that line can cut the
    control again, so both are cleared together. Null when nothing crosses;
    an unreachable direction is Infinity. Moves stay inside the band and
    inside the row being read, so the position they reach is clear by
    construction and the next reading finds nothing to do. `probe: false` is
    for an edge already known to sit on a row boundary: no row crosses it, so
    the probes would only hit the rows' container, and walking that is one
    rectangle per mounted row. Only the controls of the rows beside the edge
    are read then. */
export function inkEdgeCut(scroller: HTMLElement, probe = true): EdgeCut | null {
  if (scroller.scrollHeight <= scroller.clientHeight || typeof document.elementFromPoint !== "function") return null;
  const bounds = scroller.getBoundingClientRect();
  const { edge, head, rows } = topEdge(scroller);
  /* Read the outermost row crossing the edge, the one too tall to align; with
     none, whatever the edge probes hit. */
  let span: Span = { top: -Infinity, bottom: Infinity };
  let roots: Element[] = [];
  /* Rows that end within a frame above the edge, and the one crossing it:
     the only rows whose controls can reach the edge. */
  const near: HTMLElement[] = [];
  for (const row of rows) {
    const rect = row.getBoundingClientRect();
    if (rect.top >= edge) break;
    if (rect.bottom > edge - FRAME_PX) near.push(row);
    if (rect.bottom > edge) {
      roots = [row];
      span = { top: rect.top, bottom: rect.bottom };
      break;
    }
  }
  if (!roots.length && probe) {
    const left = bounds.left + scroller.clientLeft;
    for (const column of PROBE_COLUMNS) {
      const hit = document.elementFromPoint(left + scroller.clientWidth * column, edge + 0.5);
      if (hit && hit !== scroller && scroller.contains(hit) && !roots.includes(hit)) roots.push(hit);
    }
  }
  // Phone action rows have negative margins: a control can cross the edge
  // after its enclosing message has already left it. Include that overhang
  // in the same ink reading, even when the next row starts on a boundary.
  const overhangs: Span[] = [];
  for (const control of new Set(near.flatMap((row) => Array.from(row.querySelectorAll("button"))))) {
    const rect = control.getBoundingClientRect();
    if (!isControl(control) || head?.contains(control) || rect.height > MAX_CONTROL_PX || rect.top >= edge || rect.bottom <= edge) continue;
    overhangs.push({ top: rect.top, bottom: rect.bottom });
    span = { top: Math.min(span.top, rect.top), bottom: Math.max(span.bottom, rect.bottom) };
  }
  const ink = [...bandInk(roots, scroller, edge - BAND_PX, edge + BAND_PX, head), ...overhangs];
  /* After a move of `delta` the edge sits at `edge + delta` in today's
     coordinates; half a pixel of overlap is rounding, not a cut. */
  const crosses = (delta: number) => ink.some((line) => line.top < edge + delta - 0.5 && line.bottom > edge + delta + 0.5);
  if (!crosses(0)) return null;
  let back = Infinity;
  let forward = Infinity;
  for (const line of ink) {
    for (const delta of [Math.floor(line.top - edge + 0.5), Math.ceil(line.bottom - edge - 0.5)]) {
      if (delta === 0 || Math.abs(delta) >= BAND_PX) continue;
      if (edge + delta < span.top || edge + delta > span.bottom) continue;
      if (crosses(delta)) continue;
      if (delta < 0) back = Math.min(back, -delta);
      else forward = Math.min(forward, delta);
    }
  }
  if (back === Infinity && forward === Infinity) return null;
  return { hidden: back, shown: forward };
}

/** The scroll delta that puts a boundary at the top edge: back by the hidden
    part (the row shows whole) or forward by the shown part (it leaves whole),
    whichever is shorter and still inside the scroll range. A row that fits is
    aligned whole; otherwise the ink under the edge. Zero when nothing is cut. */
export function restingDelta(scroller: HTMLElement): number {
  const row = rowEdgeCut(scroller);
  const ink = inkEdgeCut(scroller, row !== ON_BOUNDARY);
  // A whole-row landing must also clear an action overhanging its neighbour.
  const cut = row && (row.hidden || row.shown)
    ? { hidden: Math.max(row.hidden, ink?.hidden ?? 0), shown: Math.max(row.shown, ink?.shown ?? 0) }
    : ink;
  if (!cut) return 0;
  const room = scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop;
  const forward = cut.shown <= room ? cut.shown : Infinity;
  const back = cut.hidden <= scroller.scrollTop ? cut.hidden : Infinity;
  if (forward === Infinity && back === Infinity) return 0;
  return forward <= back ? forward : -back;
}

/* Following the tail, the bottom is pinned, so the edge moves one of two ways:
   back, into the blank space under the last row, while that blank covers it
   and the tail stays inside the follow band; otherwise forward, by a spacer
   under the last row, so the cut row leaves whole and the next one starts at
   the edge. A taller row gives up only the line the edge slices: the rest of
   it is worth more than a blank of its height, above all with the keyboard up. */
const TAIL_BACK_MAX_PX = 40;
/* One line of the phone's feed. */
const TAIL_BLANK_MAX_PX = 44;

export type TailPlan = { back: number } | { spacer: number } | null;

/** How a feed pinned to its tail aligns its top edge. `slack` is the blank
    height between the last row and the viewport's bottom. */
export function tailPlan(scroller: HTMLElement, slack: number): TailPlan {
  const row = rowEdgeCut(scroller);
  /* A row that starts just under the edge does not make it clear: the last
     line of the answer it stands in can still be cut above it. */
  const starts = row === ON_BOUNDARY;
  const whole = !starts && row && (row.hidden <= Math.min(slack, TAIL_BACK_MAX_PX) || row.shown <= TAIL_BLANK_MAX_PX);
  const cut = whole ? row : inkEdgeCut(scroller, !starts);
  if (!cut) return null;
  if (cut.hidden <= Math.min(slack, TAIL_BACK_MAX_PX)) return { back: cut.hidden };
  return cut.shown > 0 && cut.shown !== Infinity ? { spacer: cut.shown } : null;
}
