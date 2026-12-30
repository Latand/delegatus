import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { BotSelector, botRows, publicBot, publicRefusals, type PostingAuthority, type PostingBot, type PostingCapability } from "./multiBot";
import { cloneInput, clonePayloadSupported, productionClonePosting, type ClonePostingPort } from "./clone";
import { TelegramBotError, cloneOutcomeText, sendFailure } from "./errors";
export { TelegramBotError } from "./errors";
import path from "node:path";
import { plainTelegramText, telegramCaption, type MessageText } from "./plainText";
import { decodeHTML } from "entities";
import type { TelegramPublishReceipt } from "@/lib/externalRelay/publish";
import { cloneSenderIdentity, isCloneOwnerChat } from "@/lib/externalRelay/cloneDirectory";
import { ownerReviewDestination, publishDurableTelegramMessage, telegramPublicationTarget } from "@/lib/externalRelay/telegramPublication";
import { effectiveReportTelegram } from "@/lib/projects/settings";
import type { OwnerDestinationFailure } from "@/lib/externalRelay/ownerDestination";
import { cloneMethodPayload, cloneMultipartFits, type CloneSendLimits } from "@/lib/externalRelay/cloneMethods";

import { agentRegistry } from "@/lib/agent/registry";
import { stateDir } from "@/lib/configDir";
import { homeDirectory } from "@/lib/platformHome";
import { teamTelegramHook } from "@/lib/team";

import { parseTelegramChatReference } from "../chatReference";
import { ensureTelegramStateDir, UnsafeTelegramSessionError } from "../sessionStore";

import {
  BOT_CHATS_CAP,
  BOT_MESSAGES_LIMIT,
  BOT_MESSAGES_MAX_CHARS,
  BOT_TEXT_MAX_PARTS,
  BOT_TEXT_PART_CHARS,
  DISCONNECTED_BOT_STATUS,
  RECEIVING_NOTES,
  TELEGRAM_BOT_LIMITS,
  suggestChatAlias,
  validBotToken,
  validChatAlias,
  validTelegramChatId,
  type TelegramBotAgentChat,
  type TelegramBotAttribution,
  type TelegramBotChatView,
  type TelegramBotChatsAnswer,
  type TelegramBotMemberStatus,
  type TelegramBotMediaInput,
  type TelegramBotMessagesAnswer,
  type TelegramBotReceiving,
  type TelegramBotSendAnswer,
  type TelegramBotStatusPayload,
} from "./contracts";
import type { SecretOrderVia } from "./store";
import { assertSafeDocumentMetadataAt, checkPhotoBytes, defaultDocumentRoots, DocumentRefusal, loadDocument, normalizeDocumentRoots, readUnderRoots, type DocumentEnvironment } from "./documents";
import { ensureGroupIntake, ownerGroupMembership, productionGroupIntakePorts, wakeGroupIntake } from "./groupIntake";
import { sentMediaKind, TelegramBotStore, type BotRow, type ChatRow, type GroupIntakeState, type SendRow, type TgChat, type TgUpdate, type TgUser } from "./store";
import { admitReportReplies, drainReportReplies, productionReportReplyPorts, type ReportReplyPorts } from "./reportReplies";
import { outboundPostingAllowed, recordOutbound, outboundState, type OutboundMessage, type PublicationTarget } from "./outbound";
import { OutboundPublication } from "./outboundPublication";
import { PERSON_BLOCKED_BOT, personRefusal, postRefusal } from "./postingRule";
import { telegramReactionCatalogSchema, telegramReactionMessageIdSchema, telegramReactionSchema, type TelegramReactionCatalog } from "./reactions";
import {
  createBotApiTransport,
  removeBotToken,
  saveSendingBotToken, removeSendingBotToken, removeSendingBotTokens, withSendingBotTokens,
  saveBotToken,
  withStoredBotToken,
  validBotFilePath,
  type BotCallResult,
  type BotTransport,
} from "./transport";

/**
 * The Telegram bot account (`docs/design/telegram-bot-account.md`).
 *
 * One service per process, reached through {@link telegramBotService}: the
 * operator route (connect, refresh, allowlist, remove), the agent route
 * the Viewer MCP tools call, and the update poller
 * the release that owns traffic starts. It never holds the token itself — only
 * the transport built from it, whose one member is `call`.
 */

/** Internal, already-admitted prototype copies; never an agent-supplied file path. */
export interface TelegramRichMessage {
  markdown: string;
  plainText?: string;
  images: Array<{ id: string; blob: Blob }>;
}
const PROTOTYPE_REVIEW_CALLER = "prototype-review";

type PlainReviewPlan = { method: "sendMessage"; text: string; senderId: string; marked: boolean; fallbackKey?: string };
type RichReviewPlan = { kind: "rich-review"; method: "sendRichMessage"; senderId: string; digest: string; publicationMarked: boolean[];
  parts: TelegramRichMessage[] };

function readPlainReviewPlan(plan: string): PlainReviewPlan {
  try {
    const saved: Partial<PlainReviewPlan> = JSON.parse(plan);
    if (saved?.method === "sendMessage" && typeof saved.text === "string" && saved.text.trim()
      && saved.text.length <= BOT_TEXT_PART_CHARS && typeof saved.senderId === "string"
      && typeof saved.marked === "boolean" && (saved.fallbackKey === undefined || typeof saved.fallbackKey === "string"))
      return { method: saved.method, text: saved.text, senderId: saved.senderId, marked: saved.marked,
        ...(saved.fallbackKey ? { fallbackKey: saved.fallbackKey } : {}) };
  } catch { /* An unreadable plan cannot be replayed safely. */ }
  throw new TelegramBotError("send_uncertain", "the original review text plan is unavailable; keep the same review key");
}
function readRichReviewPlan(plan: string): RichReviewPlan {
  try {
    const saved = JSON.parse(plan) as { kind?: unknown; method?: unknown; senderId?: unknown; digest?: unknown; publicationMarked?: unknown;
      parts?: Array<{ markdown?: unknown; plainText?: unknown; images?: Array<{ id?: unknown; type?: unknown; base64?: unknown }> }> };
    if (saved.kind !== "rich-review" || saved.method !== "sendRichMessage" || typeof saved.senderId !== "string"
      || typeof saved.digest !== "string" || !/^sendRichMessage:[a-f0-9]{64}$/.test(saved.digest)
      || !Array.isArray(saved.publicationMarked) || saved.publicationMarked.length < 1 || saved.publicationMarked.length > 50
      || !saved.publicationMarked.every(value => typeof value === "boolean")
      || !Array.isArray(saved.parts) || saved.parts.length !== saved.publicationMarked.length) throw new Error("invalid plan");
    const parts = saved.parts.map(part => {
      if (!part || typeof part.markdown !== "string" || !part.markdown || typeof part.plainText !== "undefined" && typeof part.plainText !== "string"
        || !Array.isArray(part.images) || part.images.length > 50) throw new Error("invalid part");
      const images = part.images.map(image => {
        if (!image || typeof image.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(image.id)
          || typeof image.type !== "string" || typeof image.base64 !== "string" || image.base64.length > 14_000_000
          || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(image.base64)) throw new Error("invalid image");
        return { id: image.id, blob: new Blob([Buffer.from(image.base64, "base64")], { type: image.type }) };
      });
      return { markdown: part.markdown, ...(part.plainText === undefined ? {} : { plainText: part.plainText }), images };
    });
    if (!saved.senderId || parts.some(part => new Set(part.images.map(image => image.id)).size !== part.images.length))
      throw new Error("invalid sender or image identity");
    return { kind: "rich-review", method: "sendRichMessage", senderId: saved.senderId, digest: saved.digest,
      publicationMarked: [...saved.publicationMarked] as boolean[], parts };
  } catch { throw new TelegramBotError("send_uncertain", "the original review message plan is unavailable; keep the same review key"); }
}
async function serializeRichReviewPlan(plan: RichReviewPlan): Promise<string> {
  return JSON.stringify({ ...plan, parts: await Promise.all(plan.parts.map(async part => ({ markdown: part.markdown,
    ...(part.plainText === undefined ? {} : { plainText: part.plainText }), images: await Promise.all(part.images.map(async image => ({
      id: image.id, type: image.blob.type, base64: Buffer.from(await image.blob.arrayBuffer()).toString("base64"),
    }))) }))) });
}
function richMessageParams({ markdown, images }: TelegramRichMessage, topicId: number | null = null): Record<string, unknown> {
  return {
    ...(topicId === null ? {} : { message_thread_id: topicId }),
    rich_message: { markdown, ...(images.length ? { media: images.map(i => ({ id: i.id, media: { type: "photo", media: `attach://${i.id}` } })) } : {}) },
    ...Object.fromEntries(images.map(i => [i.id, i.blob])),
  };
}

export interface TelegramBotDependencies {
  clones?: ClonePostingPort;
  transportFor(token: string): BotTransport;
  openStore(): TelegramBotStore;
  removeStoreFiles(): void;
  saveToken(token: string, botId: string, now: Date): void;
  withStoredToken<T>(use: (token: string, botId: string) => T): T | null;
  removeToken(): void;
  saveSendingToken?(token: string, botId: string, now: Date): void;
  withSendingTokens?<T>(use: (token: string, botId: string) => T): T[];
  removeSendingToken?(botId: string): void;
  removeSendingTokens?(): void;
  now(): Date;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  conversationTitle(conversationId: string): string | null;
  /** The Viewer host's home (for the default document root) and the state
      directory no document may come from. */
  documentEnvironment(): DocumentEnvironment;
  /** The paired owner's Telegram private chat id, or null while no current
      pairing names one. The only destination of an operator-ordered secret. */
  ownerChatId?(): string | null;
  /** The team module's `/start <code>` hook: the reply to send, or null. */
  signInHook?(input: { from: TgUser | undefined; chatType: string; text: string | undefined }): string | null;
  reportReplies?: ReportReplyPorts;
  publicationTarget?(botId: string): PublicationTarget | null;
  /** History publication follows the durable local receipt. */
  publishMessage?(receipt: TelegramPublishReceipt, authorize?: () => void): unknown;
  /** False while no store file exists, so a background reader never creates one. */
  storeExists?(): boolean;
  /** Group intake: whether the pairing's owner is in the group, and the reader to wake. */
  ownerGroupMembership?(chatId: string): Promise<"member" | "not_member" | "unavailable">;
  wakeGroupIntake?(): void;
}

export type PollStep = { next: "continue"; delayMs: number } | { next: "stop" };

/** An explicit operator order to deliver a secret, resolved by the agent
    route: `sentBy` comes from the caller's verified identity, never from an
    argument. */
export interface TelegramSecretOrder {
  quote: string;
  via: SecretOrderVia;
  /** `operator`, or the sending seat's conversation id. */
  sentBy: string;
}

const SECRET_ORDER_QUOTE_MAX_CHARS = 2000;

/** The order as the route forwarded it, checked again here: a quote is
    required and may not itself carry a secret. */
function checkedSecretOrder(order: TelegramSecretOrder): TelegramSecretOrder {
  const quote = typeof order.quote === "string" ? order.quote.trim() : "";
  if (!quote || quote.length > SECRET_ORDER_QUOTE_MAX_CHARS)
    throw new TelegramBotError("secret_order_refused", `operatorOrder.quote must quote the operator's order in 1 to ${SECRET_ORDER_QUOTE_MAX_CHARS} characters`);
  if (order.via !== "operator" && order.via !== "owner_relay")
    throw new TelegramBotError("secret_order_refused", "operatorOrder.via must be operator or owner_relay");
  if (typeof order.sentBy !== "string" || !order.sentBy)
    throw new TelegramBotError("secret_order_refused", "the sender of an ordered secret could not be identified");
  assertSafeDocumentMetadataAt([{ location: "operatorOrder.quote", value: quote }]);
  return { quote, via: order.via, sentBy: order.sentBy };
}

export interface TelegramFileSendInput {
  conversationId: string | null;
  /** Only `send_document`; see {@link TelegramSecretOrder}. */
  operatorOrder?: TelegramSecretOrder;
  clientRequestId: unknown;
  chat: unknown;
  /** Set by {@link TelegramBotService.agentDestination}: see {@link FirstContact}. */
  lookUp?: boolean;
  document?: unknown;
  images?: unknown;
  format?: unknown;
  replyToMessageId?: unknown;
  topicId?: unknown;
  silent?: unknown;
}

const GET_UPDATES_TIMEOUT_S = 50;
const REPLY_RETRY_TIMEOUT_S = 5;
const PHOTO_MAX_BYTES = 10_000_000;
const PHOTO_CAPTION_MAX_CHARS = 1024;

/**
 * One photo, loaded from under the operator's document roots by the same
 * rule a document follows. A JPEG or PNG signature says what a file is, never
 * whose it is: without the roots any image the Viewer can read (a screenshot
 * in the state directory, a cached QR code in a dot-directory) would be one
 * call from a chat.
 */
async function photoBlob(filename: string, index: number, roots: readonly string[], environment: DocumentEnvironment): Promise<Blob> {
  if (!path.isAbsolute(filename)) throw new TelegramBotError("photo_invalid", `photo ${index + 1} needs an absolute local path`);
  let bytes: Buffer;
  try {
    ({ bytes } = readUnderRoots(filename, roots, environment, PHOTO_MAX_BYTES, undefined,
      resolved => assertSafeDocumentMetadataAt([{ location: `images[${index}].resolved path`, value: resolved }])));
  } catch (error) {
    if (error instanceof TelegramBotError) throw error;
    if (error instanceof DocumentRefusal && (error.code === "document_outside_roots" || error.code === "document_forbidden_path")) {
      throw new TelegramBotError(error.code, `photo ${index + 1}: ${error.message}`);
    }
    throw new TelegramBotError("photo_invalid", `photo ${index + 1} must be a readable file of at most 10 MB`);
  }
  try {
    // The existing dimension rule admits at most 25M pixels (5000²).
    // Relay uploads apply their narrower 20M cap at their own call site.
    const type = await checkPhotoBytes(bytes, 25_000_000);
    return new Blob([Uint8Array.from(bytes)], { type });
  } catch {
    throw new TelegramBotError("photo_invalid", `photo ${index + 1} must be a decodable JPEG or PNG within Telegram's photo dimensions`);
  }
}
const ALLOWED_UPDATES = ["message", "edited_message", "channel_post", "edited_channel_post", "my_chat_member"];
const ANOTHER_READER_DELAY_MS = 30_000;
const NETWORK_BACKOFF_MIN_MS = 5_000;
const NETWORK_BACKOFF_MAX_MS = 60_000;

type TgMe = { id: number; is_bot: boolean; first_name: string; last_name?: string; username?: string; can_join_groups?: boolean; can_read_all_group_messages?: boolean };
type TgSent = { message_id: number; date: number; chat?: { id: number }; text?: string; caption?: string; message_thread_id?: number; reply_to_message?: { message_id: number } };

function clampInt(value: unknown, bounds: { min: number; max: number; fallback: number }): number {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN;
  if (!Number.isFinite(number)) return bounds.fallback;
  return Math.min(bounds.max, Math.max(bounds.min, Math.trunc(number)));
}

function isMember(chat: ChatRow): boolean {
  return chat.botStatus !== "left" && chat.botStatus !== "kicked";
}

/** What the bot can see in a chat, and why, in one sentence. */
export function chatVisibility(chat: ChatRow, bot: BotRow | null): { seesAllMessages: boolean; readdToApply: boolean; note: string } {
  if (!isMember(chat)) return { seesAllMessages: false, readdToApply: false, note: "The bot is no longer a member of this chat; it receives nothing here." };
  if (chat.type === "private") return { seesAllMessages: true, readdToApply: false, note: "Sees every message in this private chat." };
  if (chat.type === "channel") return { seesAllMessages: true, readdToApply: false, note: "Sees every post in this channel (a bot joins a channel only as an admin)." };
  if (chat.botStatus === "administrator" || chat.botStatus === "creator") {
    return { seesAllMessages: true, readdToApply: false, note: "Sees all messages: the bot is an admin here." };
  }
  if (bot?.canReadAllGroupMessages) {
    if (bot.readAllSince && chat.firstSeenAt < bot.readAllSince) {
      return {
        seesAllMessages: false,
        readdToApply: true,
        note: "Sees only commands, replies to it and messages meant for it: privacy mode was turned off after the bot joined, so re-add the bot to this group to apply it.",
      };
    }
    return { seesAllMessages: true, readdToApply: false, note: "Sees all messages: privacy mode is off." };
  }
  return { seesAllMessages: false, readdToApply: false, note: "Sees only commands, replies to it and messages meant for it: privacy mode is on." };
}

/** Drop complete tags before decoding entities. A missing closing bracket
 * ends the scan instead of restarting at every later opening bracket. */
function telegramHtmlText(text: string): string {
  const parts: string[] = [];
  let start = 0;
  let open = text.indexOf("<");
  while (open !== -1) {
    const close = text.indexOf(">", open + 1);
    if (close === -1) break;
    parts.push(text.slice(start, open));
    start = close + 1;
    open = text.indexOf("<", start);
  }
  parts.push(text.slice(start));
  return decodeHTML(parts.join(""));
}

/** Values Telegram will parse from HTML links are outbound metadata too. */
function htmlCaptionDestinations(text: string): string[] {
  const destinations: string[] = [];
  for (const match of text.matchAll(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi)) {
    destinations.push(decodeHTML(match[1] ?? match[2] ?? match[3] ?? ""));
  }
  return destinations;
}

