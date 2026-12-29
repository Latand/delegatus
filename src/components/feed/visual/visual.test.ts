import { describe, expect, test } from "bun:test";

import { DIAGRAM_LIMITS } from "@/diagram-frame/protocol";
import { translate } from "@/lib/i18n";
import { appendRuntimeLiveTurnDelta, completeRuntimeLiveTurnItem, runtimeLiveTurnItems, type RuntimeLiveTurn } from "@/lib/runtime/liveTurn";

import { advanceMdStream, createMdStream, mdBlocks, sortedRowOrder } from "../markdown";
import { CHART_LIMITS, layoutChart, niceTicks, parseChart, SCATTER_MERGE_PX, SCATTER_RADIUS, type ChartFormat } from "./chartModel";
import { COMPONENTS_PER_MESSAGE, componentSpans, withoutComponentSpans } from "@/lib/visual/componentSpans";
import { estimateDiagramSize } from "./diagramEstimate";
import { cachedDiagram, clearDiagramCacheForTests, DIAGRAM_CACHE, diagramCacheSize, diagramInputRefusal, outgrown, rememberDiagram } from "./diagramHost";
import { drawingRoom, openingLeft, readBoxes, shownScale } from "./diagramView";
import { checkDiagramSvg, withDiagramGround } from "./diagramSvg";
import { comparison } from "./cards";
import { axisTitle, splitTitle } from "./Chart";
import { HIDDEN_SIZE, HUGE_NODES, REPEATED_NAMES } from "./evidence/repeatedNames";
import { drawnBlocks, replayTranscript, sourceCauses, type Drawn } from "./replayHarness";
import { parseCompare, parseMetrics, parseTimeline } from "@/lib/visual/schemas";
import { readVisualCall } from "@/lib/visual/tool";

const chart = (extra: Record<string, unknown> = {}) => JSON.stringify({ type: "line", title: "Cost", x: ["a", "b", "c"], series: [{ name: "One", data: [1, 2, 3] }], ...extra });
const fence = (lang: string, body: string) => "```" + lang + "\n" + body + "\n```";
const format: ChartFormat = { axis: String, category: (label) => label };

describe("componentSpans", () => {
  test("finds a closed fence whose info string is exactly a registered language", () => {
    const text = `Intro\n${fence("chart", chart())}\nOutro`;
    const spans = componentSpans(text);
    expect(spans).toHaveLength(1);
    expect(spans[0]).toMatchObject({ lang: "chart", body: chart(), line: 1 });
    expect(text.slice(spans[0]!.start, spans[0]!.end)).toBe(fence("chart", chart()));
    expect(withoutComponentSpans(text)).toBe("Intro\n\nOutro");
  });

  test("an interrupted fence, another language and an info string with more words are no span", () => {
    expect(componentSpans("```chart\n" + chart())).toEqual([]);
    expect(componentSpans(fence("json", chart()))).toEqual([]);
    expect(componentSpans(fence("chart title", chart()))).toEqual([]);
    expect(componentSpans(fence("Chart", chart()))).toEqual([]);
  });

  test("a fence that closes on the unit's last line without a newline is a span", () => {
    expect(componentSpans("```mermaid\nflowchart TD\n  A --> B\n```")).toHaveLength(1);
  });

  test("a unit the review parser recognises has no span", () => {
    expect(componentSpans(`${fence("chart", chart())}\n\nVERDICT: APPROVE`)).toEqual([]);
    expect(componentSpans(`${fence("chart", chart())}\n\nThe reviewer would APPROVE of this chart.`)).toHaveLength(1);
  });

  test("at most twelve components per message; further blocks stay raw", () => {
    const text = Array.from({ length: 14 }, () => fence("chart", chart())).join("\n\n");
    expect(componentSpans(text)).toHaveLength(COMPONENTS_PER_MESSAGE);
    const drawn = drawnBlocks(mdBlocks(text, 0, { components: true }));
    expect(drawn.filter((block) => block.kind === "component")).toHaveLength(12);
    expect(drawn.filter((block) => block.kind === "code")).toHaveLength(2);
  });

  test("the registry is opt-in: without it a chart fence is a code block", () => {
    const text = fence("chart", chart());
    expect(drawnBlocks(mdBlocks(text))).toEqual([{ kind: "code", code: chart() }]);
    expect(drawnBlocks(mdBlocks(text, 0, { components: true }))).toEqual([{ kind: "component", lang: "chart", code: chart() }]);
  });
});

describe("the streaming machine arrives at what the settled pass draws", () => {
  const text = [
    "Report.", "", fence("chart", chart()), "", "| Lane | Rounds |", "|---|---|", "| a | 2 |", "| b | 1 |", "",
    fence("mermaid", "flowchart TD\n  A --> B"), "", fence("ts", "const a = 1;"), "", "Done.",
  ].join("\n");

  test("at every prefix the live blocks are a prefix of the settled ones, and no component precedes its closing fence", () => {
    const settled = drawnBlocks(mdBlocks(text, 0, { components: true }));
    const stream = createMdStream();
    for (let end = 1; end <= text.length; end++) {
      const prefix = text.slice(0, end);
      const live = drawnBlocks(advanceMdStream(stream, prefix, true, { components: true }));
      const closed: Drawn[] = live.filter((block) => block.kind !== "open");
      expect(closed).toEqual(settled.slice(0, closed.length));
      expect(closed.filter((block) => block.kind === "component").length).toBe(componentSpans(prefix).length);
    }
    expect(drawnBlocks(advanceMdStream(stream, text, false, { components: true }))).toEqual(settled);
  });
});

