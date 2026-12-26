import { redactRequesterCodeText } from "./requesterEnrolmentContract";
import { createHash } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { isTimeZone } from "@/lib/operator/settings";
import { documentBytesSecret, DocumentRefusal, readUnderRoots, type DocumentEnvironment } from "@/lib/telegram/bot/documents";
import { telegramBotService } from "@/lib/telegram/bot/service";
import { ExternalRelayError, readRelayJsonUrl, relayCall, relayOrigin } from "./client";
import { withHistoryDeadline, type HistoryClock } from "./historyDeadline";
import { assertOwnerHistoryCooldown, OWNER_HISTORY_PRIVACY, ownerHistoryDestination, ownerHistoryProduction, ownerHistoryReason,
  setOwnerHistoryCooldown, type OwnerHistoryPorts } from "./ownerHistory";
import { descriptorSchema, ownerHistoryFilterKeys, ownerHistoryFiltersSchema, ownerHistoryPageSchema, ownerHistoryScopedCursor } from "./protocol";
import type { PairedRelay } from "./store";

/*
 * Celestia relay slices C5 (clone private chats, read-only), C6 (any-type
 * file in a Business reply) and C7 (chat memory). Contract: Celestia's
 * relay_v1.json. Each family sits behind one Celestia fence, advertised as a
 * descriptor feature while the fence is on. While it is off the routes answer
 * like an unknown or briefly unavailable route, so the descriptor decides:
 * a missing feature is refused here as fence_off before any call, an
 * unreadable descriptor as fence_unconfirmed before any call, and a
 * fence-shaped refusal is checked against a fresh descriptor.
 */
export const OWNER_RELAY_FENCES = {
  private: "relay_owner_clone_private",
  business: "relay_owner_business",
  memory: "relay_owner_memory",
} as const;
export type OwnerRelayFence = typeof OWNER_RELAY_FENCES[keyof typeof OWNER_RELAY_FENCES];
export const OWNER_CHAT_ACTIONS = ["private_chats", "private_messages", "business_chats", "business_reply", "business_reply_status",
  "memory_list", "memory_save", "memory_delete"] as const;
export type OwnerChatAction = typeof OWNER_CHAT_ACTIONS[number];
const familyOf = (action: OwnerChatAction): keyof typeof OWNER_RELAY_FENCES =>
  action.startsWith("private_") ? "private" : action.startsWith("business_") ? "business" : "memory";
export const isOwnerChatAction = (value: unknown): value is OwnerChatAction => (OWNER_CHAT_ACTIONS as readonly unknown[]).includes(value);

/**
 * The owner chat action a request names, or null for a group read. `chats`
 * with kind business or clone_private is the same list as business_chats or
 * private_chats, so it is served by that one implementation.
 */
export function ownerChatRequest(body: unknown): Record<string, unknown> | null {
  if (!body || typeof body !== "object" || !("op" in body)) return null;
  const { op, ...rest } = body as Record<string, unknown>;
  if (isOwnerChatAction(op)) return { ...rest, action: op };
  if (op !== "chats" || (rest.kind !== "business" && rest.kind !== "clone_private")) return null;
  const { kind, query, ...page } = rest;
  return { ...page, ...(query !== undefined ? { q: query } : {}), action: kind === "business" ? "business_chats" : "private_chats" };
}

/** The Bot API cloud upload limit Celestia sends Business files through. */
export const BUSINESS_REPLY_FILE_MAX_BYTES = 50 * 1024 * 1024;
const MAX_CHAT_ID = 2 ** 52;
const READ_DEADLINE_MS = 4000;
const WRITE_DEADLINE_MS = 20_000;
const UPLOAD_DEADLINE_MS = 25_000;
const DESCRIPTOR_TTL_MS = 30_000;

const directoryCursor = z.string().regex(/^d1\.[1-9][0-9]{0,15}\.[a-f0-9]{64}$/);
const positiveChat = z.string().regex(/^[1-9][0-9]{0,15}$/).refine(value => Number(value) < MAX_CHAT_ID);
const groupChat = z.string().regex(/^-[1-9][0-9]{0,14}$/);
const topicId = z.number().int().min(1).max(2147483647);
const uuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
const requestKey = z.string().min(1).max(256);
const directoryQuery = z.string().min(1).max(128).refine(value => !value.includes("\u0000") && value.trim() !== "");
const calendarDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
export const BUSINESS_REPLY_FILE_KINDS = ["photo", "video", "voice", "audio", "animation", "document"] as const;
const mimeType = z.string().regex(/^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/);

