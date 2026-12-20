import { handleObserverMcpRequest, observerMethodNotAllowed } from "@/lib/mcp/observer/http";
import { oauthPreflight } from "@/lib/oauth/config";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The read-only observer MCP endpoint (`src/lib/mcp/observer/http.ts`). */
export function POST(request: Request): Promise<Response> {
  return handleObserverMcpRequest(request);
}

export function GET(): Response {
  return observerMethodNotAllowed();
}

export function DELETE(): Response {
  return observerMethodNotAllowed();
}

export function OPTIONS(): Response {
  return oauthPreflight();
}
