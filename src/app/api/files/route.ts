import { after, NextResponse } from "next/server";
import { workspaceRoute, requestWorkspaceScope } from "@/lib/team/workspaceRoute";
import { memberFiles } from "./memberFiles";
import { HEAD as operatorHEAD } from "./operatorProjection";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = workspaceRoute("/api/files", (request: Request) => memberFiles(request, after), true);
export const HEAD = workspaceRoute("/api/files", (request: Request) => {
  const scope = requestWorkspaceScope(request);
  return !scope || scope.owner ? operatorHEAD(request) : new NextResponse(null, { headers: { "cache-control": "private, no-store" } });
}, true);
