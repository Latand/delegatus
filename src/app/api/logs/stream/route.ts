import { transcriptAuthority, workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest } from "next/server";

import { feedPathAllowed } from "@/lib/externalRelay/feedAccess";
import { createLogTailEventStream, parseLogStreamSubs } from "@/lib/logTailStream";
import { sessionBoundStream } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function memberGET(req: NextRequest): Promise<Response> {
  const subs = parseLogStreamSubs(req.nextUrl.searchParams.get("subs"));
  const { authorizeBatch, verifyFile } = await transcriptAuthority(req, subs.map(sub => sub.path));
  const readable = authorizeBatch();
  const feedAllowed = feedPathAllowed(req);
  const allowed = (path: string) => feedAllowed(path) && readable(path);
  const stream = sessionBoundStream(req, req.signal, (signal) => createLogTailEventStream(subs, signal, allowed, authorizeBatch, verifyFile));
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

export const GET = workspaceRoute("/api/logs/stream", memberGET);
