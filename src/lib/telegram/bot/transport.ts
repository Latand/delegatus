import path from "node:path";

import { statePath } from "@/lib/configDir";

import { atomicSecretWrite, readSafeJson, removeSafeFile } from "../sessionStore";

import { validBotToken } from "./contracts";
import { scrubTelegramDiagnostic } from "./diagnostics";

/**
 * The one module that holds the bot token
 * (`docs/design/telegram-bot-account.md`, Decision 2).
 *
 * The Bot API puts the token in the request PATH, so a fetch rejection, a
 * `Response.url` or a logged request would carry it. Everything past this file
 * receives a {@link BotTransport} whose only member is `call`: the token sits in
 * that function's closure, so `JSON.stringify` and `util.inspect` of a
 * transport show nothing, every fetch failure comes back as a code, and a
 * description Telegram sends is passed through with the token cut out of it.
 */

/** Why a call did not produce a result. `http` is Telegram's own refusal and
    carries its status; the other three never reached an answer. `unreachable`
    is the one that proves nothing left the machine (the connection was
    refused or the name did not resolve); after `network_failed` or
    `timed_out` the request may have reached Telegram. */
export type BotCallFailureKind = "http" | "unreachable" | "network_failed" | "timed_out";

/* Errors raised before a connection exists, so before any byte of the request
   was written. Anything else may have happened after the request left. */
