import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { waitForStateLock } from "@/lib/state/lockWait";
import type { TelegramBotErrorCode } from "@/lib/telegram/bot/contracts";
import { ExternalRelayError, relayCall } from "./client";
import { recordSentRelayReference } from "./publishedReferences";
import type { PairedRelay } from "./store";
import { cloneMultipart, type CloneMethodPayload } from "./cloneMethods";
import { cloneRouteId } from "./cloneDirectory";
import type { ClonePublicationKind } from "./clonePublication";

export const cloneClientKey = (relayId: string, caller: string, request: string, part: number) =>
  "ck_" + createHash("sha256").update(JSON.stringify(["delegatus-clone-send-v1", relayId, caller, request, part])).digest("base64url").slice(0, 40);
export interface CloneMethodInput {
  [key: string]: unknown;
  client_key: string; chat_id: number; text?: string; parse_mode?: "HTML" | null; method?: string;
  reply_to_message_id?: number; message_thread_id?: number; silent: boolean;
  publication_kind?: ClonePublicationKind;
}
/** Legacy text producers keep their existing required fields. */
export interface CloneSendInput extends CloneMethodInput { text: string; parse_mode: "HTML" | null }
export type CloneSendResult = { kind: "sent"; messageId: number; messageIds?: number[]; messageKey: string; sentAt: number; replayed: boolean }
  | { kind: "refused"; code: TelegramBotErrorCode; fallback: boolean; destinationRefused?: true; retryAfterSeconds?: number; invalidate?: "stale" | "unsupported";
    /** HTTP status of a Relay answer whose `key_state` was `unused`: Relay's own proof that nothing was delivered under this key. */
    unusedKeyStatus?: number;
    /** An HTTP 413 without Relay's error envelope: whatever stands in front
        of Relay refused the body, so this request was not processed. */
    frontEndRefused?: true;
    /** This request was answered before Relay could have admitted its key:
        Relay claims a key only after parsing the whole multipart body. Like
        `unusedKeyStatus`, it says nothing about an earlier request under the
        same key. */
    keyUnreached?: true }
  | { kind: "uncertain"; cause?: "send_uncertain" | "idempotency_conflict" | "send_in_progress" };
const receipt = z.object({ message_id: z.number().int().positive(), message_key: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/),
  message_ids: z.array(z.number().int().positive()).min(1).max(10).optional(),
  sent_at: z.string().datetime({ offset: true }), replayed: z.boolean() });
export function clonePayloadSupported(input: CloneSendInput): boolean {
  return typeof input.text === "string" && !!input.text.trim() && [...input.text].length <= 16384 && (input.parse_mode === "HTML" || input.text.length <= 4096)
    && Buffer.byteLength(JSON.stringify(input)) <= 65536;
}
const unused: Record<number, TelegramBotErrorCode> = { 400: "bad_request", 401: "chat_not_allowed", 403: "chat_not_allowed",
  404: "bot_not_in_chat", 413: "bad_request", 422: "bad_request", 426: "telegram_failed", 503: "telegram_failed" };
