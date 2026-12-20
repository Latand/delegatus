import { expect, test } from "bun:test";

import {
  SNAKE_LENGTH,
  SNAKE_OVERLAP,
  snakeBeads,
  snakeOpacityAt,
  snakeOutline,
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
    const beads = snakeBeads(outline);
    const body = (SNAKE_LENGTH / 100) * outline.perimeter;
    for (let behind = 0.01; behind < body; behind += 0.07) {
      const over = beads.filter(bead => bead.front <= behind && behind < bead.back);
      expect(over.length).toBe(SNAKE_OVERLAP);
      const opacity = 1 - over.reduce((left, bead) => left * (1 - bead.opacity), 1);
      expect(Math.abs(opacity - snakeOpacityAt((behind / outline.perimeter) * 100))).toBeLessThanOrEqual(0.06);
    }
    /* The head reads as the layered strokes' head, about 0.96, and the tail falls to the last layer's 0.08 or below. */
    const head = 1 - beads.filter(bead => bead.capFront).reduce((left, bead) => left * (1 - bead.opacity), 1);
    expect(head).toBeGreaterThan(0.95);
    const tail = 1 - beads.filter(bead => bead.capBack).reduce((left, bead) => left * (1 - bead.opacity), 1);
    expect(tail).toBeLessThanOrEqual(0.09);
    expect(beads.every(bead => bead.opacity > 0 && bead.opacity < 1)).toBe(true);
  }
});

test("at time 0 the head is SNAKE_LENGTH per cent into the lap, as the dashes' head was", () => {
  for (const [width, height] of TRACKS) {
    const outline = snakeOutline(width, height)!;
    const beads = snakeBeads(outline);
    const leading = beads.filter(bead => bead.capFront);
    expect(leading.length).toBe(SNAKE_OVERLAP);
    for (const bead of leading) {
      /* A leading bead's front cap ends one stroke radius past the head. */
      const front = bead.phase * outline.perimeter + bead.length / 2;
      expect(front).toBeCloseTo((SNAKE_LENGTH / 100) * outline.perimeter + 1, 6);
    }
    /* Each bead rests where its keyframes start it, on the outline. */
    for (const bead of beads) {
      const resting = place(snakeRestingTransform(outline, bead));
      const exact = snakePointAt(outline, bead.phase * outline.perimeter);
      expect(Math.hypot(resting.x - exact.x, resting.y - exact.y)).toBeLessThan(0.01);
    }
  }
});

test("a box too small to trace draws no snake", () => {
  expect(snakeOutline(0, 0)).toBeNull();
  expect(snakeOutline(2, 24)).toBeNull();
  expect(snakeOutline(112, 2)).toBeNull();
  expect(snakeOutline(20, 24)).toBeNull();
  expect(snakeOutline(24, 24)!.keyframes.map(frame => frame.offset)).toEqual([0, 0, 0.5, 0.5, 1]);
});
