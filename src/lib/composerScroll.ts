/**
 * Pure layout decisions for the auto-growing composer textareas, factored out
 * of the hook so "how tall" and "scroll to the newest text or hold still" are
 * unit-testable without a DOM.
 *
 * The field grows with its content up to a cap, then scrolls inside itself.
 * The rule that keeps the latest dictated/typed words visible: pin the scroll
 * to the bottom whenever the text is being appended to — during live dictation
 * (unconditionally) or while typing with the caret at the very end — and leave
 * the scroll alone when the caret sits mid-text for editing.
 */

/** Clamp a measured `scrollHeight` into the field's [min, max] pixel range.
    The +2 covers the 1px top/bottom border the border-box measurement omits. */
export function clampHeight(scrollHeight: number, maxPx: number, minPx = 0): number {
  return Math.min(Math.max(scrollHeight + 2, minPx), maxPx);
}

/** Whether the caret spans nothing and sits at the end of the value. */
export function caretAtEnd(selectionStart: number, selectionEnd: number, length: number): boolean {
  return selectionStart === length && selectionEnd === length;
}

/** Pin the view to the newest text when appending: always while a live
    dictation drives the field, otherwise only when the caret is at the end. */
export function shouldPin({ pinned, caretAtEnd }: { pinned: boolean; caretAtEnd: boolean }): boolean {
  return pinned || caretAtEnd;
}

/** The slice of `window.visualViewport` the viewport budget reads. */
export interface VisualViewportSize {
  height: number;
  scale: number;
}

/** The height actually visible to the user, in layout px (#983). iOS Safari
    ignores interactive-widget=resizes-content: the on-screen keyboard leaves
    `window.innerHeight` at the full screen height and shrinks only the visual
    viewport, so the visible budget must come from there when the browser
    reports one. Multiplying by `scale` cancels pinch zoom — zoomed in, the
    visual viewport narrows without any keyboard, and the layout budget must
    not shrink with it. Clamped to the layout height so rounding noise can
    never claim MORE than the layout viewport. */
export function visibleViewportHeight(layoutHeight: number, visual: VisualViewportSize | null | undefined): number {
  if (!visual) return layoutHeight;
  return Math.min(layoutHeight, Math.round(visual.height * visual.scale));
}

/** The on-screen keyboard's overlap with the layout viewport, in px — the
    bottom slice of a full-height (h-dvh / 100dvh) surface the keyboard covers.
    Zero with the keyboard closed, when the browser shrinks the layout viewport
    itself (interactive-widget=resizes-content honored), or with no
    visualViewport at all. */
export function keyboardInset(layoutHeight: number, visual: VisualViewportSize | null | undefined): number {
  return Math.max(0, layoutHeight - visibleViewportHeight(layoutHeight, visual));
}

/** How far a browser with the on-screen keyboard up has panned the visible area
    down the layout viewport, in px. Safari pans to reach the caret and keeps
    the pan when the keyboard then changes height or the pictures sheet closes,
    so a column that ends at the visible height ends that much above the
    keyboard, with its first row out of sight. Never more than the keyboard's
    overlap, which is all the room there is to pan through, and zero under a
    pinch zoom, whose pan is the operator's own. */
export function keyboardPan(layoutHeight: number, visual: (VisualViewportSize & { offsetTop?: number }) | null | undefined): number {
  if (!visual || Math.abs(visual.scale - 1) > 0.01) return 0;
  return Math.min(keyboardInset(layoutHeight, visual), Math.max(0, Math.round(visual.offsetTop ?? 0)));
}

/* The cap of a composer whose conversation has no measured height. */
export const COMPOSER_MAX_PX = 160;
/* ONE RULE FOR THE ROOM ABOVE THE INPUT (#1629). The composer's box holds two
   things: the input unit — the field and the controls that send what is in it —
   and the ACCESSORY REGION above it, which is where every other surface the
   composer can gain goes: a docked call, the native queue, the sends waiting
   for an answer, the receipts of the ones that failed. The region is one
   scrollport, so the number below is not a per-panel minimum: it is what ONE
   surface in that region needs to be usable — its header row with the
   surface-level control, and a scrollport tall enough to read a row in. Below
   it a panel is a border with nothing inside it, which is what a grown draft
   did to the queue at 390 x 840 and to the receipts in a 600 x 500 card: their
   controls could not be reached by pointer or by keyboard at all. The two px
   of the surface's own frame are in the number, because the window is what the
   region hands over and the frame is drawn out of it. */
