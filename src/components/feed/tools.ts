import { getLocale, translate } from "@/lib/i18n";
import { redactSecrets } from "@/lib/review";
import { harnessKind } from "@/lib/wakeup";

import type { GlyphName } from "../icons";
import { feedCopy, taskText } from "./toolMeaning";
import { formatStdinKeys } from "./ansi";
import { normalizeEdit, type DiffModel } from "./diff";
import { boundedToolArguments, SENSITIVE_RECORD_KEY } from "./toolRedaction";

/* The source-agnostic tool taxonomy (issue #9 §3). One pure summarizer turns a
   raw (tool, args) pair from any engine into a canonical family, an icon, a
   language-neutral summary, and a small set of redacted argument chips. It is
   total: any `Record<string, unknown>` yields a valid result and never throws. */

/** The engines a rendered row can be attributed to. Background-task job logs
    render Codex-shaped rows under the `shell` engine, so `shell` is not a
    member: every row this taxonomy produces belongs to one of these. */
export type FeedEngine = "claude" | "codex" | "openclaw" | "copilot" | "antigravity" | "opencode";

export type ToolFamily = "shell" | "read" | "write" | "edit" | "search" | "web" | "spawn" | "plan" | "mcp" | "other";

export const TOOL_FAMILIES: readonly ToolFamily[] = ["shell", "read", "write", "edit", "search", "web", "spawn", "plan", "mcp", "other"];

export type ArgChip = { label?: string; value: string };

export interface ToolSummary {
  family: ToolFamily;
  icon: GlyphName;
  summary: string;
  chips: ArgChip[];
}

const SUMMARY_MAX = 160;
const CHIP_MAX = 120;

const tr = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) => translate(getLocale(), key, params);

export function familyLabelKey(family: ToolFamily): string {
  return `tools.family.${family}`;
}

const FAMILY_ICON: Record<ToolFamily, GlyphName> = {
  shell: "shell",
  read: "file",
  write: "file",
  edit: "edit",
  search: "search",
  web: "web",
  spawn: "spawn",
  plan: "plan",
  mcp: "tool",
  other: "tool",
};

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function num(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() && Number.isFinite(Number(value))) return Number(value);
  return undefined;
}

/** A session/cell id that may arrive as a number (write_stdin's `session_id`) or
    a string (wait's `cell_id`), coerced to a display string. */
function idOf(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return "";
}

function basename(path: string): string {
  const clean = path.replace(/[/\\]+$/, "");
  const seg = clean.split(/[/\\]/).pop() ?? clean;
  return seg || clean;
}

/** First non-empty string value in an args record — the generic fallback arg. */
function firstStringArg(args: Record<string, unknown>): string {
  for (const value of Object.values(args)) {
    if (typeof value === "string" && value.trim()) return value;
  }
  return "";
}

function cap(text: string, max: number): string {
  const trimmed = text.replace(/\s+/g, " ").trim();
  return trimmed.length > max ? trimmed.slice(0, max - 1) + "…" : trimmed;
}

function summaryOf(text: string): string {
  return cap(redactSecrets(text), SUMMARY_MAX);
}

function chip(value: string, label?: string): ArgChip {
  const protectedValue = label ? redactSecrets(`${label}=${value}`) : redactSecrets(value);
  const redacted = cap(label && protectedValue.startsWith(`${label}=`) ? protectedValue.slice(label.length + 1) : protectedValue, CHIP_MAX);
  return label ? { label, value: redacted } : { value: redacted };
}

/* The leading boilerplate a one-line label folds away so the real command reads
   first (#1938): PATH exports, `cd … &&`, a shell wrapper (`sh -c`, `bash -lc`,
   `/usr/bin/zsh -lc`), a proxy in front of one (`<tool> proxy sh -c '…'`), the
   outer quote pair such a wrapper leaves behind, and the environment
   assignments in front of the program (`env A=1 B=2 cmd`, `A=1 cmd`).

   Purely lexical: nothing here evaluates a shell, every pattern is anchored at
   the head of what is left, and a value whose syntax the scanner cannot read
   with certainty is refused outright, so `env T=$(mktemp -d) bun test` keeps
   its whole label instead of being cut at the space inside the substitution.

   Bounded by budget, not only by termination, because the caller hands this
   uncapped commands and the display limits are applied after it: every prefix
   pattern carries its own length bound, an assignment is scanned inside a
   FOLD_PREFIX_WINDOW, at most FOLD_PASSES prefixes are folded in all, and the
   one scan that can span a whole region — the outer quote pair — draws on a
   single FOLD_CHAR_BUDGET. Exhausting a budget stops the fold where it stands:
   what was folded before that point was read in full, and everything left is
   kept verbatim. */
