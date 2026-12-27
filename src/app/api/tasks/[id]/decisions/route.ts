import { NextRequest, NextResponse } from "next/server";
import { readTaskDecisions } from "@/lib/decisions/taskDecisions";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { loadTasksByIds } from "@/lib/tasks/store";
import { assertWorkspaceReadProject, workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspaceGET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  const { id } = await context.params;
  const task = loadTasksByIds(new Set([id]))[0];
  if (!task) return NextResponse.json({ error: "task not found" }, { status: 404 });
  assertWorkspaceReadProject(request, task.project);
  return NextResponse.json({ decisions: readTaskDecisions(task) }, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/tasks/[id]/decisions", workspaceGET);
