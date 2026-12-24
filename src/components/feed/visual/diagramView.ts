import { DIAGRAM_BOXES, type DiagramBox } from "@/diagram-frame/protocol";

/*
 * How much of a drawing is shown, and from where. All lengths are CSS px; a
 * drawing's own lengths are at full size, before any scale.
 */

/** A diagram's labels are drawn at 13 px and are never shown under 11 px: a drawing that would need more shrinking keeps this scale and scrolls sideways instead. */
export const DIAGRAM_LABEL_FLOOR = 11 / 13;

/**
 * The scale a drawing of this width is shown at in this room: whole when that
 * keeps its labels at the floor or above, and at the floor, scrolling
 * sideways, when it would not.
 */
export function shownScale(width: number, room: number | null): { scale: number; fits: boolean } {
  if (room === null) return { scale: 1, fits: true };
  const fits = width * DIAGRAM_LABEL_FLOOR <= room;
  return { scale: fits ? Math.min(1, room / width) : DIAGRAM_LABEL_FLOOR, fits };
}

/** The widest a drawing may be and still be shown whole in this room. */
export const drawingRoom = (room: number): number => Math.floor(room / DIAGRAM_LABEL_FLOOR);

/** The boxes a reply names, held to plain numbers inside the drawing: the frame's answer is not trusted. */
export function readBoxes(value: unknown, width: number, height: number): DiagramBox[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, DIAGRAM_BOXES).filter((box): box is DiagramBox => (
    Array.isArray(box) && box.length === 4 && box.every((side) => Number.isFinite(side))
    && box[2] > 0 && box[3] > 0 && box[0] >= -1 && box[1] >= -1 && box[0] + box[2] <= width + 2 && box[1] + box[3] <= height + 2
  ));
}

/** A view begins at the drawing's top when a whole box stands within this many px of it. */
const TOP = 40;

/**
 * Where a view narrower than the drawing opens. Its first whole box stands at
 * the drawing's top, so the reader's first screen is no blank strip; of such
 * places, the one that shows the most whole boxes, cuts the fewest, and has
 * nothing cut at its left edge. `soft` is what an edge that hides more covers
 * with its fade; `spare` is how far the view may go past the drawing's right
 * side to leave a cut box out at its left.
 */
export function openingLeft(boxes: readonly DiagramBox[], width: number, view: number, soft = 0, spare = 0): number {
  const end = Math.max(0, width - view);
  const last = end > 0 ? end + spare : 0;
  const top = Math.min(...boxes.map(([, y]) => y));
  let best = { left: 0, high: false, score: -Infinity };
  for (const start of [0, end, ...boxes.flatMap(([x, , wide]) => [x - soft - 6, x + wide - soft + 1, x + wide + soft + 6 - view])]) {
    const left = Math.round(Math.max(0, Math.min(last, start)));
    const from = left > 0 ? left + soft : 0;
    const to = left < end ? left + view - soft : width;
    let score = 0;
    let high = false;
    for (const [x, y, wide] of boxes) {
      if (x + wide <= from || x >= to) continue;
      const whole = x >= from && x + wide <= to;
      score += whole ? 2 : x < from ? -4 : -1;
      high ||= whole && y - top <= TOP;
    }
    if (high !== best.high ? high : score > best.score || (score === best.score && left < best.left)) best = { left, high, score };
  }
  return best.left;
}
