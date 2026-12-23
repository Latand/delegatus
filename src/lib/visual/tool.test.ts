import { describe, expect, test } from "bun:test";

import { DIAGRAM_LIMITS } from "@/diagram-frame/protocol";

import { parseChart, parseCompare, parseMetrics, parseTimeline } from "./schemas";
import { isShowVisual, readVisualCall, VISUAL_CALL_MAX, visualArgs, type VisualCall } from "./tool";

const chart = { type: "line", x: ["Mon", "Tue"], series: [{ name: "Orders", data: [3, 5] }] };
const shown = (args: unknown): VisualCall => {
  const read = readVisualCall(args);
  if (!read.ok) throw new Error(read.error);
  return read.visual;
};
const refused = (args: unknown): string => {
  const read = readVisualCall(args);
  if (read.ok) throw new Error("accepted");
  return read.error;
};

describe("an accepted call is the block an answer would hold", () => {
  test("each kind of data passes the parser its block is drawn by", () => {
    expect(parseChart(shown({ kind: "chart", data: chart }).source)).toMatchObject({ ok: true, chart });
    expect(parseTimeline(shown({ kind: "timeline", data: { events: [{ at: "09:00", label: "Open" }] } }).source)).toMatchObject({ events: [{ label: "Open" }] });
    expect(parseMetrics(shown({ kind: "metrics", data: { items: [{ label: "Orders", value: 12 }] } }).source)).toMatchObject({ items: [{ value: 12 }] });
    expect(parseCompare(shown({ kind: "compare", data: { rows: ["Price"], options: [{ name: "A", values: ["1"] }, { name: "B", values: ["2"] }] } }).source))
      .toMatchObject({ rows: ["Price"] });
  });

  test("the call's title is the figure's own", () => {
    expect(parseChart(shown({ kind: "chart", title: " Orders by day ", data: { ...chart, title: "Old" } }).source)).toMatchObject({ chart: { title: "Orders by day" } });
    expect(shown({ kind: "chart", data: { ...chart, title: "Kept" } }).title).toBe("Kept");
  });

  test("a table is pipe rows, and a bar or a new line stays in its cell", () => {
    expect(shown({ kind: "table", data: { columns: ["Step", "Cost"], rows: [["a | b", 3], ["two\nlines", ""]] } }).source)
      .toBe("| Step | Cost |\n|---|---|\n| a \\| b | 3 |\n| two lines |   |");
  });

  test("a diagram is its own text, and data may come as JSON text", () => {
    expect(shown({ kind: "mermaid", title: "Way", data: "\nflowchart TD\r\n  A --> B\n" })).toEqual({ kind: "mermaid", title: "Way", source: "flowchart TD\n  A --> B" });
    expect(shown({ kind: "chart", data: JSON.stringify(chart) })).toEqual(shown({ kind: "chart", data: chart }));
  });
});

test.each([
  [undefined, "kind: "],
  [{ kind: "pie", data: chart }, "kind: "],
  [{ kind: "chart", title: 5, data: chart }, "title: "],
  [{ kind: "chart", title: "x".repeat(121), data: chart }, "title: 121 characters"],
  [{ kind: "chart" }, "data: "],
  [{ kind: "chart", data: "not json" }, "data: "],
  [{ kind: "chart", data: { ...chart, type: "pie" } }, "data.type: "],
  [{ kind: "chart", data: { ...chart, series: [{ name: "Orders", data: [3, "5"] }] } }, "data.series[0].data[1]: "],
  [{ kind: "chart", data: { ...chart, series: [{ name: "Orders", data: [3] }] } }, "data.series[0].data has 1 values, x has 2"],
  [{ kind: "chart", data: { ...chart, series: [{ name: "Orders", data: [3, 1e300] }] } }, "data.series[0].data[1]: "],
  [{ kind: "timeline", data: { events: [{ at: "09:00", label: "Open", state: "late" }] } }, "data.events[0].state: "],
  [{ kind: "metrics", data: { items: [] } }, "data.items: "],
  [{ kind: "compare", data: { rows: ["a", "b"], options: [{ name: "A", values: ["1", "2"] }, { name: "B", values: ["1"] }] } }, "data.options[1].values has 1 values, rows has 2"],
  [{ kind: "table", data: { columns: ["a"], rows: [["1"], ["1", "2"]] } }, "data.rows[1] has 2 cells, columns has 1"],
  [{ kind: "table", data: { columns: ["a"], rows: [[true]] } }, "data.rows[0][0]: "],
  [{ kind: "mermaid", data: { a: 1 } }, "data: "],
  [{ kind: "mermaid", data: "gantt\n  title x" }, "data must begin with"],
  [{ kind: "mermaid", data: "flowchart TD\n```\n<script>" }, "data holds a ``` line"],
  [{ kind: "mermaid", data: "flowchart TD\nA@{\n  a: &a [x]\n  label: [*a, *a]\n}\nA --> B" }, "data repeats a YAML value by name"],
  [{ kind: "mermaid", data: ["flowchart TD", ...Array(DIAGRAM_LIMITS.sourceLines).fill("  A --> B")].join("\n") }, `data has ${DIAGRAM_LIMITS.sourceLines + 1} lines`],
] as const)("a refusal names the field that is wrong: %j", (args, start) => {
  const error = refused(args);
  expect(error).toStartWith(start);
  expect(error).not.toContain("\n");
});

/** A call whose JSON is exactly `size` characters, in the given letter. */
function callOfSize(size: number, letter: string) {
  const call = { kind: "timeline", title: "T", data: { events: Array.from({ length: 40 }, (_, at) => ({ at: String(at), label: "" })) } };
  let left = size - JSON.stringify(call).length;
  for (const event of call.data.events) { const take = Math.min(120, left); event.label = letter.repeat(take); left -= take; }
  if (left > 0) throw new Error("the fixture has no more room");
  return call;
}

test("the size limit counts the whole call, in characters of any script", () => {
  for (const letter of ["a", "ї"]) {
    expect(readVisualCall(callOfSize(VISUAL_CALL_MAX, letter)).ok).toBe(true);
    expect(refused(callOfSize(VISUAL_CALL_MAX + 1, letter))).toStartWith(`data: the call is ${VISUAL_CALL_MAX + 1} characters`);
  }
});

test("only this tool's arguments are kept whole, under any name an engine gives it", () => {
  for (const name of ["show_visual", "mcp__viewer__show_visual", "viewer.show_visual"]) expect(isShowVisual(name)).toBe(true);
  for (const name of ["show_visuals", "not_show_visual", "mcp__viewer__list_tasks", ""]) expect(isShowVisual(name)).toBe(false);
  const call = callOfSize(VISUAL_CALL_MAX, "ї");
  expect(visualArgs("mcp__viewer__show_visual", { ...call, extra: "dropped" })).toEqual(call);
  expect(visualArgs("mcp__viewer__show_visual", callOfSize(VISUAL_CALL_MAX + 1, "ї"))).toBeNull();
  expect(visualArgs("Bash", call)).toBeNull();
});
