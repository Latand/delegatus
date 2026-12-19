import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";

import { visibleDoneItems } from "@/lib/done/media";
import { productionDoneWorld } from "@/lib/done/world";

import { doneAcknowledgeHandler, doneReadHandler } from "./handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const read = doneReadHandler({ world: productionDoneWorld, now: Date.now, deferProjection: true });
const acknowledge = doneAcknowledgeHandler({ now: Date.now });

async function workspaceGET(request: NextRequest): Promise<Response> {
  const scope = requestWorkspaceScope(request);
  const response = await read();
  if (!scope || scope.owner || !response.ok) return response;
  const body = await response.json();
  return Response.json({ ...body, items: await visibleDoneItems(request, scope.memberId, body.items) }, { headers: { "cache-control": "private, no-store" } });
}

async function workspacePOST(request: NextRequest): Promise<Response> {
  const scope = requestWorkspaceScope(request);
  const response = await acknowledge(request);
  if (!scope || scope.owner || !response.ok) return response;
  const body = await response.json();
  return Response.json({ ...body, changed: await visibleDoneItems(request, scope.memberId, body.changed) }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/attention/done", workspaceGET, true);

export const POST = workspaceRoute("/api/attention/done", workspacePOST);