describe("a registered block that is not drawn says why", () => {
  const both = (text: string, components = true) => {
    const settled = sourceCauses(mdBlocks(text, 0, { components }));
    /* The same text through the streaming machine, in pieces, then completed. */
    const stream = createMdStream();
    for (let end = 7; end < text.length; end += 7) advanceMdStream(stream, text.slice(0, end), true, { components });
    expect(sourceCauses(advanceMdStream(stream, text, false, { components }))).toEqual(settled);
    return settled;
  };

  test("a block its message ended before closing was cut off, on both passes", () => {
    expect(both("Here it is.\n\n```chart\n" + chart())).toEqual([{ lang: "chart", cause: "cut-off" }]);
    expect(both("```mermaid\nflowchart TD\n  A --> B")).toEqual([{ lang: "mermaid", cause: "cut-off" }]);
  });

  test("a block past the cap is one too many, and a cut-off block past the cap was cut off", () => {
    const thirteen = Array.from({ length: 13 }, () => fence("chart", chart())).join("\n\n");
    expect(both(thirteen)).toEqual([{ lang: "chart", cause: "too-many" }]);
    expect(both(thirteen.slice(0, -4))).toEqual([{ lang: "chart", cause: "cut-off" }]);
  });

  test("a closed block within the cap is a component: its own validation names any failure later", () => {
    expect(both(fence("chart", "{not json"))).toEqual([]);
    expect(drawnBlocks(mdBlocks(fence("chart", "{not json"), 0, { components: true }))).toEqual([{ kind: "component", lang: "chart", code: "{not json" }]);
  });

  test("where the registry is off, and inside a review, a registered fence is plain code with no words", () => {
    expect(both("```chart\n" + chart(), false)).toEqual([]);
    expect(both(fence("chart", chart()), false)).toEqual([]);
    const review = `${Array.from({ length: 13 }, () => fence("chart", chart())).join("\n\n")}\n\nVERDICT: APPROVE`;
    expect(sourceCauses(mdBlocks(review, 0, { components: true }))).toEqual([]);
    expect(drawnBlocks(mdBlocks(review, 0, { components: true })).every((block) => block.kind === "code")).toBe(true);
  });
});

describe("parseChart", () => {
  test("accepts the documented shapes", () => {
    expect(parseChart(chart()).ok).toBe(true);
    expect(parseChart(JSON.stringify({ type: "scatter", series: [{ name: "A", data: [[1, 2], [3, 4]] }] })).ok).toBe(true);
  });

  test.each([
    ["nine series", chart({ series: Array.from({ length: 9 }, (_, i) => ({ name: `s${i}`, data: [1, 2, 3] })) })],
    ["a 121-character label", chart({ title: "x".repeat(CHART_LIMITS.stringChars + 1) })],
    ["a number past the magnitude bound", chart({ series: [{ name: "One", data: [1, 2, 1e16] }] })],
    ["1e308", chart({ series: [{ name: "One", data: [-1e308, 0, 1e308] }] })],
    ["series of another length than x", chart({ series: [{ name: "One", data: [1, 2] }] })],
    ["a string where a number belongs", chart({ series: [{ name: "One", data: [1, "2", 3] }] })],
    ["an unknown type", chart({ type: "pie" })],
    ["text that is no JSON", "{type: line}"],
    ["NaN", '{"type":"line","x":["a"],"series":[{"name":"One","data":[NaN]}]}'],
    ["a block over 16 KiB", chart({ title: "ok", note: "x".repeat(CHART_LIMITS.sourceBytes) })],
  ])("refuses %s", (_name, source) => {
    expect(parseChart(source).ok).toBe(false);
  });

  test("refuses more than 2,000 points in one chart", () => {
    const x = Array.from({ length: 400 }, (_, i) => String(i));
    const series = Array.from({ length: 6 }, (_, s) => ({ name: `s${s}`, data: x.map((_, i) => i) }));
    expect(parseChart(JSON.stringify({ type: "line", x, series })).ok).toBe(false);
    expect(parseChart(JSON.stringify({ type: "line", x, series: series.slice(0, 5) })).ok).toBe(true);
  });

  test("markup, prototype keys and bidirectional controls stay data", () => {
    const parsed = parseChart('{"type":"bar","title":"<img src=x onerror=alert(1)>‮","__proto__":{"polluted":true},"constructor":1,"x":["a"],"series":[{"name":"<b>","data":[1]}]}');
    expect(parsed.ok).toBe(true);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
    if (parsed.ok) expect(Object.keys(parsed.chart).sort()).toEqual(["series", "title", "type", "x"]);
  });
});

