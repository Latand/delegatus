import { isClaudeTurnWindowMeta } from "@/lib/claudeProtocolUser";

type RecordLike = Record<string, unknown>;

function record(value: unknown): RecordLike {
  return value && typeof value === "object" && !Array.isArray(value) ? value as RecordLike : {};
}

function records(value: unknown): RecordLike[] {
  return Array.isArray(value)
    ? value.filter((item): item is RecordLike => Boolean(item) && typeof item === "object" && !Array.isArray(item))
    : [];
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function turnRecordTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : null;
}

function startsTurn(entry: RecordLike, codex: boolean): boolean {
  if (codex) {
    const payload = record(entry.payload);
    if (text(payload.type) === "user_message") return text(payload.message).trim().length > 0;
    if (text(payload.type) === "message" && payload.role === "user") {
      return records(payload.content).some((part) => text(part.text ?? part.input_text).trim().length > 0);
    }
    return false;
  }
  if (entry.type !== "user" || isClaudeTurnWindowMeta(entry)) return false;
  const content = record(entry.message).content;
  if (typeof content === "string") return content.trim().length > 0;
  return records(content).some(
    (part) => part.type === "image" || (part.type === "text" && text(part.text).trim().length > 0),
  );
}

/** Whether an assistant record asked for a tool.
 *
 * A stop reason is a statement about the MESSAGE, not about outstanding tool
 * work, and the two come apart: when the provider asks for several tools at
 * once the CLI writes one record per content block — same `message.id`, rising
 * `apiBlockIndex` — and every one of those records carries the whole message's
 * `end_turn` stop reason while its own tool call is still pending. So the block
 * the record actually carries outranks its stop reason; reading the stop reason
 * there would release the turn with tool calls outstanding and hand a queued
 * message to an agent in the middle of one. */
function assistantRequestsTool(entry: RecordLike): boolean {
  const content = record(entry.message).content;
  return records(content).some((part) => part.type === "tool_use");
}

/** The stop reasons on an assistant record that END the provider turn, as
    opposed to `tool_use`, which continues it, and a partial record, which
    carries none at all (issue #1792). */
export function assistantStopReasonEndsTurn(entry: RecordLike): boolean {
  if (assistantRequestsTool(entry)) return false;
  const stop = record(entry.message).stop_reason;
  return stop === "end_turn" || stop === "stop_sequence";
}

function closesTurn(entry: RecordLike, codex: boolean): boolean {
  if (codex) {
    const type = text(record(entry.payload).type);
    return type === "task_complete" || type === "turn_complete" || type === "turn_completed" || type === "turn_aborted";
  }
  if (entry.type === "result") return true;
  if (entry.type !== "assistant") return false;
  return assistantStopReasonEndsTurn(entry);
}

function failsTurn(entry: RecordLike, codex: boolean): boolean {
  if (codex) return false;
  if (entry.type === "assistant") return entry.isApiErrorMessage === true;
  if (entry.type !== "user") return false;
  if ("interruptedMessageId" in entry) return true;
  const content = record(entry.message).content;
  const value = typeof content === "string"
    ? content
    : records(content).map((part) => text(part.text)).join("\n");
  return /^\s*\[Request interrupted by user(?: for tool use)?\]\s*$/.test(value);
}

export interface TurnRecordFacts {
  timestampMs: number | null;
  starts: boolean;
  closes: boolean;
  fails: boolean;
  assistantRecord: boolean;
}

export function classifyTurnRecord(entry: RecordLike, codex: boolean): TurnRecordFacts {
  return {
    timestampMs: turnRecordTimestamp(entry.timestamp),
    starts: startsTurn(entry, codex),
    closes: closesTurn(entry, codex),
    fails: failsTurn(entry, codex),
    assistantRecord: entry.type === "assistant",
  };
}
