import { scrubTelegramDiagnostic } from "./diagnostics";

/**
 * Public contracts for the Telegram bot account
 * (`docs/design/telegram-bot-account.md`).
 *
 * Everything in this file may cross the browser boundary or reach an agent
 * through the Viewer MCP, so nothing here can carry the bot token, the bot's
 * numeric id or a Telegram user id. The token lives only in the owner-only
 * receiving and sending token files, and in their transports' closures.
 */

/** How the update poller is doing, in one word. Every value has a sentence in
    {@link RECEIVING_NOTES} and a `telegram.bot.receiving.*` string. */
export type TelegramBotReceiving =
  | "polling"
  | "webhook_elsewhere"
  | "another_reader"
  | "token_rejected"
  | "network_error"
  | "stopped";

export const TELEGRAM_BOT_RECEIVING: readonly TelegramBotReceiving[] = [
  "polling", "webhook_elsewhere", "another_reader", "token_rejected", "network_error", "stopped",
];

export type TelegramChatType = "private" | "group" | "supergroup" | "channel";

/** What the bot's own membership in a chat is, as Telegram last reported it.
    `null` is a chat the bot has only seen a message from and not yet asked. */
export type TelegramBotMemberStatus = "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";

/** Refusals and failures the bot surfaces. The operator route, the agent route
    and the MCP tools share this one vocabulary. */
export const TELEGRAM_BOT_ERROR_TEXT = Object.freeze({
  invalid_token: "The bot token is invalid",
  not_a_bot: "The credential does not identify a bot",
  bot_already_connected: "A bot is already connected",
  bot_not_connected: "No eligible Telegram bot is connected",
  token_rejected: "Telegram rejected the bot token",
  chat_unknown: "The chat could not be found",
  chat_reference_invalid: "The chat reference is invalid",
  chat_not_allowed: "Posting to the chat is not allowed",
  bot_not_in_chat: "The bot cannot access the chat",
  clone_files_unsupported: "The clone cannot send files",
  alias_invalid: "The chat alias is invalid",
  alias_taken: "The chat alias is already in use",
  text_empty: "The message is empty",
  text_too_long: "The message exceeds the text limit",
  photo_invalid: "The photo is invalid",
  document_invalid: "The document is invalid",
  document_outside_roots: "The document is outside the allowed folders",
  document_forbidden_path: "The document path is forbidden",
  document_type: "The document type is unsupported",
  document_too_large: "The document exceeds the size limit",
  "document_secret": "The document contains private material",
  document_roots_invalid: "The allowed document folders are invalid",
  format_invalid: "Telegram could not parse the message formatting",
  reaction_invalid: "The reaction is invalid",
  reaction_not_allowed: "The reaction is not allowed",
  reaction_limit_reached: "The reaction limit was reached",
  reaction_paid_unsupported: "Bots cannot set paid reactions",
  reaction_uncertain: "Telegram did not confirm the reaction",
  not_enough_rights: "The bot lacks permission to post",
  forbidden: "Telegram refused permission to post",
  rate_limited: "Telegram is rate-limiting this send",
  send_uncertain: "Telegram did not confirm the send",
  send_partial: "Telegram confirmed only part of the send",
  bad_request: "Telegram refused the message",
  network_failed: "The connection to Telegram failed",
  timed_out: "Telegram did not answer in time",
  telegram_failed: "Telegram failed to handle the request",
  storage_unsafe: "The Telegram store is unsafe",
  intake_not_owner_group: "The paired owner is not a member of that group",
  intake_unavailable: "Owner group history is unavailable",
  secret_order_refused: "Only the operator or a current seat may send an operator-ordered secret",
  secret_order_chat_refused: "An operator-ordered secret goes only to the paired owner's private chat",
});

export type TelegramBotErrorCode = keyof typeof TELEGRAM_BOT_ERROR_TEXT;

export function isTelegramBotErrorCode(value: unknown): value is TelegramBotErrorCode {
  return typeof value === "string" && Object.hasOwn(TELEGRAM_BOT_ERROR_TEXT, value);
}

/** The codes a caller may retry under a NEW clientRequestId. Everything else
    either needs the operator or would post twice. */
