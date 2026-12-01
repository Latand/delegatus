/*
 * The storyboard (design §4 and §5) staged three ways (§6). Each function
 * returns slide n's final picture plus the transients that play into it, at
 * stage pixels for the layout's width. Positions were laid out against the
 * longest labels (uk) at 646 px (the 1440 dialog's band) and 334 px (the
 * phone sheet); the driver measures every label's text range for overlap,
 * clipping and size on each frame.
 */

import type { Arrow, IconName, Item, Role, Scene, Tone } from "./engine";
import type { Show, Words_ } from "./strings";

export type Layout = "wide" | "narrow";
export type Variant = 1 | 2 | 3;
type Ctx = { L: Words_; layout: Layout; W: number };

const pt = (x: number, y: number): [number, number] => [x, y];
const arrow = (id: string, pts: [number, number][], more: Partial<Arrow> = {}): Arrow => ({ id, pts, ...more });

/* ───────────────────────── Variant 1: the map ───────────────────────── */

function mapA(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const s = wide ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const last = n === 7;
  /* Which parts are the slide's own; the rest are drawn quiet (design §6, variant 1). */
  const focus = new Set<string>({
    1: ["you", "orch", "bubble", "msg"],
    2: ["orch", "board", "card", "task"],
    3: ["card", "lane", "builder", "reviewer", "fix", "fixlabel", "link", "pass"],
    4: ["orch", "builder", "needs", "form", "ask", "back"],
    5: ["reviewer", "merge", "auto", "main", "pr1", "pr2"],
    6: ["you", "orch", "deploybubble", "deployer", "server", "ship1", "ship2"],
    7: [],
  }[n]);
  const quiet = (id: string) => !last && !focus.has(id);
  const add = (item: Item) => items.push({ ...item, quiet: item.until === undefined ? quiet(item.id) : false });
  const line = (a: Arrow) => arrows.push({ ...a, quiet: a.until === undefined ? quiet(a.id) : false, tone: a.tone ?? (quiet(a.id) ? "muted" : "accent") });

  /* Geometry. */
  const g = wide ? {
    you: pt(34, 40), orch: pt(150, 40), bubble: pt(110, 12),
    needs: pt(8, 96), reports: pt(8, 122), reportLines: [146, 162, 178], formAt: pt(8, 140), formW: 172,
    boardL: 246, boardT: 4, boardW: W - 254, boardH: 84, cardY: 58,
    lane: { l: 190, t: 108, w: W - 196, h: 76 }, rowA: 140,
    builder: X(236), reviewer: X(314), merge: X(396), main: X(470), deployer: X(548), server: X(616), rowB: 140,
  } : {
    you: pt(30, 44), orch: pt(140, 44), bubble: pt(110, 12),
    needs: pt(204, 38), reports: pt(204, 66), reportLines: [90, 105, 120], formAt: pt(196, 84), formW: 130,
    boardL: 8, boardT: 146, boardW: 318, boardH: 80, cardY: 196,
    lane: { l: 8, t: 236, w: 318, h: 132 }, rowA: 280,
    builder: 48, reviewer: 128, merge: 236, main: 48, deployer: 160, server: 270, rowB: 334,
  };
  const H = wide ? 190 : 372;
  const colW = g.boardW / 4;
  const col = (i: number) => Math.round(g.boardL + colW * (i + 0.5));
  const cardW = Math.round(colW - 8);
  const rowB = g.rowB;
  const mainX = g.main;

  /* A1 — you ask. */
  add({ id: "you", kind: "actor", role: "you", size: 28, x: g.you[0], y: g.you[1], label: L.w("you"), badge: undefined });
  add({ id: "orch", kind: "actor", role: "orchestrator", size: 28, x: g.orch[0], y: g.orch[1], label: L.role("orchestrator"), ring: n === 1, ...(n === 1 ? { at: 1500, enter: "pop" as const } : {}) });
  if (n === 1) {
    add({ id: "sleep", kind: "label", text: "z", tone: "muted", strong: true, x: g.orch[0] + 16, y: g.orch[1] - 16, until: 1400 });
    add({ id: "bubble", kind: "bubble", text: L.w("request"), x: g.bubble[0], y: g.bubble[1], from: [g.you[0] + 60, g.you[1] - 12], at: 200, travel: 800 });
  }
  line(arrow("msg", wide ? [pt(52, 34), pt(132, 34)] : [pt(48, 38), pt(122, 38)], { at: n === 1 ? 700 : 0 }));

  /* A2 — a task on the board. */
  if (n >= 2) {
    add({ id: "board", kind: "board", w: g.boardW, h: g.boardH, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: g.boardL + g.boardW / 2, y: g.boardT + g.boardH / 2 });
    line(arrow("task", wide ? [pt(168, 30), pt(244, 30)] : [pt(158, 52), pt(186, 52), pt(186, 144)], { at: n === 2 ? 300 : 0 }));
    const column = n >= 7 ? 3 : n >= 3 ? 1 : 0;
    add({
      id: "card", kind: "card", text: L.w("card"), w: cardW, x: col(column), y: g.boardT + 54 + (n >= 7 ? 3 : 0), compact: !wide,
      ...(n === 7 ? { done: true, tag: "#12" } : {}),
      ...(n === 2 ? { from: [g.orch[0], g.orch[1]] as [number, number], at: 400, travel: 600 } : {}),
      ...(n === 3 ? { at: 0, travel: 500 } : {}),
      ...(n === 7 ? { at: 0, travel: 500 } : {}),
    });
    if (n === 2) add({ id: "fold", kind: "bubble", text: L.w("request"), x: g.bubble[0], y: g.bubble[1], until: 350 });
  }

  /* A3 — build, review, fix. */
  if (n >= 3) {
    const lane = g.lane;
    add({ id: "lane", kind: "lanebox", w: lane.w, h: lane.h, x: lane.l + lane.w / 2, y: lane.t + lane.h / 2, at: n === 3 ? 200 : 0 });
    const linkX = col(n >= 7 ? 3 : 1);
    line(arrow(n >= 7 ? "link7" : "link", [pt(linkX, g.boardT + g.boardH + 1), pt(linkX, lane.t - 1)], { dashed: true, head: false, at: n === 3 ? 300 : n === 7 ? 500 : 0 }));
    add({ id: "builder", kind: "actor", role: "builder", size: 28, x: g.builder, y: g.rowA, label: L.role("builder"), at: n === 3 ? 300 : 0 });
    add({ id: "reviewer", kind: "actor", role: "reviewer", size: 28, x: g.reviewer, y: g.rowA, label: L.role("reviewer"), badge: "check", ...(n === 3 ? { at: 1350, enter: "pop" as const } : {}) });
    const top = g.rowA - 15;
    line(arrow("fix", [pt(g.reviewer - 10, top), pt(g.builder + 10, top)], { bend: wide ? 18 : 10, tone: "warning", at: n === 3 ? 900 : 0 }));
    add({ id: "fixlabel", kind: "label", text: L.w("fix"), tone: "warning", strong: true, x: Math.round((g.builder + g.reviewer) / 2), y: wide ? 100 : 248, at: n === 3 ? 900 : 0 });
    line(arrow("pass", [pt(g.builder + 17, g.rowA + 4), pt(g.reviewer - 17, g.rowA + 4)], { at: n === 3 ? 500 : 0 }));
    if (n === 3) {
      add({ id: "oldreviewer", kind: "actor", role: "reviewer", size: 28, x: g.reviewer, y: g.rowA, badge: "cross", at: 300, until: 1250 });
      add({ id: "sheet1", kind: "mark", icon: "report", tone: "accent", x: g.reviewer, y: g.rowA - 22, from: [g.builder, g.rowA - 22], at: 500, travel: 450, until: 950 });
      add({ id: "sheet2", kind: "mark", icon: "report", tone: "warning", x: g.builder, y: g.rowA - 22, from: [g.reviewer, g.rowA - 22], via: [(g.builder + g.reviewer) / 2, g.rowA - 36], at: 950, travel: 450, until: 1400 });
      add({ id: "sheet3", kind: "mark", icon: "report", tone: "success", x: g.reviewer, y: g.rowA - 22, from: [g.builder, g.rowA - 22], at: 1450, travel: 450, until: 1950 });
    }
  }

  /* A4 — questions and forms. */
  if (n >= 4) {
    add({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 0, anchor: "left", x: g.needs[0], y: g.needs[1], at: n === 4 ? 0 : undefined });
    line(arrow("back", wide ? [pt(132, 48), pt(66, 48), pt(66, 83)] : [pt(158, 36), pt(200, 36)], { at: n === 4 ? 1500 : 0 }));
    if (wide) line(arrow("ask", [pt(222, g.rowA - 4), pt(208, g.rowA - 4), pt(208, 52), pt(167, 52)], { at: n === 4 ? 0 : 0 }));
  }
  if (n === 4) {
    const up = [g.builder, g.rowA - 20] as [number, number];
    const orchAt = [g.orch[0] + 18, g.orch[1] + 8] as [number, number];
    add({ id: "q1", kind: "mark", icon: "help", tone: "accent", x: orchAt[0], y: orchAt[1], from: up, at: 0, travel: 500, until: 600 });
    add({ id: "a1", kind: "mark", icon: "check", tone: "success", x: up[0], y: up[1], from: orchAt, at: 600, travel: 450, until: 1100 });
    add({ id: "q2", kind: "mark", icon: "help", tone: "warning", x: orchAt[0], y: orchAt[1], from: up, at: 1050, travel: 450, until: 1600 });
    add({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: g.needs[0], y: g.needs[1], at: 2050, enter: "pop", until: 2900 });
    add({ id: "carddot", kind: "card", text: L.w("card"), w: cardW, dot: true, compact: !wide, x: col(1), y: g.boardT + 54, at: 2050, until: 2900 });
    /* On a phone the form keeps its question and the picked, recommended answer. */
    add({ id: "form", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.formAt[0], y: g.formAt[1] + 2,
      options: wide ? [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }] : [{ text: "", recommended: L.recommended }], picked: 0, signer: wide ? "you" : undefined,
      from: [g.orch[0] - (wide ? 0 : 50), g.orch[1]], at: 1550, travel: 500 });
    add({ id: "a2", kind: "mark", icon: "check", tone: "success", x: up[0], y: up[1], from: [g.formAt[0] + 40, g.formAt[1]], via: orchAt, at: 2900, travel: 700, until: 3700 });
  }

  /* A5 — the merge. */
  if (n >= 5) {
    add({ id: "merge", kind: "button", text: L.w("merge"), pressed: true, x: g.merge, y: g.rowA, at: n === 5 ? 0 : 0 });
    add({ id: "auto", kind: "switch", on: true, x: wide ? g.merge : 300, y: wide ? g.rowA + 24 : g.rowA, at: n === 5 ? 1600 : 0, enter: "pop" });
    add({ id: "main", kind: "node", icon: "branch", text: "main", mono: true, x: mainX, y: rowB, badge: "check", at: n === 5 ? 1200 : 0 });
    const mergeL = g.merge - (wide ? 40 : 40), mergeR = g.merge + 40;
    line(arrow("pr1", [pt(g.reviewer + 17, g.rowA), pt(mergeL - 2, g.rowA)], { at: n === 5 ? 0 : 0 }));
    line(arrow("pr2", wide ? [pt(mergeR + 2, g.rowA), pt(mainX - 16, rowB)] : [pt(g.merge, g.rowA + 13), pt(g.merge, 314), pt(mainX, 314), pt(mainX, rowB - 16)], { at: n === 5 ? 700 : 0 }));
    if (n === 5) {
      add({ id: "mergeoff", kind: "button", text: L.w("merge"), x: g.merge, y: g.rowA, until: 600 });
      add({ id: "autooff", kind: "switch", on: false, x: wide ? g.merge : 300, y: wide ? g.rowA + 24 : g.rowA, until: 1600 });
      add({ id: "pr", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: mergeL - 4, y: g.rowA - 16, from: [g.reviewer, g.rowA - 16], at: 0, travel: 400, until: 650 });
      add({ id: "prmerged", kind: "label", text: "#12", mono: true, strong: true, tone: "accent", x: mainX, y: rowB - 22, from: [mergeR, g.rowA - 16], at: 650, travel: 550, until: 1300 });
      add({ id: "pr13", kind: "label", text: "#13", mono: true, strong: true, tone: "success", x: mainX, y: rowB - 22, from: [g.reviewer, g.rowA - 16], via: [g.merge, g.rowA - 16], at: 1750, travel: 900, until: 2700 });
    }
  }

  /* A6 — the deploy. */
  if (n >= 6) {
    add({ id: "deployer", kind: "actor", role: "deployer", size: 28, x: g.deployer, y: rowB, label: L.role("deployer"), at: n === 6 ? 400 : 0 });
    add({ id: "server", kind: "node", icon: "server", text: L.w("server"), x: g.server, y: rowB, badge: "check", ...(n === 6 ? { at: 1500 } : {}) });
    line(arrow("ship1", [pt(mainX + 16, rowB), pt(g.deployer - 17, rowB)], { at: n === 6 ? 700 : 0 }));
    line(arrow("ship2", [pt(g.deployer + 17, rowB), pt(g.server - 16, rowB)], { at: n === 6 ? 1000 : 0 }));
    if (n === 6) {
      add({ id: "deploybubble", kind: "bubble", text: L.w("deploy"), x: g.bubble[0] - 30, y: g.bubble[1], from: [g.you[0] + 30, g.you[1] - 10], at: 0, travel: 500 });
      add({ id: "handoff", kind: "mark", icon: "message", tone: "accent", x: g.deployer, y: rowB - 22, from: [g.orch[0] + 18, g.orch[1]], at: 500, travel: 500, until: 1000 });
      add({ id: "package", kind: "mark", icon: "package", tone: "accent", x: g.server, y: rowB - 22, from: [mainX, rowB - 22], via: [g.deployer, rowB - 22], at: 900, travel: 600, until: 1550 });
    }
  }

  /* A7 — what you see. */
  if (n >= 7) {
    add({ id: "reports", kind: "chip", icon: "report", text: L.reports, anchor: "left", x: g.reports[0], y: g.reports[1], at: 300 });
    (["report.1", "report.2", "report.3"] as const).forEach((key, i) =>
      add({ id: `line${i}`, kind: "label", text: L.w(key), icon: i === 0 ? "task" : i === 1 ? "merge" : "server", anchor: "left", x: g.reports[0] + 4, y: g.reportLines[i], at: 600 + i * 300 }));
  }
  return { items, arrows, h: H };
}

