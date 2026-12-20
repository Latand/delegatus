import { workspaceRoute } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";
import { openLive } from "@/lib/livePrototype/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspaceOpen(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return openLive(request, (await context.params).id);
}

export const GET = workspaceRoute("/api/live-prototypes/[id]/open", workspaceOpen);
export const POST = workspaceRoute("/api/live-prototypes/[id]/open", workspaceOpen);
