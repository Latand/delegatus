import crypto from "node:crypto";

import { claudeQueuedPromptUser, isClaudeTurnWindowMeta } from "@/lib/claudeProtocolUser";
import { normalizeStructuredImageMime, structuredContent, type StructuredImageRef } from "./structuredContent";

type JsonObject = Record<string, unknown>;

export interface ClaudeTranscriptUser {
  sessionId?: string | null;
  mergedSendUuids?: string[];
  prompt?: boolean;
  nativeIdentityInvalid?: boolean;
  text: string;
  contentDigest?: string;
  imageCount?: number;
  uuid: string | null;
  timestamp: string | null;
}

function record(value: unknown): JsonObject | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : null;
}

function stringField(value: unknown, key: string): string | null {
  const object = record(value);
  return object && typeof object[key] === "string" ? object[key] as string : null;
}

export const CLAUDE_NATIVE_INPUT_LIMIT = 3;
export const claudeNativeUuid = (value: unknown): value is string => typeof value === "string"
  && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(value);

export function nativeUuids(value: unknown): string[] | null {
  return Array.isArray(value) && value.length > 0 && value.length <= CLAUDE_NATIVE_INPUT_LIMIT
    && value.every(claudeNativeUuid) && new Set(value).size === value.length ? [...value] : null;
}

export function claudeTextContent(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => stringField(part, "text") ?? "").join("");
}

export function claudeUserRecordText(message: JsonObject): string {
  return claudeTextContent(record(message.message)?.content);
}

export function claudeMessageContent(message: JsonObject): ReturnType<typeof structuredContent> | null {
  const blocks = record(message.message)?.content;
  if (typeof blocks === "string") return blocks.trim() ? structuredContent(blocks, []) : null;
  if (!Array.isArray(blocks)) return null;
  const images: StructuredImageRef[] = [];
  let text = "";
  for (const block of blocks) {
    const item = record(block);
    if (item?.type === "text" && typeof item.text === "string") {
      text += item.text;
      continue;
    }
    if (item?.type !== "image") continue;
    const source = record(item.source);
    const mime = typeof source?.media_type === "string" ? normalizeStructuredImageMime(source.media_type) : null;
    if (source?.type !== "base64" || !mime || typeof source.data !== "string") return null;
    const data = Buffer.from(source.data, "base64");
    if (!data.length || data.toString("base64") !== source.data) return null;
    images.push({
      sha256: crypto.createHash("sha256").update(data).digest("hex"),
      mime,
      bytes: data.byteLength,
    });
  }
  try { return structuredContent(text, images); } catch { return null; }
}

export function claudeUserRecord(value: JsonObject): ClaudeTranscriptUser | null {
  if (value.type !== "user" || record(value.message)?.role !== "user") return null;
  const content = claudeMessageContent(value);
  const prompt = content !== null && !isClaudeTurnWindowMeta(value) && value.isSidechain !== true && value.parent_tool_use_id == null && value.agent_id == null && value.isCompactSummary !== true
    && !(Array.isArray(record(value.message)?.content) && (record(value.message)!.content as unknown[]).some(block => record(block)?.type === "tool_result"));
  return {
    text: content?.content.text ?? claudeUserRecordText(value),
    sessionId: stringField(value, "sessionId") ?? stringField(value, "session_id"),
    prompt,
    ...(value.mergedSendUuids !== undefined && (!nativeUuids(value.mergedSendUuids)
      || (value.mergedSendUuids as unknown[]).includes(value.uuid)) ? { nativeIdentityInvalid: true } : {}),
    ...(nativeUuids(value.mergedSendUuids) ? { mergedSendUuids: nativeUuids(value.mergedSendUuids)! } : {}),
    ...(content ? { contentDigest: content.contentDigest, imageCount: content.content.images.length } : {}),
    uuid: stringField(value, "uuid"),
    timestamp: stringField(value, "timestamp"),
  };
}

export function claudeTranscriptUserFromRecord(value: JsonObject): ClaudeTranscriptUser | null {
  const queued = claudeQueuedPromptUser(value);
  return claudeUserRecord(queued ? { ...value, ...queued, uuid: queued.uuid } : value);
}

export function codexUserMessageText(value: JsonObject): string | null {
  const direct = stringField(value, "text");
  if (direct !== null) return direct;
  if (typeof value.content === "string") return value.content;
  if (!Array.isArray(value.content)) return null;
  const parts: string[] = [];
  for (const part of value.content) {
    if (typeof part === "string") {
      parts.push(part);
      continue;
    }
    const text = stringField(part, "text") ?? stringField(part, "content");
    if (text !== null) parts.push(text);
  }
  return parts.length > 0 ? parts.join("") : null;
}

export function codexRolloutUserFromRecord(value: unknown): { text: string; hasImages: boolean; timestamp: string | null } | null {
  const payload = record(record(value)?.payload);
  if (!payload) return null;
  const payloadType = stringField(payload, "type");
  const observed = (text: string | null, item: JsonObject) => text === null ? null : {
    text,
    timestamp: rolloutUserTimestamp(value, payload),
    hasImages: [item.images, item.local_images, payload.images, payload.local_images].some(images => Array.isArray(images) && images.length > 0)
      || (Array.isArray(item.content) && item.content.some(part => /image/i.test(stringField(part, "type") ?? ""))),
  };
  if (payloadType === "user_message") {
    return observed(stringField(payload, "message"), payload);
  }
  /* #1560: the RAW Responses form. An ordinary send is persisted through the
     item lifecycle above, but `thread/inject_items` appends raw Responses items
     and codex 0.154 writes those straight out as
     `{"type":"response_item","payload":{"type":"message","role":"user",...}}`
     — verified against real rollouts on disk. Without this branch the canonical
     scan cannot see an injection at all, so every insertion would be reported
     unverified and the pre-insertion dedup check would never find the record it
     is meant to converge on.

     `role` is checked against `user` and nothing else. The same rollout carries
     `developer` and `assistant` messages in the identical shape, and a marker
     appearing on one of those must never be read as the operator's input — the
     role is the only thing separating them. Ordinary sends whose input is also
     persisted this way simply agree with their lifecycle record: both decode
     from the same marker text to the same digest, so the duplicate resolves
     rather than conflicting. */
  if (payloadType === "message" && stringField(payload, "role") === "user") {
    return observed(codexUserMessageText(payload), payload);
  }
  if (payloadType !== "item_completed") return null;
  const item = record(payload.item);
  if (!item) return null;
  const itemType = stringField(item, "type");
  return item && (itemType === "UserMessage" || itemType === "userMessage") ? observed(codexUserMessageText(item), item) : null;
}

function rolloutUserTimestamp(value: unknown, payload: JsonObject): string | null {
  const ms = payload.started_at_ms ?? payload.completed_at_ms;
  const date = typeof ms === "number" ? new Date(ms) : null;
  return date && Number.isFinite(date.getTime()) ? date.toISOString()
    : stringField(value, "timestamp") ?? stringField(value, "ts");
}