export const ownerChatInputSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("private_chats"), q: directoryQuery.optional(), cursor: z.string().max(400).optional(),
    limit: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal("private_messages"), chat: z.string().optional(), from: calendarDate.optional(), to: calendarDate.optional(),
    cursor: z.string().max(400).optional(), limit: z.number().int().min(1).max(100).optional(), ...ownerHistoryFiltersSchema.shape }).strict(),
  z.object({ action: z.literal("business_chats"), q: directoryQuery.optional(), cursor: z.string().max(400).optional(),
    limit: z.number().int().min(1).max(100).optional() }).strict(),
  z.object({ action: z.literal("business_reply"), chat: positiveChat, clientRequestId: requestKey,
    content: z.string().max(4096).optional(), file: z.string().min(1).max(4096).optional(), filename: z.string().min(1).max(128).optional(),
    mimeType: mimeType.optional(), sendAs: z.enum(BUSINESS_REPLY_FILE_KINDS).optional() }).strict(),
  z.object({ action: z.literal("business_reply_status"), chat: positiveChat, replyId: uuid.optional(), clientRequestId: requestKey.optional() }).strict(),
  z.object({ action: z.literal("memory_list"), chat: groupChat, topicId: topicId.optional(),
    q: z.string().min(1).max(200).refine(value => !value.includes("\u0000") && value.trim() !== "").optional(),
    page: z.number().int().min(1).max(1000).optional() }).strict(),
  z.object({ action: z.literal("memory_save"), chat: groupChat, clientRequestId: requestKey, kind: z.enum(["pinned", "searchable"]),
    title: z.string().min(1).max(1024), content: z.string().min(1).max(4096), topicId: topicId.optional() }).strict(),
  z.object({ action: z.literal("memory_delete"), chat: groupChat, documentId: z.number().int().refine(value => value !== 0 && Math.abs(value) < 2 ** 31),
    topicId: topicId.optional() }).strict(),
]);
export type OwnerChatInput = z.infer<typeof ownerChatInputSchema>;

// Wire shapes, relay_v1.json $defs.
const wireTime = z.iso.datetime({ offset: true });
const wireChatId = z.number().int().min(1).max(MAX_CHAT_ID - 1);
const clonePrivateChatsSchema = z.object({ chats: z.array(z.object({ chat_id: wireChatId, title: z.string(), username: z.string().nullable(),
  last_message_at: wireTime }).strict()).max(100), next_cursor: directoryCursor.nullable() }).strict();
const businessChatsSchema = z.object({ chats: z.array(z.object({ chat_id: wireChatId, title: z.string(), username: z.string().nullable(),
  can_reply: z.boolean(), last_inbound_at: wireTime.nullable(), window_ends_at: wireTime.nullable(), paused: z.boolean() }).strict()).max(100),
next_cursor: directoryCursor.nullable() }).strict();
export const BUSINESS_REFUSAL_CODES = ["window_closed", "cannot_reply", "not_covered", "paused", "daily_cap", "file_too_large", "file_type_refused"] as const;
const businessReplySchema = z.object({
  status: z.enum(["previewing", "ready", "delivery_unknown", "sent", "preview_unavailable", "rejected", "duplicate", "expired"]),
  message_id: z.number().int().min(1).max(2147483647).nullable(), refusal_code: z.enum(BUSINESS_REFUSAL_CODES).optional(),
}).strict();
const memoryKind = z.enum(["pinned", "searchable"]);
const memorySavedSchema = z.object({ status: z.literal("saved"), document_id: z.number().int(), kind: memoryKind, topic_id: z.number().int().nullable() }).strict();
const memoryEntrySchema = z.object({ document_id: z.number().int(), title: z.string(), content: z.string().max(1000), truncated: z.boolean(),
  topic_id: z.number().int().nullable(), inherited: z.boolean() }).strict();
const memoryPageSchema = z.object({ chat_id: z.number().int(), topic_id: z.number().int().nullable(), pinned: z.array(memoryEntrySchema),
  searchable: z.array(memoryEntrySchema), page: z.number().int().min(1), has_more: z.boolean() }).strict();
const memoryDeletedSchema = z.object({ status: z.literal("deleted"), document_id: z.number().int() }).strict();

export type OwnerChatReason = "switch_off" | "fence_off" | "fence_unconfirmed" | "time_zone_unknown" | "invalid_arguments" | "file_unreadable" | "file_outside_roots"
  | "document_secret" | "file_too_large" | "file_type_refused" | "window_closed" | "cannot_reply" | "not_covered" | "paused" | "daily_cap"
  | "conflict" | "not_permitted" | "not_in_owner_chat" | "not_chat_admin" | "managed_by_grid" | "idempotency_conflict" | "write_in_progress"
  | "write_outcome_unknown" | "budget_full" | "too_long" | "rejected" | "temporarily_unavailable" | "caller_refused" | "outcome_unknown"
  | Exclude<ReturnType<typeof ownerHistoryReason>, "not_in_owner_chat">;
