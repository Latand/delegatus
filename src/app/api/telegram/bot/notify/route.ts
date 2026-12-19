import { NextRequest, NextResponse } from "next/server";

import { rejectForeignHost } from "@/lib/sameOrigin";
import {
  ALERT_BODY_MAX_BYTES, ALERT_REQUEST_ID_MAX_CHARS, ALERT_SENDS_PER_WINDOW, ALERT_TEXT_MAX_CHARS, ALERT_WINDOW_MS,
  alertKeyId, alertRouteSettings, bearerValue,
} from "@/lib/telegram/bot/alertRoute";
import { isTelegramBotError, telegramBotFailure } from "@/lib/telegram/bot/http";
import { telegramBotService } from "@/lib/telegram/bot/service";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * Host alerts (`docs/design/telegram-bot-account.md`, "Host alerts"): a host
 * script posts one line of plain text to the one chat `LLV_ALERT_CHAT` names,
 * with a per-host alert key whose SHA-256 digest `LLV_ALERT_KEY_SHA256` lists.
 * The proxy lets exactly this path past the access key and the identity gate;
 * this handler is the whole guard. The key authorizes nothing else, and the
 * Viewer's access key is no key here.
 *
 * Body: `{ text, clientRequestId, chat? }`; other fields (such as `op`) are
 * ignored. The same key and request id never post twice. The answer is the
 * bot service's send receipt with `attributedTo: { alert: <key id> }`.
 */

const PRINTABLE = /^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/;

function refusal(status: number, code: string, error: string, headers?: HeadersInit): NextResponse {
  return NextResponse.json({ error, code }, { status, headers });
}

/** The body up to the bound, or null when it is longer: a stream is never buffered past it. */
async function boundedBody(req: NextRequest): Promise<string | null> {
  const declared = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > ALERT_BODY_MAX_BYTES) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > ALERT_BODY_MAX_BYTES) {
      await reader.cancel().catch(() => {});
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function POST(req: NextRequest) {
  const settings = alertRouteSettings();
  if (!settings) return refusal(404, "not_found", "Not found");
  const foreignHost = rejectForeignHost(req);
  if (foreignHost) return foreignHost;
  // Browsers stamp every request with one of these; a host script sends neither.
  if (req.headers.has("origin") || req.headers.has("sec-fetch-site")) return refusal(403, "forbidden", "forbidden: browser request");

  const keyId = alertKeyId(settings, bearerValue(req.headers.get("authorization")));
  if (!keyId) return refusal(401, "forbidden", "alert key required");

  const raw = await boundedBody(req);
  if (raw === null) return refusal(400, "body_too_large", `the body is longer than ${ALERT_BODY_MAX_BYTES} bytes`);
  let body: unknown;
  try { body = JSON.parse(raw); } catch { return refusal(400, "invalid_json", "Invalid JSON"); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return refusal(400, "bad_request", "the body is not a JSON object");
  const { text, clientRequestId, chat } = body as Record<string, unknown>;
  if (typeof text !== "string" || text.trim() === "") return refusal(400, "text_empty", "text is required");
  if (text.length > ALERT_TEXT_MAX_CHARS) return refusal(400, "text_too_long", `text is at most ${ALERT_TEXT_MAX_CHARS} characters`);
  if (typeof clientRequestId !== "string" || clientRequestId.length > ALERT_REQUEST_ID_MAX_CHARS || !PRINTABLE.test(clientRequestId)) {
    return refusal(400, "bad_request", `clientRequestId is 1 to ${ALERT_REQUEST_ID_MAX_CHARS} printable characters`);
  }
  if (chat !== undefined && chat !== settings.chat) return refusal(403, "chat_not_allowed", "alerts go to the configured alert chat only");

  try {
    const sent = await telegramBotService().sendAlert({
      alertKeyId: keyId, chat: settings.chat, clientRequestId, text,
      limit: ALERT_SENDS_PER_WINDOW, windowMs: ALERT_WINDOW_MS,
    });
    // The send receipt, attributed to the alert key that posted it.
    return NextResponse.json({ ...sent, attributedTo: { alert: keyId } });
  } catch (error) {
    const response = telegramBotFailure(error);
    if (isTelegramBotError(error) && error.code === "rate_limited" && error.extra.retryAfterSeconds !== undefined) {
      response.headers.set("Retry-After", String(error.extra.retryAfterSeconds));
    }
    return response;
  }
}
