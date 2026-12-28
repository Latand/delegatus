import type { DiffModel } from "../diff";
import { commandFacts, editFacts, label, listFacts, mcpFacts, readFacts, searchFacts, text, webFacts, type Args, type CallFacts } from "./call";

/* The Claude adapter: tool names and arguments of Claude Code, and of the
   engines whose records the reader already brings to the same names. */

const count = (value: unknown): number | undefined => {
  const n = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
};

export function claudeCall(tool: string, args: Args, diff?: DiffModel): CallFacts {
  const mcp = mcpFacts(tool);
  if (mcp) return mcp;
  switch (tool) {
    case "Bash": case "shell": case "exec_command": case "run_command": return commandFacts(args.command ?? args.cmd, args.description);
    case "Read": case "view": {
      const file = args.file_path ?? args.path;
      return /\.(?:png|jpe?g|gif|webp)$/i.test(text(file))
        ? { kind: "picture", act: "view", what: label(text(file).split("/").pop(), 120) }
        : readFacts(file, count(args.offset), count(args.limit));
    }
    case "Edit": case "MultiEdit": case "Write": case "NotebookEdit": case "apply_patch":
      return editFacts(diff, args.file_path ?? args.notebook_path ?? args.path);
    case "Grep": return searchFacts(args.pattern, args.path ?? args.glob);
    case "Glob": return listFacts(args.pattern);
    case "WebSearch": case "web_search": return webFacts(args.query, "");
    case "WebFetch": case "web_fetch": return webFacts("", args.url);
    case "Task": case "Agent": return { kind: "agent", act: "start", task: label(args.description ?? args.prompt), name: label(args.name ?? args.subagent_type, 60) };
    case "SendMessage": return { kind: "agent", act: "message", task: label(args.summary ?? args.message), name: label(args.to ?? args.recipient, 60) };
    case "TaskOutput": case "AgentOutputTool": case "BashOutput": return { kind: "background", act: "output", what: "" };
    case "TodoWrite": case "TaskCreate": case "TaskUpdate": case "TaskList": case "TaskGet": case "EnterPlanMode": case "ExitPlanMode": return { kind: "plan" };
    case "Monitor": return { kind: "background", act: "watch", what: label(args.description ?? args.reason ?? args.until) };
    case "TaskStop": case "KillShell": return { kind: "background", act: "stop", what: "" };
    case "ScheduleWakeup": return { kind: "background", act: "wake", what: label(args.reason) };
    case "CronCreate": case "CronDelete": case "CronList": return { kind: "background", act: "schedule", what: label(args.description ?? args.prompt) };
    case "AskUserQuestion": {
      const first = Array.isArray(args.questions) ? args.questions[0] as Args | undefined : undefined;
      return { kind: "question", what: label(first?.question) };
    }
    case "Skill": return { kind: "skill", name: label(args.skill ?? args.command, 80) };
    default: return { kind: "other", tool: label(tool, 80) };
  }
}

/* Records Claude Code writes for itself: state it reads back, reminders it adds
   to the prompt, usage it counts. Nothing the agent said or did is among them.
   A type outside this list is shown. */
const BOOKKEEPING = new Set([
  "agent-color", "agent-name", "agent-setting", "ai-title", "api-request", "api-request-blob", "api-request-route",
  "api-request-shape", "atis-latch", "attachment", "bridge-session", "call-started", "cost-state", "custom-title",
  "data-flow-incomplete", "data-flow-records", "derived-from", "file-history-snapshot", "last-prompt", "mode",
  "permission-mode", "pr-link", "progress", "queue-operation", "session-owner", "summary", "tag", "tools-used",
]);
const BOOKKEEPING_EVENTS = new Set(["stop_hook_summary", "turn_duration", "local_command", "away_summary", "file_snapshot", "microcompact_boundary"]);

export function isClaudeBookkeeping(record: Args): boolean {
  if (record.type === "system") return BOOKKEEPING_EVENTS.has(text(record.subtype));
  return BOOKKEEPING.has(text(record.type));
}

/** The call's own arguments, as the engine recorded them. */
export function claudeInput(record: Args, id: string): Args | null {
  const content = (record.message as Args | undefined)?.content;
  if (!Array.isArray(content)) return null;
  const part = (content as Args[]).find((candidate) => candidate?.id === id);
  const input = part?.input ?? part?.arguments;
  return input && typeof input === "object" && !Array.isArray(input) ? input as Args : null;
}
