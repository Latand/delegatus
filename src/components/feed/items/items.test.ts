import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";

import { translate, type Locale, type TFunction } from "@/lib/i18n";
import { projectEngineHostEvent } from "@/lib/runtime/engineHostEvents";
import { projectRuntimeLiveTurnItem, runtimeLiveTurnItems, type RuntimeLiveTurnItem } from "@/lib/runtime/liveTurn";
import { VISUAL_CALL_MAX } from "@/lib/visual/tool";

import { createFeedSession } from "../parse";
import {
  blockTitle, blockWork, callDetail, callTitle, createItemsSession, markBlocks, noticeTitle, unknownTitle,
  projectRows, wakeAt, type Block, type CallItem, type ConversationItem, type MessageItem, type ReadOptions, type Row,
} from "./index";

const words = (locale: Locale): TFunction => (key, params) => translate(locale, key, params);
const en = words("en");
const uk = words("uk");
const clock = (second: number) => `2026-01-05T10:00:${String(second).padStart(2, "0")}.000Z`;
const ms = (second: number) => Date.parse(clock(second));

type Engine = "claude" | "codex";
const session = (engine: Engine) => createItemsSession({ engine, fmt: engine, showSvc: false, lineFilter: "" });
const read = (engine: Engine, records: object[], options: ReadOptions = { running: false }) =>
  session(engine).read(records.map((record) => JSON.stringify(record)), 0, options).items;
const calls = (items: ConversationItem[]) => items.filter((item): item is CallItem => item.kind === "call");

/* ------------------------------------------------ records of each engine */

let id = 0;
const claude = {
  person: (at: number, text: string) => ({ type: "user", timestamp: clock(at), uuid: `u-${++id}`, message: { role: "user", content: text } }),
  part: (at: number, part: object) => ({ type: "assistant", timestamp: clock(at), uuid: `a-${++id}`, message: { id: `m-${id}`, role: "assistant", content: [part] } }),
  text: (at: number, text: string) => claude.part(at, { type: "text", text }),
  thought: (at: number, thinking: string) => claude.part(at, { type: "thinking", thinking, signature: "x" }),
  call: (at: number, callId: string, name: string, input: object) => claude.part(at, { type: "tool_use", id: callId, name, input }),
  result: (at: number, callId: string, content: unknown, extra: { is_error?: boolean } = {}, toolUseResult?: object) =>
    ({ type: "user", timestamp: clock(at), uuid: `r-${++id}`, message: { role: "user", content: [{ type: "tool_result", tool_use_id: callId, content, ...extra }] }, ...(toolUseResult ? { toolUseResult } : {}) }),
};
const codex = {
  item: (at: number, end: number, item: object) => ({
    type: "event_msg", timestamp: clock(end),
    payload: { type: "item_completed", started_at_ms: ms(at), completed_at_ms: ms(end), item },
  }),
  person: (at: number, text: string) => codex.item(at, at, { type: "UserMessage", id: `u-${++id}`, content: [{ type: "text", text }] }),
  text: (at: number, text: string) => codex.item(at, at, { type: "AgentMessage", id: `a-${++id}`, content: [{ type: "Text", text }] }),
  thought: (at: number, text: string) => codex.item(at, at, { type: "Reasoning", id: `t-${++id}`, summary_text: [text], raw_content: [] }),
  command: (at: number, end: number, callId: string, command: string, output: string, exit = 0) => codex.item(at, end, {
    type: "CommandExecution", id: callId, command: ["/bin/bash", "-lc", command], cwd: "/work/shop", aggregated_output: output, exit_code: exit, status: exit ? "failed" : "completed",
  }),
  fn: (at: number, callId: string, name: string, args: object, namespace?: string) =>
    ({ type: "response_item", timestamp: clock(at), payload: { type: "function_call", call_id: callId, name, arguments: JSON.stringify(args), ...(namespace ? { namespace } : {}) } }),
  output: (at: number, callId: string, output: string) =>
    ({ type: "response_item", timestamp: clock(at), payload: { type: "function_call_output", call_id: callId, output } }),
  script: (at: number, callId: string, input = "await eval(load('step'))(tools)") => ({ type: "response_item", timestamp: clock(at), payload: { type: "custom_tool_call", call_id: callId, name: "exec", input } }),
  scriptOutput: (at: number, callId: string, output: string) => ({ type: "response_item", timestamp: clock(at), payload: { type: "custom_tool_call_output", call_id: callId, output } }),
};

/* One scene of an invented shop, recorded by each engine in its own way. */
const scene: Record<Engine, object[]> = {
  claude: [
    claude.person(0, "Find out why orders get lost."),
    claude.thought(1, "The bank call may come late.\nLook at the handler first."),
    claude.call(2, "c-read", "Read", { file_path: "/work/shop/src/bank.ts", offset: 1, limit: 40 }),
    claude.result(3, "c-read", "export function onCall() {}"),
    claude.call(4, "c-search", "Grep", { pattern: "paidAt", path: "src" }),
    claude.result(5, "c-search", "src/bank.ts:4"),
    claude.text(6, "The handler writes nothing when the tab is closed."),
    claude.call(7, "c-edit", "Edit", { file_path: "/work/shop/src/bank.ts", old_string: "return;", new_string: "save();" }),
    claude.result(8, "c-edit", "ok"),
    claude.call(9, "c-run", "Bash", { command: "bun test bank.test.ts" }),
    claude.result(12, "c-run", "3 tests\nerror: expected 3 attempts, got 1", { is_error: true }),
    claude.call(13, "c-web", "WebSearch", { query: "repeated bank calls" }),
    claude.result(14, "c-web", "A guide"),
    claude.call(15, "c-mcp", "mcp__catalog__find_item", { name: "rose" }),
    claude.result(16, "c-mcp", "found"),
    claude.call(17, "c-agent", "Agent", { description: "Check double charges", prompt: "Look at the cards", name: "reviewer" }),
    claude.result(18, "c-agent", "started", {}, { agentId: "native-1" }),
    claude.call(19, "c-viewer", "mcp__viewer__spawn_agent", { engine: "codex", prompt: "Check refunds" }),
    claude.result(20, "c-viewer", JSON.stringify({ conversationId: "conversation_two" })),
    claude.text(21, "Three attempts are needed."),
  ],
  codex: [
    codex.person(0, "Find out why orders get lost."),
    codex.thought(1, "The bank call may come late.\nLook at the handler first."),
    codex.command(2, 3, "c-read", "sed -n '1,40p' /work/shop/src/bank.ts", "export function onCall() {}"),
    codex.command(4, 5, "c-search", "rg -n paidAt src", "src/bank.ts:4"),
    codex.text(6, "The handler writes nothing when the tab is closed."),
    codex.item(7, 8, { type: "FileChange", id: "c-edit", status: "completed", changes: { "/work/shop/src/bank.ts": { type: "update", unified_diff: "@@ -1 +1 @@\n-return;\n+save();\n", move_path: null } } }),
    codex.command(9, 12, "c-run", "bun test bank.test.ts", "3 tests\nerror: expected 3 attempts, got 1", 1),
    codex.item(13, 14, { type: "Extension", id: "c-web", kind: "web.search", action: { type: "search" }, query: "repeated bank calls", results: [{ title: "A guide" }], status: "completed" }),
    codex.item(15, 16, { type: "McpToolCall", id: "c-mcp", server: "catalog", tool: "find_item", arguments: { name: "rose" }, result: { content: [{ type: "text", text: "found" }] }, status: "completed" }),
    codex.fn(17, "c-agent", "spawn_agent", { task_name: "reviewer", message: "Check double charges" }, "collaboration"),
    codex.item(17, 17, { type: "SubAgentActivity", id: "c-agent", kind: "started", agent_thread_id: "native-1", agent_path: "/root/reviewer" }),
    codex.output(18, "c-agent", "started"),
    codex.item(19, 20, { type: "McpToolCall", id: "c-viewer", server: "viewer", tool: "spawn_agent", arguments: { engine: "codex", prompt: "Check refunds" }, result: { content: [{ type: "text", text: JSON.stringify({ conversationId: "conversation_two" }) }] }, status: "completed" }),
    codex.text(21, "Three attempts are needed."),
  ],
};

