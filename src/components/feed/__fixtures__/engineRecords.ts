import recordedTurns from "./recordedTurns.json";

/* The same work as Claude Code and Codex write it: every step gives the lines
   of its transcript and what the runtime host reports while it happens. All
   names, paths and words are invented. */

export type Engine = "claude" | "codex";
export type Step =
  | { ask: string; pictures?: readonly string[] }
  | { say: string }
  | { think: string }
  /** `out: null` is a call that has not ended. */
  | { id: string; run: string; out: string | null; failed?: boolean; ms?: number }
  | { id: string; read: string; out: string | null; ms?: number }
  | { id: string; mcp: string; args: object; result: object | null; ms?: number };

type HostItem = { item: unknown; phase: "started" | "completed" };
export type EngineRecord = { start: string[]; end: string[]; live: { start: HostItem | null; end: HostItem | null } };

const iso = (ms: number) => new Date(ms).toISOString();
const DEFAULT_MS = 400;
export const stepEnd = (step: Step, at: number) => at + ("id" in step ? step.ms ?? DEFAULT_MS : 0);

function claude(step: Step, at: number, n: number): EngineRecord {
  const assistant = (content: object[], usage = 0) => ({
    type: "assistant", uuid: `u-${n}`, timestamp: iso(at), requestId: `req-${n}`,
    message: { id: `m-${n}`, role: "assistant", content, usage: { input_tokens: 40, cache_read_input_tokens: 30_000 + n * 400 + usage, cache_creation_input_tokens: 0, output_tokens: 80 } },
  });
  if ("ask" in step) {
    return { start: [JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: iso(at), message: { role: "user", content: step.pictures?.length
      ? [{ type: "text", text: step.ask }, ...step.pictures.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } }))]
      : step.ask } })], end: [], live: { start: null, end: null } };
  }
  if ("say" in step) {
    const record = assistant([{ type: "text", text: step.say }]);
    return { start: [JSON.stringify(record)], end: [], live: { start: null, end: { item: record, phase: "completed" } } };
  }
  if ("think" in step) return { start: [JSON.stringify(assistant([{ type: "thinking", thinking: step.think, signature: "s" }]))], end: [], live: { start: null, end: null } };
  const call = assistant([{ type: "tool_use", id: step.id, ...("run" in step ? { name: "Bash", input: { command: step.run } }
    : "read" in step ? { name: "Read", input: { file_path: step.read } } : { name: `mcp__viewer__${step.mcp}`, input: step.args }) }]);
  const failed = "run" in step && Boolean(step.failed);
  const out = "mcp" in step ? step.result && JSON.stringify(step.result) : failed && step.out !== null ? `Exit code 1\n${step.out}` : step.out;
  const result = { type: "user", uuid: `u-${n}-end`, timestamp: iso(stepEnd(step, at)), message: { role: "user", content: [{ type: "tool_result", tool_use_id: step.id, is_error: failed, content: out }] } };
  return {
    start: [JSON.stringify(call)], end: out === null ? [] : [JSON.stringify(result)],
    live: { start: { item: call, phase: "completed" }, end: out === null ? null : { item: result, phase: "completed" } },
  };
}

