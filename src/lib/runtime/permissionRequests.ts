/**
 * Claude permission requests on a structured host (#2215), in the one shape
 * every reader shares: the host's state, the registry column, the board's
 * Needs-you item, `agent_activity` and the seat wake.
 *
 * Claude Code asks for a tool over `--permission-prompt-tool stdio` as a
 * `control_request` whose `request.subtype` is `can_use_tool`. It does so even
 * under `--permission-mode bypassPermissions` when its own safety check flags a
 * command — `decision_reason_type: "safetyCheck"`, `classifier_approvable:
 * false` — and the turn then waits for an answer that nothing used to give.
 * The fields read here are the ones the CLI sends (recorded in the host's own
 * event log): `tool_name`, `input`, `decision_reason`, `decision_reason_type`.
 *
 * Browser-safe: no filesystem and no process state, so the board's attention
 * model can import it.
 */

/** The `control_request` subtype Claude uses to ask for a tool. */
export const CLAUDE_TOOL_REQUEST_METHOD = "can_use_tool";

/** Tools whose `can_use_tool` request is a question for the operator rather
    than a permission. The transcript already surfaces them as a pending
    question or plan, so they are not listed as permission requests. */
const QUESTION_TOOLS: ReadonlySet<string> = new Set(["AskUserQuestion", "ExitPlanMode"]);

/** How long an attended request may wait before it is denied (#2215). */
export const ATTENDED_PERMISSION_TIMEOUT_MS = 10 * 60_000;

/** The line every automatic deny carries after the engine's own reason. */
export const NO_APPROVER_LINE = "No one can approve this here; rewrite the command so it does not need permission.";

const COMMAND_EXCERPT_CHARS = 300;
const REASON_CHARS = 500;
const TOOL_CHARS = 120;

/** One pending permission request, bounded. */
export interface PendingPermissionRequest {
  requestBinding?: string;
  /** The control request id; the answer names it. */
  id: string;
  tool: string;
  /** A bounded excerpt of what the tool would do: the command, the file, the URL. */
  command: string | null;
  /** The engine's `decision_reason`, verbatim within the bound. */
  reason: string | null;
  /** The engine's `decision_reason_type` (`safetyCheck`, `subcommandResults`, …). */
  reasonType: string | null;
  /** When the host received it, ISO. */
  since: string;
}

export interface PendingQuestionRequest {
  requestBinding?: string;
  id: string;
  /** The transcript tool use accepted by conversation_action answer. */
  toolUseId?: string;
  tool: string;
  questions: Array<{ prompt: string; options: string[]; multiSelect?: boolean }>;
  since: string;
}

type JsonObject = Record<string, unknown>;

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function text(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value : null;
}

function bounded(value: string, limit: number): string {
  return value.length > limit ? `${value.slice(0, limit - 1)}…` : value;
}

/** Whether a host attention is Claude asking for a tool (a permission or a question). */
export function isClaudeToolRequest(method: string): boolean {
  return method === CLAUDE_TOOL_REQUEST_METHOD;
}

/** The tool a `can_use_tool` request names, or null. */
export function toolRequestName(attention: unknown): string | null {
  const source = record(attention);
  return text(source?.tool_name) ?? text(source?.toolName) ?? text(source?.tool);
}

/** Whether a `can_use_tool` request is a permission for the operator to grant,
    as opposed to a question the transcript already surfaces. */
export function isPermissionRequest(attention: unknown): boolean {
  const tool = toolRequestName(attention);
  return tool !== null && !QUESTION_TOOLS.has(tool);
}

/** What the tool would do, in one bounded excerpt: the shell command, else the
    file or URL it targets, else its input serialized. */
export function permissionCommandExcerpt(input: unknown): string | null {
  const source = record(input);
  if (!source) return null;
  const named = text(source.command) ?? text(source.file_path) ?? text(source.notebook_path)
    ?? text(source.url) ?? text(source.path) ?? text(source.pattern);
  if (named) return bounded(named, COMMAND_EXCERPT_CHARS);
  let serialized: string;
  try { serialized = JSON.stringify(source); } catch { return null; }
  return serialized && serialized !== "{}" ? bounded(serialized, COMMAND_EXCERPT_CHARS) : null;
}

/** The bounded record of one `can_use_tool` permission request, or null when
    the attention is not one (a question tool, another control). */
export function pendingPermissionFrom(id: string, attention: unknown, since: string, requestBinding?: string): PendingPermissionRequest | null {
  if (!isPermissionRequest(attention)) return null;
  const source = record(attention)!;
  const reason = text(source.decision_reason);
  return {
    id,
    ...(requestBinding ? { requestBinding } : {}),
    tool: bounded(toolRequestName(attention)!, TOOL_CHARS),
    command: permissionCommandExcerpt(source.input),
    reason: reason ? bounded(reason, REASON_CHARS) : null,
    reasonType: text(source.decision_reason_type),
    since,
  };
}