/** What a reader can see of an item: everything but its place in the file. */
function seen(item: ConversationItem) {
  const base = { kind: item.kind, at: item.at };
  if (item.kind === "message") return { ...base, from: item.from, text: item.text };
  if (item.kind === "answer" || item.kind === "thought") return { ...base, text: item.text };
  if (item.kind !== "call") return base;
  return {
    ...base, id: item.id, en: callTitle(item, en), uk: callTitle(item, uk), facts: item.facts, state: item.state, durationMs: item.durationMs,
    cause: item.cause, alone: item.alone, agents: item.agents, links: item.links.map((link) => link.id),
  };
}

describe("one scene, two engines", () => {
  test("the records of both engines give equal items", () => {
    const [left, right] = [read("claude", scene.claude), read("codex", scene.codex)];
    expect(right.map(seen)).toEqual(left.map(seen));
    expect(left).toHaveLength(12);
    /* The one difference: a Codex edit records no result, so nothing says what
       it added to the context. */
    const uncounted = (items: ConversationItem[]) => calls(items).filter((item) => !item.context).map((item) => item.id);
    expect([uncounted(left), uncounted(right)]).toEqual([[], ["c-edit"]]);
  });

  test("every call says what it did, in both languages, how long it took and why it failed", () => {
    const items = calls(read("codex", scene.codex));
    expect(items.map((item) => callTitle(item, en))).toEqual([
      "Read bank.ts, lines 1–40", "Search “paidAt” in src", "Edit bank.ts (+1 −1)", "Command bun test bank.test.ts",
      "Web search “repeated bank calls”", "catalog: find item", "Start agent: Check double charges", "Creating agent: codex · Check refunds",
    ]);
    expect(items.map((item) => callTitle(item, uk)).slice(0, 5)).toEqual([
      "Читання bank.ts, рядки 1–40", "Пошук «paidAt» у src", "Зміна bank.ts (+1 −1)", "Команда bun test bank.test.ts", "Пошук в інтернеті «repeated bank calls»",
    ]);
    const failed = items.find((item) => item.state === "failed")!;
    expect(failed).toMatchObject({ id: "c-run", durationMs: 3_000, cause: "error: expected 3 attempts, got 1" });
    expect(failed.context).toMatchObject({ estimated: true });
  });

  test("a thought keeps its lines and its place; one without readable text leaves nothing", () => {
    for (const engine of ["claude", "codex"] as const) {
      expect(read(engine, scene[engine])[1]).toMatchObject({ kind: "thought", at: ms(1), text: "The bank call may come late.\nLook at the handler first." });
    }
    expect(read("claude", [claude.thought(1, "")])).toEqual([]);
    expect(read("codex", [
      codex.item(1, 1, { type: "Reasoning", id: "t", summary_text: [], raw_content: [] }),
      { type: "response_item", timestamp: clock(1), payload: { type: "reasoning", summary: [], encrypted_content: "opaque" } },
    ])).toEqual([]);
  });

  test("input and output open on demand", () => {
    for (const engine of ["claude", "codex"] as const) {
      const lines = scene[engine].map((record) => JSON.stringify(record));
      const items = calls(session(engine).read(lines, 0, { running: false }).items);
      const detail = (callId: string) => {
        const item = items.find((candidate) => candidate.id === callId)!;
        return callDetail(item, lines[item.line!]);
      };
      expect(detail("c-run").input).toMatchObject({ kind: "command", text: "bun test bank.test.ts" });
      expect(detail("c-run").output?.text).toContain("expected 3 attempts, got 1");
      expect(detail("c-edit").input).toMatchObject({ kind: "changes", files: [{ added: 1, removed: 1 }] });
      expect(detail("c-mcp")).toMatchObject({ input: { kind: "fields", fields: [{ name: "name", value: "rose" }] }, output: { text: "found" } });
      expect(detail("c-web").input).toMatchObject({ kind: "fields" });
    }
  });

  test("a running command opens to its command in both engines, as a finished one does", () => {
    for (const command of ["bun test bank.test.ts --coverage", "sed -n '1,40p' src/bank.ts"]) {
      const records = {
        claude: [claude.call(1, "run", "Bash", { command })],
        codex: [{ type: "response_item", timestamp: clock(1), payload: { type: "function_call", name: "exec_command", call_id: "run", arguments: JSON.stringify({ cmd: command }) } }],
      };
      for (const engine of ["claude", "codex"] as const) {
        const lines = records[engine].map((record) => JSON.stringify(record));
        const [item] = calls(session(engine).read(lines, 0, { running: true }).items);
        expect(item!.state).toBe("running");
        expect(callDetail(item!, lines[item!.line!])).toMatchObject({ input: { kind: "command", text: command }, output: null });
      }
    }
  });

  test("a command that still runs already says its folder", () => {
    const lines = [JSON.stringify(codex.fn(1, "run", "exec_command", { cmd: "make test", workdir: "/work/shop/api" }))];
    const [item] = calls(session("codex").read(lines, 0, { running: true }).items);
    expect(callDetail(item!, lines[0])).toMatchObject({ input: { kind: "command", cwd: "/work/shop/api" }, output: null });
  });

  test("a wake-up fires when its result says, and one that was refused never does", () => {
    const wake = (result: object[]) => calls(read("claude", [claude.call(1, "wake", "ScheduleWakeup", { delaySeconds: 60, reason: "check CI", prompt: "go on" }), ...result]))[0]!;
    expect(wakeAt(wake([claude.result(2, "wake", "Next wakeup scheduled for 10:20:06 (in 1205s).")]))).toBe(ms(1) + 1_205_000);
    expect(wakeAt(wake([claude.result(2, "wake", "delaySeconds is too short", { is_error: true })]))).toBeNull();
    expect(wakeAt(calls(read("claude", scene.claude))[0]!)).toBeNull();
  });

  test("a script replaced by the call it made stays in the same block", () => {
    const names = new Map<string, string>();
    const say = codex.text(0, "Looking.");
    const before = blocksOf(markBlocks(read("codex", [say, codex.command(1, 2, "script", "bun test", "ok")], { running: true }), true, names));
    const after = blocksOf(markBlocks(read("codex", [say, codex.command(1, 2, "made", "bun test", "ok")], { running: true }), true, names));
    expect(after[0]!.calls[0]!.id).not.toBe(before[0]!.calls[0]!.id);
    expect(after.map((block) => block.key)).toEqual(before.map((block) => block.key));
    /* The next block follows other words, so it is another one. */
    const next = blocksOf(markBlocks(read("codex", [say, codex.command(1, 2, "made", "bun test", "ok"), codex.text(3, "Now."), codex.command(4, 5, "more", "ls", "a")], { running: true }), true, names));
    expect(new Set(next.map((block) => block.key)).size).toBe(2);
  });

  test("the live turn gives the items the transcript will give", () => {
    const live = (engine: Engine, itemId: string, name: string, args: Record<string, unknown>, at: number): RuntimeLiveTurnItem =>
      ({ itemId, text: "", phase: "awaiting-echo", startedAt: clock(at), completedAt: null, tool: { name, engine, status: "run", args } });
    const turns: Record<Engine, RuntimeLiveTurnItem[]> = {
      claude: [live("claude", "l-run", "Bash", { command: "bun test bank.test.ts" }, 31), live("claude", "l-read", "Read", { file_path: "src/bank.ts" }, 32),
        live("claude", "l-viewer", "mcp__viewer__spawn_agent", { engine: "codex", prompt: "Check refunds" }, 33)],
      codex: [live("codex", "l-run", "shell", { cmd: "/bin/bash -lc 'bun test bank.test.ts'", workdir: "/work/shop" }, 31), live("codex", "l-read", "shell", { cmd: "cat src/bank.ts" }, 32),
        live("codex", "l-viewer", "mcp__viewer__spawn_agent", { engine: "codex", prompt: "Check refunds" }, 33)],
    };
    const [left, right] = (["claude", "codex"] as const).map((engine) => read(engine, scene[engine].slice(0, 1), { running: true, live: turns[engine] }).slice(1));
    expect(right!.map(seen)).toEqual(left!.map(seen));
    expect(calls(left!).map((item) => [callTitle(item, en), item.state])).toEqual([
      ["Command bun test bank.test.ts", "running"], ["Read bank.ts", "running"], ["Creating agent: codex · Check refunds", "running"],
    ]);
    /* The record of a live row takes its place under the same key. */
    const recorded = read("codex", [scene.codex[0]!, codex.command(31, 34, "l-run", "bun test bank.test.ts", "ok")], { running: true, live: turns.codex }).slice(1);
    expect(recorded.map((item) => item.key)).toEqual(right!.map((item) => item.key));
    expect(recorded[0]).toMatchObject({ state: "done", durationMs: 3_000 });
  });
});