export const RETRYABLE_TELEGRAM_BOT_CODES: ReadonlySet<TelegramBotErrorCode> = new Set<TelegramBotErrorCode>([
  "rate_limited", "network_failed", "timed_out", "telegram_failed",
]);

/** Bot API tokens are `<numeric bot id>:<secret>`. Checked before any network
    call, so a pasted typo never leaves the machine. */
const BOT_TOKEN = /^\d{5,20}:[A-Za-z0-9_-]{30,64}$/;

export function validBotToken(value: unknown): value is string {
  return typeof value === "string" && BOT_TOKEN.test(value);
}

/** The public half of a token: the part before the colon. */
export function botIdFromToken(token: string): string {
  return token.slice(0, token.indexOf(":"));
}

/** How agents name a chat. Lowercase so two spellings can never be two chats,
    and never digits alone: a chat is also named by its numeric id, and an alias
    that looked like one would capture another chat's id. */
const CHAT_ALIAS = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function validChatAlias(value: unknown): value is string {
  return typeof value === "string" && CHAT_ALIAS.test(value) && !/^\d+$/.test(value);
}

/** A suggestion built from the chat's title (`Team Reports!` → `team-reports`). */
export function suggestChatAlias(title: string): string {
  const slug = title.normalize("NFKD").toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return validChatAlias(slug) ? slug : "";
}

/** Chat ids are 64-bit and may be negative; kept as decimal strings. */
export function validTelegramChatId(value: unknown): string | null {
  if (typeof value === "number") return Number.isSafeInteger(value) && value !== 0 ? String(value) : null;
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return /^-?[1-9]\d{0,19}$/.test(trimmed) ? trimmed : null;
}

/** The three limits the design states, sent in every tool answer and shown in
    the panel. Each rests on Telegram's own documentation; see the design's
    "Limits surfaced honestly". */
export const TELEGRAM_BOT_LIMITS: readonly string[] = [
  "A bot sees only messages sent after it joined a chat. Telegram holds undelivered updates for at most 24 hours, and Delegatus keeps what it received since the bot was connected.",
  "In groups, a bot with privacy mode on sees only commands, replies and messages meant for it. It sees everything when it is an admin, or when privacy mode is turned off in @BotFather and the bot is then re-added to the group. Bots never see messages from other bots.",
  "A bot cannot start a chat with a user who never wrote to it.",
];

export const RECEIVING_NOTES: Record<TelegramBotReceiving, string> = {
  polling: "Receiving messages.",
  webhook_elsewhere: "This bot delivers its updates to a webhook set by another program, so Telegram replies cannot reach Delegatus here.",
  another_reader: "Another program is reading this bot's updates with the same token. Stop it, or give Delegatus its own bot.",
  token_rejected: "Telegram rejected the token. Paste a new one from @BotFather in the Telegram panel.",
  network_error: "Telegram cannot be reached right now; Delegatus keeps retrying.",
  stopped: "Not receiving: the bot is not connected in this Viewer.",
};

export type TelegramPostingBot = {
  name: string;
  username: string | null;
  receiving: boolean;
  tokenState: "ok" | "rejected";
};
export type TelegramBotRefusal = {
  bot: Pick<TelegramPostingBot, "name" | "username">;
  clone?: true;
  code: TelegramBotErrorCode;
  reason: string;
  /** Retry delay stays typed metadata and is never interpolated into reason. */
  retryAfterSeconds?: number;
  source: "send" | "check";
  at: string;
};
/** Bound and project a refusal crossing the Viewer HTTP/MCP boundary. */
export function readTelegramBotRefusals(value: unknown): TelegramBotRefusal[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 10).flatMap((row: unknown) => {
    if (!row || typeof row !== "object") return [];
    const r = row as Partial<TelegramBotRefusal>;
    if (!r.bot || typeof r.bot.name !== "string" || !(r.bot.username === null || typeof r.bot.username === "string")
      || (typeof r.bot.username === "string" && !/^[A-Za-z][A-Za-z0-9_]{3,31}$/.test(r.bot.username))
      || typeof r.code !== "string" || !/^[a-z_]{1,40}$/.test(r.code) || typeof r.reason !== "string"
      || (r.source !== "send" && r.source !== "check") || typeof r.at !== "string" || r.at.length > 64 || !Number.isFinite(Date.parse(r.at))) return [];
    return [{ bot: { name: scrubTelegramDiagnostic(r.bot.name).slice(0, 128), username: r.bot.username?.slice(0, 32) ?? null },
      ...(r.clone === true ? { clone: true as const } : {}), code: r.code, reason: scrubTelegramDiagnostic(r.reason),
      ...(Number.isSafeInteger(r.retryAfterSeconds) && (r.retryAfterSeconds as number) >= 0 ? { retryAfterSeconds: r.retryAfterSeconds } : {}), source: r.source, at: r.at }];
  });
}