const relayKeyState = (error: ExternalRelayError) => {
  const envelope = (error.payload as { error?: { key_state?: unknown } | { key_state?: unknown }[] } | undefined)?.error;
  // The legacy 429 envelope is an array. Do not extend unused-key fallback
  // to other statuses or accept contradictory entries as a refusal.
  if (Array.isArray(envelope))
    return error.status !== 429 ? undefined : envelope.length === 1 ? envelope[0]?.key_state : "unknown";
  return envelope?.key_state;
};
/** Only a documented unused-key response permits a second transport. */
export function classifyCloneFailure(error: unknown, methods = false): CloneSendResult | null {
  if (error instanceof ExternalRelayError) {
    const state = relayKeyState(error);
    if (error.status === 409 && error.code === "send_uncertain") return { kind: "uncertain", cause: "send_uncertain" };
    if (error.status === 409 && error.code === "idempotency_conflict") return { kind: "uncertain", cause: "idempotency_conflict" };
    if (state === "uncertain" || state === "taken") return { kind: "uncertain", cause: state === "taken" ? "idempotency_conflict" : "send_uncertain" };
    if (state === "pending") return { kind: "uncertain", cause: "send_in_progress" };
    if (error.status === 429 && error.code !== "rate_limited") return null;
    if (state === "unused") {
      const code: TelegramBotErrorCode = error.code === "not_enough_rights" ? "not_enough_rights"
        : error.code === "unsupported_media_type" ? "document_type" : error.code === "too_large" ? "document_too_large"
        : error.code === "rate_limited" ? "rate_limited"
        : ["format_invalid", "text_too_long"].includes(error.code) ? error.code as TelegramBotErrorCode
        : error.code === "clone_inactive" || error.code === "clone_not_in_chat" ? "bot_not_in_chat" : unused[error.status] ?? "telegram_failed";
      return { kind: "refused", code, fallback: code !== "rate_limited",
        ...(error.status === 403 && error.code === "chat_not_allowed" ? { destinationRefused: true as const } : {}),
        unusedKeyStatus: error.status, ...(error.beforeBodyEnd ? { keyUnreached: true as const } : {}),
        ...(code === "rate_limited" ? { retryAfterSeconds: Math.max(1, Math.ceil(error.retryAfterSeconds ?? 1)) } : {}),
        ...(["clone_inactive", "clone_not_in_chat", "not_enough_rights"].includes(error.code) ? { invalidate: "stale" as const } : {}) };
    }
    if (state !== undefined) return null;
    // These exact Relay errors are documented no-write outcomes. A bare HTTP
    // status or an unknown key state does not establish non-delivery.
    if (error.status === 429 && error.code === "rate_limited") return { kind: "refused", code: "rate_limited", fallback: false,
      retryAfterSeconds: Math.max(1, Math.ceil(error.retryAfterSeconds ?? 1)) };
    if (error.status === 409 && ["clone_inactive", "clone_not_in_chat"].includes(error.code))
      return { kind: "refused", code: "bot_not_in_chat", fallback: true, invalidate: "stale" };
    if (error.status === 409 && error.code === "not_enough_rights")
      return { kind: "refused", code: "not_enough_rights", fallback: true, invalidate: "stale" };
    // Relay puts `key_state` on every error its send route answers, so a 413
    // without one came from whatever stands in front of Relay (its proxy
    // checks the declared length before forwarding anything). HTTP 413 means
    // the content was refused unprocessed: the key never reached Relay.
    if (error.status === 413) return { kind: "refused", code: "document_too_large", fallback: true, frontEndRefused: true, keyUnreached: true };
    // Any other refusal given before the upload body ended was answered
    // without the whole multipart, and Relay claims a key only after parsing
    // all of it. Rate limits and conflicts keep their documented meanings;
    // server errors and redirects stay unproven.
    if (error.beforeBodyEnd && error.status >= 400 && error.status < 500 && error.status !== 429 && error.status !== 409)
      return { kind: "refused", code: unused[error.status] ?? "telegram_failed", fallback: true, keyUnreached: true };
  }
  if (methods) return null;
  if (!(error instanceof ExternalRelayError)) {
    return ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ConnectionRefused"].includes(String((error as NodeJS.ErrnoException)?.code))
      ? { kind: "uncertain" } : null;
  }
  return null;
}
/** One upload attempt allows Relay's 120 s file claim plus the body at
    700 kB/s; a file send gets two attempts. Text gets 20 s within 25 s.
    The MCP file-tool budget (`cloneToolBudget.ts`) must cover both attempts
    of the largest upload, so callers learn the outcome inside the call. */
