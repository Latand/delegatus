import { expect, test } from "bun:test";
import { translate, type Locale } from "@/lib/i18n";
import type { PanelRule } from "@/lib/memory/rolePanel";
import { ruleWords, wordDiff } from "./ruleWords";

const told = (before: string, next: string) => wordDiff(before, next).map(({ kind, words }) => kind === "same" ? words : kind === "in" ? `[+${words}]` : `[-${words}]`).join("");

test.each(["en", "uk"] as Locale[])("an older rule never says a shorter time than a younger one, in %s", locale => {
  const words = ruleWords((key, params) => translate(locale, key, params), locale), now = new Date();
  const units = { days: 1, weeks: 7, months: 30, years: 365 };
  const lengths = new Map(Object.entries(units).flatMap(([unit, days]) => Array.from({ length: 40 }, (_, index) =>
    [translate(locale, "rulesWindow.state.inUse", { age: translate(locale, `rulesWindow.age.${unit as keyof typeof units}`, { count: index + 1 }) }), days * (index + 1)] as const)));
  let longest = 0;
  for (let days = 1; days <= 2000; days++) {
    const createdAt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - days, 12).toISOString();
    const said = words.state({ createdAt } as PanelRule, "9999", true).words, length = lengths.get(said) ?? NaN;
    expect({ days, said, shorter: !(length >= longest) }).toEqual({ days, said, shorter: false });
    longest = length;
  }
});

test("the changed words are marked and the rest is not", () => {
  expect(told("Clear the cache before tests.", "Clear the build cache before tests.")).toBe("Clear the [+build ]cache before tests.");
  expect(told("Same words.", "Same words.")).toBe("Same words.");
  expect(told("Кеш чистять перед перевіркою.", "Кеш чистять перед випуском.")).toBe("Кеш чистять перед [-перевіркою][+випуском].");
});

test("a sentence that grew keeps its last word unmarked, and changes that nearly touch read as one", () => {
  expect(told("Keep the log.", "Keep the log, and its date.")).toBe("Keep the log[+, and its date].");
  expect(told("one a two", "six a ten")).toBe("[-one a two][+six a ten]");
});

test("both wordings can be read back from the marks", () => {
  const before = "Delete the cache. Ordinary tests may keep it.", next = "Delete the cache and start from an empty folder; ordinary tests skip this.";
  const parts = wordDiff(before, next);
  expect(parts.filter(part => part.kind !== "in").map(part => part.words).join("")).toBe(before);
  expect(parts.filter(part => part.kind !== "out").map(part => part.words).join("")).toBe(next);
});
