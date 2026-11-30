import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { searchUnavailable } from "@/lib/search/unavailable";
import { canonicalProject } from "@/lib/projects/aliases";
import { MEMORY_KINDS, type MemoryKind } from "@/lib/memory/parsers";
import { memoryIndex } from "@/lib/memory/service";
import { MemoryIdAmbiguousError } from "@/lib/memory/index";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { NextRequest } from "next/server";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> {
  const params = new URL(request.url).searchParams;
  const query = params.get("q")?.trim() ?? "";
  const kind = params.get("kind") ?? undefined;
  const project = params.get("project")?.trim();
  const maxBytes = Number(params.get("maxBytes"));
  const responseBudget = Number.isInteger(maxBytes) && maxBytes >= 256 && maxBytes <= 16_000 ? maxBytes : 16_000;
  if (!query || query.length > 2000 || (project && project.length > 256)
    || (params.has("maxBytes") && (!Number.isInteger(maxBytes) || maxBytes < 256 || maxBytes > 16_000))) {
    return Response.json({ error: "q is required (at most 2000 characters); project is at most 256 characters" }, { status: 400 });
  }
  if (kind !== undefined && !MEMORY_KINDS.includes(kind as MemoryKind)) {
    return Response.json({ error: "unknown memory kind" }, { status: 400 });
  }
  const parsedLimit = Number(params.get("limit"));
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.max(1, Math.min(20, Math.trunc(parsedLimit))) : 10;
  try {
    return Response.json(await withViewerOperation("memory.search", () => memoryIndex().search({ query, project: project ? canonicalProject(project) : undefined, kind: kind as MemoryKind | undefined, reader: params.get("reader") === "legatus" ? "legatus" : undefined, limit, maxBytes: responseBudget })));
  } catch (error) {
    return searchUnavailable("memory", error);
  }
}

/** Opening a hit only appends a local outcome. Engine stores are never opened for writing. */
export async function POST(request: Request): Promise<Response> {
  const rejection = rejectCrossOrigin(request as NextRequest);
  if (rejection) return rejection;
  let body;
  try { body = await request.json(); } catch { return Response.json({ error: "invalid JSON" }, { status: 400 }); }
  if (!body || typeof body !== "object" || typeof body.id !== "string" || !/^(?:m_[a-f0-9]{7,24}|r_[a-f0-9]{16})$/i.test(body.id)
    || typeof body.requestId !== "string" || !body.requestId.trim() || body.requestId.length > 256
    || (body.maxBytes !== undefined && (!Number.isInteger(body.maxBytes) || body.maxBytes < 256 || body.maxBytes > 16_000))
    || (body.project !== undefined && (typeof body.project !== "string" || !body.project.trim() || body.project.length > 256))
    || (body.conversationId != null && (typeof body.conversationId !== "string" || body.conversationId.length > 256))) {
    return Response.json({ error: "id and bounded requestId are required; project and conversationId must be bounded strings" }, { status: 400 });
  }
  const reader = body.reader === "legatus" ? "legatus" : undefined;
  if (reader && (!body.project || !body.conversationId || callerConversationId(request) !== body.conversationId)) {
    return Response.json({ error: "the Legatus conversation must open the rule itself" }, { status: 403 });
  }
  try {
    const item = await withViewerOperation("memory.open", () => memoryIndex().open(body.id, body.requestId, body.conversationId ?? null, body.project ? canonicalProject(body.project.trim()) : undefined, body.maxBytes ?? 16_000, reader));
    return item ? Response.json({ item }) : Response.json({ error: "memory entry not found" }, { status: 404 });
  } catch (error) {
    if (error instanceof MemoryIdAmbiguousError) return Response.json({ error: error.message, code: "short_id_ambiguous" }, { status: 409 });
    return searchUnavailable("memory", error);
  }
}
