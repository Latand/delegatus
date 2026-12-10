/*
 * The vocabulary of both explainer shows (docs/design/onboarding-explainers,
 * §4, §11.1). A slide is a declarative final picture: items and arrows at
 * stage pixels. `stageItems.tsx` draws it, `stageMotion.ts` lays the movement
 * over it, and `orchestratorShow.ts` and `legatusShow.ts` are the storyboards.
 *
 *   - an item that was not on the previous slide enters at `at` ms: it rises,
 *     fades, pops, travels from `from` or along `path`, unfolds out of another
 *     box (`morph`, the film's card on its arc, §4.6) or opens as an iris;
 *   - an item that stood on the previous slide at another place glides there;
 *   - a transient (`until`) exists only while the slide plays; one that stood
 *     on the previous slide is there from the first frame;
 *   - a standing item keeps its id only while it keeps its look: one that
 *     replaces another at `at` has an id of its own, and the other is a
 *     transient until then.
 *
 * Under reduced motion nothing animates and transients are never drawn, so
 * every slide shows its final picture at once (design §9.4).
 */

import type { Words } from "./words";

export type Pt = [number, number];
/** A box by its centre and size, in stage pixels. */
export type Box = { x: number; y: number; w: number; h: number };
export type Tone = "accent" | "success" | "warning" | "muted";
export const TONE_STROKE: Record<Tone, string> = { accent: "var(--color-accent)", success: "var(--color-success)", warning: "var(--color-warning)", muted: "var(--color-muted)" };
export type Face = "you" | "orchestrator" | "builder" | "reviewer" | "legatus";

/** A box unfolding out of another (the film's card on its arc), or folding back into it. */
export type Morph = { other: Box; at?: number; dur?: number; back?: boolean; skin?: "accent" | "paper"; skinText?: string; apex?: number; tilts?: number[] };

type Base = {
  id: string;
  /** The map part this item is (design table 5.1): the closing map is the sum of the parts before it. */
  part?: string;
  x: number;
  y: number;
  anchor?: "center" | "left" | "right";
  at?: number;
  until?: number;
  /** "none" stands there at once: what it continues ended at the same moment (`cut`). */
  enter?: "rise" | "fade" | "pop" | "none";
  /** A transient that is gone at `until` without fading: another item goes on from its place. */
  cut?: boolean;
  from?: Pt;
  path?: Pt[];
  travel?: number;
  morph?: Morph;
  /** Opens (or closes) as a growing circle from its centre, the film's iris (design §4.9). */
  iris?: { at?: number; dur?: number; out?: boolean };
  quiet?: boolean;
  /** Drawn over papers (a chip, a mark that travels). */
  top?: boolean;
  /** Delay of the quiet tone's transition, ms (the closing map's tone sweep). */
  delay?: number;
};

export type Timed = { at?: number; until?: number };
/** A task row's column word and dot: Inbox (ring), In progress (accent), waiting for your answer (warning), done. */
export type RowState = "inbox" | "progress" | "waiting" | "done";

export type Item = Base & (
  | { kind: "disc"; face: Face; size: number; name?: string; nameAt?: "below" | "above" | "left" | "right" | "below-left"; nameW?: number; nameUntil?: number; sub?: string; bezel?: boolean; halo?: number; away?: boolean; off?: boolean; fx?: string; tag?: { text: string } & Timed }
  | { kind: "square"; icon?: "board" | "server"; name: string; nameAt?: "below" | "left" | "right"; sub?: string; subAt?: number }
  | { kind: "clock"; name: string; nameAt?: "right" | "below" | "left"; fx?: string }
  | { kind: "watch"; hand: number; fx?: string }
  | { kind: "row"; w: number; title: string; column: string; state: RowState; then?: { column: string; state: RowState; at: number }; press?: number; checkAt?: number; compact?: boolean }
  | { kind: "bubble"; text: string; typeAt?: number; w?: number }
  | { kind: "chip"; text: string; icon?: "check"; count?: number; countUntil?: number; face?: Face; mono?: boolean; tone?: Tone; fx?: string }
  | { kind: "label"; text: string; tone?: Tone | "secondary" | "primary"; strong?: boolean; w?: number; align?: "left" | "center" | "right" }
  | { kind: "mark"; icon: "cross" | "check"; tone: Tone }
  | { kind: "switch"; on: boolean; flipAt?: number; label: string; w?: number; fx?: string }
  | { kind: "box"; small: string; big: string; w: number }
  | { kind: "paper"; w: number; h: number; body: Paper; blankAt?: number }
);

export type Paper =
  | { kind: "question"; head: string; title: string; options: { text: string; pill?: string }[]; picked?: number; by?: Face; pickAt?: number; age?: { text: string; at?: number }[] }
  | { kind: "catalog"; head: string; field: string; first?: number; second?: number; again?: number; miss?: [number, number]; noneText: string; foundText: string; image: string; tile: number; stacked: boolean }
  | { kind: "log"; title: string; passed: string; owed: string; sent?: { text: string; at: number }; blink?: number; pad?: number }
  | { kind: "report"; head: string; title: string; line: string; link: string; linkAt?: number; switchLabel: string; ringAt?: number }
  | { kind: "record"; head: string; title: string; choice: string };

export type Arrow = {
  id: string;
  part?: string;
  /** An SVG path in absolute M, L and C commands, in stage pixels. */
  d: string;
  tone?: Tone;
  dashed?: boolean;
  head?: "chevron" | "bar" | "none";
  /** "fade" brings back a line the map already had: it appears whole, with no dot. */
  enter?: "fade";
  /** A 3 px dot where a dashed link meets the orchestrator's bezel. */
  endDot?: boolean;
  at?: number;
  dur?: number;
  until?: number;
  quiet?: boolean;
  width?: number;
  delay?: number;
};

/** A dot that runs along a drawn path while the slide plays. */
export type Pulse = { id: string; d: string; at: number; dur: number; tone?: Tone; reverse?: boolean };

export type Scene = { items: Item[]; arrows: Arrow[]; pulses?: Pulse[]; h: number; dur: number };


export type Layout = "wide" | "narrow";
/** What a storyboard is drawn from: the words, the layout and its stage width, and the one embedded file. */
export type StageContext = { L: Words; layout: Layout; W: number; image: string };

export const paperBox = (left: number, top: number, w: number, h: number): Box => ({ x: left + w / 2, y: top + h / 2, w, h });

/** Lines a title takes at `inner` px, by greedy wrap at `ch` px a character; no-break spaces hold. */
function titleLines(text: string, inner: number, ch: number): number {
  let lines = 1, run = 0;
  for (const word of text.split(" ")) {
    const w = word.length * ch;
    if (run && run + ch + w > inner) { lines += 1; run = w; } else run += (run ? ch : 0) + w;
  }
  return lines;
}
/** A question paper fitted to its content: header, rule, title, two options and the paper's 12 px padding. */
export const questionHeight = (title: string, w: number) => 132 + 19 * (titleLines(title, w - 24, 8) - 1);
/** The answered record, fitted the same way: header, the question in 12 px and the choice. */
export const recordHeight = (title: string, w: number) => 82 + 16 * (titleLines(title, w - 24, 6) - 1);

export function makePaper(id: string, box: Box, body: Paper, more: Partial<Item> = {}): Item {
  return { id, kind: "paper", w: box.w, h: box.h, body, x: box.x, y: box.y, ...more } as Item;
}
