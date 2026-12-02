/*
 * The storyboard (design §4 and §5) staged two ways (§6). Each function
 * returns slide n's final picture plus the transients that play into it, at
 * stage pixels for the layout's width. Positions were laid out against the
 * longest labels (uk) at 646 px (the 1440 dialog's band) and 334 px (the
 * phone sheet); the driver measures every label's text range for overlap,
 * clipping, size and contrast on each frame.
 */

import type { Arrow, Item, Role, Scene } from "./engine";
import type { Show, Words_ } from "./strings";

export type Layout = "wide" | "narrow";
export type Variant = 1 | 2;
type Ctx = { L: Words_; layout: Layout; W: number };

const pt = (x: number, y: number): [number, number] => [x, y];
const arrow = (id: string, pts: [number, number][], more: Partial<Arrow> = {}): Arrow => ({ id, pts, ...more });

/* ───────────────────────── Variant 1: the map ───────────────────────── */

/** Column centres of a board with weighted columns. */
const columnsAt = (left: number, width: number, weights: number[]) => {
  const total = weights.reduce((a, b) => a + b, 0);
  let run = left;
  return weights.map((w) => { const size = (width * w) / total; const centre = run + size / 2; run += size; return { centre, size, right: run }; });
};
/* The narrow board gives the Waiting column less room, so the card's longest word keeps its padding (uk). */
const NARROW_WEIGHTS = [1.06, 1.06, 0.82, 1.06];

