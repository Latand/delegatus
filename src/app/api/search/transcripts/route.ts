import { requestWorkspaceScope, workspaceDenied } from "@/lib/team/workspaceRoute";
import { transcriptSearchPage } from "@/lib/search/transcriptSearchPage";
export type { TranscriptSearchRow } from "@/lib/search/transcriptSearchPage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  // Member MCP reads apply their scope in the dispatcher. Direct callers of
  // this installation-wide endpoint require the route's owner authority.
  const permitted = () => {
    const scope = requestWorkspaceScope(request);
    return !scope || scope.owner;
  };
  if (!permitted()) return workspaceDenied();
  const response = await transcriptSearchPage(request);
  return permitted() ? response : workspaceDenied();
}