describe("the cards: timeline, key metrics, comparison", () => {
  test("accept the documented shapes", () => {
    expect(parseTimeline(JSON.stringify({ title: "Deploy", events: [{ at: "2026-11-30T10:02:00Z", label: "Build", state: "done" }, { at: "10:09", label: "Smoke", state: "running", note: "n" }] }))).not.toBeNull();
    expect(parseMetrics(JSON.stringify({ items: [{ label: "Cost", value: 41.2, unit: "$", delta: -3, deltaUnit: "$", against: "vs yesterday", better: "down" }] }))).not.toBeNull();
    expect(parseCompare(JSON.stringify({ rows: ["Cost"], options: [{ name: "A", values: ["1"] }, { name: "B", recommended: true, values: ["2"] }] }))).not.toBeNull();
  });

  test.each([
    ["a timeline with no event", () => parseTimeline(JSON.stringify({ events: [] }))],
    ["a timeline state off the list", () => parseTimeline(JSON.stringify({ events: [{ at: "1", label: "x", state: "lost" }] }))],
    ["seven metrics", () => parseMetrics(JSON.stringify({ items: Array.from({ length: 7 }, (_, i) => ({ label: `m${i}`, value: i })) }))],
    ["a metric past the magnitude bound", () => parseMetrics(JSON.stringify({ items: [{ label: "m", value: 1e16 }] }))],
    ["a comparison of one option", () => parseCompare(JSON.stringify({ rows: ["a"], options: [{ name: "A", values: ["1"] }] }))],
    ["an option with a value missing", () => parseCompare(JSON.stringify({ rows: ["a", "b"], options: [{ name: "A", values: ["1"] }, { name: "B", values: ["1", "2"] }] }))],
    ["a card over 16 KiB", () => parseTimeline(JSON.stringify({ events: [{ at: "1", label: "x", note: "y".repeat(100) }], pad: "z".repeat(CHART_LIMITS.sourceBytes) }))],
    ["text that is no JSON", () => parseMetrics("{items: []}")],
  ])("refuse %s", (_name, parse) => {
    expect(parse()).toBeNull();
  });
});

describe("an answer of prose and compact blocks after a reload", () => {
  const line = (text: string) => JSON.stringify({ type: "assistant", uuid: "a-1", timestamp: "2026-11-30T16:40:00.000Z", message: { role: "assistant", id: "msg_1", content: [{ type: "text", text }] } });
  const compact = (i: number) => fence("chart", JSON.stringify({ type: "line", title: `Lane${i}`, x: Array.from({ length: 150 }, (_, d) => `2026-${String(1 + (d % 12)).padStart(2, "0")}-${String(1 + (d % 28)).padStart(2, "0")}`), series: [{ name: "Done", data: Array.from({ length: 150 }, (_, d) => (d * 7 + i) % 113) }, { name: "Failed", data: Array.from({ length: 150 }, (_, d) => (d * 3 + i) % 57) }] }));

  test("a 20.5k answer keeps its components: the blob test measures the text without them", () => {
    const prose = "The lanes this week, one chart per lane, with what each one shows.\n";
    let text = prose;
    for (let i = 0; i < 12; i++) text += `${compact(i)}\n${prose}`;
    expect(text.length).toBeGreaterThanOrEqual(20_500);
    /* As a whole the answer reads as a blob: compact JSON has no whitespace. */
    expect((text.match(/\s/g)?.length ?? 0) / text.length).toBeLessThan(0.02);
    const rows = replayTranscript([line(text)], "claude");
    expect(rows.map((row) => row.kind)).toEqual(["prose"]);
    expect(rows[0]!.drawn.filter((block) => block.kind === "component").length).toBe(12);
  });

  test("an answer whose own text is a blob stays a chip", () => {
    const text = `${compact(1)}\n${"x".repeat(21_000)}`;
    expect(replayTranscript([line(text)], "claude").map((row) => row.kind)).toEqual(["blob"]);
  });
});

describe("axis titles", () => {
  test("a unit the label already names is not written twice, so a narrow axis keeps it", () => {
    /* What real Codex turns wrote on 2026-12-01: the label names the unit, and the unit repeats it. */
    expect(axisTitle("Lane duration in hours", "hours")).toBe("Lane duration in hours");
    expect(axisTitle("Тривалість, год", "год")).toBe("Тривалість, год");
    expect(axisTitle("Review rounds", "rounds")).toBe("Review rounds");
    expect(axisTitle("Раунди рев'ю", "раунди")).toBe("Раунди рев'ю");
    /* A unit that only appears inside another word is still written. */
    expect(axisTitle("Throughput", "h")).toBe("Throughput, h");
    expect(axisTitle("Lane duration", "h")).toBe("Lane duration, h");
    expect(axisTitle(undefined, "год")).toBe("год");
    /* A currency rides on every tick, in its sign or its code. */
    expect(axisTitle("Cost", "$")).toBe("Cost");
    expect(axisTitle("Cost", "USD")).toBe("Cost");
    expect(axisTitle(undefined, undefined)).toBeNull();
  });

  test("a title longer than its axis breaks at the space nearest its middle", () => {
    expect(splitTitle("Lane duration in hours")).toEqual(["Lane duration", "in hours"]);
    expect(splitTitle("Тривалість лінії, год")).toEqual(["Тривалість", "лінії, год"]);
    expect(splitTitle("Тривалість")).toBeNull();
  });
});

