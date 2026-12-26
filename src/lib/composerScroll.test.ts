import { describe, expect, test } from "bun:test";

import {
  accessoryReserve,
  cardComposerBudget,
  cardComposerCeiling,
  caretAtEnd,
  clampHeight,
  COMPOSER_ACCESSORY_WINDOW_PX,
  COMPOSER_MAX_PX,
  COMPOSER_REST_PX,
  keyboardInset,
  PHONE_LINE_OF_PICTURES_PX,
  PHONE_LINE_PX,
  PHONE_SHORT_COLUMN_PX,
  phoneField,
  SEAT_TRANSCRIPT_FLOOR_PX,
  seatComposerBudget,
  seatGrowth,
  shouldPin,
  TRANSCRIPT_FLOOR_SHARE,
  visibleViewportHeight,
  wholeLineCeiling,
} from "./composerScroll";

describe("clampHeight grows to fit then caps", () => {
  test("adds the 2px border allowance below the cap", () => {
    expect(clampHeight(40, 160)).toBe(42);
  });

  test("never exceeds the max height", () => {
    expect(clampHeight(500, 160)).toBe(160);
    expect(clampHeight(160, 160)).toBe(160);
  });

  test("never drops below the min height when given one", () => {
    expect(clampHeight(10, 260, 84)).toBe(84);
    expect(clampHeight(200, 260, 84)).toBe(202);
    expect(clampHeight(400, 260, 84)).toBe(260);
  });

  test("min defaults to zero (single-row composers)", () => {
    expect(clampHeight(0, 160)).toBe(2);
  });
});

describe("caretAtEnd detects an end-of-text collapsed caret", () => {
  test("true only when both selection edges sit at the length", () => {
    expect(caretAtEnd(5, 5, 5)).toBe(true);
    expect(caretAtEnd(0, 0, 0)).toBe(true);
  });

  test("false mid-text or across a selection", () => {
    expect(caretAtEnd(3, 3, 5)).toBe(false); // caret parked mid-text
    expect(caretAtEnd(0, 5, 5)).toBe(false); // a range is selected
    expect(caretAtEnd(5, 3, 5)).toBe(false);
  });
});

describe("shouldPin — keep the newest text visible only when appending", () => {
  test("live dictation pins unconditionally, even with the caret mid-text", () => {
    expect(shouldPin({ pinned: true, caretAtEnd: false })).toBe(true);
    expect(shouldPin({ pinned: true, caretAtEnd: true })).toBe(true);
  });

  test("typing pins only when the caret is at the end", () => {
    expect(shouldPin({ pinned: false, caretAtEnd: true })).toBe(true);
    expect(shouldPin({ pinned: false, caretAtEnd: false })).toBe(false);
  });
});

describe("visibleViewportHeight — the keyboard-aware layout budget (#983)", () => {
  test("no visualViewport falls back to the layout viewport", () => {
    expect(visibleViewportHeight(800, null)).toBe(800);
    expect(visibleViewportHeight(800, undefined)).toBe(800);
  });

  test("an open keyboard (iOS: layout viewport unchanged) shrinks the budget", () => {
    expect(visibleViewportHeight(800, { height: 400, scale: 1 })).toBe(400);
  });

  test("pinch zoom cancels out: scale restores the layout-px measure", () => {
    expect(visibleViewportHeight(800, { height: 400, scale: 2 })).toBe(800);
  });

  test("rounding noise never exceeds the layout viewport", () => {
    expect(visibleViewportHeight(800, { height: 400.4, scale: 2 })).toBe(800);
  });
});

/*
 * Issue #1629 — the field and the accessory region divide ONE bounded box. The
 * region above the field holds every surface the composer can gain — a docked
 * call, the native queue, the sends awaiting an answer, the receipts of the
 * ones that failed — and it is the part of the box that gives room back, so a
 * field that grows into all of it leaves surfaces with a zero-height interior:
 * no Start, no recovery control and no receipt reachable, by pointer or by
 * keyboard. The ceiling reserves the region's room while surfaces are in it,
 * and hands it straight back when they are gone. The same rule runs against
 * two boxes — the phone's conversation and a card's own height.
 */
