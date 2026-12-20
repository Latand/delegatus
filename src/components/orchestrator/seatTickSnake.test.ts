import { expect, test } from "bun:test";

import {
  SNAKE_ALPHA,
  SNAKE_BEAD_BOX,
  SNAKE_LENGTH,
  SNAKE_OVERLAP,
  snakeKeyframes,
  snakeOpacityAt,
  snakeOutline,
  snakePieces,
  snakePointAt,
  snakeRestingTransform,
  type SnakeOutline,
} from "./seatTickSnake";

/* The track sizes the ring is drawn on: the desktop pill, the phone pill, and
   a desktop pill whose host gave up the word and shortened its travel. */
const TRACKS = [[112, 24], [118, 36], [98, 24]] as const;

/** Reads a transform the keyframes or the resting state wrote back into a point and a heading. */
function place(transform: string) {
  const [x, y, turn, , lift] = [...transform.matchAll(/-?\d+(?:\.\d+)?/g)].map(match => Number(match[0]));
  if (lift === undefined) return { x: x!, y: y!, heading: turn! };
  const offset = lift;
  const angle = (turn! * Math.PI) / 180;
  return { x: x! - offset * Math.sin(angle), y: y! + offset * Math.cos(angle), heading: turn! };
}

function interpolate(outline: SnakeOutline, fraction: number) {
  const frames = outline.keyframes;
  const after = frames.findIndex(frame => (frame.offset as number) >= fraction);
  const end = frames[Math.max(1, after)]!;
  const start = frames[Math.max(1, after) - 1]!;
  const span = (end.offset as number) - (start.offset as number);
  const share = span === 0 ? 0 : (fraction - (start.offset as number)) / span;
  const numbers = (frame: Keyframe) => [...String(frame.transform).matchAll(/-?\d+(?:\.\d+)?/g)].map(match => Number(match[0]));
  const [a, b] = [numbers(start), numbers(end)];
  const mixed = a.map((value, index) => value + (b[index]! - value) * share);
  return place(`translate(${mixed[0]}px, ${mixed[1]}px) rotate(${mixed[2]}deg) translate(0px, ${mixed[4]}px)`);
}

test("the keyframes trace the SVG ring's outline at a constant speed", () => {
  for (const [width, height] of TRACKS) {
    const outline = snakeOutline(width, height)!;
    const radius = (height - 2) / 2;
    expect(outline.perimeter).toBeCloseTo(2 * (width - height) + 2 * Math.PI * radius, 6);
    /* The ring starts where an SVG rect's outline starts: the top edge's left end. */
    expect(snakePointAt(outline, 0)).toMatchObject({ x: 1 + radius, y: 1, heading: 0 });
    let previous = interpolate(outline, 0);
    for (let step = 1; step <= 400; step++) {
      const fraction = step / 400;
      const point = interpolate(outline, fraction);
      const exact = snakePointAt(outline, fraction * outline.perimeter);
      /* On the outline, every 1/400 of the lap. */
      expect(Math.hypot(point.x - exact.x, point.y - exact.y)).toBeLessThan(0.01);
      /* And the same distance each step: a chord of one step's arc. */
      const moved = Math.hypot(point.x - previous.x, point.y - previous.y);
      expect(moved).toBeLessThanOrEqual(outline.perimeter / 400 + 0.01);
      expect(moved).toBeGreaterThan(outline.perimeter / 400 - 0.05);
      previous = point;
    }
  }
});

test("every point of the snake lies under the same number of beads, and they read what the layered strokes read", () => {
  for (const [width, height] of TRACKS) {
    const outline = snakeOutline(width, height)!;
    const pieces = snakePieces(outline);
    const beads = pieces.filter(piece => piece.kind === "bead");
    const body = (SNAKE_LENGTH / 100) * outline.perimeter;
    for (let behind = 0.01; behind < body; behind += 0.07) {
      const over = beads.filter(bead => bead.front <= behind && behind < bead.back);
      expect(over.length).toBe(SNAKE_OVERLAP);
      const opacity = 1 - over.reduce((left, bead) => left * (1 - bead.opacity), 1);
      expect(Math.abs(opacity - snakeOpacityAt((behind / outline.perimeter) * 100))).toBeLessThanOrEqual(0.06);
    }
    expect(beads.every(bead => bead.opacity > 0 && bead.opacity < 1)).toBe(true);
    /* A bead's drawn length is its box scaled along its heading. */
    for (const bead of beads) expect(bead.scale * SNAKE_BEAD_BOX).toBeCloseTo(bead.back - bead.front, 9);
    /* The head's cap reads as all the layers' caps stacked, the tail's as the longest layer's alone. */
    const caps = pieces.filter(piece => piece.kind === "cap");
    expect(caps.map(cap => [cap.front, cap.scale])).toEqual([[0, 1], [body, 1]]);
    expect(caps[0]!.opacity).toBeCloseTo(1 - (1 - SNAKE_ALPHA) ** 40, 9);
    expect(caps[1]!.opacity).toBe(SNAKE_ALPHA);
  }
});

test("at time 0 the head is SNAKE_LENGTH per cent into the lap, as the dashes' head was", () => {
  for (const [width, height] of TRACKS) {
    const outline = snakeOutline(width, height)!;
    const pieces = snakePieces(outline);
    const head = (SNAKE_LENGTH / 100) * outline.perimeter;
    for (const piece of pieces) {
      /* Each piece's centre sits as far behind the head as its place in the body says. */
      expect(piece.phase * outline.perimeter).toBeCloseTo(head - (piece.front + piece.back) / 2, 6);
      /* It rests where its keyframes start it, on the outline. */
      const resting = place(snakeRestingTransform(outline, piece));
      const exact = snakePointAt(outline, piece.phase * outline.perimeter);
      expect(Math.hypot(resting.x - exact.x, resting.y - exact.y)).toBeLessThan(0.01);
    }
  }
});

test("a bead's keyframes are the lap's with its length as a scale along its heading; a cap runs the lap's own", () => {
  const outline = snakeOutline(112, 24)!;
  const [bead] = snakePieces(outline);
  const cap = snakePieces(outline).find(piece => piece.kind === "cap")!;
  expect(snakeKeyframes(outline, cap)).toEqual(outline.keyframes);
  const frames = snakeKeyframes(outline, bead!);
  expect(frames.map(frame => frame.offset)).toEqual(outline.keyframes.map(frame => frame.offset));
  for (const [index, frame] of frames.entries()) {
    expect(String(frame.transform)).toBe(`${outline.keyframes[index]!.transform} scaleX(${Math.round(bead!.scale * 10000) / 10000})`);
  }
});

test("a box too small to trace draws no snake", () => {
  expect(snakeOutline(0, 0)).toBeNull();
  expect(snakeOutline(2, 24)).toBeNull();
  expect(snakeOutline(112, 2)).toBeNull();
  expect(snakeOutline(20, 24)).toBeNull();
  expect(snakeOutline(24, 24)!.keyframes.map(frame => frame.offset)).toEqual([0, 0, 0.5, 0.5, 1]);
});
