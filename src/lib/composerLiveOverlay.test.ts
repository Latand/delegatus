import { expect, test } from "bun:test";

import { composeLiveField, draftFromLiveField } from "./composerLiveOverlay";

test("the field shows the draft with a separator before the unfinished words; without words it is the draft", () => {
  expect(composeLiveField("Typed first.", "Привіт")).toBe("Typed first. Привіт");
  expect(composeLiveField("Typed first.  ", "Привіт")).toBe("Typed first.  Привіт");
  expect(composeLiveField("", "Привіт")).toBe("Привіт");
  expect(composeLiveField("Typed  ", "")).toBe("Typed  ");
});

test("an edit in front of the unfinished words becomes the draft without them or the separating space", () => {
  expect(draftFromLiveField("Typed first, edited. Привіт", "Привіт")).toBe("Typed first, edited.");
  // The separator removed by the edit: the draft is what stands before the words.
  expect(draftFromLiveField("Typed first.Привіт", "Привіт")).toBe("Typed first.");
  // Typed in front of words shown alone.
  expect(draftFromLiveField("xПривіт", "Привіт")).toBe("x");
  // Every round trip through the field returns the draft it showed, including any whitespace.
  for (const draft of ["", "a", "Typed first.", "Привіт", "a a", "a  ", "a\n\n", "a\n  "]) {
    expect(draftFromLiveField(composeLiveField(draft, "Привіт"), "Привіт", draft)).toBe(draft);
  }
});

test("an edit that changes, cuts or follows the unfinished words is refused", () => {
  expect(draftFromLiveField("Typed first. Прив", "Привіт")).toBeNull();
  expect(draftFromLiveField("Typed first. Привіт!", "Привіт")).toBeNull();
  expect(draftFromLiveField("Typed first. Пр ивіт", "Привіт")).toBeNull();
  expect(draftFromLiveField("", "Привіт")).toBeNull();
});

test("with no unfinished words every value is the draft", () => {
  expect(draftFromLiveField("anything at all ", "")).toBe("anything at all ");
  expect(draftFromLiveField("", "")).toBe("");
});
