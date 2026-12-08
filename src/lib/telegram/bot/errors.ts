import { RETRYABLE_TELEGRAM_BOT_CODES, type TelegramBotErrorCode, type TelegramBotRefusal } from "./contracts";
import type { BotCallResult } from "./transport";
import type { ChatRow } from "./store";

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
    // Subclasses keep ordinary prototype checks; only the base class is shared.
    if (this !== TelegramBotError) return Function.prototype[Symbol.hasInstance].call(this, value);
    return typeof value === "object" && value !== null
      && (value as { [TELEGRAM_BOT_ERROR_BRAND]?: unknown })[TELEGRAM_BOT_ERROR_BRAND] === true;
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

/** Telegram's refusal of a send, as one of our codes. */
export function sendFailure(result: Extract<BotCallResult, { ok: false }>, chat: ChatRow): TelegramBotError {
  if (result.classified) return new TelegramBotError(result.classified.code,
    result.classified.code === "rate_limited" ? `Celestia is rate-limiting sends; retry after ${result.retryAfterSeconds ?? 1} s`
      : result.classified.code === "send_uncertain" ? "Celestia could not confirm the send; keep the same send key to avoid a duplicate"
        : result.description ?? `Celestia refused the clone send to ${chat.alias ?? chat.chatId} (${result.classified.code})`,
    result.retryAfterSeconds === null ? {} : { retryAfterSeconds: result.retryAfterSeconds });
  // Keep the cause ahead of titles and advice in bounded bridge diagnostics.
  const detail = result.description ? `Telegram: ${result.description}; ` : "";
  if (result.kind === "unreachable") return new TelegramBotError("network_failed", "Telegram could not be reached, so nothing was sent");
  /* A connection that failed after it opened may have carried the post. */
  if (result.kind === "network_failed") return new TelegramBotError("network_failed", "the connection to Telegram failed; the message may or may not have been posted");
  if (result.kind === "timed_out") return new TelegramBotError("timed_out", "Telegram did not answer in time; the message may or may not have been posted");
  if (result.status === 429) {
    return new TelegramBotError("rate_limited", `${detail}Telegram is rate-limiting this bot; retry after ${result.retryAfterSeconds ?? 1} s`, { retryAfterSeconds: result.retryAfterSeconds ?? 1 });
  }
  if (result.status === 401 || result.status === 404) return new TelegramBotError("token_rejected", `${detail}Telegram rejected the bot token; the operator must paste a new one in the Telegram panel`);
  if (result.status === 403) {
    return new TelegramBotError("forbidden", `${detail}Telegram refused the post to ${chat.title}: the bot was blocked or removed, lacks the right to post, or the user never wrote to it`);
  }
  if (result.status === 400 && /CHANNEL_PRIVATE|can't access the chat|cannot access the chat/i.test(result.description ?? "")) {
    return new TelegramBotError("bot_not_in_chat", `${detail}the bot cannot access this chat`);
  }
  if (result.status === 400 && /chat not found/i.test(result.description ?? "")) return new TelegramBotError("bot_not_in_chat", `${detail}the bot cannot see this chat`);
  if (result.status === 400 && /not enough rights|have no rights|CHAT_WRITE_FORBIDDEN|CHAT_SEND_.*_FORBIDDEN|TOPIC_CLOSED/i.test(result.description ?? "")) return new TelegramBotError("not_enough_rights", `${detail}the bot may not post here`);
  if (result.status === 400 && /parse entities|can't parse|unsupported start tag|unexpected end tag/i.test(result.description ?? "")) {
    return new TelegramBotError("format_invalid", `${detail}Telegram could not parse the HTML formatting`);
  }
  if (result.status !== null && result.status >= 500) return new TelegramBotError("telegram_failed", `${detail}Telegram failed to handle the request`);
  return new TelegramBotError("bad_request", `${detail}Telegram refused the message`);
}
