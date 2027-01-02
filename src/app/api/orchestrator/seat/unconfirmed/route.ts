import { NextRequest, NextResponse } from "next/server";

import { agentRegistry, isRegistryWriterBusyError } from "@/lib/agent/registry";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { AttentionRequestError, readBoundedJson } from "@/lib/attention/validation";
import { seatUnconfirmedMessages } from "@/lib/monitor/seatRecoveryAlarmRead";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { operatorLocale } from "@/lib/operator/settings";
import { projectLabelOf } from "@/lib/projects/projectName";
import { orchestratorSeatFor } from "@/lib/orchestrator/seats";
import { parseOperatorState } from "@/lib/runtime/operatorMessageState";
import { operatorMessageDelivery } from "@/lib/runtime/operatorMessageDelivery";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { requestWorkspaceScope, workspaceRoute } from "@/lib/team/workspaceRoute";

/* The review behind a seat's recovery alarm: the messages its count of
   «no delivery confirmation» is kept from, for the installation's owner, who
   is the only reader the alarm itself is drawn for. The answer names the
   seat it was read for and is empty of anything a stale alarm or another
   conversation would claim. A read: it sends, settles and retries nothing. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "cache-control": "private, no-store" };

function requestedProject(req: NextRequest): string {
  const requested = req.nextUrl.searchParams.get("project")?.trim() ?? "";
  return !requested || isLegatusProject(requested) ? requested : canonicalProject(requested);
}

async function workspaceGET(req: NextRequest) {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  if (requestWorkspaceScope(req)?.owner === false) return NextResponse.json({ error: "only the owner reviews a seat's messages" }, { status: 403 });
  const project = requestedProject(req);
  if (!project) return NextResponse.json({ error: "project is required" }, { status: 400 });
  const active = orchestratorSeatFor(project).active;
  const view = active?.conversationId ? seatUnconfirmedMessages({
    project, state: peekSeatTickState(project), seat: active, registry: agentRegistry(),
    projectName: projectLabelOf(project, operatorLocale() ?? "en"), now: Date.now(),
  }) : null;
  /* No standing alarm for the designated seat: nothing to review, and nothing disclosed. */
  if (!view) return NextResponse.json({ error: "no unconfirmed messages are recorded for this seat" }, { status: 404, headers });
  const operators = view.rows.filter(row => row.sender.kind === "operator");
  const readings = await operatorMessageDelivery(agentRegistry(), operators.map(row => ({
    conversationId: view.conversationId, operationId: row.operationId,
  })));
  const current = orchestratorSeatFor(project).active;
  if (current?.conversationId !== view.conversationId || current.seatEpoch !== view.seatEpoch)
    return NextResponse.json({ error: "The reviewed seat changed" }, { status: 409, headers });
  for (const [index, row] of operators.entries()) {
    const reading = readings[index];
    row.delivery = parseOperatorState(reading);
  }
  // The alarm's aggregate includes unlisted and evicted records. Report a
  // separate, exact count for the page whose evidence we could inspect.
  const unconfirmedListed = view.rows.filter(row => row.sender.kind === "agent" || row.delivery?.state === "unknown").length;
  return NextResponse.json({ ...view, unconfirmedListed }, { headers });
}

/** Acknowledge one reviewed row using its operation id and the review's seat identity. */
async function workspacePOST(req: NextRequest) {
  const rejected = rejectCrossOrigin(req); if (rejected) return rejected;
  const assertOwner = () => {
    if (!directOperatorActivityAuthority(req).ok || req.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)
      || requestWorkspaceScope(req)?.owner === false)
      throw new AttentionRequestError("DISMISS_NOT_PERMITTED", "only the installation owner may acknowledge here", 403);
  };
  try {
    assertOwner();
    const project = requestedProject(req);
    if (!project) throw new AttentionRequestError("INVALID_REQUEST", "project is required");
    const body = await readBoundedJson(req) as { conversationId?: unknown; seatEpoch?: unknown; operationId?: unknown } | null;
    const { conversationId, seatEpoch, operationId } = body ?? {};
    if (typeof conversationId !== "string" || !conversationId.startsWith("conversation_")
      || !Number.isSafeInteger(seatEpoch) || typeof operationId !== "string" || !operationId || operationId.length > 200)
      throw new AttentionRequestError("INVALID_REQUEST", "conversationId, seatEpoch and operationId are required");
    const result = await agentRegistry().acknowledgeUnconfirmedDelivery(conversationId as `conversation_${string}`, operationId, () => {
      assertOwner();
      const active = orchestratorSeatFor(project).active;
      if (active?.conversationId !== conversationId || active.seatEpoch !== seatEpoch)
        throw new AttentionRequestError("STALE_SEAT", "the reviewed seat has changed", 409);
      return { kind: "operator", conversationId: null };
    });
    if (!result) throw new AttentionRequestError("UNCONFIRMED_DELIVERY_NOT_FOUND", "no unconfirmed delivery under this operation", 404);
    return NextResponse.json(result, { headers });
  } catch (error) {
    if (error instanceof AttentionRequestError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status, headers });
    if (isRegistryWriterBusyError(error)) return NextResponse.json({ error: error.message }, { status: 503, headers });
    throw error;
  }
}

export const GET = workspaceRoute("/api/orchestrator/seat/unconfirmed", workspaceGET);
export const POST = workspaceRoute("/api/orchestrator/seat/unconfirmed", workspacePOST);
