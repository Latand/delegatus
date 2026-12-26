import { describe, expect, test } from "bun:test";

import type { RuntimeEvent } from "@/lib/runtime/engineHost";

import { parseChart } from "./chartModel";
import { pieces, replayLive, replayTranscript, type LiveStep } from "./replayHarness";

/*
 * The live-to-reload acceptance cases of the visual components
 * (docs/investigations/intelligent-ui.md, section 3, cases 6, 8 and 9), run
 * once per engine against that engine's own host parser. `record` streams the
 * given text parts as one hosted turn in the engine's native shape (Claude
 * content-block events with their indices and one assistant record per block;
 * Codex agent-message deltas with their item ids and the completed items) and
 * returns what the host recorded with the transcript lines of the same turn.
 */

export interface RecordedTurn {
  events: RuntimeEvent[];
  lines: string[];
}

/** Each part is a list of text deltas; `completed: false` on the last part leaves the turn's final record out. */
export type TurnRecorder = (parts: string[][]) => Promise<RecordedTurn>;

const CHART = JSON.stringify({
  type: "line", title: "Cost per day", unit: "$", x: ["2026-11-28", "2026-11-29", "2026-11-30"],
  series: [{ name: "Claude", data: [41.2, 38, 44.7] }, { name: "Codex", data: [18.9, 22.4, 20.1] }],
});
const FENCED = "```chart\n" + CHART + "\n```";
/* Inside the 120-character label limit with its prefix. */
const CITATION = "<oai-mem-citation><citation_entries>a:1</citation_entries><rollout_ids>b</rollout_ids></oai-mem-citation>";

const components = (step: LiveStep) => step.rows.flatMap((row) => row.drawn.filter((block) => block.kind === "component"));
const everDrew = (steps: LiveStep[]) => steps.some((step) => components(step).length > 0);

