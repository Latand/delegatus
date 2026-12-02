import { along, curve, line } from "./paths";
import { makePaper, paperBox, questionHeight, type Arrow, type Box, type Item, type Layout, type Pt, type Pulse, type Scene, type StageContext } from "./scene";
import type { Words } from "./words";

/*
 * How the orchestrator works (design §5): eight slides that assemble the map
 * of 06-orchestrator-map one part at a time. Each call returns slide n's final
 * picture plus the transients that play into it, laid out for the wide stage
 * (the band's width, 646 px in the 1440 dialog) and the narrow one (334 px on
 * the phone). The wide geometry is laid out at 646 px and its x coordinates
 * scale with the band. Map parts carry their id from design table 5.1; what is
 * no map part (a task row, a paper, a chip, slide 7's server) has left before
 * the closing map, so that map is the sum of the parts before it.
 */

/** The sixteen parts of the map and the slide each first appears on (design table 5.1). */
export const ORCHESTRATOR_PARTS: Record<string, number> = {
  you: 1, orch: 1, request: 1, "orch-board": 1, board: 1,
  legatus: 2, "legatus-link": 2,
  "board-builder": 3, builder: 3,
  "builder-reviewer": 4, reviewer: 4, "reviewer-board": 4,
  tick: 5, "tick-link": 5, "tick-board": 5,
  report: 6,
};

/** Each slide's movement, ms, so the player's position line fills over movement and hold (design §5.4). */
export const ORCHESTRATOR_MOVEMENT = [2600, 3000, 2000, 4600, 3000, 2400, 2700, 2500];
const DEPLOY = 7, MAP = 8;

function geometry(layout: Layout, W: number, L: Words) {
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
      /* The mint curve leaves the reviewer's upper left, so the catalog can open beside the reviewer under it. */
      reviewerBoard: `M${X(550)},154 C${X(530)},124 ${X(446)},120 ${X(382)},120`,
      fail: `M${X(547)},${160} C${X(512)},${142} ${X(512)},${74} ${X(547)},${56}`, failMark: [X(521), 108] as Pt, failLabel: [X(509), 108] as Pt,
      rowW: X(176), rowIcon: true,
      /* The rows dock above the board, left of its centre: the band under the board is the catalog's. */
      rows: [[X(310), 21], [X(310), 60]] as Pt[],
      rowBuilder: [X(552), 84] as Pt, branch: [X(552), 116] as Pt,
      needs: [X(10), 178] as Pt, reports: [X(10), 204] as Pt,
      bubble: [X(110), 58] as Pt, bubbleW: X(196),
      question: paperBox(X(406), 24, X(222), questionHeight(L.w("question"), X(222))), catalog: paperBox(X(194), 156, X(330), 70), tile: 40,
      log: paperBox(X(470), 24, X(160), 118), logPad: 0, reportPaper: paperBox(X(406), 24, X(222), 196),
      watch: [X(426), 96] as Pt, wire: line([X(466), 96], [X(470), 96]) as string | null,
      toYou: `M${X(406)},${70} C${X(330)},${70} ${X(280)},${60} ${X(190)},${60} C${X(120)},${60} ${X(80)},${66} ${X(60)},${92}`,
      toLegatus: curve([X(406), 40], [X(208), 28]),
      /* Slide 7: the server stands over the board, where the rows docked; the merged change waits where its line will draw. */
      server: [X(384), 30] as Pt, serverNameAt: "right" as const, toServer: curve([X(214), 92], [X(358), 30]),
      merged: [X(284), 62] as Pt, pull: [X(440), 128] as Pt, say: [X(94), 58] as Pt, sayW: 164,
      apex: 40,
    };
    return g;
  }
  return {
    h: 472, X,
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
    fail: "M250,346 C214,372 120,372 84,346", failMark: [167, 366] as Pt, failLabel: [157, 366] as Pt,
    rowW: 136, rowIcon: false,
    rows: [[72, 206], [72, 245]] as Pt[],
    rowBuilder: [166, 330] as Pt, branch: [166, 362] as Pt,
    needs: [64, 148] as Pt, reports: [64, 172] as Pt,
    bubble: [126, 28] as Pt, bubbleW: 196,
    /* The lower band (y 372–466) under the builder and the reviewer holds the catalog and the log. */
    question: paperBox(12, 189, 310, questionHeight(L.w("question"), 310)), catalog: paperBox(70, 380, 252, 84), tile: 40,
    log: paperBox(12, 372, 310, 94), logPad: 92, reportPaper: paperBox(12, 189, 310, 190),
    watch: [56, 419] as Pt, wire: null as string | null,
    toYou: curve([40, 189], [44, 118], "v"),
    toLegatus: curve([290, 189], [290, 52], "v"),
    /* Slide 7: the server stands left of the board, where the rows docked. */
    server: [56, 198] as Pt, serverNameAt: "below" as const, toServer: "M152,122 C150,168 124,198 84,198",
    merged: [98, 150] as Pt, pull: [56, 300] as Pt, say: [94, 28] as Pt, sayW: 164,
    apex: 28,
  };
}

