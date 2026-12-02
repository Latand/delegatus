import { curve, line } from "./paths";
import { makePaper, paperBox, questionHeight, type Arrow, type Box, type Item, type Layout, type Pt, type Pulse, type Scene, type StageContext } from "./scene";
import type { Words } from "./words";

/*
 * How Legatus works (design §6): five slides on the composition of 03-legat,
 * the question paper on one side, You and Legatus on the other, the previous
 * choice between them, the answer returning in mint and the switch under them.
 */

/** Each slide's movement, ms (design §6.4). */
export const LEGATUS_MOVEMENT = [2800, 1100, 2400, 2000, 2100];

function geometry(layout: Layout, W: number, L: Words) {
  const s = layout === "wide" ? W / 646 : 1;
  const X = (x: number) => Math.round(x * s);
  if (layout === "wide") {
    /* The question paper fits its content; the task's row docks under it, the switch under You and Legatus. */
    const qh = questionHeight(L.w("question"), X(250)), ph = questionHeight(L.w("prices"), X(250));
    const fork: Pt = [X(266), 18 + Math.round(qh / 2)];
    const chipY = 18 + qh - 2;
    return {
      h: 256, X, qh, ph,
      paper: paperBox(X(16), 18, X(250), qh), prices: paperBox(X(16), 18, X(250), ph),
      row: [X(16), 210] as Pt, rowW: X(250),
      you: [X(440), 52] as Pt, legatus: [X(440), 168] as Pt, nameAt: "right" as const, nameW: undefined as number | undefined,
      needs: [X(504), 40] as Pt,
      box: [X(432), 110] as Pt, boxW: X(176),
      toYou: curve(fork, [X(416), 52]), toLegatus: curve(fork, [X(416), 168]),
      toYouPrices: curve([X(266), 18 + Math.round(ph / 2)], [X(416), 52]),
      fromLegatus: curve([X(416), 168], [X(282), 18 + Math.round(ph / 2) + 14]),
      back: `M${X(418)},172 C${X(360)},172 ${X(320)},${chipY} ${X(272)},${chipY}`, chip: [X(262), chipY] as Pt,
      switchAt: [X(306), 238] as Pt, switchW: undefined as number | undefined,
      record: paperBox(X(16), 22, X(250), 92),
      orch: [X(330), 68] as Pt, orchNameAt: "below" as const, recordToOrch: line([X(268), 68], [X(304), 68]),
      boxToLegatus: curve([X(432), 128], [X(440), 146], "v"),
      apex: 40,
    };
  }
  /* Narrow: the task's row on top, the paper under it, You and Legatus side by side, the switch at the bottom. */
  const qh = questionHeight(L.w("question"), 310), ph = questionHeight(L.w("prices"), 310);
  const fork: Pt = [200, 54 + qh + 6];
  const chipY = 54 + qh - 2;
  return {
    h: 432, X, qh, ph,
    paper: paperBox(12, 54, 310, qh), prices: paperBox(12, 54, 310, ph),
    row: [12, 30] as Pt, rowW: 200,
    you: [60, 270] as Pt, legatus: [274, 270] as Pt, nameAt: "below" as const, nameW: 120,
    needs: [60, 360] as Pt,
    box: [167, 268] as Pt, boxW: 124,
    toYou: curve(fork, [60, 248], "v"), toLegatus: curve(fork, [274, 248], "v"),
    toYouPrices: curve([200, 54 + ph + 6], [60, 248], "v"),
    fromLegatus: curve([262, 250], [222, 54 + ph + 12], "v"),
    back: `M292,252 C312,232 316,${chipY + 34} 312,${chipY + 13}`, chip: [316, chipY] as Pt,
    switchAt: [12, 412] as Pt, switchW: 310,
    record: paperBox(12, 54, 310, 92),
    orch: [167, 196] as Pt, orchNameAt: "right" as const, recordToOrch: line([167, 152], [167, 170]),
    boxToLegatus: curve([229, 268], [252, 268]),
    apex: 28,
  };
}

