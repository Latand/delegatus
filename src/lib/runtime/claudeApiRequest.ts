import type { StableTailRead } from "@/lib/scanner/activity";

const REQUEST_BOOKKEEPING = new Set([
  "api-request-blob", "atis-latch", "session-owner",
]);

/** A request at the end of a stable native tail. Any later work or
 * unrecognized record can supersede it and leaves the state undecided. */
export function openClaudeApiRequest(tail: StableTailRead): { id: string; at: number; index: number } | null {
  if (tail.integrity !== "complete") return null;
  const index = tail.records.findLastIndex(row => !REQUEST_BOOKKEEPING.has(String(row.type)));
  const request = tail.records[index];
  if (request?.type !== "api-request" || typeof request.id !== "string" || !request.id
    || typeof request.timestamp !== "string" || request.isSidechain === true
    || request.parent_tool_use_id != null || request.agent_id != null) return null;
  const at = Date.parse(request.timestamp);
  return Number.isFinite(at) ? { id: request.id, at, index } : null;
}
