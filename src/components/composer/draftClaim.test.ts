import { expect, test } from "bun:test";

import { claimDraft, commonStart, draftWithoutClaim, noteDraftEdit } from "./draftClaim";

test("a claim holds through text added after the sent words", () => {
  const claim = claimDraft("a", "ship it ", "ship it ");
  noteDraftEdit("a", "ship it ", "ship it now", 8);
  noteDraftEdit("a", "ship it now", "ship it", 7);
  expect(draftWithoutClaim(claim, "ship it")).toBe("");
});

test("a claim ends for good with the first edit that reached into the sent words", () => {
  for (const edits of [[["ship it", "ship", 7]], [["ship it", "s", 0], ["s", "ship it today", 1]], [["ship it", "ship it today", 0]], [["ship it", "ship it today", null]]] as const) {
    const claim = claimDraft("a", "ship it", "ship it");
    for (const [before, after, from] of edits) noteDraftEdit("a", before, after, from);
    expect(draftWithoutClaim(claim, "ship it today")).toBe("ship it today");
  }
});

test("another conversation's edits and an unchanged draft end nothing", () => {
  const claim = claimDraft("a", "ship it", "ship it");
  noteDraftEdit("b", "ship it", "", null);
  noteDraftEdit("a", "ship it", "ship it", null);
  expect(draftWithoutClaim(claim, "ship it\n\nand rest")).toBe("and rest");
  /* Once taken it takes nothing more. */
  expect(draftWithoutClaim(claim, "ship it again")).toBe("ship it again");
});

test("words the draft never held are claimed from nothing, and the oldest claims go first", () => {
  expect(claimDraft("a", "other", "ship it").held).toBe(false);
  const first = claimDraft("a", "x", "x");
  for (let index = 0; index < 64; index += 1) claimDraft("a", "x", "x");
  expect(first.held).toBe(false);
});

test("commonStart is where two texts part", () => {
  expect([commonStart("abc", "abd"), commonStart("ab", "abc"), commonStart("", "a")]).toEqual([2, 2, 0]);
});