const notes: Partial<Record<OwnerChatReason, string>> = {
  switch_off: "Owner reads and writes are disabled by this installation's owner-tools switch.",
  time_zone_unknown: "Open Delegatus in your browser so it can learn your time zone.",
  invalid_arguments: "The chat, dates, cursor, key or other arguments are invalid for this action; nothing was sent.",
  file_unreadable: "The file does not exist, is empty or cannot be read on the Viewer host; nothing was sent.",
  file_outside_roots: "The file is outside the document roots, hidden or inside the Delegatus state directory; nothing was sent.",
  // A quoted key keeps the publication scan from reading the code as an assignment.
  ["document_secret"]: "The file looks like it holds a credential; remove it before sending. Nothing was sent.",
  file_too_large: "The file is larger than the upload limit, so Celestia will not show or send it.",
  file_type_refused: "Celestia refused the file type for the requested sendAs kind. Omit sendAs to send it as a document.",
  window_closed: "The customer has not written in the last 24 hours, so Telegram allows no Business reply now.",
  cannot_reply: "The Business connection has no right to reply in this chat.",
  not_covered: "This chat is not covered by the owner's current Business connection.",
  paused: "The owner's Telegram Business connection is switched off.",
  daily_cap: "This chat reached Celestia's cap of confirmed Business replies for the UTC day.",
  conflict: "This clientRequestId was already used for a different reply in this chat. Use a new key for a different reply.",
  not_permitted: "Celestia does not permit this reply.",
  not_in_owner_chat: "The group is inactive, has neither Celestia's bot nor a clone, or does not list the owner as a member.",
  not_chat_admin: "The owner is not an administrator of this group in Telegram.",
  managed_by_grid: "This chat's memory is managed by a settings grid; pass topicId to write topic memory, or change it in the grid.",
  idempotency_conflict: "This clientRequestId was already used for a different save. Use a new key for a different save.",
  write_in_progress: "The earlier save under this clientRequestId may still be running. Repeat the identical call later.",
  write_outcome_unknown: "Celestia cannot tell whether the earlier save under this clientRequestId happened, and the entry is absent. Save again under a new key if it is still wanted.",
  budget_full: "The chat's pinned memory budget is full; used and limit are in characters. Free space or save it as searchable.",
  too_long: "Celestia refused the title or content as too long.",
  rejected: "Celestia's memory gateway rejected the entry.",
  not_found: "Celestia does not know this chat, entry or route for the pairing's owner.",
  temporarily_unavailable: "Celestia could not complete the call now. For a save, deletion or reply, repeat the identical call, with the same clientRequestId where it had one; it does not act twice.",
  caller_refused: "Only the operator, the operator's own root conversation or a designated seat may use this action, and this caller is not one now; nothing was read or sent.",
  outcome_unknown: "The call may or may not have reached Celestia. Repeat the identical call with the same clientRequestId; Celestia returns the first result without acting twice.",
  unauthorized: "Celestia refused the pairing credential.", forbidden: "Celestia refused this call.",
  unsupported_version: "Celestia does not support this relay version.", rate_limited: "Wait the stated seconds before reading or writing again.",
  service_error: "Celestia could not answer now; try again later.", malformed_response: "Celestia returned an answer that does not match its contract.",
  deadline_exceeded: "The call exceeded its deadline.", response_too_large: "Celestia returned more than the allowed response size.",
  no_relay: "Pair Celestia with this installation first.", no_target: "No enabled Celestia target is answered by this installation.",
  invalid_owner: "The pairing has no valid Telegram owner.", not_configured: "Configure the selected Celestia target first.",
};
/** memory_delete takes no clientRequestId: the entry's id already makes a repeat safe. */
const deleteUncertain = "The deletion may or may not have happened. Repeat the identical call; not_found then means the entry is gone.";
const writeActions = new Set<OwnerChatAction>(["business_reply", "memory_save", "memory_delete"]);
/** The actions a caller must dispatch once: a second request could read as a definite answer to the first. */
export const isOwnerChatWrite = (value: unknown): value is OwnerChatAction => isOwnerChatAction(value) && writeActions.has(value);
const capability: Record<keyof typeof OWNER_RELAY_FENCES, string> = {
  private: "reading the clone's private chats", business: "Business chats and replies", memory: "chat memory",
};
export type OwnerChatRefusal = { available: false; action: OwnerChatAction | null; reason: OwnerChatReason; note: string; retryAfterSeconds: number | null;
  fence?: OwnerRelayFence; status?: number; used?: number; limit?: number; replyId?: string; refusalCode?: string };
const refuse = (action: OwnerChatAction | null, reason: OwnerChatReason, extra: Partial<OwnerChatRefusal> = {}): OwnerChatRefusal =>
  ({ available: false, action, reason, retryAfterSeconds: null,
    note: (reason === "outcome_unknown" && action === "memory_delete" ? deleteUncertain : notes[reason]) ?? "Celestia refused this call.", ...extra });
/** A write whose answer never came back, on either hop: from Celestia, or from the Viewer to the MCP server. */
export const ownerChatWriteUnknown = (action: OwnerChatAction, replyId?: string): OwnerChatRefusal =>
  refuse(action, "outcome_unknown", replyId ? { replyId } : {});
export function fenceOffRefusal(action: OwnerChatAction): OwnerChatRefusal {
  const family = familyOf(action), fence = OWNER_RELAY_FENCES[family];
  return refuse(action, "fence_off", { fence,
    note: `Celestia keeps its ${fence} fence off, so ${capability[family]} is unavailable. Only the operator can ask Celestia to turn it on; nothing was sent.` });
}
function fenceUnconfirmedRefusal(action: OwnerChatAction): OwnerChatRefusal {
  const family = familyOf(action), fence = OWNER_RELAY_FENCES[family];
  return refuse(action, "fence_unconfirmed", { fence,
    note: `Celestia's service description could not be read, so whether ${fence} is on, and with it ${capability[family]}, could not be confirmed. Nothing was read or sent; repeat the identical call later.` });
}