const NOT_SENT_CODES = new Set(["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]);

export type BotCallResult<T = unknown> =
  | { ok: true; result: T }
  | {
    ok: false;
    kind: BotCallFailureKind;
    /** Telegram's `error_code` (HTTP status) when it answered. */
    status: number | null;
    /** Telegram's description, token-scrubbed and bounded. */
    description: string | null;
    retryAfterSeconds: number | null;
    migrateToChatId: string | null;
    /** A trusted transport's fixed classification; never read from the wire.
        `reason` selects a fixed explanation of a clone relay outcome. */
    classified?: { code: import("./contracts").TelegramBotErrorCode; fallback: boolean; reason?: CloneOutcomeReason };
    /** Items acknowledged before a later part made the overall request uncertain. */
    confirmedMessages?: unknown[];
  };

/** Why a clone relay send ended without a receipt, as a fixed vocabulary. */
export type CloneOutcomeReason = "key_pending" | "key_uncertain" | "key_taken" | "front_end_too_large";

export interface BotTransport {
  call<T = unknown>(method: string, params: Record<string, unknown>, options?: { signal?: AbortSignal; timeoutMs?: number; partIndex?: number }): Promise<BotCallResult<T>>;
}

type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

const API_ORIGIN = "https://api.telegram.org";
const DEFAULT_TIMEOUT_MS = 20_000;

/** Replaces every occurrence of the token — and its secret half alone — with
    `[token]`, then bounds the text. Telegram's descriptions do not echo the
    token today; this guards a future change on their side. */
export function scrubTokenText(value: string, token: string): string {
  const tail = token.slice(token.indexOf(":") + 1);
  let scrubbed = value.split(token).join("[token]");
  if (tail.length >= 8) scrubbed = scrubbed.split(tail).join("[token]");
  return scrubTelegramDiagnostic(scrubbed);
}

function failure(kind: BotCallFailureKind, status: number | null = null, description: string | null = null, parameters?: unknown): BotCallResult<never> {
  const params = parameters && typeof parameters === "object" ? parameters as { retry_after?: unknown; migrate_to_chat_id?: unknown } : {};
  const retryAfter = typeof params.retry_after === "number" && Number.isFinite(params.retry_after) ? Math.max(0, Math.ceil(params.retry_after)) : null;
  const migrate = typeof params.migrate_to_chat_id === "number" && Number.isSafeInteger(params.migrate_to_chat_id)
    ? String(params.migrate_to_chat_id)
    : null;
  return { ok: false, kind, status, description, retryAfterSeconds: retryAfter, migrateToChatId: migrate };
}

/**
 * The production transport. `fetchImpl` is the test seam; nothing else about
 * the token is reachable from the returned object.
 */
export function createBotApiTransport(token: string, fetchImpl: FetchLike = (input, init) => fetch(input, init)): BotTransport {
  if (!validBotToken(token)) throw new Error("bot token has an invalid shape");
  const call = async <T,>(method: string, params: Record<string, unknown>, options: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<BotCallResult<T>> => {
    if (!/^[A-Za-z]{1,64}$/.test(method)) return failure("http", 400, "invalid method name");
    const controller = new AbortController();
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    const onAbort = () => controller.abort();
    options.signal?.addEventListener("abort", onAbort, { once: true });
    if (options.signal?.aborted) controller.abort();
    let response: Response;
    let body: unknown;
    let bodyUnreadable = false;
    try {
      /* The URL is built here and goes nowhere else: not into an error, a
         log line, or a returned value. */
      const multipart = Object.values(params).some((value) => value instanceof Blob);
      const form = multipart ? new FormData() : null;
      if (form) for (const [key, value] of Object.entries(params)) {
        /* A File (a document) keeps its own name; a photo is named for its field. */
        if (value instanceof File) form.append(key, value, value.name);
        else if (value instanceof Blob) form.append(key, value, `${key}.${value.type === "image/png" ? "png" : value.type === "image/webp" ? "webp" : "jpg"}`);
        else form.append(key, typeof value === "string" ? value : JSON.stringify(value));
      }
      response = await fetchImpl(`${API_ORIGIN}/bot${token}/${method}`, {
        method: "POST",
        ...(form ? {} : { headers: { "content-type": "application/json" } }),
        body: form ?? JSON.stringify(params),
        redirect: "error",
        signal: controller.signal,
      });
      try {
        body = await response.json();
      } catch {
        bodyUnreadable = true;
      }
    } catch (error) {
      /* Whatever was thrown may quote the request URL. It is dropped whole;
         only its code is read. */
      if (timedOut) return failure("timed_out");
      const code = (error as { code?: unknown } | null)?.code;
      return failure(typeof code === "string" && NOT_SENT_CODES.has(code) ? "unreachable" : "network_failed");
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
    }
    if (bodyUnreadable) return failure("network_failed");
    const envelope = body && typeof body === "object" ? body as { ok?: unknown; result?: unknown; error_code?: unknown; description?: unknown; parameters?: unknown } : null;
    if (envelope?.ok === true && Object.hasOwn(envelope, "result")) return { ok: true, result: envelope.result as T };
    /* Only Telegram's explicit negative envelope confirms that a send was
       rejected. An unreadable body or a malformed success response may follow
       a post that Telegram completed, so callers must keep the claim pending. */
    if (envelope?.ok !== false) return failure("network_failed");
    const status = typeof envelope?.error_code === "number" ? envelope.error_code : response.status;
    const description = typeof envelope?.description === "string" ? scrubTokenText(envelope.description, token) : null;
    return failure("http", status, description, envelope?.parameters);
  };
  return Object.freeze({ call });
}

/* ------------------------------------------------------------------------ */
/* The token file: `<state>/telegram/bot-token.json`, 0600 in the fenced 0700
   directory the personal connector already owns. The `bot-` prefix keeps the
   two accounts' files disjoint. */

const TOKEN_FILE = "bot-token.json";

export function telegramBotTokenPath(): string {
  return path.join(statePath("telegram"), TOKEN_FILE);
}

type StoredBotTokenFile = { version: 1; botId: string; token: string; savedAt: string };

export function saveBotToken(token: string, botId: string, now: Date = new Date()): void {
  if (!validBotToken(token)) throw new Error("bot token has an invalid shape");
  const stored: StoredBotTokenFile = { version: 1, botId, token, savedAt: now.toISOString() };
  atomicSecretWrite(telegramBotTokenPath(), JSON.stringify(stored));
}

/**
 * Reads the stored token and hands it ONLY to `use`, which builds whatever
 * needs it (a transport). The token itself is never returned.
 */
export function withStoredBotToken<T>(consume: (token: string, botId: string) => T): T | null {
  const parsed = readSafeJson(telegramBotTokenPath(), true);
  if (!parsed || typeof parsed !== "object") return null;
  const row = parsed as Partial<StoredBotTokenFile>;
  if (row.version !== 1 || !validBotToken(row.token) || typeof row.botId !== "string") return null;
  return consume(row.token, row.botId);
}

export function storedBotId(): string | null {
  return withStoredBotToken((_token, botId) => botId);
}

export function removeBotToken(): void {
  removeSafeFile(telegramBotTokenPath());
}

const SENDING_TOKEN_FILE = "bot-tokens.json";
const sendingTokenPath = () => path.join(statePath("telegram"), SENDING_TOKEN_FILE);
type SendingToken = { botId: string; token: string; savedAt: string };
function sendingTokens(): SendingToken[] {
  const parsed = readSafeJson(sendingTokenPath(), true) as { version?: number; bots?: SendingToken[] } | null;
  if (!parsed) return [];
  if (parsed.version !== 1 || !Array.isArray(parsed.bots) || parsed.bots.length > 8
    || parsed.bots.some(b => !validBotToken(b.token) || b.token.split(":")[0] !== b.botId))
    throw new Error("invalid sending bot token file");
  return parsed.bots;
}
/** Mutations run under the bot database's outboundState write admission. */
export function saveSendingBotToken(token: string, botId: string, now: Date): void {
  if (!validBotToken(token) || token.split(":")[0] !== botId) throw new Error("invalid sending bot token");
  const bots = sendingTokens().filter(b => b.botId !== botId);
  if (bots.length >= 8) throw new Error("too many sending bots");
  bots.push({ botId, token, savedAt: now.toISOString() });
  atomicSecretWrite(sendingTokenPath(), JSON.stringify({ version: 1, bots }));
}
export function withSendingBotTokens<T>(consume: (token: string, botId: string) => T): T[] {
  return sendingTokens().map(b => consume(b.token, b.botId));
}
export function removeSendingBotToken(botId: string): void {
  const bots = sendingTokens().filter(b => b.botId !== botId);
  if (bots.length) atomicSecretWrite(sendingTokenPath(), JSON.stringify({ version: 1, bots }));
  else removeSafeFile(sendingTokenPath());
}
export function removeSendingBotTokens(): void { removeSafeFile(sendingTokenPath()); }