/** The bounded operator-facing content of an AskUserQuestion request. */
export function pendingQuestionFrom(id: string, attention: unknown, since: string, requestBinding?: string): PendingQuestionRequest | null {
  const source = record(attention);
  const tool = toolRequestName(attention);
  if (tool === "ExitPlanMode" && requestBinding && typeof source?.tool_use_id === "string") {
    return { id, tool, toolUseId: source.tool_use_id, requestBinding, questions: [], since };
  }
  if (!source || tool !== "AskUserQuestion") return null;
  const input = record(source.input);
  const raw = Array.isArray(input?.questions) ? input.questions : Array.isArray(source.questions) ? source.questions : [];
  const questions = raw.slice(0, 7).flatMap((value) => {
    const question = record(value);
    const prompt = text(question?.question) ?? text(question?.prompt);
    if (!prompt) return [];
    // Match the transcript question card's option numbering for MCP answers.
    const options = Array.isArray(question?.options)
      ? question.options.slice(0, 6).flatMap(value => {
          const option = record(value);
          const label = text(option?.label);
          return label ? [label.trim()] : [];
        }).sort((a, b) => Number(/\(Recommended\)\s*$/i.test(b)) - Number(/\(Recommended\)\s*$/i.test(a)))
          .map(label => bounded(label, 256))
      : [];
    return [{ prompt: bounded(prompt, 512), options,
      ...(typeof question?.multiSelect === "boolean" ? { multiSelect: question.multiSelect } : {}) }];
  });
  const toolUseId = text(source.tool_use_id);
  return questions.length ? { id, ...(requestBinding ? { requestBinding } : {}), ...(toolUseId ? { toolUseId } : {}), tool, questions, since } : null;
}

export function normalizePendingQuestions(value: unknown): PendingQuestionRequest[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap<PendingQuestionRequest>((candidate) => {
    const source = record(candidate);
    const id = text(source?.id);
    const tool = text(source?.tool);
    const since = text(source?.since);
    const toolUseId = text(source?.toolUseId);
    const requestBinding = typeof source?.requestBinding === "string" && /^[a-f0-9]{64}$/.test(source.requestBinding)
      ? source.requestBinding : undefined;
    if (id && tool === "ExitPlanMode" && toolUseId && requestBinding && since) {
      return [{ id, tool, toolUseId, requestBinding, questions: [], since }];
    }
    if (!id || tool !== "AskUserQuestion" || !since || !Array.isArray(source?.questions)) return [];
    const questions = source.questions.slice(0, 7).flatMap(value => {
      const question = record(value);
      const prompt = text(question?.prompt);
      if (!prompt) return [];
      return [{ prompt: bounded(prompt, 512), options: Array.isArray(question?.options)
        ? question.options.slice(0, 6).flatMap(option => text(option) ? [bounded(text(option)!, 256)] : []) : [],
        ...(typeof question?.multiSelect === "boolean" ? { multiSelect: question.multiSelect } : {}) }];
    });
    return questions.length ? [{ id, ...(requestBinding ? { requestBinding } : {}), ...(toolUseId ? { toolUseId } : {}), tool, questions, since }] : [];
  });
}

/** The deny message an automatic answer carries: the engine's own reason,
    verbatim, then the one line that tells the agent what to do instead. */
export function permissionDenyMessage(reason: string | null): string {
  return reason ? `${reason}\n${NO_APPROVER_LINE}` : NO_APPROVER_LINE;
}

/** The `can_use_tool` answer that denies the request with `message`. */
export function permissionDenyResolution(message: string): { behavior: "deny"; message: string } {
  return { behavior: "deny", message };
}

/** One line naming the request: tool, command excerpt, reason. */
export function permissionHeadline(request: Pick<PendingPermissionRequest, "tool" | "command" | "reason">): string {
  const command = request.command ? `: ${request.command.replace(/\s+/g, " ").trim()}` : "";
  const reason = request.reason ? ` — ${request.reason.replace(/\s+/g, " ").trim()}` : "";
  return `${request.tool}${command}${reason}`;
}

/** A persisted list, validated: anything that is not a well-formed request is dropped. */
export function normalizePendingPermissions(value: unknown): PendingPermissionRequest[] {
  if (!Array.isArray(value)) return [];
  const requests: PendingPermissionRequest[] = [];
  for (const candidate of value) {
    const source = record(candidate);
    if (!source || !text(source.id) || !text(source.tool) || !text(source.since)) continue;
    requests.push({
      id: source.id as string,
      ...(typeof source.requestBinding === "string" && /^[a-f0-9]{64}$/.test(source.requestBinding) ? { requestBinding: source.requestBinding } : {}),
      tool: source.tool as string,
      command: text(source.command),
      reason: text(source.reason),
      reasonType: text(source.reasonType),
      since: source.since as string,
    });
  }
  return requests;
}

/** The native tool use one pending question or plan answers: the host's
    request id beside the `tool_use_id` the transcript names it by. The answer
    path binds to it, so an answer the caller built from one transcript
    question never reaches a request the host raised after it. */
export interface PendingToolUse {
  requestBinding?: string;
  id: string;
  toolUseId: string;
}

/** The binding of a `can_use_tool` question or plan, or null for a
    permission, another control, or a request that names no tool use. */
export function pendingToolUseFrom(id: string, attention: unknown, requestBinding?: string): PendingToolUse | null {
  const tool = toolRequestName(attention);
  if (tool === null || !QUESTION_TOOLS.has(tool)) return null;
  const toolUseId = text(record(attention)?.tool_use_id);
  return toolUseId ? { id, toolUseId, ...(requestBinding ? { requestBinding } : {}) } : null;
}

/** A persisted list, validated: anything that is not a well-formed binding is dropped. */
export function normalizePendingToolUses(value: unknown): PendingToolUse[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((candidate) => {
    const source = record(candidate);
    const id = text(source?.id);
    const toolUseId = text(source?.toolUseId);
    const binding = source?.requestBinding;
    return id && toolUseId ? [{ id, toolUseId, ...(typeof binding === "string" && /^[a-f0-9]{64}$/.test(binding) ? { requestBinding: binding } : {}) }] : [];
  });
}
