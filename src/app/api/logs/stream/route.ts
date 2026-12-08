import { memberTranscriptProject } from "@/lib/team/workspaceAccess";
import { workspaceRoute, requestWorkspaceScope, workspaceConversationResolver } from "@/lib/team/workspaceRoute";
import { NextRequest } from "next/server";

import { feedPathAllowed } from "@/lib/externalRelay/feedAccess";
import { createLogTailEventStream, parseLogStreamSubs } from "@/lib/logTailStream";
import { sessionBoundStream } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function memberGET(req: NextRequest): Promise<Response> {
  const subs = parseLogStreamSubs(req.nextUrl.searchParams.get("subs"));
  const initial = requestWorkspaceScope(req);
  const resolve = await workspaceConversationResolver();
  const feedAllowed = feedPathAllowed(req);
  const readable = (scope: NonNullable<typeof initial>, path: string) => {
    const project = resolve(path);
    return scope.owner || memberTranscriptProject(project) && scope.access(project) !== "none";
  };
  const allowed = (path: string) => feedAllowed(path) && (!initial || readable(initial, path));
  const authorizeBatch = () => {
    const scope = initial ? requestWorkspaceScope(req) : null;
    return (path: string) => !initial || Boolean(scope && readable(scope, path));
  };
  const stream = sessionBoundStream(req, req.signal, (signal) => createLogTailEventStream(subs, signal, allowed, authorizeBatch));
  return new Response(stream, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
    },
  });
}

export const GET = workspaceRoute("/api/logs/stream", memberGET);