describe("chart geometry", () => {
  const finite = (layout: ReturnType<typeof layoutChart>) => {
    const numbers: number[] = [];
    JSON.stringify(layout, (_key, value) => { if (typeof value === "number") numbers.push(value); return value; });
    return numbers.length > 0 && numbers.every(Number.isFinite);
  };
  const draw = (source: string) => {
    const parsed = parseChart(source);
    if (!parsed.ok) throw new Error(`refused: ${parsed.reason}`);
    return layoutChart(parsed.chart, { width: 350, height: 220 }, new Set(), format);
  };

  test.each([
    ["all values equal", chart({ series: [{ name: "One", data: [5, 5, 5] }] })],
    ["one point", JSON.stringify({ type: "bar", x: ["a"], series: [{ name: "One", data: [7] }] })],
    ["all zero", chart({ series: [{ name: "One", data: [0, 0, 0] }] })],
    ["a subnormal value", chart({ series: [{ name: "One", data: [5e-324, 0, 5e-324] }] })],
    ["eight stacked series at 1e15", JSON.stringify({ type: "bar", stacked: true, x: ["a", "b"], series: Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, data: [1e15, 1e15] })) })],
    ["eight stacked series at -1e15", JSON.stringify({ type: "area", stacked: true, x: ["a", "b"], series: Array.from({ length: 8 }, (_, i) => ({ name: `s${i}`, data: [-1e15, -1e15] })) })],
    ["a scatter of one point", JSON.stringify({ type: "scatter", series: [{ name: "A", data: [[3, 3]] }] })],
  ])("%s draws with every coordinate finite", (_name, source) => {
    const layout = draw(source);
    expect(layout).not.toBeNull();
    expect(finite(layout)).toBe(true);
  });

  test("a stacked extent comes from totals, positive and negative apart", () => {
    const layout = draw(JSON.stringify({ type: "bar", stacked: true, x: ["a"], series: [{ name: "up", data: [6] }, { name: "more", data: [5] }, { name: "down", data: [-4] }] }));
    if (layout?.kind !== "categorical") throw new Error("expected a categorical layout");
    const [top, bottom] = [layout.yTicks.at(-1)!, layout.yTicks[0]!];
    expect(Number(top.text)).toBeGreaterThanOrEqual(11);
    expect(Number(bottom.text)).toBeLessThanOrEqual(-4);
  });

  test("ticks are round and cover the data", () => {
    expect(niceTicks(0, 61.8)).toEqual([0, 20, 40, 60, 80]);
    expect(niceTicks(5, 5).length).toBeGreaterThan(1);
  });
});

describe("chart axes and marks", () => {
  const days = Array.from({ length: 10 }, (_, i) => `2026-11-${21 + i}`);
  const dated: ChartFormat = { axis: String, category: (label) => `${Number(label.slice(8))} лист.`, brief: (label, previous) => (label.slice(0, 7) === previous.slice(0, 7) ? String(Number(label.slice(8))) : null) };
  const bars = (width: number, by: ChartFormat) => {
    const parsed = parseChart(JSON.stringify({ type: "bar", x: days, series: [{ name: "Merged", data: [6, 4, 0, 7, 9, 5, 8, 3, 6, 7] }] }));
    if (!parsed.ok) throw new Error(parsed.reason);
    const layout = layoutChart(parsed.chart, { width, height: 220 }, new Set(), by);
    if (layout?.kind !== "categorical") throw new Error("no layout");
    return layout;
  };

  test("a day of a month the axis has named is its number, so a narrow plot still names the zero day", () => {
    const narrow = bars(306, dated).xTicks.map((tick) => tick.text);
    expect(narrow[0]).toBe("21 лист.");
    expect(narrow).toContain("23");
    /* Without the short form the same plot names every third day and skips it. */
    expect(bars(306, { axis: String, category: dated.category }).xTicks.map((tick) => tick.text)).toEqual(["21 лист.", "24 лист.", "27 лист."]);
  });

  test("no two category labels touch, at any width", () => {
    for (let width = 160; width <= 760; width += 20) {
      const ticks = bars(width, dated).xTicks;
      for (let i = 1; i < ticks.length; i++) {
        expect(ticks[i]!.at - ticks[i]!.text.length * 3.2).toBeGreaterThanOrEqual(ticks[i - 1]!.at + ticks[i - 1]!.text.length * 3.2 + 6);
      }
    }
  });

  test("an axis title takes room from the plot on its own side", () => {
    const parsed = parseChart(JSON.stringify({ type: "scatter", series: [{ name: "A", data: [[1, 2], [3, 4]] }] }));
    if (!parsed.ok) throw new Error(parsed.reason);
    const plain = layoutChart(parsed.chart, { width: 300, height: 220 }, new Set(), format)!;
    const titled = layoutChart(parsed.chart, { width: 300, height: 220, xTitle: true, yTitle: true }, new Set(), format)!;
    expect(titled.plot.left).toBe(plain.plot.left + 16);
    expect(titled.plot.bottom).toBe(plain.plot.bottom - 16);
  });

  const scatter = (series: { name: string; data: number[][] }[], box = { width: 300, height: 220 }) => {
    const parsed = parseChart(JSON.stringify({ type: "scatter", series }));
    if (!parsed.ok) throw new Error(parsed.reason);
    const layout = layoutChart(parsed.chart, box, new Set(), format);
    if (layout?.kind !== "scatter") throw new Error("no layout");
    /* The same marks on every layout, none touching another. */
    expect(layoutChart(parsed.chart, box, new Set(), format)).toEqual(layout);
    for (const [i, a] of layout.marks.entries()) for (const b of layout.marks.slice(i + 1)) expect(Math.hypot(a.x - b.x, a.y - b.y)).toBeGreaterThanOrEqual(SCATTER_MERGE_PX);
    return layout;
  };

  test("scatter points drawn on top of each other are one mark with their count and value range", () => {
    const { marks } = scatter([{ name: "A", data: [[1, 2.1], [1, 2.4], [1, 2.1], [2, 4.3], [2, 4.3], [2, 4.3], [4, 8.9]] }, { name: "B", data: [[2, 8.7]] }]);
    expect(marks.map((mark) => [mark.count, mark.parts])).toEqual([
      [3, [{ series: 0, count: 3, vx: 1, vxMax: 1, vy: 2.1, vyMax: 2.4 }]],
      [3, [{ series: 0, count: 3, vx: 2, vxMax: 2, vy: 4.3, vyMax: 4.3 }]],
      [1, [{ series: 0, count: 1, vx: 4, vxMax: 4, vy: 8.9, vyMax: 8.9 }]],
      [1, [{ series: 1, count: 1, vx: 2, vxMax: 2, vy: 8.7, vyMax: 8.7 }]],
    ]);
  });

  test("points of two series on one place are one mark that names both", () => {
    const { marks } = scatter([{ name: "A", data: [[1, 2], [1, 2], [3, 9]] }, { name: "B", data: [[1, 2]] }]);
    expect(marks.map((mark) => mark.parts.map((part) => [part.series, part.count]))).toEqual([[[0, 2], [1, 1]], [[0, 1]]]);
  });

  test("every mark stands at its own value, and a count beside its own dot", () => {
    const run = (x: number, ys: number[]) => ys.map((y) => [x, y]);
    /* A phone's short plot, two groups close together at one round. */
    for (const box of [{ width: 340, height: 170 }, { width: 250, height: 150 }]) {
      const layout = scatter([{ name: "UI", data: [...run(1, [2.1, 2.4, 3.2]), ...run(2, [4, 5]), ...run(3, [7, 7])] }, { name: "Runtime", data: [...run(1, [6.8, 7.2]), ...run(2, [11, 11.4]), ...run(5, [23, 23])] }], box);
      for (const mark of layout.marks) {
        const tick = layout.xTicks.find((entry) => entry.text === String(mark.parts[0]!.vx));
        if (tick) expect(mark.x).toBe(tick.at);
        if (mark.count === 1) { expect(mark.label).toBeNull(); continue; }
        const away = (other: { x: number; y: number }) => Math.hypot(mark.label!.x - other.x, mark.label!.y - other.y);
        expect(away(mark)).toBeLessThan(SCATTER_RADIUS + 14);
        for (const other of layout.marks) if (other !== mark) expect(away(other)).toBeGreaterThan(SCATTER_RADIUS + 2);
      }
      expect(layout.marks.filter((mark) => mark.label).length).toBeGreaterThan(4);
    }
  });

  test("on a taller plot the same points that were one mark stay apart", () => {
    expect(scatter([{ name: "A", data: [[1, 2.1], [1, 2.4]] }], { width: 300, height: 2000 }).marks.map((mark) => mark.count)).toEqual([1, 1]);
  });
});

