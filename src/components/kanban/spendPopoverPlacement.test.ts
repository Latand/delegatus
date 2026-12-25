import { expect, test } from "bun:test";

import { COMPACT_SUFFIX, NEAR_MARKS_PX, chooseSpendPlacement, clearOf, coversNothingForbidden, cutBy, distanceFrom, overlapArea, rankSpendPlacement, scrollOffsets, settleSpendPlacement, spendCandidates, spendGaps, spendRanker, type Box, type SpendCandidate } from "./spendPopoverPlacement";

const viewport = { width: 1440, height: 900 };
/* A bubble that wraps taller the narrower it is: 60 000 px² of text, at most 320 wide. */
const sizeAt = (maxWidth: number) => ({ width: maxWidth, height: Math.ceil(60_000 / maxWidth) });
const box = (left: number, top: number, right: number, bottom: number): Box => ({ left, top, right, bottom });
const card = box(570, 180, 1010, 570);
const anchor = box(930, 228, 1000, 244);
const kinds = (c: ReturnType<typeof spendCandidates>) => c.map((x) => x.kind);
/* The five first-choice places, whose preference order these cases judge. */
const classic = () => spendCandidates({ viewport, card, anchor }, sizeAt).filter((c) => ["over", "right", "left", "below", "above"].includes(c.kind));

test("the overlap of two boxes is their shared area, and touching boxes share none", () => {
  expect(overlapArea(box(0, 0, 10, 10), box(5, 5, 20, 20))).toBe(25);
  expect(overlapArea(box(0, 0, 10, 10), box(10, 0, 20, 10))).toBe(0);
  expect(overlapArea(box(0, 0, 10, 10), box(30, 30, 40, 40))).toBe(0);
});

test("a wide card offers its own area first, then each side, above and below", () => {
  const found = spendCandidates({ viewport, card, anchor }, sizeAt);
  const names = kinds(found);
  expect(names[0]).toBe("over");
  expect(names.filter((name) => !name.includes("-at-")).slice(-4)).toEqual(["right", "left", "above", "below"]);
  /* The place above is also offered slid along the card, after the five. */
  expect(names.filter((name) => name.includes("-at-")).length).toBeGreaterThan(0);
  const over = found[0]!;
  expect(over.left).toBe(card.left + 8);
  expect(over.top).toBe(anchor.bottom + 8);
  expect(over.maxWidth).toBe(320);
  /* Over the card it can also stand at the card's top edge or end at its bottom edge. */
  expect(found.find((c) => c.kind === "over-top")!.top).toBe(card.top);
  const bottom = found.find((c) => c.kind === "over-bottom")!;
  expect(bottom.top + bottom.height).toBe(card.bottom);
  /* Beside, above and below it touches the card. */
  expect(found.find((c) => c.kind === "right")!.left).toBe(card.right);
  expect(found.find((c) => c.kind === "below")!.top).toBe(card.bottom);
});

test("a narrow card is covered whole by a bubble wider than itself, from either side", () => {
  const narrow = box(1142, 441, 1385, 609);
  const found = spendCandidates({ viewport, card: narrow, anchor: box(1300, 495, 1375, 509) }, sizeAt);
  const wide = found.filter((c) => c.kind.startsWith("over") && c.maxWidth === 320);
  expect(wide.some((c) => c.kind.endsWith("-right"))).toBe(true);
  expect(wide.some((c) => c.left < narrow.left)).toBe(true);
});

test("a card too narrow for the bubble offers no place over itself, and a card with no room beside it no side", () => {
  const narrow = box(277, 190, 400, 400);
  expect(kinds(spendCandidates({ viewport, card: narrow, anchor: box(320, 230, 390, 246) }, sizeAt)).filter((k) => k.startsWith("over")).every((k) => k.includes("wide"))).toBe(true);
  const fills = box(8, 100, 1432, 400);
  const names = kinds(spendCandidates({ viewport, card: fills, anchor: box(1300, 120, 1400, 136) }, sizeAt));
  expect(names).not.toContain("right");
  expect(names).not.toContain("left");
  expect(names).toContain("below");
});

test("a bubble stays inside the board and out of the seat: the sidebar's room is not offered", () => {
  /* A board that starts at 248, a card at its right, and room on the left only in the sidebar. */
  const board = box(248, 48, 1000, 700);
  const small = { width: 1000, height: 700 };
  const found = spendCandidates({ viewport: small, card: box(273, 108, 950, 560), anchor: box(905, 336, 937, 350), bounds: board }, sizeAt);
  for (const c of found) {
    expect(c.left).toBeGreaterThanOrEqual(248);
    expect(c.left + c.width).toBeLessThanOrEqual(992);
  }
  const seat = box(248, 48, 1000, 300);
  const kept = spendCandidates({ viewport: small, card: box(273, 308, 950, 560), anchor: box(905, 336, 937, 350), bounds: board, avoid: [seat] }, sizeAt);
  expect(kept.length).toBeGreaterThan(0);
  expect(kept.every((c) => overlapArea({ left: c.left, top: c.top, right: c.left + c.width, bottom: c.top + c.height }, seat) === 0)).toBe(true);
});

