import { workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { readOpenCodeSession, readSession } from "@/lib/session/reader";
import { readAgentSessionTarget } from "@/lib/agent/registry";
import { claudeProjectRootFor, codexSessionRootFor, pathAllowed } from "@/lib/scanner/roots";
import { openCodeSessionId } from "@/lib/scanner/opencodeNative";
import type { ApiError } from "@/lib/types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function engineForPath(pathname: string): "claude" | "codex" | null {
  if (codexSessionRootFor(pathname)) return "codex";
  if (claudeProjectRootFor(pathname)) return "claude";
  return null;
}

async function workspaceGET(req: NextRequest): Promise<NextResponse<ReturnType<typeof readSession> | ApiError>> {
  const conversationId = req.nextUrl.searchParams.get("conversationId");
  const requestedPath = req.nextUrl.searchParams.get("path") ?? "";
  if (!conversationId && openCodeSessionId(requestedPath)) {
    const session = await readOpenCodeSession(requestedPath);
    return session ? NextResponse.json(session) : NextResponse.json({ error: "OpenCode session is unavailable" }, { status: 404 });
  }
  const target = await readAgentSessionTarget(conversationId, requestedPath, req.signal);
  const pathname = target.path;
  if (target.unavailable) {
    return NextResponse.json(
      { error: "session is not available until its transcript materializes" },
      { status: 409 },
    );
  }
  if (!pathname || !pathAllowed(pathname)) return NextResponse.json({ error: "path is outside allowed roots" }, { status: 400 });
  const engine = engineForPath(pathname);
  if (!engine) return NextResponse.json({ error: "unsupported session path" }, { status: 400 });
  return NextResponse.json(readSession(pathname, engine));
}

export const GET = workspaceRoute("/api/session", workspaceGET);
