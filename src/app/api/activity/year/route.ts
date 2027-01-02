import { NextRequest, NextResponse } from "next/server";
import { INTERNAL_SERVICE_HEADER } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { activityOperation } from "@/lib/activity/operation";
import { readYear } from "@/lib/activity/year";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { isHumanActor, teamActor } from "@/lib/team/actor";
import { requireOwner } from "@/lib/team/http";
import { teamMode } from "@/lib/team/sessions";
import { requestWorkspaceScope } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function viewer(req: NextRequest) {
  // An unverifiable machine claim must not fall through to a solo operator.
  if (req.headers.has(INTERNAL_SERVICE_HEADER) || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return null;
  const actor = teamActor(req);
  if (!isHumanActor(actor)) return null;
  const scope = requestWorkspaceScope(req);
  if (scope && !scope.owner) return null;
  if (teamMode() === "solo") return actor.kind === "operator" ? "solo" : null;
  const owner = requireOwner(req);
  return owner instanceof NextResponse ? null : owner.live.session.id;
}

export function GET(req: NextRequest) {
  return activityOperation("activity.year.read", async () => {
    const reply = (status: number, body: unknown = null) =>
      NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
    try {
      if (rejectCrossOrigin(req)) return reply(403);
      const before = viewer(req);
      if (!before) return reply(403);
      if (req.nextUrl.searchParams.size) return reply(400);
      const year = await readYear(req.signal);
      return viewer(req) === before ? reply(200, year) : reply(403);
    } catch {
      return reply(503);
    }
  });
}