export function defineVisualReplayCases(engine: "claude" | "codex", record: TurnRecorder): void {
  const hostKey = `${engine}:replay`;

  describe(`visual components, live to reload (${engine})`, () => {
    test("a complete chart fence inside one text part: its own lines while open, the component once it closes, the same component at completion and after a rescan", async () => {
      const text = `Here is the cost.\n\n${FENCED}\n\nCodex is about half.`;
      const { events, lines } = await record([pieces(text)]);
      const steps = replayLive(events, undefined, hostKey);
      const streaming = steps.filter((step) => step.rows.at(-1)?.phase === "streaming");
      /* While the fence is open: one reserved box holding the block's own lines, and no component. */
      const open = streaming.filter((step) => step.rows[0]!.drawn.some((block) => block.kind === "open"));
      expect(open.length).toBeGreaterThan(3);
      for (const step of open) expect(components(step)).toEqual([]);
      /* The component is drawn before the turn ends. */
      const drawnWhileStreaming = streaming.filter((step) => components(step).length === 1);
      expect(drawnWhileStreaming.length).toBeGreaterThan(0);
      /* An open box never comes back once the fence closed. */
      const firstDrawn = steps.findIndex((step) => components(step).length === 1);
      for (const step of steps.slice(firstDrawn)) expect(step.rows.flatMap((row) => row.drawn).some((block) => block.kind === "open")).toBe(false);
      /* At completion: one row, one component, and the settled renderer agrees with the live one. */
      const last = steps.at(-1)!;
      expect(last.rows.map((row) => row.phase)).toEqual(["awaiting-echo"]);
      expect(last.rows[0]!.drawn).toEqual([{ kind: "component", lang: "chart", code: CHART }]);
      expect(last.rows[0]!.settled).toEqual(last.rows[0]!.drawn);
      /* After a rescan: the same component with the same validated props. */
      const rescan = replayTranscript(lines, engine).filter((row) => row.kind === "prose");
      expect(rescan.map((row) => row.drawn)).toEqual([[{ kind: "component", lang: "chart", code: CHART }]]);
      const live = parseChart((last.rows[0]!.drawn[0] as { code: string }).code);
      const settled = parseChart((rescan[0]!.drawn[0] as { code: string }).code);
      expect(live.ok).toBe(true);
      expect(settled).toEqual(live);
    });

    test("an interrupted block (valid body, no closing fence, message complete) is copyable source at completion and after a rescan", async () => {
      const text = `Here is the cost.\n\n\`\`\`chart\n${CHART}`;
      const { events, lines } = await record([pieces(text)]);
      const steps = replayLive(events, undefined, hostKey);
      expect(everDrew(steps)).toBe(false);
      const last = steps.at(-1)!;
      expect(last.rows[0]!.phase).toBe("awaiting-echo");
      expect(last.rows[0]!.drawn).toEqual([{ kind: "code", code: CHART }]);
      expect(last.rows[0]!.settled).toEqual([{ kind: "code", code: CHART }]);
      expect(replayTranscript(lines, engine).filter((row) => row.kind === "prose").map((row) => row.drawn)).toEqual([[{ kind: "code", code: CHART }]]);
    });

    test("a closing fence without its newline draws", async () => {
      const text = `Here is the cost.\n\n${FENCED}`;
      const { events, lines } = await record([pieces(text)]);
      const steps = replayLive(events, undefined, hostKey);
      const lastStreaming = steps.filter((step) => step.rows.at(-1)?.phase === "streaming").at(-1)!;
      expect(lastStreaming.rows[0]!.text.endsWith("```")).toBe(true);
      expect(components(lastStreaming)).toEqual([{ kind: "component", lang: "chart", code: CHART }]);
      expect(components(steps.at(-1)!)).toEqual([{ kind: "component", lang: "chart", code: CHART }]);
      expect(replayTranscript(lines, engine).filter((row) => row.kind === "prose").map((row) => row.drawn)).toEqual([[{ kind: "component", lang: "chart", code: CHART }]]);
    });

    test("a fence cut across two text parts is source text at every prefix, at completion and after a rescan", async () => {
      const cut = 61;
      const first = `Here is the cost.\n\n\`\`\`chart\n${CHART.slice(0, cut)}`;
      const second = `${CHART.slice(cut)}\n\`\`\`\n\nCodex is about half.`;
      const { events, lines } = await record([pieces(first), pieces(second)]);
      const steps = replayLive(events, undefined, hostKey);
      /* The live pass cuts where the transcript does: two rows, never one row holding a closed fence. */
      expect(everDrew(steps)).toBe(false);
      for (const step of steps) for (const row of step.rows) expect(row.text.includes(CHART)).toBe(false);
      const last = steps.at(-1)!;
      expect(last.rows.map((row) => row.phase)).toEqual(["awaiting-echo", "awaiting-echo"]);
      expect(last.rows.map((row) => row.text)).toEqual([first, second]);
      expect(last.rows.flatMap((row) => row.settled).some((block) => block.kind === "component")).toBe(false);
      const rescan = replayTranscript(lines, engine).filter((row) => row.kind === "prose");
      expect(rescan).toHaveLength(2);
      expect(rescan.flatMap((row) => row.drawn).some((block) => block.kind === "component")).toBe(false);
    });

    test("a citation-shaped literal inside a chart label leaves one component, live and after a rescan", async () => {
      const chart = JSON.stringify({ type: "bar", title: `Recall ${CITATION}`, x: ["a", "b"], series: [{ name: "Hits", data: [3, 5] }] });
      const text = `Memory use.\n\n\`\`\`chart\n${chart}\n\`\`\`\n\nDone.`;
      const { events, lines } = await record([pieces(text)]);
      const steps = replayLive(events, undefined, hostKey);
      expect(components(steps.at(-1)!)).toEqual([{ kind: "component", lang: "chart", code: chart }]);
      const rescan = replayTranscript(lines, engine);
      /* One prose row and no citation chip: the match began inside the component span. */
      expect(rescan.map((row) => row.kind)).toEqual(["prose"]);
      expect(rescan[0]!.drawn).toEqual([{ kind: "component", lang: "chart", code: chart }]);
      const parsed = parseChart(chart);
      expect(parsed.ok && parsed.chart.title).toBe(`Recall ${CITATION}`);
    });

    test("a part holding a chart and a review verdict line is a review card after a rescan, and the live component is withdrawn by item completion", async () => {
      const text = `${FENCED}\n\nVERDICT: REQUEST_CHANGES\n\n1. The cost chart leaves out Saturday.`;
      const { events, lines } = await record([pieces(text)]);
      const steps = replayLive(events, undefined, hostKey);
      /* The chart is drawn while the verdict line has not arrived yet. */
      expect(everDrew(steps)).toBe(true);
      const last = steps.at(-1)!;
      expect(last.rows[0]!.phase).toBe("awaiting-echo");
      expect(last.rows[0]!.drawn).toEqual([{ kind: "code", code: CHART }]);
      expect(last.rows[0]!.settled).toEqual([{ kind: "code", code: CHART }]);
      const rescan = replayTranscript(lines, engine);
      expect(rescan.map((row) => row.kind)).toEqual(["review"]);
    });

    test("a delta that names no text part draws nothing: the row shows text until its transcript row replaces it", async () => {
      const text = `Here is the cost.\n\n${FENCED}\n\nCodex is about half.`;
      const { events } = await record([pieces(text)]);
      const keyless = events.map((event) => (event.kind === "delta" ? { kind: event.kind, turnId: event.turnId, text: event.text, seq: event.seq } as RuntimeEvent : event));
      const steps = replayLive(keyless.filter((event) => event.kind === "delta"), undefined, hostKey);
      expect(steps.length).toBeGreaterThan(3);
      expect(everDrew(steps)).toBe(false);
      expect(steps.at(-1)!.rows[0]!.partKey).toBeNull();
    });
  });
}