/* ------------------------------------------------------------------ folding */

const shape = (rows: Row[]) => rows.map((row) => row.kind === "block" ? `${row.open ? "open" : "folded"} ${row.calls.map((call) => call.id).join("+")}` : row.item.kind);
const blocksOf = (rows: Row[]) => rows.filter((row): row is Block => row.kind === "block");

/** A turn that alternates a thought, calls, text and calls. */
const turn: Record<Engine, object[][]> = {
  claude: [
    [claude.person(0, "Go")],
    [claude.thought(1, "First, look.")],
    [claude.call(2, "one", "Read", { file_path: "a.ts" }), claude.result(3, "one", "a")],
    [claude.call(4, "two", "Bash", { command: "bun test" }), claude.result(5, "two", "ok")],
    [claude.text(6, "Now the change.")],
    [claude.call(7, "three", "Bash", { command: "bun run lint" }), claude.result(8, "three", "ok")],
    [claude.text(9, "Done.")],
  ],
  codex: [
    [codex.person(0, "Go")],
    [codex.thought(1, "First, look.")],
    [codex.command(2, 3, "one", "cat a.ts", "a")],
    [codex.command(4, 5, "two", "bun test", "ok")],
    [codex.text(6, "Now the change.")],
    [codex.command(7, 8, "three", "bun run lint", "ok")],
    [codex.text(9, "Done.")],
  ],
};

