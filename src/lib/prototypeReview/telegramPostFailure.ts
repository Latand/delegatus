import { redactMonitorText } from "@/lib/monitor/redact";
import { TelegramBotError } from "@/lib/telegram/bot/errors";

/** Upper bound of the stored and logged cause, in UTF-16 code units. */
export const TELEGRAM_POST_FAILURE_DETAIL_MAX = 240;

/* A Telegram bot token: the numeric bot id, a colon and the secret. */
const BOT_TOKEN = /\b\d{5,}:[A-Za-z0-9_-]{20,}/g;
const URL = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const WINDOWS_PATH = /\b[A-Za-z]:[\\/]\S*/g;
/* What the monitor redactor leaves of a path: `…/<last segment>` or `~/…`. */
const COLLAPSED_PATH = /(?:…\/|~\/)\S*/g;
/* A relative path of two or more segments. */
const RELATIVE_PATH = /(?<![\w.-])\.{0,2}\/?[\w.-]+(?:\/[\w.-]+)+/g;
/* Opaque identifiers and secrets that no pattern above names. */
const LONG_OPAQUE = /[A-Za-z0-9_-]{32,}/g;
/* Chat, user and message ids: Telegram's are long, and group ids are negative. */
const LONG_NUMBER = /-?\d{5,}/g;
/* Quoted text can carry a task title, a chat title or provider prose. */
const QUOTED = /"[^"\n]*"|'[^'\n]*'|«[^»\n]*»|“[^”\n]*”/g;

/** The error's class as a reader can name it. A production build minifies
    class names, so an explicit `name` wins over a short constructor name. */
function errorClass(error: unknown): string {
  if (!(error instanceof Error)) return error === null ? "null" : typeof error;
  const constructorName = error.constructor?.name ?? "";
  if (error.name && error.name !== "Error") return error.name;
  return constructorName.length > 2 ? constructorName : "Error";
}

function scrub(text: string): string {
  return redactMonitorText(text.replace(QUOTED, "\"…\""))
    .replace(BOT_TOKEN, "[token]")
    .replace(URL, "[url]")
    .replace(WINDOWS_PATH, "[path]")
    .replace(COLLAPSED_PATH, "[path]")
    .replace(RELATIVE_PATH, "[path]")
    .replace(LONG_OPAQUE, "[id]")
    .replace(LONG_NUMBER, "[n]")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * The cause of a failed prototype or decision-form Telegram post, safe to keep
 * on the round and to write to the Viewer log: the error class, its code when
 * it carries a short one, and its message with tokens, ids, paths, addresses,
 * URLs and quoted text removed, bounded after scrubbing.
 */
export function telegramPostFailureDetail(error: unknown): string {
  const code = error && typeof error === "object" && typeof (error as { code?: unknown }).code === "string"
    ? (error as { code: string }).code : "";
  const safeCode = /^[A-Za-z0-9_.-]{1,40}$/.test(code) ? code : "";
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const head = `${errorClass(error)}${safeCode ? `[${safeCode}]` : ""}`;
  const body = message ? scrub(message) : "";
  const detail = body ? `${head}: ${body}` : head;
  return detail.length <= TELEGRAM_POST_FAILURE_DETAIL_MAX ? detail : `${detail.slice(0, TELEGRAM_POST_FAILURE_DETAIL_MAX - 1).trimEnd()}…`;
}

/** The receipt's reason code for a thrown error: the bot's own code, which
    every bundle copy of the error class now recognises, else "unavailable". */
export function telegramPostFailureReason(error: unknown): string {
  return error instanceof TelegramBotError ? error.code : "unavailable";
}