export type TelegramChatBot = Pick<TelegramPostingBot, "name" | "username"> & {
  /** A paired relay's clone rather than a connected bot: no token of it is stored here. */
  clone?: { relay: string };
  assigned: boolean;
  member: boolean | null;
  status: TelegramBotMemberStatus | null;
  canPost: boolean | null;
  canSendPhotos: boolean | null;
  canSendDocuments: boolean | null;
  canManageTopics: boolean | null;
  reason: string | null;
  checkedAt: string | null;
};
export type TelegramLastDelivery = {
  at: string;
  state: "sent" | "refused" | "uncertain";
  bot?: Pick<TelegramPostingBot, "name" | "username">;
  refusals: TelegramBotRefusal[];
};

/** One chat as the operator panel sees it. */
export type TelegramBotChatView = {
  chatId: string;
  bots?: TelegramChatBot[];
  assignedBot?: string | null;
  lastDelivery?: TelegramLastDelivery | null;
  title: string;
  type: TelegramChatType;
  username: string | null;
  /** Null until a bot has established whether this chat uses topics. */
  isForum: boolean | null;
  member: boolean;
  alias: string | null;
  /** The operator's switch, as stored. */
  postAllowed: boolean;
  /** Whether a post would actually be accepted: switch on, alias set, bot a member. */
  postable: boolean;
  seesAllMessages: boolean;
  /** Needs the bot re-added before a privacy change reaches this group. */
  readdToApply: boolean;
  lastMessageAt: string | null;
  lastPostAt: string | null;
  lastPostBy: { conversationId: string; title: string | null } | { unidentified: true } | null;
  storedMessages: number;
  /** The projects whose operator chose this chat for their orchestrator
      reports, by their name in report headers; `refused` when agents may not
      post in it now, so those reports reach the log only. Absent when none. */
  reports?: { name: string; refused?: true }[];
  /** Groups only: whether what a paired clone sees here is stored, when it
      was last read and the last refusal's reason code. */
  intake?: { enabled: boolean; lastReadAt: string | null; reason: string | null };
};

export type TelegramBotIdentity = {
  name: string;
  username: string | null;
  canReadAllGroupMessages: boolean;
  canJoinGroups: boolean;
};

/** The operator surface's whole payload. No token, no bot id. */
export type TelegramBotStatusPayload = {
  connected: boolean;
  bots?: TelegramPostingBot[];
  bot: TelegramBotIdentity | null;
  receiving: TelegramBotReceiving;
  lastUpdateAt: string | null;
  lastCheckedAt: string | null;
  chats: TelegramBotChatView[];
  /** Where `telegram_bot_send_document` may read files from; `custom` is
      false while the operator has set none and the default applies. Absent
      while no bot is connected. */
  documents?: { roots: string[]; custom: boolean };
  /** Identity is kept in the private team record; only readiness crosses here. */
  reportReplies?: "ready" | "operator_unlinked" | "receiving_unavailable";
  limits: readonly string[];
};

export const DISCONNECTED_BOT_STATUS: TelegramBotStatusPayload = {
  connected: false,
  bot: null,
  receiving: "stopped",
  lastUpdateAt: null,
  lastCheckedAt: null,
  chats: [],
  limits: TELEGRAM_BOT_LIMITS,
};

/** The external relay request whose answer the relay service posted into the
    chat on this installation's behalf (`src/lib/telegram/bot/relayAnswers.ts`). */
