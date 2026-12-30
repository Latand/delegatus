import type { DiffModel } from "../diff";
import { taskText } from "../toolMeaning";
import { commandFacts, editFacts, fileName, label, mcpFacts, text, webFacts, type AgentAct, type Args, type CallFacts } from "./call";

/* The Codex adapter: function calls, custom tools and thread items of Codex,
   in the transcript and in the live turn. */

/** Codex names one agent operation three ways: a function call, a thread item
    and an app-server item. */
const AGENT_ACTS: Record<string, AgentAct> = {
  spawnagent: "start", started: "start",
  sendmessage: "message", sendinput: "message", followuptask: "message", interacted: "message", resumeagent: "message",
  wait: "wait", waitagent: "wait",
  closeagent: "stop", interruptagent: "stop",
  subagentactivity: "update", listagents: "update", completed: "update", failed: "update",
};
const plain = (value: unknown): string => text(value).replace(/[_\s-]/g, "").toLowerCase();

/** The last part of an agent's path or name; an id says nothing to a reader. */
function agentName(value: unknown): string {
  const name = text(value).split("/").filter(Boolean).pop() ?? "";
  return /^[0-9a-f-]{16,}$/i.test(name) ? "" : label(name, 60);
}

export function codexCall(tool: string, args: Args, diff?: DiffModel): CallFacts {
  const mcp = mcpFacts(tool);
  if (mcp) return mcp;
  const act = tool === "wait" && (args.cell_id !== undefined || args.session_id !== undefined) ? undefined
    : AGENT_ACTS[plain(args.action)] ?? AGENT_ACTS[plain(args.activity)] ?? AGENT_ACTS[plain(tool)];
  if (act) {
    const prompt = args.message ?? args.prompt;
    /* Encrypted task text has no readable words, and none are invented. */
    const task = taskText(prompt) === prompt ? label(prompt) : "";
    return { kind: "agent", act, task, name: agentName(args.task_name ?? args.agent_path ?? args.target) };
  }
  switch (tool) {
    case "exec_command": case "shell": case "local_shell": case "command": return commandFacts(args.cmd ?? args.command);
    case "apply_patch": return editFacts(diff);
    case "exec": case "functions.exec": return { kind: "script", does: "", more: 0 };
    case "wait": case "wait_for_check": return { kind: "background", act: "output", what: "" };
    case "write_stdin": return { kind: "background", act: text(args.chars) ? "input" : "output", what: "" };
    case "sleep": case "clock.sleep": return { kind: "background", act: "pause", what: "" };
    case "WebSearch": case "web_search": case "web__run": return webFacts(args.query, "");
    case "WebFetch": return webFacts("", args.url);
    case "update_plan": return { kind: "plan" };
    case "view_image": case "imageView": return { kind: "picture", act: "view", what: fileName(args.path) };
    case "imagegen": case "imageGeneration": case "image_gen.generation": return { kind: "picture", act: "make", what: label(args.prompt) };
    case "request_user_input": {
      const first = Array.isArray(args.questions) ? args.questions[0] as Args | undefined : undefined;
      return { kind: "question", what: label(first?.question) };
    }
    default: return { kind: "other", tool: label(tool, 80) };
  }
}

/* Codex's own state, usage and stream bookkeeping. Each either repeats a record
   the feed draws (`patch_apply_end`) or says nothing about the conversation. A
   type outside this list is shown. */
const BOOKKEEPING = new Set([
  "command_execution_output_delta", "file_change_output_delta", "file_change_patch_updated",
  "inter_agent_communication_metadata", "patch_apply_end", "session_meta", "sub_agent_activity",
  "task_started", "thread_name_updated", "thread_settings_applied", "token_count", "token_usage_record",
  "tool_search_call", "tool_search_output", "turn_context", "web_search_end", "world_state",
]);
export const isCodexBookkeeping = (type: string): boolean => BOOKKEEPING.has(type);

function object(value: unknown): Args | null {
  if (value && typeof value === "object" && !Array.isArray(value)) return value as Args;
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Args;
  } catch { /* free-form input */ }
  return value ? { input: value } : null;
}

/* A thread item holds the call and its outcome in one record; these are the
   outcome and the envelope. */
const NOT_INPUT = new Set([
  "type", "id", "status", "result", "results", "error", "failure", "success", "duration", "durationMs", "aggregated_output",
  "aggregatedOutput", "stdout", "stderr", "output", "exit_code", "exitCode", "content_items", "contentItems", "formatted_output",
  "process_id", "processId", "agentsStates", "agents_states", "parsed_cmd", "commandActions",
]);

/** The call's own arguments, as the engine recorded them. */
export function codexInput(record: Args): Args | null {
  const payload = object(record.payload);
  if (!payload) return null;
  const item = object(payload.item) ?? payload;
  const given = object(item.arguments) ?? object(item.input) ?? object(item.action) ?? object((object(item.invocation) ?? {}).arguments);
  if (given) return given;
  if (item === payload && !text(item.id)) return null;
  const entries = Object.entries(item).filter(([key, value]) => !NOT_INPUT.has(key) && value !== null && value !== undefined && value !== "");
  return entries.length ? Object.fromEntries(entries) : null;
}
