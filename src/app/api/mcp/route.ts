import type { NextRequest } from "next/server";

import { handleMcpHttpRequest, mcpHttpMethodNotAllowed } from "@/lib/mcp/http";
import { closingMcpConnection } from "@/lib/mcp/httpResponse";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The Viewer MCP tool surface over Streamable HTTP (`src/lib/mcp/http.ts`).
    Every answer ends its connection (`closingMcpConnection`). */
export async function POST(request: NextRequest): Promise<Response> {
  return closingMcpConnection(await handleMcpHttpRequest(request));
}

export function GET(): Response {
  return closingMcpConnection(mcpHttpMethodNotAllowed());
}

export function DELETE(): Response {
  return closingMcpConnection(mcpHttpMethodNotAllowed());
}
