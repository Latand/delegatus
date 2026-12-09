import type { StableTailRead } from "@/lib/scanner/activity";

function isResponseBearingRecord(record: Record<string, unknown>): boolean {
  if (record.type === "assistant" || record.type === "user" || record.type === "tool_result" || record.type === "retry") return true;
  if (record.type !== "system") return false;
  return record.subtype === "api_error" || record.subtype === "api_retry"
    || record.level === "error" || record.is_error === true || record.error != null;
}

/** An API request with no later response-bearing record in a stable native tail.
 * Claude re-appends session metadata after requests, so metadata and queue
 * bookkeeping do not close the request. */
export function openClaudeApiRequest(tail: StableTailRead): { id: string; at: number; index: number } | null {
  if (tail.integrity !== "complete") return null;
  const index = tail.records.findLastIndex(row => row.type === "api-request");
  const request = tail.records[index];
  if (request?.type !== "api-request" || typeof request.id !== "string" || !request.id
    || typeof request.timestamp !== "string" || request.isSidechain === true
    || request.parent_tool_use_id != null || request.agent_id != null) return null;
  if (tail.records.slice(index + 1).some(isResponseBearingRecord)) return null;
  const at = Date.parse(request.timestamp);
  return Number.isFinite(at) ? { id: request.id, at, index } : null;
}