export const COMPOSER_ACCESSORY_WINDOW_PX = 90;
/* And the gap each surface arrives with: the flex/grid gap above it — between
   two surfaces in the region, and between the region and the input unit for the
   first one. It is reserved per surface rather than folded into the chrome
   constants below, because it exists only when a surface does: a composer with
   an empty region has no region, no gap, and the whole box for its field. */
const COMPOSER_ACCESSORY_GAP_PX = 6;
/* And what the region may take TOGETHER, however many surfaces are in it: half
   the box, never more. Past that the field the operator is typing in would be
   the thing squeezed to nothing, and the region has its own scroll for what
   does not fit — every surface in it keeps a share and its own scroller, so the
   rest is reached by scrolling rather than by taking the draft's room. */
const COMPOSER_ACCESSORY_MAX_SHARE = 0.5;

/** The room the accessory region keeps inside a composer box of `boxHeight`,
    for the number of surfaces actually rendered in it. Zero surfaces reserve
    zero: a queue that empties, a call that ends and a receipt that is answered
    hand their room straight back to the draft. */
export function accessoryReserve(surfaces: number, boxHeight: number): number {
  if (surfaces <= 0 || boxHeight <= 0) return 0;
  return Math.min(
    surfaces * (COMPOSER_ACCESSORY_WINDOW_PX + COMPOSER_ACCESSORY_GAP_PX),
    Math.round(boxHeight * COMPOSER_ACCESSORY_MAX_SHARE),
  );
}

/* THE TRANSCRIPT'S FLOOR (operator, 2026-10-11). Undelivered sends, the
   own-message row, the agent's controls and a long dictated draft together
   left a conversation about 100 px of transcript; whatever the composer gains,
   the transcript now keeps at least this share of the box it shares with it.
   Everything else — the composer and the rows beside it that never yield —
   lives in the rest. */
export const TRANSCRIPT_FLOOR_SHARE = 0.6;
/* The card composer's chrome around the field: the box's padding and borders
   (10 + 4 + 2), its row of tools with the gap above it (28 + 4) and the form's
   own edge (12). Every pixel of it is inside the budget with the field, so a
   field taller than the budget minus this number and the region's reserve is
   one that took room from a surface the operator still has to reach. */
const CARD_COMPOSER_CHROME_PX = 60;
/* One comfortable row at the 44px tap-target height: on a visible viewport too
   small for chrome plus field, the field stays usable rather than collapsing
   to zero. */
const COMPOSER_CEILING_FLOOR_PX = 44;
/* The composer at rest: its chrome and the field at one row. It never yields,
   so in a box too small for it and the floor together the floor gives way. */
export const COMPOSER_REST_PX = CARD_COMPOSER_CHROME_PX + COMPOSER_CEILING_FLOOR_PX;

/** How tall a card composer may render inside a conversation of `boxHeight`,
    beside `rows` px of rows that never yield (a divider, the turn's status
    line): the share the transcript's floor leaves, less those rows. The class
    on the form is the bound before the box is measured; this is the bound once
    it is, and the field's ceiling is what is left inside it. */
export function cardComposerBudget(boxHeight: number, rows = 0): number {
  const others = Math.max(0, rows);
  const share = Math.floor(boxHeight * (1 - TRANSCRIPT_FLOOR_SHARE)) - others;
  return Math.max(Math.min(COMPOSER_REST_PX, boxHeight - others), share);
}

/* THE ORCHESTRATOR SEAT'S OWN BUDGET (#1734). The seat on top of the board is a
   box the operator sizes with a grip, down to 160 px, and the card budget above
   keeps 240 px of transcript: more than the whole conversation of a compact
   seat. The budget went negative there, the field stopped at two rows however
   long the draft was, and at the grip's lower stop the form was a 9 px slit.

   So the seat has two things the card does not. Its transcript yields down to
   a minimum of about four lines and no further, and once the transcript is at
   that minimum the seat itself grows by what the draft still needs, up to the
   height its grip stops at. The stylesheet carries both bounds (`min-height`
   on the transcript, `max-height` on the seat); the functions below are the
   same arithmetic for the code that sizes the field and the seat. */
