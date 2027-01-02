import { turnWorkspacePrincipal } from "@/lib/runtime/telegramAuthority";
import { agentRegistry } from "@/lib/agent/registry";
import { workspaceRoute } from "@/lib/team/workspaceRoute";
import { teamActor } from "@/lib/team/actor";
import { NextRequest, NextResponse } from "next/server";

import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { productionDeputyPrincipal } from "@/lib/orchestrator/deputies";
import { closeStuckSeatIntent, handleOrchestratorRotationRequest, recordedRotationAnswer, seatRequestAdmission, type StuckIntentCloser } from "@/lib/orchestrator/seatCommand";
import { agentSeatWriteRefusal, recordedReplacementOf, registryIdentities } from "@/lib/orchestrator/seatAuthority";
import { seatWriteRefusalResponse } from "@/lib/orchestrator/seatMutationGate";
import { existingTeamStore } from "@/lib/team/store";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ApiError } from "@/lib/types";

/* Explicit orchestrator rotation (two-axis contract). Behavior lives in
   `@/lib/orchestrator/seatCommand`; a route module may export only the
   documented route fields. This route runs when explicitly called. The seat tick
   also calls the command in-process after an authentication failure, onto
   another allowed account, and at the project's context threshold when
   auto-rotation is enabled. The advisory remains a read.

   Authority lives there too, in ONE contract this route and the
   `rotate_orchestrator` MCP tool share (#1402): the tool posts here, so
   whatever actor reaches this route rotates, whichever surface it came from.
   The contract bans nobody and names everybody — cross-origin is still refused
   below, because that is the perimeter and not an actor rule. A seat that was
   replaced is the one exception (#5490): it reads back the rotation that
   replaced it, from the record alone, and orders no other. */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspacePOST(req: NextRequest): Promise<NextResponse<Record<string, unknown> | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return NextResponse.json({ ...await rejection.json(), admission: "refused" }, { status: rejection.status });
  /* No throw leaves this route as a bodyless 500 (#1757). The rotation itself
     records the reason on its own intent and answers it; this is the outer
     guard for everything before that — resolving the actor, reaching the
     command at all — so a caller always gets a reason it can read and report,
     and never a rotation that simply vanished. */
  try {
    const caller = teamActor(req);
    let body: Record<string, unknown>;
    try {
      body = (await req.json()) as Record<string, unknown>;
    } catch {
      return NextResponse.json({ error: "invalid JSON", admission: "refused" }, { status: 400 });
    }
    /* A seat's deputy never changes the seat's identity (docs/design/ghost-seat.md
       §4 rule 4), whether it calls the tool or this route directly. */
    if (productionDeputyPrincipal(callerConversationId(req))) {
      return NextResponse.json({ error: "a parallel self of the orchestrator does not rotate the seat", code: "deputy_cannot_rotate", admission: "refused" }, { status: 403 });
    }
    const replaced = agentSeatWriteRefusal(req);
    if (replaced) {
      const recorded = !replaced.retryable && body.closeStuckIntent === undefined && typeof body.project === "string" && typeof body.clientRequestId === "string"
        ? recordedReplacementOf(callerConversationId(req), body.project, body.clientRequestId, registryIdentities) : null;
      if (!recorded) return seatWriteRefusalResponse(replaced);
      const answer = recordedRotationAnswer(recorded);
      return NextResponse.json(answer.body, { status: answer.status });
    }
    /* Closing a stuck intent is not a rotation: it is admitted for the
       operator (their own browser, the Viewer itself, or the team owner),
       Legatus and the project's own seat, and refused for everyone else. */
    if (body.closeStuckIntent !== undefined) {
      const actor = teamActor(req);
      const closer: StuckIntentCloser = actor.kind === "agent" ? { kind: "agent", conversationId: actor.conversationId }
        : actor.kind === "operator" || actor.kind === "service"
          || actor.kind === "member" && existingTeamStore()?.member(actor.memberId)?.role === "owner" ? { kind: "operator" } : { kind: "other" };
      const closed = await closeStuckSeatIntent(body, closer);
      return NextResponse.json(closed.body, { status: closed.status });
    }
    const admission = caller.kind === "agent"
      ? { workspace: turnWorkspacePrincipal((id: string) => agentRegistry().conversation(id as `conversation_${string}`), caller.conversationId) ?? undefined }
      : seatRequestAdmission(req, caller);
    const result = await handleOrchestratorRotationRequest(req, body, undefined, admission);
    return NextResponse.json(result.body, { status: result.status });
  } catch (thrown) {
    const error = thrown instanceof Error ? thrown.message : String(thrown);
    console.error(`orchestrator rotation route failed: ${error}`);
    return NextResponse.json({ error, code: "rotation_failed" }, { status: 500 });
  }
}

export const POST = workspaceRoute("/api/orchestrator/rotate", workspacePOST);
