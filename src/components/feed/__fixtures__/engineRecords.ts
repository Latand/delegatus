import recordedTurns from "./recordedTurns.json";

/* The same work as Claude Code and Codex write it: every step gives the lines
   of its transcript and what the runtime host reports while it happens. All
   names, paths and words are invented. */

export type Engine = "claude" | "codex";
export type Step =
  /** `sent`: the delivery's 64-hex token, on a message Delegatus delivered, as
      a person's and an agent's both are. Without it, words typed into the engine.
      `nobody`: a person's message the team has no member for. */
  | { ask: string; pictures?: readonly string[]; sent?: string; by?: string; nobody?: true }
  | { say: string }
  | { think: string }
  /** `out: null` is a call that has not ended. */
  | { id: string; run: string; out: string | null; failed?: boolean; ms?: number }
  | { id: string; read: string; out: string | null; ms?: number }
  | { id: string; mcp: string; args: object; result: object | null; ms?: number }
  /** Any other kind of call, as each engine writes it. */
  | { id: string; does: Deed; out: string; ms?: number }
  /** A record neither engine is known to write. */
  | { record: string };
export type Deed =
  | { kind: "search"; what: string; where: string }
  | { kind: "edit"; file: string; was: string; now: string }
  | { kind: "web"; query: string }
  | { kind: "mcp"; server: string; tool: string; args: object }
  | { kind: "plan"; steps: readonly string[] }
  | { kind: "picture"; file: string; data: string }
  | { kind: "agent"; task: string; name: string }
  | { kind: "tell"; words: string; name: string }
  /** A command the person did not allow. */
  | { kind: "refused"; command: string };

type HostItem = { item: unknown; phase: "started" | "completed" };
export type EngineRecord = { start: string[]; end: string[]; live: { start: HostItem | null; end: HostItem | null } };

const iso = (ms: number) => new Date(ms).toISOString();
const DEFAULT_MS = 400;
export const stepEnd = (step: Step, at: number) => at + ("id" in step ? step.ms ?? DEFAULT_MS : 0);

/** The prompt of the step's response, where a scene does not count it. */
const promptOf = (n: number) => 30_000 + n * 400;
const OUTPUT_TOKENS = 80;

