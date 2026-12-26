/*
 * The full-autonomy snake around the seat tick switch, as geometry the
 * compositor can run (docs/design/full-autonomy-mode.md §2.3).
 *
 * The look is unchanged. The snake is SNAKE_LAYERS strokes that share a head,
 * each at SNAKE_ALPHA opacity. Layer k is SNAKE_LENGTH × (1 − α)^k per cent of
 * the outline long, so where n layers overlap the stroke reads 1 − (1 − α)^n.
 * The opacity falls about evenly from the head (≈0.96) to nothing at the tail.
 *
 * Those strokes used to be SVG dashes animated on `stroke-dashoffset`. That
 * property is painted on the main thread every frame, so the snake froze
 * whenever the main thread was busy, and a streaming seat conversation keeps
 * it busy. Here the same stroke is made of short straight beads. Each bead is
 * an element moved only by `transform`, which the compositor animates on its
 * own thread. A bead's keyframes are `translate(x, y) rotate(θ) translate(0,
 * −r)`. Along a straight edge only x moves, and around a rounded end only θ
 * turns, so every function list matches and the bead keeps a constant speed.
 *
 * The beads overlap. Every point of the snake is covered by exactly
 * SNAKE_OVERLAP of them, because beads butted end to end leave seams at their
 * joins. A bead's own opacity is chosen so the stack of SNAKE_OVERLAP beads
 * over a point reads what the layered strokes read there.
 */

export const SNAKE_LENGTH = 24;
export const SNAKE_LAYERS = 40;
export const SNAKE_ALPHA = 0.08;
/** One lap of the outline. */
export const SNAKE_LAP_MS = 4000;
/** How many beads cover each point of the snake. */
export const SNAKE_OVERLAP = 3;
/** The bead spacing aimed for, in pixels. */
const SNAKE_STEP_PX = 1.5;
/** The stroke's width, and so the radius of its round caps. */
export const SNAKE_STROKE = 2;

/** How many of the layered strokes reach `behind` per cent of a lap back from the head. */
export function snakeLayersAt(behind: number): number {
  let count = 0;
  for (let layer = 0; layer < SNAKE_LAYERS; layer++) if (SNAKE_LENGTH * (1 - SNAKE_ALPHA) ** layer >= behind) count++;
  return count;
}

/** The layered strokes' opacity `behind` per cent of a lap back from the head. */
export function snakeOpacityAt(behind: number): number {
  return 1 - (1 - SNAKE_ALPHA) ** snakeLayersAt(behind);
}

export interface SnakeOutline {
  /** The track's border box, which the ring traces 1 px inside. */
  width: number;
  height: number;
  /** The length of the stroke's centre line, in pixels. */
  perimeter: number;
  /** The rounded ends' radius. */
  radius: number;
  keyframes: Keyframe[];
}

/** The outline the SVG ring drew: a rect at (1, 1), `width − 2` by
    `height − 2`, with fully rounded ends, starting at the left end of the top
    edge and running clockwise. Null for a box too small to trace. */
export function snakeOutline(width: number, height: number): SnakeOutline | null {
  if (!(width > 2 && height > 2) || width < height) return null;
  const radius = (height - 2) / 2;
  const straight = width - height;
  const bend = Math.PI * radius;
  const perimeter = 2 * straight + 2 * bend;
  const left = 1 + radius;
  const right = left + straight;
  const at = (x: number, turn: number): string => `translate(${round(x)}px, ${round(1 + radius)}px) rotate(${turn}deg) translate(0px, ${round(-radius)}px)`;
  return {
    width,
    height,
    perimeter,
    radius,
    keyframes: [
      { offset: 0, transform: at(left, 0) },
      { offset: straight / perimeter, transform: at(right, 0) },
      { offset: (straight + bend) / perimeter, transform: at(right, 180) },
      { offset: (2 * straight + bend) / perimeter, transform: at(left, 180) },
      { offset: 1, transform: at(left, 360) },
    ],
  };
}

/** The point and heading `distance` pixels along the outline from its start:
    what the keyframes put a bead's centre on, for the tests and the driver. */