describe("accessoryReserve — one rule for the room above the input (#1629)", () => {
  test("nothing in the region reserves nothing, on any box", () => {
    expect(accessoryReserve(0, 320)).toBe(0);
    expect(accessoryReserve(0, 1080)).toBe(0);
  });

  test("each surface in the region gets a window it can be used through, and the gap it arrives with", () => {
    expect(accessoryReserve(1, 320)).toBe(COMPOSER_ACCESSORY_WINDOW_PX + 6);
    expect(accessoryReserve(2, 800)).toBe(2 * (COMPOSER_ACCESSORY_WINDOW_PX + 6));
  });

  test("together they never take more than half the box — the field is what the operator is typing in", () => {
    /* A call, a queue, a run of pending sends and six unresolved receipts, all
       at once, inside a 260px card composer: four windows do not fit, so the
       region takes half and scrolls the rest. */
    expect(accessoryReserve(4, 260)).toBe(130);
    expect(accessoryReserve(4, 260)).toBeLessThan(4 * (COMPOSER_ACCESSORY_WINDOW_PX + 6));
  });

  test("an unmeasured box reserves nothing, because there is no share to take it from", () => {
    expect(accessoryReserve(3, 0)).toBe(0);
  });
});

describe("cardComposerBudget — the transcript keeps 60% of the conversation (2026-10-11)", () => {
  test("the floor is the operator's 60%", () => {
    expect(TRANSCRIPT_FLOOR_SHARE).toBe(0.6);
  });

  test("the composer and the rows beside it share the other 40%", () => {
    expect(cardComposerBudget(1080)).toBe(432);
    expect(cardComposerBudget(680)).toBe(272);
    /* The rows that never yield come out of the same 40%, not out of the transcript. */
    expect(cardComposerBudget(680, 36)).toBe(236);
    expect(680 - cardComposerBudget(680, 36) - 36).toBeGreaterThanOrEqual(680 * TRANSCRIPT_FLOOR_SHARE);
  });

  test("a box too small for both keeps the composer at rest and the floor gives way", () => {
    /* The field at one row with its controls never yields: 40% of 200 px is 80 px,
       less than the input itself, so the transcript gets what is left. */
    expect(cardComposerBudget(200)).toBe(COMPOSER_REST_PX);
    expect(cardComposerBudget(250, 36)).toBe(COMPOSER_REST_PX);
    expect(cardComposerBudget(80)).toBe(80);
  });
});

describe("wholeLineCeiling — the field stops at a whole line", () => {
  test("snaps down to whole lines inside the field's own padding and border", () => {
    expect(wholeLineCeiling(128, 22, 10)).toBe(120);
    expect(wholeLineCeiling(120, 22, 10)).toBe(120);
    expect(wholeLineCeiling(170, 22, 10)).toBe(164);
  });

  test("keeps one whole line, and never passes the ceiling", () => {
    expect(wholeLineCeiling(44, 22, 10)).toBe(32);
    expect(wholeLineCeiling(76, 22, 10)).toBe(76);
    expect(wholeLineCeiling(20, 22, 10)).toBe(20);
    expect(wholeLineCeiling(100, 200, 10)).toBe(100);
  });

  test("a line height the browser does not report leaves the ceiling alone", () => {
    expect(wholeLineCeiling(128, Number.NaN, 10)).toBe(128);
    expect(wholeLineCeiling(128, 0, 10)).toBe(128);
    expect(wholeLineCeiling(128, 22, Number.NaN)).toBe(128);
  });
});

/** The card composer's box, its row of tools and the form's edge. */
const CARD_CHROME = 60;

