import { expect, test } from "bun:test";

import type { Row } from "../items";
import { answerParts } from "./answers";

const answer = (key: string, turnMs: number | null = null) => ({ kind: "item", key, item: { kind: "answer", key, text: key, turnMs } }) as unknown as Row;
const other = (key: string, kind: string) => ({ kind: "item", key, item: { kind, key } }) as unknown as Row;

test("a figure shown between two parts of an answer belongs to it", () => {
  const parts = answerParts([answer("a"), other("f", "visual"), other("g", "visual"), answer("b", 9), answer("c")]);
  expect(parts.get("a")).toEqual({ continues: false, whole: "a\n\nb", wholeMs: 9, next: "visual" });
  expect([parts.get("f"), parts.get("g")]).toEqual([{ next: "visual" }, { next: "answer" }]);
  expect(parts.get("b")).toEqual({ continues: true });
  /* The turn ended with the second part. */
  expect(parts.has("c")).toBe(false);
});

test("anything else between them, or a break, starts another answer", () => {
  expect(answerParts([answer("a"), other("t", "thought"), answer("b")]).size).toBe(0);
  expect(answerParts([answer("a"), other("f", "visual"), answer("b")], (row) => row.key === "f").get("b")).toBeUndefined();
  expect(answerParts([answer("a"), other("f", "visual")]).get("a")).toEqual({ next: "visual" });
});