export const SEAT_TRANSCRIPT_FLOOR_PX = 72;

/** How tall the seat's composer may render: the conversation as tall as the
    seat can still make it (`room` is what is left between the seat's height
    now and the height its grip stops at), less the rows that never yield and
    the transcript's minimum — and at most what the transcript's floor leaves
    at that height, so a seat grown to its stop still keeps the floor. */
export function seatComposerBudget({ boxHeight, room, rows }: { boxHeight: number; room: number; rows: number }): number {
  const tallest = boxHeight + Math.max(0, room);
  return Math.min(tallest - Math.max(0, rows) - SEAT_TRANSCRIPT_FLOOR_PX, cardComposerBudget(tallest, rows));
}

/** How many px past its set height the seat has to be, from what is rendered:
    `grown` is what it has now, `transcriptHeight` the transcript's, `overflow`
    what the form cannot show of its own content, and `room` the most the seat
    may add. A transcript above its minimum gives the growth back first, so a
    shortened draft shrinks the seat again; a roomy seat never grows at all.
    Rounded up, so a fractional layout never asks for less than it needs and
    never trades one px back and forth. `overflow` is at most the form's whole
    content, and a seat too short for the rows above the form lacks more than
    that, so the caller repeats the step on the layout it produced until it
    returns `grown`. */
export function seatGrowth({ grown, transcriptHeight, overflow, room }: { grown: number; transcriptHeight: number; overflow: number; room: number }): number {
  const wanted = Math.ceil(grown + SEAT_TRANSCRIPT_FLOOR_PX - transcriptHeight + Math.max(0, overflow));
  return Math.max(0, Math.min(Math.floor(Math.max(0, room)), wanted));
}

/** The card grow ceiling: what is left of the conversation's share for the
    composer (`cardComposerBudget`) after its own chrome and the accessory
    region's reserve. The card is of whatever height the board gave it, so the
    ceiling is a share of THAT and has no other cap.

    `boxHeight` of zero is a composer whose conversation has not been measured,
    or one laid out in a box with no definite height of its own, where the
    form's percentage budget does not resolve either. The fixed cap is the
    bound there.

    `budget` is the measured box's: the card's share less the rows beside the
    composer (`cardComposerBudget`), or the seat's where the box is one that
    grows (`seatComposerBudget`); without it the whole box is the card's. */
export function cardComposerCeiling(boxHeight: number, surfaces: number, budget: number | null = null): number {
  if (!(boxHeight > 0)) return COMPOSER_MAX_PX;
  const within = budget ?? cardComposerBudget(boxHeight);
  const reserve = accessoryReserve(surfaces, within);
  return Math.max(COMPOSER_CEILING_FLOOR_PX, within - CARD_COMPOSER_CHROME_PX - reserve);
}

/** A field ceiling snapped down to whole lines. A field that stops growing at
    a fraction of a line shows its newest line whole and cuts the one above it
    halfway at the scroll edge, in the state the operator is writing in.
    `chrome` is the field's own padding and border, which sit inside its
    height; a line height the browser does not report ("normal", or none at
    all) leaves the ceiling as it was. */
export function wholeLineCeiling(ceiling: number, lineHeight: number, chrome: number): number {
  if (!(lineHeight > 0) || !(chrome >= 0)) return ceiling;
  return Math.min(ceiling, chrome + Math.max(1, Math.floor((ceiling - chrome) / lineHeight)) * lineHeight);
}

/* THE PHONE'S FIELD (docs/design/conversation-rewrite, "The field").

   With the keyboard away the composer takes at most 40 % of the conversation.
   While the operator writes, the conversation keeps its last few rows and the
   field takes the rest in one of two heights, which the grip changes; its
   height is then fixed, so no typed, dictated or deleted line moves the page. */

/** The field's line. Its text has 6 px under it, and above it 8 px, 2 under waiting pictures and none under the grip. */
export const PHONE_LINE_PX = 22;
const PHONE_PAD_UNDER_PX = 6;
const PHONE_PAD_OVER_PX = 8;
const PHONE_PAD_UNDER_PICTURES_PX = 2;
/** The row of tools, and the row over the field. */
const PHONE_ROW_PX = 44;
/** What the grip's 44 px target adds: it overlaps the field's top padding. */
const PHONE_GRIP_PX = 38;
/** The hairline between the feed and the composer. */
const PHONE_EDGE_PX = 1;
/** Shorter than this with the keyboard up is a short screen. */
export const PHONE_SHORT_COLUMN_PX = 330;
/** Under this height waiting pictures stand in one line and the row over the field folds away for them. */
export const PHONE_LINE_OF_PICTURES_PX = 600;
/** What the conversation keeps while the operator writes: three rows, two on a short screen. */
const phoneFeedFloor = (column: number) => (column < PHONE_SHORT_COLUMN_PX ? 92 : 134);

