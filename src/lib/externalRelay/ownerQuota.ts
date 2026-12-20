import fs from "node:fs";
import type { AgentRegistry } from "@/lib/agent/registry";
import { decodeCodexStructuredUserText } from "@/lib/runtime/codexStructuredUserText";
import { deliveryDedupToken, nativeQueueDeliveryKey } from "@/lib/runtime/deliveryDedup";
import { runtimeHostClient } from "@/lib/runtime/client";
import { readStableTailRecords } from "@/lib/scanner/activity";
import { recordValue, recordsValue, stringValue } from "@/lib/scanner/json";
import type { ExternalRelayRequest } from "./protocol";

type ConversationId = `conversation_${string}`;
export type OwnerQuotaCut = {
  operationId: string;
  generationId: string;
  accountId: string;
  transcriptVersion: string;
};
export type OwnerQuotaRetry = OwnerQuotaCut & { switchId: string; project: string; targetAccountId: string };
export const OWNER_QUOTA_SWITCH_PREFIX = "relay-quota-switch-";

export function privateOwnerQuotaRequest(request: Pick<ExternalRelayRequest, "chat" | "owner_delivery">): boolean {
  const type = request.chat?.type;
  const chatId = request.owner_delivery?.chat_id;
  return (type === undefined || type === "private") && (chatId === undefined ? type === "private" : chatId > 0);
}

