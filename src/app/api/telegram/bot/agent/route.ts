import { NextRequest, NextResponse } from "next/server";

import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { telegramBotFailure } from "@/lib/telegram/bot/http";
import { telegramBotService } from "@/lib/telegram/bot/service";
import { readSecretOrder } from "@/lib/telegram/bot/secretOrder";
import { parseTelegramChatReference } from "@/lib/telegram/chatReference";
import { BridgeReportTelegramAdmissionRefusal, sendBridgeReportTelegram } from "@/lib/bridge/reportTelegram";
import { stateLockDeferral } from "@/lib/state/lockWait";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * The agents' surface for the Telegram bot account, called by the Viewer
 * MCP tools (`docs/design/telegram-bot-account.md`, Decision 6).
 *
 * GET `?op=chats[&includeInactive=1]`, `?op=messages&chat=…` and
 * `?op=reactions&chat=…` read. POST `{op:"set_reaction", …}` sets one reaction. POST
 * `{op:"send", …}`, `{op:"send_media", …}`, `{op:"send_document", …}` or
 * `{op:"send_rich_markdown", …}` posts. The sender is resolved here from the forwarded
 * conversation capability, never from an argument, so the attribution a post
 * carries is the caller's own. A stored bridge report recovers its original
 * receipt after checking the current seat and destination. No answer carries
 * the token or the bot id.
 *
 * `send_document` with `operatorOrder` is the one path for a secret the
 * operator ordered: the sender must be the operator or a current seat
 * (`secretOrder.ts`), the service sends it only to the paired owner's private
 * chat and records an audit row without the value. Without that field the
 * secret scan refuses exactly as before.
 */

export async function GET(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  const params = new URL(req.url).searchParams;
  const service = telegramBotService();
  try {
    switch (params.get("op")) {
      case "chats":
        await service.discoverCloneChats();
        return NextResponse.json(service.listChats({ includeInactive: params.get("includeInactive") === "1" }));
      case "messages":
        return NextResponse.json(service.readMessages({
          chat: params.get("chat") ?? "",
          limit: params.get("limit") ?? undefined,
          cursor: params.get("cursor") ?? undefined,
          since: params.get("since") ?? undefined,
          maxChars: params.get("maxChars") ?? undefined,
        }));
      case "reactions":
        return NextResponse.json(await service.readReactions(params.get("chat")));
      default:
        return NextResponse.json({ error: "Unknown Telegram bot read", code: "invalid_action" }, { status: 400 });
    }
  } catch (error) {
    return telegramBotFailure(error);
  }
}

export async function POST(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  let body: Record<string, unknown>;
  try { body = await req.json() as Record<string, unknown>; } catch { return NextResponse.json({ error: "Invalid JSON", code: "invalid_json" }, { status: 400 }); }
  if (!body || (body.op !== "send" && body.op !== "send_media" && body.op !== "send_document" && body.op !== "send_rich_markdown" && body.op !== "set_reaction")) {
    return NextResponse.json({ error: "Unknown Telegram bot action", code: "invalid_action" }, { status: 400 });
  }
  try {
    if (body.op === "send" && Object.hasOwn(body, "reportId")) {
      try {
        return NextResponse.json(await sendBridgeReportTelegram(body.reportId, callerConversationId(req), body.clientRequestId));
      } catch (error) {
        if (error instanceof BridgeReportTelegramAdmissionRefusal) {
          return NextResponse.json({ error: error.message, code: error.code, retryable: false, reportSendDeferred: true }, { status: 403 });
        }
        if (stateLockDeferral(error)) {
          return NextResponse.json({ error: "Telegram report delivery admission is busy", code: "telegram_failed", retryable: true, reportSendDeferred: true }, { status: 503 });
        }
        throw error;
      }
    }
    const service = telegramBotService();
    if (body.op === "set_reaction") {
      return NextResponse.json(await service.setReaction({ chat: body.chat, messageId: body.messageId, reaction: body.reaction }));
    }
    const operatorOrder = body.op === "send_document" && Object.hasOwn(body, "operatorOrder")
      ? readSecretOrder(req, body.operatorOrder) : undefined;
    const parsed = parseTelegramChatReference(body.chat);
    const known = parsed && service.listChats().chats.find((chat) => chat.postAllowed && (
      chat.chatId === parsed.chat || chat.chat === parsed.chat || chat.alias === parsed.chat
      || (parsed.chat.startsWith("@") && chat.username?.toLowerCase() === parsed.chat.slice(1).toLowerCase())
    ));
    const send = body.op === "send_media" ? service.sendMedia.bind(service)
      : body.op === "send_document" ? service.sendDocument.bind(service)
        : body.op === "send_rich_markdown" ? service.sendRichMarkdown.bind(service)
          : service.send.bind(service);
    return NextResponse.json(await send({
      conversationId: callerConversationId(req),
      clientRequestId: body.clientRequestId,
      chat: known?.alias ?? known?.chat ?? body.chat,
      text: body.text,
      images: body.images,
      markdown: body.markdown,
      media: body.media,
      document: body.document,
      format: body.format,
      replyToMessageId: body.replyToMessageId,
      topicId: body.topicId ?? (known?.isForum ? parsed?.topicId : undefined),
      silent: body.silent,
      ...(operatorOrder ? { operatorOrder } : {}),
    }));
  } catch (error) {
    return telegramBotFailure(error);
  }
}