describe("which calls are folded", () => {
  test.each(["claude", "codex"] as const)("%s: the last block is open until something follows it", (engine) => {
    const reader = session(engine);
    const steps = turn[engine].map((_, index) => {
      const lines = turn[engine].slice(0, index + 1).flat().map((record) => JSON.stringify(record));
      return shape(markBlocks(reader.read(lines, 0, { running: true }).items, true));
    });
    expect(steps).toEqual([
      ["message"],
      ["message", "thought"],
      ["message", "thought", "open one"],
      ["message", "thought", "open one+two"],
      ["message", "thought", "folded one+two", "answer"],
      ["message", "thought", "folded one+two", "answer", "open three"],
      ["message", "thought", "folded one+two", "answer", "folded three", "answer"],
    ]);
  });

  test.each(["claude", "codex"] as const)("%s: the end of the turn folds the last block, and its name does not change", (engine) => {
    const items = read(engine, turn[engine].slice(0, 6).flat(), { running: true });
    const running = blocksOf(markBlocks(items, true));
    const ended = blocksOf(markBlocks(items, false));
    expect(running.map((block) => block.open)).toEqual([false, true]);
    expect(ended.map((block) => block.open)).toEqual([false, false]);
    expect(ended.map((block) => block.key)).toEqual(running.map((block) => block.key));
  });

  test("a call recorded after the words that followed it joins its folded block", () => {
    const early = [codex.person(0, "Go"), codex.command(2, 3, "one", "cat a.ts", "a")];
    const late = codex.command(4, 9, "slow", "bun test", "ok");
    const before = blocksOf(markBlocks(read("codex", [...early, codex.text(6, "Meanwhile.")], { running: true }), true));
    const rows = markBlocks(read("codex", [...early, codex.text(6, "Meanwhile."), late], { running: true }), true);
    expect(shape(rows)).toEqual(["message", "folded one+slow", "answer"]);
    expect(blocksOf(rows)[0]!.key).toBe(before[0]!.key);
    /* First of its block, or with no block to join: still before the words. */
    const first = [codex.person(0, "Go"), codex.command(4, 5, "one", "cat a.ts", "a"), codex.text(6, "Meanwhile.")];
    expect(shape(markBlocks(read("codex", [...first, codex.command(3, 9, "slow", "bun test", "ok")], { running: true }), true)))
      .toEqual(["message", "folded slow+one", "answer"]);
    expect(shape(markBlocks(read("codex", [codex.person(0, "Go"), codex.text(6, "Meanwhile."), late], { running: true }), true)))
      .toEqual(["message", "folded slow", "answer"]);
  });

  test("a browser clock that is ahead moves no call above the message it answers", () => {
    const reader = createFeedSession({ engine: "claude", fmt: "claude", showSvc: false, lineFilter: "" });
    const [asked, ...work] = reader.feed([
      claude.person(0, "Find it."), claude.call(3, "one", "Bash", { command: "ls src" }), claude.result(4, "one", "a"),
      claude.call(6, "two", "Read", { file_path: "/a" }), claude.result(7, "two", "b"), claude.text(9, "Found."),
    ].map((record) => JSON.stringify(record)), 0).items;
    for (const skew of [0, 5, 60]) {
      const sent: MessageItem = {
        kind: "message", key: "msg:1", anchorKey: null, at: ms(0) + skew * 1_000, from: "person", name: "", conversationId: null, text: "Find it.",
        pictures: [], files: [], entry: null, sent: {}, browserTime: true,
      };
      const { items } = projectRows([{ item: sent, src: asked!.src }, ...work.map((entry) => ({ entry }))], { running: false });
      expect(items.map((item) => item.kind)).toEqual(["message", "call", "call", "answer"]);
    }
  });

  test("results out of order change no block", () => {
    const start = [claude.person(0, "Go"), claude.call(1, "one", "Bash", { command: "a" }), claude.call(1, "two", "Bash", { command: "b" })];
    const results = [claude.result(3, "one", "1"), claude.result(2, "two", "2")];
    const orders = [results, [...results].reverse()].map((order) => markBlocks(read("claude", [...start, ...order, claude.text(4, "Done.")], { running: true }), true));
    for (const rows of orders) expect(shape(rows)).toEqual(["message", "folded one+two", "answer"]);
    expect(blocksOf(orders[0]!)[0]).toMatchObject({ durationMs: 2_000, running: 0, failed: 0 });
  });

  test("a call that still runs in a folded block is counted there", () => {
    const rows = markBlocks(read("codex", [codex.fn(1, "one", "exec_command", { cmd: "a" }), codex.text(2, "Meanwhile.")], { running: true }), true);
    expect(blocksOf(rows)[0]).toMatchObject({ open: false, running: 1 });
  });

  test("a started or messaged agent stands alone and is never in a block", () => {
    for (const engine of ["claude", "codex"] as const) {
      const rows = markBlocks(read(engine, scene[engine]), false);
      const alone = rows.flatMap((row) => row.kind === "item" && row.item.kind === "call" ? [row.item] : []);
      expect(alone.map((item) => item.id)).toEqual(["c-agent", "c-viewer"]);
      expect(alone[0]!.agents).toEqual([{ conversationId: null, nativeId: "native-1", name: "reviewer", creates: true }]);
      expect(alone[1]!.agents).toEqual([{ conversationId: "conversation_two", nativeId: null, name: "", creates: true }]);
    }
    const sent = read("claude", [claude.call(1, "to", "SendMessage", { to: "reviewer", summary: "One more check", message: "Look again" })], { running: true });
    expect(sent).toMatchObject([{ kind: "call", alone: true, agents: [{ name: "reviewer", creates: false }] }]);
  });

  test("a folded block counts its steps and errors in the reader's language", () => {
    const [first] = blocksOf(markBlocks(read("codex", turn.codex.flat()), false));
    expect([blockTitle(first!, en), blockTitle(first!, uk)]).toEqual(["2 steps", "2 кроки"]);
    const failed = blocksOf(markBlocks(read("codex", scene.codex), false))[1]!;
    expect([blockTitle(failed, en), blockTitle(failed, uk)]).toEqual(["4 steps, 1 error", "4 кроки, 1 помилка"]);
    const single = blocksOf(markBlocks(read("codex", turn.codex.flat()), false))[1]!;
    expect(blockTitle(single, en)).toBe("Command bun run lint");
  });
});

/* ------------------------------------------------- how calls and turns end */