export type TelegramRelayAnswerSender = { kind: "relay_answerer"; relayId: string; targetId: string; requestId: string };
export type TelegramBotAttribution = { conversationId: string; relayAnswer?: TelegramRelayAnswerSender }
  | { unidentified: true; relayAnswer?: TelegramRelayAnswerSender };

/** One chat as an agent sees it (`telegram_bot_chats`). */
export type TelegramBotAgentChat = {
  bots?: TelegramChatBot[];
  lastDelivery?: TelegramLastDelivery | null;
  /** The value the other tools accept: the alias when set, else the chat id. */
  chat: string;
  chatId: string;
  username: string | null;
  alias: string | null;
  title: string;
  type: TelegramChatType;
  /** Null until a bot has established whether this chat uses topics. */
  isForum: boolean | null;
  member: boolean;
  postAllowed: boolean;
  postRefusal: string | null;
  seesAllMessages: boolean;
  visibilityNote: string;
  lastMessageAt: string | null;
  storedMessages: number;
};

export type TelegramBotChatsAnswer = {
  bots?: TelegramPostingBot[];
  bot: {
    connected: boolean;
    name: string | null;
    username: string | null;
    receiving: TelegramBotReceiving;
    receivingNote: string | null;
    lastUpdateAt: string | null;
  };
  chats: TelegramBotAgentChat[];
  truncated?: number;
  note?: string;
  limits: readonly string[];
};

export type TelegramBotMessageView = {
  /** Null for a relay answer the service posted without returning its
      Telegram message id; `sentBy.relayAnswer` names that answer instead. */
  messageId: number | null;
  date: string;
  editedAt: string | null;
  direction: "in" | "out";
  from: { name: string; username: string | null } | null;
  kind: string;
  text: string | null;
  truncated: boolean;
  replyToMessageId: number | null;
  topicId: number | null;
  sentBy: TelegramBotAttribution | null;
  /** The name a document the bot posted was shown under. */
  filename?: string;
};

export type TelegramBotMessagesAnswer = {
  chat: {
    chat: string;
    chatId: string;
    alias: string | null;
    title: string;
    type: TelegramChatType;
    seesAllMessages: boolean;
    visibilityNote: string;
  };
  messages: TelegramBotMessageView[];
  nextCursor: string | null;
  hasMore: boolean;
  storedSince: string | null;
  limits: readonly string[];
};

export type TelegramBotSendAnswer = {
  sentBy?: Pick<TelegramPostingBot, "name" | "username">;
  refusals?: TelegramBotRefusal[];
  chat: string;
  chatId: string;
  messageIds: number[];
  sentAt: string;
  attributedTo: TelegramBotAttribution;
  parts: number;
  /** True when this clientRequestId had already posted: nothing was sent again. */
  alreadySent: boolean;
  /** Present on an operator-ordered secret delivery: the class the content
      scan found (null when it found none). The value itself is never echoed. */
  secretDelivery?: { secretClass: string | null };
};

export type TelegramBotMediaInput = { path: string; caption: string };

/** What `telegram_bot_send_document` may post: the lowercase extensions it
    accepts, its size bound (Telegram allows 50 MB, this keeps a margin) and
    Telegram's caption limit. */
export const DOCUMENT_EXTENSIONS = [".md", ".markdown", ".txt", ".log", ".json", ".csv", ".pdf", ".png", ".jpg", ".jpeg", ".html", ".xlsx", ".docx", ".pptx", ".mp4"] as const;
export const DOCUMENT_MAX_BYTES = 20 * 1024 * 1024;
export const DOCUMENT_CAPTION_MAX_CHARS = 1024;
export const DOCUMENT_ROOTS_MAX = 16;

/** Bounds the tools clamp to. */
export const BOT_MESSAGES_LIMIT = { min: 1, max: 100, fallback: 20 } as const;
export const BOT_MESSAGES_MAX_CHARS = { min: 1, max: 4000, fallback: 1000 } as const;
export const BOT_TEXT_PART_CHARS = 4096;
export const BOT_TEXT_MAX_PARTS = 4;
export const BOT_CHATS_CAP = 200;