const FOLD_PASSES = 24;
const FOLD_PREFIX_WINDOW = 512;
const FOLD_CHAR_BUDGET = 1 << 16;

const EXPORT_PATH = /export PATH=[^;\n]{1,256};\s{0,8}/y;
const CD_PREFIX = /cd\s{1,8}\S{1,256}\s{0,8}&&\s{0,8}/y;
const SHELL_WRAPPER = /\/?(?:[\w.-]{1,64}\/){0,8}(?:ba|z|da|k|c)?sh\s{1,8}-[a-zA-Z]{0,8}c\s{1,8}/y;
const PROXY_WRAPPER = /[\w.@-]{1,64}\s{1,8}proxy\s{1,8}(?=\/?(?:[\w.-]{1,64}\/){0,8}(?:ba|z|da|k|c)?sh\s{1,8}-[a-zA-Z]{0,8}c\s)/y;
const ENV_KEYWORD = /env\s{1,8}/y;
const ASSIGNMENT_NAME = /[A-Za-z_][A-Za-z0-9_]{0,255}=/y;
const HEREDOC = /^([\w./-]{1,128}(?:\s+-)?)\s*<<\s*['"]?(\w{1,64})['"]?/;

/** Index just past a sticky pattern matched at `at`, or -1 when it is not there. */
function matchAt(pattern: RegExp, cmd: string, at: number): number {
  pattern.lastIndex = at;
  const hit = pattern.exec(cmd);
  return hit ? at + hit[0].length : -1;
}

/** Index just past the quote run opened at `at`, or -1 when it never closes
    inside the window — or when a backslash inside a double-quoted run makes the
    next character's meaning an interpretation this scanner will not make. A
    single-quoted run has no escapes in the shell, so a backslash inside one is
    an ordinary character and the first `'` still closes it. */
function quoteRunEnd(cmd: string, at: number, limit: number): number {
  const quote = cmd[at];
  for (let i = at + 1; i < limit; i += 1) {
    if (quote === '"' && cmd[i] === "\\") return -1;
    if (cmd[i] === quote) return i + 1;
  }
  return -1;
}

/** Index just past a balanced `(…)` or `{…}` opened at `at`, skipping quoted
    runs, or -1 when it does not close inside the window or holds a backslash
    escape or a backquote — the same syntax `envAssignmentEnd` refuses outside a
    substitution, refused inside one too rather than counted as a bracket. */
function balancedEnd(cmd: string, at: number, limit: number, open: string, close: string): number {
  let depth = 0;
  for (let i = at; i < limit; i += 1) {
    const ch = cmd[i];
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i + 1;
    } else if (ch === "\\" || ch === "`") return -1;
    else if (ch === "'" || ch === '"') {
      const closed = quoteRunEnd(cmd, i, limit);
      if (closed < 0) return -1;
      i = closed - 1;
    }
  }
  return -1;
}

/** Index just past one `NAME=value` assignment and the whitespace behind it, or
    -1 when there is no assignment at `at`, when its value uses syntax this
    scanner will not guess at (a backquote, a backslash escape, an unterminated
    quote, substitution or expansion), or when nothing follows it inside the
    window. Refusing is what leaves the raw command as the label. */