describe("table sorting", () => {
  const body = [["`b-lane`", "review", "2026-11-30 09:15", "2", "$11.84"], ["`a-lane`", "build", "2026-11-28 07:50", "10", "$2.18"], ["`c-lane`", "fix", "2026-11-29 21:03", "3", "$27.40"]];
  const lanes = (order: number[]) => order.map((index) => body[index]![0]);

  test("text, number and date columns each sort by their own kind, and whole rows move", () => {
    expect(lanes(sortedRowOrder(body, 0, "asc", "en"))).toEqual(["`a-lane`", "`b-lane`", "`c-lane`"]);
    /* 10 sorts after 3 as a number, before it as text. */
    expect(lanes(sortedRowOrder(body, 3, "asc", "en"))).toEqual(["`b-lane`", "`c-lane`", "`a-lane`"]);
    expect(lanes(sortedRowOrder(body, 2, "desc", "en"))).toEqual(["`b-lane`", "`c-lane`", "`a-lane`"]);
    expect(lanes(sortedRowOrder(body, 4, "asc", "en"))).toEqual(["`a-lane`", "`b-lane`", "`c-lane`"]);
  });
});

describe("diagram limits and the SVG allow-list", () => {
  test("the host refuses a source over 4 KiB or 50 lines before anything is sent", () => {
    expect(diagramInputRefusal("flowchart TD\n  A --> B")).toBeNull();
    expect(diagramInputRefusal(`flowchart TD\n${"  A --> B\n".repeat(50)}`)).toBe("source_lines");
    expect(diagramInputRefusal(`flowchart TD\n  A[${"x".repeat(DIAGRAM_LIMITS.sourceBytes)}]`)).toBe("source_bytes");
  });

  test.each(REPEATED_NAMES.map(({ name, source }) => [name, source] as const))("text whose YAML repeats a value by name never reaches the renderer: %s", (_, source) => {
    expect(source.length).toBeLessThan(500);
    expect(diagramInputRefusal(source)).toBe("source_names");
  });

  test.each(HUGE_NODES.map(({ name, source }) => [name, source] as const))("a node that asks for a huge size never reaches the renderer: %s", (_, source) => {
    expect(diagramInputRefusal(source)).toBe("node_size");
    expect(readVisualCall({ kind: "mermaid", data: source })).toMatchObject({ ok: false, error: expect.stringContaining("w or h") });
  });

  test("a node's size is refused however YAML writes it, and one within the limit is drawn", () => {
    const icon = (settings: string) => `flowchart TD\nA --> B@{ icon: "x:y", ${settings} }`;
    for (const settings of [
      "h: 1001", "h: 1e6", "h: 0xFFFFFF", "h: 1_000_000", "h: 100.0e5", "h: +100000", "h: .inf", "h: 40px", '"h":1000000', "'w': '1000000'", 'h: "100\\\n0000"',
      "h: !!int 1000000", "h:\n  1000000", "\n  icon: x:y\n  h: 1000000\n", 'label: "}", h: 1000000', "h%%{init: {}}%%: 1000000", "w: 40, h: 1000000",
    ]) expect([settings, diagramInputRefusal(icon(settings))]).toEqual([settings, "node_size"]);
    for (const settings of ["h: 48", "w: 1000, h: 60.5", '"h": "80"', "\n  w: 40\n  h: 40\n"]) expect([settings, diagramInputRefusal(icon(settings))]).toEqual([settings, null]);
    expect(diagramInputRefusal('flowchart TD\n  A["w: 5000 px"] --> B')).toBeNull();
    /* The frame reads this one once it is parsed. */
    expect(diagramInputRefusal(HIDDEN_SIZE.source)).toBeNull();
  });

  test("a title, a node's own settings and the signs of YAML names elsewhere are drawn", () => {
    for (const source of [
      "---\ntitle: Orders & *refunds*\nconfig:\n  theme: dark\n---\nflowchart TD\n  A --> B",
      "flowchart TD\n  A@{ shape: rounded, label: \"Save *now*\" } --> B & C",
      "flowchart TD\n  A[\"&copy; *shop*\"] --> B",
    ]) expect(diagramInputRefusal(source)).toBeNull();
  });

  const svg = (inner: string, attributes = "") => `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="80" viewBox="0 0 120 80" ${attributes}><title>Lane schema</title>${inner}</svg>`;

  test("accepts the shapes Mermaid emits and reads the size and the title", () => {
    const checked = checkDiagramSvg(svg('<style>#d .node rect{fill:#fff;}</style><defs><marker id="m"><path d="M0,0L1,1"/></marker></defs><g class="node"><rect x="1" y="1" width="10" height="10"/><text><tspan>Build</tspan></text></g><path d="M0,0L5,5" marker-end="url(#m)"/>'));
    expect(checked).toMatchObject({ ok: true, width: 120, height: 80, title: "Lane schema" });
  });

  test("the cache of drawn diagrams keeps at most 64 entries and 8 MiB, least recently used first out", () => {
    const drawn = (svg: string) => ({ state: "drawn" as const, svg, width: 10, height: 10, title: "", type: "flowchart-v2", cached: false, boxes: [], room: 400, refitted: false });
    clearDiagramCacheForTests();
    for (let i = 0; i < DIAGRAM_CACHE.entries; i++) rememberDiagram("light", `source ${i}`, drawn("<svg/>"));
    expect(diagramCacheSize().entries).toBe(DIAGRAM_CACHE.entries);
    /* Reading the oldest entry makes it the newest: the next one in is paid for by the second oldest. */
    expect(cachedDiagram("light", "source 0")).toMatchObject({ cached: true });
    rememberDiagram("light", "one more", drawn("<svg/>"));
    expect(diagramCacheSize().entries).toBe(DIAGRAM_CACHE.entries);
    expect(cachedDiagram("light", "source 0")).not.toBeNull();
    expect(cachedDiagram("light", "source 1")).toBeNull();
    /* The same source in another theme is another drawing. */
    expect(cachedDiagram("dark", "source 0")).toBeNull();
    /* Three drawings of 3 MiB do not fit 8 MiB: the oldest of them leaves, with everything older. */
    clearDiagramCacheForTests();
    rememberDiagram("light", "small", drawn("<svg/>"));
    for (const name of ["a", "b", "c"]) rememberDiagram("light", name, drawn("x".repeat(3 * 1024 * 1024)));
    expect(diagramCacheSize().bytes).toBeLessThanOrEqual(DIAGRAM_CACHE.bytes);
    expect(["small", "a", "b", "c"].map((name) => cachedDiagram("light", name) !== null)).toEqual([false, false, true, true]);
    /* Replacing an entry does not count its bytes twice. */
    rememberDiagram("light", "c", drawn("x".repeat(3 * 1024 * 1024)));
    expect(diagramCacheSize()).toEqual({ entries: 2, bytes: 6 * 1024 * 1024 });
    clearDiagramCacheForTests();
  });

  test("a drawing is shown whole while its words stay at 11 px, and is laid out again only for a room that changes what fits", () => {
    expect(shownScale(300, 400)).toEqual({ scale: 1, fits: true });
    expect(shownScale(drawingRoom(300), 300).fits).toBe(true);
    expect(shownScale(drawingRoom(300) + 2, 300)).toEqual({ scale: 11 / 13, fits: false });
    const drawn = { state: "drawn" as const, svg: "", width: 380, height: 10, title: "", type: "", cached: false, boxes: [], room: 400, refitted: false };
    /* A splitter's few px only scale it; a pane it no longer fits asks again; a wider one does so only for a drawing that was squeezed. */
    expect([392, 384, 370, 900].map((room) => outgrown(drawn, room))).toEqual([false, false, true, false]);
    expect(outgrown({ ...drawn, refitted: true }, 900)).toBe(true);
  });

  test("a drawing wider than its view opens at its top, on whole boxes", () => {
    type Boxes = [number, number, number, number][];
    /* The first box is at the right; most boxes are in a row far below at the left. */
    const boxes: Boxes = [[500, 0, 90, 20], [10, 200, 90, 20], [110, 200, 90, 20], [210, 200, 90, 20]];
    const whole = (from: Boxes, left: number, view: number, soft: number) => from.filter(([x, , wide]) => x >= left + (left ? soft : 0) && x + wide <= left + view);
    const left = openingLeft(boxes, 620, 320, 20);
    expect(whole(boxes, left, 320, 20)).toEqual([boxes[0]!]);
    expect(left).toBeGreaterThanOrEqual(260);
    /* A box cut at the left goes out of the view when the view may pass the drawing's end by that much. */
    const beside: Boxes = [[500, 0, 90, 20], [250, 200, 90, 20]];
    expect(openingLeft(beside, 620, 320, 20)).toBeLessThanOrEqual(300);
    const past = openingLeft(beside, 620, 320, 20, 40);
    expect(past).toBeGreaterThanOrEqual(320);
    expect(past).toBeLessThanOrEqual(340);
    /* With nothing to choose between, it opens at its start; so does one that fits. */
    expect(openingLeft([], 620, 320, 20, 40)).toBe(0);
    expect(openingLeft(boxes, 620, 700, 20, 40)).toBe(0);
  });

  test("the boxes of a reply are held to numbers inside the drawing", () => {
    expect(readBoxes([[1, 2, 3, 4], [1, 2, 3], ["1", 2, 3, 4], [0, 0, NaN, 4], [90, 0, 30, 4], [1, 2, -3, 4]], 100, 50)).toEqual([[1, 2, 3, 4]]);
    expect(readBoxes("no list", 100, 50)).toEqual([]);
  });

  test("the ground is one host-written element right after the root tag, in the drawing's own box", () => {
    const source = '<svg xmlns="http://www.w3.org/2000/svg" width="712" height="445" viewBox="-50 -10 712 445" class="a>b"><title>t</title><g/></svg>';
    const checked = checkDiagramSvg(source);
    if (!checked.ok) throw new Error(checked.reason);
    const grounded = withDiagramGround(checked, "#fffdf9");
    expect(grounded).toBe(source.replace("<title>", '<rect x="-50" y="-10" width="712" height="445" fill="#fffdf9"/><title>'));
    expect(checkDiagramSvg(grounded).ok).toBe(true);
    /* Only a colour the host computed is written: anything else leaves the drawing as it was. */
    expect(withDiagramGround(checked, 'red"/><script>')).toBe(source);
    expect(withDiagramGround(checked, "url(#x)")).toBe(source);
  });

  test("a diagram's size is estimated from its text, the same for the same structure in any language", () => {
    const lane = (words: string[]) => ["flowchart TD", "  accTitle: t", `  B[${words[0]}] --> R{${words[1]}}`, `  R -- ${words[2]} --> M[${words[3]}]`, `  R -- ${words[4]} --> F[${words[5]}]`, "  F --> R", "  M --> D[x]"].join("\n");
    const en = estimateDiagramSize(lane(["Build", "Review", "pass", "Merge", "findings", "Fix"]));
    expect(en).toEqual(estimateDiagramSize(lane(["Збірка", "Рев'ю", "схвалено", "Злиття", "зауваження", "Виправлення"])));
    /* Four ranks (B, R, M, D), three gaps and one decision; the loop back from the fix adds no rank. Two nodes share the fullest rank. */
    expect(en).toEqual({ width: 2 * 170, height: 20 + 4 * 40 + 3 * 40 + 88 });
    const states = (a: string, b: string) => `stateDiagram-v2\n  [*] --> ${a}\n  ${a} --> ${b}: go\n  ${b} --> ${a}: back\n  ${b} --> [*]`;
    expect(estimateDiagramSize(states("Queued", "Running")).height).toBe(20 + 4 * 32 + 3 * 53);
    expect(estimateDiagramSize(states("Черга", "Працює"))).toEqual(estimateDiagramSize(states("Queued", "Running")));
    const sequence = "sequenceDiagram\n  participant A\n  participant B\n  A->>B: one\n  loop\n    B-->>A: two\n  end\n  Note over A,B: n";
    expect(estimateDiagramSize(sequence)).toEqual({ width: 2 * 148 + 76, height: 80 + 2 * 44 + 44 + 22 });
    /* A longer conversation is taller and a third participant makes it wider, declared or not. */
    expect(estimateDiagramSize(`${sequence}\n  A->>B: three`).height).toBeGreaterThan(estimateDiagramSize(sequence).height);
    expect(estimateDiagramSize(`${sequence}\n  B->>C: three`).width).toBe(3 * 148 + 76);
    /* A graph laid out sideways trades the two measures. */
    expect(estimateDiagramSize("flowchart LR\n  A --> B\n  B --> C")).toEqual({ width: 40 + 3 * 170, height: 120 });
    /* In a room it is too wide for, the closer layout the renderer tries is what is expected, turned from the top down when it runs sideways. */
    const long = `flowchart LR\n${Array.from({ length: 8 }, (_, i) => `  n${i} --> n${i + 1}`).join("\n")}`;
    expect(estimateDiagramSize(long, 9999)).toEqual(estimateDiagramSize(long));
    expect(estimateDiagramSize(long, 360).width).toBeLessThan(200);
    expect(estimateDiagramSize(long, 360).height).toBeGreaterThan(estimateDiagramSize(long).height * 2);
    /* No text makes it smaller than a row or taller than the cap. */
    expect(estimateDiagramSize("flowchart TD").height).toBe(120);
    expect(estimateDiagramSize(`flowchart TD\n${Array.from({ length: 40 }, (_, i) => `  n${i} --> n${i + 1}`).join("\n")}`).height).toBe(900);
  });

  test.each([
    ["a script element", svg("<script>alert(1)</script>")],
    ["foreignObject", svg('<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">x</div></foreignObject>')],
    ["a link", svg('<a href="https://example.com/x"><text>go</text></a>')],
    ["an image", svg('<image href="https://example.com/x.png"/>')],
    ["a use with an external reference", svg('<use href="https://example.com/x.svg#a"/>')],
    ["an event attribute", svg('<rect width="1" height="1" onclick="alert(1)"/>')],
    ["an animation element", svg('<animate attributeName="x" to="1"/>')],
    ["@import in a style", svg("<style>@import url(https://example.com/x.css);</style>")],
    ["@font-face in a style", svg("<style>@font-face{font-family:x;src:url(https://example.com/x.woff)}</style>")],
    ["a foreign url() in a style", svg("<style>.a{fill:url(https://example.com/x.svg#g)}</style>")],
    ["a foreign url() in an attribute", svg('<rect width="1" height="1" fill="url(https://example.com/x.svg#g)"/>')],
    ["a javascript: address", svg('<rect width="1" height="1" style="background:url(javascript:alert(1))"/>')],
    ["HTML-serialised output", '<svg width="1" height="1"><br></svg>'],
    ["a doctype", '<!DOCTYPE svg [<!ENTITY x "y">]><svg width="1" height="1"/>'],
    ["a reply over 1 MiB", svg(`<desc>${"x".repeat(DIAGRAM_LIMITS.svgBytes)}</desc>`)],
  ])("refuses %s", (_name, source) => {
    expect(checkDiagramSvg(source).ok).toBe(false);
  });
});

