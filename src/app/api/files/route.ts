import { timedFiles, type FilesTiming } from "@/lib/filesTiming";
import { NextResponse } from "next/server";
import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { createWorkspaceFilesResponder, filesAuthorityFor } from "@/lib/team/workspaceFilesResponse";
import { FILES_AUTHORITY_HEADER } from "@/lib/filesAuthority";
import { after } from "next/server";
import { GET as filesResponse } from "./operatorProjection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
import { HEAD as operatorHEAD } from "./operatorProjection";

const scopedFilesResponse = createWorkspaceFilesResponder(filesResponse, requestWorkspaceScope);

async function memberFiles(request: Request, timing?: FilesTiming): Promise<Response> {
  const scope = requestWorkspaceScope(request, () => { if (timing) timing.caller = "agent"; });
  if (timing && !timing.caller) timing.caller = scope && !scope.owner ? "member" : "owner";
  const response = await (!scope || scope.owner ? filesResponse(request, after, timing) : scopedFilesResponse(request, scope, after, timing));
  /* The scope this request was served under, so the browser keeps the body for
     that member only, whoever its views still name. */
  if (response.status === 200 || response.status === 304) response.headers.set(FILES_AUTHORITY_HEADER, filesAuthorityFor(scope));
  return response;
}

export const GET = timedFiles(workspaceRoute("/api/files", memberFiles, true));
export const HEAD = workspaceRoute("/api/files", (request: Request) => {
  const scope = requestWorkspaceScope(request);
  return !scope || scope.owner ? operatorHEAD(request) : new NextResponse(null, { headers: { "cache-control": "private, no-store" } });
}, true);