function mapB(n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const s = wide ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const focus = new Set<string>({
    1: ["you", "clock", "needs", "formwait", "card", "lanebar", "toCard"],
    2: ["legatus", "switch", "frame", "o-harbor", "o-notes", "o-atlas", "reach-harbor", "reach-notes", "reach-atlas"],
    3: ["switch", "needs", "form1", "form2", "legatus", "card", "lanebar", "reach-atlas"],
    4: ["log", "row1", "row2", "you", "clock"],
    5: ["you", "row1", "switch", "legatus", "log"],
  }[n]);
  const quiet = (id: string) => !focus.has(id);
  const add = (item: Item) => items.push({ ...item, quiet: item.until === undefined ? quiet(item.id) : false });
  const line = (a: Arrow) => arrows.push({ ...a, quiet: a.until === undefined ? quiet(a.id) : false, tone: a.tone ?? (quiet(a.id) ? "muted" : "accent") });

  const g = wide ? {
    you: pt(34, 44), clock: pt(56, 44), needs: pt(8, 96), form1: pt(8, 130), form2: pt(8, 166), formW: 180,
    log: pt(8, 122), rows: [148, 172], rowW: 180,
    legatus: pt(300, 36), switch: pt(322, 36), switchW: undefined as number | undefined,
    frame: { l: 196, t: 82, w: 296, h: 100 }, orchY: 136, orchs: [X(250), X(344), X(438)] as number[],
    card: pt(Math.round(W - 78), 100), cardW: 140, laneY: 122, reachFrom: pt(300, 70),
  } : {
    you: pt(30, 40), clock: pt(52, 40), needs: pt(8, 196), form1: pt(8, 234), form2: pt(8, 270), formW: 186,
    log: pt(8, 222), rows: [248, 274], rowW: 186,
    legatus: pt(124, 40), switch: pt(150, 40), switchW: 128 as number | undefined,
    frame: { l: 8, t: 92, w: 318, h: 82 }, orchY: 126, orchs: [62, 167, 272],
    card: pt(264, 200), cardW: 120, laneY: 228, reachFrom: pt(124, 74),
  };
  const H = wide ? 190 : 292;
  if (wide) { g.frame.w = Math.round(296 * s); }
  const awake = n >= 4;
  const atlas = g.orchs[2];

  /* B1 — while you are away. */
  add({ id: "you", kind: "actor", role: "you", size: 28, x: g.you[0], y: g.you[1], label: L.w("you"), grey: !awake, badge: awake ? "sun" : "moon", ...(n === 1 || n === 4 ? { at: n === 1 ? 0 : 1300, enter: "pop" as const } : {}) });
  add({ id: "clock", kind: "label", icon: "clock", text: n >= 4 ? "08:00" : n === 3 ? "03:12" : n === 2 ? "22:00" : "08:00", mono: true, tone: "secondary", anchor: "left", x: g.clock[0], y: g.clock[1], ...(n === 1 ? { at: 1900 } : {}) });
  if (n === 1) {
    add({ id: "clock22", kind: "label", icon: "clock", text: "22:00", mono: true, anchor: "left", x: g.clock[0], y: g.clock[1], until: 1100 });
    add({ id: "clock03", kind: "label", icon: "clock", text: "03:00", mono: true, anchor: "left", x: g.clock[0], y: g.clock[1], at: 1200, until: 1550 });
    add({ id: "clock06", kind: "label", icon: "clock", text: "06:00", mono: true, anchor: "left", x: g.clock[0], y: g.clock[1], at: 1600, until: 1850 });
  }
  /* One form waits all night; after B3 the one only you can answer still does. */
  add({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: g.needs[0], y: g.needs[1], ...(n === 1 ? { at: 700, enter: "pop" as const } : {}) });
  if (n <= 2) {
    add({ id: "formwait", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.form1[0], y: g.form1[1],
      options: [{ text: L.w("yes"), recommended: L.recommended }],
      ...(n === 1 ? { from: [atlas, g.orchY] as [number, number], at: 400, travel: 500 } : {}) });
  }
  add({ id: "card", kind: "card", text: L.w("card"), w: g.cardW, dot: n <= 2, x: g.card[0], y: g.card[1], ...(n === 1 ? { at: 900, enter: "pop" as const } : {}) });
  add({ id: "lanebar", kind: "lane", w: g.cardW, running: n >= 3, x: g.card[0], y: g.laneY });
  if (n === 3) add({ id: "carddot", kind: "card", text: L.w("card"), w: g.cardW, dot: true, x: g.card[0], y: g.card[1], until: 2400 });

  /* B2 — one switch for the whole install. The orchestrators stand from B1 on (the form comes from atlas). */
  add({ id: "frame", kind: "frame", w: g.frame.w, h: g.frame.h, text: L.w("install"), x: g.frame.l + g.frame.w / 2, y: g.frame.t + g.frame.h / 2, ...(n === 2 ? { at: 0 } : {}) });
  const names = ["harbor-docs", "notes", "atlas"];
  g.orchs.forEach((x, i) => add({ id: `o-${names[i].split("-")[0]}`, kind: "actor", role: "orchestrator", size: 24, x, y: g.orchY, label: names[i], ...(n === 2 && i < 2 ? { at: 150 * i } : {}) }));
  if (wide) line(arrow("toCard", [pt(atlas + 14, g.orchY - 4), pt(g.card[0] - g.cardW / 2 - 2, g.card[1] + 6)]));
  if (n >= 2) {
    add({ id: "legatus", kind: "actor", role: "legatus", size: 28, x: g.legatus[0], y: g.legatus[1], label: L.role("legatus"), grey: n === 2 || n === 5, ...(n === 2 ? { at: 0 } : {}) });
    const on = n === 3 || n === 4;
    add({ id: "switch", kind: "switch", on, label: L.legatusSwitch, labelW: g.switchW, anchor: "left", x: g.switch[0], y: g.switch[1], ...(n === 2 ? { at: 900, enter: "pop" as const } : n === 3 ? { at: 200, enter: "pop" as const } : n === 5 ? { at: 2300, enter: "pop" as const } : {}) });
    if (n === 3) add({ id: "switchoff", kind: "switch", on: false, label: L.legatusSwitch, labelW: g.switchW, anchor: "left", x: g.switch[0], y: g.switch[1], until: 200 });
    if (n === 5) add({ id: "switchon", kind: "switch", on: true, label: L.legatusSwitch, labelW: g.switchW, anchor: "left", x: g.switch[0], y: g.switch[1], until: 2300 });
    if (n <= 4) g.orchs.forEach((x, i) => line(arrow(`reach-${names[i].split("-")[0]}`, [g.reachFrom, pt(x, g.orchY - 15)], { dashed: true, head: false, at: n === 2 ? 400 + i * 100 : 0, tone: n === 2 ? "muted" : undefined })));
    if (n === 5) g.orchs.forEach((x, i) => line(arrow(`reachoff-${i}`, [g.reachFrom, pt(x, g.orchY - 15)], { dashed: true, head: false, tone: "muted", until: 2600 })));
  }

  /* B3 — switched on, it answers. */
  if (n === 3) {
    add({ id: "form1", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.form1[0], y: g.form1[1], options: [{ text: L.w("yes"), recommended: L.recommended }], picked: 0, signer: "legatus", at: 1800, enter: "pop" });
    add({ id: "form1open", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.form1[0], y: g.form1[1], options: [{ text: L.w("yes"), recommended: L.recommended }], until: 1800 });
    add({ id: "form2", kind: "form", w: g.formW, title: L.w("review"), locked: L.w("onlyYou"), anchor: "left", x: g.form2[0], y: g.form2[1], from: [g.orchs[1], g.orchY], at: 300, travel: 500 });
    add({ id: "tick", kind: "mark", icon: "check", tone: "success", x: g.form1[0] + 20, y: g.form1[1] + 8, from: [g.legatus[0], g.legatus[1]], at: 1300, travel: 500, until: 1850 });
    add({ id: "answer", kind: "mark", icon: "check", tone: "success", x: atlas, y: g.orchY - 20, from: [g.form1[0] + 60, g.form1[1]], at: 1900, travel: 500, until: 2450 });
  }

  /* B4 — every answer is logged. */
  if (n >= 4) {
    add({ id: "log", kind: "chip", icon: "log", text: L.w("log"), anchor: "left", x: g.log[0], y: g.log[1], at: n === 4 ? 0 : undefined });
    add({ id: "row1", kind: "row", w: g.rowW, time: "03:12", project: "atlas", signer: "", signerRole: n === 5 ? "you" : "legatus", change: n === 5 ? L.w("change") : undefined, pressed: n === 5,
      anchor: "left", x: g.log[0], y: g.rows[0], ...(n === 4 ? { at: 500 } : n === 5 ? { at: 1800, enter: "pop" as const } : {}) });
    add({ id: "row2", kind: "row", w: g.rowW, time: "05:40", project: "notes", signer: "", signerRole: "legatus", anchor: "left", x: g.log[0], y: g.rows[1], ...(n === 4 ? { from: [g.orchs[1], g.orchY] as [number, number], at: 900, travel: 500 } : {}) });
    if (n === 4) add({ id: "fold", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.log[0], y: g.rows[0], from: [g.form1[0] + g.formW / 2 - g.log[0] + g.log[0], g.form1[1]], options: [{ text: L.w("yes"), recommended: L.recommended }], picked: 0, signer: "legatus", at: 0, travel: 450, until: 500 });
    if (n === 5) add({ id: "row1l", kind: "row", w: g.rowW, time: "03:12", project: "atlas", signer: "", signerRole: "legatus", change: L.w("change"), anchor: "left", x: g.log[0], y: g.rows[0], until: 1800 });
  }

  /* B5 — your word is final. */
  if (n === 5) {
    add({ id: "newform", kind: "form", w: g.formW, title: L.w("question"), anchor: "left", x: g.needs[0], y: g.needs[1] + 2, options: [{ text: L.w("yes"), recommended: L.recommended }], picked: 0, signer: "you",
      from: [g.orchs[0], g.orchY], at: 0, travel: 500, until: 1250 });
    line(arrow("toform", [g.reachFrom, pt(g.needs[0] + g.formW - 10, g.needs[1])], { dashed: true, head: false, tone: "muted", at: 300, until: 900 }));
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
  const dock: Item[] = column ? [{ id: "dock", kind: "card", text: L.w("card"), w: wide ? 132 : 132, column, done: n >= 7, x: 8, anchor: "left", y: 26, at: 0, enter: "pop" }] : [];

  if (n === 1) {
    const y = wide ? 118 : 160;
    const [a, b] = wide ? [f(0.24), f(0.74)] : [70, 264];
    actor("you", "you", a, y);
    actor("orch", "orchestrator", b, y, { ring: true, at: 1500, enter: "pop" });
    items.push({ id: "sleep", kind: "label", text: "z", tone: "muted", strong: true, x: b + 22, y: y - 22, until: 1400 });
    items.push({ id: "bubble", kind: "bubble", text: L.w("request"), x: Math.round((a + b) / 2), y: y - 40, from: [a + 40, y - 40], at: 200, travel: 800 });
    link("msg", [a + 26, y], [b - 26, y], { at: 700 });
  }
  if (n === 2) {
    const boardW = wide ? Math.round(W * 0.6) : 318;
    const boardL = wide ? W - boardW - 16 : 8;
    const [ox, oy] = wide ? [f(0.17), 112] : [167, 84];
    const by = wide ? 112 : 206;
    actor("orch", "orchestrator", ox, oy);
    items.push({ id: "board", kind: "board", w: boardW, h: wide ? 100 : 100, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: boardL + boardW / 2, y: by });
    items.push({ id: "card", kind: "card", text: L.w("card"), w: Math.round(boardW / 4 - 10), x: Math.round(boardL + boardW / 8), y: by + 8, from: [ox, oy], at: 400, travel: 600 });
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
      items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 0, anchor: "left", x: f(0.55), y: 64 });
      items.push({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: f(0.55), y: 64, at: 2050, until: 2900, enter: "pop" });
      items.push({ id: "form", kind: "form", w: 176, title: L.w("question"), anchor: "left", x: f(0.55), y: 122, options: [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }], picked: 0, signer: "you", from: [o, y], at: 1550, travel: 500 });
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
      items.push({ id: "needs", kind: "chip", icon: "form", text: L.needsYou, count: 0, anchor: "left", x: 80, y: 176 });
      items.push({ id: "needs1", kind: "chip", icon: "form", text: L.needsYou, count: 1, anchor: "left", x: 80, y: 176, at: 2050, until: 2900, enter: "pop" });
      items.push({ id: "form", kind: "form", w: 186, title: L.w("question"), anchor: "left", x: 80, y: 230, options: [{ text: L.w("yes"), recommended: L.recommended }, { text: L.w("no") }], picked: 0, signer: "you", from: [264, y], at: 1550, travel: 500 });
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
      actor("you", "you", 56, 92);
      actor("orch", "orchestrator", 270, 92);
      actor("deployer", "deployer", 70, 206, { at: 400 });
      items.push({ id: "server", kind: "node", icon: "server", text: L.w("server"), x: 264, y: 206, badge: "check", at: 1500, enter: "pop" });
      items.push({ id: "deploybubble", kind: "bubble", text: L.w("deploy"), x: 163, y: 50, from: [80, 50], at: 0, travel: 500 });
      link("ask", [82, 92], [244, 92], { at: 0 });
      link("hand", [252, 120], [96, 186], { at: 500 });
      link("ship", [96, 206], [244, 206], { at: 900 });
      items.push({ id: "package", kind: "mark", icon: "package", tone: "accent", x: 240, y: 180, from: [80, 180], at: 900, travel: 600, until: 1550, size: 22 });
    }
  }
  if (n === 7) {
    const boardW = wide ? Math.round(W * 0.56) : 318;
    const boardL = wide ? 16 : 8;
    const by = wide ? 118 : 120;
    items.push({ id: "board", kind: "board", w: boardW, h: 100, columns: [L.column("inbox"), L.column("assigned"), L.column("blocked"), L.column("done")], x: boardL + boardW / 2, y: by });
    items.push({ id: "card", kind: "card", text: L.w("card"), w: Math.round(boardW / 4 - 10), done: true, tag: "#12", x: Math.round(boardL + (boardW * 7) / 8), y: by + 10, from: [Math.round(boardL + (boardW * 3) / 8), by + 10], at: 0, travel: 500 });
    const rx = wide ? boardL + boardW + 24 : 8;
    const ry = wide ? 70 : 196;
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
  const switchOn = n === 3 || n === 4;
  const dock: Item[] = n >= 2 ? [{ id: "dock", kind: "switch", on: switchOn, label: switchOn ? L.w("on") : L.w("off"), anchor: "left", x: 10, y: 22, at: n === 2 ? 900 : n === 3 ? 200 : n === 5 ? 2300 : 0, enter: "pop" }] : [];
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
    const [lx, ly] = wide ? [f(0.5) - 120, 50] : [60, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: lx, y: ly, label: L.role("legatus"), labelSize: "body", grey: true });
    items.push({ id: "switch", kind: "switch", on: false, label: L.legatusSwitch, labelW: wide ? undefined : 150, anchor: "left", x: lx + 34, y: ly, at: 900, enter: "pop" });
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
    const [cx, cy] = wide ? [W - 84, 96] : [262, 140];
    items.push({ id: "card", kind: "card", text: L.w("card"), w: 140, x: cx, y: cy });
    items.push({ id: "carddot", kind: "card", text: L.w("card"), w: 140, dot: true, x: cx, y: cy, until: 2400 });
    items.push({ id: "lanebar", kind: "lane", w: 140, running: true, x: cx, y: cy + 26, at: 2400 });
    link("pick", wide ? [lx - 26, ly - 6] : [lx - 26, ly + 20], wide ? [nx + 190, f1] : [nx + 150, f1 - 22], { at: 1300 });
    link("answer", wide ? [lx + 26, ly - 6] : [lx + 20, ly + 30], wide ? [cx - 74, cy] : [cx - 20, cy - 22], { at: 1900, tone: "success" });
    items.push({ id: "tick", kind: "mark", icon: "check", tone: "success", x: nx + 150, y: f1, from: [lx, ly], at: 1300, travel: 500, until: 1850, size: 22 });
  }
  if (n === 4) {
    const [ux, uy] = wide ? [f(0.1), 104] : [40, 70];
    you(ux, uy, true, { at: 1300, enter: "pop" });
    items.push({ id: "youmoon", kind: "actor", role: "you", size: A, x: ux, y: uy, label: L.w("you"), labelSize: "body", grey: true, badge: "moon", until: 1300 });
    const lx = wide ? f(0.3) : 8;
    const [ly, r1, r2] = wide ? [56, 92, 122] : [140, 172, 202];
    items.push({ id: "log", kind: "chip", icon: "log", text: L.w("log"), anchor: "left", x: lx, y: ly });
    items.push({ id: "row1", kind: "row", w: 200, time: "03:12", project: "atlas", signer: "", signerRole: "legatus", anchor: "left", x: lx, y: r1, at: 500, enter: "pop" });
    question("fold", lx, r1, { picked: 0, signer: "legatus", until: 500 } as never);
    items.push({ id: "row2", kind: "row", w: 200, time: "05:40", project: "notes", signer: "", signerRole: "legatus", anchor: "left", x: lx, y: r2, from: [lx + 60, r2 + 40], at: 900, travel: 400 });
    const [gx, gy] = wide ? [W - 70, 104] : [270, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body" });
  }
  if (n === 5) {
    const [ux, uy] = wide ? [f(0.1), 96] : [40, 70];
    you(ux, uy, true);
    const lx = wide ? f(0.3) : 8;
    const [ry, sy] = wide ? [70, 124] : [150, 214];
    items.push({ id: "row1", kind: "row", w: 210, time: "03:12", project: "atlas", signer: "", signerRole: "you", change: L.w("change"), pressed: true, anchor: "left", x: lx, y: ry, at: 1800, enter: "pop" });
    items.push({ id: "row1l", kind: "row", w: 210, time: "03:12", project: "atlas", signer: "", signerRole: "legatus", change: L.w("change"), anchor: "left", x: lx, y: ry, until: 1800 });
    items.push({ id: "switch", kind: "switch", on: false, label: L.legatusSwitch, labelW: wide ? undefined : 200, anchor: "left", x: lx, y: sy, at: 2300, enter: "pop" });
    items.push({ id: "switchon", kind: "switch", on: true, label: L.legatusSwitch, labelW: wide ? undefined : 200, anchor: "left", x: lx, y: sy, until: 2300 });
    const [gx, gy] = wide ? [W - 70, 96] : [270, 70];
    items.push({ id: "legatus", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body", grey: true, at: 2500, enter: "pop" });
    items.push({ id: "legatuson", kind: "actor", role: "legatus", size: A, x: gx, y: gy, label: L.role("legatus"), labelSize: "body", until: 2500 });
    question("newform", lx, wide ? 168 : 110, { picked: 0, signer: "you", from: [lx + 93, (wide ? 168 : 110) + 40], at: 0, travel: 400, until: 1250 } as never);
    link("press", [ux + 26, uy], [lx - 4, ry], { at: 1300, until: 2000 });
  }
  return { items, arrows, h: H, dock };
}

/* ───────────────────────── Variant 3: the timeline ───────────────────────── */

type Event = { lane: number; text?: string; icon?: IconName; roles?: Role[]; tail?: IconName; tone?: Tone; switchOn?: boolean };
type Column = { events: Event[]; links: [number, number, Tone?][] };

function timelineColumns(show: Show, L: Words_): Column[] {
  if (show === "a") return [
    { events: [{ lane: 0, icon: "message", text: L.w("ask") }, { lane: 1, roles: ["orchestrator"] }], links: [[0, 1]] },
    { events: [{ lane: 1, icon: "task", text: L.w("task") }, { lane: 3, text: L.column("inbox") }], links: [[1, 3]] },
    { events: [{ lane: 2, roles: ["builder", "reviewer"], tail: "check" }, { lane: 3, text: L.column("assigned") }], links: [[3, 2]] },
    { events: [{ lane: 2, icon: "help", text: "?" }, { lane: 1, roles: ["orchestrator"], tail: "check" }, { lane: 0, icon: "form", text: L.w("form"), tone: "accent" }], links: [[2, 1], [1, 0]] },
    { events: [{ lane: 0, text: L.w("merge") }, { lane: 3, icon: "merge", text: "main", tail: "check" }], links: [[0, 3]] },
    { events: [{ lane: 0, text: L.w("deploy") }, { lane: 1, roles: ["orchestrator"] }, { lane: 2, roles: ["deployer"], icon: "server", tail: "check" }], links: [[0, 1], [1, 2]] },
    { events: [{ lane: 3, text: L.column("done"), tail: "check", tone: "success" }, { lane: 0, icon: "report", text: L.reports }], links: [[3, 0]] },
  ];
  return [
    { events: [{ lane: 0, icon: "moon" }, { lane: 3, icon: "pause", text: L.w("stopped") }, { lane: 1, icon: "form", text: L.w("form"), tone: "warning" }], links: [[3, 1]] },
    { events: [{ lane: 2, roles: ["legatus"], switchOn: false }], links: [[2, 3]] },
    { events: [{ lane: 2, switchOn: true, tail: "check" }, { lane: 1, icon: "form", text: L.w("form") }, { lane: 3, icon: "play", text: L.w("running"), tone: "success" }], links: [[1, 2], [2, 3, "success"]] },
    { events: [{ lane: 2, icon: "log", text: L.w("log").split(" ")[0] }, { lane: 0, icon: "sun" }], links: [[2, 0]] },
    { events: [{ lane: 0, text: L.w("change") }, { lane: 2, switchOn: false, text: L.w("off") }], links: [[0, 2]] },
  ];
}

function timeline(show: Show, n: number, { L, layout, W }: Ctx): Scene {
  const wide = layout === "wide";
  const columns = timelineColumns(show, L);
  const N = columns.length;
  const lanes = L.lanes(show);
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const H = wide ? 190 : show === "a" ? 300 : 236;
  const head = wide ? 20 : 26;
  const laneLabelW = wide ? 92 : 0;
  /* Geometry: time runs left to right on a desktop (lanes are rows), top to bottom on a phone (lanes are columns). */
  const span = wide ? (W - laneLabelW - 8) / N : (H - head - 6) / N;
  const laneSpan = wide ? (H - head - 4) / 4 : (W - 16) / 4;
  const timeAt = (i: number) => (wide ? laneLabelW + span * (i + 0.5) : head + span * (i + 0.5));
  const laneAt = (l: number) => (wide ? head + laneSpan * (l + 0.5) : 8 + laneSpan * (l + 0.5));
  const at = (time: number, lane: number): [number, number] => (wide ? [Math.round(timeAt(time)), Math.round(laneAt(lane))] : [Math.round(laneAt(lane)), Math.round(timeAt(time))]);
  const blockW = Math.round(wide ? span - 8 : laneSpan - 8);
  const blockH = wide ? 26 : Math.min(26, Math.round(span - 8));

  /* Lane names, and the lines between lanes. */
  lanes.forEach((name, l) => {
    if (wide) items.push({ id: `lane${l}`, kind: "label", text: name, strong: true, tone: "secondary", anchor: "left", x: 8, y: Math.round(laneAt(l)) });
    else items.push({ id: `lane${l}`, kind: "label", text: name, strong: true, tone: "secondary", x: Math.round(laneAt(l)), y: 12 });
  });
  if (show === "b") {
    /* The night: 22:00 to 08:00 behind B1–B3. */
    const from = wide ? laneLabelW + 2 : head + 2;
    const to = wide ? laneLabelW + span * 3 - 2 : head + span * 3 - 2;
    const across = wide ? H - head : W - 16;
    items.push(wide
      ? { id: "night", kind: "band", w: Math.round(to - from), h: Math.round(across - 2), x: Math.round((from + to) / 2), y: Math.round(head + across / 2 - 1) }
      : { id: "night", kind: "band", w: Math.round(across), h: Math.round(to - from), x: Math.round(8 + across / 2), y: Math.round((from + to) / 2) });
    if (wide) {
      items.push({ id: "t22", kind: "label", text: "22:00", mono: true, tone: "muted", icon: "moon", anchor: "left", x: from + 4, y: 10 });
      items.push({ id: "t08", kind: "label", text: "08:00", mono: true, tone: "muted", icon: "sun", x: Math.round(to), y: 10 });
    }
  }
  for (let i = 0; i < n; i++) {
    const column = columns[i];
    const fresh = i === n - 1;
    const order = new Map(column.events.map((event, k) => [event.lane, k]));
    column.events.forEach((event) => {
      const [x, y] = at(i, event.lane);
      /* A phone lane is 71 px: a word longer than five letters stands without its icon, and a switch without its word. */
      const narrowShort = !wide && event.text && event.text.length > 5 && (event.icon || event.roles?.length);
      const text = !wide && event.switchOn !== undefined ? undefined : event.text;
      items.push({
        id: `e${i}-${event.lane}`, kind: "block", w: blockW, h: blockH, x, y,
        icon: narrowShort ? undefined : event.icon, roles: event.roles, text, tail: event.tail, tone: event.tone, switchOn: event.switchOn,
        at: fresh ? 300 + (order.get(event.lane) ?? 0) * 350 : 0,
      });
    });
    column.links.forEach(([a, b, tone], k) => {
      const [x1, y1] = at(i, a);
      const [x2, y2] = at(i, b);
      const off = wide ? (k % 2 ? 10 : -10) : (k % 2 ? 6 : -6);
      const pad = blockH / 2 + 2;
      const padX = blockW / 2 + 2;
      const pts: [number, number][] = wide
        ? [[x1 + off, y1 + (y2 > y1 ? pad : -pad)], [x2 + off, y2 + (y2 > y1 ? -pad : pad)]]
        : [[x1 + (x2 > x1 ? padX : -padX), y1 + off], [x2 + (x2 > x1 ? -padX : padX), y2 + off]];
      arrows.push({ id: `l${i}-${a}-${b}`, pts, tone: tone ?? "accent", dashed: show === "b" && i === 1, at: fresh ? 300 + (k + 1) * 350 - 100 : 0 });
    });
  }
  /* The playhead stands at the end of the current slide's time. */
  const edge = wide ? laneLabelW + span * n : head + span * n;
  items.push(wide
    ? { id: "playhead", kind: "playhead", w: 2, h: H - head + 4, x: Math.round(edge - 1), y: Math.round(head - 4 + (H - head + 4) / 2), travel: 600 }
    : { id: "playhead", kind: "playhead", w: W - 16, h: 2, x: Math.round(W / 2), y: Math.round(edge - 1), travel: 600 });
  return { items, arrows, h: H };
}

export function sceneFor(variant: Variant, show: Show, n: number, ctx: Ctx): Scene {
  if (variant === 1) return show === "a" ? mapA(n, ctx) : mapB(n, ctx);
  if (variant === 2) return show === "a" ? scenesA(n, ctx) : scenesB(n, ctx);
  return timeline(show, n, ctx);
}

/** The stage's height does not change between slides of one show and variant. */
export function stageHeight(variant: Variant, show: Show, layout: Layout, L: Words_, W: number): number {
  return sceneFor(variant, show, 1, { L, layout, W }).h;
}