function checkedFileCaption(caption: string, format: "plain" | "html", location: string): ReturnType<typeof telegramCaption> {
  const compiled = telegramCaption(caption, format === "html");
  const rendered = format === "html" ? telegramHtmlText(caption) : compiled.caption;
  type PlainCaption = Exclude<ReturnType<typeof telegramCaption>, { parse_mode: string }>;
  // The plain branch matches the format flag passed to telegramCaption above.
  const destinations = format === "html" ? htmlCaptionDestinations(caption)
    : ((compiled as PlainCaption).caption_entities ?? []).flatMap(entity => entity.type === "text_link" ? [entity.url] : []);
  assertSafeDocumentMetadataAt([
    { location: `${location} rendered text`, value: rendered === caption ? null : rendered },
    ...destinations.map((value, index) => ({ location: `${location} link destination ${index + 1}`, value })),
  ]);
  return compiled;
}

function checkedFileSendRequestId(value: unknown): string {
  if (typeof value !== "string") return "";
  const canonical = value.trim();
  assertSafeDocumentMetadataAt([
    { location: "clientRequestId", value },
    { location: "clientRequestId", value: canonical === value ? null : canonical },
  ]);
  return canonical;
}

/**
 * Splits plain text into Telegram-sized parts at paragraph, then line, then
 * character boundaries. HTML is never split, because a split can cut a tag.
 */
function messageParts(source: string, format: "plain" | "html"): MessageText[] {
  if (format === "html") {
    if (telegramHtmlText(source).length <= BOT_TEXT_PART_CHARS) return [{ text: source, parse_mode: "HTML" }];
    throw new TelegramBotError("text_too_long", `HTML text is limited to ${BOT_TEXT_PART_CHARS} characters after entity parsing; send plain text or split it`);
  }
  if (source.length > BOT_TEXT_PART_CHARS * BOT_TEXT_MAX_PARTS) {
    throw new TelegramBotError("text_too_long", `text is limited to ${BOT_TEXT_PART_CHARS * BOT_TEXT_MAX_PARTS} characters (${BOT_TEXT_MAX_PARTS} messages of ${BOT_TEXT_PART_CHARS}); shorten it`);
  }
  const message = plainTelegramText(source);
  const { text, entities = [] } = message;
  if (text.length <= BOT_TEXT_PART_CHARS) return [message];
  const parts: MessageText[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + BOT_TEXT_PART_CHARS, text.length);
    if (end < text.length) {
      const window = text.slice(start, end);
      const paragraph = window.lastIndexOf("\n\n"), line = window.lastIndexOf("\n");
      if (paragraph > BOT_TEXT_PART_CHARS / 4) end = start + paragraph + 2;
      else if (line > BOT_TEXT_PART_CHARS / 4) end = start + line + 1;
      if (/[\uD800-\uDBFF]/.test(text[end - 1]!)) end--;
      const crossing = entities.find(entity => entity.offset < end && entity.offset + entity.length > end);
      if (crossing) end = crossing.offset === start ? start + crossing.length : crossing.offset;
    }
    const spans = entities.filter(entity => entity.offset >= start && entity.offset < end)
      .map(entity => ({ ...entity, offset: entity.offset - start }));
    const last = spans.at(-1);
    const part = text.slice(start, end);
    // Keep trailing whitespace inside a linked label when trimming the separator.
    const length = Math.max(part.trimEnd().length, last ? last.offset + last.length : 0);
    if (length) parts.push({ text: part.slice(0, length), ...(spans.length ? { entities: spans } : {}) });
    start = end;
  }
  if (parts.length > BOT_TEXT_MAX_PARTS) {
    throw new TelegramBotError("text_too_long", `text does not fit in ${BOT_TEXT_MAX_PARTS} messages; shorten it`);
  }
  return parts;
}

export function splitMessageText(text: string, format: "plain" | "html"): string[] {
  return messageParts(text, format).map(part => part.text);
}

const MEMBER_STATUSES: ReadonlySet<string> = new Set(["creator", "administrator", "member", "restricted", "left", "kicked"]);

/** What the operator typed to name a chat, as `getChat` takes it: a numeric
    id, or an @username (a public group or channel). Null for anything else. */
