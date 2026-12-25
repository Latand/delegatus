import { codexRequestDigest, type CodexRequestReceipt } from "./codexRequestReceipt";

/** The control envelope routes the response. The tool use identifies what the user approved. */
export function claudeAnswerBinding(sessionId: string, attentionId: string, request: Record<string, unknown>, occurrence: number): string | undefined {
  return typeof request.tool_use_id === "string" && request.tool_use_id.trim()
    ? codexRequestDigest(["claude", sessionId, attentionId, occurrence, request]) : undefined;
}

export function codexAnswerBinding(receipt: CodexRequestReceipt | undefined): string | undefined {
  return receipt && codexRequestDigest(["codex", receipt.identity, receipt.requestDigest, receipt.requestSeq ?? receipt.receivedAt]);
}

/** ACP callback IDs are scoped to a transport. Its ordered event distinguishes repeated tool calls. */
export function acpAnswerBinding(engine: "antigravity" | "copilot", sessionId: string, rpcId: string | number,
  turnId: string, toolCallId: string | null, seq: number): string {
  return codexRequestDigest([engine, sessionId, turnId, rpcId, toolCallId, seq]);
}

export const ANSWER_REQUEST_UNPROVEN = "Answer was not delivered because the original request identity could not be verified. Refresh to see the current request.";
export const ANSWER_REQUEST_CHANGED = "Answer was not delivered because the original request was withdrawn or replaced. Refresh to see the current request.";
export const ANSWER_REQUEST_UNNAMED = "Answer was not delivered because it does not name the request it answers. Refresh, then answer the request shown now.";