function mapA(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const s = wide ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const last = n === 7;
  /* Which parts are the slide's own; the rest are drawn quiet (design §6, variant 1). */
  const focus = new Set<string>({
    1: ["you", "orch", "bubble", "msg1"],
    2: ["orch", "board", "card", "task"],
    3: ["card", "lane", "builder", "reviewer", "fix", "fixlabel", "link", "pass"],
    4: ["orch", "builder", "needs", "form", "ask", "back"],
    5: ["reviewer", "merge", "auto", "main", "pr1", "pr2", "prtag"],
    6: ["you", "orch", "msg", "deploybubble", "handoff", "deployer", "server", "ship"],
    7: [],
  }[n]);
  const quiet = (id: string) => !last && !focus.has(id);
  const add = (item: Item) => items.push({ ...item, quiet: item.until === undefined ? quiet(item.id) : false });
  const line = (a: Arrow) => arrows.push({ ...a, quiet: a.until === undefined ? quiet(a.id) : false, tone: a.tone ?? (quiet(a.id) ? "muted" : "accent") });

  /* Geometry. Wide: the board top right, the lane under it, a corridor between them for the deploy hand-off.
     Narrow: You, the orchestrator and (from A6) the deployer and the server in the top row, so the request
     runs along one line; Needs you and Reports under them; the board; the lane in one row. */
  const g = wide ? {
    you: pt(34, 40), orch: pt(150, 40),
    needs: pt(8, 96), reports: pt(8, 122), reportLines: [146, 162, 178], reportX: 12, formAt: pt(8, 142), formW: 172,
    boardL: 246, boardT: 4, boardW: W - 254, boardH: 82, weights: [1, 1, 1, 1],
    lane: { l: 190, t: 119, w: W - 196, h: 65 }, rowA: 149,
    builder: X(236), reviewer: X(314), merge: X(396), main: X(470),
    deployer: pt(X(548), 149), server: pt(X(616), 149),
  } : {
    you: pt(40, 40), orch: pt(140, 40),
    needs: pt(170, 96), reports: pt(170, 124), reportLines: [148, 164, 180], reportX: 174, formAt: pt(170, 148), formW: 156,
    boardL: 8, boardT: 196, boardW: 318, boardH: 86, weights: NARROW_WEIGHTS,
    lane: { l: 8, t: 292, w: 318, h: 86 }, rowA: 338,
    builder: 48, reviewer: 126, merge: 216, main: 298,
    deployer: pt(236, 40), server: pt(306, 40),
  };
  const H = wide ? 190 : 384;
  const cols = columnsAt(g.boardL, g.boardW, g.weights);
  const col = (i: number) => Math.round(cols[i].centre);
  const cardW = Math.round(cols[0].size - (wide ? 10 : 6));
  const doneW = Math.round(cols[3].size - (wide ? 10 : 6));
  const rowA = g.rowA;
  const mainX = g.main;
  const boardBottom = g.boardT + g.boardH;
  const colLine = Math.round(cols[0].right);

  /* The standing paths, shared by the arrows and the tokens that travel them. */
  const msgPts = wide ? [pt(52, 34), pt(132, 34)] : [pt(58, 36), pt(122, 36)];
  const askPts = wide
    ? [pt(222, rowA - 4), pt(208, rowA - 4), pt(208, 52), pt(167, 52)]
    : [pt(g.builder, rowA - 16), pt(g.builder, boardBottom + 5), pt(colLine, boardBottom + 5), pt(colLine, 48), pt(125, 48)];
  const handoffPts = wide
    ? [pt(167, 42), pt(226, 42), pt(226, boardBottom + 8), pt(g.deployer[0], boardBottom + 8), pt(g.deployer[0], g.deployer[1] - 17)]
    : [pt(158, 36), pt(g.deployer[0] - 18, 36)];
  const back = <T,>(pts: T[]) => [...pts].reverse();

  /* A1 — you ask. The first slide draws its two actors in the middle of the stage, the orchestrator asleep until
     the message reaches it; from A2 they glide to their corner of the map as the board arrives. */
  const centre = n === 1;
  const youAt = centre ? (wide ? pt(X(213), 112) : pt(80, 192)) : g.you;
  const orchAt = centre ? (wide ? pt(X(433), 112) : pt(254, 192)) : g.orch;
  const bubbleAt = wide ? pt(X(323), 76) : pt(167, 156);
  const glide = n === 2 ? { at: 250 } : {};
  add({ id: "you", kind: "actor", role: "you", size: 28, x: youAt[0], y: youAt[1], label: L.w("you"), ...(n === 1 ? { enter: "none" as const } : glide) });
  add({ id: "orch", kind: "actor", role: "orchestrator", size: 28, x: orchAt[0], y: orchAt[1], label: L.role("orchestrator"), ring: n === 1, ...(n === 1 ? { at: 1500, moveAt: 0, enter: "none" as const } : glide) });
  if (n === 1) {
    add({ id: "orchsleep", kind: "actor", role: "orchestrator", size: 28, asleep: true, x: orchAt[0], y: orchAt[1], label: L.role("orchestrator"), enter: "none", at: 0, until: 1500 });
    add({ id: "bubble", kind: "bubble", text: L.w("request"), x: bubbleAt[0], y: bubbleAt[1], from: [youAt[0] + 60, youAt[1] - 30], at: 200, travel: 800 });
    line(arrow("msg1", [pt(youAt[0] + 18, youAt[1] - 4), pt(orchAt[0] - 20, orchAt[1] - 4)], { at: 700 }));
  } else {
    line(arrow("msg", msgPts, { at: n === 2 ? 900 : 0 }));
  }

  /* A2 — a task on the board. The request bubble folds before the actors glide, so it never covers a label. */
  if (n >= 2) {
    add({ id: "board", kind: "board", w: g.boardW, h: g.boardH, weights: wide ? undefined : g.weights, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: g.boardL + g.boardW / 2, y: g.boardT + g.boardH / 2, ...(n === 2 ? { at: 600 } : {}) });
    line(arrow("task", wide ? [pt(168, 30), pt(244, 30)] : [pt(140, 76), pt(140, g.boardT - 2)], { at: n === 2 ? 900 : 0 }));
    const column = n >= 7 ? 3 : n >= 3 ? 1 : 0;
    add({
      id: "card", kind: "card", text: L.w("card"), w: n >= 7 ? doneW : cardW, x: col(column), y: g.boardT + (n >= 7 ? (wide ? 48 : 49) : 54), compact: !wide,
      ...(n === 7 ? { done: true, tag: "#12" } : {}),
      ...(n === 2 ? (wide ? { from: [g.orch[0], g.orch[1]] as [number, number], at: 1200, travel: 600 } : { at: 1300, enter: "rise" as const }) : {}),
      ...(n === 3 ? { at: 0, travel: 500 } : {}),
      ...(n === 7 ? { at: 0, travel: 500 } : {}),
    });
    if (n === 2) add({ id: "fold", kind: "bubble", text: L.w("request"), x: bubbleAt[0], y: bubbleAt[1], until: 120 });
  }

  /* A3 — build, review, fix. */
  if (n >= 3) {
    const lane = g.lane;
    add({ id: "lane", kind: "lanebox", w: lane.w, h: lane.h, x: lane.l + lane.w / 2, y: lane.t + lane.h / 2, at: n === 3 ? 200 : 0 });
    const linkX = col(n >= 7 ? 3 : 1);
    line(arrow(n >= 7 ? "link7" : "link", [pt(linkX, boardBottom + 1), pt(linkX, lane.t - 1)], { dashed: true, head: false, at: n === 3 ? 300 : n === 7 ? 500 : 0 }));
    add({ id: "builder", kind: "actor", role: "builder", size: 28, x: g.builder, y: rowA, label: L.role("builder"), at: n === 3 ? 300 : 0 });
    add({ id: "reviewer", kind: "actor", role: "reviewer", size: 28, x: g.reviewer, y: rowA, label: L.role("reviewer"), badge: "check", ...(n === 3 ? { at: 1350, enter: "pop" as const } : {}) });
    const top = rowA - 15;
    line(arrow("fix", [pt(g.reviewer - 10, top), pt(g.builder + 10, top)], { bend: wide ? 18 : 10, tone: "warning", at: n === 3 ? 900 : 0 }));
    add({ id: "fixlabel", kind: "label", text: L.w("fix"), tone: "warning", strong: true, x: Math.round((g.builder + g.reviewer) / 2), y: wide ? rowA - 40 : lane.t + 14, at: n === 3 ? 900 : 0 });
    line(arrow("pass", [pt(g.builder + 17, rowA + 4), pt(g.reviewer - 17, rowA + 4)], { at: n === 3 ? 500 : 0 }));
    if (n === 3) {
      add({ id: "oldreviewer", kind: "actor", role: "reviewer", size: 28, x: g.reviewer, y: rowA, badge: "cross", at: 300, until: 1250 });
      add({ id: "sheet1", kind: "mark", icon: "report", tone: "accent", x: g.reviewer, y: rowA - 22, from: [g.builder, rowA - 22], at: 500, travel: 450, until: 950 });
      add({ id: "sheet2", kind: "mark", icon: "report", tone: "warning", x: g.builder, y: rowA - 22, from: [g.reviewer, rowA - 22], via: [(g.builder + g.reviewer) / 2, rowA - 30], at: 950, travel: 450, until: 1400 });
      add({ id: "sheet3", kind: "mark", icon: "report", tone: "success", x: g.reviewer, y: rowA - 22, from: [g.builder, rowA - 22], at: 1450, travel: 450, until: 1950 });
    }
  }

  /* A4 — questions and forms. Agents ask the orchestrator along the standing arrow, and its answers come back the
     same way; the orchestrator sends you a form; you tap the recommended answer and the form, answered, stays in
     Needs you with your mark on the choice. The count shows only while the form waits. */
  const travelQ = wide ? 550 : 700;
  const t0 = 3 * travelQ + 300;
  if (n >= 4) {
    add({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, anchor: "left", x: g.needs[0], y: g.needs[1] });
    line(arrow("back", wide ? [pt(132, 48), pt(66, 48), pt(66, 83)] : [pt(157, 48), pt(194, 48), pt(194, 84)], { at: n === 4 ? t0 - 400 : 0 }));
    line(arrow("ask", askPts, { at: 0 }));
  }
  if (n === 4) {
    const end = askPts.at(-1)!;
    const options = [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }];
    const form = { kind: "form" as const, w: g.formW, title: L.w("question"), anchor: "left" as const, x: g.formAt[0], y: g.formAt[1], options };
    /* The first option's radio, where the tap lands (two title lines over it). */
    const choice = [g.formAt[0] + 14, g.formAt[1] - (wide ? 5 : 6)] as [number, number];
    const travel = travelQ;
    add({ id: "q1", kind: "mark", icon: "help", tone: "accent", x: end[0], y: end[1], path: askPts, at: 0, travel, until: travel + 80 });
    add({ id: "a1", kind: "mark", icon: "check", tone: "success", x: askPts[0][0], y: askPts[0][1], path: back(askPts), at: travel + 100, travel, until: 2 * travel + 180 });
    add({ id: "q2", kind: "mark", icon: "help", tone: "warning", x: end[0], y: end[1], path: askPts, at: 2 * travel + 200, travel, until: 3 * travel + 280 });
    /* The form rises in place under the tab (the arrow from the orchestrator says where it came from): a flight
       from the orchestrator would cross the tab's words. */
    add({ id: "formopen", ...form, enter: "rise", at: t0, until: t0 + 1200 });
    add({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: g.needs[0], y: g.needs[1], at: t0 + 500, enter: "pop", until: t0 + 1200 });
    add({ id: "carddot", kind: "card", text: L.w("card"), w: cardW, dot: true, compact: !wide, x: col(1), y: g.boardT + 54, at: t0 + 500, until: t0 + 1200 });
    add({ id: "tap", kind: "mark", icon: "user", tone: "accent", x: choice[0], y: choice[1], from: [g.you[0], g.you[1]], at: t0 + 600, travel: 550, until: t0 + 1250 });
    add({ id: "form", ...form, picked: 0, signer: "you", at: t0 + 1150, enter: "pop" });
    add({ id: "a2", kind: "mark", icon: "check", tone: "success", x: askPts[0][0], y: askPts[0][1], path: back(askPts), at: t0 + 1350, travel, until: t0 + 1350 + travel + 80 });
  }

  /* A5 — the merge. The switch carries its product label, and shows on this slide only. #12 travels into main and
     stands over it; the next one, merged by itself, slides under that tag into the branch. */
  const prAt = pt(mainX - 8, rowA - 28);
  if (n >= 5) {
    add({ id: "merge", kind: "button", text: L.w("merge"), pressed: true, x: g.merge, y: rowA });
    add({ id: "main", kind: "node", icon: "branch", text: "main", mono: true, x: mainX, y: rowA, badge: "check", at: n === 5 ? 1200 : 0 });
    if (n <= 6) add({ id: "prtag", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: prAt[0], y: prAt[1], at: n === 5 ? 1200 : 0, enter: "none" });
    const mergeL = g.merge - 40, mergeR = g.merge + 40;
    line(arrow("pr1", [pt(g.reviewer + 17, rowA), pt(mergeL - 2, rowA)], { at: 0 }));
    line(arrow("pr2", [pt(mergeR + 2, rowA), pt(mainX - 16, rowA)], { at: n === 5 ? 700 : 0 }));
    if (n === 5) {
      const auto = { kind: "switch" as const, label: L.t("projectSettings.mergeOnReview" as never), anchor: "left" as const, ...(wide ? { x: X(400), y: rowA - 43 } : { x: 170, y: 152, labelW: 112 }) };
      add({ id: "auto", ...auto, on: true, at: 1600, enter: "pop" });
      add({ id: "autooff", ...auto, on: false, at: 0, enter: "none", until: 1600 });
      add({ id: "mergeoff", kind: "button", text: L.w("merge"), x: g.merge, y: rowA, until: 600 });
      const over = rowA - 24;
      add({ id: "pr", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: mergeL - 6, y: over, from: [g.reviewer + 20, over], at: 0, travel: 400, until: 650 });
      add({ id: "prmerged", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: prAt[0], y: prAt[1], from: [mergeL - 6, over], via: [g.merge, over - 4], at: 650, travel: 550, until: 1200 });
      /* The next pull request, merged by itself: a merge mark, so no word ever crosses the standing #12. */
      add({ id: "pr13", kind: "mark", icon: "merge", tone: "success", x: mainX, y: rowA, path: [pt(g.reviewer + 20, over), pt(g.merge, over - 4), pt(mainX, rowA)], at: 1750, travel: 900, until: 2650 });
    }
  }

  /* A6 — the deploy. You ask; the request runs You → orchestrator → deployer along drawn paths; only then the
     deployer releases main to the server. Nothing joins main to the deployer: a merge alone deploys nothing. */
  if (n >= 6) {
    add({ id: "deployer", kind: "actor", role: "deployer", size: 28, x: g.deployer[0], y: g.deployer[1], label: L.role("deployer"), at: n === 6 ? 700 : 0 });
    add({ id: "server", kind: "node", icon: "server", text: L.w("server"), x: g.server[0], y: g.server[1], badge: "check", ...(n === 6 ? { at: 2300 } : {}) });
    line(arrow("handoff", handoffPts, { at: n === 6 ? 700 : 0 }));
    line(arrow("ship", [pt(g.deployer[0] + 17, g.deployer[1]), pt(g.server[0] - 17, g.server[1])], { at: n === 6 ? 1800 : 0 }));
    if (n === 6) {
      add({ id: "deploybubble", kind: "bubble", text: L.w("deploy"), x: wide ? 82 : 90, y: wide ? 15 : 13, at: 0, enter: "rise" });
      add({ id: "ask1", kind: "mark", icon: "message", tone: "accent", x: msgPts[1][0], y: msgPts[1][1], path: msgPts, at: 200, travel: 450, until: 700 });
      add({ id: "ask2", kind: "mark", icon: "message", tone: "accent", x: handoffPts.at(-1)![0], y: handoffPts.at(-1)![1], path: handoffPts, at: 750, travel: wide ? 900 : 450, until: wide ? 1700 : 1250 });
      add({ id: "package", kind: "mark", icon: "package", tone: "accent", x: g.server[0], y: g.server[1] - 22,
        ...(wide ? { path: [pt(mainX, rowA - 22), pt(g.deployer[0], rowA - 22), pt(g.server[0], rowA - 22)] } : { from: [g.deployer[0], g.deployer[1] - 22] as [number, number] }),
        at: 1750, travel: 550, until: 2350 });
    }
  }

  /* A7 — what you see. */
  if (n >= 7) {
    add({ id: "reports", kind: "chip", icon: "report", text: L.reports, anchor: "left", x: g.reports[0], y: g.reports[1], at: 300 });
    (["report.1", "report.2", "report.3"] as const).forEach((key, i) =>
      add({ id: `line${i}`, kind: "label", text: L.w(key), icon: i === 0 ? "task" : i === 1 ? "merge" : "server", anchor: "left", x: g.reportX, y: g.reportLines[i], at: 600 + i * 300 }));
  }
  return { items, arrows, h: H };
}