export function chatReference(value: unknown): number | string | null {
  if (typeof value !== "string" && typeof value !== "number") return null;
  const id = validTelegramChatId(value);
  if (id !== null) return Number.isSafeInteger(Number(id)) ? Number(id) : null;
  const trimmed = String(value).trim().replace(/^(?:https?:\/\/)?t\.me\//i, "@");
  const username = /^@?([A-Za-z][A-Za-z0-9_]{3,31})$/.exec(trimmed)?.[1];
  return username ? `@${username}` : null;
}

/** An alias for a chat added by id: its title's slug, else `chat-<id tail>`,
    with a number after it while another chat holds it. */
function freeAlias(store: TelegramBotStore, chat: TgChat, chatId: string): string {
  const base = suggestChatAlias(chatTitleOf(chat)) || `chat-${chatId.replace(/^-/, "").slice(-6)}`;
  for (let index = 1; index < 100; index += 1) {
    const candidate = index === 1 ? base : `${base.slice(0, 28)}-${index}`;
    const holder = store.resolveChat(candidate);
    if (!holder || holder.chatId === chatId || holder.alias !== candidate) return candidate;
  }
  return `chat-${chatId.replace(/^-/, "").slice(-6)}`;
}

function chatTitleOf(chat: TgChat): string {
  return chat.title ?? ([chat.first_name, chat.last_name].filter(Boolean).join(" ") || chat.username || "");
}

/** Telegram's refusal of a `getChat`, as one of our codes. `person` is set when
    the chat asked about can only be a person's. */
function lookupFailure(result: Extract<BotCallResult, { ok: false }>, person = false): TelegramBotError {
  if (result.kind === "unreachable" || result.kind === "network_failed") return new TelegramBotError("network_failed", "Telegram could not be reached");
  if (result.kind === "timed_out") return new TelegramBotError("timed_out", "Telegram did not answer in time");
  if (result.status === 429) {
    return new TelegramBotError("rate_limited", `Telegram is rate-limiting this bot; retry after ${result.retryAfterSeconds ?? 1} s`, { retryAfterSeconds: result.retryAfterSeconds ?? 1 });
  }
  if (result.status === 401 || result.status === 404) return new TelegramBotError("token_rejected", "Telegram rejected the bot token; the operator must paste a new one in the Telegram panel");
  const unreachable = person ? personRefusal(result.status, result.description) : null;
  if (unreachable) return new TelegramBotError("bot_not_in_chat", unreachable);
  if (result.status === 403) return new TelegramBotError("bot_not_in_chat", "the bot is not a member of that chat; add it to the chat first");
  if (result.status !== null && result.status >= 500) return new TelegramBotError("telegram_failed", "Telegram failed to handle the request");
  return new TelegramBotError("chat_unknown", "Telegram knows no chat by that id or username that this bot can see; add the bot to the chat first");
}

/** What {@link TelegramBotService.chatPhoto} read. */
export type ChatPhotoRead = { kind: "photo"; bytes: Uint8Array } | { kind: "none" } | { kind: "failed" };

type TelegramTextSendInput = {
  conversationId: string | null;
  clientRequestId: unknown;
  chat: unknown;
  /** Set by {@link TelegramBotService.agentDestination}: see {@link FirstContact}. */
  lookUp?: boolean;
  text: unknown;
  format?: unknown;
  replyToMessageId?: unknown;
  topicId?: unknown;
  silent?: unknown;
  publicationKind?: "report";
};

/**
 * A person Telegram just named for a numeric id Delegatus did not know. They
 * are stored only once Telegram accepts a post or a reaction, so a refused
 * call leaves no name or username an agent could read. `botId` is the bot that
 * was asked; the contact is void once another one is connected.
 */
type FirstContact = { person: TgChat; botId: string };

/** A pending agent send whose clone can be asked again under its recorded key. */
function resumeAuthority(claim: { claimed: true; resume?: SendRow } | { claimed: false }): { senderId?: string; resumeClone?: boolean } {
  const row = claim.claimed ? claim.resume : undefined;
  return row?.state === "pending" && row.cloneSenderId ? { senderId: row.cloneSenderId, resumeClone: true } : {};
}

/** A pending send that no transport here can settle: the Bot API has no
    idempotency key, and a clone send for another chat has no route here. */
function unsettledPendingText(what: string): string {
  return `an earlier ${what} under this clientRequestId never finished and cannot be re-checked from here, so it may already be posted. Check the chat; if the post is not there, send it again under a new clientRequestId`;
}

/** A resumed send whose file can no longer be loaded keeps its claim pending. */
function resumeLoadRefusal(error: unknown): TelegramBotError {
  const reason = error instanceof TelegramBotError ? error.message : "the file could not be checked on the Viewer host";
  return new TelegramBotError("send_uncertain", `This retry could not load the file again (${reason}), so the earlier send under this clientRequestId was not re-checked and may already be posted. Restore the same file and retry with the same clientRequestId, or check the chat`);
}

export class TelegramBotService {
  readonly #sendingTransports = new Map<string, { fingerprint: string; transport: BotTransport }>();
  /** Agent sends running in this process, by kind, caller and request key. */
  readonly #sendsInFlight = new Set<string>();
  private selectorCache: BotSelector | null = null;
  private transportCache: BotTransport | null = null;
  private storeCache: TelegramBotStore | null = null;
  private poller: { controller: AbortController; done: Promise<void> } | null = null;
  /** Set when the poller stopped on a state only the operator can change;
      cleared by connect and refresh. */
  private parked = false;
  private offset: number | null = null;
  private backoffMs = NETWORK_BACKOFF_MIN_MS;

  constructor(private readonly deps: TelegramBotDependencies) {}

  private async fileSendStore(input: TelegramFileSendInput): Promise<TelegramBotStore> {
    if (this.storedBotId()) return this.connectedStore();
    const store = this.store();
    let chat: ChatRow | null = null;
    try { chat = this.resolveChat(store, input.chat); } catch { /* Preserve the legacy disconnected refusal below. */ }
    // File admission (root, type, secret scan and Office inspection) must
    // finish before the selector discovers a paired relay. A known chat can
    // use the shared store for those checks without resolving its sender yet.
    if (chat) return store;
    return this.connectedStore();
  }

  private publication: OutboundPublication | null = null;
  private publicationMetadata(botId: string | null, origin: OutboundMessage["origin"], sendKey: string,
    conversationId: string | null = null, replyToMessageId: number | null = null) {
    return { target: botId ? this.deps.publicationTarget?.(botId) ?? null : null,
      origin, sendKey, conversationId, replyToMessageId };
  }
  private async publishConfirmed(botId: string | null, message: TgSent, chatId: string, topicId: number | null, text: string,
    metadata: Pick<OutboundMessage, "target" | "origin" | "sendKey" | "conversationId" | "replyToMessageId">, contact?: FirstContact): Promise<void> {
    if (!botId || !Number.isSafeInteger(message?.message_id) || message.message_id <= 0 || !Number.isSafeInteger(message.date))
      throw new TelegramBotError("send_uncertain", "Telegram returned an incomplete send receipt");
    const receipt = { botId, chatId: message.chat ? String(message.chat.id) : chatId,
      messageId: message.message_id, date: message.date, topicId: message.message_thread_id ?? topicId, text };
    try {
      this.recordContact(contact);
      await recordOutbound(this.store().filename, { ...receipt, ...metadata,
        replyToMessageId: message.reply_to_message?.message_id ?? metadata.replyToMessageId });
    } catch {
      throw new TelegramBotError("send_uncertain", "Telegram confirmed the send but its local receipt could not be committed; keep the same send key to avoid a duplicate");
    }
    if (metadata.target && !botId.startsWith("clone:")) this.ensurePublication().wake();
    else if (!botId.startsWith("clone:")) {
      // Injected observers also see unrouted sends. Production refuses them.
      try { void Promise.resolve(this.deps.publishMessage?.(receipt)).catch(() => {
        console.warn("Telegram relay publication unconfirmed");
      }); } catch { console.warn("Telegram relay publication unavailable"); }
    }
  }
  private ensurePublication(): OutboundPublication {
    return this.publication ??= new OutboundPublication(this.store().filename, {
      target: botId => this.storedBotId() === botId ? this.deps.publicationTarget?.(botId) ?? null : null,
      allowed: message => outboundPostingAllowed(this.store().filename, message),
      publish: (message, authorize) => this.deps.publishMessage?.(message, authorize),
      now: () => this.deps.now().getTime(),
    });
  }
  async waitForPublications(): Promise<void> { await this.publication?.idle(); }
  async stopPublications(): Promise<void> { await this.publication?.stop(); this.publication = null; }

  /* ---- plumbing --------------------------------------------------------- */

  private storedBotId(): string | null {
    return this.deps.withStoredToken((_token, botId) => botId);
  }

  private transport(): BotTransport | null {
    if (this.transportCache) return this.transportCache;
    this.transportCache = this.deps.withStoredToken((token) => this.deps.transportFor(token));
    return this.transportCache;
  }

  private postingBots(): PostingBot[] {
    const store = this.store();
    const receiving = store.bot();
    const first = this.storedBotId();
    const transport = this.transport();
    if (!first || !transport) return [];
    const tokens = new Map(this.deps.withSendingTokens?.((token, id) => {
      const fingerprint = createHash("sha256").update(token).digest("hex");
      let cached = this.#sendingTransports.get(id);
      if (!cached || cached.fingerprint !== fingerprint) {
        cached = { fingerprint, transport: this.deps.transportFor(token) };
        this.#sendingTransports.set(id, cached);
      }
      return [id, cached.transport] as const;
    }) ?? []);
    for (const id of this.#sendingTransports.keys()) if (!tokens.has(id)) this.#sendingTransports.delete(id);
    return [{ id: first, name: receiving?.name ?? "Receiving bot", username: receiving?.username ?? null, receiving: true,
      tokenState: receiving?.receiving === "token_rejected" ? "rejected" : "ok", transport },
      ...store.postingState(botRows).flatMap(b => {
        const transport = tokens.get(b.bot_id);
        return transport ? [{ id: b.bot_id, name: b.name, username: b.username, receiving: false, tokenState: b.token_state, transport }] : [];
      })];
  }
  private selector(): BotSelector {
    return this.selectorCache ??= new BotSelector(this.store(), () => this.deps.now(), () => this.postingBots(), this.deps.clones);
  }
  private postingView(chat: ChatRow, bots = this.postingBots()) {
    return this.store().postingState(db => this.selector().view(db, chat, bots));
  }
  private receiptFields(row: import("./store").SendRow) {
    return { ...(row.botIdentity ? { sentBy: row.botIdentity } : {}), ...(row.attempts.length ? { refusals: publicRefusals(row.attempts) } : {}) };
  }
  private selection(chat: ChatRow, caller: string, key: string, capability: PostingCapability,
    authority?: PostingAuthority & { owner?: () => void; contact?: FirstContact }) {
    if (!authority?.publicationFallbacks) {
      const saved = this.store().sendRow(caller, key)?.cloneKeys.__publication_fallbacks;
      if (saved) {
        try {
          const parsed = JSON.parse(saved) as Record<string, unknown>;
          if (Object.entries(parsed).some(([part, clientKey]) => !/^-?\d+$/.test(part) || typeof clientKey !== "string" || !clientKey))
            throw new Error("invalid fallback keys");
          authority = { ...authority, publicationFallbacks: Object.fromEntries(Object.entries(parsed).map(([part, clientKey]) => [Number(part), clientKey as string])) };
        } catch { throw new TelegramBotError("send_uncertain", "the saved clone publication key is unavailable; keep the same send key"); }
      }
    }
    return this.selector().selection(chat, caller, key, capability, id => this.deps.publicationTarget?.(id) ?? null, (bot, destinationChatId) => {
      if (authority?.owner) authority.owner();
      else {
        this.assertAgentsMayPost(destinationChatId ?? chat.chatId, authority?.contact, "posting permission changed");
      }
    }, authority);
  }

  async addBot(token: unknown): Promise<TelegramBotStatusPayload> {
    const store = this.connectedStore();
    if (!validBotToken(token)) throw new TelegramBotError("invalid_token", "invalid bot token");
    const transport = this.deps.transportFor(token);
    const me = await this.readIdentity(transport);
    const id = String(me.id);
    if (!me.username) throw new TelegramBotError("bad_request", "Telegram did not return a bot username");
    if (id === this.storedBotId()) throw new TelegramBotError("bot_already_connected", "this is the receiving bot; replace its token with Connect");
    await outboundState(store.filename, true, db => {
      if (!this.storedBotId()) throw new TelegramBotError("bot_not_connected", "connect the receiving bot first");
      const rows = botRows(db);
      if (rows.length >= 8 && !rows.some(b => b.bot_id === id)) throw new TelegramBotError("bad_request", "at most eight additional bots may be connected");
      if (!this.deps.saveSendingToken) throw new TelegramBotError("storage_unsafe", "sending bot token storage is unavailable");
      this.deps.saveSendingToken(token, id, this.deps.now());
      db.query("INSERT INTO sending_bots(bot_id, name, username, connected_at) VALUES (?, ?, ?, ?) ON CONFLICT(bot_id) DO UPDATE SET name=excluded.name, username=excluded.username, token_state='ok'")
        .run(id, [me.first_name, me.last_name].filter(Boolean).join(" ") || "Bot", me.username ?? null, this.deps.now().toISOString());
      db.query("DELETE FROM chat_bots WHERE bot_id=?").run(id);
    });
    await this.selector().refresh(this.postingBots().filter(bot => bot.id === id), 16, true);
    return this.status();
  }
  async removeBot(username: unknown): Promise<TelegramBotStatusPayload> {
    const store = this.connectedStore();
    await outboundState(store.filename, true, db => {
      const bot = botRows(db).find(b => b.username === username);
      if (!bot) throw new TelegramBotError("bad_request", "no sending bot by that username");
      this.deps.removeSendingToken?.(bot.bot_id);
      db.query("DELETE FROM sending_bots WHERE bot_id=?").run(bot.bot_id);
      db.query("DELETE FROM chat_bots WHERE bot_id=?").run(bot.bot_id);
      db.query("UPDATE chats SET assigned_bot=NULL WHERE assigned_bot=?").run(bot.bot_id);
    });
    return this.status();
  }
  async assignBot(chatId: unknown, username: unknown): Promise<TelegramBotStatusPayload> {
    const store = this.connectedStore();
    const chat = this.resolveChat(store, chatId);
    const bot = username === null ? null : this.postingBots().find(b => b.username === username);
    if (username !== null && !bot) throw new TelegramBotError("bad_request", "choose a connected bot");
    if (chat.type === "private") throw new TelegramBotError("bad_request", "private chats use the receiving bot");
    await outboundState(store.filename, true, db => {
      if (bot && !this.postingBots().some(b => b.id === bot.id)) throw new TelegramBotError("bad_request", "the bot was removed");
      db.query("UPDATE chats SET assigned_bot=? WHERE chat_id=?").run(bot?.id ?? null, chat.chatId);
    });
    return this.status();
  }
  private async refreshMemberships(): Promise<void> {
    await this.selector().refresh(this.postingBots(), 64);
  }

  /** Opened only once a token exists, so a build or a route import never
      creates the file (#1905). */
  private store(): TelegramBotStore {
    this.storeCache ??= this.deps.openStore();
    return this.storeCache;
  }

  /** The store when it already exists; null otherwise, without creating it. */
  existingStore(): TelegramBotStore | null {
    if (this.storeCache) return this.storeCache;
    if (this.deps.storeExists && !this.deps.storeExists()) return null;
    return this.store();
  }

  private connectedStore(): TelegramBotStore {
    if (this.storedBotId() === null) {
      throw new TelegramBotError("bot_not_connected", "no Telegram bot is connected; the operator connects one in the Telegram panel");
    }
    return this.store();
  }

  private setReceiving(receiving: TelegramBotReceiving): void {
    try { this.storeCache?.setReceiving(receiving); } catch { /* status is advisory */ }
  }

  private lastPostBy(chat: ChatRow): TelegramBotChatView["lastPostBy"] {
    if (!chat.lastPostAt) return null;
    if (!chat.lastPostConversationId) return { unidentified: true };
    let title: string | null = null;
    try { title = this.deps.conversationTitle(chat.lastPostConversationId); } catch { /* title is decoration */ }
    return { conversationId: chat.lastPostConversationId, title };
  }

  /** The stored state while this process polls; otherwise only the states
      that outlive a poller, because nothing else here is reading. */
  private receiving(bot: BotRow | null): TelegramBotReceiving {
    if (this.poller) return !bot || bot.receiving === "stopped" ? "polling" : bot.receiving;
    return bot?.receiving === "webhook_elsewhere" || bot?.receiving === "token_rejected" ? bot.receiving : "stopped";
  }

  /* ---- the operator surface -------------------------------------------- */

  status(): TelegramBotStatusPayload {
    const connected = this.storedBotId() !== null;
    const store = this.store();
    const bot = connected ? store.bot() : null;
    const bots = connected ? this.postingBots() : [];
    const receiving = connected ? this.receiving(bot) : "stopped";
    const intakes = new Map(store.groupIntakes().map(({ chatId, state }) => [chatId, state]));
    return {
      connected,
      ...(connected ? { bots: bots.map(({ name, username, receiving, tokenState }) => ({ name, username, receiving, tokenState })) } : {}),
      bot: bot ? { name: bot.name, username: bot.username, canReadAllGroupMessages: bot.canReadAllGroupMessages, canJoinGroups: bot.canJoinGroups } : null,
      receiving,
      lastUpdateAt: bot?.lastUpdateAt ?? null,
      lastCheckedAt: bot?.lastCheckedAt ?? null,
      chats: store.chats().flatMap((chat) => {
        const visibility = chatVisibility(chat, bot);
        const posting = this.postingView(chat, bots);
        if (!connected && !posting.bots.some(candidate => candidate.member !== false)) return [];
        return [{
          ...posting,
          chatId: chat.chatId,
          title: chat.title,
          type: chat.type,
          username: chat.username,
          isForum: chat.isForum,
          member: posting.bots.some(b => b.member !== false),
          alias: chat.alias,
          postAllowed: chat.postAllowed,
          postable: chat.postAllowed && posting.bots.some(b => b.canPost !== false),
          seesAllMessages: visibility.seesAllMessages,
          readdToApply: visibility.readdToApply,
          lastMessageAt: chat.lastMessageAt,
          lastPostAt: chat.lastPostAt,
          lastPostBy: this.lastPostBy(chat),
          storedMessages: chat.storedMessages,
          ...(chat.type === "group" || chat.type === "supergroup" ? { intake: groupIntakeView(intakes.get(chat.chatId)) } : {}),
        }];
      }),
      ...(connected ? { documents: this.documentRoots(store),
        reportReplies: !this.deps.reportReplies?.operatorId() ? "operator_unlinked" as const
          : receiving !== "polling" ? "receiving_unavailable" as const : "ready" as const } : {}),
      limits: TELEGRAM_BOT_LIMITS,
    };
  }

  /** Refresh paired-clone discovery and register verified groups as off by default. */
  async discoverCloneChats(): Promise<void> {
    const discovered = await this.deps.clones?.discoverChats?.() ?? [];
    const store = this.store();
    const now = this.deps.now();
    for (const chat of discovered) {
      const id = validTelegramChatId(chat.chatId);
      if (id === null || !id.startsWith("-")) continue;
      store.recordLookedUpChat({ id: Number(id), type: "supergroup", title: chat.title }, null, now);
    }
  }

  /** The operator's document roots, or the default while none are set. */
  readDocumentRoots(): { roots: string[]; environment: DocumentEnvironment } {
    const store = this.storeCache ?? (this.storedBotId() === null ? null : this.store());
    return { roots: this.documentRoots(store).roots, environment: this.deps.documentEnvironment() };
  }

  private documentRoots(store: TelegramBotStore | null): { roots: string[]; custom: boolean } {
    const stored = store?.documentRoots();
    return stored && stored.length ? { roots: stored, custom: true } : { roots: defaultDocumentRoots(this.deps.documentEnvironment().home), custom: false };
  }

  /** The operator's alone (the operator route refuses an agent). An empty
      list or null returns to the default root. */
  setDocumentRoots(value: unknown): TelegramBotStatusPayload {
    const store = this.connectedStore();
    let roots: string[];
    try {
      roots = normalizeDocumentRoots(value, this.deps.documentEnvironment());
    } catch (error) {
      if (error instanceof DocumentRefusal) throw new TelegramBotError(error.code, error.message);
      throw error;
    }
    store.setDocumentRoots(roots.length ? roots : null);
    return this.status();
  }

  private async readIdentity(transport: BotTransport): Promise<TgMe> {
    const me = await transport.call<TgMe>("getMe", {});
    if (!me.ok) {
      if (me.kind === "http" && (me.status === 401 || me.status === 404)) {
        throw new TelegramBotError("token_rejected", "Telegram rejected this token; copy it again from @BotFather");
      }
      if (me.kind === "network_failed" || me.kind === "unreachable") throw new TelegramBotError("network_failed", "Telegram could not be reached");
      if (me.kind === "timed_out") throw new TelegramBotError("timed_out", "Telegram did not answer in time");
      throw new TelegramBotError("telegram_failed", "Telegram could not check this token");
    }
    if (!me.result || me.result.is_bot !== true || !Number.isSafeInteger(me.result.id)) {
      throw new TelegramBotError("not_a_bot", "this token does not belong to a bot");
    }
    return me.result;
  }

  private saveIdentity(store: TelegramBotStore, me: TgMe): void {
    store.saveIdentity({
      name: [me.first_name, me.last_name].filter(Boolean).join(" ") || "Bot",
      username: me.username ?? null,
      canReadAllGroupMessages: me.can_read_all_group_messages === true,
      canJoinGroups: me.can_join_groups === true,
    }, this.deps.now());
  }

  /** True when another program has pointed this bot at a webhook. Delegatus
      never deletes one: whatever set it would silently stop working. */
  private async webhookElsewhere(transport: BotTransport): Promise<boolean> {
    const info = await transport.call<{ url?: string }>("getWebhookInfo", {});
    return info.ok && typeof info.result?.url === "string" && info.result.url !== "";
  }

  async connect(token: unknown): Promise<TelegramBotStatusPayload> {
    if (!validBotToken(token)) {
      throw new TelegramBotError("invalid_token", "that is not a bot token; BotFather's tokens look like 123456789:AA… (digits, a colon, then letters)");
    }
    const transport = this.deps.transportFor(token);
    const me = await this.readIdentity(transport);
    const botId = String(me.id);
    const existing = this.storedBotId();
    if (existing !== null && existing !== botId) {
      throw new TelegramBotError("bot_already_connected", "a different bot is already connected; remove the current bot first");
    }
    await this.stopPoller();
    this.deps.saveToken(token, botId, this.deps.now());
    this.transportCache = transport;
    this.offset = null;
    this.parked = false;
    const store = this.store();
    this.saveIdentity(store, me);
    if (await this.webhookElsewhere(transport)) {
      store.setReceiving("webhook_elsewhere");
      this.parked = true;
    } else {
      this.ensurePoller();
    }
    return this.status();
  }

  async refresh(): Promise<TelegramBotStatusPayload> {
    const transport = this.transport();
    if (!transport) return this.status();
    const store = this.store();
    let me: TgMe;
    try {
      me = await this.readIdentity(transport);
    } catch (error) {
      if (error instanceof TelegramBotError && error.code === "token_rejected") {
        await this.stopPoller();
        store.setReceiving("token_rejected");
        this.parked = true;
        await this.refreshSendingIdentities();
        await this.refreshMemberships();
        return this.status();
      }
      throw error;
    }
    this.saveIdentity(store, me);
    if (await this.webhookElsewhere(transport)) {
      await this.stopPoller();
      store.setReceiving("webhook_elsewhere");
      this.parked = true;
    } else {
      this.parked = false;
      if (!this.poller) this.ensurePoller();
    }
    await this.refreshSendingIdentities();
    await this.refreshMemberships();
    return this.status();
  }

  private async refreshSendingIdentities(): Promise<void> {
    for (const bot of this.postingBots().filter(bot => !bot.receiving)) {
      try {
        const me = await this.readIdentity(bot.transport);
        if (String(me.id) !== bot.id) throw new TelegramBotError("token_rejected", "the token belongs to another bot");
        await outboundState(this.store().filename, true, db => {
          if (!this.postingBots().some(current => current.id === bot.id && current.transport === bot.transport)) return;
          db.query("UPDATE sending_bots SET name=?, username=?, token_state='ok' WHERE bot_id=?")
            .run([me.first_name, me.last_name].filter(Boolean).join(" ") || "Bot", me.username ?? null, bot.id);
        });
      } catch (error) {
        if (error instanceof TelegramBotError && error.code === "token_rejected") {
          await outboundState(this.store().filename, true, db => {
            if (!this.postingBots().some(current => current.id === bot.id && current.transport === bot.transport)) return;
            db.query("UPDATE sending_bots SET token_state='rejected' WHERE bot_id=?").run(bot.id);
          });
        } else throw error;
      }
    }
  }

  setChat(chatId: unknown, alias: unknown, postAllowed: unknown): TelegramBotStatusPayload {
    const store = this.store();
    const id = validTelegramChatId(chatId);
    if (id === null) throw new TelegramBotError("chat_unknown", "no such chat");
    const outcome = store.setChatSettings(id, {
      alias: typeof alias === "string" ? alias : null,
      postAllowed: postAllowed === true,
    });
    if (outcome === "chat_unknown") throw new TelegramBotError("chat_unknown", "no such chat");
    if (outcome === "alias_invalid") throw new TelegramBotError("alias_invalid", "an alias is 1–32 lowercase letters, digits, - or _, starting with a letter or digit, and not digits alone");
    if (outcome === "alias_taken") throw new TelegramBotError("alias_taken", "another chat already has that alias");
    return this.status();
  }

  /**
   * The operator's per-group switch for storing what a paired clone sees
   * there. On only for a group Celestia lists among the pairing owner's own
   * groups, asked at the moment of the switch; off always succeeds and keeps
   * the stored messages and the cursor.
   */
  async setGroupIntake(chatId: unknown, enabled: unknown): Promise<TelegramBotStatusPayload> {
    const store = this.store();
    const id = validTelegramChatId(chatId);
    const chat = id === null ? null : store.chat(id);
    if (id === null || !chat) throw new TelegramBotError("chat_unknown", "no such chat");
    if (enabled === true) {
      if ((chat.type !== "group" && chat.type !== "supergroup") || !id.startsWith("-")) {
        throw new TelegramBotError("intake_not_owner_group", "only a group the paired owner belongs to can store its messages");
      }
      const membership = await (this.deps.ownerGroupMembership?.(id) ?? Promise.resolve("unavailable" as const));
      if (membership === "not_member") throw new TelegramBotError("intake_not_owner_group", "Celestia does not list this group among the paired owner's groups");
      if (membership !== "member") throw new TelegramBotError("intake_unavailable", "owner group history is unavailable; check the Celestia pairing and owner tools");
    }
    store.setGroupIntakeEnabled(id, enabled === true);
    this.deps.wakeGroupIntake?.();
    return this.status();
  }

  /**
   * Adds a chat the operator names by its id (`-100…` for a group) or its
   * @username, and allows agents to post in it, without the bot having
   * received a single update from it. The bot may be post-only: another
   * program can own its updates through a webhook, and a chat it joined then
   * never reaches Delegatus by itself. Telegram's `getChat` proves the chat
   * exists and names it, and `getChatMember` for the bot's own id says whether
   * the bot is still in it; nothing reads the chat's messages. The alias is the
   * one given, else the chat's current one, else one built from its title.
   */
  async addChat(reference: unknown, alias?: unknown): Promise<{ status: TelegramBotStatusPayload; chat: string; chatId: string }> {
    const store = this.store();
    const target = chatReference(reference);
    if (target === null) {
      throw new TelegramBotError("chat_reference_invalid", "name the chat by its numeric id (a group's starts with -100) or its @username");
    }
    const wanted = typeof alias === "string" && alias.trim() !== "" ? alias.trim().toLowerCase() : null;
    if (wanted !== null && !validChatAlias(wanted)) {
      throw new TelegramBotError("alias_invalid", "an alias is 1–32 lowercase letters, digits, - or _, starting with a letter or digit, and not digits alone");
    }
    // A paired clone can be the only bot in an already allowed group. Its
    // directory proves coverage, but supplies no forum flag or Bot API token.
    const targetKey = String(target);
    const knownTarget = store.resolveChat(targetKey)
      ?? (targetKey.startsWith("@") ? store.chats().find(chat => chat.username?.toLowerCase() === targetKey.slice(1).toLowerCase()) : null);
    const clone = knownTarget?.postAllowed && knownTarget.alias && !store.assignedBot(knownTarget.chatId)
      ? await this.deps.clones?.route(knownTarget.chatId) : null;
    if (clone && knownTarget && this.deps.clones?.valid(clone, knownTarget.chatId)) {
      // Clone discovery has no Bot API answer for forum state. Keep that
      // coverage path, while refreshing the state when a local posting bot can
      // see this chat. A failed local lookup must not block clone-only saves.
      for (const bot of this.postingBots()) {
        const found = await bot.transport.call<TgChat>("getChat", { chat_id: knownTarget.chatId });
        const candidate = found.ok ? found.result : null;
        if (!candidate || String(candidate.id) !== knownTarget.chatId || typeof candidate.type !== "string") continue;
        store.recordLookedUpChat({ ...candidate, is_forum: candidate.is_forum === true }, null, this.deps.now());
        break;
      }
      const current = store.chat(knownTarget.chatId);
      if (!current?.postAllowed || !current.alias) throw new TelegramBotError("chat_not_allowed", "posting permission changed; allow the chat in the Telegram panel first");
      if (store.assignedBot(current.chatId)) throw new TelegramBotError("chat_not_allowed", "the chat's bot assignment changed; check the Telegram panel and retry");
      if (wanted !== null && wanted !== current.alias) {
        const outcome = store.setChatSettings(current.chatId, { alias: wanted, postAllowed: true });
        if (outcome === "alias_taken") throw new TelegramBotError("alias_taken", "another chat already has that alias");
        if (outcome !== "ok") throw new TelegramBotError("chat_unknown", "no such chat");
      }
      return { status: this.status(), chat: wanted ?? current.alias, chatId: current.chatId };
    }
    this.connectedStore();
    let chat: TgChat | null = null;
    let botStatus: TelegramBotMemberStatus | null = null;
    let lastError: TelegramBotError | null = null;
    for (const bot of this.postingBots()) {
      let found = await bot.transport.call<TgChat>("getChat", { chat_id: target });
      if (!found.ok && found.migrateToChatId) found = await bot.transport.call<TgChat>("getChat", { chat_id: Number(found.migrateToChatId) });
      if (!found.ok) { lastError = lookupFailure(found); continue; }
      const candidate = found.result;
      if (!candidate || validTelegramChatId(candidate.id) === null || typeof candidate.type !== "string") {
        lastError = new TelegramBotError("telegram_failed", "Telegram answered without the chat"); continue;
      }
      if (candidate.type === "private" && !bot.receiving) continue;
      let status: TelegramBotMemberStatus | null = null;
      if (candidate.type !== "private") {
        const member = await bot.transport.call<{ status?: string }>("getChatMember", { chat_id: candidate.id, user_id: Number(bot.id) }, { timeoutMs: 5000 });
        if (member.ok && typeof member.result?.status === "string" && MEMBER_STATUSES.has(member.result.status)) status = member.result.status as TelegramBotMemberStatus;
      }
      if (status === "left" || status === "kicked") { lastError = new TelegramBotError("bot_not_in_chat", "the bot is not a member of that chat; add it first"); continue; }
      // Bot API getChat omits is_forum for a non-forum. Clone discovery's
      // omitted flag remains unknown because it never takes this path.
      chat = { ...candidate, is_forum: candidate.is_forum === true };
      botStatus = bot.receiving ? status : null;
      break;
    }
    if (!chat) throw lastError ?? new TelegramBotError("chat_unknown", "no connected bot can see that chat");
    const chatId = String(chat.id);
    const known = store.chat(chatId);
    const holder = wanted !== null ? store.resolveChat(wanted) : null;
    if (wanted !== null && holder?.alias === wanted && holder.chatId !== chatId) {
      throw new TelegramBotError("alias_taken", "another chat already has that alias");
    }
    store.recordLookedUpChat(chat, botStatus, this.deps.now());
    const chosen = wanted ?? known?.alias ?? freeAlias(store, chat, chatId);
    const outcome = store.setChatSettings(chatId, { alias: chosen, postAllowed: true });
    if (outcome === "alias_taken") throw new TelegramBotError("alias_taken", "another chat already has that alias");
    if (outcome !== "ok") throw new TelegramBotError("chat_unknown", "no such chat");
    for (const bot of this.postingBots()) await this.selector().check(bot, store.chat(chatId)!, true);
    return { status: this.status(), chat: chosen, chatId };
  }

  /**
   * The operator's test post to a chat agents may post in: one silent message
   * through the selected sender. It is neither
   * attributed nor recorded as the chat's last post, and no reply is read.
   */
  async testPost(reference: unknown, text: string): Promise<{ status: TelegramBotStatusPayload; sentAt: string }> {
    const store = this.store();
    const chat = this.resolveChat(store, reference);
    const refusal = postRefusal(chat);
    if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
    const key = randomUUID();
    const caller = "operator-test";
    store.claimSend(caller, key, chat.chatId, this.deps.now());
    const selection = this.selection(chat, caller, key, "canPost");
    const transport = selection.transport;
    let chatId = chat.chatId;
    const params = { chat_id: Number(chatId), ...plainTelegramText(text), disable_notification: true };
    let result = await transport.call<TgSent>("sendMessage", params);
    if (!result.ok && result.migrateToChatId) {
      store.migrateChat(chat.chatId, result.migrateToChatId);
      chatId = result.migrateToChatId;
      selection.migrate(chatId);
      result = await transport.call<TgSent>("sendMessage", { ...params, chat_id: Number(chatId) });
    }
    if (!result.ok) {
      if (result.kind === "network_failed" || result.kind === "timed_out") throw new TelegramBotError("send_uncertain", "Telegram did not confirm the test post");
      const error = sendFailure(result, chat.type);
      store.failSend(caller, key, error.code, []);
      throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: selection.fields().refusals });
    }
    const publication = { ...this.publicationMetadata(selection.botId, "operator", "test-post"), target: selection.target };
    await this.publishConfirmed(selection.botId, result.result, chatId, null, result.result?.text ?? params.text, publication);
    await outboundState(store.filename, true, db => {
      db.query("UPDATE sends SET state='sent', message_ids=?, parts=1, sent_at=? WHERE caller_key=? AND client_request_id=?")
        .run(JSON.stringify([result.result.message_id]), this.deps.now().toISOString(), caller, key);
    });
    await selection.delivery("sent");
    return { status: this.status(), sentAt: this.deps.now().toISOString() };
  }

  /** Local only: Telegram's `logOut` moves a bot to a local Bot API server,
      which is not what removing it here means. Revoking the token is done in
      @BotFather, and the panel says so. */
  async remove(): Promise<TelegramBotStatusPayload> {
    await this.stopPoller();
    await this.stopPublications();
    this.storeCache?.close();
    this.storeCache = null;
    this.selectorCache = null;
    this.#sendingTransports.clear();
    this.transportCache = null;
    this.offset = null;
    this.parked = false;
    this.deps.removeToken();
    this.deps.removeSendingTokens?.();
    this.deps.removeStoreFiles();
    return { ...DISCONNECTED_BOT_STATUS };
  }

  /* ---- the update poller ----------------------------------------------- */

  pollerRunning(): boolean {
    return this.poller !== null;
  }

  /** Starts the poller unless one runs, no bot is connected, or it parked on
      a state only the operator can change (a webhook, a rejected token). */
  ensurePoller(): void {
    if (this.storedBotId() !== null) this.ensurePublication().wake();
    if (this.poller || this.parked || this.storedBotId() === null) return;
    const controller = new AbortController();
    const done = this.runPoller(controller.signal).finally(() => {
      if (this.poller?.controller === controller) this.poller = null;
    });
    this.poller = { controller, done };
  }

  async stopPoller(): Promise<void> {
    const poller = this.poller;
    if (!poller) return;
    poller.controller.abort();
    await poller.done.catch(() => {});
  }

  private async runPoller(signal: AbortSignal): Promise<void> {
    while (!signal.aborted) {
      let step: PollStep;
      try {
        step = await this.pollOnce(signal);
      } catch (error) {
        console.error("[telegram bot] poll failed", error instanceof Error ? error.name : "unknown");
        if (error instanceof UnsafeTelegramSessionError) {
          this.parked = true;
          return;
        }
        step = { next: "continue", delayMs: this.nextBackoff() };
      }
      if (step.next === "stop") {
        this.parked = true;
        return;
      }
      if (step.delayMs > 0 && !signal.aborted) await this.deps.sleep(step.delayMs, signal);
    }
  }

  private nextBackoff(): number {
    const delay = this.backoffMs;
    this.backoffMs = Math.min(NETWORK_BACKOFF_MAX_MS, this.backoffMs * 2);
    return delay;
  }

  /**
   * One `getUpdates` round and what it means for the next one. Only after the
   * batch is committed does the offset move past it: Telegram's confirmed
   * offset is the cursor, and nothing else is persisted.
   */
  async pollOnce(signal: AbortSignal): Promise<PollStep> {
    const transport = this.transport();
    if (!transport) return { next: "stop" };
    const publishBotId = this.storedBotId();
    const store = this.store();
    const timeout = store.pendingReportReplies().length ? REPLY_RETRY_TIMEOUT_S : GET_UPDATES_TIMEOUT_S;
    const result = await transport.call<TgUpdate[]>("getUpdates", {
      ...(this.offset !== null ? { offset: this.offset } : {}),
      timeout,
      allowed_updates: ALLOWED_UPDATES,
    }, { signal, timeoutMs: (timeout + 15) * 1000 });
    if (signal.aborted) return { next: "stop" };
    if (result.ok) {
      const now = this.deps.now();
      const updates = Array.isArray(result.result) ? result.result : [];
      const applied = store.applyUpdates(updates, now);
      const receivingBot = updates.some(update => update.my_chat_member) ? this.postingBots().find(b => b.receiving) : null;
      if (receivingBot) for (const update of updates) {
        const membership = update.my_chat_member;
        const chat = membership && store.chat(String(membership.chat.id));
        if (membership && chat) await this.selector().observeUpdate(receivingBot, chat, membership.new_chat_member);
      }
      // Durable intake precedes confirmation of Telegram's update cursor.
      if (this.deps.reportReplies) admitReportReplies(store, this.storedBotId()!, updates, this.deps.reportReplies);
      if (applied.maxUpdateId !== null) this.offset = applied.maxUpdateId + 1;
      if (this.deps.reportReplies) await drainReportReplies(store, this.storedBotId()!, this.deps.reportReplies);
      await this.answerSignIns(updates, signal, publishBotId);
      const botId = Number(this.storedBotId());
      for (const chatId of applied.needsMembership) {
        const member = await transport.call<{ status?: string }>("getChatMember", { chat_id: Number(chatId), user_id: botId }, { signal });
        if (member.ok && typeof member.result?.status === "string") {
          store.setMemberStatus(chatId, member.result.status as TelegramBotMemberStatus, true);
        }
      }
      if (applied.touched.length) store.retain(applied.touched, now);
      store.setReceiving("polling");
      this.backoffMs = NETWORK_BACKOFF_MIN_MS;
      return { next: "continue", delayMs: 0 };
    }
    if (result.kind === "http" && result.status === 409) {
      if (await this.webhookElsewhere(transport)) {
        store.setReceiving("webhook_elsewhere");
        return { next: "stop" };
      }
      store.setReceiving("another_reader");
      return { next: "continue", delayMs: ANOTHER_READER_DELAY_MS };
    }
    if (result.kind === "http" && (result.status === 401 || result.status === 404)) {
      store.setReceiving("token_rejected");
      return { next: "stop" };
    }
    if (result.kind === "http" && result.status === 429) {
      store.setReceiving("polling");
      return { next: "continue", delayMs: Math.max(1, result.retryAfterSeconds ?? 1) * 1000 };
    }
    store.setReceiving("network_error");
    return { next: "continue", delayMs: this.nextBackoff() };
  }

  /**
   * Sign-in through the bot (sign-in-and-team §5.3). A private `/start <code>`
   * is handed to the team module — `from` and the text only —
   * and the bot answers in that chat with what happened. The message itself
   * was stored above like any other; a failed reply is only a reply.
   */
  private async answerSignIns(updates: readonly TgUpdate[], signal: AbortSignal, botId: string | null): Promise<void> {
    for (const update of updates) {
      const message = update.message;
      if (!message || message.chat.type !== "private" || !message.text?.startsWith("/start")) continue;
      const reply = this.deps.signInHook?.({ from: message.from, chatType: message.chat.type, text: message.text }) ?? null;
      if (!reply || signal.aborted || !botId) continue;
      const store = this.store();
      const chat = store.chat(String(message.chat.id));
      if (!chat) continue;
      const caller = "team-sign-in";
      const key = JSON.stringify([botId, chat.chatId, message.message_id]);
      const publication = this.publicationMetadata(null, "system", key, null, message.message_id);
      try {
        if (!await store.claimSendAsync(caller, key, chat.chatId, this.deps.now())) continue;
        const selection = this.selection(chat, caller, key, "canPost", { owner: () => {
          if (signal.aborted || this.storedBotId() !== botId) throw new TelegramBotError("chat_not_allowed", "the sign-in source changed");
        } });
        const sent = await selection.transport.call<TgSent>("sendMessage", { chat_id: message.chat.id, text: reply }, { signal });
        if (!sent.ok) {
          if (sent.kind !== "network_failed" && sent.kind !== "timed_out") await store.failSendAsync(caller, key, sendFailure(sent).code, []);
          continue;
        }
        await this.publishConfirmed(selection.botId, sent.result, chat.chatId, null, sent.result.text ?? reply, { ...publication, target: selection.target });
        await outboundState(store.filename, true, db => {
          db.query("UPDATE sends SET state='sent', message_ids=?, parts=1, sent_at=? WHERE caller_key=? AND client_request_id=?")
            .run(JSON.stringify([sent.result.message_id]), this.deps.now().toISOString(), caller, key);
        });
        await selection.delivery("sent");
      } catch {
        /* the sign-in page still shows the outcome */
      }
    }
  }

  /* ---- the agent surface ----------------------------------------------- */

  private agentChat(chat: ChatRow, bot: BotRow | null): TelegramBotAgentChat {
    const visibility = chatVisibility(chat, bot);
    const refusal = postRefusal(chat);
    const posting = this.postingView(chat);
    const canPost = posting.bots.some(b => b.canPost !== false);
    return {
      ...posting,
      chat: chat.alias ?? chat.chatId,
      chatId: chat.chatId,
      alias: chat.alias,
      username: chat.username,
      title: chat.title,
      type: chat.type,
      isForum: chat.isForum,
      member: posting.bots.some(b => b.member !== false),
      postAllowed: refusal === null && canPost,
      postRefusal: refusal?.reason ?? (canPost ? null
        : chat.type === "private" && (chat.botStatus === "kicked" || chat.botStatus === "left") ? PERSON_BLOCKED_BOT : "no connected bot can post here"),
      seesAllMessages: visibility.seesAllMessages,
      visibilityNote: visibility.note,
      lastMessageAt: chat.lastMessageAt,
      storedMessages: chat.storedMessages,
    };
  }

  listChats(options: { includeInactive?: boolean } = {}): TelegramBotChatsAnswer {
    const connected = this.storedBotId() !== null;
    const status = this.status();
    const store = this.store();
    const bot = connected ? store.bot() : null;
    const all = store.chats().filter((chat) => options.includeInactive || this.postingView(chat).bots.some(b => b.member !== false));
    const chats = all.slice(0, BOT_CHATS_CAP).map((chat) => this.agentChat(chat, bot));
    return {
      bot: connected ? {
        connected: true, name: bot?.name ?? null, username: bot?.username ?? null,
        receiving: status.receiving, receivingNote: RECEIVING_NOTES[status.receiving], lastUpdateAt: bot?.lastUpdateAt ?? null,
      } : { connected: false, name: null, username: null, receiving: "stopped", receivingNote: RECEIVING_NOTES.stopped, lastUpdateAt: null },
      chats,
      ...(connected && status.bots ? { bots: status.bots } : {}),
      ...(all.length > chats.length ? { truncated: all.length - chats.length } : {}),
      ...(chats.length === 0 ? { note: connected
        ? "The bot has not seen any chat yet. A chat appears once the bot is added to it or receives a message there; in a group with privacy mode on, mention the bot once (for example /start@botname)."
        : "No Telegram bot is connected. Paired clone chats appear here after discovery." } : {}),
      limits: TELEGRAM_BOT_LIMITS,
    };
  }

  /** The numeric id of a chat this Viewer knows by its alias or id, or null.
      The avatar route looks up only such chats, so it cannot be used to
      probe Telegram for arbitrary ones. */
  knownChatId(reference: string): string | null {
    try {
      return this.store().resolveChat(reference)?.chatId ?? null;
    } catch {
      return null;
    }
  }

  /**
   * A known chat's small Telegram photo: `getChat` → `photo.small_file_id` →
   * `getFile` → the file endpoint, through each native bot in turn until one
   * can see the chat. For a private chat that is the person's profile photo as
   * the bot sees it. `none` is a chat without a photo, or one no bot can see or
   * whose photo exceeds `maxBytes`; `failed` is a transient failure (network,
   * Telegram's 5xx or flood wait) worth asking again later. Nothing here holds
   * or returns the token: each request goes through the bot's transport.
   */
  async chatPhoto(chatId: string, options: { maxBytes: number; signal?: AbortSignal; timeoutMs?: number }): Promise<ChatPhotoRead> {
    if (!this.storedBotId() || !/^-?\d{1,20}$/.test(chatId) || !Number.isSafeInteger(Number(chatId))) return { kind: "none" };
    const timeoutMs = options.timeoutMs ?? 8_000;
    const transient = (result: { kind: string; status: number | null }) => result.kind !== "http" || result.status === 429 || (result.status ?? 0) >= 500;
    let failed = false;
    for (const bot of this.postingBots()) {
      if (bot.clone || !bot.transport.download) continue;
      const found = await bot.transport.call<{ id?: unknown; photo?: { small_file_id?: unknown } }>("getChat", { chat_id: Number(chatId) }, { signal: options.signal, timeoutMs });
      if (!found.ok) { failed ||= transient(found); continue; }
      if (String(found.result?.id) !== chatId) continue;
      const fileId = found.result.photo?.small_file_id;
      if (typeof fileId !== "string" || fileId === "") return { kind: "none" };
      const file = await bot.transport.call<{ file_path?: unknown; file_size?: unknown }>("getFile", { file_id: fileId }, { signal: options.signal, timeoutMs });
      if (!file.ok) { failed ||= transient(file); continue; }
      const filePath = file.result?.file_path;
      if (!validBotFilePath(filePath)) { failed = true; continue; }
      if (typeof file.result.file_size === "number" && file.result.file_size > options.maxBytes) return { kind: "none" };
      const read = await bot.transport.download(filePath, { maxBytes: options.maxBytes, signal: options.signal, timeoutMs });
      if (read.ok) return { kind: "photo", bytes: read.bytes };
      if (read.kind === "too_large") return { kind: "none" };
      failed ||= transient(read);
    }
    return { kind: failed ? "failed" : "none" };
  }

  private resolveChat(store: TelegramBotStore, reference: unknown): ChatRow {
    const chat = typeof reference === "string" ? store.resolveChat(reference) : null;
    if (!chat) {
      throw new TelegramBotError("chat_unknown", `no chat named ${typeof reference === "string" && reference.trim() ? JSON.stringify(reference.trim().slice(0, 64)) : "(empty)"}; list them with telegram_bot_chats`);
    }
    return chat;
  }

  /**
   * The chat an agent names, for the agent route alone: an alias, a chat id, a
   * t.me link, or the @username of a chat Delegatus already knows. With
   * `lookUp`, a numeric id Delegatus has never seen comes back marked
   * `lookUp`, because a bot whose updates go to another program never shows
   * its private chats here. Nothing is asked yet: the send or reaction the mark
   * is handed to asks Telegram, after its own checks ({@link firstContact}). A
   * group's id is not looked up: only the operator adds a group. Reports,
   * alerts, timers and forms go to a stored destination and never come through
   * here.
   */
  agentDestination(reference: unknown, options: { lookUp: boolean }): { chat: unknown; topicId?: number; lookUp?: true } {
    const store = this.store();
    const parsed = parseTelegramChatReference(reference);
    const username = parsed?.chat.startsWith("@") ? parsed.chat.slice(1).toLowerCase() : null;
    const named = username === null ? [] : store.chats().filter((chat) => chat.username?.toLowerCase() === username);
    const known = username !== null ? named.find((chat) => chat.postAllowed) ?? named[0]
      : (typeof reference === "string" ? store.resolveChat(reference) : null) ?? (parsed ? store.chat(parsed.chat) : null);
    if (known) return { chat: known.alias ?? known.chatId, ...(known.isForum && parsed?.topicId ? { topicId: parsed.topicId } : {}) };
    if (!parsed || !this.storedBotId()) return { chat: reference };
    if (username !== null) {
      throw new TelegramBotError("chat_unknown", "Delegatus knows no chat with that @username. Telegram finds a person only by numeric id, so name the person by their numeric chat id. The operator adds a group or channel in the Telegram panel; telegram_bot_chats lists the known chats");
    }
    if (parsed.chat.startsWith("-")) {
      throw new TelegramBotError("chat_unknown", "Delegatus knows no group or channel with that id, and only the operator adds one, in the Telegram panel; telegram_bot_chats lists the known chats");
    }
    if (!options.lookUp) {
      throw new TelegramBotError("chat_unknown", "Delegatus has not seen that private chat yet. Sending to the numeric id checks it with Telegram, and the chat is listed once a message is accepted");
    }
    return { chat: parsed.chat, lookUp: true };
  }

  /**
   * Asks Telegram who an unknown numeric id is, and accepts only a person's
   * private chat. Call it last, when nothing local can refuse any more: it
   * stores nothing, and {@link recordContact} does so once Telegram accepts the
   * post. Only the receiving bot is asked: a person's chat is with that one.
   */
  private async firstContact(chatId: string): Promise<{ chat: ChatRow; contact?: FirstContact }> {
    const store = this.connectedStore();
    const botId = this.storedBotId();
    const bot = this.postingBots().find((candidate) => candidate.receiving);
    if (!bot) throw new TelegramBotError("bot_not_connected", "no Telegram bot is connected");
    const found = await bot.transport.call<TgChat>("getChat", { chat_id: Number(chatId) }, { timeoutMs: 5000 });
    if (!found.ok) throw lookupFailure(found, true);
    if (!found.result || String(found.result.id) !== chatId || typeof found.result.type !== "string") {
      throw new TelegramBotError("telegram_failed", "Telegram answered without the chat");
    }
    if (found.result.type !== "private") {
      throw new TelegramBotError("chat_not_allowed", "that id is not a person's private chat. A group or channel takes agent posts only after the operator adds it and allows posting in the Telegram panel");
    }
    if (botId === null || this.storedBotId() !== botId) throw new TelegramBotError("bot_not_connected", "the connected bot changed while Telegram was asked about the chat");
    // The bot's own updates may have stored the person while Telegram answered.
    const known = store.chat(chatId);
    if (known) return { chat: known };
    return { contact: { person: found.result, botId }, chat: { chatId, type: "private", title: chatTitleOf(found.result), username: found.result.username ?? null,
      isForum: null, botStatus: null, alias: null, postAllowed: true, firstSeenAt: this.deps.now().toISOString(),
      lastMessageAt: null, lastPostAt: null, lastPostConversationId: null, lastPostUnidentified: false, storedMessages: 0 } };
  }

  /** {@link firstContact} under a send's claim. A refusal here posted nothing,
      so the claim fails and the same key may be used again. Only a resumed
      send keeps its claim: its earlier attempt may already be posted. */
  private async firstContactUnder(claim: { callerKey: string; clientRequestId: string; resuming: boolean }, chatId: string,
    check?: (chat: ChatRow) => void): Promise<{ chat: ChatRow; contact?: FirstContact }> {
    try {
      const found = await this.firstContact(chatId);
      check?.(found.chat);
      return found;
    } catch (error) {
      if (claim.resuming) {
        const reason = error instanceof TelegramBotError ? error.message : "the chat could not be checked";
        throw new TelegramBotError("send_uncertain", `This retry could not check the chat with Telegram (${reason}), so the earlier send under this clientRequestId was not re-checked and may already be posted. Retry with the same clientRequestId, or check the chat`);
      }
      this.store().failSend(claim.callerKey, claim.clientRequestId, error instanceof TelegramBotError ? error.code : "telegram_failed", []);
      throw error;
    }
  }

  /** Stores the person of a first contact Telegram accepted. A row the bot's
      own updates wrote meanwhile stays as it is. */
  private recordContact(contact: FirstContact | undefined): void {
    if (!contact || this.storedBotId() !== contact.botId) return;
    const store = this.store();
    if (!store.chat(String(contact.person.id))) store.recordLookedUpChat(contact.person, null, this.deps.now());
  }

  /** The operator's switch as it stands now, before each dispatch. A person
      reached for the first time has no row yet; one that appears decides. */
  private assertAgentsMayPost(chatId: string, contact: FirstContact | undefined, missing: string): void {
    const current = this.store().chat(chatId);
    if (!current) {
      if (contact && String(contact.person.id) === chatId && this.storedBotId() === contact.botId) return;
      throw new TelegramBotError("chat_not_allowed", missing);
    }
    const refusal = postRefusal(current);
    if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
  }

  private async withReactionCatalog<T>(reference: unknown, run: (input: {
    chat: ChatRow;
    contact?: FirstContact;
    bot: PostingBot;
    catalog: TelegramReactionCatalog;
  }) => Promise<T>, lookUp = false): Promise<T> {
    const store = this.connectedStore();
    const { chat, contact }: { chat: ChatRow; contact?: FirstContact } = lookUp
      ? await this.firstContact(String(reference)) : { chat: this.resolveChat(store, reference) };
    const authorize = () => {
      // The numeric chat ID is also the namespace for the target message.
      this.connectedStore();
      this.assertAgentsMayPost(chat.chatId, contact, "the selected chat changed or was removed");
    };
    authorize();
    return this.selector().withNativePostingBot(chat, authorize, async (bot, assertCurrent) => {
      const found = await bot.transport.call<{ id: number; available_reactions?: unknown }>("getChat", { chat_id: Number(chat.chatId) }, { timeoutMs: 5000 });
      assertCurrent();
      await this.selector().assertCurrentPostingEligibility(bot, chat);
      if (!found.ok) throw lookupFailure(found, chat.type === "private");
      if (found.result?.id !== Number(chat.chatId)) throw new TelegramBotError("telegram_failed", "Telegram did not confirm the selected chat");
      if (!Object.hasOwn(found.result, "available_reactions")) return run({ chat, contact, bot, catalog: { kind: "standard" } });
      const parsed = telegramReactionCatalogSchema.safeParse(found.result.available_reactions);
      if (!parsed.success) throw new TelegramBotError("telegram_failed", "Telegram returned an invalid reaction catalog");
      return run({ chat, contact, bot, catalog: { kind: "explicit", reactions: parsed.data } });
    });
  }

  async readReactions(chat: unknown) {
    return this.withReactionCatalog(chat, async ({ chat, catalog }) => ({
      chat: chat.alias ?? chat.chatId, chatId: chat.chatId, catalog,
    }));
  }

  async setReaction(input: { chat: unknown; lookUp?: boolean; messageId: unknown; reaction: unknown }) {
    const target = telegramReactionMessageIdSchema.safeParse(input.messageId);
    if (!target.success) {
      throw new TelegramBotError("bad_request", "messageId must be a positive Telegram message ID");
    }
    const messageId = target.data;
    const parsed = telegramReactionSchema.safeParse(input.reaction);
    if (!parsed.success) throw new TelegramBotError("reaction_invalid", "provide one emoji or custom emoji reaction");
    const requested = parsed.data;
    if (requested.type === "paid") throw new TelegramBotError("reaction_paid_unsupported", "Telegram bots cannot set paid reactions");
    return this.withReactionCatalog(input.chat, async ({ chat, contact, bot, catalog }) => {
      const reaction = catalog.kind === "explicit" ? catalog.reactions.find(candidate =>
        candidate.type === "emoji" && requested.type === "emoji"
          ? candidate.emoji.replaceAll("\uFE0F", "") === requested.emoji.replaceAll("\uFE0F", "")
          : candidate.type === "custom_emoji" && requested.type === "custom_emoji" && candidate.custom_emoji_id === requested.custom_emoji_id,
      ) : requested.type === "emoji" ? requested : undefined;
      if (!reaction) throw new TelegramBotError("reaction_not_allowed", "the chat does not allow that reaction");
      // When Telegram omits the catalog, Telegram validates its standard set.
      const result = await bot.transport.call<boolean>("setMessageReaction", {
        chat_id: Number(chat.chatId), message_id: messageId, reaction: [reaction],
      }, { timeoutMs: 5000 });
      if (result.ok ? result.result !== true : result.kind === "timed_out" || result.kind === "network_failed") {
        throw new TelegramBotError("reaction_uncertain", "Telegram did not confirm whether the reaction was set");
      }
      if (!result.ok) {
        if (result.status === 400 && /\bREACTIONS_TOO_MANY\b/i.test(result.description ?? "")) {
          throw new TelegramBotError("reaction_limit_reached", "Telegram has reached the reaction limit for this message");
        }
        if (result.status === 400 && /\bREACTION_(?:INVALID|NOT_ALLOWED)\b/i.test(result.description ?? "")) {
          throw new TelegramBotError("reaction_not_allowed", "Telegram refused that reaction for the message");
        }
        const error = sendFailure(result, chat.type);
        const person = chat.type === "private" ? personRefusal(result.status, result.description) : null;
        throw new TelegramBotError(error.code, person ?? "Telegram refused the reaction", error.extra);
      }
      // The reaction stands whether or not the chat can be listed.
      try { this.recordContact(contact); } catch { console.warn("Telegram chat could not be recorded after a reaction"); }
      return { chat: chat.alias ?? chat.chatId, chatId: chat.chatId, messageId, reaction, setBy: publicBot(bot) };
    }, input.lookUp === true);
  }

  readMessages(input: { chat: unknown; limit?: unknown; cursor?: unknown; since?: unknown; maxChars?: unknown }): TelegramBotMessagesAnswer {
    const store = this.connectedStore();
    const chat = this.resolveChat(store, input.chat);
    const bot = store.bot();
    const sinceMs = typeof input.since === "string" ? Date.parse(input.since) : Number.NaN;
    const page = store.messagesPage(chat.chatId, {
      limit: clampInt(input.limit, BOT_MESSAGES_LIMIT),
      cursor: typeof input.cursor === "string" ? input.cursor : undefined,
      since: Number.isFinite(sinceMs) ? Math.floor(sinceMs / 1000) : null,
      maxChars: clampInt(input.maxChars, BOT_MESSAGES_MAX_CHARS),
    });
    const visibility = chatVisibility(chat, bot);
    return {
      chat: {
        chat: chat.alias ?? chat.chatId,
        chatId: chat.chatId,
        alias: chat.alias,
        title: chat.title,
        type: chat.type,
        seesAllMessages: visibility.seesAllMessages,
        visibilityNote: visibility.note,
      },
      ...page,
      limits: TELEGRAM_BOT_LIMITS,
    };
  }

  /** One agent send per key at a time in this process. A same-key retry that
      arrives while the first call still runs would otherwise upload again. */
  async #exclusiveSend<T>(kind: "text" | "media" | "document", conversationId: string | null | undefined, clientRequestId: unknown,
    run: () => Promise<T>): Promise<T> {
    const id = typeof clientRequestId === "string" ? clientRequestId.trim() : "";
    if (!id) return run();
    const key = JSON.stringify([kind, conversationId ?? null, id]);
    if (this.#sendsInFlight.has(key)) throw new TelegramBotError("send_uncertain",
      "The earlier send under this clientRequestId is still running; retry with the same clientRequestId after it finishes");
    this.#sendsInFlight.add(key);
    try { return await run(); } finally { this.#sendsInFlight.delete(key); }
  }

  /**
   * Posts to a chat agents may post in, attributed to the calling conversation
   * that the ROUTE resolved from the forwarded capability — never an argument.
   * Every refusal by the operator's switch happens before the transport is touched.
   */
  async send(input: TelegramTextSendInput): Promise<TelegramBotSendAnswer> {
    return this.#exclusiveSend("text", input.conversationId, input.clientRequestId, () => this.sendText(input));
  }

  /**
   * The alert route's send (`POST /api/telegram/bot/notify`): plain text to
   * the one configured chat, under the alert key's own caller key
   * (`alert:<key id>`), so its request ids never meet an agent's. A key opens
   * at most `limit` send rows per rolling `windowMs`, counted from the stored
   * rows so a restart does not reset the bound. A request id the store
   * already settled answers its receipt without counting again. The count and
   * the claim run in one synchronous stretch, so no other request of this
   * process lands between them.
   */
  async sendAlert(input: { alertKeyId: string; chat: string; clientRequestId: string; text: string; limit: number; windowMs: number }): Promise<TelegramBotSendAnswer> {
    const callerKey = `alert:${input.alertKeyId}`;
    return this.#exclusiveSend("text", callerKey, input.clientRequestId, () => {
      const store = this.store();
      const sendKey = `text:${callerKey}`;
      const existing = store.sendRow(sendKey, input.clientRequestId);
      const reclaims = !existing || (existing.state === "failed" && existing.messageIds.length === 0);
      if (reclaims) {
        const now = this.deps.now().getTime();
        const recent = store.sendsSince(sendKey, new Date(now - input.windowMs));
        if (recent.count >= input.limit) {
          const freesAt = recent.earliest ? Date.parse(recent.earliest) + input.windowMs : now + input.windowMs;
          const retryAfterSeconds = Math.max(1, Math.ceil((freesAt - now) / 1000));
          throw new TelegramBotError("rate_limited", `this alert key already sent ${input.limit} alerts in the last hour; retry later`, { retryAfterSeconds });
        }
      }
      return this.sendText({ conversationId: null, clientRequestId: input.clientRequestId, chat: input.chat, text: input.text, format: "plain" }, callerKey);
    });
  }

  private async sendText(input: TelegramTextSendInput, alertCallerKey?: string): Promise<TelegramBotSendAnswer> {
    const connected = this.storedBotId() !== null;
    const store = this.store();
    if (!connected && (typeof input.chat !== "string" || !store.resolveChat(input.chat))) {
      throw new TelegramBotError("bot_not_connected", "no Telegram bot is connected");
    }
    const known = input.lookUp ? null : this.resolveChat(store, input.chat);
    const destination = known?.chatId ?? String(input.chat);
    const refusal = known && postRefusal(known);
    if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
    if (typeof input.clientRequestId !== "string" || input.clientRequestId.trim() === "") {
      throw new TelegramBotError("bad_request", "clientRequestId is required");
    }
    if (typeof input.text !== "string" || input.text.trim() === "") throw new TelegramBotError("text_empty", "text is empty");
    const format = input.format === "html" ? "html" : "plain";
    const parts = messageParts(input.text, format);
    const replyTo = typeof input.replyToMessageId === "number" && Number.isSafeInteger(input.replyToMessageId) && input.replyToMessageId > 0 ? input.replyToMessageId : null;
    const topicId = typeof input.topicId === "number" && Number.isSafeInteger(input.topicId) && input.topicId > 0 ? input.topicId : null;
    const attributedTo: TelegramBotAttribution = input.conversationId ? { conversationId: input.conversationId } : { unidentified: true };
    const callerKey = alertCallerKey ?? input.conversationId ?? "unidentified";
    const clientRequestId = input.clientRequestId.trim();
    const legacyRow = alertCallerKey ? null : store.sendRow(callerKey, clientRequestId);
    const legacyKind = legacyRow ? store.sendKind(callerKey, clientRequestId) : null;
    const sendCallerKey = legacyRow && legacyKind !== "media" ? callerKey : `text:${callerKey}`;

    const claim = store.claimSend(sendCallerKey, clientRequestId, destination, this.deps.now(), undefined, { resumeClonePending: true });
    if (!claim.claimed) {
      if (claim.row.state === "sent") {
        const current = store.chat(claim.row.chatId);
        return {
          chat: current?.alias ?? claim.row.chatId,
          chatId: claim.row.chatId,
          messageIds: claim.row.messageIds,
          sentAt: claim.row.sentAt ?? this.deps.now().toISOString(),
          attributedTo,
          parts: claim.row.parts,
          ...this.receiptFields(claim.row), alreadySent: true,
        };
      }
      if (claim.row.state === "failed") {
        throw new TelegramBotError("send_partial", `an earlier send under this clientRequestId posted only part of its text (message ids ${claim.row.messageIds.join(", ")}); send only the remaining text, under a new clientRequestId`, { sentMessageIds: claim.row.messageIds });
      }
      throw new TelegramBotError("send_uncertain", unsettledPendingText("send"), { refusals: publicRefusals(claim.row.attempts) });
    }

    const { chat, contact }: { chat: ChatRow; contact?: FirstContact } = known ? { chat: known } : await this.firstContactUnder(
      { callerKey: sendCallerKey, clientRequestId, resuming: resumeAuthority(claim).resumeClone === true }, destination);
    const selection = this.selection(chat, sendCallerKey, clientRequestId, "canPost", { publicationKind: input.publicationKind, contact, ...resumeAuthority(claim) });
    const transport = selection.transport;
    let chatId = chat.chatId;
    let migrated = false;
    const publication = this.publicationMetadata(null, "agent", `${sendCallerKey}:${clientRequestId}`, input.conversationId, replyTo);
    const sent: Array<{ messageId: number; date: number; text: string; replyToMessageId: number | null; topicId: number | null }> = [];
    for (let index = 0; index < parts.length; index += 1) {
      const part = parts[index]!;
      const { text } = part;
      const partReply = index === 0 ? replyTo : null;
      const params = {
        chat_id: Number(chatId),
        ...part,
        ...(partReply !== null ? { reply_parameters: { message_id: partReply, allow_sending_without_reply: true } } : {}),
        ...(topicId !== null ? { message_thread_id: topicId } : {}),
        ...(input.silent === true ? { disable_notification: true } : {}),
      };
      let result = await transport.call<TgSent>("sendMessage", params, { partIndex: index });
      if (!result.ok && result.migrateToChatId && !migrated) {
        migrated = true;
        store.migrateChat(chatId, result.migrateToChatId);
        chatId = result.migrateToChatId;
        selection.migrate(chatId);
        result = await transport.call<TgSent>("sendMessage", { ...params, chat_id: Number(chatId) }, { partIndex: index });
      }
      if (!result.ok) {
        const error = sendFailure(result, chat.type);
        if (result.kind === "timed_out" || result.kind === "network_failed") {
          if (sent.length) {
            store.completeSend({ callerKey: sendCallerKey, clientRequestId, chatId, conversationId: input.conversationId, sent, now: this.deps.now() });
            await outboundState(store.filename, true, db => {
              db.query("UPDATE sends SET state='pending', error_code='send_uncertain' WHERE caller_key=? AND client_request_id=?")
                .run(sendCallerKey, clientRequestId);
            });
          }
          const why = result.kind === "timed_out" ? "Telegram did not answer in time" : "the connection to Telegram failed mid-request";
          throw new TelegramBotError("send_uncertain", cloneOutcomeText(result) ?? `${why}; this part may already be posted. Retry only with the same clientRequestId`, {
            sentMessageIds: sent.map(message => message.messageId), refusals: selection.fields().refusals,
          });
        }
        if (sent.length) {
          store.completeSend({ callerKey: sendCallerKey, clientRequestId, chatId, conversationId: input.conversationId, sent, now: this.deps.now() });
          store.failSend(sendCallerKey, clientRequestId, "send_partial", sent.map((message) => message.messageId));
          throw new TelegramBotError("send_partial", `parts 1–${sent.length} of ${parts.length} were posted (message ids ${sent.map((message) => message.messageId).join(", ")}); the rest failed: ${error.message}. Send only the remaining text, under a new clientRequestId`, { sentMessageIds: sent.map((message) => message.messageId), refusals: selection.fields().refusals });
        }
        store.failSend(sendCallerKey, clientRequestId, error.code, []);
        throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: selection.fields().refusals });
      }
      const readable = result.result.text ?? (format === "html" ? telegramHtmlText(text) : text);
      await this.publishConfirmed(selection.botId, result.result, chatId, topicId, readable, { ...publication, target: selection.target, replyToMessageId: partReply }, contact);
      sent.push({ messageId: result.result.message_id, date: result.result.date, text, replyToMessageId: partReply, topicId });
    }
    const now = this.deps.now();
    store.completeSend({ callerKey: sendCallerKey, clientRequestId, chatId, conversationId: input.conversationId, sent, now });
    await selection.delivery("sent");
    const current = store.chat(chatId);
    return {
      chat: current?.alias ?? chatId,
      chatId,
      messageIds: sent.map((message) => message.messageId),
      sentAt: now.toISOString(),
      attributedTo,
      parts: sent.length,
      ...selection.fields(), alreadySent: false,
    };
  }

  /** The pairing's confirmed Telegram owner is the only automatic review
   * recipient. This grants no general agent posting permission to that chat. */
  async sendOwnerReview(input: {
    clientRequestId: string; message: TelegramRichMessage;
    reconcileClientRequestId?: string;
    publicationKind?: "form";
    plainReview?: () => { text: string; link: string };
    fallbackMarkdown?: string; fallbackPlainText?: string; limitFallback?: TelegramRichMessage;
    cloneParts?: (limits: CloneSendLimits, fitsMarked?: (message: TelegramRichMessage) => boolean) => Promise<TelegramRichMessage[]>;
  }, onUnavailable?: (failure: OwnerDestinationFailure) => void): Promise<TelegramBotSendAnswer | null> {
    return this.sendToOwner(input, false, onUnavailable);
  }

  /** Automatic notices need only the paired clone's text capability. */
  async sendOwnerNotice(input: { project: string; clientRequestId: string; text: string }): Promise<TelegramBotSendAnswer | null> {
    const text = input.text.length <= BOT_TEXT_PART_CHARS ? input.text : `${input.text.slice(0, BOT_TEXT_PART_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
    return this.sendToOwner({ project: input.project, clientRequestId: input.clientRequestId,
      message: { markdown: text, plainText: text, images: [] } }, true);
  }

  private async sendToOwner(input: Parameters<TelegramBotService["sendOwnerReview"]>[0] & { project?: string }, notice: boolean,
    onUnavailable?: (failure: OwnerDestinationFailure) => void): Promise<TelegramBotSendAnswer | null> {
    const store = this.store();
    if (!notice) {
      const key = input.clientRequestId.trim();
      const priorKeys = [...new Set([input.reconcileClientRequestId?.trim(), key].filter((value): value is string => !!value))];
      for (const priorKey of priorKeys) {
        const receipt = store.sendRow(PROTOTYPE_REVIEW_CALLER, priorKey);
        if (receipt?.state === "sent") return { chat: store.chat(receipt.chatId)?.alias ?? receipt.chatId,
          chatId: receipt.chatId, messageIds: receipt.messageIds, sentAt: receipt.sentAt!,
          attributedTo: { unidentified: true }, parts: receipt.parts, ...this.receiptFields(receipt), alreadySent: true };
        if (receipt?.state === "pending" || receipt?.messageIds.length && priorKey !== key)
          throw new TelegramBotError("send_uncertain", "an earlier review send may already be posted; keep the same review key");
      }
    }
    const selected = ownerReviewDestination();
    if (selected.reason) {
      // Capture the refusing selection. Reading again after the caller awaits
      // this result could describe a replacement destination instead.
      onUnavailable?.(selected);
      return null;
    }
    const reportChatCollision = () => {
      if (!notice) return false;
      const report = input.project ? effectiveReportTelegram(input.project) : null;
      const resolvedReport = report ? store.resolveChat(report.chat) : null;
      return !!report && (report.chat === selected.chatId || resolvedReport?.chatId === selected.chatId);
    };
    if (reportChatCollision()) return null;
    const clone = await this.deps.clones?.route(selected.chatId, { discoverFileCapabilities: !notice,
      preferred: { relayId: selected.relay.id, targetId: selected.targetId } });
    const route = clone?.relay.id === selected.relay.id && clone.targetId === selected.targetId
      && clone.relay.api_base === selected.relay.api_base && clone.relay.pairedAt === selected.relay.pairedAt
      && clone.relay.credential === selected.relay.credential ? clone : null;
    if (notice && (!route?.privateChat || !this.deps.clones?.valid(route, selected.chatId))) return null;
    const authorize = () => {
      const current = ownerReviewDestination();
      if (current.reason || current.relay.id !== selected.relay.id || current.targetId !== selected.targetId
        || current.chatId !== selected.chatId || current.relay.api_base !== selected.relay.api_base
        || current.relay.pairedAt !== selected.relay.pairedAt || current.relay.credential !== selected.relay.credential)
        throw new TelegramBotError("chat_not_allowed", "review delivery is paused or its destination changed");
      if (reportChatCollision()) throw new TelegramBotError("chat_not_allowed", "the paired owner's private chat is the project report destination");
    };
    const beforeBot = async (bot: PostingBot) => {
      const found = await bot.transport.call<TgChat>("getChat", { chat_id: Number(selected.chatId) });
      if (!found.ok) throw lookupFailure(found);
      if (!found.result || found.result.type !== "private" || String(found.result.id) !== selected.chatId)
        throw new TelegramBotError("chat_not_allowed", "the paired owner's private chat could not be confirmed");
      authorize();
      store.recordLookedUpChat(found.result, null, this.deps.now());
    };
    authorize();
    const priorPlan = !notice ? store.sendRow(PROTOTYPE_REVIEW_CALLER, input.clientRequestId.trim())?.resumePlan : null;
    const limits = route?.send?.limits;
    const ownerClone = !notice && route && isCloneOwnerChat(route) && this.deps.clones?.valid(route, selected.chatId) ? route : null;
    let plainReview: PlainReviewPlan | undefined;
    let richReview: RichReviewPlan | undefined;
    if (priorPlan?.startsWith("{")) {
      let kind: unknown;
      try { kind = (JSON.parse(priorPlan) as { kind?: unknown }).kind; } catch { /* The parser below returns the safe refusal. */ }
      if (kind === "rich-review") richReview = readRichReviewPlan(priorPlan);
      else plainReview = readPlainReviewPlan(priorPlan);
      const senderId = richReview?.senderId ?? plainReview?.senderId;
      if (!ownerClone || cloneSenderIdentity(ownerClone) !== senderId)
        throw new TelegramBotError("chat_not_allowed", "the original review clone or pairing changed");
    }
    if (!route && !this.storedBotId()) throw new TelegramBotError("bot_not_connected", "no verified clone or receiving bot for the paired owner's private chat");
    const chat = store.chat(selected.chatId) ?? { chatId: selected.chatId, type: "private" as const, title: "Paired owner",
      username: null, isForum: null, botStatus: null, alias: null, postAllowed: false, firstSeenAt: this.deps.now().toISOString(),
      lastMessageAt: null, lastPostAt: null, lastPostConversationId: null, lastPostUnidentified: false, storedMessages: 0 };
    const renderParts = !plainReview && limits?.methods.includes("sendRichMessage") ? input.cloneParts : undefined;
    const kind = input.publicationKind;
    const fitsMarked = route && limits && kind && isCloneOwnerChat(route) ? (message: TelegramRichMessage) => {
      const params = { ...richMessageParams(message), chat_id: Number(selected.chatId) };
      // The part only changes the contents of the fixed-width key and boundary.
      const common = cloneInput(route, PROTOTYPE_REVIEW_CALLER, input.clientRequestId.trim(), params, 0, kind);
      const payload = cloneMethodPayload("sendRichMessage", params, common, limits, route.send?.rights ?? null, route.privateChat);
      return !!payload && cloneMultipartFits(payload, limits);
    } : undefined;
    const marked = route && fitsMarked && this.deps.clones?.supportsPublicationKind?.(route);
    let parts = richReview?.parts;
    if (!parts && limits?.methods.includes("sendRichMessage")) {
      try { parts = await renderParts?.(limits, marked ? fitsMarked : undefined) ?? [input.message]; }
      catch (error) {
        if (!(error instanceof TelegramBotError) || error.code !== "document_too_large") throw error;
        // A local multipart bound says nothing about whether this same clone
        // can accept the bounded text form and its full link.
      }
    }
    const makePlainReview = (): PlainReviewPlan | undefined => {
      const hasRichMethod = limits?.methods.includes("sendRichMessage") === true;
      if (!ownerClone || limits && !limits.methods.includes("sendMessage") && hasRichMethod) return undefined;
      const source = input.plainReview?.();
      const link = source ? `Повне рев’ю у Delegatus: ${source.link}\n\n` : "";
      const copy = source?.text ?? input.fallbackPlainText ?? input.message.plainText ?? input.message.markdown;
      const available = BOT_TEXT_PART_CHARS - link.length;
      if (available < 1) throw new TelegramBotError("text_too_long", "the full review link exceeds the Telegram text limit");
      const text = link + (copy.length <= available ? copy : `${copy.slice(0, available - 1).replace(/[\uD800-\uDBFF]$/, "")}…`);
      const senderId = cloneSenderIdentity(ownerClone);
      const params = { text, chat_id: Number(selected.chatId) };
      const common = cloneInput(ownerClone, PROTOTYPE_REVIEW_CALLER, input.clientRequestId.trim(), params, 0,
        input.publicationKind === "form" && this.deps.clones?.supportsPublicationKind?.(ownerClone) ? "form" : undefined);
      const textAdmitted = limits ? !!cloneMethodPayload("sendMessage", params, common, limits, route?.send?.rights ?? null, route?.privateChat)
        : clonePayloadSupported(common);
      if (!textAdmitted && hasRichMethod) return undefined;
      return { method: "sendMessage", text, senderId,
        marked: input.publicationKind === "form" && this.deps.clones?.supportsPublicationKind?.(ownerClone) === true };
    };
    if (!plainReview && !richReview && ownerClone && (!limits?.methods.includes("sendRichMessage") || !parts?.length
      || !parts.every(part => {
        const params = { ...richMessageParams(part), chat_id: Number(selected.chatId) };
        const common = cloneInput(ownerClone, PROTOTYPE_REVIEW_CALLER, input.clientRequestId.trim(), params, 0,
          marked ? kind : undefined);
        const payload = cloneMethodPayload("sendRichMessage", params, common, limits!, route?.send?.rights ?? null, route?.privateChat);
        return !!payload && cloneMultipartFits(payload, limits!);
      }))) {
      plainReview = makePlainReview();
      if (plainReview) parts = undefined;
    }
    const alternateCloneParts = !richReview && renderParts && limits && fitsMarked
      ? () => renderParts(limits, marked ? undefined : fitsMarked) : undefined;
    if (plainReview && !richReview) parts = undefined;
    const senderId = plainReview?.senderId ?? richReview?.senderId ?? (notice && route ? cloneSenderIdentity(route) : undefined);
    const renderFailureCanUseText = !richReview && parts === undefined && ownerClone && !!input.plainReview;
    const richPublicationPlan = richReview?.publicationMarked ?? (parts && ownerClone ? parts.map(() => marked === true) : undefined);
    return this.sendRich({ ...input, chat: selected.chatId, parts, alternateCloneParts }, { authorize, chat, cloneRoute: route, beforeBot, senderId, notice,
      publicationKind: plainReview?.marked ? "form" : input.publicationKind, legacyReview: plainReview,
      // The first attempt and any not-yet-dispatched part select against current
      // capabilities. A replay pins only parts with a durable transport key.
      richReviewPlan: richReview ?? (ownerClone && !notice && parts && !renderFailureCanUseText ? {
        kind: "rich-review", method: "sendRichMessage", senderId: cloneSenderIdentity(ownerClone), digest: "",
        publicationMarked: parts.map(() => marked === true), parts,
      } : undefined), priorPlan });
  }

  /** One prototype message under a durable claim; ambiguous sends retain it. */
  async sendRichMessage(input: {
    clientRequestId: string; chat: string; topicId?: number;
    message: TelegramRichMessage; fallbackMarkdown?: string; fallbackPlainText?: string; limitFallback?: TelegramRichMessage;
  }): Promise<TelegramBotSendAnswer> {
    return this.sendRich(input);
  }

  private async sendRich(input: {
    clientRequestId: string; chat: string; topicId?: number;
    message: TelegramRichMessage; fallbackMarkdown?: string; fallbackPlainText?: string; limitFallback?: TelegramRichMessage; parts?: TelegramRichMessage[];
    alternateCloneParts?: () => Promise<TelegramRichMessage[]>;
  }, owner?: PostingAuthority & { authorize: () => void; chat: ChatRow; notice: boolean;
    legacyReview?: PlainReviewPlan; richReviewPlan?: RichReviewPlan; priorPlan?: string | null }): Promise<TelegramBotSendAnswer> {
    const store = this.store();
    owner?.authorize();
    const chat = owner?.chat ?? this.resolveChat(store, input.chat);
    const refusal = owner ? null : postRefusal(chat);
    if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
    let parts = input.parts?.length ? input.parts : [input.message];
    const validParts = (messages: TelegramRichMessage[]) => messages.every(message => !!message.markdown
      && message.images.length <= 50 && message.images.every(i => /^[A-Za-z0-9_-]{1,64}$/.test(i.id)
        && i.blob instanceof Blob && i.blob.size <= 10 * 1024 * 1024)
      && new Set(message.images.map(i => i.id)).size === message.images.length);
    const plainReview = owner?.legacyReview;
    if (!input.clientRequestId.trim() || (plainReview ? !plainReview.text.trim()
      : !validParts(parts) || (input.fallbackMarkdown !== undefined && !input.fallbackMarkdown))) {
      throw new TelegramBotError("bad_request", "invalid rich message");
    }
    // Seat notices already used this receipt namespace before gaining a
    // text-only path. Keep their settled and ambiguous receipts replayable.
    const callerKey = PROTOTYPE_REVIEW_CALLER;
    const key = input.clientRequestId.trim();
    const attributedTo: TelegramBotAttribution = { unidentified: true };
    const topicId = Number.isSafeInteger(input.topicId) && input.topicId! > 0 ? input.topicId! : null;
    const imagePlan = async (message: TelegramRichMessage) => Promise.all(message.images.map(async image => ({ id: image.id,
      type: image.blob.type, size: image.blob.size,
      sha256: createHash("sha256").update(Buffer.from(await image.blob.arrayBuffer())).digest("hex") })));
    // Older rich receipts store the same fingerprint without the method prefix.
    const richPrefix = owner && !owner.notice && (!owner.priorPlan || owner.priorPlan.startsWith("sendRichMessage:")) ? "sendRichMessage:" : "";
    const planDigest = async (messages: TelegramRichMessage[]) => richPrefix + createHash("sha256").update(JSON.stringify({ chatId: chat.chatId, topicId,
      parts: await Promise.all(messages.map(async part => ({ markdown: part.markdown, plainText: part.plainText, images: await imagePlan(part) }))),
      fallbackMarkdown: input.fallbackMarkdown ?? null, fallbackPlainText: input.fallbackPlainText ?? null,
      limitFallback: input.limitFallback ? { markdown: input.limitFallback.markdown, plainText: input.limitFallback.plainText,
        images: await imagePlan(input.limitFallback) } : null })).digest("hex");
    const method = plainReview?.method ?? owner?.richReviewPlan?.method ?? (owner?.notice ? "sendMessage" : "sendRichMessage");
    let richReviewPlan = owner?.richReviewPlan;
    if (richReviewPlan && !richReviewPlan.digest) richReviewPlan = { ...richReviewPlan, digest: await planDigest(parts) };
    let resumePlan = plainReview ? JSON.stringify(plainReview) : richReviewPlan
      ? await serializeRichReviewPlan(richReviewPlan) : await planDigest(parts);
    if (input.alternateCloneParts) {
      const previous = store.sendRow(callerKey, key);
      let previousDigest = previous?.resumePlan ?? null;
      if (previousDigest?.startsWith("{")) {
        try { previousDigest = readRichReviewPlan(previousDigest).digest; }
        catch { previousDigest = null; }
      }
      if (previous?.state === "failed" && previous.errorCode === "rate_limited" && previous.cloneSenderId
        && previousDigest) {
        // Capability can change during cooldown. Only the original partition
        // may resume under this claim and its already confirmed prefix.
        const alternate = await input.alternateCloneParts();
        if (alternate.length && alternate.length === richReviewPlan?.publicationMarked.length && validParts(alternate)
          && await planDigest(alternate) === previousDigest) {
          parts = alternate;
          if (richReviewPlan) {
            richReviewPlan = { ...richReviewPlan, parts: alternate };
            resumePlan = await serializeRichReviewPlan(richReviewPlan);
          } else resumePlan = previous.resumePlan!;
        }
      }
    }
    owner?.authorize();
    if (owner?.notice) store.retainSendForever(callerKey, key);
    const claim = store.claimSend(callerKey, key, chat.chatId, this.deps.now(), resumePlan,
      owner?.notice ? { retryUnsentPending: true, retainForever: true } : owner ? { preservePlan: true } : undefined);
    if (!claim.claimed) {
      if (claim.row.state !== "sent") throw new TelegramBotError("send_uncertain", "an earlier rich send may already be posted", { refusals: publicRefusals(claim.row.attempts) });
      return { chat: store.chat(claim.row.chatId)?.alias ?? claim.row.chatId, chatId: claim.row.chatId,
        messageIds: claim.row.messageIds, sentAt: claim.row.sentAt!, attributedTo, parts: claim.row.parts, ...this.receiptFields(claim.row), alreadySent: true };
    }
    let resumeAuthority: PostingAuthority | undefined;
    if (claim.resume) {
      if (!claim.resume.botId) throw new TelegramBotError("send_uncertain", "the original review sender is missing; keep the same review key");
      if (owner?.notice && claim.resume.cloneSenderId !== owner.senderId)
        throw new TelegramBotError("send_uncertain", "the original notice sender changed; keep the same notice key");
      if (claim.resume.cloneSenderId) {
        const [, relayId, targetId] = claim.resume.botId.split(":");
        const route = owner?.notice || plainReview ? owner?.cloneRoute
          : relayId && targetId ? await this.deps.clones?.route(claim.resume.chatId, { discoverFileCapabilities: true, preferred: { relayId, targetId } }) : null;
        if (!route || route.id !== claim.resume.botId || route.chatId !== claim.resume.chatId
          || cloneSenderIdentity(route) !== claim.resume.cloneSenderId)
          throw new TelegramBotError("send_uncertain", "the original review clone or pairing changed; keep the same review key");
        resumeAuthority = { cloneRoute: route, senderId: claim.resume.cloneSenderId };
      } else resumeAuthority = { senderId: claim.resume.botId };
    }
    let publicationFallbacks: Record<number, string> | undefined;
    if (claim.resume?.cloneKeys.__publication_fallbacks) {
      try { publicationFallbacks = JSON.parse(claim.resume.cloneKeys.__publication_fallbacks) as Record<number, string>; }
      catch { throw new TelegramBotError("send_uncertain", "the saved clone publication plan is unavailable; keep the same review key"); }
    }
    let replayPublicationPlan: Record<number, boolean> | undefined;
    if (owner?.richReviewPlan && claim.resume) {
      const saved = readRichReviewPlan(claim.resume.resumePlan ?? "");
      replayPublicationPlan = {};
      for (const [part, clientKey] of Object.entries(claim.resume.cloneKeys)) {
        if (!/^(?:0|[1-9]\d*)$/.test(part) || !clientKey) continue;
        const index = Number(part);
        if (typeof saved.publicationMarked[index] === "boolean") replayPublicationPlan[index] = saved.publicationMarked[index]!;
      }
    }
    const selection = this.selection(chat, callerKey, key, "canPost", owner
      ? { ...owner, ...resumeAuthority, ...(publicationFallbacks ? { publicationFallbacks } : {}),
        ...(replayPublicationPlan ? { publicationPlan: replayPublicationPlan } : {}), owner: owner.authorize }
      : resumeAuthority);
    const transport = selection.transport;
    const publication = this.publicationMetadata(null, "review", `review:${input.clientRequestId}`);
    let chatId = chat.chatId;
    const posted: Parameters<TelegramBotStore["completeSend"]>[0]["sent"] = claim.resume
      ? store.sentMessages(chat.chatId, claim.resume.messageIds).map(message => ({ ...message, kind: "text" as const })) : [];
    if (claim.resume && posted.length !== claim.resume.messageIds.length) {
      store.failSend(callerKey, key, "send_uncertain", claim.resume.messageIds, claim.resume.parts);
      throw new TelegramBotError("send_uncertain", "the confirmed review prefix is incomplete in local history; keep the same review key");
    }
    const call = async (body: Record<string, unknown>, partIndex = 0) => {
      owner?.authorize();
      let result = await transport.call<TgSent>(method, { ...body, chat_id: Number(chatId) }, { partIndex });
      if (!owner && !result.ok && result.migrateToChatId) {
        store.migrateChat(chatId, result.migrateToChatId);
        chatId = result.migrateToChatId;
        selection.migrate(chatId);
        result = await transport.call<TgSent>("sendRichMessage", { ...body, chat_id: Number(chatId) }, { partIndex });
      }
      return result;
    };
    let { markdown, plainText } = parts[0]!;
    const textBody = plainReview ? { text: plainReview.text } : owner?.notice ? plainTelegramText(plainText ?? markdown) : null;
    if (textBody) plainText = textBody.text;
    let result: BotCallResult<TgSent> | null = posted.length ? null
      : await call(textBody ? { ...textBody } : richMessageParams(parts[0]!, topicId));
    let mediaRejected = false;
    // Only a definitive media refusal permits the text-only retry under this claim.
    if (!textBody && result && parts.length === 1 && !result.ok && result.kind === "http" && result.status === 400 && input.message.images.length && input.fallbackMarkdown
      && /photo|image|media|file|upload|dimension/i.test(result.description ?? "")) {
      mediaRejected = true;
      markdown = input.fallbackMarkdown;
      plainText = input.fallbackPlainText;
      result = await call({ chat_id: Number(chatId), ...(topicId === null ? {} : { message_thread_id: topicId }), rich_message: { markdown } });
    }
    // A definite limit refusal proves this attempt posted nothing. Keep the
    // durable claim while sending the bounded summary, including its previews.
    if (!textBody && result && parts.length === 1 && !result.ok && result.kind === "http" && result.status === 400 && input.limitFallback
      && /too long|too many|limit|exceed/i.test(result.description ?? "")) {
      const summary = input.limitFallback;
      markdown = summary.markdown; plainText = summary.plainText;
      const images = mediaRejected ? [] : summary.images;
      if (mediaRejected) markdown = markdown.replace(/<tg-slideshow>[\s\S]*?<\/tg-slideshow>/g, "Кадри — за посиланням на повне рев’ю.");
      const body = { ...(topicId === null ? {} : { message_thread_id: topicId }),
        rich_message: { markdown, ...(images.length ? { media: images.map(i => ({ id: i.id, media: { type: "photo", media: `attach://${i.id}` } })) } : {}) },
        ...Object.fromEntries(images.map(i => [i.id, i.blob])) };
      result = await call(body);
      if (!result.ok && result.kind === "http" && result.status === 400 && images.length
        && /photo|image|media|file|upload|dimension/i.test(result.description ?? "")) {
        // Remove photo references together with their attachments.
        markdown = markdown.replace(/<tg-slideshow>[\s\S]*?<\/tg-slideshow>/g, "Кадри — за посиланням на повне рев’ю.");
        result = await call({ ...(topicId === null ? {} : { message_thread_id: topicId }), rich_message: { markdown } });
      }
    }
    if (result && !result.ok) {
      if (result.kind === "timed_out" || result.kind === "network_failed") throw new TelegramBotError("send_uncertain", "Telegram did not confirm the send", { refusals: selection.fields().refusals });
      const error = sendFailure(result, chat.type);
      store.failSend(callerKey, key, error.code, []);
      throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: selection.fields().refusals });
    }
    const unfinished = () => new TelegramBotError("send_uncertain", "Telegram delivery is incomplete; keep the same review key",
      { sentMessageIds: posted.map(message => message.messageId), refusals: selection.fields().refusals });
    for (const [index, part] of parts.entries()) {
      if (index < posted.length) continue;
      if (index > 0) {
        try { result = await call(richMessageParams(part, topicId), index); }
        catch { throw unfinished(); }
        if (!result.ok) {
          const error = sendFailure(result, chat.type);
          if (result.kind === "network_failed" || result.kind === "timed_out")
            throw unfinished();
          const sentMessageIds = posted.map(message => message.messageId);
          store.completePartialSend({ callerKey, clientRequestId: key, chatId, conversationId: null,
            now: this.deps.now(), sent: posted, errorCode: error.code });
          if (error.code === "rate_limited") throw new TelegramBotError("rate_limited",
            `the clone confirmed that the next review part was not sent; retry the same review key after ${Math.max(1, result.retryAfterSeconds ?? 1)} seconds`,
            { sentMessageIds, retryAfterSeconds: Math.max(1, result.retryAfterSeconds ?? 1), refusals: selection.fields().refusals });
          throw new TelegramBotError("send_partial", error.message, { sentMessageIds, refusals: selection.fields().refusals });
        }
        ({ markdown, plainText } = part);
      }
      if (!result?.ok) throw unfinished();
      const sent = result.result;
      if (!sent || !Number.isSafeInteger(sent.message_id) || sent.message_id <= 0 || !Number.isSafeInteger(sent.date))
        throw unfinished();
      posted.push({ messageId: sent.message_id, date: sent.date, text: textBody?.text ?? markdown, replyToMessageId: null, topicId, kind: "text" });
      if (index === 0 && owner && !store.chat(chatId)) {
        try { store.recordLookedUpChat({ id: Number(chatId), type: "private", first_name: chat.title }, null, this.deps.now()); }
        catch { throw unfinished(); }
      }
      await this.publishConfirmed(selection.botId, sent, chatId, topicId, sent.text ?? plainText ?? markdown, { ...publication, target: selection.target });
    }
    const now = this.deps.now();
    try { store.completeSend({ callerKey, clientRequestId: key, chatId, conversationId: null, now, sent: posted }); }
    catch { throw unfinished(); }
    await selection.delivery("sent");
    return { chat: store.chat(chatId)?.alias ?? chatId, chatId, messageIds: posted.map(message => message.messageId), sentAt: now.toISOString(), attributedTo, parts: posted.length, ...selection.fields(), alreadySent: false };
  }

  /** One photo or one atomic Telegram album, using the text send's claim and
      outgoing-message journal. Every image is loaded before transport starts. */
  async sendMedia(input: TelegramFileSendInput): Promise<TelegramBotSendAnswer> {
    return this.#exclusiveSend("media", input.conversationId, input.clientRequestId, () => this.sendMediaOnce(input));
  }

  private async sendMediaOnce(input: TelegramFileSendInput): Promise<TelegramBotSendAnswer> {
    assertSafeDocumentMetadataAt([
      { location: "chat", value: input.chat }, { location: "conversationId", value: input.conversationId },
    ]);
    const clientRequestId = checkedFileSendRequestId(input.clientRequestId);
    const store = await this.fileSendStore(input);
    const known = input.lookUp ? null : this.resolveChat(store, input.chat);
    const destination = known?.chatId ?? String(input.chat);
    const safeTitle = (chat: ChatRow) => assertSafeDocumentMetadataAt([{ location: "chat.title", value: chat.title }]);
    if (known) safeTitle(known);
    const refusal = known && postRefusal(known);
    if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
    if (!clientRequestId) throw new TelegramBotError("bad_request", "clientRequestId is required");
    const callerKey = input.conversationId ?? "unidentified";
    const legacyClientRequestId = `media:${clientRequestId}`;
    const legacyRow = store.sendRow(callerKey, legacyClientRequestId);
    const legacyKind = legacyRow ? store.sendKind(callerKey, legacyClientRequestId) : null;
    const sendCallerKey = legacyRow && legacyKind !== "text" ? callerKey : `media:${callerKey}`;
    const attributedTo: TelegramBotAttribution = input.conversationId ? { conversationId: input.conversationId } : { unidentified: true };
    const claim = store.claimSend(sendCallerKey, sendCallerKey === callerKey ? legacyClientRequestId : clientRequestId, destination, this.deps.now(),
      undefined, { resumeClonePending: true });
    const sendRequestId = sendCallerKey === callerKey ? legacyClientRequestId : clientRequestId;
    if (!claim.claimed) {
      if (claim.row.state === "sent") {
        const current = store.chat(claim.row.chatId);
        return { chat: current?.alias ?? claim.row.chatId, chatId: claim.row.chatId, messageIds: claim.row.messageIds, sentAt: claim.row.sentAt ?? this.deps.now().toISOString(), attributedTo, parts: claim.row.parts, ...this.receiptFields(claim.row), alreadySent: true };
      }
      throw new TelegramBotError("send_uncertain", unsettledPendingText("media send"), { refusals: publicRefusals(claim.row.attempts) });
    }

    const format = input.format === "html" ? "html" : "plain";
    let images: Array<{ caption: ReturnType<typeof telegramCaption>; blob: Blob }>;
    try {
      const roots = this.documentRoots(store).roots;
      const environment = this.deps.documentEnvironment();
      if (!Array.isArray(input.images) || input.images.length < 1 || input.images.length > 10) throw new TelegramBotError("photo_invalid", "send 1 photo or an album of 2–10 photos");
      images = [];
      for (const [index, image] of input.images.entries()) {
        if (!image || typeof image !== "object" || typeof (image as TelegramBotMediaInput).path !== "string" || typeof (image as TelegramBotMediaInput).caption !== "string") {
          throw new TelegramBotError("photo_invalid", `photo ${index + 1} needs a path and caption`);
        }
        const { path: filename, caption } = image as TelegramBotMediaInput;
        if (caption.length > PHOTO_CAPTION_MAX_CHARS) throw new TelegramBotError("text_too_long", `photo ${index + 1} caption exceeds 1024 characters`);
        const captionLocation = `images[${index}].caption`;
        assertSafeDocumentMetadataAt([
          { location: `images[${index}].path`, value: filename }, { location: captionLocation, value: caption },
        ]);
        const checkedCaption = checkedFileCaption(caption, format, captionLocation);
        images.push({ caption: checkedCaption, blob: await photoBlob(filename, index, roots, environment) });
      }
    } catch (error) {
      if (resumeAuthority(claim).resumeClone) throw resumeLoadRefusal(error);
      store.failSend(sendCallerKey, sendRequestId, error instanceof TelegramBotError ? error.code : "photo_invalid", []);
      throw error;
    }

    const { chat, contact }: { chat: ChatRow; contact?: FirstContact } = known ? { chat: known } : await this.firstContactUnder(
      { callerKey: sendCallerKey, clientRequestId: sendRequestId, resuming: resumeAuthority(claim).resumeClone === true }, destination, safeTitle);
    const selection = this.selection(chat, sendCallerKey, sendRequestId, "canSendPhotos", { contact, ...resumeAuthority(claim) });
    const transport = selection.transport;
    const replyTo = typeof input.replyToMessageId === "number" && Number.isSafeInteger(input.replyToMessageId) && input.replyToMessageId > 0 ? input.replyToMessageId : null;
    const topicId = typeof input.topicId === "number" && Number.isSafeInteger(input.topicId) && input.topicId > 0 ? input.topicId : null;
    const common = {
      chat_id: Number(chat.chatId),
      ...(replyTo !== null ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      ...(topicId !== null ? { message_thread_id: topicId } : {}),
      ...(input.silent === true ? { disable_notification: true } : {}),
    };
    const captions = images.map(image => image.caption);
    const single = images.length === 1;
    const method = single ? "sendPhoto" : "sendMediaGroup";
    const params: Record<string, unknown> = single
      ? { ...common, photo: images[0]!.blob, ...captions[0] }
      : {
        ...common,
        media: JSON.stringify(captions.map((caption, index) => ({ type: "photo", media: `attach://photo${index}`, ...caption }))),
        ...Object.fromEntries(images.map((image, index) => [`photo${index}`, image.blob])),
      };
    let chatId = chat.chatId;
    const publication = this.publicationMetadata(null, "agent", `${sendCallerKey}:${sendRequestId}`, input.conversationId, replyTo);
    let result = await transport.call<TgSent | TgSent[]>(method, params);
    if (!result.ok && result.migrateToChatId) {
      store.migrateChat(chatId, result.migrateToChatId);
      chatId = result.migrateToChatId;
      selection.migrate(chatId);
      result = await transport.call<TgSent | TgSent[]>(method, { ...params, chat_id: Number(chatId) });
    }
    if (!result.ok && result.confirmedMessages?.length) {
      const confirmedOriginals = result.confirmedMessages.filter((message): message is TgSent => !!message && typeof message === "object"
        && Number.isSafeInteger((message as TgSent).message_id) && Number.isSafeInteger((message as TgSent).date))
      const confirmed = confirmedOriginals.map((message, index) => ({ messageId: message.message_id, date: message.date,
          text: captions[index]?.caption ?? message.caption ?? "[Photo]", replyToMessageId: replyTo, topicId, kind: sentMediaKind(message, "photo") }));
      if (confirmed.length) {
        for (const [index, message] of confirmed.entries()) {
          const original = confirmedOriginals[index]!;
          const caption = captions[index]!.caption;
          const readable = (original.caption ?? (format === "html" ? telegramHtmlText(caption) : caption)) || "[Photo]";
          await this.publishConfirmed(selection.botId, original, chatId, topicId, readable, { ...publication, target: selection.target }, contact);
        }
        store.recordConfirmedPrefix({ callerKey: sendCallerKey, clientRequestId: sendRequestId,
          chatId, conversationId: input.conversationId ?? null, sent: confirmed });
      }
    }
    if (!result.ok) {
      if (result.kind === "timed_out" || result.kind === "network_failed") throw new TelegramBotError("send_uncertain", cloneOutcomeText(result) ?? "Telegram did not confirm the media send, so it may already be posted; retry only with the same clientRequestId", { refusals: selection.fields().refusals });
      const error = sendFailure(result, chat.type);
      store.failSend(sendCallerKey, sendRequestId, error.code, []);
      throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: selection.fields().refusals });
    }
    const received: unknown[] = single ? [result.result] : Array.isArray(result.result) ? result.result : [];
    if (received.length !== images.length || received.some((message) => !message || typeof message !== "object" || !Number.isSafeInteger((message as TgSent).message_id) || !Number.isSafeInteger((message as TgSent).date))) {
      throw new TelegramBotError("send_uncertain", "Telegram returned an incomplete media receipt, so the send may already be posted", { refusals: selection.fields().refusals });
    }
    const sent = (received as TgSent[]).map((message, index) => ({ messageId: message.message_id, date: message.date, text: captions[index]!.caption, replyToMessageId: replyTo, topicId, kind: sentMediaKind(message, "photo") }));
    for (const [index, message] of (received as TgSent[]).entries()) {
      const caption = captions[index]!.caption;
      const readable = (message.caption ?? (format === "html" ? telegramHtmlText(caption) : caption)) || "[Photo]";
      await this.publishConfirmed(selection.botId, message, chatId, topicId, readable, { ...publication, target: selection.target }, contact);
    }
    const now = this.deps.now();
    store.completeSend({ callerKey: sendCallerKey, clientRequestId: sendRequestId, chatId, conversationId: input.conversationId, sent, now });
    await selection.delivery("sent");
    const current = store.chat(chatId);
    return { chat: current?.alias ?? chatId, chatId, messageIds: sent.map((message) => message.messageId), sentAt: now.toISOString(), attributedTo, parts: sent.length, ...selection.fields(), alreadySent: false };
  }

  /** One file as a Telegram document or streaming video, under the text send's claim and
      outgoing-message journal. The file is checked against the operator's
      document roots, its type, its size and the secret scan, and loaded,
      before Telegram is called; any refusal settles the claim as failed with
      nothing posted, so a corrected retry under the same key may send. */
  async sendDocument(input: TelegramFileSendInput): Promise<TelegramBotSendAnswer> {
    return this.#exclusiveSend("document", input.conversationId, input.clientRequestId, () => this.sendDocumentOnce(input));
  }

  private async sendDocumentOnce(input: TelegramFileSendInput): Promise<TelegramBotSendAnswer> {
    assertSafeDocumentMetadataAt([
      { location: "chat", value: input.chat }, { location: "conversationId", value: input.conversationId },
    ]);
    const clientRequestId = checkedFileSendRequestId(input.clientRequestId);
    const order = input.operatorOrder === undefined ? null : checkedSecretOrder(input.operatorOrder);
    const store = await this.fileSendStore(input);
    // An ordered secret never looks anyone up; its destination must be stored.
    const known = input.lookUp && !order ? null : this.resolveChat(store, input.chat);
    const destination = known?.chatId ?? String(input.chat);
    const safeTitle = (chat: ChatRow) => assertSafeDocumentMetadataAt([{ location: "chat.title", value: chat.title }]);
    if (known) safeTitle(known);
    /* An ordered secret goes to the paired owner's own private chat and
       nowhere else; that check, repeated before the file leaves, stands in
       for the operator's switch. Every other send keeps to the switch. */
    const ownerChat = () => {
      const owner = this.deps.ownerChatId?.() ?? null;
      const current = this.store().chat(destination);
      if (!owner || !/^[1-9]\d{0,19}$/.test(owner) || current?.chatId !== owner || current.type !== "private")
        throw new TelegramBotError("secret_order_chat_refused",
          "an operator-ordered secret goes only to the paired owner's private chat with the bot; this chat is not it");
    };
    if (order) ownerChat();
    else {
      const refusal = known && postRefusal(known);
      if (refusal) throw new TelegramBotError(refusal.code, refusal.reason);
    }
    if (!clientRequestId) throw new TelegramBotError("bad_request", "clientRequestId is required");
    const callerKey = order ? `secret-document:${order.sentBy}` : `document:${input.conversationId ?? "unidentified"}`;
    const attributedTo: TelegramBotAttribution = input.conversationId ? { conversationId: input.conversationId } : { unidentified: true };
    const retired = order ? null : store.retiredDocumentReceipt(input.conversationId, clientRequestId, destination);
    if (retired === "uncertain") throw new TelegramBotError("send_uncertain",
      "An earlier approval under this clientRequestId may already have delivered the document. Check the original destination and keep the same clientRequestId to avoid a duplicate.");
    const claim = retired ? { claimed: false as const, row: retired }
      : store.claimSend(callerKey, clientRequestId, destination, this.deps.now(), undefined, { resumeClonePending: true });
    if (!claim.claimed) {
      if (claim.row.state === "sent") {
        const current = store.chat(claim.row.chatId);
        const audited = order ? store.secretDeliveries().find(row => row.callerKey === callerKey && row.clientRequestId === clientRequestId) : undefined;
        return { chat: current?.alias ?? claim.row.chatId, chatId: claim.row.chatId, messageIds: claim.row.messageIds, sentAt: claim.row.sentAt ?? this.deps.now().toISOString(), attributedTo, parts: claim.row.parts, ...this.receiptFields(claim.row), alreadySent: true,
          ...(order ? { secretDelivery: { secretClass: audited?.secretClass ?? null } } : {}) };
      }
      throw new TelegramBotError("send_uncertain", unsettledPendingText("document send"), { refusals: publicRefusals(claim.row.attempts) });
    }

    let document: ReturnType<typeof loadDocument>;
    let caption: ReturnType<typeof telegramCaption> | null;
    const format = input.format === "html" ? "html" : "plain";
    try {
      document = loadDocument(input.document, this.documentRoots(store).roots, this.deps.documentEnvironment(), order ? "report" : "refuse");
      caption = document.caption === null ? null : checkedFileCaption(document.caption, format, "document.caption");
    } catch (error) {
      const refused = error instanceof TelegramBotError ? error : error instanceof DocumentRefusal
        ? new TelegramBotError(error.code, error.message, error.secretClass ? { secretClass: error.secretClass, line: error.line, location: error.location } : {})
        : new TelegramBotError("document_invalid", "the document could not be checked on the Viewer host");
      if (resumeAuthority(claim).resumeClone) throw resumeLoadRefusal(refused);
      store.failSend(callerKey, clientRequestId, refused.code, []);
      throw refused;
    }

    const { chat, contact }: { chat: ChatRow; contact?: FirstContact } = known ? { chat: known } : await this.firstContactUnder(
      { callerKey, clientRequestId, resuming: resumeAuthority(claim).resumeClone === true }, destination, safeTitle);
    const video = document.file.type === "video/mp4";
    const method = video ? "sendVideo" : "sendDocument";
    const selection = this.selection(chat, callerKey, clientRequestId, video ? "canSendVideos" : "canSendDocuments",
      order ? { ...resumeAuthority(claim), owner: ownerChat } : { contact, ...resumeAuthority(claim) });
    if (order) {
      try {
        ownerChat();
        store.beginSecretDelivery({ callerKey, clientRequestId, orderedBy: "operator", orderVia: order.via, orderQuote: order.quote,
          sentBy: order.sentBy, secretClass: document.contentSecretClass, chatId: chat.chatId, createdAt: this.deps.now().toISOString() });
      } catch (error) {
        const refused = error instanceof TelegramBotError ? error : new TelegramBotError("storage_unsafe", "the secret delivery audit could not be recorded, so nothing was sent");
        store.failSend(callerKey, clientRequestId, refused.code, []);
        throw refused;
      }
    }
    const transport = selection.transport;
    const replyTo = typeof input.replyToMessageId === "number" && Number.isSafeInteger(input.replyToMessageId) && input.replyToMessageId > 0 ? input.replyToMessageId : null;
    const topicId = typeof input.topicId === "number" && Number.isSafeInteger(input.topicId) && input.topicId > 0 ? input.topicId : null;
    const params: Record<string, unknown> = {
      chat_id: Number(chat.chatId),
      ...(video ? { video: document.file, supports_streaming: true } : { document: document.file }),
      ...caption,
      ...(replyTo !== null ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}),
      ...(topicId !== null ? { message_thread_id: topicId } : {}),
      ...(input.silent === true ? { disable_notification: true } : {}),
    };
    let chatId = chat.chatId;
    const publication = this.publicationMetadata(null, "agent", `${callerKey}:${clientRequestId}`, input.conversationId, replyTo);
    let result = await transport.call<TgSent>(method, params);
    if (!result.ok && result.migrateToChatId) {
      store.migrateChat(chatId, result.migrateToChatId);
      chatId = result.migrateToChatId;
      selection.migrate(chatId);
      result = await transport.call<TgSent>(method, { ...params, chat_id: Number(chatId) });
    }
    if (!result.ok) {
      if (result.kind === "timed_out" || result.kind === "network_failed") throw new TelegramBotError("send_uncertain", cloneOutcomeText(result) ?? "Telegram did not confirm the document, so it may already be posted; retry only with the same clientRequestId", { refusals: selection.fields().refusals });
      const error = sendFailure(result, chat.type);
      store.failSend(callerKey, clientRequestId, error.code, []);
      if (order) store.refuseSecretDelivery(callerKey, clientRequestId, error.code);
      throw new TelegramBotError(error.code, error.message, { ...error.extra, refusals: selection.fields().refusals });
    }
    const message = result.result;
    if (!message || typeof message !== "object" || !Number.isSafeInteger(message.message_id) || !Number.isSafeInteger(message.date)) {
      throw new TelegramBotError("send_uncertain", "Telegram returned an incomplete document receipt, so the send may already be posted", { refusals: selection.fields().refusals });
    }
    const sent = [{ messageId: message.message_id, date: message.date, text: caption?.caption ?? null, replyToMessageId: replyTo, topicId, kind: sentMediaKind(message, video ? "video" : "document"), filename: document.filename }];
    await this.publishConfirmed(selection.botId, message, chatId, topicId, (message.caption ?? caption?.caption ?? "") || `[Document: ${document.filename}]`, { ...publication, target: selection.target }, contact);
    const now = this.deps.now();
    if (!order) store.completeSend({ callerKey, clientRequestId, chatId, conversationId: input.conversationId, sent, now });
    else {
      try { store.completeSend({ callerKey, clientRequestId, chatId, conversationId: input.conversationId, sent, now, secretDelivery: true }); }
      catch { throw new TelegramBotError("send_uncertain", "Telegram confirmed the ordered document but its receipt and audit could not be committed; keep the same clientRequestId"); }
    }
    await selection.delivery("sent");
    const current = store.chat(chatId);
    return { chat: current?.alias ?? chatId, chatId, messageIds: [message.message_id], sentAt: now.toISOString(), attributedTo, parts: 1, ...selection.fields(), alreadySent: false,
      ...(order ? { secretDelivery: { secretClass: document.contentSecretClass } } : {}) };
  }
}