export function cloneUploadTiming(uploadBytes: number | null): { attemptMs: number; totalMs: number } {
  if (uploadBytes === null) return { attemptMs: 20000, totalMs: 25000 };
  const attemptMs = 125000 + Math.ceil(uploadBytes / 700000) * 1000;
  return { attemptMs, totalMs: attemptMs * 2 };
}
export interface CloneSendOptions {
  deadline?: number; signal?: AbortSignal; beforeSend?: () => void | Promise<void>;
  onPublicationRefused?: (input: CloneMethodInput) => void | Promise<void>;
  partIndex?: number;
  now?: () => number; sleep?: (ms: number) => Promise<void>;
  payload?: CloneMethodPayload;
}
export async function sendAsClone(relay: PairedRelay, targetId: string, legacyInput: CloneSendInput, options: CloneSendOptions = {}): Promise<CloneSendResult> {
  const original = options.payload?.input ?? legacyInput;
  let input = original;
  const files = options.payload?.files;
  let upload = files?.length ? cloneMultipart({ input, files }) : undefined;
  const now = options.now ?? Date.now;
  const start = now(), callerDeadline = options.deadline ?? Infinity;
  const timing = (from: number) => {
    const { attemptMs, totalMs } = cloneUploadTiming(upload?.byteLength ?? null);
    return { attemptMs, deadline: Math.min(callerDeadline, from + totalMs) };
  };
  let { attemptMs, deadline } = timing(start);
  if (!options.payload && !clonePayloadSupported(legacyInput)) return { kind: "refused", code: "text_too_long", fallback: true };
  return withViewerOperation("external-relay.clone-send", async () => {
    let outcome: CloneSendResult = { kind: "uncertain" }, status: number | null = null;
    let unresolvedAttempt = false;
    try {
      while (now() < deadline && !options.signal?.aborted) {
        // A previous 429 proves nothing about the attempt we are about to make.
        outcome = { kind: "uncertain" };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), Math.min(attemptMs, deadline - now()));
        const abort = () => controller.abort();
        options.signal?.addEventListener("abort", abort, { once: true });
        let delay = 100;
        let authorityRefused = false;
        try {
          const answer = await relayCall(relay.api_base, `/targets/${encodeURIComponent(targetId)}/send`, "POST", input, relay.credential,
            { timeoutMs: 0, signal: controller.signal, maxBytes: 65536, detailedErrors: true, ...(upload ? { upload } : {}),
              beforeSend: async () => { try { await options.beforeSend?.(); } catch { authorityRefused = true; throw new Error("send authority changed"); } },
              onResponseStatus: value => { status = value; } });
          const parsed = receipt.safeParse(answer.body);
          if (answer.status !== 200 || !parsed.success || now() >= deadline) break;
          const data = parsed.data;
          if (data.message_ids && (data.message_ids[0] !== data.message_id || new Set(data.message_ids).size !== data.message_ids.length)) break;
          if (input.method === "sendMediaGroup" && (!data.message_ids || !Array.isArray(input.media) || data.message_ids.length !== input.media.length)) break;
          if (input.method && input.method !== "sendMediaGroup" && data.message_ids && data.message_ids.length !== 1) break;
          await waitForStateLock("relay.clone-send-reference", () => recordSentRelayReference(relay.api_base, targetId,
            { messageKey: data.message_key, chatId: String(input.chat_id), messageId: data.message_id, topicId: input.message_thread_id ?? null,
              senderId: cloneRouteId(relay.id, targetId) }),
          { waitMs: Math.max(0, Math.min(5000, deadline - now())) });
          outcome = { kind: "sent", messageId: data.message_id, ...(data.message_ids ? { messageIds: data.message_ids } : {}), messageKey: data.message_key,
            sentAt: Math.floor(Date.parse(data.sent_at) / 1000), replayed: data.replayed };
          break;
        } catch (error) {
          if (authorityRefused) {
            // Local authority checks say nothing about whether Relay admitted
            // the destination. They can stop dispatch, never authorize fallback.
            outcome = unresolvedAttempt ? { kind: "uncertain" } : { kind: "refused", code: "chat_not_allowed", fallback: false };
            break;
          }
          // No exception text, body or arbitrary relay code leaves this boundary.
          const classified = classifyCloneFailure(error, !!options.payload);
          // A later unused-key response can precede ledger lookup (for
          // example multipart validation). It cannot settle an earlier
          // request whose response was lost.
          if (!unresolvedAttempt && input.publication_kind && error instanceof ExternalRelayError
            && error.status === 400 && error.code === "malformed" && relayKeyState(error) === "unused"
            && now() < callerDeadline && !options.signal?.aborted) {
            // A legacy relay can reject the field before consulting its ledger.
            // Derive a separate stable key for the changed wire body.
            const { publication_kind: _publication, ...unmarked } = input;
            input = { ...unmarked, client_key: cloneClientKey(relay.id, "clone-publication-fallback", input.client_key, 0) };
            upload = files?.length ? cloneMultipart({ input, files }) : undefined;
            // The proved unused key leaves the unmarked send its own retry budget.
            ({ attemptMs, deadline } = timing(now()));
            await options.onPublicationRefused?.(input);
            continue;
          }
          if (classified) {
            outcome = unresolvedAttempt && classified.kind !== "uncertain" ? { kind: "uncertain" } : classified;
            // Hold the caller's part cursor here. The next iteration rechecks
            // authority and submits the identical body under the same key.
            if (outcome.kind !== "refused" || outcome.code !== "rate_limited"
              || !(error instanceof ExternalRelayError) || error.status !== 429) break;
            delay = (outcome.retryAfterSeconds ?? 1) * 1000;
          } else {
            unresolvedAttempt = true;
            if (error instanceof ExternalRelayError && error.status === 409 && error.code === "send_in_progress")
              delay = Math.max(100, Math.ceil((error.retryAfterSeconds ?? 1) * 1000));
            // Unknown 4xx responses have no unused-key guarantee.
            else if (error instanceof ExternalRelayError && error.status >= 300 && error.status < 500) break;
          }
        } finally {
          clearTimeout(timer);
          options.signal?.removeEventListener("abort", abort);
        }
        if (now() + delay >= deadline || options.signal?.aborted) break;
        if (options.sleep) await options.sleep(delay);
        else await sleep(delay, undefined, { signal: options.signal }).catch(error => {
          if (!options.signal?.aborted) throw error;
        });
      }
      return outcome;
    } finally {
      console.info(`[relay clone-send] ${JSON.stringify({ outcome: outcome.kind, code: outcome.kind === "refused" ? outcome.code : null,
        status, elapsedMs: Math.max(0, now() - start), partIndex: options.partIndex ?? 0, ...(input !== original ? { publicationFallback: true } : {}) })}`);
    }
  });
}