test("every candidate stays inside the window", () => {
  for (const found of [
    spendCandidates({ viewport, card: box(1100, 700, 1430, 890), anchor: box(1350, 720, 1420, 736) }, sizeAt),
    spendCandidates({ viewport, card: box(10, 2, 300, 120), anchor: box(230, 10, 290, 26) }, sizeAt),
  ]) {
    for (const c of found) {
      expect(c.left).toBeGreaterThanOrEqual(8);
      expect(c.top).toBeGreaterThanOrEqual(8);
      expect(c.left + c.width).toBeLessThanOrEqual(viewport.width - 8);
      expect(c.top + c.height).toBeLessThanOrEqual(viewport.height - 8);
    }
  }
});

test("the place that covers no foreign text wins, and an earlier place wins a tie", () => {
  const found = classic();
  expect(chooseSpendPlacement(found, { own: [], foreign: [] })!.kind).toBe("over");
  /* Text of the next column under the right-hand place does not matter when the card's own area is free. */
  expect(chooseSpendPlacement(found, { own: [], foreign: [box(1020, 230, 1200, 246)] })!.kind).toBe("over");
});

test("foreign text under the preferred places moves the bubble to the one that covers the least", () => {
  const found = classic();
  const over = found.find((c) => c.kind === "over")!;
  const right = found.find((c) => c.kind === "right")!;
  const left = found.find((c) => c.kind === "left")!;
  const text = [
    /* A neighbouring card's title under «over», and a heading under «right». */
    box(over.left + 10, over.top + 10, over.left + 200, over.top + 26),
    box(right.left + 10, right.top + 10, right.left + 300, right.top + 26),
  ];
  expect(chooseSpendPlacement(found, { own: [], foreign: text })!.kind).toBe("left");
  const tight = [...text, box(left.left + 10, left.top + 10, left.left + 100, left.top + 26)];
  const picked = chooseSpendPlacement(found, { own: [], foreign: tight })!;
  /* «over» and both sides are covered; below or above the card is free. */
  expect(["below", "above"]).toContain(picked.kind);
});

test("other cards' text decides first: a bubble over a lot of its own card's text beats one over a little of a neighbour's", () => {
  const found = classic();
  const under = (kind: string, width: number) => {
    const c = found.find((x) => x.kind === kind)!;
    return box(c.left + 10, c.top + 10, c.left + 10 + width, c.top + 26);
  };
  const foreign = ["right", "left", "below", "above"].map((kind) => under(kind, 20));
  expect(chooseSpendPlacement(found, { own: [under("over", 300)], foreign })!.kind).toBe("over");
});

test("with nothing foreign anywhere, the place that covers the least of the card's own text wins", () => {
  const found = classic();
  const over = found.find((x) => x.kind === "over")!;
  const own = box(over.left + 10, over.top + 10, over.left + 300, over.top + 26);
  expect(chooseSpendPlacement(found, { own: [own], foreign: [] })!.kind).toBe("right");
  expect(chooseSpendPlacement(found, { own: [], foreign: [] })!.kind).toBe("over");
});

test("a neighbour's title outranks the rest of its card's text", () => {
  const found = classic();
  const under = (kind: string, width: number) => {
    const c = found.find((x) => x.kind === kind)!;
    return box(c.left + 10, c.top + 10, c.left + 10 + width, c.top + 26);
  };
  /* A title under «over» and a large block of body text under every other place: the body text is covered rather than the title. */
  const neighbours = ["right", "left", "below", "above"].map((kind) => under(kind, 300));
  expect(chooseSpendPlacement(found, { own: [], foreign: [under("over", 20)], neighbours })!.kind).not.toBe("over");
});

test("the card's own title and state line outrank a neighbour's body text, so the bubble flips off the card", () => {
  const narrow = box(1142, 441, 1385, 609);
  const where = { viewport, card: narrow, anchor: box(1300, 495, 1375, 509) };
  const found = spendCandidates(where, (maxWidth) => ({ width: maxWidth, height: 186 }));
  /* The card below begins with its text at 636; the card above ends at 430, the neighbouring column is text up to 1093. */
  const neighbours = [box(1142, 636, 1385, 652), box(1142, 410, 1385, 430), box(852, 190, 1093, 700)];
  const ownTitle = [box(1165, 456, 1290, 472)];
  const ownState = [box(1160, 495, 1290, 509)];
  const picked = chooseSpendPlacement(found, { own: [box(1160, 520, 1300, 536)], ownTitle, ownState, foreign: [], neighbours, anchor: where.anchor })!;
  const at = { left: picked.left, top: picked.top, right: picked.left + picked.width, bottom: picked.top + picked.height };
  expect(overlapArea(at, ownTitle[0]!)).toBe(0);
  expect(overlapArea(at, ownState[0]!)).toBe(0);
  expect(overlapArea(at, where.anchor)).toBe(0);
});