/*
 * Show B on the map. The form is the token. atlas, the orchestrator that asks, stands nearest the person's side.
 * Needs you keeps one count per form drawn under it: the form only you can answer waits there from B3 to the end.
 * Legatus's answers become rows in its log, each introduced by the form it answered: atlas's at 03:12 (B3), notes's
 * at 05:40 (B4). In B5 a form you answer first stays, signed by you, with Legatus's reach to it stopped by a bar.
 * The clock runs forward: 22:00 → 02:40 (B1), 03:12 (B3), 05:40 → 08:00 (B4), 09:30 (B5). The drawn switch is small
 * and stands beside Legatus with a state word, so it is never taken for the product's switch over the show.
 */
function mapB(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const s = wide ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const focus = new Set<string>({
    1: ["you", "clock1", "needs", "formwait", "card", "lanebar", "o-atlas", "sent"],
    2: ["legatus", "switch-off", "frame", "o-harbor", "o-notes", "o-atlas", "reach-harbor", "reach-notes", "reach-atlas"],
    3: ["switch-on", "legatus", "needs", "form1", "form2", "card", "lanebar", "o-atlas", "pick", "answered"],
    4: ["log", "row1", "row2", "you4", "clock4", "legatus"],
    5: ["you", "clock", "needs", "yourform", "stopped", "row1", "switch-off", "legatus", "log"],
  }[n]);
  const quiet = (id: string) => !focus.has(id);
  const add = (item: Item) => items.push({ ...item, quiet: item.until === undefined ? quiet(item.id) : false });
  const line = (a: Arrow) => arrows.push({ ...a, quiet: a.until === undefined ? quiet(a.id) : false, tone: a.tone ?? (quiet(a.id) ? "muted" : "accent") });

  const g = wide ? {
    /* The left column is wide enough for each form's title on one line, so the two slots never meet. */
    you: pt(34, 44), clock: pt(56, 44), needs: pt(8, 96), slot1: pt(8, 128), slot2: pt(8, 172), formW: 196,
    log: pt(458, 150), rowX: 458, rows: [176, 200], rowW: 180,
    legatus: pt(300, 36), switch: pt(322, 36),
    frame: { l: 234, t: 82, w: X(212), h: 100 }, orchY: 136,
    /* atlas, notes, harbor-docs */
    orchs: [X(272), X(340), X(408)],
    card: pt(W - 78, 100), cardW: 140, laneY: 128, reachFrom: pt(300, 70),
    sent: [pt(X(272) - 16, 134), pt(208, 130)] as [number, number][],
    pick: { pts: [pt(284, 44), pt(208, 118)] as [number, number][], bend: 20 },
    /* Legatus's reach to the second slot, between the forms and the install frame: it stops at the form's edge. */
    reach2: [pt(284, 40), pt(220, 40), pt(220, 172), pt(210, 172)] as [number, number][],
  } : {
    you: pt(30, 40), clock: pt(52, 40), needs: pt(148, 184), slot1: pt(148, 228), slot2: pt(148, 284), formW: 178,
    log: pt(8, 330), rowX: 8, rows: [356, 382], rowW: 318,
    legatus: pt(124, 40), switch: pt(150, 40),
    frame: { l: 8, t: 84, w: 318, h: 76 }, orchY: 112,
    orchs: [272, 167, 62],
    card: pt(60, 198), cardW: 100, laneY: 234, reachFrom: pt(124, 76),
    sent: [pt(286, 112), pt(300, 112), pt(300, 198)] as [number, number][],
    pick: { pts: [pt(124, 78), pt(124, 226), pt(144, 226)] as [number, number][], bend: 0 },
    reach2: [pt(124, 78), pt(124, 284), pt(140, 284)] as [number, number][],
  };
  const H = wide ? 218 : 400;
  const awake = n >= 4;
  const atlas = g.orchs[0];
  const names = ["atlas", "notes", "harbor-docs"];
  const ids = ["o-atlas", "o-notes", "o-harbor"];
  const reach = ["reach-atlas", "reach-notes", "reach-harbor"];
  const form = (title: string, more: Partial<Extract<Item, { kind: "form" }>> = {}) =>
    ({ kind: "form" as const, w: g.formW, title, anchor: "left" as const, options: [{ text: L.w("yes"), recommended: L.recommended }], ...more });

  /* B1 — while you are away. */
  const wake = 2050;
  /* An item that changes what it says or shows mid-slide takes a slide's own id, so it enters at that moment
     instead of standing under the transient that covers it (B4's waking person and clock). */
  add({ id: n === 4 ? "you4" : "you", kind: "actor", role: "you", size: 28, x: g.you[0], y: g.you[1], label: L.w("you"), grey: !awake, badge: awake ? "sun" : "moon", ...(n === 1 ? { at: 0, enter: "pop" as const } : n === 4 ? { at: wake, enter: "pop" as const } : {}) });
  if (n === 4) add({ id: "youmoon", kind: "actor", role: "you", size: 28, x: g.you[0], y: g.you[1], label: L.w("you"), grey: true, badge: "moon", at: 0, enter: "none", until: wake });
  const time = ["", "02:40", "02:40", "03:12", "08:00", "09:30"][n];
  add({ id: n === 1 ? "clock1" : n === 4 ? "clock4" : "clock", kind: "label", icon: "clock", text: time, mono: true, tone: "secondary", anchor: "left", x: g.clock[0], y: g.clock[1], ...(n === 1 ? { at: 1900 } : n === 4 ? { at: wake } : {}) });
  const clockWas = (id: string, text: string, at: number, until: number) =>
    add({ id, kind: "label", icon: "clock", text, mono: true, tone: "secondary", anchor: "left", x: g.clock[0], y: g.clock[1], at, until, ...(at === 0 ? { enter: "none" as const } : {}) });
  if (n === 1) { clockWas("c22", "22:00", 0, 900); clockWas("c23", "23:30", 950, 1400); clockWas("c01", "01:00", 1450, 1850); }
  if (n === 4) { clockWas("c03", "03:12", 0, 650); clockWas("c05", "05:40", 700, wake); }
  /* Needs you: one count per form under it. */
  add({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: g.needs[0], y: g.needs[1], ...(n === 1 ? { at: 700, enter: "pop" as const } : n === 5 ? { at: 1300, enter: "pop" as const } : {}) });
  if (n <= 2) {
    add({ id: "formwait", ...form(L.w("question")), x: g.slot1[0], y: g.slot1[1], ...(n === 1 ? { at: 600, enter: "rise" as const } : {}) });
    line(arrow("sent", g.sent, { at: n === 1 ? 200 : 0 }));
  }
  add({ id: "card", kind: "card", text: L.w("card"), tag: "atlas", w: g.cardW, dot: n <= 2, x: g.card[0], y: g.card[1], ...(n === 1 ? { at: 900, enter: "pop" as const } : {}) });
  add({ id: "lanebar", kind: "lane", w: g.cardW, running: n >= 3, x: g.card[0], y: g.laneY });
  if (n === 3) add({ id: "carddot", kind: "card", text: L.w("card"), tag: "atlas", w: g.cardW, dot: true, x: g.card[0], y: g.card[1], until: 2400 });

  /* B2 — one switch for the whole install. The orchestrators stand from B1 on (the form comes from atlas). */
  add({ id: "frame", kind: "frame", w: g.frame.w, h: g.frame.h, text: L.w("install"), x: g.frame.l + g.frame.w / 2, y: g.frame.t + g.frame.h / 2, ...(n === 2 ? { at: 0 } : {}) });
  g.orchs.forEach((x, i) => add({ id: ids[i], kind: "actor", role: "orchestrator", size: 24, x, y: g.orchY, label: names[i], ring: n === 1 && i === 0, ...(n === 2 && i > 0 ? { at: 150 * i } : {}) }));
  if (n >= 2) {
    const off = n === 2 || n === 5;
    add({ id: "legatus", kind: "actor", role: "legatus", size: 28, x: g.legatus[0], y: g.legatus[1], label: L.role("legatus"), grey: off, ...(n === 2 ? { at: 0 } : n === 5 ? { at: 2300, enter: "pop" as const } : {}) });
    if (n === 5) add({ id: "legatuson", kind: "actor", role: "legatus", size: 28, x: g.legatus[0], y: g.legatus[1], label: L.role("legatus"), until: 2300 });
    /* One id per state: the new state enters as the old one leaves, so their words never stand together. */
    const sw = (on: boolean) => ({ id: on ? "switch-on" : "switch-off", kind: "switch" as const, mini: true, on, label: L.w(on ? "on" : "off"), anchor: "left" as const, x: g.switch[0], y: g.switch[1] });
    add({ ...sw(!off), ...(n === 2 ? { at: 900, enter: "pop" as const } : n === 3 ? { at: 200, enter: "pop" as const } : n === 5 ? { at: 2300, enter: "pop" as const } : {}) });
    if (n === 3) add({ ...sw(false), at: 0, enter: "none", until: 200 });
    if (n === 5) add({ ...sw(true), at: 0, enter: "none", until: 2300 });
    if (n <= 4) g.orchs.forEach((x, i) => line(arrow(reach[i], [g.reachFrom, pt(x, g.orchY - 15)], { dashed: true, head: false, at: n === 2 ? 400 + i * 100 : 0, tone: "muted" })));
    if (n === 5) g.orchs.forEach((x, i) => line(arrow(`reachoff-${i}`, [g.reachFrom, pt(x, g.orchY - 15)], { dashed: true, head: false, tone: "muted", until: 2400 })));
  }

  /* B3 — switched on, it answers: Legatus → the waiting form (the recommended option ticked) → the answer to
     atlas, whose lane runs again. The form only you can answer arrives and stays. */
  if (n === 3) {
    const question = { ...form(L.w("question")), x: g.slot1[0], y: g.slot1[1] };
    add({ id: "form1open", ...question, until: 1800 });
    add({ id: "form1", ...question, picked: 0, signer: "legatus", at: 1800, enter: "pop" });
    add({ id: "needs2", kind: "chip", icon: "form", text: L.needsYou, count: 2, anchor: "left", x: g.needs[0], y: g.needs[1], at: 800, enter: "pop", until: 1800 });
    line(arrow("pick", g.pick.pts, { bend: g.pick.bend || undefined, at: 1100 }));
    line(arrow("answered", [...g.sent].reverse(), { tone: "success", at: 1900 }));
    const mid = [g.slot1[0] + 14, g.slot1[1] + 6] as [number, number];
    add({ id: "tick", kind: "mark", icon: "check", tone: "success", x: mid[0], y: mid[1], from: [g.legatus[0], g.legatus[1]], at: 1300, travel: 500, until: 1850 });
    add({ id: "answer", kind: "mark", icon: "check", tone: "success", x: atlas, y: g.orchY - 20, from: mid, at: 1900, travel: 500, until: 2450 });
  }
  /* The form only you can answer: under the answered one in B3, first under the tab from B4 on. */
  if (n >= 3) {
    const at = n >= 4 ? g.slot1 : g.slot2;
    add({ id: "form2", kind: "form", w: g.formW, title: L.w("review"), locked: L.w("onlyYou"), anchor: "left", x: at[0], y: at[1], ...(n === 3 ? { at: 500, enter: "rise" as const } : n === 4 ? { at: 400 } : {}) });
  }

  /* B4 — every answer is logged, with its time, project and choice. atlas's answered form leaves Needs you and
     its row rises in the log; at 05:40 a form from notes arrives, Legatus answers it, and it becomes the second row. */
  if (n >= 4) {
    add({ id: "log", kind: "chip", icon: "log", text: L.w("log"), anchor: "left", x: g.log[0], y: g.log[1], ...(n === 4 ? { at: 200 } : {}) });
    const row = { kind: "row" as const, w: g.rowW, anchor: "left" as const, x: g.rowX };
    add({ id: "row1", ...row, time: "03:12", project: "atlas", signerRole: n === 5 ? "you" : "legatus", choice: n === 5 ? L.w("no") : L.w("yes"), change: n === 5 ? L.w("change") : undefined, pressed: n === 5,
      y: g.rows[0], ...(n === 4 ? { at: 400, enter: "rise" as const } : n === 5 ? { at: 1800, enter: "pop" as const } : {}) });
    add({ id: "row2", ...row, time: "05:40", project: "notes", signerRole: "legatus", choice: L.w("yes"), y: g.rows[1], ...(n === 4 ? { at: 1800, enter: "rise" as const } : {}) });
    if (n === 5) add({ id: "row1l", ...row, time: "03:12", project: "atlas", signerRole: "legatus", choice: L.w("yes"), change: L.w("change"), y: g.rows[0], until: 1800 });
  }
  if (n === 4) {
    add({ id: "form1was", ...form(L.w("question"), { picked: 0, signer: "legatus" }), x: g.slot1[0], y: g.slot1[1], until: 250 });
    const notes = { ...form(L.w("question3")), x: g.slot2[0], y: g.slot2[1] };
    add({ id: "notesform", ...notes, at: 750, enter: "rise", until: 1350 });
    add({ id: "notesanswered", ...notes, picked: 0, signer: "legatus", at: 1350, until: 1750 });
    add({ id: "needs2", kind: "chip", icon: "form", text: L.needsYou, count: 2, anchor: "left", x: g.needs[0], y: g.needs[1], at: 750, enter: "pop", until: 1750 });
    add({ id: "tick2", kind: "mark", icon: "check", tone: "success", x: g.reach2.at(-1)![0], y: g.reach2.at(-1)![1], path: g.reach2, at: 900, travel: 450, until: 1400 });
  }

  /* B5 — your word is final. First a new form, which you answer before Legatus would: Legatus's reach to it stops
     at a bar and stays so; then you change Legatus's answer; then you switch Legatus off. */
  if (n === 5) {
    const yours = { ...form(L.w("question2")), x: g.slot2[0], y: g.slot2[1] };
    add({ id: "yourform", ...yours, picked: 0, signer: "you", at: 1100, enter: "pop" });
    add({ id: "yourformopen", ...yours, at: 0, enter: "rise", until: 1100 });
    add({ id: "needs2", kind: "chip", icon: "form", text: L.needsYou, count: 2, anchor: "left", x: g.needs[0], y: g.needs[1], at: 150, enter: "pop", until: 1300 });
    line(arrow("stopped", g.reach2, { dashed: true, stop: true, tone: "muted", at: 400 }));
    const choice = [g.slot2[0] + 14, g.slot2[1] + 7] as [number, number];
    add({ id: "tapB", kind: "mark", icon: "user", tone: "accent", x: choice[0], y: choice[1], from: [g.you[0], g.you[1]], at: 600, travel: 450, until: 1150 });
  }
  return { items, arrows, h: H };
}

