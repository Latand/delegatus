import { NextRequest, NextResponse } from "next/server";

import { requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { keysOwnerRequest } from "@/lib/keys/access";
import { legatusScreenRead } from "@/lib/orchestrator/legatusScreen";
import { executeLegatusSeatRequest } from "@/lib/orchestrator/seatCommand";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { accessKeyWithheld, isHumanActor, refuseAnonymous, teamActor } from "@/lib/team";
import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import os from "node:os";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/* The Legatus screen (docs/design/legatus/build-plan.md, slice 4): GET reads
   the Legatus seat and every orchestrator seat the caller may see, on this
   machine and on linked ones; POST is «Start Legatus», the explicit start
   slice 2 left to this screen. Starting designates the seat only: whether
   Legatus may answer forms is the installation's own switch, off by default. */

function scopeOf(request: NextRequest): { allows: (project: string) => boolean; owner: boolean } | null {
  let scope: ReturnType<typeof requestWorkspaceScope>;
  try { scope = requestWorkspaceScope(request); } catch { return null; }
  const limited = scope && !scope.owner ? scope : null;
  return { allows: (project) => !limited || limited.access(project) !== "none", owner: !limited };
}

async function workspaceGET(request: NextRequest) {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  const reach = scopeOf(request);
  if (!reach) return workspaceDenied();
  try {
    return NextResponse.json(legatusScreenRead(reach.allows, reach.owner, undefined, keysOwnerRequest(request), request.nextUrl.searchParams.get("taskAfter") ?? ""), { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    console.warn(`[legatus] screen read failed: ${error instanceof Error ? error.message : String(error)}`);
    return NextResponse.json({ error: "the Legatus read is unavailable" }, { status: 503 });
  }
}

async function workspacePOST(request: NextRequest) {
  const rejected = rejectCrossOrigin(request);
  if (rejected) return rejected;
  const ownerCurrent = () => requireOperatorAuthority(request).ok && isHumanActor(teamActor(request)) && !accessKeyWithheld(request);
  if (!ownerCurrent()) return NextResponse.json({ error: "only the owner starts Legatus", admission: "refused" }, { status: 403 });
  let body: Record<string, unknown>;
  try { body = await request.json() as Record<string, unknown>; }
  catch { return NextResponse.json({ error: "invalid JSON", admission: "refused" }, { status: 400 }); }
  /* Only the idempotency key crosses: the role preset chooses the runtime, and
     the mandate is Legatus's own. Legatus belongs to no project folder, so it
     runs in the operator's home. */
  const result = await executeLegatusSeatRequest({ clientRequestId: body.clientRequestId, cwd: os.homedir() }, ownerCurrent);
  return NextResponse.json(result.body, { status: result.status });
}

/* Collection reads: neither names a project, and the read filters each card by the caller's reach. */
export const GET = workspaceRoute("/api/legatus", workspaceGET, true);

export const POST = workspaceRoute("/api/legatus", workspacePOST, true);