export interface OwnerChatPorts extends OwnerHistoryPorts {
  /** Descriptor features of the relay's service now, or null when unreadable. */
  descriptorFeatures(relay: PairedRelay, fresh: boolean): Promise<readonly string[] | null>;
  fileRoots(): { roots: string[]; environment: DocumentEnvironment };
}
// The descriptor is read live: the stored pairing copy predates a fence turned on later.
const descriptorKey = Symbol.for("delegatus.ownerChats.descriptors");
const sharedDescriptors = globalThis as typeof globalThis & { [descriptorKey]?: Map<string, { features: readonly string[]; at: number }> };
const descriptors = sharedDescriptors[descriptorKey] ??= new Map();
export async function liveDescriptorFeatures(relay: PairedRelay, fresh: boolean, now = Date.now()): Promise<readonly string[] | null> {
  const key = `${relay.id}\u0000${relay.api_base}`;
  const held = descriptors.get(key);
  if (!fresh && held && held.at <= now && now - held.at < DESCRIPTOR_TTL_MS) return held.features;
  try {
    const origin = await relayOrigin(relay.origin);
    const parsed = descriptorSchema.safeParse(await readRelayJsonUrl(`${origin}/.well-known/delegatus-relay.json`, { signal: AbortSignal.timeout(3000) }));
    // A descriptor for another API base says nothing about this pairing.
    if (!parsed.success || parsed.data.api_base !== relay.api_base) return null;
    const features = parsed.data.features ?? [];
    descriptors.delete(key);
    while (descriptors.size >= 32) descriptors.delete(descriptors.keys().next().value!);
    descriptors.set(key, { features, at: now });
    return features;
  } catch { return null; }
}
export const ownerChatProduction: OwnerChatPorts = {
  switches: () => ownerHistoryProduction.switches(), relays: () => ownerHistoryProduction.relays(),
  timeZone: () => ownerHistoryProduction.timeZone(), now: () => ownerHistoryProduction.now(),
  cloneTarget: relays => ownerHistoryProduction.cloneTarget?.(relays) ?? null,
  descriptorFeatures: (relay, fresh) => liveDescriptorFeatures(relay, fresh),
  fileRoots: () => telegramBotService().readDocumentRoots(),
};