/* ───────────────────────── Variant 2: scene by scene ───────────────────────── */

function scenesA(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const H = wide ? 190 : 280;
  const f = (x: number) => Math.round(x * W);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const A = 40;
  const actor = (id: string, role: Role, x: number, y: number, more: Partial<Extract<Item, { kind: "actor" }>> = {}) =>
    items.push({ id, kind: "actor", role, size: A, x, y, labelSize: "body", label: role === "you" ? L.w("you") : L.role(role as never), ...more });
  const link = (id: string, a: [number, number], b: [number, number], more: Partial<Arrow> = {}) => arrows.push({ id, pts: [a, b], tone: "accent", ...more });
  const column = n >= 7 ? L.column("done") : n >= 3 ? L.column("assigned") : n >= 2 ? L.column("inbox") : null;
  /* The corner card ties the scenes together; on the two board scenes (2 and 7) the board's own card is the token. */
  const dock: Item[] = column && n !== 2 && n !== 7 ? [{ id: "dock", kind: "card", text: L.w("card"), w: 132, column, x: 8, anchor: "left", y: 26, at: 0, enter: "pop" }] : [];

  if (n === 1) {
    const y = wide ? 118 : 160;
    const [a, b] = wide ? [f(0.24), f(0.74)] : [70, 264];
    /* Both actors stand from the first frame: the orchestrator asleep, woken when the message arrives. */
    actor("you", "you", a, y, { enter: "none" });
    actor("orch", "orchestrator", b, y, { ring: true, at: 1500, enter: "none" });
    actor("orchsleep", "orchestrator", b, y, { asleep: true, at: 0, enter: "none", until: 1500 });
    items.push({ id: "bubble", kind: "bubble", text: L.w("request"), x: Math.round((a + b) / 2), y: y - 40, from: [a + 40, y - 40], at: 200, travel: 800 });
    link("msg", [a + 26, y], [b - 26, y], { at: 700 });
  }
  if (n === 2) {
    const boardW = wide ? Math.round(W * 0.6) : 318;
    const boardL = wide ? W - boardW - 16 : 8;
    const [ox, oy] = wide ? [f(0.17), 112] : [167, 84];
    const by = wide ? 112 : 206;
    const weights = wide ? [1, 1, 1, 1] : NARROW_WEIGHTS;
    const cols = columnsAt(boardL, boardW, weights);
    actor("orch", "orchestrator", ox, oy);
    items.push({ id: "board", kind: "board", w: boardW, h: 100, weights: wide ? undefined : weights, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: boardL + boardW / 2, y: by });
    /* On the phone the card rises in its column: a flight from the orchestrator would cross the column names. */
    items.push({ id: "card", kind: "card", text: L.w("card"), w: Math.round(cols[0].size - (wide ? 10 : 6)), compact: !wide, x: Math.round(cols[0].centre), y: by + 8,
      ...(wide ? { from: [ox, oy] as [number, number], at: 400, travel: 600 } : { at: 600, enter: "rise" as const }) });
    if (wide) link("task", [ox + 30, oy], [boardL - 4, oy], { at: 200 });
    else link("task", [ox, oy + 40], [ox, by - 54], { at: 200 });
  }
  if (n === 3) {
    const y = wide ? 124 : 170;
    const [b, r] = wide ? [f(0.3), f(0.7)] : [80, 254];
    actor("builder", "builder", b, y);
    actor("reviewer", "reviewer", r, y, { badge: "check", at: 1350, enter: "pop" });
    actor("oldreviewer", "reviewer", r, y, { badge: "cross", label: L.role("reviewer"), at: 300, until: 1250 });
    link("pass", [b + 28, y + 4], [r - 28, y + 4], { at: 300 });
    arrows.push({ id: "fix", pts: [[r - 14, y - 24], [b + 14, y - 24]], bend: 22, tone: "warning", at: 900 });
    items.push({ id: "fixlabel", kind: "label", text: L.w("fix"), tone: "warning", strong: true, x: Math.round((b + r) / 2), y: y - 54, at: 900 });
    items.push({ id: "sheet1", kind: "mark", icon: "report", tone: "accent", x: r, y: y - 30, from: [b, y - 30], at: 500, travel: 450, until: 950, size: 22 });
    items.push({ id: "sheet2", kind: "mark", icon: "report", tone: "warning", x: b, y: y - 30, from: [r, y - 30], via: [(b + r) / 2, y - 50], at: 950, travel: 450, until: 1400, size: 22 });
    items.push({ id: "sheet3", kind: "mark", icon: "report", tone: "success", x: r, y: y - 30, from: [b, y - 30], at: 1450, travel: 450, until: 1950, size: 22 });
  }
  if (n === 4) {
    if (wide) {
      const y = 112;
      const [b, o, u] = [f(0.1), f(0.36), W - 36];
      actor("builder", "builder", b, y);
      actor("orch", "orchestrator", o, y);
      actor("you", "you", u, y);
      items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, anchor: "left", x: f(0.55), y: 64 });
      items.push({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: f(0.55), y: 64, at: 2050, until: 2750, enter: "pop" });
      const form = { kind: "form" as const, w: 176, title: L.w("question"), anchor: "left" as const, x: f(0.55), y: 122, options: [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }] };
      items.push({ id: "formopen", ...form, from: [o, y], at: 1550, travel: 500, until: 2750 });
      items.push({ id: "form", ...form, picked: 0, signer: "you", at: 2700, enter: "pop" });
      link("ask", [b + 26, y], [o - 26, y], { at: 0 });
      link("back", [o + 26, y - 8], [f(0.55) - 4, 70], { at: 1500 });
      link("tap", [u - 26, y], [f(0.55) + 180, y], { at: 2300, tone: "success" });
      items.push({ id: "q1", kind: "mark", icon: "help", tone: "accent", x: o - 30, y: y - 26, from: [b, y - 26], at: 0, travel: 500, until: 600, size: 22 });
      items.push({ id: "a1", kind: "mark", icon: "check", tone: "success", x: b + 20, y: y - 26, from: [o, y - 26], at: 600, travel: 450, until: 1100, size: 22 });
      items.push({ id: "q2", kind: "mark", icon: "help", tone: "warning", x: o - 30, y: y - 26, from: [b, y - 26], at: 1050, travel: 450, until: 1600, size: 22 });
    } else {
      const y = 92;
      actor("builder", "builder", 64, y);
      actor("orch", "orchestrator", 264, y);
      actor("you", "you", 36, 220);
      items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, anchor: "left", x: 80, y: 176 });
      items.push({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: 80, y: 176, at: 2050, until: 2750, enter: "pop" });
      const form = { kind: "form" as const, w: 186, title: L.w("question"), anchor: "left" as const, x: 80, y: 230, options: [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }] };
      items.push({ id: "formopen", ...form, enter: "rise", at: 1550, until: 2750 });
      items.push({ id: "form", ...form, picked: 0, signer: "you", at: 2700, enter: "pop" });
      link("ask", [90, y], [238, y], { at: 0 });
      link("back", [264, y + 40], [200, 166], { at: 1500 });
      link("tap", [44, 200], [76, 220], { at: 2300, tone: "success" });
      items.push({ id: "q1", kind: "mark", icon: "help", tone: "accent", x: 230, y: y - 26, from: [64, y - 26], at: 0, travel: 500, until: 600, size: 22 });
      items.push({ id: "a1", kind: "mark", icon: "check", tone: "success", x: 90, y: y - 26, from: [264, y - 26], at: 600, travel: 450, until: 1100, size: 22 });
      items.push({ id: "q2", kind: "mark", icon: "help", tone: "warning", x: 230, y: y - 26, from: [64, y - 26], at: 1050, travel: 450, until: 1600, size: 22 });
    }
  }
  if (n === 5) {
    const y = wide ? 104 : 140;
    const [r, m, mn] = wide ? [f(0.12), f(0.45), f(0.8)] : [40, 167, 292];
    actor("reviewer", "reviewer", r, y, { badge: "check" });
    items.push({ id: "merge", kind: "button", text: L.w("merge"), pressed: true, x: m, y, at: 600, enter: "pop" });
    items.push({ id: "mergeoff", kind: "button", text: L.w("merge"), x: m, y, until: 600 });
    items.push({ id: "main", kind: "node", icon: "branch", text: "main", mono: true, x: mn, y, badge: "check", at: 1200, enter: "pop" });
    actor("you", "you", m, wide ? 44 : 64, { size: 28, labelSize: "ui", label: undefined });
    link("pr1", [r + 26, y], [m - 44, y], { at: 0 });
    link("pr2", [m + 44, y], [mn - 18, y], { at: 700 });
    link("press", [m, wide ? 60 : 80], [m, y - 14], { at: 300, tone: "accent" });
    const swY = wide ? 156 : 214;
    items.push({ id: "auto", kind: "switch", on: true, label: L.t("projectSettings.mergeOnReview" as never), anchor: "left", x: wide ? m - 100 : 34, y: swY, at: 1600, enter: "pop" });
    items.push({ id: "autooff", kind: "switch", on: false, label: L.t("projectSettings.mergeOnReview" as never), anchor: "left", x: wide ? m - 100 : 34, y: swY, until: 1600 });
    items.push({ id: "pr", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: m - 52, y: y - 18, from: [r, y - 18], at: 0, travel: 400, until: 650 });
    items.push({ id: "prmerged", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: mn, y: y - 26, from: [m + 50, y - 18], at: 650, travel: 550, until: 1300 });
    items.push({ id: "pr13", kind: "label", text: "#13", mono: true, strong: true, tone: "success", x: mn, y: y - 26, from: [r, y - 18], via: [m, y - 30], at: 1750, travel: 900, until: 2700 });
  }
  if (n === 6) {
    if (wide) {
      const y = 124;
      const [u, o, d, sv] = [f(0.08), f(0.34), f(0.62), f(0.88)];
      actor("you", "you", u, y);
      actor("orch", "orchestrator", o, y);
      actor("deployer", "deployer", d, y, { at: 400 });
      items.push({ id: "server", kind: "node", icon: "server", text: L.w("server"), x: sv, y, badge: "check", at: 1500, enter: "pop" });
      items.push({ id: "deploybubble", kind: "bubble", text: L.w("deploy"), x: Math.round((u + o) / 2), y: y - 52, from: [u + 30, y - 52], at: 0, travel: 500 });
      link("ask", [u + 26, y], [o - 26, y], { at: 0 });
      link("hand", [o + 26, y], [d - 26, y], { at: 500 });
      link("ship", [d + 26, y], [sv - 18, y], { at: 900 });
      items.push({ id: "package", kind: "mark", icon: "package", tone: "accent", x: sv, y: y - 28, from: [d, y - 28], at: 900, travel: 600, until: 1550, size: 22 });
    } else {
      actor("you", "you", 56, 112);
      actor("orch", "orchestrator", 270, 112);
      actor("deployer", "deployer", 70, 224, { at: 400 });
      items.push({ id: "server", kind: "node", icon: "server", text: L.w("server"), x: 264, y: 224, badge: "check", at: 1500, enter: "pop" });
      items.push({ id: "deploybubble", kind: "bubble", text: L.w("deploy"), x: 163, y: 82, from: [80, 82], at: 0, travel: 500 });
      link("ask", [82, 112], [244, 112], { at: 0 });
      link("hand", [262, 154], [96, 206], { at: 500 });
      link("ship", [96, 224], [244, 224], { at: 900 });
      items.push({ id: "package", kind: "mark", icon: "package", tone: "accent", x: 240, y: 198, from: [80, 198], at: 900, travel: 600, until: 1550, size: 22 });
    }
  }
  if (n === 7) {
    const boardW = wide ? Math.round(W * 0.56) : 318;
    const boardL = wide ? 16 : 8;
    const by = wide ? 100 : 120;
    const weights = wide ? [1, 1, 1, 1] : NARROW_WEIGHTS;
    const cols = columnsAt(boardL, boardW, weights);
    items.push({ id: "board", kind: "board", w: boardW, h: 100, weights: wide ? undefined : weights, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: boardL + boardW / 2, y: by });
    items.push({ id: "card", kind: "card", text: L.w("card"), w: Math.round(cols[3].size - (wide ? 10 : 6)), compact: !wide, done: true, tag: "#12", x: Math.round(cols[3].centre), y: by + 10, from: [Math.round(cols[1].centre), by + 10], at: 0, travel: 500 });
    const rx = wide ? boardL + boardW + 24 : 8;
    const ry = wide ? 52 : 196;
    items.push({ id: "reports", kind: "chip", icon: "report", text: L.reports, anchor: "left", x: rx, y: ry, at: 300 });
    (["report.1", "report.2", "report.3"] as const).forEach((key, i) =>
      items.push({ id: `line${i}`, kind: "label", text: L.w(key), icon: i === 0 ? "task" : i === 1 ? "merge" : "server", anchor: "left", x: rx + 4, y: ry + 26 + i * 18, at: 600 + i * 300 }));
  }
  return { items, arrows, h: H, dock };
}