/* ---- production wiring --------------------------------------------------- */

const STORE_FILE = "bot.sqlite";

/** The real token file and store. Tests replace the transport, the clock and
    the sleep, and keep the rest. */
export function productionTelegramBotDependencies(): TelegramBotDependencies {
  return {
    clones: productionClonePosting,
    publicationTarget: telegramPublicationTarget,
    publishMessage: (receipt, authorize) => authorize ? publishDurableTelegramMessage(receipt, authorize) : "skipped",
    transportFor: (token) => createBotApiTransport(token),
    openStore: () => {
      const directory = ensureTelegramStateDir(true)!;
      return new TelegramBotStore(path.join(directory, STORE_FILE));
    },
    storeExists: () => {
      const directory = ensureTelegramStateDir(false);
      return directory !== null && fs.existsSync(path.join(directory, STORE_FILE));
    },
    ownerGroupMembership,
    wakeGroupIntake,
    removeStoreFiles: () => {
      const directory = ensureTelegramStateDir(false);
      if (directory === null) return;
      for (const suffix of ["", "-wal", "-shm"]) {
        try { fs.rmSync(path.join(directory, `${STORE_FILE}${suffix}`), { force: true }); } catch { /* best effort */ }
      }
    },
    saveToken: saveBotToken,
    withStoredToken: withStoredBotToken,
    removeToken: removeBotToken,
    saveSendingToken: saveSendingBotToken, withSendingTokens: withSendingBotTokens,
    removeSendingToken: removeSendingBotToken, removeSendingTokens: removeSendingBotTokens,
    now: () => new Date(),
    sleep: (ms, signal) => new Promise<void>((resolve) => {
      if (signal.aborted) return resolve();
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        signal.removeEventListener("abort", done);
        resolve();
      }
      signal.addEventListener("abort", done, { once: true });
    }),
    documentEnvironment: () => ({ home: homeDirectory(), stateDir: stateDir() }),
    ownerChatId: () => {
      const selected = ownerReviewDestination();
      return selected.reason ? null : selected.chatId;
    },
    signInHook: (input) => teamTelegramHook(input),
    reportReplies: productionReportReplyPorts,
    conversationTitle: (conversationId) => {
      const conversation = agentRegistry().conversation(conversationId as Parameters<ReturnType<typeof agentRegistry>["conversation"]>[0]);
      const title = conversation?.generations.at(-1)?.launchProfile.title;
      return typeof title === "string" && title.trim() ? title : null;
    },
  };
}