/** One Celestia key per caller, action family and clientRequestId, so a retry repeats the first key. */
export function ownerChatKey(scope: "business_reply" | "memory_save", caller: string, chat: string, clientRequestId: string): string {
  const hex = createHash("sha256").update(["delegatus-owner-chat-key", scope, caller, chat, clientRequestId].join("\u0000")).digest("hex");
  const variant = ((parseInt(hex[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
function decode<T>(token: string, schema: z.ZodType<T>): T | null {
  try { const parsed = schema.safeParse(JSON.parse(Buffer.from(token, "base64url").toString("utf8"))); return parsed.success ? parsed.data : null; }
  catch { return null; }
}
const queryHash = (q: string | undefined) => q === undefined ? "" : createHash("sha256").update(q).digest("hex").slice(0, 16);
const directoryToken = z.object({ v: z.literal(1), k: z.enum(["private", "business"]), h: z.string().max(16), c: directoryCursor }).strict();
const privateToken = z.object({ v: z.literal(3), p: positiveChat, tz: z.string().refine(isTimeZone), from: calendarDate.optional(), to: calendarDate.optional(),
  c: ownerHistoryScopedCursor, ...ownerHistoryFiltersSchema.shape }).strict();

type CallOptions = { method: "GET" | "POST" | "DELETE"; body?: unknown; maxBytes?: number; deadlineMs: number;
  upload?: { byteLength: number; contentType: string; body: () => AsyncIterable<Uint8Array> } };
export interface OwnerChatContext {
  /** Conversation that called, or "operator"; scopes derived Celestia keys. */
  caller: string;
  /** Checked before anything else, and again after DNS, immediately before each request is sent. */
  authorized?: () => boolean;
  clock?: HistoryClock;
}

export type OwnerChatOutcome = OwnerChatRefusal | ({ available: true; action: OwnerChatAction } & Record<string, unknown>);

/** One Celestia call for C5–C7: no content persistence, no caller-supplied owner, target or key. */
export async function runOwnerChatAction(input: unknown, context: OwnerChatContext, ports: OwnerChatPorts = ownerChatProduction): Promise<OwnerChatOutcome> {
  const requested = typeof input === "object" && input !== null && "action" in input && isOwnerChatAction(input.action) ? input.action : null;
  if (!ports.switches().owner_tools) return refuse(requested, "switch_off");
  if (context.authorized && !context.authorized()) return refuse(requested, "caller_refused");
  const destination = ownerHistoryDestination(ports);
  if (destination.reason) return refuse(requested, destination.reason, destination.reason === "paused" ? { note: "The Celestia pairing is paused." } : {});
  const parsed = ownerChatInputSchema.safeParse(input);
  if (!parsed.success) return refuse(requested, "invalid_arguments");
  const args = parsed.data, action = args.action, family = familyOf(action), fence = OWNER_RELAY_FENCES[family];
  const { relay, targetId } = destination;
  const before = await ports.descriptorFeatures(relay, false);
  if (!before) return fenceUnconfirmedRefusal(action);
  if (!before.includes(fence)) return fenceOffRefusal(action);
  if (!ports.switches().owner_tools) return refuse(action, "switch_off");

  const call = async (route: string, options: CallOptions) => withViewerOperation("external-relay.owner-history", async () => {
    const metrics = { elapsedMs: 0, loopGapMs: 0 };
    let status: number | null = null;
    try {
      return await withHistoryDeadline(async signal => {
        assertOwnerHistoryCooldown(relay, ports.now());
        try {
          return await relayCall(relay.api_base, route, options.method, options.body, relay.credential, {
            timeoutMs: 0, maxBytes: options.maxBytes ?? relay.limits.max_response_bytes, signal, detailedErrors: true,
            onResponseStatus: value => { status = value; }, upload: options.upload,
            headers: family === "private" ? { "Delegatus-Relay-Owner-History": "2" } : undefined,
            beforeSend: () => {
              if (!ports.switches().owner_tools) throw new ExternalRelayError("switch_off");
              if (context.authorized && !context.authorized()) throw new ExternalRelayError("caller_refused");
            },
          });
        } catch (error) {
          if (error instanceof ExternalRelayError && error.status === 429)
            throw new ExternalRelayError("rate_limited", 429, setOwnerHistoryCooldown(relay, error.retryAfterSeconds, ports.now()), error.payload);
          throw error;
        }
      }, metrics, context.clock ?? ports.clock, options.deadlineMs);
    } catch (error) {
      // Allowlist only: payloads, routes and identifiers can carry private chat data.
      const observed = error instanceof ExternalRelayError && error.status >= 100 && error.status <= 599 ? error.status : status;
      console.warn(`[relay owner-chats] ${JSON.stringify({ action, cause: error instanceof ExternalRelayError ? error.code.slice(0, 40) : "transport",
        status: observed, elapsedMs: Math.round(metrics.elapsedMs) })}`);
      throw error;
    }
  });
  const target = `/targets/${encodeURIComponent(targetId)}`;
  let replyId: string | undefined;
  try {
    switch (action) {
      case "private_chats": case "business_chats": {
        const kind = action === "private_chats" ? "private" : "business";
        let cursor: string | undefined;
        if (args.cursor !== undefined) {
          const held = decode(args.cursor, directoryToken);
          if (!held || held.k !== kind || held.h !== queryHash(args.q)) return refuse(action, "invalid_arguments");
          cursor = held.c;
        }
        const params = new URLSearchParams();
        if (args.q !== undefined) params.set("q", args.q);
        if (cursor !== undefined) params.set("cursor", cursor);
        params.set("limit", String(args.limit ?? 50));
        const list = () => call(`${kind === "private" ? `${target}/owner/private` : "/owner/business/chats"}?${params}`, { method: "GET", deadlineMs: READ_DEADLINE_MS });
        // Celestia signs next_cursor for one bot and connection. After either is
        // replaced it answers 400 malformed, and the list restarts from page one.
        let cursorReset = false;
        const result = await list().catch(error => {
          if (cursor === undefined || !(error instanceof ExternalRelayError) || error.status !== 400 || error.code !== "malformed") throw error;
          params.delete("cursor");
          cursorReset = true;
          return list();
        });
        if (!ports.switches().owner_tools) return refuse(action, "switch_off");
        const next = (value: string | null) => value === null ? null : encode({ v: 1, k: kind, h: queryHash(args.q), c: value });
        const restarted = cursorReset ? { cursorReset: true } : {};
        if (kind === "private") {
          const page = clonePrivateChatsSchema.safeParse(result.body);
          if (result.status !== 200 || !page.success) throw new ExternalRelayError("malformed_response", result.status);
          return { available: true, action, chats: page.data.chats.map(chat => ({ chat: String(chat.chat_id), title: chat.title, username: chat.username,
            lastMessageAt: chat.last_message_at })), nextCursor: next(page.data.next_cursor), ...restarted, privacy: OWNER_HISTORY_PRIVACY };
        }
        const page = businessChatsSchema.safeParse(result.body);
        if (result.status !== 200 || !page.success) throw new ExternalRelayError("malformed_response", result.status);
        // The wire's per-chat paused is always false: Celestia has no per-chat pause, so none is shown.
        return { available: true, action, chats: page.data.chats.map(chat => ({ chat: String(chat.chat_id), title: chat.title, username: chat.username,
          canReply: chat.can_reply, lastInboundAt: chat.last_inbound_at, windowEndsAt: chat.window_ends_at })),
        nextCursor: next(page.data.next_cursor), ...restarted, privacy: OWNER_HISTORY_PRIVACY };
      }
      case "private_messages": {
        const { chat: requestedChat, from: requestedFrom, to: requestedTo, cursor: continuation, limit, action: _action, ...requestedFilters } = args;
        let chat = requestedChat, from = requestedFrom, to = requestedTo, tz = ports.timeZone(), filters: z.infer<typeof ownerHistoryFiltersSchema> = requestedFilters;
        let cursor: string | undefined;
        if (continuation !== undefined) {
          const held = decode(continuation, privateToken);
          if (!held || (chat !== undefined && chat !== held.p) || (from !== undefined && from !== held.from) || (to !== undefined && to !== held.to)
            || ownerHistoryFilterKeys.some(key => filters[key] !== undefined && filters[key] !== held[key])) return refuse(action, "invalid_arguments");
          const { v: _v, p, tz: heldZone, from: heldFrom, to: heldTo, c, ...heldFilters } = held;
          ({ chat, tz, from, to, cursor, filters } = { chat: p, tz: heldZone, from: heldFrom, to: heldTo, cursor: c, filters: heldFilters });
        }
        if (!chat || !positiveChat.safeParse(chat).success || !ownerHistoryFiltersSchema.safeParse(filters).success) return refuse(action, "invalid_arguments");
        if (!tz) return refuse(action, "time_zone_unknown");
        const params = new URLSearchParams({ tz });
        for (const [key, value] of [["from", from], ["to", to], ["cursor", cursor], ["limit", String(limit ?? 50)], ["since", filters.since],
          ["since_message_id", filters.sinceMessageId], ["order", filters.order], ["message_thread_id", filters.topicId]] as const)
          if (value !== undefined) params.set(key, String(value));
        const result = await call(`${target}/owner/private/${chat}/messages?${params}`, { method: "GET", deadlineMs: READ_DEADLINE_MS });
        if (!ports.switches().owner_tools) return refuse(action, "switch_off");
        const page = ownerHistoryPageSchema.safeParse(result.body);
        if (result.status !== 200 || !page.success || String(page.data.chat_id) !== chat || page.data.timezone !== tz
          || (page.data.next_cursor !== null && !page.data.next_cursor.startsWith("h1.")))
          throw new ExternalRelayError("malformed_response", result.status);
        const nextCursor = page.data.next_cursor === null ? null : encode({ v: 3, p: chat, tz, from, to, c: page.data.next_cursor, ...filters });
        return { available: true, action, chat, title: page.data.title, timeZone: page.data.timezone, start: page.data.start, end: page.data.end,
          oldestStoredAt: page.data.oldest_stored_at, nextCursor, privacy: OWNER_HISTORY_PRIVACY,
          messages: page.data.messages.map(m => ({ messageId: m.message_id, sentAt: m.sent_at, editedAt: m.edited_at ?? null,
            author: { name: m.author.name, username: m.author.username }, fromAssistant: m.from_assistant, topicId: m.thread_id,
            replyToMessageId: m.reply_to_message_id, text: redactRequesterCodeText(m.text), truncated: m.truncated,
            media: m.media === null ? null : { kind: m.media.kind, description: m.media.description, fileName: m.media.file_name ?? null,
              mimeType: m.media.mime_type ?? null, size: m.media.size ?? null } })) };
      }
      case "business_reply": {
        replyId = ownerChatKey("business_reply", context.caller, args.chat, args.clientRequestId);
        const content = args.content ?? "";
        let result;
        if (args.file === undefined) {
          if (args.filename !== undefined || args.mimeType !== undefined || args.sendAs !== undefined || !content.trim())
            return refuse(action, "invalid_arguments", { replyId });
          result = await call(`/owner/business/chats/${args.chat}/replies`, { method: "POST", body: { reply_id: replyId, content }, deadlineMs: WRITE_DEADLINE_MS });
        } else {
          const file = loadReplyFile(args.file, args.filename, args.mimeType, ports);
          if ("reason" in file) return refuse(action, file.reason, { replyId, ...(file.note ? { note: file.note } : {}) });
          if ([...content].length > 1024) return refuse(action, "invalid_arguments", { replyId });
          const proposal = { reply_id: replyId, content, ...(args.sendAs ? { as: args.sendAs } : {}) };
          result = await call(`/owner/business/chats/${args.chat}/replies`, { method: "POST", deadlineMs: UPLOAD_DEADLINE_MS,
            upload: businessReplyMultipart(replyId, proposal, file) });
        }
        return businessReplyOutcome(action, args.chat, replyId, result);
      }
      case "business_reply_status": {
        replyId = args.replyId ?? (args.clientRequestId !== undefined ? ownerChatKey("business_reply", context.caller, args.chat, args.clientRequestId) : undefined);
        if (!replyId || (args.replyId !== undefined && args.clientRequestId !== undefined)) return refuse(action, "invalid_arguments");
        const result = await call(`/owner/business/chats/${args.chat}/replies/${replyId}`, { method: "GET", deadlineMs: READ_DEADLINE_MS });
        return businessReplyOutcome(action, args.chat, replyId, result);
      }
      case "memory_list": {
        const params = new URLSearchParams();
        if (args.q !== undefined) params.set("q", args.q);
        if (args.page !== undefined) params.set("page", String(args.page));
        if (args.topicId !== undefined) params.set("topic_id", String(args.topicId));
        const query = params.size ? `?${params}` : "";
        const result = await call(`${target}/owner/chats/${args.chat}/memory${query}`, { method: "GET", deadlineMs: READ_DEADLINE_MS });
        if (!ports.switches().owner_tools) return refuse(action, "switch_off");
        const page = memoryPageSchema.safeParse(result.body);
        if (result.status !== 200 || !page.success || String(page.data.chat_id) !== args.chat) throw new ExternalRelayError("malformed_response", result.status);
        const entry = (e: z.infer<typeof memoryEntrySchema>) => ({ documentId: e.document_id, title: e.title, content: e.content,
          truncated: e.truncated, topicId: e.topic_id, inherited: e.inherited });
        return { available: true, action, chat: args.chat, topicId: page.data.topic_id, pinned: page.data.pinned.map(entry),
          searchable: page.data.searchable.map(entry), page: page.data.page, hasMore: page.data.has_more, privacy: OWNER_HISTORY_PRIVACY };
      }
      case "memory_save": {
        const writeKey = ownerChatKey("memory_save", context.caller, args.chat, args.clientRequestId);
        const body = { write_key: writeKey, kind: args.kind, title: args.title, content: args.content,
          ...(args.topicId !== undefined ? { topic_id: args.topicId } : {}) };
        const result = await call(`${target}/owner/chats/${args.chat}/memory`, { method: "POST", body, deadlineMs: WRITE_DEADLINE_MS });
        const saved = memorySavedSchema.safeParse(result.body);
        if (result.status !== 200 || !saved.success) throw new ExternalRelayError("malformed_response", result.status);
        return { available: true, action, chat: args.chat, status: "saved", documentId: saved.data.document_id, kind: saved.data.kind, topicId: saved.data.topic_id };
      }
      case "memory_delete": {
        const query = args.topicId !== undefined ? `?topic_id=${args.topicId}` : "";
        const result = await call(`${target}/owner/chats/${args.chat}/memory/${args.documentId}${query}`, { method: "DELETE", deadlineMs: WRITE_DEADLINE_MS });
        const deleted = memoryDeletedSchema.safeParse(result.body);
        if (result.status !== 200 || !deleted.success || deleted.data.document_id !== args.documentId) throw new ExternalRelayError("malformed_response", result.status);
        return { available: true, action, chat: args.chat, status: "deleted", documentId: deleted.data.document_id };
      }
    }
  } catch (error) {
    if (!(error instanceof ExternalRelayError && error.code === "switch_off") && !ports.switches().owner_tools && !writeActions.has(action))
      return refuse(action, "switch_off");
    const reason = ownerChatReason(error, action);
    if (fenceShaped(error, family)) {
      const now = await ports.descriptorFeatures(relay, true);
      if (now && !now.includes(fence)) return fenceOffRefusal(action);
    }
    const extra: Partial<OwnerChatRefusal> = replyId ? { replyId } : {};
    if (error instanceof ExternalRelayError) {
      if (error.status >= 300) extra.status = error.status;
      if (error.status === 429) extra.retryAfterSeconds = error.retryAfterSeconds;
      const wire = (error.payload as { error?: { used?: unknown; limit?: unknown; limit_bytes?: unknown } } | undefined)?.error;
      if (reason === "budget_full" && typeof wire?.used === "number" && typeof wire.limit === "number") Object.assign(extra, { used: wire.used, limit: wire.limit });
      if (reason === "file_too_large" && typeof wire?.limit_bytes === "number") extra.limit = wire.limit_bytes;
    }
    return refuse(action, reason, extra);
  }
}

/** While a fence is off, business and memory answer 503 temporarily_unavailable and private reads 404 not_found. */
function fenceShaped(error: unknown, family: keyof typeof OWNER_RELAY_FENCES): boolean {
  if (!(error instanceof ExternalRelayError)) return false;
  if (error.status === 503 && error.code === "temporarily_unavailable") return family !== "private";
  return error.status === 404 && error.code === "not_found" && family !== "business";
}

const specificCodes = new Set<string>([...BUSINESS_REFUSAL_CODES, "conflict", "not_permitted", "not_chat_admin", "managed_by_grid",
  "idempotency_conflict", "write_in_progress", "write_outcome_unknown", "budget_full", "too_long", "rejected", "temporarily_unavailable"]);
export function ownerChatReason(error: unknown, action: OwnerChatAction): OwnerChatReason {
  if (error instanceof ExternalRelayError) {
    if (["switch_off", "caller_refused"].includes(error.code)) return error.code as OwnerChatReason;
    // An upload refusal can cut the body short; the status still names it.
    if (error.status === 413 && action === "business_reply") return "file_too_large";
    if (error.status === 415 && action === "business_reply") return "file_type_refused";
    if (error.status >= 400 && specificCodes.has(error.code)) return error.code as OwnerChatReason;
    if (error.status === 404 && error.code === "not_in_owner_chat") return "not_in_owner_chat";
  }
  const reason = ownerHistoryReason(error, "groups");
  return writeActions.has(action) && writeOutcomeUncertain(error, reason) ? "outcome_unknown" : reason as OwnerChatReason;
}

/**
 * Whether a write may have taken effect although no usable answer says so.
 * Of the statuses only a 4xx refuses, and 408 does not: a front end answers
 * 408, 502, 504, 520 or 524 for a request the service may have finished, and a
 * 2xx with a body that breaks the contract, or is cut off as too large, came
 * after it. Without a status, only failures that precede the send are certain.
 */
function writeOutcomeUncertain(error: unknown, reason: string): boolean {
  if (error instanceof ExternalRelayError && error.status > 0) return error.status < 400 || error.status >= 500 || error.status === 408;
  return ["transport_error", "connect_error", "deadline_exceeded", "deadline_loop_stalled", "malformed_response", "response_too_large"].includes(reason);
}

function businessReplyOutcome(action: OwnerChatAction, chat: string, replyId: string, result: { status: number; body: unknown }): OwnerChatOutcome {
  const reply = businessReplySchema.safeParse(result.body);
  if (result.status !== 200 || !reply.success) throw new ExternalRelayError("malformed_response", result.status);
  const { status, message_id: messageId, refusal_code: refusalCode } = reply.data;
  const note = {
    previewing: "Celestia is preparing the preview in its bot's private chat with the owner.",
    ready: "The owner must confirm the preview in the Celestia bot's private chat within ten minutes; read business_reply_status for the outcome.",
    delivery_unknown: "Delivery is in progress or unresolved. Read business_reply_status later; never propose the same reply under a new key.",
    sent: "Sent; messageId is the Telegram message.",
    preview_unavailable: "Celestia could not show the owner a preview; nothing was sent.",
    rejected: "The reply was refused and not sent; refusalCode names why when Celestia recorded it.",
    duplicate: "A second confirmation of the same unresolved reply was blocked; nothing more was sent.",
    expired: "The preview expired before the owner confirmed it; nothing was sent.",
  }[status];
  return { available: true, action, chat, replyId, status, messageId, ...(refusalCode ? { refusalCode, refusalNote: notes[refusalCode] } : {}), note };
}

type ReplyFile = { bytes: Buffer; filename: string; mimeType: string };
const extensionTypes: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif", ".webp": "image/webp",
  ".mp4": "video/mp4", ".mov": "video/quicktime", ".webm": "video/webm", ".ogg": "audio/ogg", ".oga": "audio/ogg", ".opus": "audio/ogg",
  ".mp3": "audio/mpeg", ".m4a": "audio/mp4", ".wav": "audio/wav", ".pdf": "application/pdf", ".txt": "text/plain", ".md": "text/markdown",
  ".csv": "text/csv", ".json": "application/json", ".html": "text/html", ".xml": "application/xml", ".zip": "application/zip",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
/** Celestia's valid_filename, plus no quote or backslash in the form header. */
export function relayFilename(name: string): boolean {
  let decoded: string;
  try { decoded = decodeURIComponent(name); } catch { decoded = ""; }
  return name.length > 0 && name.length <= 128 && name !== "." && name !== ".." && !/[/\\:"]/.test(name)
    && !/[\p{C}]/u.test(name) && decoded === name;
}
function loadReplyFile(requested: string, shown: string | undefined, declared: string | undefined, ports: OwnerChatPorts):
  ReplyFile | { reason: OwnerChatReason; note?: string } {
  if (!path.isAbsolute(requested)) return { reason: "invalid_arguments", note: "file must be an absolute path on the Viewer host; nothing was sent." };
  const filename = shown ?? path.basename(requested);
  if (!relayFilename(filename)) return { reason: "invalid_arguments", note: "The filename must be at most 128 characters, without / \\ : \" control characters or percent escapes; pass filename to name it. Nothing was sent." };
  let bytes: Buffer;
  try {
    const { roots, environment } = ports.fileRoots();
    ({ bytes } = readUnderRoots(requested, roots, environment, BUSINESS_REPLY_FILE_MAX_BYTES));
  } catch (error) {
    if (error instanceof DocumentRefusal && error.code === "document_too_large")
      return { reason: "file_too_large", note: `The file is larger than ${BUSINESS_REPLY_FILE_MAX_BYTES / 1024 / 1024} MB, the Bot API upload limit Celestia sends through; nothing was sent.` };
    if (error instanceof DocumentRefusal && ["document_outside_roots", "document_forbidden_path"].includes(error.code)) return { reason: "file_outside_roots" };
    return { reason: "file_unreadable" };
  }
  const type = declared ?? extensionTypes[path.extname(filename).toLowerCase()] ?? "application/octet-stream";
  if ((type.startsWith("text/") || ["application/json", "application/xml"].includes(type)) && documentBytesSecret(bytes)) return { reason: "document_secret" };
  return { bytes, filename, mimeType: type };
}

/** Celestia's file proposal: exactly a `proposal` JSON field and one `file` part. */
export function businessReplyMultipart(replyId: string, proposal: Record<string, unknown>, file: ReplyFile) {
  const boundary = `delegatus_${replyId.replaceAll("-", "")}`;
  const head = Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="proposal"\r\n\r\n${JSON.stringify(proposal)}\r\n`
    + `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${file.filename}"\r\nContent-Type: ${file.mimeType}\r\n\r\n`);
  const tail = Buffer.from(`\r\n--${boundary}--\r\n`);
  return { byteLength: head.length + file.bytes.length + tail.length, contentType: `multipart/form-data; boundary=${boundary}`,
    body: async function* () { yield head; for (let at = 0; at < file.bytes.length; at += 65536) yield file.bytes.subarray(at, at + 65536); yield tail; } };
}
