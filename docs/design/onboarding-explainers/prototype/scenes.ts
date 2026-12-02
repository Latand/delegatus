/*
 * The two storyboards (design §5 and §6), one function per show. Each returns
 * slide n's final picture plus the transients that play into it, at stage
 * pixels for the layout: the wide stage (the band's width, 646 px in the 1440
 * dialog) and the narrow one (334 px on the phone and at 820). The wide
 * geometry is laid out at 646 px and its x coordinates scale with the band.
 * Map parts carry their id from design table 5.1, so the driver can check
 * that A7 adds none and shows all sixteen.
 */

import { along, curve, line, type Arrow, type Box, type Item, type Pt, type Pulse, type Scene } from "./engine";
import type { Show, Words } from "./strings";

export type Layout = "wide" | "narrow";
type Ctx = { L: Words; layout: Layout; W: number; image: string };

/** The sixteen parts of 06-orchestrator-map and the slide each first appears on (design table 5.1). */
export const PARTS: Record<string, number> = {
  you: 1, orch: 1, request: 1, "orch-board": 1, board: 1,
  legatus: 2, "legatus-link": 2,
  "board-builder": 3, builder: 3,
  "builder-reviewer": 4, reviewer: 4, "reviewer-board": 4,
  tick: 5, "tick-link": 5, "tick-board": 5,
  report: 6,
};

/** Each slide's movement, so the player's position line fills over movement and hold (design §5.4, §6.4). */
const DUR: Record<Show, number[]> = { a: [2600, 3000, 2000, 4600, 3000, 2400, 2500], b: [2800, 1100, 2400, 2000, 2100] };

const paperBox = (left: number, top: number, w: number, h: number): Box => ({ x: left + w / 2, y: top + h / 2, w, h });

/* ───────────────────────── Show A: how the orchestrator works ───────────────────────── */

function geometryA(layout: Layout, W: number) {
  const s = layout === "wide" ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  if (layout === "wide") {
    const g = {
      h: 232, X,
      you: [X(44), 108] as Pt, orch: [X(190), 108] as Pt, legatus: [X(190), 28] as Pt, tick: [X(190), 204] as Pt,
      board: [X(356), 108] as Pt, builder: [X(566), 44] as Pt, reviewer: [X(566), 172] as Pt,
      names: { you: "below", orch: "below-left", legatus: "left", tick: "right", board: "below", builder: "above", reviewer: "below" } as const,
      request: line([X(68), 100], [X(158), 100]), report: line([X(158), 116], [X(68), 116]),
      requestLabel: [X(113), 89] as Pt, reportLabel: [X(113), 128] as Pt,
      orchBoard: line([X(222), 108], [X(328), 108]),
      legatusLink: line([X(190), 46], [X(190), 78]), tickLink: line([X(190), 186], [X(190), 138]),
      tickBoard: line([X(207), 193], [X(331), 112]),
      boardBuilder: curve([X(382), 102], [X(543), 44]), builderReviewer: line([X(566), 67], [X(566), 149]),
      reviewerBoard: curve([X(543), 172], [X(382), 114]),
      fail: `M${X(547)},${160} C${X(512)},${142} ${X(512)},${74} ${X(547)},${56}`, failMark: [X(521), 108] as Pt, failLabel: [X(509), 108] as Pt,
      rowW: X(176), rowIcon: true,
      rows: [[X(360), 174], [X(360), 211]] as Pt[],
      rowBuilder: [X(552), 84] as Pt, branch: [X(552), 116] as Pt,
      needs: [X(10), 178] as Pt, reports: [X(10), 204] as Pt,
      bubble: [X(110), 58] as Pt, bubbleW: X(196),
      question: paperBox(X(416), 24, X(222), 184), catalog: paperBox(X(12), 10, X(222), 150), tile: 62,
      log: paperBox(X(480), 24, X(160), 118), logPad: 0, reportPaper: paperBox(X(416), 24, X(222), 196),
      watch: [X(436), 96] as Pt, wire: line([X(476), 96], [X(480), 96]) as string | null,
      toYou: `M${X(416)},${70} C${X(330)},${70} ${X(280)},${60} ${X(190)},${60} C${X(120)},${60} ${X(80)},${66} ${X(60)},${92}`,
      toLegatus: curve([X(416), 40], [X(208), 28]),
      apex: 40,
    };
    return g;
  }
  return {
    h: 392, X,
    you: [44, 96] as Pt, orch: [167, 96] as Pt, legatus: [290, 34] as Pt, tick: [290, 158] as Pt,
    board: [167, 230] as Pt, builder: [64, 330] as Pt, reviewer: [270, 330] as Pt,
    names: { you: "above", orch: "above", legatus: "left", tick: "left", board: "right", builder: "below", reviewer: "below" } as const,
    request: line([66, 89], [137, 89]), report: line([137, 104], [66, 104]),
    requestLabel: [101, 78] as Pt, reportLabel: [101, 116] as Pt,
    orchBoard: line([167, 126], [167, 204]),
    legatusLink: line([275, 42], [192, 83]), tickLink: line([275, 151], [192, 109]),
    tickBoard: line([275, 167], [190, 209]),
    boardBuilder: curve([160, 256], [64, 308], "v"), builderReviewer: line([86, 330], [248, 330]),
    reviewerBoard: curve([270, 308], [175, 256], "v"),
    fail: "M250,346 C214,372 120,372 84,346", failMark: [167, 366] as Pt, failLabel: [167, 383] as Pt,
    rowW: 136, rowIcon: false,
    rows: [[72, 208], [72, 245]] as Pt[],
    rowBuilder: [166, 330] as Pt, branch: [166, 362] as Pt,
    needs: [64, 148] as Pt, reports: [64, 172] as Pt,
    bubble: [126, 28] as Pt, bubbleW: 196,
    question: paperBox(12, 189, 310, 190), catalog: paperBox(12, 10, 310, 158), tile: 84,
    log: paperBox(12, 284, 310, 102), logPad: 92, reportPaper: paperBox(12, 189, 310, 190),
    watch: [62, 335] as Pt, wire: null as string | null,
    toYou: curve([40, 189], [44, 118], "v"),
    toLegatus: curve([290, 189], [290, 52], "v"),
    apex: 28,
  };
}