test("where the band under the seat holds only the card's top, the bubble covers the column header and spares the card's title and state line", () => {
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 735);
  /* A card at the window's bottom: its top at 842, its title and state line just under it, the column header above it. */
  const cardBox = box(570, 842, 1010, 1100);
  const where = { viewport, card: cardBox, anchor: box(930, 888, 1000, 899), bounds: board, avoid: [seat], compactable: true };
  const found = spendCandidates(where, arranged);
  /* A header that runs the width of the band: no place keeps clear of it. */
  const header = [box(580, 800, 1420, 816)];
  const ownTitle = [box(590, 855, 800, 871)];
  const ownState = [box(590, 884, 700, 899)];
  const picked = chooseSpendPlacement(found, { own: [], ownTitle, ownState, foreign: header, keepOut: [seat], anchor: where.anchor }, { card: cardBox, area: box(248, 735, 1432, 892) })!;
  expect(overlapArea(inside(picked), seat)).toBe(0);
  expect(overlapArea(inside(picked), ownTitle[0]!)).toBe(0);
  expect(overlapArea(inside(picked), ownState[0]!)).toBe(0);
  expect(overlapArea(inside(picked), header[0]!)).toBeGreaterThan(0);
});

/* The card at the window's bottom with the tab row between the seat and the columns: the compact bubble is 467 wide, 115 tall. */
/* A compact bubble wraps taller the narrower it is: 115 tall at its natural 467. */
const compactSize = (w: number) => { const width = Math.min(w, 467); return { width, height: Math.ceil((115 * 467) / width) }; };
const crowded = () => {
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 735);
  const cardBox = box(570, 842, 1010, 1100);
  const where = { viewport, card: cardBox, anchor: box(930, 888, 1000, 899), bounds: board, avoid: [seat], compactable: true };
  const found = spendCandidates(where, (w, compact = false) => (compact ? compactSize(w) : { width: w, height: 190 }));
  return {
    seat, where, found,
    tabs: [box(277, 753, 317, 767), box(345, 753, 407, 767), box(444, 753, 480, 767), box(522, 753, 548, 767), box(552, 753, 566, 767)],
    header: [box(580, 805, 1420, 821)],
    ownTitle: [box(590, 855, 800, 871)],
    ownState: [box(590, 884, 700, 899)],
    frame: { card: cardBox, area: box(248, 735, 1432, 892) },
  };
};

test("under a short seat band the bubble stands beside the tab row, not over it, and covers the column header instead", () => {
  const { seat, where, found, tabs, header, ownTitle, ownState, frame } = crowded();
  const picked = chooseSpendPlacement(found, { own: [], ownTitle, ownState, chrome: tabs, foreign: header, keepOut: [seat], anchor: where.anchor }, frame)!;
  const at = inside(picked);
  expect(overlapArea(at, seat)).toBe(0);
  for (const text of [...ownTitle, ...ownState, ...tabs]) expect(overlapArea(at, text)).toBe(0);
  expect(overlapArea(at, header[0]!)).toBeGreaterThan(0);
  /* It still touches its own card. */
  expect(overlapArea(at, where.card) + (at.bottom >= where.card.top ? 1 : 0)).toBeGreaterThan(0);
  /* The place chosen is one of the slid places or a side, never the ones that stand over the tabs. */
  expect(picked.kind).not.toBe("over");
});

test("the board's chrome outranks a column header and a neighbour's text, and ranks after the card's own title", () => {
  const at = (kind: string, left: number): ReturnType<typeof spendCandidates>[number] => ({ kind, left, top: 100, width: 100, height: 50, maxWidth: 100 });
  const [onChrome, onHeader, onTitle, onNeighbour] = [at("a", 0), at("b", 200), at("c", 400), at("d", 600)];
  const text = { own: [], chrome: [box(10, 110, 50, 120)], foreign: [box(210, 110, 250, 120)], ownTitle: [box(410, 110, 450, 120)], neighbours: [box(610, 110, 650, 120)] };
  /* A header or a neighbour's text is covered before the chrome is. */
  expect(chooseSpendPlacement([onChrome, onHeader], text)!.kind).toBe("b");
  expect(chooseSpendPlacement([onChrome, onNeighbour], text)!.kind).toBe("d");
  /* The chrome is covered before the card's own title is. */
  expect(chooseSpendPlacement([onTitle, onChrome], text)!.kind).toBe("a");
});

test("a place that covers none of the other cards' text still wins over one that covers a neighbour's title", () => {
  const narrow = box(1142, 441, 1385, 609);
  const where = { viewport, card: narrow, anchor: box(1300, 495, 1375, 509) };
  const found = spendCandidates(where, (maxWidth) => ({ width: maxWidth, height: 186 }));
  const heads = [box(852, 190, 1093, 206)];
  const picked = chooseSpendPlacement(found, { own: [], foreign: heads, neighbours: [], anchor: where.anchor })!;
  expect(overlapArea({ left: picked.left, top: picked.top, right: picked.left + picked.width, bottom: picked.top + picked.height }, heads[0]!)).toBe(0);
});