export function snakePointAt(outline: SnakeOutline, distance: number): { x: number; y: number; heading: number } {
  const { width, height, radius, perimeter } = outline;
  const straight = width - height;
  const bend = Math.PI * radius;
  const left = 1 + radius;
  const centre = 1 + radius;
  let along = ((distance % perimeter) + perimeter) % perimeter;
  if (along <= straight) return { x: left + along, y: centre - radius, heading: 0 };
  along -= straight;
  if (along <= bend) {
    const turn = along / radius;
    return { x: left + straight + radius * Math.sin(turn), y: centre - radius * Math.cos(turn), heading: (turn * 180) / Math.PI };
  }
  along -= bend;
  if (along <= straight) return { x: left + straight - along, y: centre + radius, heading: 180 };
  along -= straight;
  const turn = Math.PI + along / radius;
  return { x: left + radius * Math.sin(turn), y: centre - radius * Math.cos(turn), heading: (turn * 180) / Math.PI };
}

/** The box every bead is drawn in, in CSS pixels: whole, and a whole number of
    device pixels at the common densities (1, 1.25, 1.5, 1.75, 2), so neither
    its edges nor its centre are snapped to a pixel. Its length on screen comes
    from a `scaleX` in the transform, which the compositor applies exactly.
    Beads sized in layout had their fractional ends snapped, and the overlaps
    that left at every join showed as stripes. */
export const SNAKE_BEAD_BOX = 8;

export interface SnakePiece {
  /** A straight piece of the stroke, or a round cap at the head or the tail. */
  kind: "bead" | "cap";
  /** Pixels behind the head where this piece begins and ends; a cap's centre is both. */
  front: number;
  back: number;
  opacity: number;
  /** The horizontal scale of the SNAKE_BEAD_BOX a bead is drawn in; 1 for a cap. */
  scale: number;
  /** Where in the lap this piece's centre is at time 0, from 0 to 1. */
  phase: number;
}

/**
 * The pieces that draw the snake on `outline`. The head is SNAKE_LENGTH per
 * cent of a lap into the outline at time 0, as the dashes' head was.
 *
 * The snake's body is cut into slots of about SNAKE_STEP_PX. Bead i covers
 * slots i − OVERLAP + 1 through i, clipped to the body, so every slot lies
 * under exactly OVERLAP beads, the first and last included. A bead's
 * transmission is the layered strokes' at its centre to the power 1/OVERLAP,
 * so the stack over a slot multiplies back to the layered value there,
 * smoothed over the beads' length. The round caps the dashes had are two
 * discs of the stroke's width: at the head, where all the layers' caps
 * stacked, and at the tail, where only the longest layer's did.
 */
export function snakePieces(outline: SnakeOutline): SnakePiece[] {
  const body = (SNAKE_LENGTH / 100) * outline.perimeter;
  const slots = Math.max(SNAKE_OVERLAP, Math.round(body / SNAKE_STEP_PX));
  const step = body / slots;
  const phaseOf = (behind: number) => ((((body - behind) / outline.perimeter) % 1) + 1) % 1;
  const pieces: SnakePiece[] = [];
  for (let index = 0; index < slots + SNAKE_OVERLAP - 1; index++) {
    const front = Math.max(0, (index - SNAKE_OVERLAP + 1) * step);
    const back = Math.min(body, (index + 1) * step);
    const middle = (front + back) / 2;
    const transmission = (1 - snakeOpacityAt((middle / outline.perimeter) * 100)) ** (1 / SNAKE_OVERLAP);
    pieces.push({ kind: "bead", front, back, opacity: 1 - transmission, scale: (back - front) / SNAKE_BEAD_BOX, phase: phaseOf(middle) });
  }
  pieces.push({ kind: "cap", front: 0, back: 0, opacity: snakeOpacityAt(0), scale: 1, phase: phaseOf(0) });
  pieces.push({ kind: "cap", front: body, back: body, opacity: SNAKE_ALPHA, scale: 1, phase: phaseOf(body) });
  return pieces;
}

/** The keyframes one piece runs: the lap's, with a bead's length as a scale along its heading. */
export function snakeKeyframes(outline: SnakeOutline, piece: SnakePiece): Keyframe[] {
  if (piece.kind === "cap") return outline.keyframes;
  return outline.keyframes.map(frame => ({ ...frame, transform: `${frame.transform} scaleX(${round(piece.scale)})` }));
}

/** A piece's transform at time 0, for a host that runs no animation. */
export function snakeRestingTransform(outline: SnakeOutline, piece: SnakePiece): string {
  const { x, y, heading } = snakePointAt(outline, piece.phase * outline.perimeter);
  return `translate(${round(x)}px, ${round(y)}px) rotate(${round(heading)}deg)${piece.kind === "bead" ? ` scaleX(${round(piece.scale)})` : ""}`;
}

function round(value: number): number {
  return Math.round(value * 10000) / 10000;
}