function showA(n: number, { L, layout, W, image }: Ctx): Scene {
  const g = geometryA(layout, W);
  const wide = layout === "wide";
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const pulses: Pulse[] = [];
  const last = n === 7;
  /* The slide's actors; every other map part is drawn quiet (design §4.9). */
  const actors: Record<number, string[]> = {
    1: ["you", "orch", "request", "orch-board", "board"],
    2: ["you", "orch", "legatus", "legatus-link"],
    3: ["board", "board-builder", "builder"],
    4: ["builder", "builder-reviewer", "reviewer", "reviewer-board", "board"],
    5: ["tick", "tick-link", "tick-board", "orch", "board"],
    6: ["orch", "report", "you"],
    7: [],
  };
  const quiet = (part: string) => !last && !actors[n].includes(part);
  /* A7: every part returns to full tone in the flow's order, 70 ms apart (design A7). */
  const ORDER = ["you", "request", "orch", "orch-board", "board", "board-builder", "builder", "builder-reviewer", "reviewer", "reviewer-board", "legatus", "legatus-link", "tick", "tick-link", "tick-board", "report"];
  const tone = (part: string) => (last ? { delay: 500 + ORDER.indexOf(part) * 70 } : {});
  const part = (item: Item & { part: string }) => items.push({ ...item, quiet: quiet(item.part), ...tone(item.part) });
  const link = (arrow: Arrow & { part: string }) => arrows.push({ ...arrow, quiet: quiet(arrow.part), ...tone(arrow.part) });
  const add = (item: Item) => items.push(item);

  /* ── The map's parts, each from the slide that adds it. ── */
  const enter = (slide: number, at: number) => (n === slide ? { at } : {});
  part({ id: "you", part: "you", kind: "disc", face: "you", size: 40, x: g.you[0], y: g.you[1], name: L.w("you"), nameAt: g.names.you, ...enter(1, 0) });
  const orchFx = n === 1 ? "sweep:1650" : n === 5 ? "sweep:2600" : undefined;
  part({ id: "orch", part: "orch", kind: "disc", face: "orchestrator", size: 44, bezel: true, x: g.orch[0], y: g.orch[1], name: L.role("orchestrator"), nameAt: g.names.orch, fx: orchFx, halo: n === 5 ? 2800 : undefined, ...enter(1, 150) });
  link({ id: "request", part: "request", d: g.request, ...enter(1, 1150) });
  add({ id: "request-label", kind: "label", text: L.w("request"), tone: "secondary", x: g.requestLabel[0], y: g.requestLabel[1], quiet: quiet("request"), ...(n === 1 ? { at: 1400, enter: "fade" as const } : {}) });
  link({ id: "orch-board", part: "orch-board", d: g.orchBoard, ...enter(1, 1900), ...(n === 1 ? { dur: 300 } : {}) });
  part({ id: "board", part: "board", kind: "square", name: L.board, nameAt: g.names.board, x: g.board[0], y: g.board[1], ...enter(1, 2000) });
  if (n >= 2) {
    part({ id: "legatus", part: "legatus", kind: "disc", face: "legatus", size: 32, x: g.legatus[0], y: g.legatus[1], name: L.legatus, nameAt: g.names.legatus, ...enter(2, 1500) });
    link({ id: "legatus-link", part: "legatus-link", d: g.legatusLink, dashed: true, endDot: true, ...enter(2, 1700) });
  }
  if (n >= 3) {
    link({ id: "board-builder", part: "board-builder", d: g.boardBuilder, ...enter(3, 400) });
    part({ id: "builder", part: "builder", kind: "disc", face: "builder", size: 40, x: g.builder[0], y: g.builder[1], name: L.role("builder"), nameAt: g.names.builder, fx: n === 3 ? "bob:1600:2" : n === 4 ? "bob:2400:1" : undefined, ...enter(3, 600) });
  }
  if (n >= 4) {
    link({ id: "builder-reviewer", part: "builder-reviewer", d: g.builderReviewer, ...enter(4, 0) });
    part({
      id: "reviewer", part: "reviewer", kind: "disc", face: "reviewer", size: 40, x: g.reviewer[0], y: g.reviewer[1], name: L.role("reviewer"), nameAt: g.names.reviewer,
      ...(n === 4 ? { at: 200, tag: { text: L.w("fresh"), at: 3100, until: 4100 }, fx: "renew:3100" } : {}),
    });
    link({ id: "reviewer-board", part: "reviewer-board", d: g.reviewerBoard, tone: "success", ...enter(4, 3950) });
  }
  if (n >= 5) {
    part({ id: "tick", part: "tick", kind: "clock", name: L.tick, nameAt: g.names.tick, x: g.tick[0], y: g.tick[1], ...enter(5, 300) });
    link({ id: "tick-link", part: "tick-link", d: g.tickLink, dashed: true, endDot: true, ...enter(5, 500) });
    link({ id: "tick-board", part: "tick-board", d: g.tickBoard, tone: "muted", head: "none", ...enter(5, 500) });
  }
  if (n >= 6) {
    link({ id: "report", part: "report", d: g.report, tone: "success", ...enter(6, 950) });
    add({ id: "report-label", kind: "label", text: L.w("report"), tone: "success", x: g.reportLabel[0], y: g.reportLabel[1], quiet: quiet("report"), ...(n === 6 ? { at: 1200, enter: "fade" as const } : {}) });
  }

  /* ── Tokens: no map part. A7 removes them all. ── */
  const rowAt = (i: number): Pt => g.rows[i];
  const row = (id: string, title: string, column: string, state: "inbox" | "progress" | "done", at: Pt, more: Partial<Item> = {}): Item =>
    ({ id, kind: "row", w: g.rowW, compact: !g.rowIcon, title, column, state, x: at[0], y: at[1], ...more } as Item);
  const rowBox = (at: Pt): Box => ({ x: at[0], y: at[1], w: g.rowW, h: 33 });
  const progress = L.column("assigned"), inbox = L.column("inbox");
  const question = (picked: boolean, pickAt?: number) => ({
    kind: "question" as const, head: L.w("asks"), title: L.w("question"),
    options: [{ text: L.w("names"), pill: L.recommended }, { text: L.w("both") }],
    ...(picked ? { picked: 0, by: "you" as const, pickAt } : {}),
  });
  const catalog = (play: boolean) => ({
    kind: "catalog" as const, head: L.w("catalog"), field: L.w("lamp"), noneText: L.w("none"), foundText: L.w("found"), image, tile: g.tile,
    ...(play ? { first: 1450, again: 3100, second: 3350, miss: [1750, 3650] as [number, number] } : {}),
  });
  const log = (blink?: number, sent?: number) => ({ kind: "log" as const, pad: g.logPad, title: L.w("task"), passed: L.w("passed"), owed: L.w("owed"), ...(blink !== undefined ? { blink } : {}), ...(sent !== undefined ? { sent: { text: L.w("sent"), at: sent } } : {}) });
  const report = (play: boolean) => ({ kind: "report" as const, head: L.reports, title: L.w("ready"), line: L.w("checks"), link: "#12", switchLabel: L.mergeSwitch, ...(play ? { linkAt: 1500, ringAt: 1700 } : {}) });
  const fieldRow = () => row("row-field", L.w("field"), inbox, "inbox", rowAt(0), g.rowIcon ? {} : {});

  if (n === 1) {
    /* The composer bubble types the request, then gives way to the Request arrow's riding dot. */
    add({ id: "bubble", kind: "bubble", text: L.w("ask"), typeAt: 300, w: g.bubbleW, x: g.bubble[0], y: g.bubble[1], at: 300, until: 1150, enter: "rise", top: true });
    add({ ...fieldRow(), path: along(g.orchBoard, 6).concat([rowAt(0)]), at: 2150, travel: 400 });
    add({ ...row("row-task", L.w("task"), progress, "progress", rowAt(1)), path: along(g.orchBoard, 6).concat([rowAt(1)]), at: 2270, travel: 400 });
  } else if (n < 7 && (wide || (n !== 2 && n !== 6))) {
    /* On the phone the question and the report open over the lower half, which holds this row: it waits under them. */
    add(fieldRow());
  }
  if (n === 7) {
    add({ ...fieldRow(), until: 300, path: [rowAt(0), g.board], travel: 300 });
  }

  const chips = (count: boolean, reports: boolean, more: { countUntil?: number; pop?: number; reportsAt?: number; until?: number } = {}) => {
    add({ id: "needs", kind: "chip", text: L.needsYou(count ? 1 : undefined), x: g.needs[0], y: g.needs[1], anchor: "left", ...(more.pop !== undefined ? { at: more.pop, enter: "pop" as const } : {}), ...(more.until !== undefined ? { until: more.until } : {}) });
    if (reports) add({ id: "reports", kind: "chip", text: L.reports, x: g.reports[0], y: g.reports[1], anchor: "left", ...(more.reportsAt !== undefined ? { at: more.reportsAt, enter: "pop" as const } : {}), ...(more.until !== undefined ? { until: more.until } : {}) });
  };

  if (n === 2) {
    /* The «In progress» row fills with the accent, unfolds into the question along the arc, and the map goes quiet. */
    add(row("row-press", L.w("task"), progress, "progress", rowAt(1), { press: 0, until: 120, enter: "none" } as Partial<Item>));
    add(makePaper("question", g.question, question(true, 2300), { morph: { other: rowBox(rowAt(1)), at: 120, dur: 950, skinText: L.w("task"), apex: g.apex } }));
    link({ id: "to-you", part: "token", d: g.toYou, tone: "muted", at: 1100 });
    link({ id: "to-legatus", part: "token", d: g.toLegatus, dashed: true, at: 1900 });
    /* «Needs you · 1» pops under You; its count leaves when you answer. */
    add({ id: "needs-count", kind: "chip", text: L.needsYou(1), x: g.needs[0], y: g.needs[1], anchor: "left", at: 1400, until: 2300, enter: "pop" });
    add({ id: "needs", kind: "chip", text: L.needsYou(), x: g.needs[0], y: g.needs[1], anchor: "left", at: 2300, enter: "fade" });
    pulses.push({ id: "answer", d: g.toYou, at: 2600, dur: 400, tone: "success", reverse: true });
  }
  if (n >= 3 && n <= 5) chips(false, false);
  if (n === 3) {
    add(makePaper("question-fold", g.question, question(true), { until: 400, morph: { other: rowBox(rowAt(1)), at: 0, dur: 400, back: true, skinText: L.w("task"), apex: g.apex } }));
    /* The folded paper is the row again under the board until it rides the curve to the builder. */
    add({ ...row("row-hold", L.w("task"), progress, "progress", rowAt(1)), at: 380, until: 800, enter: "fade" });
    add({ ...row("row-task", L.w("task"), progress, "progress", g.rowBuilder), path: [rowAt(1), ...along(g.boardBuilder, 10), g.rowBuilder], at: 800, travel: 600 });
    add({ id: "branch", kind: "chip", text: L.w("branch"), mono: true, x: g.branch[0], y: g.branch[1], at: 1400, enter: "rise" });
  }
  if (n === 4) {
    add({ id: "branch", kind: "chip", text: L.w("branch"), mono: true, x: g.branch[0], y: g.branch[1], until: 200, enter: "none" });
    /* A3's row waits under the builder, then rides to the reviewer and unfolds into the catalog. */
    add({ ...row("row-wait", L.w("task"), progress, "progress", g.rowBuilder), at: 0, until: 400, enter: "none" });
    add({ ...row("row-ride", L.w("task"), progress, "progress", g.reviewer), path: [g.rowBuilder, g.reviewer], at: 400, travel: 400, until: 800, enter: "none" });
    add(makePaper("catalog", g.catalog, catalog(true), { morph: { other: rowBox(g.reviewer), at: 800, dur: 600, skinText: L.w("task"), apex: g.apex } }));
    /* The fail edge: the reviewer back to the builder, in the warning tone, carrying a ✕. */
    arrows.push({ id: "fail", d: g.fail, tone: "warning", at: 1950, until: 3650 });
    add({ id: "fail-mark", kind: "mark", icon: "cross", tone: "warning", x: g.failMark[0], y: g.failMark[1], at: 2200, until: 3650, enter: "pop" });
    add({ id: "fail-label", kind: "label", text: L.w("fix"), tone: "warning", x: g.failLabel[0], y: g.failLabel[1], anchor: wide ? "right" : "center", at: 2200, until: 3650, enter: "fade" });
    pulses.push({ id: "fixed", d: g.builderReviewer, at: 2600, dur: 400, tone: "accent" });
    add({ ...row("row-checked", L.w("task"), progress, "progress", rowAt(1), { checkAt: 3950 } as Partial<Item>), path: [g.reviewer, ...along(g.reviewerBoard, 10), rowAt(1)], at: 3950, travel: 600 });
  }
  if (n === 5) {
    add(makePaper("catalog-fold", g.catalog, catalog(false), { until: 300, morph: { other: rowBox(rowAt(1)), at: 0, dur: 300, back: true, skinText: L.w("task"), apex: g.apex } }));
    add({ ...row("row-done", L.w("task"), progress, "progress", rowAt(1), { checkAt: 0 } as Partial<Item>), until: 900, enter: "none", at: 300 });
    add(makePaper("log", g.log, log(2300), { morph: { other: rowBox(rowAt(1)), at: 900, dur: 700, skinText: L.w("task"), apex: g.apex } }));
    add({ id: "watch", kind: "watch", word: L.tick, hand: 120, fx: "hand:1900:-60:120", x: g.watch[0], y: g.watch[1], from: g.tick, travel: 300, at: 1600, iris: { at: 1600, dur: 300 } });
    if (g.wire) arrows.push({ id: "wire", d: g.wire, tone: "muted", head: "none", at: 1900, dur: 200 });
    pulses.push({ id: "check", d: g.tickBoard, at: 1900, dur: 400, tone: "accent" });
    pulses.push({ id: "wake", d: g.tickLink, at: 2500, dur: 300, tone: "accent" });
  }
  if (n === 6) {
    chips(false, true, { reportsAt: 950 });
    add({ id: "watch", kind: "watch", word: L.tick, hand: 120, x: g.watch[0], y: g.watch[1], until: 250, iris: { at: 0, dur: 250, out: true } });
    add(makePaper("log", g.log, log(undefined, 250), { until: 650, blankAt: 450 }));
    add(makePaper("report", g.reportPaper, report(true), { morph: { other: g.log, at: 650, dur: 300, skin: "paper", apex: 0, tilts: [-3, -2, 1, 0] } }));
  }
  if (n === 7) {
    chips(false, true, { until: 300 });
    add(makePaper("report-fold", g.reportPaper, report(false), { until: 400, morph: { other: { x: g.reports[0] + 30, y: g.reports[1], w: 60, h: 22 }, at: 0, dur: 400, back: true, skin: "paper", apex: g.apex } }));
    /* One dot runs the story once: Request → board → builder → reviewer → board → tick → orchestrator → Report. */
    const chain: [string, boolean, "accent" | "success"][] = [
      [g.request, false, "accent"], [g.orchBoard, false, "accent"], [g.boardBuilder, false, "accent"], [g.builderReviewer, false, "accent"],
      [g.reviewerBoard, false, "success"], [g.tickBoard, true, "accent"], [g.tickLink, false, "accent"], [g.report, false, "success"],
    ];
    let at = 900;
    const step = 1600 / chain.length;
    chain.forEach(([d, reverse, t], i) => { pulses.push({ id: `story-${i}`, d, at, dur: step, tone: t, reverse }); at += step; });
  }
  return { items, arrows, pulses, h: g.h, dur: DUR.a[n - 1] };
}