test("the seat is taken out of the board's area: a bubble clamps against its edge, never into it", () => {
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 735);
  expect(clearOf(board, box(900, 860, 970, 876), [seat])).toEqual(box(248, 735, 1440, 900));
  /* A box below the marks moves the bottom edge; one the marks stand in changes nothing. */
  expect(clearOf(board, box(900, 100, 970, 116), [box(317, 600, 1357, 900)])).toEqual(box(248, 0, 1440, 600));
  expect(clearOf(board, box(900, 100, 970, 116), [box(317, 60, 1357, 300)])).toEqual(board);
  /* Marks at the window's bottom edge with the seat above: no place starts above the seat's bottom while the bubble fits under it. */
  const found = spendCandidates({ viewport, card: box(570, 780, 1010, 1100), anchor: box(930, 860, 1000, 876), bounds: board, avoid: [seat] }, (w) => ({ width: w, height: 120 }));
  expect(found.length).toBeGreaterThan(0);
  expect(found.every((c) => c.top >= 735 && c.top + c.height <= 892)).toBe(true);
});

/* The popover's two arrangements: stacked it is at most 320 wide and 190 tall; compact, its providers side by side, it is wider and 115 tall. */
const arranged = (w: number, compact = false) => (compact ? compactSize(w) : { width: w, height: 190 });
const inside = (c: { left: number; top: number; width: number; height: number }) => ({ left: c.left, top: c.top, right: c.left + c.width, bottom: c.top + c.height });

test("a bubble taller than the room under the seat offers the compact arrangement, which stays out of the seat and inside the board", () => {
  const board = box(248, 0, 1440, 900);
  /* The seat ends at 735: 157 px are left under it, and the stacked bubble is 190 tall. */
  const seat = box(317, 60, 1357, 735);
  const where = { viewport, card: box(570, 840, 1010, 1120), anchor: box(930, 890, 1000, 899), bounds: board, avoid: [seat], compactable: true };
  const found = spendCandidates(where, arranged);
  expect(found.length).toBeGreaterThan(0);
  expect(found.every((c) => c.kind.endsWith(COMPACT_SUFFIX))).toBe(true);
  for (const c of found) {
    expect(overlapArea(inside(c), seat)).toBe(0);
    expect(c.top).toBeGreaterThanOrEqual(735);
    expect(c.top + c.height).toBeLessThanOrEqual(892);
    expect(c.height).toBeGreaterThanOrEqual(115);
    expect(c.height).toBeLessThanOrEqual(157);
  }
  /* The place the ranking picks is one of them, with no overlap with the seat. */
  const best = chooseSpendPlacement(found, { own: [], foreign: [], keepOut: [seat] }, { card: where.card, area: box(248, 735, 1432, 892) })!;
  expect(best.kind.endsWith(COMPACT_SUFFIX)).toBe(true);
  expect(overlapArea(inside(best), seat)).toBe(0);
  /* With room for the stacked bubble both arrangements are offered, the stacked ones first, and a tie goes to the stacked one. */
  const roomy = spendCandidates({ ...where, avoid: [box(317, 60, 1357, 600)] }, arranged);
  expect(roomy[0]!.kind.endsWith(COMPACT_SUFFIX)).toBe(false);
  expect(roomy.some((c) => c.kind.endsWith(COMPACT_SUFFIX))).toBe(true);
  expect(chooseSpendPlacement(roomy, { own: [], foreign: [] })!.kind.endsWith(COMPACT_SUFFIX)).toBe(false);
  /* A bubble with one provider has no compact arrangement to offer. */
  expect(spendCandidates({ ...where, compactable: false, avoid: [box(317, 60, 1357, 600)] }, arranged).some((c) => c.kind.endsWith(COMPACT_SUFFIX))).toBe(false);
});

test("a bubble with no compact arrangement and no room under the seat runs past the board's edge, never into the seat", () => {
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 735);
  const found = spendCandidates({ viewport, card: box(570, 840, 1010, 1120), anchor: box(930, 890, 1000, 899), bounds: board, avoid: [seat] }, arranged);
  expect(found.length).toBeGreaterThan(0);
  expect(found.every((c) => overlapArea(inside(c), seat) === 0)).toBe(true);
  /* A seat standing below the marks gets the same: the bubble ends where the seat begins. */
  const below = box(317, 400, 1357, 880);
  const flipped = spendCandidates({ viewport, card: box(570, 100, 1010, 380), anchor: box(930, 120, 1000, 136), bounds: box(248, 0, 1440, 900), avoid: [below] }, (w) => ({ width: w, height: 400 }));
  expect(flipped.every((c) => overlapArea(inside(c), below) === 0)).toBe(true);
});