describe("how a call ends", () => {
  test("a call left by a turn that never ended is unknown once the engine goes on without it", () => {
    const start = (at: number, turn: string) => ({ type: "event_msg", timestamp: clock(at), payload: { type: "task_started", turn_id: turn } });
    const turns: Record<Engine, { dead: object[]; steer: object; next: object[] }> = {
      claude: { dead: [claude.person(0, "Run it."), claude.call(1, "dead", "Bash", { command: "make dead" })], steer: claude.person(5, "Hurry."),
        next: [claude.call(31, "live", "Bash", { command: "make live" })] },
      codex: { dead: [start(0, "t1"), codex.person(0, "Run it."), codex.fn(1, "dead", "exec_command", { cmd: "make dead" })], steer: codex.person(5, "Hurry."),
        next: [start(30, "t2"), codex.person(30, "Again."), codex.fn(31, "live", "exec_command", { cmd: "make live" })] },
    };
    const states = (items: ConversationItem[]) => calls(items).map((item) => [item.id, item.state]);
    for (const engine of ["claude", "codex"] as const) {
      const { dead, steer, next } = turns[engine];
      const lines = [...dead, steer, ...next].map((record) => JSON.stringify(record));
      const reader = session(engine);
      /* A message sent into the turn does not end its call. */
      expect(states(reader.read(lines.slice(0, dead.length + 1), 0, { running: true }).items)).toEqual([["dead", "running"]]);
      const both = [["dead", "unknown"], ["live", "running"]];
      expect(states(reader.read(lines, 0, { running: true }).items)).toEqual(both);
      expect(states(session(engine).read(lines, 0, { running: true }).items)).toEqual(both);
      /* The older page arrives after the end of the conversation was read. */
      const paged = session(engine);
      paged.read(lines.slice(-1), lines.length - 1, { running: true });
      expect(states(paged.read(lines, 0, { running: true }).items)).toEqual(both);
    }
  });

  test("calls of one Claude message run together", () => {
    const together = (at: number, callId: string) => ({ ...claude.call(at, callId, "Bash", { command: callId }), message: { id: "one-answer", role: "assistant", content: [{ type: "tool_use", id: callId, name: "Bash", input: { command: callId } }] } });
    expect(calls(read("claude", [together(1, "a"), together(2, "b")], { running: true })).map((item) => item.state)).toEqual(["running", "running"]);
  });

  test("a stopped call stays stopped when the next turn runs", () => {
    const items = read("claude", [claude.call(1, "one", "Bash", { command: "ls" }), claude.person(2, "[Request interrupted by user]"), claude.call(3, "two", "Bash", { command: "ls" })], { running: true });
    expect(calls(items).map((item) => item.state)).toEqual(["cancelled", "running"]);
  });

  test("a message to another agent that was not delivered is a failed call with its reason", () => {
    const answered = (content: unknown) => calls(read("claude", [claude.call(1, "to", "SendMessage", { to: "bob", summary: "short", message: "Look again" }), claude.result(2, "to", content)]))[0]!;
    const refused = JSON.stringify({ success: false, message: "no such peer" });
    for (const content of [refused, [{ type: "text", text: refused }]]) {
      expect(answered(content)).toMatchObject({ state: "failed", cause: "no such peer" });
    }
    expect(answered(JSON.stringify({ success: true, message: "Sent" }))).toMatchObject({ state: "done", cause: "" });
  });

  test("an interruption cancels what ran; a lost result is not called running", () => {
    const ran: Record<Engine, [object[], object]> = {
      claude: [[claude.call(1, "one", "Bash", { command: "bun test" })], claude.person(2, "[Request interrupted by user]")],
      codex: [[codex.fn(1, "one", "exec_command", { cmd: "bun test" })], { type: "event_msg", timestamp: clock(2), payload: { type: "turn_aborted", reason: "interrupted" } }],
    };
    for (const engine of ["claude", "codex"] as const) {
      const [records, stop] = ran[engine];
      expect(calls(read(engine, records, { running: true }))[0]!.state).toBe("running");
      expect(calls(read(engine, records))[0]!.state).toBe("unknown");
      const stopped = read(engine, [...records, stop]);
      expect(stopped).toMatchObject([{ state: "cancelled" }, { kind: "notice", event: "interrupted" }]);
      expect(noticeTitle(stopped[1] as never, uk)).toBe("Хід зупинено");
    }
  });

  test("a refused call is cancelled, not failed", () => {
    expect(calls(read("claude", [
      claude.call(1, "one", "Bash", { command: "rm a" }),
      claude.result(2, "one", "The user doesn't want to proceed with this tool use.", { is_error: true }),
    ]))[0]!.state).toBe("cancelled");
    expect(calls(read("codex", [
      codex.item(1, 2, { type: "CommandExecution", id: "one", command: ["bash", "-lc", "rm a"], status: "declined" }),
    ]))[0]!.state).toBe("cancelled");
  });

  const quote = "<oai-mem-citation>\n<citation_entries>\nMEMORY.md:1-2|note=[x]\n</citation_entries>\n<rollout_ids>\n</rollout_ids>\n</oai-mem-citation>";
  const verdict = "VERDICT: APPROVE\n\nSummary: the total is right.";
  for (const [name, card, closing] of [
    ["quoted memory", "mem-citation", `Done.\n\n${quote}`], ["a review", "review", verdict], ["a long paste", "blob", "x".repeat(20_001)],
  ] as const) test(`a turn whose answer ends in ${name} ends there, and says how long it took`, () => {
    const turn = (type: string, at: number, extra: object = {}) => ({ type: "event_msg", timestamp: clock(at), payload: { type, turn_id: `t-${at}`, ...extra } });
    const items = read("codex", [
      turn("user_message", 0, { message: "Check it." }), codex.fn(1, "lost", "exec_command", { cmd: "sleep 9" }),
      { type: "response_item", timestamp: clock(40), payload: { type: "message", id: "last", role: "assistant", content: [{ type: "output_text", text: closing }] } },
      turn("task_complete", 41, { last_agent_message: "Done." }), turn("user_message", 50, { message: "And now?" }), codex.fn(51, "next", "exec_command", { cmd: "ls" }),
    ], { running: true });
    expect(items.filter((item) => item.kind === "card")).toMatchObject([{ card: { kind: card }, turnMs: 41_000 }]);
    expect(calls(items).map((item) => [item.id, item.state])).toEqual([["lost", "unknown"], ["next", "running"]]);
  });

  test("a turn the provider refused says so", () => {
    const failed = {
      claude: read("claude", [{ type: "assistant", timestamp: clock(1), uuid: "e", isApiErrorMessage: true, error: "authentication_failed", message: { role: "assistant", content: [{ type: "text", text: "Please sign in" }] } }]),
      codex: read("codex", [{ type: "event_msg", timestamp: clock(1), payload: { type: "task_complete", error: { message: "expired", codex_error_info: "unauthorized" } } }]),
    };
    for (const items of Object.values(failed)) expect(items).toMatchObject([{ kind: "notice", event: "turn-failed", failure: { reason: "auth" } }]);
  });
});

