import { parseAntigravityQuotaError } from "@/lib/limits/antigravityQuota";
import { recordValue, stringValue } from "@/lib/scanner/json";

import { parseStageVerdict } from "./verdict";

type RecordLike = Record<string, unknown>;

/** Marks the native line `agy` writes when the account's quota ends a turn. */
const QUOTA_NOTICE_LINE = /^\u26a0/;

/** Splits a trailing native quota notice from the agent's own words. The CLI
    writes it as the last line of an ordinary assistant message, alone or
    after prose; a quotation anywhere else in the answer is the agent's. */
function splitQuotaNotice(text: string, at: number): { prose: string; quota: { message: string; resetsAt: number | null } | null } {
  const trimmed = text.trimEnd();
  const lineStart = trimmed.lastIndexOf("\n") + 1;
  const line = trimmed.slice(lineStart).trim();
  const quota = QUOTA_NOTICE_LINE.test(line) ? parseAntigravityQuotaError(line, at) : null;
  return quota ? { prose: trimmed.slice(0, lineStart).trim(), quota } : { prose: text, quota: null };
}

/**
 * Reads the `events.jsonl` an Antigravity host writes as the Codex lifecycle
 * shape, so a stage's evidence reader has one interpretation of turns, cuts
 * and prompts instead of a third copy of each. Feed records in file order:
 * the quota notice and an unanswered tool request belong to the turn end that
 * follows them.
 *
 * `assistant.turn_end` is written only once `session/prompt` has returned, so
 * it never appears inside a running turn. A `host_fault` closes the host and
 * leaves the turn open: host-loss recovery owns it, as it does for Codex.
 */
export function antigravityLifecycleReader(): (record: RecordLike) => RecordLike {
  let quota: { message: string; resetsAt: number | null } | null = null;
  let toolsRequested = false;
  return (record) => {
    const data = recordValue(record.data) ?? {};
    const event = (payload: RecordLike): RecordLike => ({ type: "event_msg", timestamp: record.timestamp, payload });
    // Token counts are the records every Codex reader passes over.
    const bookkeeping = () => event({ type: "token_count" });
    const limited = (notice: { message: string; resetsAt: number | null }) => event({ type: "task_complete",
      error: { message: notice.message, codex_error_info: "usage_limit" }, resets_at: notice.resetsAt });
    switch (record.type) {
      case "user.message":
        quota = null;
        toolsRequested = false;
        return event({ type: "user_message", message: stringValue(data.content) ?? "", delivery_id: stringValue(data.entryId) });
      case "assistant.turn_start":
        return event({ type: "turn_started" });
      case "tool.execution_start":
        quota = null;
        return event({ type: "function_call", name: stringValue(data.toolName), call_id: stringValue(data.toolCallId) });
      case "tool.execution_complete":
        return event({ type: "function_call_output", call_id: stringValue(data.toolCallId) });
      case "assistant.message": {
        toolsRequested = Array.isArray(data.toolRequests) && data.toolRequests.length > 0;
        const split = splitQuotaNotice(stringValue(data.content) ?? "", Date.parse(String(record.timestamp ?? "")));
        // An answer that already carries its verdict finished before the quota did.
        const verdict = split.quota ? parseStageVerdict(split.prose) : null;
        quota = verdict && "verdict" in verdict ? null : split.quota;
        return split.prose.trim() ? event({ type: "agent_message", message: split.prose }) : bookkeeping();
      }
      case "assistant.turn_end": {
        const notice = quota;
        quota = null;
        if (notice) return limited(notice);
        return toolsRequested ? bookkeeping() : event({ type: "task_complete" });
      }
      case "session.quota_exhausted":
        quota = null;
        return limited({ message: stringValue(data.message) ?? "Antigravity quota reached",
          resetsAt: typeof data.resetsAt === "number" ? data.resetsAt : null });
      case "session.error": {
        quota = null;
        const code = stringValue(data.code) ?? "error";
        return code === "host_fault" ? bookkeeping()
          : event({ type: "task_complete", error: { message: stringValue(data.message) ?? code, codex_error_info: code } });
      }
      case "abort":
        quota = null;
        return event({ type: "turn_aborted" });
      default:
        return bookkeeping();
    }
  };
}