test("any overlap with the seat loses to a place with none, however small the overlap and however much the free place covers elsewhere", () => {
  const seat = box(300, 100, 1300, 700);
  const grazes = { kind: "over", left: 600, top: 690, width: 320, height: 190, maxWidth: 320 };
  const clear = { kind: "below", left: 600, top: 700, width: 320, height: 190, maxWidth: 320 };
  const onSeat = { kind: "above", left: 600, top: 200, width: 320, height: 190, maxWidth: 320 };
  /* The place that grazes the seat by 10 px is earlier and covers no text; the clear place covers a heading. */
  const heading = box(620, 720, 800, 736);
  expect(chooseSpendPlacement([grazes, clear], { own: [], foreign: [heading], keepOut: [seat] })!.kind).toBe("below");
  expect(chooseSpendPlacement([onSeat, grazes, clear], { own: [], foreign: [heading], keepOut: [seat] })!.kind).toBe("below");
  /* Overlap with the seat is a yes or no: a small graze does not beat a deep one by area. */
  expect(chooseSpendPlacement([onSeat, grazes], { own: [], foreign: [box(620, 695, 800, 710)], keepOut: [seat] })!.kind).toBe("above");
});

test("a card at the window's bottom with room above it flips above itself instead of covering its title and state line", () => {
  const board = box(248, 0, 1000, 700);
  const small = { width: 1000, height: 700 };
  const cardBox = box(273, 495, 950, 856);
  const markBox = box(890, 545, 940, 561);
  const found = spendCandidates({ viewport: small, card: cardBox, anchor: markBox, bounds: board, avoid: [box(260, 60, 973, 102)] }, (w) => ({ width: w, height: 190 }));
  const ownTitle = [box(300, 510, 700, 530)];
  const ownState = [box(300, 545, 400, 561)];
  const neighbours = [box(290, 230, 900, 470)];
  const picked = chooseSpendPlacement(found, { own: [box(300, 600, 900, 700)], ownTitle, ownState, foreign: [], neighbours, anchor: markBox, keepOut: [box(260, 60, 973, 102)] })!;
  const at = { left: picked.left, top: picked.top, right: picked.left + picked.width, bottom: picked.top + picked.height };
  expect(overlapArea(at, ownTitle[0]!)).toBe(0);
  expect(overlapArea(at, ownState[0]!)).toBe(0);
  expect(picked.top).toBeGreaterThanOrEqual(102);
  expect(picked.top + picked.height).toBeLessThanOrEqual(692);
});

test("a line of the card's text that a place would cut is taken whole, never left as a fragment", () => {
  const cardBox = box(570, 330, 1012, 720);
  const lines = [box(895, 400, 990, 416), box(590, 560, 700, 576)];
  const placed = { kind: "over", left: 578, top: 360, width: 320, height: 208, maxWidth: 320 };
  expect(cutBy({ left: 578, top: 360, right: 898, bottom: 568 }, lines)).toHaveLength(2);
  const settled = settleSpendPlacement(placed, lines, { card: cardBox, area: box(248, 48, 1000, 700) });
  expect(cutBy({ left: settled.left, top: settled.top, right: settled.left + settled.width, bottom: settled.top + settled.height }, lines)).toEqual([]);
  expect(settled.left + settled.width).toBeLessThanOrEqual(1000);
  /* A place that cuts nothing is left as it was. */
  expect(settleSpendPlacement({ ...placed, left: 700, top: 600 }, lines, { card: cardBox, area: box(248, 48, 1000, 700) })).toMatchObject({ left: 700, top: 600, width: 320, height: 208 });
});

test("a line cut at a place's top edge moves the place below it", () => {
  const settled = settleSpendPlacement({ kind: "over", left: 578, top: 400, width: 320, height: 100, maxWidth: 320 }, [box(600, 394, 700, 410)], { card: box(570, 300, 1012, 700), area: box(248, 48, 1000, 700) });
  expect(settled.top).toBeGreaterThanOrEqual(410);
});