describe("a Codex script", () => {
  const child = (at: number, name: string) => codex.command(at, at + 1, `exec-${name}`, `bun run ${name}`, "ok");

  test("gives its place to the operations it recorded", () => {
    const items = read("codex", [codex.script(1, "s"), child(2, "a"), child(4, "b"), codex.scriptOutput(6, "s", "done")]);
    expect(calls(items).map((item) => item.id)).toEqual(["exec-a", "exec-b"]);
  });

  test("reads as the edit when it is one patch and nothing else", () => {
    const patch = "*** Begin Patch\\n*** Update File: src/limit.ts\\n@@\\n-const limit = 10;\\n+const limit = 20;\\n*** End Patch";
    const [item] = calls(read("codex", [codex.script(1, "s", `const patch = "${patch}";\ntext(await tools.apply_patch(patch));`), codex.scriptOutput(2, "s", "done")]));
    expect(callTitle(item!, en)).toBe("Edit limit.ts (+1 −1)");
  });

  test("stays when nothing was recorded, and when it failed by itself", () => {
    expect(calls(read("codex", [codex.script(1, "s"), codex.scriptOutput(2, "s", "done")]))).toMatchObject([{ facts: { kind: "script" }, state: "done" }]);
    const failed = calls(read("codex", [codex.script(1, "s"), child(2, "a"), codex.scriptOutput(6, "s", "Script failed\nTypeError: load is not a function")]));
    expect(failed.map((item) => [item.id, item.state])).toEqual([["s", "failed"], ["exec-a", "done"]]);
  });
});

/* ------------------------------------------------ a figure an agent shows */

describe("a figure shown by the tool", () => {
  const args = { kind: "chart", title: "Orders", data: { type: "bar", x: ["Mon", "Tue"], series: [{ name: "Orders", data: [3, 5] }] } };
  const answered = (failed: boolean) => failed ? "Not shown. data.x: expected array" : "Shown.";
  /** The call as each engine records it: Claude's, Codex's own, Codex's older pair, and one a Codex script made. */
  const shapes: Record<string, (at: number, callId: string, input: object, failed?: boolean) => [Engine, object[]]> = {
    "Claude": (at, callId, input, failed = false) => ["claude", [claude.call(at, callId, "mcp__viewer__show_visual", input), claude.result(at, callId, answered(failed), failed ? { is_error: true } : {})]],
    "Codex": (at, callId, input, failed = false) => ["codex", [codex.item(at, at, {
      type: "McpToolCall", id: callId, server: "viewer", tool: "show_visual", arguments: input, status: failed ? "failed" : "completed",
      result: { content: [{ type: "text", text: answered(failed) }], ...(failed ? { isError: true } : {}) },
    })]],
    "Codex, older records": (at, callId, input, failed = false) => ["codex", ["mcp_tool_call_begin", "mcp_tool_call_end"].map((type) => ({
      type: "event_msg", timestamp: clock(at), payload: { type, call_id: callId, invocation: { server: "viewer", tool: "show_visual", arguments: input },
        ...(type.endsWith("end") ? { result: { Ok: { content: [{ type: "text", text: answered(failed) }], isError: failed } } } : {}) },
    }))],
    "Codex, from a script": (at, callId, input, failed = false) => {
      const [, own] = shapes.Codex!(at, `exec-${callId}`, input, failed);
      return ["codex", [codex.script(at, callId), ...own, codex.scriptOutput(at, callId, "done")]];
    },
  };
  const each = test.each(Object.keys(shapes));
  const say = (engine: Engine, at: number, name: string) => engine === "claude"
    ? [claude.call(at, name, "Bash", { command: `bun run ${name}` }), claude.result(at, name, "ok")] : [codex.command(at, at, name, `bun run ${name}`, "ok")];

  each("%s: it stands in its place in time as content", (shape) => {
    const [engine, records] = shapes[shape]!(3, "fig", args);
    const items = read(engine, [...say(engine, 1, "a"), ...say(engine, 2, "b"), ...records, ...say(engine, 4, "c"), ...say(engine, 5, "d")]);
    expect(items.map((item) => item.kind)).toEqual(["call", "call", "visual", "call", "call"]);
    const figure = items[2] as Extract<ConversationItem, { kind: "visual" }>;
    expect(figure).toMatchObject({ at: ms(3), visual: { kind: "chart", title: "Orders" } });
    expect(JSON.parse(figure.visual.source)).toEqual({ ...args.data, title: "Orders" });
    /* It parts the calls around it as text does, and no block counts it. */
    const rows = markBlocks(items, false);
    expect(rows.map((row) => row.kind)).toEqual(["block", "item", "block"]);
    expect(rows.flatMap((row) => row.kind === "block" ? [blockTitle(row, en)] : [])).toEqual(["2 steps", "2 steps"]);
  });

  each("%s: a refused one is a failed call", (shape) => {
    const [engine, records] = shapes[shape]!(3, "fig", { ...args, data: { type: "bar", series: args.data.series } }, true);
    expect(read(engine, records).map((item) => [item.kind, (item as CallItem).state])).toEqual([["call", "failed"]]);
  });

  /* The feed cuts a record at 4,000 characters in one string and 24,000 in
     total, folds a list past 40 entries and a value past a few levels. */
  const largest = (letter: string) => {
    const size = (call: object) => JSON.stringify(call).length;
    const lines = Array.from({ length: 40 }, (_, at) => `  A${at} --> B${at}`);
    const diagram = (words: string) => ({ kind: "mermaid", title: "", data: ["flowchart TD", ...lines, `  %% ${words}`].join("\n") });
    /* A diagram is also bounded in bytes, so a two-byte letter leaves fewer of them. */
    const room = letter === "a" ? VISUAL_CALL_MAX - size(diagram("")) : Math.floor((4096 - Buffer.byteLength(diagram("").data)) / 2);
    const plot = (count: number) => {
      const points = Array.from({ length: count }, (_, at) => at % 10);
      return { kind: "chart", title: "", data: { type: "line", x: points.map((_, at) => String(at)), series: ["a", "b"].map((name) => ({ name: name === "a" ? letter.repeat(20) : name, data: points })) } };
    };
    const count = Array.from({ length: 400 }, (_, at) => at + 1).findLast((length) => size(plot(length)) <= VISUAL_CALL_MAX)!;
    const rows = (words: string) => ({ kind: "table", title: "", data: { columns: ["a", "b", "c", "d"], rows: Array.from({ length: 60 }, (_, at) => [at, words, letter.repeat(20), at]) } });
    const cells = Math.floor((VISUAL_CALL_MAX - size(rows(""))) / 60);
    return [diagram(letter.repeat(room)), plot(count), rows(letter.repeat(cells))];
  };

  each("%s: the largest accepted call is drawn whole", (shape) => {
    for (const letter of ["a", "ї"]) for (const call of largest(letter)) {
      if (letter === "a") expect(JSON.stringify(call).length).toBeGreaterThan(VISUAL_CALL_MAX - 100);
      const [engine, records] = shapes[shape]!(1, "fig", call);
      const [figure] = read(engine, records) as Extract<ConversationItem, { kind: "visual" }>[];
      expect(figure?.kind).toBe("visual");
      if (call.kind === "mermaid") expect(figure!.visual.source).toBe(call.data as string);
      else if (call.kind === "chart") expect(JSON.parse(figure!.visual.source)).toEqual(call.data);
      else expect(figure!.visual.source.split("\n")).toHaveLength(62);
    }
  });

  test.each(["claude", "codex"] as const)("%s: the live row is the recorded one, before and after the answer", (engine) => {
    for (const call of [args, ...largest("ї")]) {
      const event = (phase: "started" | "completed", item: Record<string, unknown>) => projectEngineHostEvent("conversation_one", `${engine}:one`,
        { kind: "item", turnId: "turn", phase, seq: 1, item } as Parameters<typeof projectEngineHostEvent>[2])!.payload.item as Record<string, unknown>;
      const started = engine === "claude"
        ? event("completed", { type: "assistant", uuid: "u", message: { id: "m", role: "assistant", content: [{ type: "tool_use", id: "fig", name: "mcp__viewer__show_visual", input: call }] } })
        : event("started", { type: "mcpToolCall", id: "fig", server: "viewer", tool: "show_visual", arguments: call, status: "inProgress" });
      const live = runtimeLiveTurnItems(projectRuntimeLiveTurnItem(null, "turn", started, engine === "claude" ? "completed" : "started", "2026-01-05T10:00:01.000Z"));
      const [, records] = shapes[engine === "claude" ? "Claude" : "Codex"]!(1, "fig", call);
      const [running] = session(engine).read([], 0, { running: true, live }).items as Extract<ConversationItem, { kind: "visual" }>[];
      const [settled] = read(engine, records) as Extract<ConversationItem, { kind: "visual" }>[];
      expect(running?.kind).toBe("visual");
      expect(running!.visual).toEqual(settled!.visual);
      expect(running!.key).toBe(settled!.key);
    }
  });
});