/* One service per process: route bundles and instrumentation can load
   separate copies of this module (the reportRunner pattern). */
const host = globalThis as typeof globalThis & { __llvTelegramBotService?: TelegramBotService };

export function telegramBotService(): TelegramBotService {
  return host.__llvTelegramBotService ??= new TelegramBotService(productionTelegramBotDependencies());
}

/** Tests only; `null` drops the installed service. */
export function setTelegramBotServiceForTests(service: TelegramBotService | null): void {
  if (service) host.__llvTelegramBotService = service;
  else delete host.__llvTelegramBotService;
}

/** Started by the release that owns traffic and by the operator route. Does
    nothing without a stored token. */
export function ensureTelegramBotPoller(): void {
  telegramBotService().ensurePoller();
}

/** Started by the release that owns traffic only, beside the update poller;
    it reads nothing until the operator switches a group on. */
export function ensureTelegramGroupIntake(): void {
  ensureGroupIntake(productionGroupIntakePorts(() => telegramBotService().existingStore()));
}

function groupIntakeView(state: GroupIntakeState | undefined): NonNullable<TelegramBotChatView["intake"]> {
  const read = Math.max(state?.polledAt ?? 0, state?.sweptAt ?? 0);
  return { enabled: state?.enabled === true, lastReadAt: read ? new Date(read).toISOString() : null, reason: state?.enabled ? state.reason : null };
}
