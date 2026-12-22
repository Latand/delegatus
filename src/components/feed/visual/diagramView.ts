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

/**
 * Where a view narrower than the drawing opens: at the place that shows the
 * most whole boxes, cuts the fewest, and has nothing cut at its left edge.
 * `soft` is what an edge that hides more covers with its fade.
 */
export function openingLeft(boxes: readonly DiagramBox[], width: number, view: number, soft = 0): number {
  const last = Math.max(0, width - view);
  let best = { left: 0, score: -Infinity };
  for (const start of [0, last, ...boxes.map(([left]) => left - soft - 6)]) {
    const left = Math.round(Math.max(0, Math.min(last, start)));
    const from = left > 0 ? left + soft : 0;
    const to = left < last ? left + view - soft : width;
    let score = 0;
    for (const [x, , wide] of boxes) {
      if (x + wide <= from || x >= to) continue;
      score += x >= from && x + wide <= to ? 2 : x < from ? -4 : -1;
    }
    if (score > best.score || (score === best.score && left < best.left)) best = { left, score };
  }
  return best.left;
}