function envAssignmentEnd(cmd: string, at: number, limit: number): number {
  const named = matchAt(ASSIGNMENT_NAME, cmd, at);
  if (named < 0 || named > limit) return -1;
  let i = named;
  while (i < limit) {
    const ch = cmd[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") break;
    if (ch === "'" || ch === '"') {
      const closed = quoteRunEnd(cmd, i, limit);
      if (closed < 0) return -1;
      i = closed;
      continue;
    }
    if (ch === "$" && (cmd[i + 1] === "(" || cmd[i + 1] === "{")) {
      const closed = cmd[i + 1] === "(" ? balancedEnd(cmd, i + 1, limit, "(", ")") : balancedEnd(cmd, i + 1, limit, "{", "}");
      if (closed < 0) return -1;
      i = closed;
      continue;
    }
    if (ch === "`" || ch === "\\") return -1;
    i += 1;
  }
  if (i >= limit) return -1;
  let after = i;
  while (after < limit && /\s/.test(cmd[after])) after += 1;
  return after < limit ? after : -1;
}

/* Strips that boilerplate from a shell command for the summary line. The full
   command is retained separately by the caller for the expanded view, and a
   fold that consumes everything (an unfamiliar shape the patterns read wrong)
   falls back to the raw command rather than to an empty label. */
export function cleanShellCommand(cmd: string): string {
  let start = 0;
  let end = cmd.length;
  let budget = FOLD_CHAR_BUDGET;
  for (let pass = 0; pass < FOLD_PASSES; pass += 1) {
    const fromStart = start;
    const fromEnd = end;
    for (const pattern of [EXPORT_PATH, CD_PREFIX, PROXY_WRAPPER, SHELL_WRAPPER]) {
      const next = matchAt(pattern, cmd, start);
      if (next > start && next <= end) start = next;
    }
    // The outer quote pair a wrapper leaves behind, dropped only when that
    // quote never reappears unescaped inside it.
    const quote = cmd[start];
    if (end - start >= 2 && (quote === '"' || quote === "'") && cmd[end - 1] === quote && end - start <= budget) {
      budget -= end - start;
      let reopened = false;
      for (let i = start + 1; i < end - 1 && !reopened; i += 1) reopened = cmd[i] === quote && cmd[i - 1] !== "\\";
      if (!reopened) {
        start += 1;
        end -= 1;
      }
    }
    // `env` counts as boilerplate only when assignments actually follow it.
    const afterEnv = matchAt(ENV_KEYWORD, cmd, start);
    if (afterEnv > start && afterEnv <= end && envAssignmentEnd(cmd, afterEnv, Math.min(end, afterEnv + FOLD_PREFIX_WINDOW)) > 0) start = afterEnv;
    const afterAssignment = envAssignmentEnd(cmd, start, Math.min(end, start + FOLD_PREFIX_WINDOW));
    if (afterAssignment > start && afterAssignment <= end) start = afterAssignment;
    if (start === fromStart && end === fromEnd) break;
  }
  const body = cmd.slice(start, end);
  const heredoc = body.match(HEREDOC);
  const label = heredoc ? `${heredoc[1].trim()} «heredoc»` : body;
  return label.replace(/\s+/g, " ").trim() || cmd.replace(/\s+/g, " ").trim();
}

const SHELL_TOOLS = new Set(["Bash", "exec_command", "shell", "local_shell", "run_command"]);
const READ_TOOLS = new Set(["Read"]);
const WRITE_TOOLS = new Set(["Write"]);
const EDIT_TOOLS = new Set(["Edit", "MultiEdit", "NotebookEdit", "apply_patch"]);
const SEARCH_TOOLS = new Set(["Grep", "Glob"]);
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);
const SPAWN_TOOLS = new Set(["Task", "Agent", "Workflow", "Skill", "spawn_agent", "followup_task", "send_message", "wait_agent", "subagent_activity"]);
const PLAN_TOOLS = new Set(["TodoWrite", "TaskCreate", "TaskUpdate", "EnterPlanMode", "ExitPlanMode"]);

/** Claude Code fetching tool definitions. It does no work the operator asked
    for, so no surface lists it: the raw transcript keeps it for agents. */
export function isToolSchemaLoader(tool: string): boolean {
  return tool === "ToolSearch";
}

export function familyOf(tool: string): ToolFamily {
  if (/^mcp__/.test(tool)) return "mcp";
  if (SHELL_TOOLS.has(tool)) return "shell";
  if (READ_TOOLS.has(tool)) return "read";
  if (WRITE_TOOLS.has(tool)) return "write";
  if (EDIT_TOOLS.has(tool)) return "edit";
  if (SEARCH_TOOLS.has(tool)) return "search";
  if (WEB_TOOLS.has(tool)) return "web";
  if (SPAWN_TOOLS.has(tool)) return "spawn";
  if (PLAN_TOOLS.has(tool)) return "plan";
  return "other";
}

function diffCounts(diff: DiffModel): { added: number; removed: number } {
  let added = 0;
  let removed = 0;
  for (const file of diff.files) {
    added += file.added;
    removed += file.removed;
  }
  return { added, removed };
}