export interface PhoneFieldInput {
  /** The conversation and its composer together, in px. */
  column: number;
  /** Rows in that column that are neither, and never yield. */
  rows?: number;
  /** The field has the focus. */
  typing: boolean;
  /** The taller of the two heights is chosen. */
  tall: boolean;
  /** How far the grip is pulled right now: up is more. */
  pull?: number;
  /** There is something to show in the row over the field. */
  over?: boolean;
  /** A voice call runs: its sign stays in sight, also while the operator writes. */
  call?: boolean;
  /** Something waits in the field: its height, 0 for nothing. */
  waiting?: number;
  /** Lines the composer shows besides its rows: a refusal, a stored recording. */
  extra?: number;
  /** Surfaces of the accessory region (`accessoryReserve`). */
  surfaces?: number;
}

export interface PhoneFieldRoom {
  /** The most the composer takes, in px. */
  budget: number;
  /** The row over the field is shown. */
  nav: boolean;
  /** The grip is shown: there is a second height to change to. */
  grip: boolean;
  /** The most lines the field shows. */
  lines: number;
  /** The field takes them all at once instead of growing with the text. */
  fixed: boolean;
}

export function phoneField({ column, rows = 0, typing, tall, pull = 0, over = false, call = false, waiting = 0, extra = 0, surfaces = 0 }: PhoneFieldInput): PhoneFieldRoom {
  const gripless = !typing || (waiting > 0 && column < PHONE_SHORT_COLUMN_PX);
  const nav = over && (typing ? call && gripless : call || !(waiting > 0 && column < PHONE_LINE_OF_PICTURES_PX));
  const padOver = waiting > 0 ? PHONE_PAD_UNDER_PICTURES_PX : PHONE_PAD_OVER_PX;
  const least = PHONE_EDGE_PX + PHONE_ROW_PX + padOver + PHONE_PAD_UNDER_PX + PHONE_LINE_PX;
  const rest = PHONE_EDGE_PX + PHONE_ROW_PX + padOver + PHONE_PAD_UNDER_PX + (nav ? PHONE_ROW_PX : 0) + waiting + extra;
  /* A notice in the composer is paid for by the feed, down to one row of it, not by the draft. */
  const floor = Math.max(PHONE_ROW_PX, phoneFeedFloor(column) - extra);
  const share = Math.floor(typing ? column - rows - floor : column * (1 - TRANSCRIPT_FLOOR_SHARE) - rows);
  /* One line of text and what waits with it outrank the conversation's share:
     a composer that cannot hold them cannot send them. */
  const budget = Math.max(share, Math.min(Math.max(least, column - rows), rest + PHONE_LINE_PX));
  const free = budget - rest - accessoryReserve(surfaces, budget);
  const fits = (room: number) => Math.max(1, Math.floor(room / PHONE_LINE_PX));
  if (!typing) return { budget, nav, grip: false, lines: Math.min(4, fits(free)), fixed: false };
  const most = Math.min(12, fits(free - PHONE_GRIP_PX + (waiting > 0 ? 0 : PHONE_PAD_OVER_PX)));
  /* The lower height shows five lines of a draft wherever there is room for them. */
  const medium = Math.max(3, Math.min(6, Math.max(Math.floor(most * 0.6), Math.min(5, most))));
  /* Pictures on a short screen, or a screen with room for one height only: the
     grip would change nothing. A call keeps its row, where its sign stands. */
  if (gripless || (most <= medium && !call)) return { budget, nav, grip: false, lines: Math.min(medium, fits(free)), fixed: true };
  const pulled = (tall ? most : medium) + Math.round(pull / PHONE_LINE_PX);
  return { budget, nav, grip: true, lines: Math.max(Math.min(3, most), Math.min(most, pulled)), fixed: true };
}
