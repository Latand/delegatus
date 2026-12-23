import { RETRYABLE_TELEGRAM_BOT_CODES, type TelegramBotErrorCode } from "@/lib/telegram/bot/contracts";

/** The control ingress's 503: its evidence store could not admit or settle the
    request. It is the Viewer's own code and says nothing about Telegram. */
export const CONTROL_EVIDENCE_UNAVAILABLE = "mcp_evidence_unavailable";

/**
 * Whether a failed Telegram copy of a stored report may be sent again. The
 * report's replay, the MCP receipt that decides whether the replay runs, and
 * the Viewer route that posts all ask here, so no one of them can refuse a row
 * another admits. A re-send always keeps the report's own bot receipt key, so
 * a post that did reach the bot answers from its receipt. `send_uncertain` and
 * `send_partial` never qualify: a second public post is worse than a missing one.
 */
export function isRetryableReportSend(code: unknown): boolean {
  return code === CONTROL_EVIDENCE_UNAVAILABLE
    || typeof code === "string" && RETRYABLE_TELEGRAM_BOT_CODES.has(code as TelegramBotErrorCode);
}