test("a place covering a control loses to one covering none, whatever else the free place covers", () => {
  const at = (kind: string, left: number): ReturnType<typeof spendCandidates>[number] => ({ kind, left, top: 100, width: 100, height: 50, maxWidth: 100 });
  const [onControl, onTitle, onChrome, onHeader, onNeighbourText] = [at("a", 0), at("b", 200), at("c", 400), at("d", 600), at("e", 800)];
  const text = {
    own: [], controls: [box(10, 110, 30, 130)], ownTitle: [box(210, 110, 250, 120)], chrome: [box(410, 110, 450, 120)],
    foreign: [box(610, 110, 650, 120)], neighbours: [box(810, 110, 850, 120)],
  };
  /* A control outranks the board's chrome, a header's text and a neighbour's text. */
  for (const other of [onChrome, onHeader, onNeighbourText]) expect(chooseSpendPlacement([onControl, other], text)!.kind).toBe(other.kind);
  /* The card's own title outranks a control: a place over the title loses to one over a control, in either order. */
  expect(chooseSpendPlacement([onTitle, onControl], text)!.kind).toBe("a");
  expect(chooseSpendPlacement([onControl, onTitle], text)!.kind).toBe("a");
  /* The fewer controls a place covers, the better. */
  const twice = { ...text, controls: [box(10, 110, 30, 130), box(40, 110, 60, 130), box(410, 110, 430, 130)] };
  expect(chooseSpendPlacement([onControl, onChrome], twice)!.kind).toBe("c");
  /* The card's state line ranks with its title. */
  expect(chooseSpendPlacement([onTitle, onControl], { own: [], controls: text.controls, ownState: text.ownTitle })!.kind).toBe("a");
  /* A neighbouring card's controls rank right after the chrome: before a header's text and a neighbour's text. */
  const beside = { own: [], neighbourControls: [box(10, 110, 30, 130)], foreign: [box(610, 110, 650, 120)], neighbours: [box(810, 110, 850, 120)] };
  expect(chooseSpendPlacement([onControl, onHeader], beside)!.kind).toBe("d");
  expect(chooseSpendPlacement([onControl, onNeighbourText], beside)!.kind).toBe("e");
  expect(chooseSpendPlacement([onChrome, onControl], { own: [], chrome: [box(410, 110, 450, 120)], neighbourControls: [box(10, 110, 30, 130)] })!.kind).toBe("a");
});

test("a place over a tab or the card's own button loses to one over several header buttons", () => {
  const at = (kind: string, left: number): ReturnType<typeof spendCandidates>[number] => ({ kind, left, top: 0, width: 100, height: 50, maxWidth: 100 });
  const header = at("header", 200);
  const tab = at("tab", 0);
  const text = { own: [], controls: [box(10, 10, 40, 30)], headerControls: [box(210, 10, 240, 30), box(250, 10, 280, 30)] };
  expect(chooseSpendPlacement([header, tab], text)!.kind).toBe("header");
  expect(chooseSpendPlacement([tab, header], text)!.kind).toBe("header");
  /* Among places covering only header buttons the fewer wins, and header buttons rank before the chrome's text. */
  const one = at("one", 400);
  const withOne = { ...text, controls: [], headerControls: [...text.headerControls, box(410, 10, 440, 30)] };
  expect(chooseSpendPlacement([header, one], withOne)!.kind).toBe("one");
  const onChrome = at("chrome", 600);
  expect(chooseSpendPlacement([one, onChrome], { own: [], headerControls: [box(410, 10, 440, 30)], chrome: [box(610, 10, 650, 20)] })!.kind).toBe("chrome");
});

test("the compact arrangement is chosen when the stacked one cannot avoid the controls, and never otherwise", () => {
  /* A seat that ends at 300 leaves 592 px, so the stacked bubble (190 tall) fits; rows of controls at 440, 560 and 708 leave gaps of 92, 120 and 156 px
     under and between them, so every stacked place covers a row and the compact one (115 tall) fits in the 120. */
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 300);
  const cardBox = box(570, 520, 1010, 800);
  const where = { viewport, card: cardBox, anchor: box(930, 566, 1000, 580), bounds: board, avoid: [seat], compactable: true };
  const found = spendCandidates(where, arranged);
  expect(found.some((c) => !c.kind.endsWith(COMPACT_SUFFIX))).toBe(true);
  const rows = [box(248, 440, 1432, 468), box(248, 560, 1432, 588), box(248, 708, 1432, 736)];
  const frame = { card: cardBox, area: box(248, 300, 1432, 892) };
  const picked = chooseSpendPlacement(found, { own: [], controls: rows, keepOut: [seat], anchor: where.anchor }, frame)!;
  expect(picked.kind.endsWith(COMPACT_SUFFIX)).toBe(true);
  for (const row of rows) expect(overlapArea(inside(picked), row)).toBe(0);
  expect(overlapArea(inside(picked), seat)).toBe(0);
  /* No stacked place avoids all three rows. */
  expect(found.filter((c) => !c.kind.endsWith(COMPACT_SUFFIX)).every((c) => rows.some((row) => overlapArea(inside(c), row) > 0))).toBe(true);
  /* With only the middle row to avoid the stacked arrangement is kept: a tie goes to it. */
  const one = chooseSpendPlacement(found, { own: [], controls: [rows[1]!], keepOut: [seat], anchor: where.anchor }, frame)!;
  expect(one.kind.endsWith(COMPACT_SUFFIX)).toBe(false);
  expect(overlapArea(inside(one), rows[1]!)).toBe(0);
});

