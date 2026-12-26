import type { OwnerDestinationReason } from "@/lib/externalRelay/ownerDestination";
import { isTelegramBotErrorCode, TELEGRAM_BOT_ERROR_TEXT } from "@/lib/telegram/bot/contracts";
import type { PrototypeTelegramPost } from "./types";

// Configuration refusals cannot improve on resend and do not wake the seat.
const destinationConfigurationReasons = {
  no_relay: true, paused: true, no_target: true, not_configured: true, invalid_owner: true,
} satisfies Record<OwnerDestinationReason, true>;

export function isTelegramDestinationConfigurationReason(reason: string | undefined): boolean {
  return Object.hasOwn(destinationConfigurationReasons, reason ?? "");
}

export function telegramPostFailureDetail(reason: unknown): string {
  return isTelegramBotErrorCode(reason)
    ? `TelegramBotError[${reason}]: ${TELEGRAM_BOT_ERROR_TEXT[reason]}`
    : "UnknownError[unavailable]: Telegram post failed unexpectedly";
}

/** Old installations stored arbitrary provider prose in reasonDetail. Keep
    the receipt's delivery identity and credit while projecting only a fixed,
    code-derived diagnostic to readers and retries. The retry's own copy of
    the message subject stays in the stored receipt. */
export function safeTelegramPost(post: PrototypeTelegramPost | undefined): PrototypeTelegramPost | undefined {
  if (!post) return undefined;
  const reason = isTelegramBotErrorCode(post.reason) || isTelegramDestinationConfigurationReason(post.reason)
    || post.reason === "destination_unavailable" ? post.reason : post.reason ? "unavailable" : undefined;
  const safe: PrototypeTelegramPost = {
    ...post,
    ...(post.reason ? { reason: reason! } : {}),
    ...(post.reasonDetail ? { reasonDetail: telegramPostFailureDetail(reason) } : {}),
  };
  delete safe.subject;
  return safe;
}
