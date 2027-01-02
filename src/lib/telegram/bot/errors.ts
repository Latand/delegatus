import { types } from "node:util";
import { isTelegramBotErrorCode, RETRYABLE_TELEGRAM_BOT_CODES, TELEGRAM_BOT_ERROR_TEXT, type TelegramBotErrorCode, type TelegramBotRefusal, type TelegramChatType } from "./contracts";
import { personRefusal } from "./postingRule";
import type { BotCallResult, CloneOutcomeReason } from "./transport";

/* The production build compiles this module more than once: the
   instrumentation bundle (which creates the shared bot service on globalThis
   and starts its poller) and the route bundles each carry their own copy of
   this class. A route that catches an error thrown by the shared service
   therefore holds an instance of the other copy, and a plain prototype check
   recorded every such refusal as "unavailable" and dropped its code. The brand
   is a global symbol, so every copy recognises every other copy's errors. */
const TELEGRAM_BOT_ERROR_BRAND = Symbol.for("delegatus.telegram.bot.error");

export class TelegramBotError extends Error {
  static [Symbol.hasInstance](value: unknown): boolean {
    if (!types.isNativeError(value)) return false;
    // Subclasses still require their own prototype as well as a valid brand.
    if (this !== TelegramBotError && !Function.prototype[Symbol.hasInstance].call(this, value)) return false;
    return Object.getOwnPropertyDescriptor(value, TELEGRAM_BOT_ERROR_BRAND)?.value === true
      && isTelegramBotErrorCode(Object.getOwnPropertyDescriptor(value, "code")?.value);
  }

  constructor(
    readonly code: TelegramBotErrorCode,
    message: string,
    readonly extra: { retryAfterSeconds?: number; sentMessageIds?: number[]; secretClass?: string; line?: number; location?: string; refusals?: TelegramBotRefusal[] } = {},
  ) {
    super(message);
    this.name = "TelegramBotError";
    Object.defineProperty(this, TELEGRAM_BOT_ERROR_BRAND, { value: true });
  }

  get retryable(): boolean {
    return RETRYABLE_TELEGRAM_BOT_CODES.has(this.code);
  }
}

// These exact descriptions originate in cloneTransport's local checks. Only
// a trusted classification with the matching code can select this fixed text.
const LOCAL_CLONE_FAILURE_TEXT: Partial<Record<TelegramBotErrorCode, string>> = Object.freeze({
  document_too_large: "The multipart upload exceeds the clone relay's request size limit.",
  photo_invalid: "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read.",
});

/** Fixed explanations for clone relay outcomes, each with the advice that
    can make progress from that state. A retry under the same key is offered
    only where the relay can still settle it. */
const CLONE_OUTCOME_TEXT: Record<CloneOutcomeReason, string> = Object.freeze({
  key_pending: "Celestia still has the earlier send under this clientRequestId in flight; retry with the same clientRequestId in a minute",
  key_uncertain: "Celestia could not learn whether Telegram posted the send under this clientRequestId and keeps that key uncertain for 24 hours. Check the chat; if the post is not there, send it again under a new clientRequestId",
  key_taken: "Celestia holds this clientRequestId for different content (the file, caption or text changed since the first attempt), so the first attempt may already be posted. Check the chat; send changed content under a new clientRequestId",
  front_end_too_large: "The clone relay's front end refused the upload as too large (HTTP 413) before Celestia received it, so nothing was posted. Send a smaller file",
});

/** The fixed reason a trusted clone classification carries, if any. */
export function cloneOutcomeText(result: BotCallResult): string | null {
  const reason = !result.ok ? result.classified?.reason : undefined;
  return reason ? CLONE_OUTCOME_TEXT[reason] : null;
}

/** Classify the provider response and expose only controlled messages. In a
    private chat, a person who never opened the bot or blocked it is named as
    such: that refusal has one cure, and it is theirs. */
export function sendFailure(result: Extract<BotCallResult, { ok: false }>, chatType?: TelegramChatType): TelegramBotError {
  if (result.classified) {
    const { code } = result.classified;
    const seconds = result.retryAfterSeconds;
    const localMessage = LOCAL_CLONE_FAILURE_TEXT[code];
    const message = cloneOutcomeText(result)
      ?? (localMessage && result.description === localMessage ? localMessage
      : code === "rate_limited" ? `Celestia is rate-limiting sends; retry after ${seconds ?? 1} s`
      : code === "send_uncertain" ? "Celestia could not confirm the send; keep the same send key to avoid a duplicate"
        : TELEGRAM_BOT_ERROR_TEXT[code]);
    return new TelegramBotError(code, message, seconds === null ? {} : { retryAfterSeconds: seconds });
  }
  if (result.kind === "unreachable") return new TelegramBotError("network_failed", "Telegram could not be reached, so nothing was sent");
  if (result.kind === "network_failed") return new TelegramBotError("network_failed", "The connection to Telegram failed. The post may have reached Telegram");
  if (result.kind === "timed_out") return new TelegramBotError("timed_out", "Telegram did not answer in time. The post may have reached Telegram");
  if (result.status === 429) {
    const seconds = result.retryAfterSeconds ?? 1;
    return new TelegramBotError("rate_limited", `Telegram is rate-limiting this bot; retry after ${seconds} s`, { retryAfterSeconds: seconds });
  }
  if (result.status === 401 || result.status === 404) return new TelegramBotError("token_rejected", "Telegram rejected the bot token. Replace it in the Telegram panel");
  const person = chatType === "private" ? personRefusal(result.status, result.description) : null;
  if (person) return new TelegramBotError(result.status === 403 ? "forbidden" : "bot_not_in_chat", person);
  if (result.status === 403) return new TelegramBotError("forbidden", "Telegram refused the post: the bot was blocked or removed, lacks the right to post, or the user never wrote to it");
  if (result.status === 400 && /CHANNEL_PRIVATE|can't access the chat|cannot access the chat|chat not found/i.test(result.description ?? "")) {
    return new TelegramBotError("bot_not_in_chat", TELEGRAM_BOT_ERROR_TEXT.bot_not_in_chat);
  }
  if (result.status === 400 && /not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|CHAT_SEND_.*_FORBIDDEN|TOPIC_CLOSED/i.test(result.description ?? "")) {
    return new TelegramBotError("not_enough_rights", TELEGRAM_BOT_ERROR_TEXT.not_enough_rights);
  }
  if (result.status === 400 && /parse entities|can't parse|unsupported start tag|unexpected end tag/i.test(result.description ?? "")) {
    return new TelegramBotError("format_invalid", TELEGRAM_BOT_ERROR_TEXT.format_invalid);
  }
  if (result.status !== null && result.status >= 500) return new TelegramBotError("telegram_failed", TELEGRAM_BOT_ERROR_TEXT.telegram_failed);
  return new TelegramBotError("bad_request", TELEGRAM_BOT_ERROR_TEXT.bad_request);
}
