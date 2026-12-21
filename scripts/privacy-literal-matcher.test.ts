import { expect, spyOn, test } from "bun:test";
import { compilePrivacyLiterals } from "./privacy-literal-matcher";

test("compiled literals match the previous substring search on generated UTF-16 inputs", () => {
  const fragments = ["a", "ab", "aba", "b", "💡", "\ud800", "\udc00", "\0", "é", "e\u0301", "[", "\\"];
  const pairs = fragments.flatMap(left => fragments.map(right => left + right));
  const sources = [...pairs, ...pairs.flatMap(pair => fragments.map(suffix => "prefix " + pair + suffix))];
  const dictionaries = [
    [], [""], ["a"], ["", "tail"], ["ab", "aba", "aba", "ababa"], pairs,
    ...fragments.map(fragment => pairs.filter(value => value.startsWith(fragment))),
    ...fragments.map(fragment => pairs.map(value => "shared prefix" + fragment + value)),
  ];
  for (const values of dictionaries) {
    const matches = compilePrivacyLiterals(values);
    for (const text of [...sources, ...values.flatMap(value => [value, value.slice(1), "before" + value + "after"])]) {
      expect(matches(text)).toBe(values.some(value => text.includes(value)));
    }
  }
});

test("shared literal prefixes bound substring probes per source position", () => {
  const values = Array.from({ length: 8192 }, (_, index) => "fixture-" + index.toString(36).padStart(4, "0"));
  const matches = compilePrivacyLiterals(values);
  const sources = Array.from({ length: 100 }, (_, index) => "fixture-missing-" + index);
  const slices = spyOn(String.prototype, "slice");
  const searches = spyOn(String.prototype, "includes");
  let operations: number;
  try {
    expect(sources.some(text => matches(text))).toBe(false);
    operations = slices.mock.calls.length + searches.mock.calls.length;
  } finally {
    slices.mockRestore();
    searches.mockRestore();
  }
  expect(operations).toBeLessThan(32 * sources.reduce((sum, text) => sum + text.length, 0));
  expect(matches("prefix " + values.at(-1))).toBe(true);
});

test("an exempted range hides only the occurrences that lie inside it, whatever the size of the policy", () => {
  // The filler takes the policy past the native searches into the buckets.
  const filler = Array.from({ length: 16 }, (_, index) => "filler-" + index);
  const text = "owner name 4242 and tail";
  const exempt = (start: number, end: number) => start >= 0 && end <= "owner name".length;
  for (const extra of [[], filler]) {
    expect(compilePrivacyLiterals(["owner name", ...extra])(text, exempt)).toBe(false);
    expect(compilePrivacyLiterals(["owner name", ...extra])(text)).toBe(true);
    // The longer literal shares its beginning with an exempted one.
    expect(compilePrivacyLiterals(["owner name", "owner name 4242", ...extra])(text, exempt)).toBe(true);
    // A later occurrence of the same literal is outside the range.
    expect(compilePrivacyLiterals(["owner name", ...extra])(text + " owner name", exempt)).toBe(true);
    expect(compilePrivacyLiterals(["tail", ...extra])(text, exempt)).toBe(true);
  }
});