function transcriptVersion(path: string): string {
  const stat = fs.statSync(path, { bigint: true });
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function codexQuotaError(payload: Record<string, unknown>): string | null {
  const error = recordValue(payload.error);
  const codes = [stringValue(payload.codex_error_info), stringValue(error?.codex_error_info)].filter(code => code !== null);
  if (!codes.length || codes.some(code => code !== "usage_limit" && code !== "usage_limit_exceeded")) return null;
  return stringValue(error?.message) ?? stringValue(payload.message) ?? "The provider refused the turn because its usage limit was reached.";
}

/** Match the newest complete native turn, its operation echo, and every row
 * between start and end. Unknown items, including tool calls and responses,
 * allow the failure to be reported but withhold permission to repeat it. */
export function codexOwnerQuotaFailure(rows: readonly Record<string, unknown>[], operationId: string, acceptedAt: string,
  nativeDelivery?: { revision: number; turnId: string; originalText: string | null }) {
  const start = rows.findLastIndex(row => row.type === "event_msg" && recordValue(row.payload)?.type === "task_started");
  if (start < 0 || !(Date.parse(String(rows[start]!.timestamp)) >= Date.parse(acceptedAt))) return null;
  const turn = recordValue(rows[start]!.payload);
  const turnId = stringValue(turn?.turn_id);
  if (!turnId || nativeDelivery && nativeDelivery.turnId !== turnId) return null;
  const expectedDedup = deliveryDedupToken(nativeDelivery ? nativeQueueDeliveryKey(operationId, nativeDelivery.revision) : operationId);
  const matches = (text: string | null) => decodeCodexStructuredUserText(text ?? "").deliveryDedup === expectedDedup;
  let projectedPrompt: string | null = null;
  let prompt: string | null = null;
  let error: string | null = null;
  let ended = false;
  let safe = true;
  for (const row of rows.slice(start + 1)) {
    const payload = recordValue(row.payload);
    const type = stringValue(payload?.type);
    const item = recordValue(payload?.item);
    if (payload?.turn_id !== undefined && payload.turn_id !== turnId) return null;
    if (row.type === "event_msg" && type === "task_complete" && payload?.turn_id === turnId) {
      if (ended || !prompt) return null;
      ended = true;
      if (payload.last_agent_message != null && payload.last_agent_message !== "") safe = false;
      error = payload.error == null && payload.codex_error_info == null ? error : codexQuotaError(payload);
    } else if (row.type === "event_msg" && type === "error" && payload && !ended) {
      if (!prompt) return null;
      error = codexQuotaError(payload);
      if (!error) safe = false;
    } else if (row.type === "event_msg" && type === "user_message" && !ended) {
      if (prompt !== null) return null;
      prompt = stringValue(payload?.message);
    } else if (row.type === "event_msg" && type === "item_completed" && item?.type === "UserMessage" && !ended) {
      if (prompt !== null || payload?.turn_id !== turnId) return null;
      const content = recordsValue(item.content);
      if (!Array.isArray(item.content) || item.content.length !== 1 || content[0]?.type !== "text") return null;
      prompt = stringValue(content[0].text);
    } else if (row.type === "response_item" && type === "message" && payload?.role === "user" && !ended) {
      const content = recordsValue(payload.content);
      if (!prompt && projectedPrompt === null && operationId.startsWith("spawn_message_")
        && Array.isArray(payload.content) && payload.content.length === 2 && content.length === 2
        && content.every(part => part.type === "input_text")
        && stringValue(content[0]?.text)?.startsWith("# AGENTS.md instructions for ")
        && stringValue(content[1]?.text)?.trim().startsWith("<environment_context>")
        && stringValue(content[1]?.text)?.trim().endsWith("</environment_context>")) continue;
      if (!Array.isArray(payload.content) || payload.content.length !== 1 || content[0]?.type !== "input_text"
        || projectedPrompt !== null || !matches(stringValue(content[0].text))) safe = false;
      else projectedPrompt = stringValue(content[0].text);
    } else if (!prompt && !ended && (row.type === "response_item" && type === "message" && payload?.role === "developer"
      || row.type === "world_state" || row.type === "event_msg" && type === "thread_settings_applied")) {
      // Settings and provider context precede the verified prompt.
    } else if (row.type !== "turn_context" && !(row.type === "event_msg" && type === "token_count")) {
      safe = false;
    }
  }
  const delivered = decodeCodexStructuredUserText(prompt ?? "");
  if (!ended || !error || delivered.deliveryDedup !== expectedDedup) return null;
  return { message: error, safe: safe && (projectedPrompt === null || projectedPrompt === prompt)
    && (!nativeDelivery || delivered.text === nativeDelivery.originalText) };
}

export async function readOwnerQuotaFailure(registry: AgentRegistry, id: ConversationId, operationId: string, acceptedAt: string) {
  const conversation = registry.conversation(id);
  const source = conversation?.generations.at(-1);
  if (conversation?.engine !== "codex" || !source?.accountId) return null;
  try {
    const version = transcriptVersion(source.path);
    const tail = await readStableTailRecords(source.path, 1024 * 1024);
    if (tail.integrity !== "complete" || transcriptVersion(source.path) !== version) return null;
    let failure = codexOwnerQuotaFailure(tail.records, operationId, acceptedAt);
    if (!failure) {
      // The exact operation receipt records the dispatched revision even if a
      // subsequent queue edit changed the entry's current revision.
      const result = await runtimeHostClient()?.operationStatus(operationId, { timeoutMs: 1000 });
      const receipt = result?.receipt;
      const queue = receipt?.nativeQueue;
      const revision = queue?.dispatchedRevision;
      if (result?.operationId !== operationId || receipt?.operationId !== operationId || receipt.kind !== "send"
        || receipt.status !== "delivered" || queue?.entryId !== operationId || typeof revision !== "number"
        || !Number.isSafeInteger(revision) || revision < 1 || !receipt.turnId) return null;
      const owner = registry.deliverySnapshotForOperation(operationId).deliveryOperationOwners[operationId];
      if (receipt.conversationId !== id && (owner?.conversationId !== id || owner.runtimeConversationId !== receipt.conversationId)) return null;
      // The relay retries its retained prompt. An edit that changed the
      // delivered text can report the refusal but cannot authorize that retry.
      failure = codexOwnerQuotaFailure(tail.records, operationId, acceptedAt,
        { revision, turnId: receipt.turnId, originalText: owner?.conversationId === id ? owner.evidenceText ?? null : null });
    }
    if (!failure || transcriptVersion(source.path) !== version) return null;
    const latest = registry.conversation(id)?.generations.at(-1);
    if (latest?.id !== source.id || latest.path !== source.path || latest.accountId !== source.accountId) return null;
    const cut = { operationId, generationId: source.id, accountId: source.accountId, transcriptVersion: version };
    return { message: failure.message, ...(failure.safe && ownerQuotaSourceCurrent(registry, id, cut) ? { cut } : {}) };
  } catch {
    return null;
  }
}

export function ownerQuotaSourceCurrent(registry: AgentRegistry, id: ConversationId, cut: OwnerQuotaCut): boolean {
  const conversation = registry.conversation(id);
  const source = conversation?.generations.at(-1);
  if (conversation?.engine !== "codex" || source?.id !== cut.generationId || source.accountId !== cut.accountId
    || source.launchProfile.ownerRelayHandoffOnly) return false;
  const snapshot = registry.deliverySnapshotForOperation(cut.operationId);
  const owner = snapshot.deliveryOperationOwners[cut.operationId];
  const delivery = owner && snapshot.heldDeliveries[owner.deliveryId];
  return owner?.conversationId === id && (owner.targetGenerationId ?? delivery?.generationId) === source.id
    && !owner.batchId && delivery?.state === "delivered" && delivery.conversationId === id
    && !registry.pendingDeliveries(id).some(item => item.state === "held" || item.state === "assigned" || item.state === "delivery-uncertain")
    && transcriptVersion(source.path) === cut.transcriptVersion;
}