describe("titles", () => {
  const title = (command: string) => callTitle(calls(read("codex", [codex.command(1, 2, "one", command, "")]))[0]!, en);

  test("a command that only reads or searches is named by what it reads", () => {
    expect([
      "cat src/a.ts src/b.ts", "nl -ba src/a.ts", "head -20 a.ts", "sed -n '5p' a.ts", "rg -g '*.ts' \"two words\" src/lib", "ls -la src", "rg --files",
      "rg -n todo src | head -40",
    ].map(title)).toEqual([
      "Read a.ts and 1 more file", "Read a.ts", "Read a.ts, lines 1–20", "Read a.ts, lines 5–5", "Search “two words” in src/lib", "List files: src", "List files",
      "Search “todo” in src",
    ]);
  });

  test("anything a shell would do more with stays a command", () => {
    for (const command of ["cat a.ts > b.ts", "cat $(ls)", "sed -i 's/a/b/' a.ts", "find . -name x -delete", "rg a | xargs rm", "cat a.ts && rm a.ts"]) {
      expect(title(command)).toStartWith("Command ");
    }
  });

  test("a long script is named by its first real step, without long paths", () => {
    expect(title("set -euo pipefail\ncd /work/shop\nexport MODE=test\nbun test /work/shop/src/lib/bank.test.ts\necho done")).toBe("Command bun test bank.test.ts echo done");
  });

  test("Claude's own words for a command are used", () => {
    const [item] = calls(read("claude", [claude.call(1, "one", "Bash", { command: "bun x y | z", description: "Run the checkout tests" })], { running: true }));
    expect(callTitle(item!, uk)).toBe("Run the checkout tests");
  });

  test("a secret in a command never reaches a title", () => {
    const value = ["sample", "value", "one"].join("-");
    expect(title(`curl -H '${["Authorization", "Bearer"].join(": ")} ${value}' shop.example`)).not.toContain(value);
  });

  test("a Delegatus call is named without ids", () => {
    const [item] = calls(read("claude", [claude.call(1, "one", "mcp__viewer__update_task", { taskId: "task-one", status: "done" }), claude.call(2, "two", "mcp__viewer__voice_tools", {})], { running: true }));
    expect(callTitle(item!, en)).not.toContain("task-one");
    expect(item!.links).toMatchObject([{ kind: "task", id: "task-one" }]);
    expect(item!.alone).toBe(false);
  });
});

describe("a folded block's work", () => {
  test.each(["claude", "codex"] as const)("%s: counted by kind, the most of it first, in the reader's grammar", (engine) => {
    const command = (at: number, name: string, words: string) => engine === "claude"
      ? [claude.call(at, name, "Bash", { command: words }), claude.result(at, name, "ok")] : [codex.command(at, at, name, words, "ok")];
    const items = read(engine, [
      ...command(1, "a", "bun test"), ...command(2, "b", "cat src/a.ts"), ...command(3, "c", "cat src/b.ts"), ...command(4, "d", "rg -n total src"),
      ...(engine === "claude"
        ? [claude.call(5, "t", "mcp__viewer__update_task", { taskId: "task-one", status: "done" }), claude.result(5, "t", "{}")]
        : [codex.item(5, 5, { type: "McpToolCall", id: "t", server: "viewer", tool: "update_task", arguments: { taskId: "task-one", status: "done" }, status: "completed", result: { content: [{ type: "text", text: "{}" }] } })]),
    ]);
    const [block] = markBlocks(items, false) as Extract<Row, { kind: "block" }>[];
    expect(blockWork(block!, en)).toBe("2 reads, 1 search, 1 command, 1 task");
    expect(blockWork(block!, uk)).toBe("2 читання, 1 пошук, 1 команда, 1 задача");
    expect(blockTitle(block!, en)).toBe("5 steps");
  });
});