describe("cardComposerCeiling — the card field yields to the region it shares a box with (#1629)", () => {
  test("with an empty region the field takes what the composer's 40% leaves of its own chrome", () => {
    for (const box of [680, 1080]) expect(cardComposerCeiling(box, 0)).toBe(cardComposerBudget(box) - CARD_CHROME);
  });

  test("a surface in the region takes its room from the field, not from the transcript", () => {
    expect(cardComposerCeiling(1080, 1)).toBe(cardComposerCeiling(1080, 0) - accessoryReserve(1, cardComposerBudget(1080)));
    expect(cardComposerCeiling(1080, 3)).toBeLessThan(cardComposerCeiling(1080, 1));
  });

  test("the 600x500 card that lost its receipts gives the region its room instead", () => {
    /* The composition the final review reproduced: a live call and six
       unresolved receipts under a twenty-line draft. The field stops short of
       the region's reserve, so the region has a window rather than 0px below
       the pane's bottom edge. */
    const ceiling = cardComposerCeiling(680, 2);
    expect(ceiling).toBeLessThan(COMPOSER_MAX_PX);
    expect(ceiling).toBe(cardComposerBudget(680) - CARD_CHROME - accessoryReserve(2, cardComposerBudget(680)));
    expect(cardComposerBudget(680) - ceiling).toBeGreaterThanOrEqual(accessoryReserve(2, cardComposerBudget(680)));
  });

  test("a draft never takes the transcript below its floor", () => {
    /* Six lines and more: the field stops where the composer's 40% does. */
    for (const box of [560, 680, 760, 900]) {
      const budget = cardComposerBudget(box, 0);
      expect(cardComposerCeiling(box, 0, budget) + CARD_CHROME).toBeLessThanOrEqual(Math.floor(box * (1 - TRANSCRIPT_FLOOR_SHARE)));
    }
  });

  test("a usable field outranks the reserve on a card too small for both", () => {
    /* The region scrolls itself there; a field the operator cannot type one
       line into has no alternative at all. */
    expect(cardComposerCeiling(320, 4)).toBe(44);
  });

  test("an unmeasured or indefinite box falls back to the fixed cap, exactly as before", () => {
    expect(cardComposerCeiling(0, 4)).toBe(COMPOSER_MAX_PX);
    expect(cardComposerCeiling(-1, 1)).toBe(COMPOSER_MAX_PX);
  });
});

describe("the orchestrator seat's own budget (#1734)", () => {
  /* Measured on the rendered seat: a 270 px seat leaves its conversation 165 px,
     of which the rows that never yield take 37; a 675 px one leaves 570. */
  test("the card budget alone would leave a compact seat one row", () => {
    expect(cardComposerBudget(165, 37)).toBe(COMPOSER_REST_PX);
    expect(cardComposerCeiling(165, 0, cardComposerBudget(165, 37))).toBe(44);
  });

  test("a compact seat that can grow gives the field what the floor leaves at the grip's stop", () => {
    const budget = seatComposerBudget({ boxHeight: 165, room: 675 - 270, rows: 37 });
    expect(budget).toBe(Math.floor((165 + 405) * (1 - TRANSCRIPT_FLOOR_SHARE)) - 37);
    expect(cardComposerCeiling(165, 0, budget)).toBe(budget - CARD_CHROME);
    /* At the stop the transcript keeps its share. */
    expect(165 + 405 - budget - 37).toBeGreaterThanOrEqual((165 + 405) * TRANSCRIPT_FLOOR_SHARE);
  });

  test("a seat already at its grip's stop keeps the transcript's floor", () => {
    /* 1440 x 900: the default seat is 675 px, its conversation 570. */
    const budget = seatComposerBudget({ boxHeight: 570, room: 0, rows: 0 });
    expect(budget).toBe(228);
    expect(cardComposerCeiling(570, 0, budget)).toBe(228 - CARD_CHROME);
    /* 1280 x 600: the default seat is 450 px, its conversation 345: the field takes what the floor leaves. */
    const short = seatComposerBudget({ boxHeight: 345, room: 0, rows: 0 });
    expect(short).toBe(138);
    expect(cardComposerCeiling(345, 0, short)).toBe(138 - CARD_CHROME);
  });

  test("the budget stands still while the seat grows: the box gains what the room loses", () => {
    const before = seatComposerBudget({ boxHeight: 165, room: 405, rows: 37 });
    const after = seatComposerBudget({ boxHeight: 165 + 132, room: 405 - 132, rows: 37 });
    expect(after).toBe(before);
  });

  test("the accessory region's reserve comes off the seat's budget as it does a card's", () => {
    const budget = seatComposerBudget({ boxHeight: 240, room: 0, rows: 37 });
    expect(cardComposerCeiling(240, 1, budget)).toBe(Math.max(44, budget - CARD_CHROME - accessoryReserve(1, budget)));
  });

  test("negative room and negative rows count as none", () => {
    expect(seatComposerBudget({ boxHeight: 300, room: -20, rows: -3 })).toBe(cardComposerBudget(300));
  });

  test("a seat too short for the floor keeps the transcript's own minimum", () => {
    expect(seatComposerBudget({ boxHeight: 150, room: 0, rows: 0 })).toBe(150 - SEAT_TRANSCRIPT_FLOOR_PX);
  });
});

