import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { summarizeTool } from "./tools";
import { callEvent, createItemsSession } from "./items";
import type { CallItem } from "./items/types";
import { RawLineProvider } from "./rawLine";
import { CallDetailView } from "./timeline/CallDetail";
import { Timeline } from "./timeline/Timeline";
import { credentialSentinel, mcpArgumentCases, mcpArgumentLine } from "./__fixtures__/mcpRedaction";

for (const engine of ["codex", "claude"] as const) {
  for (const [index, args] of mcpArgumentCases.entries()) {
    test(`${engine} MCP summary and chips remove complete credentials, case ${index}`, () => {
      const summary = summarizeTool("mcp__catalog__lookup", args, engine);
      expect(JSON.stringify(summary)).not.toContain(credentialSentinel);
      expect(JSON.stringify(summary)).toContain("release notes");
      expect(JSON.stringify(summary)).toContain("[redacted]");
    });
    for (const typed of engine === "codex" ? [false, true] : [false]) {
      test(`${engine} ${typed ? "typed" : "call"} MCP parser, row and opened detail redact case ${index}`, () => {
        const line = mcpArgumentLine(engine, args, "redaction", typed);
        const session = createItemsSession({ engine, fmt: engine, cwd: null, showSvc: false, lineFilter: "" });
        const call = session.read([line], 0, { running: false }).items.find((item): item is CallItem => item.kind === "call")!;
        expect(call).toBeDefined();
        /* The opened detail reads the whole input from the transcript line. */
        const detail = renderToStaticMarkup(<RawLineProvider value={() => line}><CallDetailView item={call} /></RawLineProvider>);
        expect(detail).not.toContain(credentialSentinel);
        expect(detail).toContain("release notes");
        const row = renderToStaticMarkup(<Timeline entries={[{ key: "one", anchorKey: null, item: callEvent(call)! }]} />);
        expect(row).toContain("data-call=");
        expect(row).not.toContain(credentialSentinel);
        expect(JSON.stringify([call, callEvent(call)])).not.toContain(credentialSentinel);
      });
    }
  }
}

test("MCP chip sanitization bounds deep, wide, cyclic and oversized arguments", () => {
  let deep: Record<string, unknown> = { [["author", "ization"].join("")]: credentialSentinel };
  for (let depth = 0; depth < 100; depth++) deep = { next: deep };
  const cycle: Record<string, unknown> = {}; cycle.next = cycle;
  let reads = 0;
  const branch = Object.fromEntries(Array.from({ length: 80 }, (_, i) => [i, i]));
  Object.defineProperty(branch, "0", { enumerable: true, get() { reads++; return "public value"; } });
  const wide = Array.from({ length: 40 }, () => Array.from({ length: 40 }, () => branch));
  for (const value of [deep, cycle, wide, `Bearer ${credentialSentinel}${"x".repeat(100_000)}`]) {
    const summary = summarizeTool("mcp__catalog__lookup", { query: "release notes", options: value }, "codex");
    expect(JSON.stringify(summary)).not.toContain(credentialSentinel);
    expect(summary.chips.every(chip => chip.value.length <= 120)).toBe(true);
  }
  expect(reads).toBeGreaterThan(0);
  expect(reads).toBeLessThan(10);
});

test("nested public MCP arguments remain readable and original inputs are unchanged", () => {
  const args = mcpArgumentCases[1];
  const before = JSON.stringify(args);
  const summary = summarizeTool("mcp__catalog__lookup", args, "codex");
  expect(JSON.stringify(summary)).toContain("application/json");
  expect(JSON.stringify(args)).toBe(before);
  expect(JSON.stringify(summarizeTool("mcp__catalog__lookup", mcpArgumentCases[2], "claude"))).toContain("compact");
});
