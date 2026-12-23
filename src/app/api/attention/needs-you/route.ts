import { requestWorkspaceScope, workspaceRoute } from "@/lib/team/workspaceRoute";
import { memberFile } from "@/lib/team/workspaceProjection";
import { workspaceRecordsFor } from "@/lib/team/workspaceRecords";
import type { NextRequest } from "next/server";
import { agentRegistry } from "@/lib/agent/registry";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { maintainerCallerOf } from "@/lib/boardMaintenance/guard";
import { authorizedManagerSeats } from "@/lib/orchestrator/authority";
import { productionManagerAuthoritySources } from "@/lib/orchestrator/managerAuthoritySources";
import { liveRootSession } from "@/lib/root/adopt";
import { productionSources, readNeedsYou, type NeedsYouReadSources } from "@/lib/attention/needsYouRead";
import { needsYouHandler } from "./handler";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** A member's rows are read from the board, the tasks and the lanes they see. */
function sourcesFor(request: NextRequest): NeedsYouReadSources {
  const scope = requestWorkspaceScope(request);
  if (!scope || scope.owner) return productionSources;
  const records = workspaceRecordsFor(scope);
  return { ...productionSources,
    board: async signal => {
      const body = await productionSources.board(signal);
      return { ...body, files: body.files.filter(row => records.reads(row.project)).map(row => memberFile(row, records.accounts(row.project))),
        tasks: records.tasks(body.tasks ?? []).map(records.task), pipelines: records.lanes(body.pipelines).map(records.lane) };
    },
    tasks: async signal => records.tasks(await productionSources.tasks(signal)).map(records.task),
    pipelines: async signal => records.lanes(await productionSources.pipelines(signal)).map(records.lane),
  };
}
const handler = needsYouHandler({
  caller(request) {
    const id = callerConversationId(request);
    if (!request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return { authority: { kind: "root", conversationId: null }, seats: [], maintainer: null };
    if (!id) return { authority: { kind: "unidentified" }, seats: [], maintainer: null };
    const snapshot = agentRegistry().readOnlySnapshot();
    const root = liveRootSession({ conversations: Object.values(snapshot.conversations), configuredRootId: process.env.LLV_ROOT_CONVERSATION_ID ?? null });
    return { authority: root?.conversationId === id ? { kind: "root", conversationId: id } : { kind: "worker", conversationId: id, role: null },
      seats: authorizedManagerSeats(productionManagerAuthoritySources()), maintainer: maintainerCallerOf(id, snapshot) };
  }, read: (project, options, request) => readNeedsYou(project, options, "panel", sourcesFor(request)),
});
function workspacePOST(request: NextRequest) { return handler(request); }

export const POST = workspaceRoute("/api/attention/needs-you", workspacePOST);
