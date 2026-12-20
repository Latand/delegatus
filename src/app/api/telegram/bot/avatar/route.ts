import { NextRequest, NextResponse } from "next/server";

import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { chatAvatarCache, type ChatAvatarAnswer } from "@/lib/telegram/bot/chatAvatars";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/**
 * GET ?chat=<alias or id>: a known chat's Telegram photo for the report-group
 * picker, read through the bot on this server and cached on disk
 * (`src/lib/telegram/bot/chatAvatars.ts`). The browser never sees the token
 * or Telegram's file URL. Every answer other than 200 is the placeholder
 * signal: 404 with `x-delegatus-avatar: placeholder` and the reason, which the
 * picker draws as the chat's first letter.
 */
export async function GET(req: NextRequest) {
  const rejected = rejectCrossOrigin(req);
  if (rejected) return rejected;
  const chat = req.nextUrl.searchParams.get("chat") ?? "";
  let answer: ChatAvatarAnswer;
  try {
    answer = await (await chatAvatarCache()).read(chat, req.signal);
  } catch {
    answer = { kind: "placeholder", reason: "failed", maxAgeSeconds: 0 };
  }
  const cacheControl = (seconds: number) => (seconds > 0 ? `private, max-age=${seconds}` : "no-store");
  if (answer.kind === "placeholder") {
    return NextResponse.json({ avatar: "placeholder", reason: answer.reason }, {
      status: 404,
      headers: { "cache-control": cacheControl(answer.maxAgeSeconds), "x-delegatus-avatar": "placeholder" },
    });
  }
  const etag = `"${answer.etag}"`;
  const headers = {
    "cache-control": cacheControl(answer.maxAgeSeconds),
    etag,
    "x-content-type-options": "nosniff",
    "x-delegatus-avatar": "photo",
  };
  if (req.headers.get("if-none-match")?.split(",").some((tag) => tag.trim() === etag)) return new NextResponse(null, { status: 304, headers });
  return new NextResponse(new Uint8Array(answer.bytes), {
    status: 200,
    headers: { ...headers, "content-type": answer.contentType, "content-length": String(answer.bytes.byteLength) },
  });
}