describe("seatGrowth — how far past its set height the seat has to be (#1734)", () => {
  test("a seat with transcript to spare does not grow", () => {
    expect(seatGrowth({ grown: 0, transcriptHeight: 441.5, overflow: 0, room: 0 })).toBe(0);
    expect(seatGrowth({ grown: 0, transcriptHeight: 300, overflow: 0, room: 400 })).toBe(0);
  });

  test("a form that cannot show its content is what the seat adds, in one step", () => {
    expect(seatGrowth({ grown: 0, transcriptHeight: 72, overflow: 82, room: 405 })).toBe(82);
    expect(seatGrowth({ grown: 82, transcriptHeight: 72, overflow: 0, room: 405 })).toBe(82);
    expect(seatGrowth({ grown: 82, transcriptHeight: 72, overflow: 36, room: 405 })).toBe(118);
  });

  test("a transcript back above its minimum gives the growth back, and never more than was added", () => {
    expect(seatGrowth({ grown: 118, transcriptHeight: 72 + 54, overflow: 0, room: 405 })).toBe(64);
    expect(seatGrowth({ grown: 40, transcriptHeight: 72 + 200, overflow: 0, room: 405 })).toBe(0);
  });

  test("the grip's stop is the limit", () => {
    expect(seatGrowth({ grown: 0, transcriptHeight: 72, overflow: 300, room: 180 })).toBe(180);
    expect(seatGrowth({ grown: 50, transcriptHeight: 72, overflow: 10, room: 0 })).toBe(0);
    expect(seatGrowth({ grown: 0, transcriptHeight: 72, overflow: 10, room: -5 })).toBe(0);
  });

  test("half a px of slack is not traded back and forth", () => {
    /* 72.5 px of transcript: giving 0.5 back would cut the form by the same half px and add it again. */
    expect(seatGrowth({ grown: 82, transcriptHeight: 72.5, overflow: 0, room: 405 })).toBe(82);
    expect(seatGrowth({ grown: 82, transcriptHeight: 73, overflow: 0, room: 405 })).toBe(81);
    expect(seatGrowth({ grown: 81, transcriptHeight: 72, overflow: 0, room: 405 })).toBe(81);
  });

  test("repeated on the layout it produced, the step settles where the form shows everything", () => {
    /* The seat dragged to the grip's lower stop, in the numbers measured at
       1440 × 900: 105.4 px of header above the conversation, a 37 px control
       strip, a form that needs 90.6 px. The conversation is 54.6 px, less than
       the transcript's minimum and the strip, so the form has no height and
       reports only its own content as overflow. */
    const above = 105.4, strip = 37, needs = 90.6, set = 160, room = 515;
    const layout = (grown: number) => {
      const box = set + grown - above;
      const form = Math.max(0, Math.min(needs, box - SEAT_TRANSCRIPT_FLOOR_PX - strip));
      return { transcriptHeight: Math.max(SEAT_TRANSCRIPT_FLOOR_PX, box - strip - form), overflow: needs - form };
    };
    const first = seatGrowth({ grown: 0, ...layout(0), room });
    expect(first).toBe(91);
    expect(layout(first).overflow).toBeGreaterThan(50);
    let grown = first;
    let steps = 1;
    for (; steps < 8; steps += 1) {
      const next = seatGrowth({ grown, ...layout(grown), room });
      if (next === grown) break;
      grown = next;
    }
    expect(steps).toBe(2);
    expect(set + grown).toBe(305);
    expect(layout(grown).overflow).toBeLessThanOrEqual(0);
    expect(layout(grown).transcriptHeight).toBeGreaterThanOrEqual(SEAT_TRANSCRIPT_FLOOR_PX);
  });
});

