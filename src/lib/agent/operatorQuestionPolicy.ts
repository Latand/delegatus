import crypto from "node:crypto";
import { ROLE_WRITE_BOUNDARIES } from "@/lib/mcp/toolAllowlist";
import type { LaunchedWorker } from "./launchedWorker";
import { codexProcessCleanupConfig } from "./processCleanupPolicy";

const QUESTION_MATCHER = "request_user_input|request_user_input_async|send_user_message_async";
const QUESTION_DENIAL = "Orchestrator operator decisions require a Delegatus form. Use publish_prototype_review: 3–7 questions with a task, 1–7 without a task. Chat and reports point to the form.";
/** The name the model calls and the hook receives in Codex 0.178.0, in direct
 * and code mode alike. Codex matches a plain name exactly. */
const WORKER_MESSAGE_MATCHER = "send_message_to_user_async";

function workerMessageDenial(worker: LaunchedWorker): string {
  const boundary = ROLE_WRITE_BOUNDARIES.get(worker.agentRole ?? "");
  // Naming send_message to a role Delegatus refuses it would end in a second refusal.
  if (boundary && !boundary.permit("send_message", {}).allowed)
    return `Nothing was sent: this tool only writes into your own transcript, and your role sends no messages. ${boundary.report}`;
  const id = worker.launcherConversationId;
  const launcher = id && /^conversation_[A-Za-z0-9_-]+$/.test(id)
    ? `the conversation that launched you (conversationId ${id})`
    : "the conversation that launched you (for a pipeline stage, srcConversationId in get_pipeline with full:true)";
  return `Nothing was sent: this tool only writes into your own transcript. Send the text with the Delegatus MCP tool send_message to ${launcher}, then verify delivery with message_receipt and the returned operationId. Use stage_report only to finish a pipeline stage.`;
}

/** Adds one trusted denial behind the existing cleanup hook. Session flags
 * carry the whole list, so neither policy replaces the other. */
function codexDenialPolicy(home: string | undefined, matcher: string, denial: string) {
  const config = codexProcessCleanupConfig(home);
  const command = `printf '%s\\n' '${denial.replaceAll("'", "'\\''")}' >&2; exit 2`;
  const handler = { async: false, command, timeout: 10, type: "command" };
  const group = { hooks: [handler], matcher };
  const index = config.hooks.PreToolUse.length;
  const hash = "sha256:" + crypto.createHash("sha256").update(JSON.stringify({ event_name: "pre_tool_use", ...group })).digest("hex");
  config.hooks.PreToolUse.push({ matcher: group.matcher, hooks: [{ type: "command", command, timeout: 10 }] });
  const hookState = { ...config.hooks.state,
    [`/<session-flags>/config.toml:pre_tool_use:${index}:0`]: { enabled: true, trusted_hash: hash } };
  const hooks = config.hooks.PreToolUse.map(entry => `{matcher=${JSON.stringify(entry.matcher)},hooks=[${entry.hooks.map(hook =>
    `{type="command",command=${JSON.stringify(hook.command)},timeout=${hook.timeout}}`).join(",")}]}`).join(",");
  const state = Object.entries(hookState).map(([key, value]) =>
    `${JSON.stringify(key)}={enabled=true,trusted_hash=${JSON.stringify(value.trusted_hash)}}`).join(",");
  return {
    config: { ...config, hooks: { ...config.hooks, state: hookState } },
    args: ["-c", `hooks.PreToolUse=[${hooks}]`, "-c", `hooks.state={${state}}`],
  };
}

/** Codex 0.162.1 leaves async questions available when the sync setting is off.
 * Its PreToolUse boundary rejects both before execution, including control tools.
 * 0.163.0 removes every question tool from the surface with that setting; the
 * hook stays for the older pins. */
export function codexOperatorQuestionPolicy(home?: string) {
  const policy = codexDenialPolicy(home, QUESTION_MATCHER, QUESTION_DENIAL);
  return {
    config: policy.config,
    tools: { experimental_request_user_input: { enabled: false } },
    args: ["-c", "tools.experimental_request_user_input.enabled=false", ...policy.args],
  };
}

/** Codex acknowledges send_message_to_user_async by itself and writes the text
 * into the worker's own thread; no client request reaches Delegatus, so the
 * launching conversation never hears of it. The hook refuses the call before
 * it runs and names the path that delivers. */
export function codexWorkerMessagePolicy(worker: LaunchedWorker, home?: string) {
  return { ...codexDenialPolicy(home, WORKER_MESSAGE_MATCHER, workerMessageDenial(worker)), tools: undefined };
}

/** The native-tool policy of one launch, or undefined when it keeps every
 * tool. A seat talks to the operator, so its question policy wins. */
export function codexNativeToolPolicy(
  options: { operatorDecisionForms?: boolean; launchedWorker?: LaunchedWorker | null },
  home?: string,
) {
  if (options.operatorDecisionForms) return codexOperatorQuestionPolicy(home);
  return options.launchedWorker ? codexWorkerMessagePolicy(options.launchedWorker, home) : undefined;
}
