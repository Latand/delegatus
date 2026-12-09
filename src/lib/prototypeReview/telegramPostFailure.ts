import type { OwnerDestinationReason } from "@/lib/externalRelay/ownerDestination";
import { isTelegramBotErrorCode, TELEGRAM_BOT_ERROR_TEXT } from "@/lib/telegram/bot/contracts";
import { TelegramBotError } from "@/lib/telegram/bot/errors";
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

/** The receipt keeps a validated code across bundles. Arbitrary thrown values
    supply neither strings nor property getters to the diagnostic. */
export function telegramPostFailureReason(error: unknown): string {
  return error instanceof TelegramBotError ? error.code : "unavailable";
}

/** Old installations stored arbitrary provider prose in reasonDetail. Keep
    the receipt's delivery identity and credit while projecting only a fixed,
    code-derived diagnostic to readers and retries. */
export function safeTelegramPost(post: PrototypeTelegramPost | undefined): PrototypeTelegramPost | undefined {
  if (!post) return undefined;
  const reason = isTelegramBotErrorCode(post.reason) || isTelegramDestinationConfigurationReason(post.reason)
    || post.reason === "destination_unavailable" ? post.reason : post.reason ? "unavailable" : undefined;
  return {
    ...post,
    ...(post.reason ? { reason: reason! } : {}),
    ...(post.reasonDetail ? { reasonDetail: telegramPostFailureDetail(reason) } : {}),
  };
}