test("a place is found in a gap between two controls only a few pixels wider than the bubble", () => {
  const board = box(248, 0, 1440, 900);
  const cardBox = box(570, 300, 1010, 560);
  const where = { viewport, card: cardBox, anchor: box(930, 346, 1000, 358), bounds: board };
  const found = spendCandidates(where, arranged);
  /* Controls stand over the card's top, beside the card and under the marks, leaving one 480 px gap along the top. */
  const controls = [box(600, 200, 680, 230), box(1160, 200, 1240, 230), box(575, 300, 1010, 340), box(1011, 300, 1100, 560), box(480, 300, 569, 560), box(575, 345, 1010, 560)];
  const picked = chooseSpendPlacement(found, { own: [], controls }, { card: cardBox, area: board })!;
  for (const control of controls) expect(overlapArea(inside(picked), control)).toBe(0);
});

test("when the place above and the place below are both clean, the place above wins", () => {
  const board = box(248, 0, 1440, 900);
  const cardBox = box(570, 300, 1010, 560);
  const where = { viewport, card: cardBox, anchor: box(930, 346, 1000, 358), bounds: board };
  const found = spendCandidates(where, arranged);
  const named = (kind: string) => found.find((c) => c.kind === kind)!;
  expect(found.findIndex((c) => c.kind === "above")).toBeLessThan(found.findIndex((c) => c.kind === "below"));
  /* Only the five first-choice places are clean: over and both sides are covered. */
  const covered = [named("over"), named("right"), named("left")].map(inside);
  const text = { own: [], controls: covered };
  const picked = chooseSpendPlacement(found.filter((c) => ["over", "right", "left", "below", "above"].includes(c.kind)), text)!;
  expect(picked.kind).toBe("above");
});

test("a place chosen once is found again by its name after the card moves and the places clamp onto one another", () => {
  const board = box(248, 0, 1440, 900);
  const seat = box(317, 60, 1357, 500);
  const at = (shift: number) => {
    const cardBox = box(570, 760 + shift, 880, 920 + shift);
    return spendCandidates({ viewport, card: cardBox, anchor: box(800, 860 + shift, 870, 872 + shift), bounds: board, avoid: [seat], compactable: true }, arranged);
  };
  const first = at(0);
  for (const shift of [8, 20]) {
    const moved = at(shift);
    const names = new Set(kinds(moved));
    /* Every name offered before is offered after, so a scroll never falls back to the first place. */
    expect(kinds(first).filter((name) => !names.has(name))).toEqual([]);
  }
  /* A place that clamps onto an earlier one is still offered under its own name; the chooser scores the box once. */
  const moved = at(20);
  const keys = moved.map((c) => `${Math.round(c.left)}:${Math.round(c.top)}:${Math.round(c.width)}:${Math.round(c.height)}`);
  expect(new Set(keys).size).toBeLessThan(keys.length);
  const text = { own: [], controls: [box(570, 780, 880, 800)], keepOut: [seat], anchor: box(800, 880, 870, 892) };
  const picked = chooseSpendPlacement(moved, text)!;
  expect(moved.some((c) => c.kind === picked.kind)).toBe(true);
});

const place = (kind: string, left: number, top: number, width = 300, height = 100): SpendCandidate => ({ kind, left, top, width, height, maxWidth: width });

test("a place far from the marks loses to a near one that costs only a neighbour's controls", () => {
  const marks = box(930, 228, 1000, 244);
  const near = place("near", 930, 252);
  const far = place("far", 930, 600);
  /* The near place covers a neighbouring card's button; the far one covers nothing. */
  const text = { own: [], anchor: marks, neighbourControls: [box(940, 260, 980, 290)], neighbours: [box(900, 255, 1010, 300)] };
  expect(distanceFrom(box(930, 252, 1230, 352), marks)).toBeLessThan(NEAR_MARKS_PX);
  expect(distanceFrom(box(930, 600, 1230, 700), marks)).toBeGreaterThan(NEAR_MARKS_PX);
  expect(chooseSpendPlacement([far, near], text)!.kind).toBe("near");
  /* A place that covers a control the card owns still loses to the far one: nearness ranks after everything that must stay clear. */
  expect(chooseSpendPlacement([far, near], { ...text, controls: [box(940, 260, 980, 290)] })!.kind).toBe("far");
  expect(chooseSpendPlacement([near, far], { ...text, headerControls: [box(940, 260, 980, 290)] })!.kind).toBe("far");
});

test("a ranked place says whether it covers anything that must stay clear", () => {
  const marks = box(930, 228, 1000, 244);
  const clean = place("clean", 100, 600);
  const dirty = place("dirty", 930, 252);
  const text = { own: [], anchor: marks, controls: [box(940, 260, 980, 290)] };
  const best = rankSpendPlacement([dirty], text)!;
  expect(coversNothingForbidden(best.score)).toBe(false);
  expect(coversNothingForbidden(rankSpendPlacement([dirty, clean], text)!.score)).toBe(true);
  expect(rankSpendPlacement([], text)).toBeNull();
  /* The tab row's text and the seat count too. */
  expect(coversNothingForbidden(rankSpendPlacement([dirty], { own: [], anchor: marks, chrome: [box(940, 260, 980, 290)] })!.score)).toBe(false);
  expect(coversNothingForbidden(rankSpendPlacement([dirty], { own: [], anchor: marks, keepOut: [box(0, 250, 2000, 400)] })!.score)).toBe(false);
});