function readSummary(args: Record<string, unknown>): { summary: string; chips: ArgChip[] } {
  const path = str(args.file_path ?? args.path);
  if (!path) return { summary: tr("tools.read"), chips: [] };
  const base = basename(path);
  const start = num(args.offset);
  const limit = num(args.limit);
  const range = start !== undefined ? (limit !== undefined ? `:${start}–${start + limit}` : `:${start}`) : "";
  return { summary: `${tr("tools.read")} ${base}${range ? ` · ${range}` : ""}`, chips: [chip(path)] };
}

function editSummary(diff: DiffModel): { summary: string; chips: ArgChip[] } {
  const { added, removed } = diffCounts(diff);
  const counts = `+${added} −${removed}`;
  const files = diff.files;
  if (files.length === 0) return { summary: tr("tools.edit"), chips: [] };
  const chips = files.slice(0, 4).map((file) => chip(file.path));
  if (files.length === 1) {
    return { summary: `${tr("tools.edit")} ${basename(files[0].path)} · ${counts}`, chips };
  }
  return { summary: `${tr("tools.edit")} · ${tr("tools.files", { count: files.length })} · ${counts}`, chips };
}

function shortUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const tail = `${parsed.host}${parsed.pathname}`.replace(/\/$/, "");
    return tail.length > 80 ? tail.slice(0, 79) + "…" : tail;
  } catch {
    return url.length > 80 ? url.slice(0, 79) + "…" : url;
  }
}

/**
 * The one entry point: canonical family, icon, summary, chips for any tool.
 * `precomputedDiff` lets the caller share the diff it already built for the
 * body; when absent, edit/write recompute it locally for the count summary.
 */