function makePaper(id: string, box: Box, body: Extract<Item, { kind: "paper" }>["body"], more: Partial<Item> = {}): Item {
  return { id, kind: "paper", w: box.w, h: box.h, body, x: box.x, y: box.y, ...more } as Item;
}

/* ───────────────────────── Show B: how Legatus works ───────────────────────── */

function geometryB(layout: Layout, W: number) {
  const s = layout === "wide" ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  if (layout === "wide") {
    const fork: Pt = [X(266), 106];
    return {
      h: 256, X,
      paper: paperBox(X(16), 18, X(250), 176), lane: [X(16), 208] as Pt, laneW: X(250),
      you: [X(440), 52] as Pt, legatus: [X(440), 168] as Pt, nameAt: "right" as const, nameW: undefined as number | undefined,
      needs: [X(504), 40] as Pt,
      box: [X(432), 110] as Pt, boxW: X(176),
      toYou: curve(fork, [X(416), 52]), toLegatus: curve(fork, [X(416), 168]),
      back: `M${X(424)},${184} C${X(380)},${214} ${X(300)},${214} ${X(258)},${186}`, chip: [X(262), 186] as Pt,
      switchAt: [X(306), 238] as Pt, switchW: undefined as number | undefined,
      record: paperBox(X(16), 22, X(250), 92), orchHead: [X(28), 140] as Pt, answerChip: [X(44), 140] as Pt, laneB4: [X(16), 172] as Pt,
      boxToLegatus: curve([X(432), 128], [X(440), 146], "v"),
      apex: 40,
    };
  }
  const fork: Pt = [200, 176];
  return {
    h: 420, X,
    paper: paperBox(12, 12, 310, 156), lane: [12, 182] as Pt, laneW: 108,
    you: [60, 238] as Pt, legatus: [274, 238] as Pt, nameAt: "below" as const, nameW: 120,
    needs: [60, 318] as Pt,
    box: [167, 236] as Pt, boxW: 124,
    toYou: curve(fork, [60, 216], "v"), toLegatus: curve(fork, [274, 216], "v"),
    back: "M296,226 C314,206 316,190 312,174", chip: [316, 158] as Pt,
    switchAt: [12, 396] as Pt, switchW: 310,
    record: paperBox(12, 12, 310, 92), orchHead: [24, 128] as Pt, answerChip: [40, 128] as Pt, laneB4: [12, 152] as Pt,
    boxToLegatus: curve([229, 236], [252, 236]),
    apex: 28,
  };
}