test("a ranking stopped by its clock and resumed chooses what one uninterrupted ranking does, ties across a stop included", () => {
  const at = (kind: string, left: number, top: number): SpendCandidate => ({ kind, left, top, width: 100, height: 50, maxWidth: 100 });
  /* A hundred places, each covering one neighbour's line; the first clean one stands at 70, and a second clean one ties with it at 90. */
  const candidates = Array.from({ length: 100 }, (_, index) => at(`p${index}`, 120 * index, 100));
  const neighbours = candidates.filter((_, index) => index !== 70 && index !== 90).map((c) => box(c.left + 5, c.top + 5, c.left + 10, c.top + 10));
  const text = { own: [], neighbours };
  const whole = rankSpendPlacement(candidates, text)!;
  expect(whole.candidate.kind).toBe("p70");
  const ranker = spendRanker(candidates, text);
  let slices = 1;
  /* A clock already past: each run scores one batch and stops. */
  while (!ranker.run(-Infinity)) slices += 1;
  expect(slices).toBeGreaterThan(2);
  expect(ranker.best()).toEqual(whole);
  /* With no clock it runs to the end at once. */
  const once = spendRanker(candidates, text);
  expect(once.run()).toBe(true);
  expect(once.best()).toEqual(whole);
});

test("scroll offsets run from the smallest, the way that moves the card up first", () => {
  expect(scrollOffsets(48, 16, 32)).toEqual([16, -16, 32, -32, 48]);
  expect(scrollOffsets()[0]).toBe(32);
  expect(Math.max(...scrollOffsets())).toBeGreaterThanOrEqual(400);
});

/* The lowest card at 1440×900 as the board draws it in Ukrainian: 416 px between the last tab and the column's actions
   button, 113 px between the seat and the card's own buttons; a provider's row wraps once the bubble is narrower than 402. */
const corridor = (actionsLeft = 995) => {
  const cardBox = box(569, 837, 1013, 1117);
  const seat = box(317, 57, 1357, 732);
  const where = { viewport, card: cardBox, anchor: box(882, 884, 1000, 900), bounds: box(248, 48, 1425, 900), avoid: [seat], compactable: true };
  const size = (w: number, compact = false) => (compact ? { width: Math.min(w, 467), height: w >= 467 ? 94 : w >= 402 ? 110 : 126 } : { width: w, height: 154 });
  const controls = [box(264, 744, 334, 772), box(336, 744, 418, 772), box(420, 744, 507, 772), box(509, 744, 579, 772),
    box(578, 845, 602, 873), box(918, 846, 946, 874), box(948, 846, 976, 874), box(978, 846, 1006, 874)];
  const headerControls = [box(467, 797, 495, 825), box(503, 797, 531, 825), box(actionsLeft, 797, actionsLeft + 28, 825), box(1251, 797, 1279, 825)];
  const text = { own: [], ownTitle: [box(606, 850, 814, 868)], ownState: [box(595, 884, 675, 900)], controls, headerControls, anchor: where.anchor, keepOut: [seat] };
  const frame = { card: cardBox, area: clearOf(box(248, 48, 1425, 892), where.anchor, [seat]) };
  return { where, size, text, frame, obstacles: [...text.ownTitle, ...text.ownState, ...controls, ...headerControls] };
};

test("a gap a few pixels narrower than an offered width takes the compact bubble at the gap's own width", () => {
  const { where, size, text, frame, obstacles } = corridor();
  const found = spendCandidates(where, size);
  expect(coversNothingForbidden(rankSpendPlacement(found, text, frame)!.score)).toBe(false);
  const gaps = spendGaps(found, obstacles, frame);
  expect(gaps).toContainEqual({ left: 10, width: 416 });
  const { candidate, score } = rankSpendPlacement(spendCandidates({ ...where, gaps }, size), text, frame)!;
  expect(coversNothingForbidden(score)).toBe(true);
  expect(inside(candidate)).toEqual({ left: 579, top: 732, right: 995, bottom: 842 });
  expect(candidate.maxWidth).toBe(416);
  /* The place is held from the card, so a moved card finds the same place by its name. */
  const moved = { ...where, card: box(569, 817, 1013, 1097), anchor: box(882, 864, 1000, 880), avoid: [box(317, 37, 1357, 712)], gaps };
  expect(spendCandidates(moved, size).find((c) => c.kind === candidate.kind)).toMatchObject({ left: 579, top: 712, width: 416 });
});

test("a gap too narrow for the compact rows offers no place", () => {
  const { where, size, obstacles, frame } = corridor(930);
  expect(spendGaps(spendCandidates(where, size), obstacles, frame)).toEqual([]);
});