describe("text parts in the live turn", () => {
  const rows = (live: RuntimeLiveTurn | null) => runtimeLiveTurnItems(live).map((item) => `${item.partKey ?? "-"}|${item.phase}|${item.text}`);

  test("a fragment joins only the streaming row of its own part", () => {
    let live = appendRuntimeLiveTurnDelta(null, "turn", "one ", null, "msg:0");
    live = appendRuntimeLiveTurnDelta(live, "turn", "two ", null, "msg:0");
    live = appendRuntimeLiveTurnDelta(live, "turn", "next", null, "msg:1");
    expect(rows(live)).toEqual(["msg:0|streaming|one two ", "msg:1|streaming|next"]);
    /* A tail the host held back for the first part arrives after the second began, and still lands in the first. */
    live = appendRuntimeLiveTurnDelta(live, "turn", "tail", null, "msg:0");
    expect(rows(live)).toEqual(["msg:0|streaming|one two tail", "msg:1|streaming|next"]);
  });

  test("a keyless fragment never joins a keyed row, and a keyed one never joins a keyless row", () => {
    let live = appendRuntimeLiveTurnDelta(null, "turn", "keyed", null, "msg:0");
    live = appendRuntimeLiveTurnDelta(live, "turn", "old host", null, null);
    live = appendRuntimeLiveTurnDelta(live, "turn", " more", null, null);
    live = appendRuntimeLiveTurnDelta(live, "turn", "again", null, "msg:1");
    expect(rows(live)).toEqual(["msg:0|streaming|keyed", "-|streaming|old host more", "msg:1|streaming|again"]);
  });

  test("a Claude record settles the oldest row its message is still streaming, and a late tail for a settled part is dropped", () => {
    let live = appendRuntimeLiveTurnDelta(null, "turn", "first par", null, "msg:0");
    live = appendRuntimeLiveTurnDelta(live, "turn", "second par", null, "msg:1");
    const record = (text: string, uuid: string) => ({ type: "assistant", uuid, message: { id: "msg", role: "assistant", content: [{ type: "text", text }] } });
    live = completeRuntimeLiveTurnItem(live, "turn", record("first part", "u1"), null);
    expect(rows(live)).toEqual(["msg:0|awaiting-echo|first part", "msg:1|streaming|second par"]);
    live = appendRuntimeLiveTurnDelta(live, "turn", "t", null, "msg:0");
    expect(rows(live)).toEqual(["msg:0|awaiting-echo|first part", "msg:1|streaming|second par"]);
    live = completeRuntimeLiveTurnItem(live, "turn", record("second part", "u2"), null);
    expect(rows(live)).toEqual(["msg:0|awaiting-echo|first part", "msg:1|awaiting-echo|second part"]);
    /* The same record replayed changes nothing. */
    expect(rows(completeRuntimeLiveTurnItem(live, "turn", record("second part", "u2"), null))).toEqual(rows(live));
  });

  test("a Codex agent message settles the row its deltas named by item id", () => {
    let live = appendRuntimeLiveTurnDelta(null, "turn", "ans", null, "item-1");
    live = appendRuntimeLiveTurnDelta(live, "turn", "nex", null, "item-2");
    live = completeRuntimeLiveTurnItem(live, "turn", { type: "agentMessage", id: "item-2", text: "next" }, null);
    expect(rows(live)).toEqual(["item-1|streaming|ans", "item-2|awaiting-echo|next"]);
  });

  test("a completed record with two text parts projects one row per part", () => {
    const live = completeRuntimeLiveTurnItem(null, "turn", { type: "assistant", uuid: "u", message: { id: "msg", role: "assistant", content: [{ type: "text", text: "```chart" }, { type: "text", text: "```" }] } }, null);
    expect(runtimeLiveTurnItems(live).map((item) => item.text)).toEqual(["```chart", "```"]);
    expect(runtimeLiveTurnItems(live).every((item) => Boolean(item.partKey))).toBe(true);
  });
});

test("what a metric is measured against holds in whichever form its name was given", () => {
  const says = (locale: "en" | "uk", against: string) => comparison(against, (key, values) => translate(locale, key, values));
  expect(["Last deploy", "yesterday", "vs last week", "SLA"].map((against) => says("en", against))).toEqual(["vs last deploy", "vs yesterday", "vs last week", "vs SLA"]);
  /* In Ukrainian the words stand as written, in whichever case they came. */
  const uk = ["минуле розгортання", "початку розгортання", "вчора", "проти плану"];
  expect(uk.map((against) => says("uk", against))).toEqual(uk);
});