export function summarizeTool(
  tool: string,
  args: Record<string, unknown>,
  engine: FeedEngine,
  precomputedDiff?: DiffModel,
): ToolSummary {
  const family = familyOf(tool);
  const icon = FAMILY_ICON[family];
  const build = (summary: string, chips: ArgChip[] = []): ToolSummary => ({ family, icon, summary: summaryOf(summary), chips: chips.slice(0, 4) });

  if (["spawn_agent", "followup_task", "send_message", "subagent_activity", "wait_agent"].includes(tool)) {
    const target = str(args.target ?? args.task_name ?? args.agent_path ?? args.id);
    const message = taskText(args.message ?? args.prompt);
    const action = tool === "followup_task" ? feedCopy("Follow up", "Продовжити завдання")
      : tool === "spawn_agent" ? feedCopy("Start agent", "Запустити агента")
      : tool === "send_message" ? feedCopy("Message agent", "Написати агенту")
      : tool === "wait_agent" ? feedCopy("Wait for agents", "Очікування агентів")
      : feedCopy("Agent", "Агент");
    return build([action, target, message].filter(Boolean).join(" · "), target ? [chip(target)] : []);
  }

  /* Codex interactive-shell control tools (issue #141): render as shell-family
     cards. write_stdin shows the actual keys sent; wait shows the session it is
     tailing — both instead of an opaque "session_id" blob. */
  if (tool === "write_stdin") {
    const session = idOf(args.session_id ?? args.cell_id);
    const chars = str(args.chars);
    /* A poll is exactly an empty payload (no bytes sent); any keystroke — even a
       lone space — is rendered, never mistaken for a poll (finding 2 / #141). */
    const detail = chars.length === 0 ? tr("tools.stdinPoll") : formatStdinKeys(chars);
    const summary = session ? `${tr("tools.stdin")} → ${session} · ${detail}` : `${tr("tools.stdin")} · ${detail}`;
    return { family: "shell", icon: FAMILY_ICON.shell, summary: summaryOf(summary), chips: session ? [chip(session, tr("tools.session"))] : [] };
  }
  if (tool === "wait") {
    const session = idOf(args.cell_id ?? args.session_id);
    const summary = session ? `${tr("tools.wait")} · ${session}` : tr("tools.wait");
    return { family: "shell", icon: FAMILY_ICON.shell, summary: summaryOf(summary), chips: session ? [chip(session, tr("tools.session"))] : [] };
  }

  /* Harness self-scheduling tools (issue #161): render a human summary so their
     arguments read as prose and never as a raw JSON blob. ScheduleWakeup gets a
     dedicated countdown card upstream (see WakeupCard); this summary is its
     collapsed/fallback line and the whole treatment for CronCreate/Monitor. */
  const harness = harnessKind(tool);
  if (harness) {
    if (harness === "wakeup") {
      const reason = str(args.reason);
      const summary = reason ? `${tr("tools.wakeup")} · ${reason}` : tr("tools.wakeup");
      return { family: "plan", icon: "clock", summary: summaryOf(summary), chips: [] };
    }
    if (harness === "cron") {
      const schedule = str(args.schedule ?? args.cron ?? args.interval ?? args.when);
      const label = str(args.name ?? args.prompt ?? args.task ?? args.description);
      const detail = [schedule, label].filter(Boolean).join(" · ");
      const summary = detail ? `${tr("tools.cron")} · ${detail}` : tr("tools.cron");
      const chips: ArgChip[] = [];
      if (schedule) chips.push(chip(schedule, tr("tools.schedule")));
      return { family: "plan", icon: "clock", summary: summaryOf(summary), chips };
    }
    // monitor
    const target = str(args.reason ?? args.until ?? args.description ?? args.target) || firstStringArg(args);
    const summary = target ? `${tr("tools.monitor")} · ${target}` : tr("tools.monitor");
    return { family: "plan", icon: "clock", summary: summaryOf(summary), chips: [] };
  }

  switch (family) {
    case "shell": {
      // Codex shells carry the command under `cmd`, Claude's Bash under `command`.
      const cmd = engine === "codex" ? str(args.cmd ?? args.command) : str(args.command ?? args.cmd);
      return build(cleanShellCommand(cmd) || tool, []);
    }
    case "read": {
      const { summary, chips } = readSummary(args);
      return build(summary, chips);
    }
    case "write": {
      const content = str(args.content ?? args.new_string);
      const path = str(args.file_path ?? args.path);
      const lines = content ? content.split("\n").length : 0;
      const base = path ? basename(path) : "";
      const summary = base ? `${tr("tools.write")} ${base} · ${tr("tools.lines", { count: lines })}` : tr("tools.write");
      return build(summary, path ? [chip(path)] : []);
    }
    case "edit": {
      const diff = precomputedDiff ?? normalizeEdit(tool, args);
      const { summary, chips } = editSummary(diff);
      return build(summary, chips);
    }
    case "search": {
      const pattern = str(args.pattern ?? args.query ?? args.regex);
      const path = str(args.path ?? args.glob ?? args.include);
      const summary = pattern ? `"${pattern}"${path ? ` · ${path}` : ""}` : tool;
      const chips: ArgChip[] = [];
      if (pattern) chips.push(chip(pattern));
      if (path) chips.push(chip(path));
      return build(summary, chips);
    }
    case "web": {
      const url = str(args.url);
      if (url) return build(shortUrl(url), [chip(url)]);
      const query = str(args.query);
      return build(query ? `"${query}"` : tool, query ? [chip(query)] : []);
    }
    case "spawn": {
      const label = str(args.subagent_type ?? args.agentType ?? args.skill ?? args.command ?? args.name ?? args.type);
      const desc = str(args.description ?? args.prompt ?? args.task);
      const summary = [label, desc].filter(Boolean).join(" · ") || tool;
      const chips: ArgChip[] = [];
      if (label) chips.push(chip(label));
      if (desc) chips.push(chip(desc));
      return build(summary, chips);
    }
    case "plan": {
      const todos = Array.isArray(args.todos) ? args.todos.length : undefined;
      const detail = todos !== undefined ? tr("tools.items", { count: todos }) : firstStringArg(args);
      const summary = detail ? `${tool} · ${detail}` : tool;
      return build(summary, detail ? [chip(detail)] : []);
    }
    case "mcp": {
      const parts = tool.replace(/^mcp__/, "").split("__");
      const server = parts[0] ?? tool;
      const name = parts.slice(1).join("__") || tool;
      const meaningful = Object.entries(boundedToolArguments(args)).filter(([key, value]) =>
        !["clientRequestId", "request_id", "call_id"].includes(key) && value !== null && value !== undefined);
      const key = meaningful.find(([name, value]) => typeof value === "string" && !SENSITIVE_RECORD_KEY.test(name))?.[1];
      const summary = `${server} · ${name}${key ? ` · ${key}` : ""}`;
      return build(summary, meaningful.slice(0, 4).map(([key, value]) =>
        chip(typeof value === "string" ? value : JSON.stringify(value), key)));
    }
    default: {
      const first = firstStringArg(args);
      return build(first ? `${tool}: ${first}` : tool, first ? [chip(first)] : []);
    }
  }
}