function codex(step: Step, at: number, n: number): EngineRecord {
  const response = (payload: object, ms = at) => JSON.stringify({ type: "response_item", timestamp: iso(ms), payload });
  const completed = (item: object, from = at, to = at) => JSON.stringify({ type: "event_msg", timestamp: iso(to), payload: { type: "item_completed", turn_id: "turn-1", item, started_at_ms: from, completed_at_ms: to } });
  if ("ask" in step) {
    return { start: [response({ type: "message", role: "user", content: [{ type: "input_text", text: step.ask }, ...(step.pictures ?? []).map((data) => ({ type: "input_image", image_url: `data:image/png;base64,${data}` }))] })], end: [], live: { start: null, end: null } };
  }
  if ("say" in step) {
    return {
      start: [completed({ type: "AgentMessage", id: `m-${n}`, content: [{ type: "Text", text: step.say }] }), response({ type: "message", id: `m-${n}`, role: "assistant", content: [{ type: "output_text", text: step.say }] })],
      end: [], live: { start: null, end: { item: { type: "agentMessage", id: `m-${n}`, text: step.say }, phase: "completed" } },
    };
  }
  if ("think" in step) {
    return { start: [response({ type: "reasoning", id: `r-${n}`, summary: step.think ? [{ type: "summary_text", text: step.think }] : [], encrypted_content: "x" })], end: [], live: { start: null, end: null } };
  }
  const to = stepEnd(step, at);
  const code = `call_${step.id}`;
  const source = "mcp" in step ? `text(await tools.mcp__viewer__${step.mcp}(${JSON.stringify(step.args)}));`
    : `const r = await tools.exec_command({cmd: ${JSON.stringify("run" in step ? step.run : `sed -n '1,200p' ${step.read}`)}}); text(r.output);`;
  const open = response({ type: "custom_tool_call", id: `ctc-${n}`, status: "completed", call_id: code, name: "exec", input: source });
  const close = (text: string) => response({ type: "custom_tool_call_output", call_id: code, output: [{ type: "input_text", text: `Script completed\nWall time 0.4 seconds\nOutput:\n${text}` }] }, to);
  const id = `exec-${step.id}`;
  if ("mcp" in step) {
    const wire = { id, server: "viewer", tool: step.mcp, arguments: step.args };
    const result = step.result && { content: [{ type: "text", text: JSON.stringify(step.result) }] };
    return {
      start: [open], end: result ? [completed({ type: "McpToolCall", ...wire, status: "completed", result }, at, to), close(JSON.stringify(step.result))] : [],
      live: { start: { item: { type: "mcpToolCall", ...wire, status: "inProgress" }, phase: "started" }, end: result ? { item: { type: "mcpToolCall", ...wire, status: "completed" }, phase: "completed" } : null },
    };
  }
  const command = "run" in step ? step.run : `sed -n '1,200p' ${step.read}`;
  const failed = "run" in step && Boolean(step.failed);
  const read = "read" in step ? [{ type: "read", cmd: command, name: step.read.split("/").at(-1), path: step.read }] : [{ type: "unknown", cmd: command }];
  return {
    start: [open],
    end: step.out === null ? [] : [completed({ type: "CommandExecution", id, command: ["/bin/bash", "-lc", command], cwd: "/workspace/demo", parsed_cmd: read, status: failed ? "failed" : "completed", aggregated_output: step.out, exit_code: failed ? 1 : 0 }, at, to), close(step.out)],
    live: {
      start: { item: { type: "commandExecution", id, command, status: "inProgress" }, phase: "started" },
      end: step.out === null ? null : { item: { type: "commandExecution", id, command, status: failed ? "failed" : "completed", exitCode: failed ? 1 : 0 }, phase: "completed" },
    },
  };
}

export const engineRecord = (engine: Engine, step: Step, at: number, n: number): EngineRecord => (engine === "claude" ? claude : codex)(step, at, n);

/** A finished transcript of the steps, `gap` ms apart. */
export function engineLines(engine: Engine, steps: readonly Step[], from: number, gap = 1500): string[] {
  let at = from;
  return steps.flatMap((step, n) => {
    const { start, end } = engineRecord(engine, step, at, n);
    at = stepEnd(step, at) + gap;
    return [...start, ...end];
  });
}

export type TurnEvent = { at: number; step: Step; n: number; part: "whole" | "start" | "end" };

const WORDS = {
  en: "The totals differ by one line, so I look at the rounding first and then at the rows that feed it. ",
  uk: "Підсумки різняться на один рядок, тому спершу дивлюся на округлення, а потім на рядки під ним. ",
};

/** A turn each engine really ran: the order of its steps, their times and
    lengths are recorded, the words are not. `thoughts` gives readable text to
    the thoughts the engine kept to itself. */
export function recordedTurn(engine: Engine, lang: "en" | "uk", thoughts = false): TurnEvent[] {
  const words = (length: number) => WORDS[lang].repeat(Math.ceil(length / WORDS[lang].length)).slice(0, length).trim();
  const calls = new Map<number, Step>();
  return (recordedTurns[engine] as [string, number, number, number?][]).map(([kind, at, value], n): TurnEvent => {
    if (kind === "say") return { at, n, part: "whole", step: { say: words(value) } };
    if (kind === "think") return { at, n, part: "whole", step: { think: words(value || (thoughts ? 90 + (n * 37) % 260 : 0)) } };
    const known = calls.get(value);
    if (known) return { at, n, part: "end", step: known };
    const failed = value % 5 === 4;
    const step: Step = value % 3 === 0
      ? { id: `c${value}`, read: `/workspace/demo/src/part-${value}.ts`, out: "export const total = 1;" }
      : { id: `c${value}`, run: `bun test src/part-${value}.test.ts`, out: failed ? `1 fail\nerror: part ${value} is off by one` : "3 pass", failed };
    calls.set(value, step);
    return { at, n, part: "start", step };
  });
}