export function legatusScene(n: number, { L, layout, W }: StageContext): Scene {
  const g = geometry(layout, W, L);
  const wide = layout === "wide";
  const items: Item[] = [];
  const arrows: Arrow[] = [];
  const pulses: Pulse[] = [];
  const add = (item: Item) => items.push(item);
  const actors: Record<number, string[]> = {
    1: ["paper", "you", "to-you", "needs", "row"],
    2: ["legatus", "to-legatus", "switch"],
    3: ["switch", "to-legatus", "box", "legatus", "paper", "back", "answer", "needs", "row"],
    4: ["record", "orch", "record-orch", "answer", "row"],
    5: ["you", "paper", "to-you", "from-legatus", "switch", "legatus", "row"],
  };
  const q = (id: string) => !actors[n].includes(id);
  const question = (picked?: { by: "you" | "legatus"; at?: number }) => ({
    kind: "question" as const, head: L.w("asks"), title: L.w("question"),
    options: [{ text: L.w("names"), pill: L.recommended }, { text: L.w("both") }],
    ...(n === 1 ? { age: [{ text: L.hoursAgo(1), at: 2050 }, { text: L.hoursAgo(2), at: 2250 }, { text: L.hoursAgo(4), at: 2450 }] } : n <= 3 ? { age: [{ text: L.hoursAgo(4) }] } : {}),
    ...(picked ? { picked: 0, by: picked.by, pickAt: picked.at } : {}),
  });
  /* The task's own row, in the product's words: «Пошук у каталозі» with «Потрібна ваша відповідь» or «У роботі». */
  const rowBox: Box = { x: g.row[0] + g.rowW / 2, y: g.row[1], w: g.rowW, h: 35 };
  const progress = L.column("assigned");
  const taskRow = (state: "waiting" | "progress", more: Partial<Item> = {}) => add({
    id: "row", kind: "row", w: g.rowW, title: L.w("task"), column: state === "waiting" ? L.waitingYou : progress, state, x: g.row[0], y: g.row[1], anchor: "left", quiet: q("row"), ...more,
  } as Item);
  const you = (away: boolean, more: Partial<Item> = {}) => add({
    id: "you", kind: "disc", face: "you", size: wide ? 44 : 40, x: g.you[0], y: g.you[1], name: L.w("you"), sub: L.w("canAnswer"), nameAt: g.nameAt, nameW: g.nameW, away, quiet: q("you"), ...more,
  } as Item);
  const legatus = (off: boolean, more: Partial<Item> = {}) => add({
    id: "legatus", kind: "disc", face: "legatus", size: wide ? 44 : 40, x: g.legatus[0], y: g.legatus[1], name: L.legatus, sub: L.w("allProjects"), nameAt: g.nameAt, nameW: g.nameW, off, quiet: q("legatus"), ...more,
  } as Item);
  const switchItem = (on: boolean, more: Partial<Item> = {}) => add({ id: "switch", kind: "switch", on, label: L.legatusSwitch, w: g.switchW, x: g.switchAt[0], y: g.switchAt[1], anchor: "left", quiet: q("switch"), ...more } as Item);
  const needs = (count: boolean, more: Partial<Item> = {}) => add({ id: "needs", kind: "chip", text: L.needsYou(count ? 1 : undefined), x: g.needs[0], y: g.needs[1], anchor: wide ? "left" : "center", quiet: q("needs"), ...more } as Item);
  const box = (more: Partial<Item> = {}) => add({ id: "box", kind: "box", small: L.w("previous"), big: L.w("previousValue"), w: g.boxW, x: g.box[0], y: g.box[1], anchor: wide ? "left" : "center", ...more } as Item);

  if (n === 1) {
    /* The task's row stands; the question unfolds out of it, waits, and the row turns to waiting on you. */
    taskRow("progress", { at: 0, enter: "fade", then: { column: L.waitingYou, state: "waiting", at: 2050 } } as Partial<Item>);
    add(makePaper("paper", g.paper, question(), { morph: { other: rowBox, at: 200, dur: 950, skinText: L.w("task"), apex: g.apex } }));
    you(true, { at: 1150, enter: "fade" });
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", at: 1350 });
    needs(true, { at: 1500, enter: "pop" });
  }
  if (n === 2) {
    add(makePaper("paper", g.paper, question()));
    taskRow("waiting");
    you(true);
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", quiet: true });
    needs(true);
    legatus(false, { at: 0, enter: "fade" });
    arrows.push({ id: "to-legatus", d: g.toLegatus, dashed: true, at: 200 });
    switchItem(false, { at: 600, enter: "fade", fx: "ring:800" } as Partial<Item>);
  }
  if (n === 3) {
    add(makePaper("paper", g.paper, question({ by: "legatus", at: 1200 })));
    taskRow("waiting", { then: { column: progress, state: "progress", at: 2100 } } as Partial<Item>);
    you(true);
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", quiet: true });
    add({ id: "needs-count", kind: "chip", text: L.needsYou(1), x: g.needs[0], y: g.needs[1], anchor: wide ? "left" : "center", until: 1200, enter: "none" });
    needs(false, { at: 1200, enter: "fade" });
    legatus(false);
    switchItem(true, { flipAt: 0 } as Partial<Item>);
    arrows.push({ id: "to-legatus", d: g.toLegatus, dashed: true, until: 200 });
    arrows.push({ id: "to-legatus-on", d: g.toLegatus, at: 200 });
    box({ at: 600 });
    pulses.push({ id: "recall", d: g.boxToLegatus, at: 900, dur: 300 });
    arrows.push({ id: "back", d: g.back, tone: "success", at: 1500 });
    add({ id: "answer", kind: "chip", text: L.w("answer"), tone: "success", x: g.chip[0], y: g.chip[1], anchor: "right", at: 1700, enter: "pop", top: true });
  }
  if (n === 4) {
    /* The answer becomes the record, and the chip carries it to the orchestrator, named: it knows Legatus answered. */
    add(makePaper("paper-fold", g.paper, question({ by: "legatus" }), { until: 400, morph: { other: g.record, at: 0, dur: 400, back: true, skin: "paper", apex: 0, tilts: [-2, -1, 1, 0] } }));
    add(makePaper("record", g.record, { kind: "record", head: L.answered("03:12"), title: L.w("question"), choice: L.w("names") }, { at: 380, enter: "fade" }));
    add({ id: "orch", kind: "disc", face: "orchestrator", size: 32, bezel: true, name: L.role("orchestrator"), nameAt: g.orchNameAt, x: g.orch[0], y: g.orch[1], at: 400, enter: "fade" });
    arrows.push({ id: "record-orch", d: g.recordToOrch, tone: "success", at: 600, dur: 300 });
    add({ id: "answer", kind: "chip", text: L.w("answer"), tone: "success", face: "legatus", x: g.orch[0], y: g.orch[1], from: g.chip, at: 600, travel: 400, until: 1000, top: true });
    you(true);
    legatus(false);
    switchItem(true);
    taskRow("progress");
    box({ until: 1000, enter: "none" });
    arrows.push({ id: "back", d: g.back, tone: "success", until: 1000 });
    arrows.push({ id: "to-you", d: g.toYou, tone: "muted", until: 300 });
    arrows.push({ id: "to-legatus-on", d: g.toLegatus, until: 300 });
  }
  if (n === 5) {
    /* A new question unfolds out of the row; you answer it first, Legatus's line stops at it, then the switch goes off. */
    add(makePaper("record-under", g.record, { kind: "record", head: L.answered("03:12"), title: L.w("question"), choice: L.w("names") }, { until: 300, enter: "none" }));
    taskRow("waiting", { then: { column: progress, state: "progress", at: 1500 } } as Partial<Item>);
    add(makePaper("paper", g.prices, {
      kind: "question", head: L.w("asks"), title: L.w("prices"), options: [{ text: L.w("yes"), pill: L.recommended }, { text: L.w("no") }], picked: 0, by: "you", pickAt: 1300,
    }, { morph: { other: rowBox, at: 300, dur: 700, skinText: L.w("task"), apex: g.apex } }));
    you(false, { fx: "pop:0" } as Partial<Item>);
    arrows.push({ id: "to-you", d: g.toYouPrices, tone: "muted", at: 1000, dur: 300 });
    pulses.push({ id: "yours", d: g.toYouPrices, at: 1300, dur: 300, tone: "success", reverse: true });
    arrows.push({ id: "from-legatus", d: g.fromLegatus, dashed: true, head: "bar", at: 1150 });
    switchItem(false, { flipAt: 1700 } as Partial<Item>);
    add({ id: "legatus-on", kind: "disc", face: "legatus", size: wide ? 44 : 40, x: g.legatus[0], y: g.legatus[1], until: 1900, enter: "none" });
    legatus(true, { at: 1900, enter: "fade" });
  }
  return { items, arrows, pulses, h: g.h, dur: LEGATUS_MOVEMENT[n - 1] };
}