function showB(n: number, { L, layout, W }: Ctx): Scene {
  const g = geometryB(layout, W);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const pulses: Pulse[] = [];
  const add = (item: Item) => items.push(item);
  const actors: Record<number, string[]> = {
    1: ["paper", "you", "to-you", "needs", "lane"],
    2: ["legatus", "to-legatus", "switch"],
    3: ["switch", "to-legatus", "box", "legatus", "paper", "back", "chip", "needs", "lane"],
    4: ["record", "orch-head", "answer", "lane"],
    5: ["you", "paper", "to-you", "to-legatus", "switch", "legatus"],
  };
  const q = (id: string) => !actors[n].includes(id);
  const question = (picked?: { by: "you" | "legatus"; at?: number }) => ({
    kind: "question" as const, head: L.w("asks"), title: L.w("question"),
    options: [{ text: L.w("names"), pill: L.recommended }, { text: L.w("both") }],
    ...(n === 1 ? { age: [{ text: L.hoursAgo(1), at: 2050 }, { text: L.hoursAgo(2), at: 2250 }, { text: L.hoursAgo(4), at: 2450 }] } : n <= 3 ? { age: [{ text: L.hoursAgo(4) }] } : {}),
    ...(picked ? { picked: 0, by: picked.by, pickAt: picked.at } : {}),
  });
  const laneRow = (at: Pt, running: boolean, more: Partial<Item> = {}) => add({ id: "lane", kind: "lane", w: g.laneW, running, x: at[0], y: at[1], anchor: "left", quiet: q("lane"), ...more } as Item);
  const you = (away: boolean, more: Partial<Item> = {}) => add({
    id: "you", kind: "disc", face: "you", size: layout === "wide" ? 44 : 40, x: g.you[0], y: g.you[1], name: L.w("you"), sub: L.w("canAnswer"), nameAt: g.nameAt, nameW: g.nameW, away, quiet: q("you"), ...more,
  } as Item);
  const legatus = (off: boolean, more: Partial<Item> = {}) => add({
    id: "legatus", kind: "disc", face: "legatus", size: layout === "wide" ? 44 : 40, x: g.legatus[0], y: g.legatus[1], name: L.legatus, sub: L.w("allProjects"), nameAt: g.nameAt, nameW: g.nameW, off, quiet: q("legatus"), ...more,
  } as Item);
  const switchItem = (on: boolean, more: Partial<Item> = {}) => add({ id: "switch", kind: "switch", on, label: L.legatusSwitch, w: g.switchW, x: g.switchAt[0], y: g.switchAt[1], anchor: "left", quiet: q("switch"), ...more } as Item);
  const needs = (count: boolean, more: Partial<Item> = {}) => add({ id: "needs", kind: "chip", text: L.needsYou(count ? 1 : undefined), x: g.needs[0], y: g.needs[1], anchor: layout === "wide" ? "left" : "center", quiet: q("needs"), ...more } as Item);

  if (n === 1) {
    add({ id: "lane-task", kind: "row", w: 168, title: L.w("task"), column: L.column("assigned"), state: "progress", x: g.paper.x - g.paper.w / 2 + 84, y: g.paper.y + g.paper.h / 2 - 24, at: 0, until: 200, enter: "none" });
    add(makePaper("paper", g.paper, question(), { morph: { other: { x: g.paper.x - g.paper.w / 2 + 84, y: g.paper.y + g.paper.h / 2 - 24, w: 168, h: 34 }, at: 200, dur: 950, skinText: L.w("task"), apex: g.apex } }));
    you(true, { at: 1150, enter: "fade" });
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", at: 1350 });
    needs(true, { at: 1500, enter: "pop" });
    laneRow(g.lane, false, { stopAt: 2050 });
  }
  if (n === 2) {
    add(makePaper("paper", g.paper, question()));
    you(true);
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", quiet: true });
    needs(true);
    laneRow(g.lane, false);
    legatus(false, { at: 0, enter: "fade" });
    arrows.push({ id: "to-legatus", d: g.toLegatus, dashed: true, at: 200 });
    switchItem(false, { at: 600, enter: "fade", fx: "ring:800" } as Partial<Item>);
  }
  if (n === 3) {
    add(makePaper("paper", g.paper, question({ by: "legatus", at: 1200 })));
    you(true);
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", quiet: true });
    add({ id: "needs-count", kind: "chip", text: L.needsYou(1), x: g.needs[0], y: g.needs[1], anchor: layout === "wide" ? "left" : "center", until: 1200, enter: "none" });
    needs(false, { at: 1200, enter: "fade" });
    laneRow(g.lane, true, { runAt: 2100 });
    legatus(false);
    switchItem(true, { flipAt: 0 } as Partial<Item>);
    arrows.push({ id: "to-legatus-dashed", d: g.toLegatus, dashed: true, until: 200 });
    arrows.push({ id: "to-legatus", d: g.toLegatus, at: 200 });
    add({ id: "box", kind: "box", small: L.w("previous"), big: L.w("previousValue"), w: g.boxW, x: g.box[0], y: g.box[1], anchor: layout === "wide" ? "left" : "center", at: 600 });
    pulses.push({ id: "recall", d: g.boxToLegatus, at: 900, dur: 300 });
    arrows.push({ id: "back", d: g.back, tone: "success", at: 1500 });
    add({ id: "answer", kind: "chip", text: L.w("answer"), tone: "success", x: g.chip[0], y: g.chip[1], anchor: "right", at: 1700, enter: "pop", top: true });
  }
  if (n === 4) {
    add(makePaper("paper-fold", g.paper, question({ by: "legatus" }), { until: 400, morph: { other: g.record, at: 0, dur: 400, back: true, skin: "paper", apex: 0, tilts: [-2, -1, 1, 0] } }));
    add(makePaper("record", g.record, { kind: "record", head: L.answered("03:12"), title: L.w("question"), choice: L.w("names") }, { at: 380, enter: "fade" }));
    add({ id: "orch-head", kind: "disc", face: "orchestrator", size: 20, x: g.orchHead[0], y: g.orchHead[1], at: 400, enter: "fade" });
    add({ id: "answer", kind: "chip", text: L.w("answer"), tone: "success", face: "legatus", x: g.answerChip[0], y: g.answerChip[1], anchor: "left", from: g.chip, at: 600, travel: 400, top: true });
    you(true);
    legatus(false);
    switchItem(true);
    laneRow(g.laneB4, true, { at: 1000, enter: "fade" });
    add({ id: "box", kind: "box", small: L.w("previous"), big: L.w("previousValue"), w: g.boxW, x: g.box[0], y: g.box[1], anchor: layout === "wide" ? "left" : "center", until: 1000, enter: "none" });
    arrows.push({ id: "back", d: g.back, tone: "success", until: 1000 });
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", until: 300 });
    arrows.push({ id: "to-legatus", d: g.toLegatus, until: 300 });
  }
  if (n === 5) {
    add(makePaper("record-under", g.record, { kind: "record", head: L.answered("03:12"), title: L.w("question"), choice: L.w("names") }, { until: 500, enter: "none" }));
    add(makePaper("paper", g.paper, {
      kind: "question", head: L.w("asks"), title: L.w("prices"), options: [{ text: L.w("yes"), pill: L.recommended }, { text: L.w("no") }], picked: 0, by: "you", pickAt: 1100,
    }, { from: [g.paper.x + 40, g.paper.y], at: 300, travel: 500 }));
    you(false, { fx: "pop:0" } as Partial<Item>);
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", at: 800, dur: 300 });
    arrows.push({ id: "to-legatus", d: g.toLegatus, at: 800, dur: 300, head: "bar", quiet: true });
    switchItem(false, { flipAt: 1600 } as Partial<Item>);
    add({ id: "legatus-on", kind: "disc", face: "legatus", size: layout === "wide" ? 44 : 40, x: g.legatus[0], y: g.legatus[1], until: 1800, enter: "none" });
    legatus(true, { at: 1800, enter: "fade" });
  }
  return { items, arrows, pulses, h: g.h, dur: DUR.b[n - 1] };
}

export function sceneFor(show: Show, slide: number, ctx: Ctx): Scene {
  return show === "a" ? showA(slide, ctx) : showB(slide, ctx);
}
