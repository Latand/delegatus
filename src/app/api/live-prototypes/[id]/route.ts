import { workspaceRoute } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";
import { liveGET } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspaceGET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return liveGET(request, (await context.params).id);
}

export const GET = workspaceRoute("/api/live-prototypes/[id]", workspaceGET);