function claude(step: Step, at: number, n: number, prompt = promptOf(n)): EngineRecord {
  const assistant = (content: object[]) => ({
    type: "assistant", uuid: `u-${n}`, timestamp: iso(at), requestId: `req-${n}`,
    message: { id: `m-${n}`, role: "assistant", content, usage: { input_tokens: 40, cache_read_input_tokens: prompt, cache_creation_input_tokens: 0, output_tokens: OUTPUT_TOKENS } },
  });
  if ("ask" in step) {
    return { start: [JSON.stringify({ type: "user", uuid: `u-${n}`, timestamp: iso(at), ...(step.sent ? { promptSource: "sdk" } : {}), message: { role: "user", content: step.pictures?.length
      ? [...(step.ask ? [{ type: "text", text: step.ask }] : []), ...step.pictures.map((data) => ({ type: "image", source: { type: "base64", media_type: "image/png", data } }))]
      : step.ask } })], end: [], live: { start: null, end: null } };
  }
  if ("say" in step) {
    const record = assistant([{ type: "text", text: step.say }]);
    return { start: [JSON.stringify(record)], end: [], live: { start: null, end: { item: record, phase: "completed" } } };
  }
  if ("think" in step) return { start: [JSON.stringify(assistant([{ type: "thinking", thinking: step.think, signature: "s" }]))], end: [], live: { start: null, end: null } };
  if ("record" in step) return { start: [JSON.stringify({ type: step.record, timestamp: iso(at), value: 21 })], end: [], live: { start: null, end: null } };
  if ("does" in step) {
    const { does } = step;
    const [name, input] = does.kind === "search" ? ["Grep", { pattern: does.what, path: does.where }]
      : does.kind === "edit" ? ["Edit", { file_path: does.file, old_string: does.was, new_string: does.now }]
      : does.kind === "web" ? ["WebSearch", { query: does.query }]
      : does.kind === "mcp" ? [`mcp__${does.server}__${does.tool}`, does.args]
      : does.kind === "plan" ? ["TodoWrite", { todos: does.steps.map((content, index) => ({ content, activeForm: content, status: index ? "pending" : "in_progress" })) }]
      : does.kind === "picture" ? ["Read", { file_path: does.file }]
      : does.kind === "agent" ? ["Agent", { description: does.task, prompt: does.task, name: does.name }]
      : does.kind === "tell" ? ["SendMessage", { to: does.name, summary: does.words, message: does.words }]
      : ["Bash", { command: does.command }];
    const content = does.kind === "picture" ? [{ type: "image", source: { type: "base64", media_type: "image/png", data: does.data } }]
      : does.kind === "refused" ? "The user doesn't want to proceed with this tool use." : step.out;
    return {
      start: [JSON.stringify(assistant([{ type: "tool_use", id: step.id, name, input }]))],
      end: [JSON.stringify({
        type: "user", uuid: `u-${n}-end`, timestamp: iso(stepEnd(step, at)),
        message: { role: "user", content: [{ type: "tool_result", tool_use_id: step.id, is_error: does.kind === "refused", content }] },
        ...(does.kind === "agent" ? { toolUseResult: { agentId: "native-1" } } : {}),
      })],
      live: { start: null, end: null },
    };
  }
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

type CodexLines = { response: (payload: object, ms?: number) => string; completed: (item: object, from?: number, to?: number) => string };

function codexDeed(id: string, does: Deed, out: string, { response, completed }: CodexLines, at: number, to: number): Pick<EngineRecord, "start" | "end"> {
  /* A tool called from a script: the script's own record goes around the item it made. */
  const item = (tool: string, input: unknown, value: object) => ({
    start: [response({ type: "custom_tool_call", id: `ctc-${id}`, status: "completed", call_id: `call_${id}`, name: "exec", input: `text(await tools.${tool}(${JSON.stringify(input)}));` })],
    end: [completed({ id: `exec-${id}`, status: "completed", ...value }, at, to),
      response({ type: "custom_tool_call_output", call_id: `call_${id}`, output: [{ type: "input_text", text: `Script completed\nWall time 0.4 seconds\nOutput:\n${out}` }] }, to)],
  });
  const call = (name: string, args: object, namespace?: string) => ({
    start: [response({ type: "function_call", call_id: id, name, arguments: JSON.stringify(args), ...(namespace ? { namespace } : {}) })],
    end: [response({ type: "function_call_output", call_id: id, output: out }, to)],
  });
  switch (does.kind) {
    case "search": return call("exec_command", { cmd: `rg -n ${JSON.stringify(does.what)} ${does.where}` });
    case "edit": return item("apply_patch", `*** Begin Patch\n*** Update File: ${does.file}\n@@\n-${does.was}\n+${does.now}\n*** End Patch`, { type: "FileChange", changes: { [does.file]: { type: "update", unified_diff: `@@ -1 +1 @@\n-${does.was}\n+${does.now}\n`, move_path: null } } });
    case "web": return item("web__run", { search_query: [{ q: does.query }] }, { type: "Extension", kind: "web.search", action: { type: "search" }, query: does.query, results: [{ title: out }] });
    case "mcp": return item(`mcp__${does.server}__${does.tool}`, does.args, { type: "McpToolCall", server: does.server, tool: does.tool, arguments: does.args, result: { content: [{ type: "text", text: out }] } });
    case "plan": return call("update_plan", { plan: does.steps.map((step, index) => ({ step, status: index ? "pending" : "in_progress" })) });
    case "picture": return item("view_image", { path: does.file }, { type: "ImageView", path: does.file });
    case "agent": {
      const { start, end } = call("spawn_agent", { task_name: does.name, message: does.task }, "collaboration");
      return { start: [...start, completed({ type: "SubAgentActivity", id, kind: "started", agent_thread_id: "native-1", agent_path: `/root/${does.name}` })], end };
    }
    case "tell": return call("send_message", { target: does.name, message: does.words }, "collaboration");
    case "refused": return item("exec_command", { cmd: does.command }, { type: "CommandExecution", command: ["/bin/bash", "-lc", does.command], cwd: "/workspace/demo", status: "declined" });
  }
}

function codex(step: Step, at: number, n: number): EngineRecord {
  const response = (payload: object, ms = at) => JSON.stringify({ type: "response_item", timestamp: iso(ms), payload });
  const completed = (item: object, from = at, to = at) => JSON.stringify({ type: "event_msg", timestamp: iso(to), payload: { type: "item_completed", turn_id: "turn-1", item, started_at_ms: from, completed_at_ms: to } });
  if ("ask" in step) {
    const text = step.sent ? `<!-- llv:structured-user dedup=${step.sent} origin=${step.by ? `agent sender=${step.by}` : "operator"} -->\n${step.ask}` : step.ask;
    return { start: [response({ type: "message", role: "user", content: [{ type: "input_text", text }, ...(step.pictures ?? []).map((data) => ({ type: "input_image", image_url: `data:image/png;base64,${data}` }))] })], end: [], live: { start: null, end: null } };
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
  if ("record" in step) return { start: [JSON.stringify({ type: step.record, timestamp: iso(at), payload: { value: 21 } })], end: [], live: { start: null, end: null } };
  const to = stepEnd(step, at);
  if ("does" in step) return { ...codexDeed(step.id, step.does, step.out, { response, completed }, at, to), live: { start: null, end: null } };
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

export const engineRecord = (engine: Engine, step: Step, at: number, n: number, prompt?: number): EngineRecord =>
  engine === "claude" ? claude(step, at, n, prompt) : codex(step, at, n);

/** A finished transcript of the steps, `gap` ms apart. `grown` says how much
    each call added to the context, and the engine's own usage then tells it. */
export function engineLines(engine: Engine, steps: readonly Step[], from: number, gap = 1500, grown?: Readonly<Record<string, number>>): string[] {
  let at = from;
  let prompt = 30_000;
  let total = 0;
  return steps.flatMap((step, n) => {
    const { start, end } = engineRecord(engine, step, at, n, grown ? prompt : undefined);
    at = stepEnd(step, at) + gap;
    if (!grown || "ask" in step || "record" in step) return [...start, ...end];
    const usage = JSON.stringify({ type: "event_msg", timestamp: iso(at - gap), payload: { type: "token_count", info: {
      last_token_usage: { input_tokens: prompt, output_tokens: OUTPUT_TOKENS }, total_token_usage: { total_tokens: total += prompt + OUTPUT_TOKENS },
    } } });
    prompt += OUTPUT_TOKENS + ("id" in step ? grown[step.id] ?? 0 : 0);
    return [...start, ...end, ...(engine === "codex" ? [usage] : [])];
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
