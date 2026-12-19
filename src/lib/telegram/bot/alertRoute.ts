import crypto from "node:crypto";

/**
 * The alert route (`POST /api/telegram/bot/notify`): a host script posts one
 * line of plain text to one chat with a key that can do nothing else
 * (`docs/design/telegram-bot-account.md`, "Host alerts").
 *
 * Two settings, read from the environment the Viewer starts with (each also
 * under its `DELEGATUS_` name, which wins):
 * - `LLV_ALERT_CHAT`: the alias (or id) of the only chat alerts may go to. The
 *   chat must also be allowlisted for posting in the Telegram panel.
 * - `LLV_ALERT_KEY_SHA256`: comma-separated hex SHA-256 digests of the alert
 *   keys, one per sending host. The Viewer never holds a key in plain text.
 *
 * Without both, the route answers 404 and the proxy treats its path like
 * every other path.
 */

export const ALERT_ROUTE_PATH = "/api/telegram/bot/notify";
/** New sends one key may make per rolling window, counted from the bot store. */
export const ALERT_SENDS_PER_WINDOW = 20;
export const ALERT_WINDOW_MS = 60 * 60 * 1000;
export const ALERT_BODY_MAX_BYTES = 16 * 1024;
/** One Telegram message with room to spare; a longer text is refused. */
export const ALERT_TEXT_MAX_CHARS = 3500;
export const ALERT_REQUEST_ID_MAX_CHARS = 128;

export type AlertRouteSettings = { chat: string; digests: readonly Buffer[] };

const DIGEST = /^[0-9a-f]{64}$/;

/** null when the route is off: no chat, or no well-formed digest. Malformed
    digest entries are dropped; they can never match a key. */
export function alertRouteSettings(env: NodeJS.ProcessEnv = process.env): AlertRouteSettings | null {
  const chat = (env.DELEGATUS_ALERT_CHAT ?? env.LLV_ALERT_CHAT)?.trim();
  const digests = (env.DELEGATUS_ALERT_KEY_SHA256 ?? env.LLV_ALERT_KEY_SHA256 ?? "").split(",")
    .map(entry => entry.trim().toLowerCase())
    .filter(entry => DIGEST.test(entry))
    .map(entry => Buffer.from(entry, "hex"));
  if (!chat || digests.length === 0) return null;
  return { chat, digests };
}

/** The bearer value of an `Authorization` header, or null. */
export function bearerValue(header: string | null): string | null {
  const value = header?.match(/^Bearer\s+(.+)$/i)?.[1];
  return value ? value : null;
}

/**
 * The id the store and the chat's send rows know a key by (the first eight
 * hex characters of its digest) when the presented key's digest is one of
 * the configured ones; else null. Every configured digest is compared in
 * constant time, so the answer's timing says nothing about which one is near.
 */
export function alertKeyId(settings: AlertRouteSettings, presented: string | null): string | null {
  if (!presented) return null;
  const digest = crypto.createHash("sha256").update(presented, "utf8").digest();
  let matched = false;
  for (const configured of settings.digests) {
    if (crypto.timingSafeEqual(configured, digest)) matched = true;
  }
  return matched ? digest.toString("hex").slice(0, 8) : null;
}

type RouteRequest = { method: string; headers: Headers; nextUrl: { pathname: string } };

/**
 * Whether the proxy lets this request past the access key and the identity
 * gate to the route's own guard: a POST to exactly the route's path, on an
 * install that configured the route, that is not a server action.
 */
export function isAlertRouteRequest(request: RouteRequest, env: NodeJS.ProcessEnv = process.env): boolean {
  return request.method === "POST" && request.nextUrl.pathname === ALERT_ROUTE_PATH
    && !request.headers.has("next-action") && alertRouteSettings(env) !== null;
}
