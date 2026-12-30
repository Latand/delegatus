import { NextRequest, NextResponse } from "next/server";
import { CloudTranscriptRefusal, readCloudTranscript } from "@/lib/pipelines/cloudTranscript";
import { TRANSCRIPT_OPEN_STEPS, TRANSCRIPT_REFUSALS, type CloudTranscriptReply } from "@/lib/pipelines/cloudTranscriptContract";
import { workspaceRoute } from "@/lib/team/workspaceRoute";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The steps of one cloud stage attempt, read from its provider or from what this machine keeps of it. `first=1` opens the conversation. */
async function transcriptGET(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse<CloudTranscriptReply | { error: string; code: string; retryAfterMs?: number }>> {
  const { id } = await context.params;
  const query = request.nextUrl.searchParams;
  const stageId = query.get("stageId") ?? "", attempt = Number(query.get("attempt")), before = query.get("before");
  const limit = Number(query.get("limit") ?? TRANSCRIPT_OPEN_STEPS);
  const headers = { "Cache-Control": "private, no-store" };
  try {
    if (!stageId || !Number.isSafeInteger(attempt) || attempt < 1 || !Number.isSafeInteger(limit) || limit < 1 || limit > TRANSCRIPT_OPEN_STEPS
      || before !== null && (!before || before.length > 8192)) throw new CloudTranscriptRefusal("invalid_request");
    return NextResponse.json(await readCloudTranscript({ pipelineId: id, stageId, attempt, before, limit, first: query.get("first") === "1", signal: request.signal }), { headers });
  } catch (error) {
    // Provider text never reaches the window; the code names what it can say.
    const refusal = error instanceof CloudTranscriptRefusal ? error : new CloudTranscriptRefusal("unavailable");
    return NextResponse.json({ error: refusal.message, code: refusal.code, ...(refusal.retryAfterMs === undefined ? {} : { retryAfterMs: refusal.retryAfterMs }) },
      { status: TRANSCRIPT_REFUSALS[refusal.code].status, headers });
  }
}

export const GET = workspaceRoute("/api/pipelines/[id]/transcript", transcriptGET);
