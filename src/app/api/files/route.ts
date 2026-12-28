import { timedFiles, type FilesTiming } from "@/lib/filesTiming";
import { NextResponse } from "next/server";
import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { createWorkspaceFilesResponder, filesAuthorityFor } from "@/lib/team/workspaceFilesResponse";
import { OVERVIEW } from "@/lib/client/projectNameCache";
import { FILES_AUTHORITY_HEADER } from "@/lib/filesAuthority";
import { after } from "next/server";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { GET as filesResponse, operatorPhoneCards } from "./operatorProjection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
import { HEAD as operatorHEAD } from "./operatorProjection";

const scopedFilesResponse = createWorkspaceFilesResponder(filesResponse, requestWorkspaceScope);

async function memberFiles(request: Request, timing?: FilesTiming): Promise<Response> {
  const scope = requestWorkspaceScope(request);
  const params = new URL(request.url).searchParams;
  if (params.get("view") === "phone-cards") {
    // The worker holds the operator's global summary. Never hand this path
    // to the scoped responder, including on an authority change mid-read.
    const empty = () => new Response(null, { status: 204, headers: { "cache-control": "private, no-store" } });
    if (request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || (scope && !scope.owner)) return empty();
    const authority = filesAuthorityFor(scope);
    const project = params.get("project") ?? "";
    const workspace = params.get("workspace");
    // Only the verified directory supplies membership. An empty workspace
    // stays empty and an unknown selection cannot widen to All.
    const projects = project === OVERVIEW && workspace ? scope?.workspaces.find(row => row.id === workspace)?.projects : undefined;
    if (project === OVERVIEW && workspace && !projects) return empty();
    const body = await operatorPhoneCards(project, params.get("status") ?? "", params.get("lang") === "uk" ? "uk" : "en", projects);
    const current = requestWorkspaceScope(request);
    if (!body || filesAuthorityFor(current) !== authority || (current && !current.owner)) return empty();
    return new Response(body, { headers: { [FILES_AUTHORITY_HEADER]: authority, "content-type": "application/json", "cache-control": "private, no-store" } });
  }
  const response = await (!scope || scope.owner ? filesResponse(request, after, timing) : scopedFilesResponse(request, scope, after, timing));
  /* The scope this request was served under, so the browser keeps the body for
     that member only, whoever its views still name. */
  if (response.status === 200 || response.status === 304) response.headers.set(FILES_AUTHORITY_HEADER, filesAuthorityFor(scope));
  return response;
}

export const GET = timedFiles(workspaceRoute("/api/files", memberFiles, true, (caller, timing) => {
  if (timing) timing.caller = caller;
}));
export const HEAD = workspaceRoute("/api/files", (request: Request) => {
  const scope = requestWorkspaceScope(request);
  return !scope || scope.owner ? operatorHEAD(request) : new NextResponse(null, { headers: { "cache-control": "private, no-store" } });
}, true);
