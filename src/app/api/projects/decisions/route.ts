import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import type { NextRequest } from "next/server";
import { decisionsAcrossGET, decisionsGET, decisionsPOST } from "@/lib/prototypeReview/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** A project's open decisions (docs/design/operator-decision-forms.md): `?project=`, and `&review=` for one round's record.
    `?scope=all` reads every project the caller's workspace reaches (docs/design/legatus/build-plan.md, slice 4). */
async function workspaceGET(request: NextRequest) {
  if (request.nextUrl.searchParams.get("scope") === "all") {
    let scope: ReturnType<typeof requestWorkspaceScope>;
    try { scope = requestWorkspaceScope(request); } catch { return workspaceDenied(); }
    const limited = scope && !scope.owner ? scope : null;
    return decisionsAcrossGET(request, (project) => !limited || limited.access(project) !== "none");
  }
  return decisionsGET(request,request.nextUrl.searchParams.get("project") ?? "",undefined,request.nextUrl.searchParams.get("review"));
}
async function workspacePOST(request: NextRequest) { return decisionsPOST(request); }

/* A collection read: `scope=all` names no project, and each row is filtered by the caller's reach. */
export const GET = workspaceRoute("/api/projects/decisions", workspaceGET, true);

export const POST = workspaceRoute("/api/projects/decisions", workspacePOST);
