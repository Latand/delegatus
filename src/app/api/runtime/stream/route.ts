import { visibleSessions, workspaceCursor, workspaceSequence } from "@/lib/team/workspaceProjection";
import { workspaceRoute, requestWorkspaceScope, workspaceConversationResolver } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";

import { runtimeHostClient } from "@/lib/runtime/client";
import { runtimeEventsEnabled, RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { runtimeCursor, runtimeEventStream } from "@/lib/runtime/sse";
import { sessionBoundStream } from "@/lib/team";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function memberGET(request: NextRequest): Promise<Response> {
  /* Same plane-absent code the snapshot route sends: a deployment with no
     runtime plane is a durable fact, not a reconnectable outage. */
  if (!runtimeEventsEnabled()) return Response.json({ error: "runtime events are disabled", code: RUNTIME_PLANE_ABSENT }, { status: 503 });
  const client = runtimeHostClient();
  if (!client) return Response.json({ error: "runtime host socket is unavailable", code: RUNTIME_PLANE_ABSENT }, { status: 503 });
  const url = new URL(request.url);
  const header = request.headers.get("last-event-id");
  let after: number;
  try {
    after = runtimeCursor(url.searchParams.get("after"), header);
  } catch (error) {
    return Response.json({ error: error instanceof Error ? error.message : "runtime cursor is invalid" }, { status: 400 });
  }
  const initial = requestWorkspaceScope(request);
  const resolve = await workspaceConversationResolver();
  const member = initial && !initial.owner;
  const projects = member ? JSON.stringify(initial.projectFilter.allowed) : null;
  const current = () => {
    const scope = requestWorkspaceScope(request);
    return scope && initial && scope.memberId === initial.memberId && scope.owner === initial.owner
      && (!member || JSON.stringify(scope.projectFilter.allowed) === projects) ? scope : null;
  };
  return new Response(sessionBoundStream(request, request.signal, signal => {
    const locate = async (after: number) => {
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(10_000)]);
      if (!client.workspaceHeads) return null;
      const heads = await client.workspaceHeads(deadline);
      const scope = current();
      if (!scope) return null;
      const visible = visibleSessions(scope, heads.sessions, resolve);
      if (workspaceCursor(scope, visible) !== url.searchParams.get("workspace")) return null;
      return workspaceSequence(visible) === after ? heads.snapshotSeq : null;
    };
    return runtimeEventStream(client, after, signal, initial ? () => {
      const scope = current();
      if (!scope) return null;
      return event => scope.owner || (event.scope.type === "session" && scope.access(resolve(event.scope.id)) !== "none");
    } : undefined, member ? locate : undefined);
  }), {
    headers: {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      "x-accel-buffering": "no",
      "x-content-type-options": "nosniff",
    },
  });
}

export const GET = workspaceRoute("/api/runtime/stream", memberGET, true);