/* ------------------------------------------------- nothing is lost */

describe("records", () => {
  test("neighbouring errors keep their own words, and only a repeated one is counted", () => {
    for (const type of ["error", "warning", "stream_error"]) {
      const lines = ["stream lost", "quota gone", "quota gone"].map((message, at) => JSON.stringify({ type: "event_msg", timestamp: clock(at), payload: { type, message } }));
      const live = session("codex");
      live.read(lines.slice(0, 1), 0, { running: true });
      for (const reader of [live, session("codex")]) {
        expect(reader.read(lines, 0, { running: false }).items).toMatchObject([{ summary: "stream lost", count: 1 }, { summary: "quota gone", count: 2 }]);
      }
    }
  });

  test("a document is part of the read that gave it, or named under the person's words", () => {
    const data = "QUJD".repeat(50);
    const pdf = { type: "document", source: { type: "base64", media_type: "application/pdf", data } };
    const given = (at: number, content: object[], extra: object = {}) => ({ ...claude.person(at, ""), message: { role: "user", content }, ...extra });
    const items = read("claude", [
      claude.call(1, "one", "Read", { file_path: "/a.pdf" }), claude.result(2, "one", "PDF read"), given(2, [pdf], { isMeta: true }),
      claude.call(3, "two", "Read", { file_path: "/b.pdf" }), claude.result(4, "two", "PDF read"), claude.text(5, "Both say the same."),
    ]);
    expect(items.map((item) => item.kind)).toEqual(["call", "call", "answer"]);
    expect(markBlocks(items, false)).toHaveLength(2);
    const sent = read("claude", [
      given(1, [{ type: "text", text: "Read these." }, pdf, { ...pdf, title: "terms.pdf" }]), claude.text(2, "Done."), given(3, [pdf]),
    ]);
    expect(sent).toMatchObject([
      { kind: "message", from: "person", text: "Read these.\n\nDocument: PDF\nDocument: terms.pdf" }, { kind: "answer" },
      { kind: "message", from: "person", text: "Document: PDF" },
    ]);
    expect(JSON.stringify(sent)).not.toContain(data);
  });

  test("an unknown record of either engine is a plain visible item", () => {
    const unknown: Record<Engine, object[]> = {
      claude: [{ type: "weather", timestamp: clock(1), degrees: 21 }, claude.part(2, { type: "hologram", value: "x" }), { type: "system", subtype: "novelty", timestamp: clock(3) }],
      codex: [{ type: "weather", timestamp: clock(1), payload: { degrees: 21 } }, { type: "event_msg", timestamp: clock(2), payload: { type: "hologram", value: "x" } }, codex.item(3, 3, { type: "Novelty", id: "n" })],
    };
    for (const engine of ["claude", "codex"] as const) {
      const items = read(engine, unknown[engine]);
      expect(items.map((item) => item.kind)).toEqual(["unknown", "unknown", "unknown"]);
      expect(items[0]).toMatchObject({ recordType: "weather" });
      expect((items[0] as { body: string }).body).toContain("21");
      expect(unknownTitle(items[0] as never, uk)).toBe("Невідомий запис: weather");
    }
    const tool = calls(read("claude", [claude.call(1, "one", "Teleport", { to: "x" })], { running: true }))[0]!;
    expect(callTitle(tool, uk)).toBe("Невідомий інструмент: Teleport");
  });

  const root = path.join(import.meta.dir, "../../../..");
  const kinds = (engine: Engine, file: string) => {
    const lines = fs.readFileSync(path.join(root, file), "utf8").trimEnd().split("\n");
    const reader = session(engine).read(lines, 0, { running: false });
    return reader.items.map((item) => item.kind === "call" ? `call ${item.facts.kind}` : item.kind === "notice" ? `notice ${item.event}` : item.kind === "unknown" ? `unknown ${item.recordType}` : item.kind);
  };

  /* Every record kind the fixtures hold, item by item. */
  test.each([
    ["codex", "src/components/feed/fixtures/codex-item-completed-envelope.jsonl", ["call command", "call mcp", "answer", "message", "call other", "answer"]],
    ["codex", "src/components/feed/fixtures/codex-thread-items-0.151.jsonl", [
      "call edit", "call edit", "call command", "message", "notice system", "answer", "call other", "answer", "thought", "call mcp", "call other",
      "call agent", "call agent", "call web", "call picture", "call background", "call picture", "notice review-started", "notice review-ended", "notice compacted",
    ]],
    ["codex", "src/components/feed/fixtures/codex-turn-chronology-0.151.jsonl", ["message", "answer", "call command", "call command", "answer", "card"]],
    ["codex", "src/components/feed/__fixtures__/codex-orchestration.jsonl", ["call script", "call script", "call script", "call script", "call script"]],
    ["codex", "src/lib/session/fixtures/codex-response-items-issue-626.jsonl", ["answer", "call script", "call plan", "answer", "unknown function_call", "call other"]],
    ["claude", "src/components/feed/fixtures/claude-queued-mid-turn.jsonl", ["call command", "message", "notice system"]],
  ] as const)("%s %s", (engine, file, expected) => {
    expect(kinds(engine, file)).toEqual([...expected]);
  });

  test("a message and its pictures are one item", () => {
    const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: "iVBORw0KGgo=" } };
    const items = read("claude", [{ type: "user", timestamp: clock(1), uuid: "p", message: { role: "user", content: [picture, picture, { type: "text", text: "Compare these" }] } }]);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ kind: "message", from: "person", text: "Compare these", at: ms(1) });
    expect((items[0] as MessageItem).pictures).toHaveLength(2);
  });

  test("an appended record leaves every earlier item as it was", () => {
    for (const engine of ["claude", "codex"] as const) {
      const lines = scene[engine].map((record) => JSON.stringify(record));
      const reader = session(engine);
      const before = reader.read(lines.slice(0, -1), 0, { running: true }).items;
      const after = reader.read(lines, 0, { running: true }).items;
      expect(after).toHaveLength(before.length + 1);
      before.forEach((item, index) => expect(after[index]).toBe(item));
      const rows = markBlocks(after, true);
      markBlocks(after, true).forEach((row, index) => { if (row.kind === "block") expect(row).toBe(rows[index] as Block); });
    }
  });
});