/*
 * The phone's field: what `usePhoneField` measures goes in, and out comes how
 * much of the conversation the composer takes. The columns are the phones the
 * design was drawn on: 390 x 844 and 320 x 568 under the 52 px bar, with the
 * keyboard away and up.
 */
describe("phoneField — the field's two heights, and what the conversation keeps", () => {
  const TALL = { closed: 792, open: 456 };
  const SHORT = { closed: 516, open: 268 };
  /** What the composer takes: the hairline, its rows, the field's padding and the text. */
  const taken = (room: ReturnType<typeof phoneField>, waiting = 0) => 1 + 44 + (waiting ? 8 : room.grip ? 6 : 14) + waiting + (room.nav ? 44 : 0) + (room.grip ? 38 : 0) + room.lines * PHONE_LINE_PX;

  test("with the keyboard away the field grows with its text and the conversation keeps 60%", () => {
    for (const column of [TALL.closed, SHORT.closed]) {
      const room = phoneField({ column, typing: false, tall: false, over: true });
      expect(room).toMatchObject({ nav: true, grip: false, fixed: false });
      expect(room.lines).toBeGreaterThanOrEqual(3);
      expect(taken(room)).toBeLessThanOrEqual(column * (1 - TRANSCRIPT_FLOOR_SHARE));
    }
  });

  test("while the operator writes the field has one of two fixed heights, and the row over it folds away", () => {
    const medium = phoneField({ column: TALL.open, typing: true, tall: false, over: true });
    const tall = phoneField({ column: TALL.open, typing: true, tall: true, over: true });
    expect(medium).toMatchObject({ nav: false, grip: true, fixed: true, lines: 6 });
    expect(tall).toMatchObject({ nav: false, grip: true, fixed: true, lines: 10 });
    for (const room of [medium, tall]) expect(TALL.open - taken(room)).toBeGreaterThanOrEqual(6 * PHONE_LINE_PX);
  });

  test("a short screen keeps three lines of the draft and two of the conversation", () => {
    const room = phoneField({ column: SHORT.open, typing: true, tall: false, over: true });
    expect(room.lines).toBe(3);
    expect(SHORT.open - taken(room)).toBeGreaterThanOrEqual(2 * PHONE_LINE_PX);
  });

  test("the height never follows the text: only the room and the chosen height are asked", () => {
    const at = (rows: number) => phoneField({ column: TALL.open, rows, typing: true, tall: false });
    expect(at(0).lines).toBe(6);
    /* A row beside the composer comes off the field, never off the conversation. */
    expect(at(33).lines).toBeLessThan(6);
    expect(TALL.open - 33 - taken(at(33))).toBeGreaterThanOrEqual(134);
  });

  test("the grip follows the finger by whole lines and stops at the room there is", () => {
    const pulled = (pull: number, tall = false) => phoneField({ column: TALL.open, typing: true, tall, pull }).lines;
    expect(pulled(0)).toBe(6);
    expect(pulled(2 * PHONE_LINE_PX)).toBe(8);
    expect(pulled(20 * PHONE_LINE_PX)).toBe(10);
    expect(pulled(-20 * PHONE_LINE_PX, true)).toBe(3);
  });

  test("waiting pictures take their height from the conversation's share, never from the last line", () => {
    const resting = phoneField({ column: TALL.closed, typing: false, tall: false, over: true, waiting: 172 });
    expect(resting.nav).toBe(true);
    expect(resting.lines).toBeGreaterThanOrEqual(1);
    /* A screen under a full one: the row over the field gives its place to them. */
    expect(SHORT.closed).toBeLessThan(PHONE_LINE_OF_PICTURES_PX);
    expect(phoneField({ column: SHORT.closed, typing: false, tall: false, over: true, waiting: 105 }).nav).toBe(false);
    /* Short and with the keyboard up, one height is all there is room for. */
    expect(SHORT.open).toBeLessThan(PHONE_SHORT_COLUMN_PX);
    const short = phoneField({ column: SHORT.open, typing: true, tall: false, over: true, waiting: 62 });
    expect(short).toMatchObject({ grip: false, nav: false });
    expect(short.lines).toBeGreaterThanOrEqual(2);
  });

  test("a running call keeps its sign: beside the grip, or in its own row where there is none", () => {
    expect(phoneField({ column: TALL.open, typing: true, tall: false, over: true, call: true })).toMatchObject({ grip: true, nav: false });
    expect(phoneField({ column: SHORT.open, typing: true, tall: false, over: true, call: true, waiting: 62 })).toMatchObject({ grip: false, nav: true });
    expect(phoneField({ column: SHORT.closed, typing: false, tall: false, over: true, call: true, waiting: 105 }).nav).toBe(true);
  });

  test("the accessory region's room comes off the field, down to one line", () => {
    const bare = phoneField({ column: TALL.closed, typing: false, tall: false });
    expect(phoneField({ column: TALL.closed, typing: false, tall: false, surfaces: 1 }).lines).toBeLessThanOrEqual(bare.lines);
    expect(phoneField({ column: TALL.open, typing: true, tall: false, surfaces: 4 }).lines).toBeGreaterThanOrEqual(1);
  });

  test("a message that has to be answered gets its room from the feed, then from the field's lines", () => {
    /* A held message with its two buttons on the smallest phone: 40 % of the conversation could not hold it. */
    const bare = phoneField({ column: SHORT.closed, typing: false, tall: false, over: true, surfaces: 1 });
    const held = phoneField({ column: SHORT.closed, typing: false, tall: false, over: true, surfaces: 1, need: 208 });
    expect(bare.budget - taken(bare)).toBeLessThan(208);
    expect(held.budget - taken(held)).toBeGreaterThanOrEqual(208);
    expect(SHORT.closed - held.budget).toBeGreaterThanOrEqual(134);
    /* With the keyboard up the feed keeps its rows, so the field gives up its own. */
    const list = phoneField({ column: TALL.open, typing: true, tall: false, over: true, surfaces: 1, need: 166 });
    expect(list.budget).toBe(phoneField({ column: TALL.open, typing: true, tall: false, over: true, surfaces: 1 }).budget);
    expect(list.budget - taken(list)).toBeGreaterThanOrEqual(166);
    expect(list.lines).toBeGreaterThanOrEqual(3);
    /* Where 40 % is enough, nothing changes. */
    expect(phoneField({ column: TALL.closed, typing: false, tall: false, over: true, need: 60 }).budget).toBe(phoneField({ column: TALL.closed, typing: false, tall: false, over: true }).budget);
    /* A need no room can hold leaves the feed its rows and the field its line. */
    const most = phoneField({ column: SHORT.open, typing: true, tall: false, over: true, need: 900 });
    expect(SHORT.open - most.budget).toBeGreaterThanOrEqual(92);
    expect(most.lines).toBeGreaterThanOrEqual(1);
  });

  test("a notice in the composer costs the feed a row, not the draft its lines", () => {
    for (const column of [233, 248, 263, TALL.open]) {
      const plain = phoneField({ column, typing: true, tall: false });
      const noticed = phoneField({ column, typing: true, tall: false, extra: 40 });
      expect(noticed.lines).toBeGreaterThanOrEqual(Math.min(plain.lines, 3));
      expect(noticed.budget).toBeLessThanOrEqual(column - 44);
    }
  });

  test("one line and what waits with it outrank the share, and never the whole column", () => {
    for (const column of [120, 180, 268]) for (const waiting of [0, 172]) {
      const room = phoneField({ column, typing: true, tall: false, waiting, extra: 40 });
      expect(room.lines).toBeGreaterThanOrEqual(1);
      expect(room.budget).toBeLessThanOrEqual(column);
    }
  });
});
