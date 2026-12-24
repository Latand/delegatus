import { expect, test } from "bun:test";
import { wordDiff } from "./ruleWords";

const told = (before: string, next: string) => wordDiff(before, next).map(({ kind, words }) => kind === "same" ? words : kind === "in" ? `[+${words}]` : `[-${words}]`).join("");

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