function scenesB(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const H = wide ? 190 : 280;
  const f = (x: number) => Math.round(x * W);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const A = 40;
  const link = (id: string, a: [number, number], b: [number, number], more: Partial<Arrow> = {}) => arrows.push({ id, pts: [a, b], tone: "accent", ...more });
  /* One drawn switch, pinned in the corner: Legatus's disc, a small switch and its state, so it is never taken for
     the product's switch above the show. Off in B2, on in B3–B4, off again in B5. A state change is a new item over
     the old one, which leaves at that moment. */
  const corner = (on: boolean) => ({ kind: "switch" as const, mini: true, disc: true, on, label: `${L.role("legatus")}: ${L.w(on ? "on" : "off")}`, anchor: "left" as const, x: 10, y: 18 });
  const dock: Item[] = n === 2 ? [{ id: "dock-off", ...corner(false), at: 900, enter: "pop" }]
    : n === 3 ? [{ id: "dock-on", ...corner(true), at: 200, enter: "pop" }, { id: "dock-was", ...corner(false), at: 0, enter: "none", until: 200 }]
    : n === 4 ? [{ id: "dock-on", ...corner(true) }]
    : n === 5 ? [{ id: "dock-off", ...corner(false), at: 2300, enter: "pop" }, { id: "dock-was", ...corner(true), at: 0, enter: "none", until: 2300 }]
    : [];
  const you = (x: number, y: number, awake: boolean, more: Partial<Extract<Item, { kind: "actor" }>> = {}) =>
    items.push({ id: "you", kind: "actor", role: "you", size: A, x, y, label: L.w("you"), labelSize: "body", grey: !awake, badge: awake ? "sun" : "moon", ...more });
  const question = (id: string, x: number, y: number, more: Partial<Extract<Item, { kind: "form" }>> & Partial<Item> = {}) =>
    items.push({ id, kind: "form", w: 186, title: L.w("question"), anchor: "left", x, y, options: [{ text: L.w("yes"), recommended: L.recommended }], ...more } as Item);

  if (n === 1) {
    const [ux, uy] = wide ? [f(0.1), 112] : [40, 74];
    you(ux, uy, false, { at: 0, enter: "pop" });
    items.push({ id: "clock", kind: "label", icon: "clock", text: "08:00", mono: true, anchor: "left", x: ux + 30, y: uy, at: 1900 });
    items.push({ id: "clock22", kind: "label", icon: "clock", text: "22:00", mono: true, anchor: "left", x: ux + 30, y: uy, until: 1100 });
    items.push({ id: "clock03", kind: "label", icon: "clock", text: "03:00", mono: true, anchor: "left", x: ux + 30, y: uy, at: 1200, until: 1550 });
    items.push({ id: "clock06", kind: "label", icon: "clock", text: "06:00", mono: true, anchor: "left", x: ux + 30, y: uy, at: 1600, until: 1850 });
    const nx = wide ? f(0.33) : 8;
    const ny = wide ? 74 : 156;
    items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: nx, y: ny, at: 700, enter: "pop" });
    const [cx, cy] = wide ? [W - 88, 96] : [248, 74];
    question("formwait", nx, ny + 46, { from: [cx, cy], at: 300, travel: 500 });
    items.push({ id: "card", kind: "card", text: L.w("card"), w: 140, dot: true, x: cx, y: cy, at: 900, enter: "pop" });
    items.push({ id: "lanebar", kind: "lane", w: 140, running: false, x: cx, y: cy + 26 });
  }
  if (n === 2) {
    const frame = wide ? { l: f(0.12), t: 92, w: f(0.76), h: 88 } : { l: 8, t: 122, w: 318, h: 100 };
    const [lx, ly] = wide ? [f(0.5), 52] : [167, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: lx, y: ly, label: L.role("legatus"), labelSize: "body", grey: true });
    items.push({ id: "frame", kind: "frame", w: frame.w, h: frame.h, text: L.w("install"), x: frame.l + frame.w / 2, y: frame.t + frame.h / 2, at: 0 });
    const names = ["harbor-docs", "notes", "atlas"];
    names.forEach((name, i) => {
      const x = Math.round(frame.l + frame.w * (0.2 + 0.3 * i));
      items.push({ id: `o${i}`, kind: "actor", role: "orchestrator", size: 28, x, y: frame.t + frame.h / 2 - 6, label: name, at: 150 * i });
      arrows.push({ id: `reach${i}`, pts: [[lx, ly + 40], [x, frame.t + frame.h / 2 - 24]], dashed: true, head: false, tone: "muted", at: 400 + i * 100 });
    });
  }
  if (n === 3) {
    const nx = 8;
    const [ny, f1, f2] = wide ? [62, 104, 148] : [120, 166, 210];
    items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: nx, y: ny });
    question("form1", nx, f1, { picked: 0, signer: "legatus", at: 1800, enter: "pop" } as never);
    question("form1open", nx, f1, { until: 1800 } as never);
    items.push({ id: "form2", kind: "form", w: 186, title: L.w("review"), locked: L.w("onlyYou"), anchor: "left", x: nx, y: f2, from: [nx + 93, ny], at: 300, travel: 500 });
    const [lx, ly] = wide ? [f(0.52), 104] : [190, 52];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: lx, y: ly, label: L.role("legatus"), labelSize: "body" });
    const [cx, cy, cw] = wide ? [W - 84, 96, 140] : [266, 140, 116];
    items.push({ id: "card", kind: "card", text: L.w("card"), w: cw, x: cx, y: cy });
    items.push({ id: "carddot", kind: "card", text: L.w("card"), w: cw, dot: true, x: cx, y: cy, until: 2400 });
    items.push({ id: "lanebar", kind: "lane", w: cw, running: true, x: cx, y: cy + (wide ? 26 : 34), at: 2400 });
    /* Both paths leave the disc's sides, clear of its label. */
    if (wide) {
      link("pick", [lx - 26, ly - 6], [nx + 190, f1], { at: 1300 });
      link("answer", [lx + 26, ly - 6], [cx - 74, cy], { at: 1900, tone: "success" });
    } else {
      arrows.push({ id: "pick", pts: [[lx - 24, ly], [150, ly], [150, f1 - 30]], tone: "accent", at: 1300 });
      arrows.push({ id: "answer", pts: [[lx + 24, ly], [cx, ly], [cx, cy - 22]], tone: "success", at: 1900 });
    }
    items.push({ id: "tick", kind: "mark", icon: "check", tone: "success", x: nx + 150, y: f1, from: [lx, ly], at: 1300, travel: 500, until: 1850, size: 22 });
  }
  if (n === 4) {
    const [ux, uy] = wide ? [f(0.1), 104] : [40, 70];
    you(ux, uy, true, { at: 1300, enter: "pop" });
    items.push({ id: "youmoon", kind: "actor", role: "you", size: A, x: ux, y: uy, label: L.w("you"), labelSize: "body", grey: true, badge: "moon", until: 1300 });
    const lx = wide ? f(0.3) : 8;
    const [ly, r1, r2] = wide ? [56, 92, 122] : [140, 172, 202];
    items.push({ id: "log", kind: "chip", icon: "log", text: L.w("log"), anchor: "left", x: lx, y: ly });
    items.push({ id: "row1", kind: "row", w: 200, time: "03:12", project: "atlas", signerRole: "legatus", choice: L.w("yes"), anchor: "left", x: lx, y: r1, at: 500, enter: "pop" });
    question("fold", lx, r1, { picked: 0, signer: "legatus", until: 500 } as never);
    items.push({ id: "row2", kind: "row", w: 200, time: "05:40", project: "notes", signerRole: "legatus", choice: L.w("yes"), anchor: "left", x: lx, y: r2, from: [lx + 60, r2 + 40], at: 900, travel: 400 });
    const [gx, gy] = wide ? [W - 70, 104] : [270, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body" });
  }
  if (n === 5) {
    const [ux, uy] = wide ? [f(0.1), 96] : [40, 70];
    you(ux, uy, true);
    const lx = wide ? f(0.3) : 8;
    const [r1, r2, fy] = wide ? [62, 90, 144] : [140, 166, 228];
    items.push({ id: "row1", kind: "row", w: 210, time: "03:12", project: "atlas", signerRole: "you", choice: L.w("no"), change: L.w("change"), pressed: true, anchor: "left", x: lx, y: r1, at: 1800, enter: "pop" });
    items.push({ id: "row1l", kind: "row", w: 210, time: "03:12", project: "atlas", signerRole: "legatus", choice: L.w("yes"), change: L.w("change"), anchor: "left", x: lx, y: r1, until: 1800 });
    items.push({ id: "row2", kind: "row", w: 210, time: "05:40", project: "notes", signerRole: "legatus", choice: L.w("yes"), anchor: "left", x: lx, y: r2 });
    const [gx, gy] = wide ? [W - 70, 96] : [270, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body", grey: true, at: 2500, enter: "pop" });
    items.push({ id: "legatuson", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body", until: 2500 });
    /* First beat, kept in the picture: a form you answered first, signed by you; Legatus's reach to it stops at a bar. */
    question("yourform", lx, fy, { title: L.w("question2"), picked: 0, signer: "you", at: 1000, enter: "pop" } as never);
    question("yourformopen", lx, fy, { title: L.w("question2"), at: 0, enter: "rise", until: 1000 } as never);
    const reach: [number, number][] = wide ? [[gx - 24, gy + 6], [lx + 200, fy]] : [[gx, gy + 42], [gx, fy], [lx + 196, fy]];
    arrows.push({ id: "stopped", pts: reach, dashed: true, stop: true, tone: "muted", at: 300 });
    items.push({ id: "tapB", kind: "mark", icon: "user", tone: "accent", x: lx + 14, y: fy + 7, from: [ux, uy], at: 500, travel: 450, until: 1050, size: 22 });
    link("press", [ux + 26, uy], [lx - 4, r1], { at: 1300, until: 2000 });
  }
  return { items, arrows, h: H, dock };
}

export function sceneFor(variant: Variant, show: Show, n: number, ctx: Ctx): Scene {
  if (variant === 1) return show === "a" ? mapA(n, ctx) : mapB(n, ctx);
  return show === "a" ? scenesA(n, ctx) : scenesB(n, ctx);
}
