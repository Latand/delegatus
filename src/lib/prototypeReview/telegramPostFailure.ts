import type { OwnerDestinationReason } from "@/lib/externalRelay/ownerDestination";
import { isTelegramBotErrorCode, TELEGRAM_BOT_ERROR_TEXT } from "@/lib/telegram/bot/contracts";
import { TelegramBotError } from "@/lib/telegram/bot/errors";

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
