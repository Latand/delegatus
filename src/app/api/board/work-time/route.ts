import { NextRequest, NextResponse } from "next/server";

import type { TranscriptWork } from "@/lib/board/attemptWork";
import { firstStartedAtMs } from "@/lib/board/taskStart";
import { registryWorkSources, transcriptWorkForIdentities } from "@/lib/scanner/transcriptWork";
import { filterWorkspaceRows, requestWorkspaceScope, workspaceConversationResolver, workspaceRoute } from "@/lib/team/workspaceRoute";
import type { ApiError } from "@/lib/types";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** Identities and tasks one request may name; the chart batches a whole step into it. */
const MAX_WORK_TIME_IDENTITIES = 32;

interface WorkTimeResponse {
  work: Record<string, TranscriptWork | null>;
  tasks: Record<string, { firstStartedAtMs: number | null } | null>;
}

function names(req: NextRequest, key: string): string[] {
  return [...new Set(req.nextUrl.searchParams.getAll(key).map(id => id.trim()).filter(Boolean))];
}

/**
 * The turn windows of whole conversation transcripts and the first start of each
 * task, for the board chart: GET /api/board/work-time?conversationId=…&taskId=…
 *
 * An identity is a conversation id or a transcript path. The gate has already
 * checked each value against the caller's workspaces; each identity resolves
 * through the registry's keyed reads and the registered transcript roots, and
 * never through the filesystem scan, so the answer waits on no inventory and a
 * scan that fails cannot fail it. A path no root contains, an identity the
 * caller may not read and one that does not exist all answer `null`. A
 * transcript that cannot be read through answers `complete: false` for that
 * identity alone; the request is 200 whenever it was valid and authorized.
 */
async function workspaceGET(req: NextRequest): Promise<NextResponse<WorkTimeResponse | ApiError>> {
  const identities = names(req, "conversationId"), taskIds = names(req, "taskId");
  if (!identities.length && !taskIds.length) return NextResponse.json({ error: "conversationId or taskId required" }, { status: 400 });
  if (identities.length > MAX_WORK_TIME_IDENTITIES || taskIds.length > MAX_WORK_TIME_IDENTITIES) {
    return NextResponse.json({ error: `at most ${MAX_WORK_TIME_IDENTITIES} conversations and ${MAX_WORK_TIME_IDENTITIES} tasks per read` }, { status: 400 });
  }
  return withViewerOperation("board.work-time", async () => {
    const scope = requestWorkspaceScope(req);
    const projectOf = identities.length ? await workspaceConversationResolver() : null;
    // The gate checked each value; the handler applies the same project rule again to what the identity resolved to.
    const allowed = (identity: string) => filterWorkspaceRows(scope, [{ project: projectOf?.(identity) ?? null }]).length > 0;
    const work: WorkTimeResponse["work"] = identities.length ? await transcriptWorkForIdentities(identities, await registryWorkSources(), allowed) : {};
    const tasks: WorkTimeResponse["tasks"] = taskIds.length ? await firstStartedAtMs(taskIds).catch(() => Object.fromEntries(taskIds.map(id => [id, null]))) : {};
    return NextResponse.json<WorkTimeResponse>({ work, tasks }, { headers: { "cache-control": "private, no-store" } });
  });
}

export const GET = workspaceRoute("/api/board/work-time", workspaceGET);