export function orchestratorScene(n: number, { L, layout, W, image }: StageContext): Scene {
  const g = geometry(layout, W, L);
  const wide = layout === "wide";
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const pulses: Pulse[] = [];
  const last = n === MAP;
  /* The slide's actors; every other map part is drawn quiet (design §4.9). */
  const actors: Record<number, string[]> = {
    1: ["you", "orch", "request", "orch-board", "board"],
    2: ["you", "orch", "legatus", "legatus-link"],
    3: ["board", "board-builder", "builder"],
    4: ["builder", "builder-reviewer", "reviewer", "reviewer-board", "board"],
    5: ["tick", "tick-link", "tick-board", "orch", "board"],
    6: ["orch", "report", "you"],
    7: ["you", "request", "orch"],
    8: [],
  };
  const quiet = (part: string) => !last && !actors[n].includes(part);
  /* The closing map: every part returns to full tone in the flow's order, 70 ms apart (design §5.3, A8). */
  const ORDER = ["you", "request", "orch", "orch-board", "board", "board-builder", "builder", "builder-reviewer", "reviewer", "reviewer-board", "legatus", "legatus-link", "tick", "tick-link", "tick-board", "report"];
  const tone = (part: string) => (last ? { delay: 500 + ORDER.indexOf(part) * 70 } : {});
  const part = (item: Item & { part: string }) => items.push({ ...item, quiet: quiet(item.part), ...tone(item.part) });
  const link = (arrow: Arrow & { part: string }) => arrows.push({ ...arrow, quiet: quiet(arrow.part), ...tone(arrow.part) });
  const add = (item: Item) => items.push(item);

  /* ── The map's parts, each from the slide that adds it. ── */
  const enter = (slide: number, at: number) => (n === slide ? { at } : {});
  part({ id: "you", part: "you", kind: "disc", face: "you", size: 40, x: g.you[0], y: g.you[1], name: L.w("you"), nameAt: g.names.you, ...enter(1, 0) });
  const orchFx = n === 1 || n === DEPLOY ? "sweep:1650" : n === 5 ? "sweep:2600" : undefined;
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
    /* On the wide stage the log (A5) and the report (A6) cover the builder: its name leaves with its disc. */
    const covered = wide && (n === 5 || n === 6);
    part({ id: "builder", part: "builder", kind: "disc", face: "builder", size: 40, x: g.builder[0], y: g.builder[1], name: covered && n === 6 ? undefined : L.role("builder"), nameUntil: covered && n === 5 ? 900 : undefined, nameAt: g.names.builder, fx: n === 3 ? "bob:1600:2" : n === 4 ? "bob:2400:1" : undefined, ...enter(3, 600) });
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

  /* ── Tokens: no map part. The closing map has none of them. ── */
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
  const fieldRow = () => row("row-field", L.w("field"), inbox, "inbox", rowAt(0));

  if (n === 1) {
    /* The composer bubble types the request and stays over the Request arrow: the still names what was asked. */
    add({ id: "bubble", kind: "bubble", text: L.w("ask"), typeAt: 300, w: g.bubbleW, x: g.bubble[0], y: g.bubble[1], at: 300, enter: "rise", top: true });
    add({ ...fieldRow(), path: along(g.orchBoard, 6).concat([rowAt(0)]), at: 2150, travel: 400 });
    add({ ...row("row-task", L.w("task"), progress, "progress", rowAt(1)), path: along(g.orchBoard, 6).concat([rowAt(1)]), at: 2270, travel: 400 });
  } else if (n < DEPLOY && n !== 2 && (wide || n !== 6)) {
    /* The question's curves (A2) and, on the phone, the report (A6) cross where this row docks: it steps aside. */
    add(fieldRow());
  }
  if (n === 2) {
    add({ ...fieldRow(), until: 200, enter: "none" });
    add({ id: "bubble", kind: "bubble", text: L.w("ask"), w: g.bubbleW, x: g.bubble[0], y: g.bubble[1], until: 200, enter: "none", top: true });
  }
  /* «Needs you» and, from the report on, «Reports» under You. */
  const chips = (more: { reportsAt?: number; until?: number } = {}) => {
    const leaves = more.until !== undefined ? { until: more.until, enter: "none" as const } : {};
    add({ id: "needs", kind: "chip", text: L.needsYou(), x: g.needs[0], y: g.needs[1], anchor: "left", ...leaves });
    if (n >= 6) add({ id: "reports", kind: "chip", text: L.reports, x: g.reports[0], y: g.reports[1], anchor: "left", ...(more.reportsAt !== undefined ? { at: more.reportsAt, enter: "pop" as const } : {}), ...leaves });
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
  if (n >= 3 && n <= 5) chips();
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
    add({ ...row("row-wait", L.w("task"), progress, "progress", g.rowBuilder), at: 0, until: 400, enter: "none", cut: true });
    add({ ...row("row-ride", L.w("task"), progress, "progress", g.reviewer), path: [g.rowBuilder, g.reviewer], at: 400, travel: 400, until: 800, enter: "none" });
    add(makePaper("catalog", g.catalog, catalog(true), { morph: { other: rowBox(g.reviewer), at: 800, dur: 600, skinText: L.w("task"), apex: g.apex } }));
    /* The fail edge: the reviewer back to the builder, in the warning tone, carrying a ✕. */
    arrows.push({ id: "fail", d: g.fail, tone: "warning", at: 1950, until: 3650 });
    add({ id: "fail-mark", kind: "mark", icon: "cross", tone: "warning", x: g.failMark[0], y: g.failMark[1], at: 2200, until: 3650, enter: "pop" });
    add({ id: "fail-label", kind: "label", text: L.w("fix"), tone: "warning", x: g.failLabel[0], y: g.failLabel[1], anchor: "right", at: 2200, until: 3650, enter: "fade" });
    pulses.push({ id: "fixed", d: g.builderReviewer, at: 2600, dur: 400, tone: "accent" });
    add({ ...row("row-checked", L.w("task"), progress, "progress", rowAt(1), { checkAt: 3950 } as Partial<Item>), path: [g.reviewer, ...along(g.reviewerBoard, 10), rowAt(1)], at: 3950, travel: 600 });
  }
  if (n === 5) {
    add(makePaper("catalog-fold", g.catalog, catalog(false), { until: 300, morph: { other: rowBox(rowAt(1)), at: 0, dur: 300, back: true, skinText: L.w("task"), apex: g.apex } }));
    add({ ...row("row-done", L.w("task"), progress, "progress", rowAt(1), { checkAt: 0 } as Partial<Item>), until: 900, enter: "none", at: 300 });
    add(makePaper("log", g.log, log(2300), { morph: { other: rowBox(rowAt(1)), at: 900, dur: 700, skinText: L.w("task"), apex: g.apex } }));
    /* The watch opens out of the tick and carries no word of its own: the tick's name stays the one «Тікер». */
    add({ id: "watch", kind: "watch", hand: 120, fx: "hand:1900:-60:120", x: g.watch[0], y: g.watch[1], from: g.tick, travel: 300, at: 1600, iris: { at: 1600, dur: 300 } });
    if (g.wire) arrows.push({ id: "wire", d: g.wire, tone: "muted", head: "none", at: 1900, dur: 200 });
    pulses.push({ id: "check", d: g.tickBoard, at: 1900, dur: 400, tone: "accent" });
    pulses.push({ id: "wake", d: g.tickLink, at: 2500, dur: 300, tone: "accent" });
  }
  if (n === 6) {
    chips({ reportsAt: 950 });
    add({ id: "watch", kind: "watch", hand: 120, x: g.watch[0], y: g.watch[1], until: 250, iris: { at: 0, dur: 250, out: true } });
    add(makePaper("log", g.log, log(undefined, 250), { until: 650, blankAt: 450 }));
    add(makePaper("report", g.reportPaper, report(true), { morph: { other: g.log, at: 650, dur: 300, skin: "paper", apex: 0, tilts: [-3, -2, 1, 0] } }));
  }
  /* Slide 7: the report folds away, its pull request lies merged beside the orchestrator, and the server stands with
     no line to it. You write; the orchestrator takes the request; only then does the line draw and the change go. */
  const ask = { id: "deploy-ask", kind: "bubble", text: L.w("deployAsk"), w: g.sayW, x: g.say[0], y: g.say[1], top: true } as const;
  const server = { id: "server", kind: "square", icon: "server", name: L.w("server"), nameAt: g.serverNameAt, sub: L.w("live"), x: g.server[0], y: g.server[1] } as const;
  if (n === DEPLOY) {
    const merged = { kind: "chip", text: `#12 ${L.merged}`, icon: "check", top: true } as const;
    chips({ until: 400 });
    if (wide) add({ ...fieldRow(), until: 200, enter: "none" });
    add(makePaper("report-fold", g.reportPaper, report(false), { until: 400, morph: { other: { x: g.reports[0] + 30, y: g.reports[1], w: 60, h: 22 }, at: 0, dur: 400, back: true, skin: "paper", apex: g.apex } }));
    add({ ...merged, id: "merged", x: g.merged[0], y: g.merged[1], from: g.pull, at: 50, travel: 500, until: 2100, cut: true });
    add({ ...server, subAt: 2500, at: 500 });
    add({ ...ask, typeAt: 750, at: 750, enter: "rise" });
    pulses.push({ id: "deploy-request", d: g.request, at: 1350, dur: 350 });
    arrows.push({ id: "to-server", d: g.toServer, at: 2000 });
    add({ ...merged, id: "merged-ride", x: g.server[0], y: g.server[1], path: [g.merged, ...along(g.toServer, 10).slice(4), g.server], at: 2100, travel: 400, until: 2450, enter: "none" });
  }
  if (last) {
    add({ ...ask, until: 200, enter: "none" });
    add({ ...server, until: 300, enter: "none" });
    arrows.push({ id: "to-server", d: g.toServer, until: 50 });
    /* One dot runs the story once: Request → board → builder → reviewer → board → tick → orchestrator → Report. */
    const chain: [string, boolean, "accent" | "success"][] = [
      [g.request, false, "accent"], [g.orchBoard, false, "accent"], [g.boardBuilder, false, "accent"], [g.builderReviewer, false, "accent"],
      [g.reviewerBoard, false, "success"], [g.tickBoard, true, "accent"], [g.tickLink, false, "accent"], [g.report, false, "success"],
    ];
    let at = 900;
    const step = 1600 / chain.length;
    chain.forEach(([d, reverse, t], i) => { pulses.push({ id: `story-${i}`, d, at, dur: step, tone: t, reverse }); at += step; });
  }
  return { items, arrows, pulses, h: g.h, dur: ORCHESTRATOR_MOVEMENT[n - 1] };
}
