import { NextRequest, NextResponse } from "next/server";

import { agentRegistry } from "@/lib/agent/registry";
import { seatUnconfirmedMessages } from "@/lib/monitor/seatRecoveryAlarmRead";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { projectTitle } from "@/lib/displayNames";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { requestWorkspaceScope, workspaceRoute } from "@/lib/team/workspaceRoute";

/* The review behind a seat's recovery alarm: the messages its count of
   «no delivery confirmation» is kept from, for the installation's owner, who
   is the only reader the alarm itself is drawn for. The answer names the
   seat it was read for and is empty of anything a stale alarm or another
   conversation would claim. A read: it sends, settles and retries nothing. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspaceGET(req: NextRequest) {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  if (requestWorkspaceScope(req)?.owner === false) return NextResponse.json({ error: "only the owner reviews a seat's messages" }, { status: 403 });
  const requested = req.nextUrl.searchParams.get("project")?.trim() ?? "";
  if (!requested) return NextResponse.json({ error: "project is required" }, { status: 400 });
  const project = isLegatusProject(requested) ? requested : canonicalProject(requested);
  const active = orchestratorSeatFor(project).active;
  const view = active?.conversationId ? seatUnconfirmedMessages({
    project, state: peekSeatTickState(project), seat: active, registry: agentRegistry(),
    projectName: projectTitle(project) ?? project, now: Date.now(),
  }) : null;
  /* No standing alarm for the designated seat: nothing to review, and nothing disclosed. */
  if (!view) return NextResponse.json({ error: "no unconfirmed messages are recorded for this seat" }, { status: 404, headers: { "cache-control": "private, no-store" } });
  return NextResponse.json(view, { headers: { "cache-control": "private, no-store" } });
}

export const GET = workspaceRoute("/api/orchestrator/seat/unconfirmed", workspaceGET);
