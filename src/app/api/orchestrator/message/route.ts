import { mainLegatusSeat } from "@/lib/monitor/legatusRelay";
import { hasRequesterRelayCustody } from "@/lib/externalRelay/ownerAuthority";
import { queueLegatusMessage, SeatAgendaRefusal } from "@/lib/monitor/seatAgenda";
import { deliverLegatusSeatMessage } from "@/app/api/conversation-host/legatusSeatMessage";
import { currentLegatusSeat } from "@/lib/orchestrator/legatusSeat";
import { callerConversationId } from "@/lib/agent/operatorAuthority";
import { workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { conversationHostPOST } from "@/app/api/conversation-host/handlers";
import { admitOrchestratorRelay, linkedRelayCaller } from "@/lib/orchestrator/relay";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { queueSeatMessage, resolveSeatMessageMachine, SeatMessageRefusal } from "@/lib/links/seatMessages";
import { namesLegatus, isLinkedLegatusTarget, LEGATUS_REMOTE_SEAT_REFUSAL, LINKED_LEGATUS_REFUSAL, LINKED_RECIPIENT_REFUSAL } from "@/lib/links/seatMessageContract";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { acceptNativeRelayHandoff, inheritNativeRelayHandoff, nativeRelayConversation } from "@/lib/orchestrator/nativeRelayHandoff";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** HTTP counterpart of send_message_to_orchestrator. Recover direct callers'
 * original recipient before resolving the current seat; MCP may carry its
 * frozen recipient. The shared delivery handler owns admission, authorship
 * and receipts. */
async function workspacePOST(req: NextRequest): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return NextResponse.json({ ...await rejection.json(), admission: "refused" }, { status: rejection.status });
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "invalid JSON", admission: "refused" }, { status: 400 });
  }
  if (!body || typeof body !== "object" || Array.isArray(body)
    || typeof body.project !== "string" || !body.project.trim()
    || typeof body.text !== "string" || !body.text.trim() || body.action !== undefined) {
    return NextResponse.json({ error: "project and message text are required; this endpoint sends messages only", admission: "refused" }, { status: 400 });
  }
  if (body.image != null
    || (body.images != null && (!Array.isArray(body.images) || body.images.length > 0))
    || (body.files != null && (!Array.isArray(body.files) || body.files.length > 0))) {
    return NextResponse.json({ error: "orchestrator relays accept text only; attachments are not supported", admission: "refused" }, { status: 400 });
  }
  const direct = body.machine !== undefined && namesLegatus(body.project);
  const project = direct ? "legatus" : canonicalOrchestratorProject(body.project);
  if (!acceptNativeRelayHandoff(req, body)) return NextResponse.json({ error: "native relay caller is unavailable", code: "orchestrator_relay_refused", admission: "refused" }, { status: 403 });
  let caller: string | null;
  try { caller = nativeRelayConversation(req) ?? callerConversationId(req); }
  catch { return NextResponse.json({ error: "relay caller is unavailable", admission: "refused" }, { status: 403 }); }
  if (!direct && currentLegatusSeat(caller) && caller && !hasRequesterRelayCustody(caller)) {
    if (body.machine !== undefined)
      return NextResponse.json({ error: LEGATUS_REMOTE_SEAT_REFUSAL.message, code: LEGATUS_REMOTE_SEAT_REFUSAL.code, admission: "refused" }, { status: 400 });
    if (body.voiceDelegatus !== undefined || body.requesterRequestId !== undefined
      || (body.urgent !== undefined && typeof body.urgent !== "boolean")
      || typeof body.clientMessageId !== "string" || !body.clientMessageId.trim() || body.clientMessageId.length > 128) {
      return NextResponse.json({ error: "a local seat and clientMessageId are required for the agenda", admission: "refused" }, { status: 400 });
    }
    const input = { conversationId: caller, project,
      recipient: typeof body.conversationId === "string" ? body.conversationId : undefined,
      clientMessageId: body.clientMessageId, text: body.text, urgent: body.urgent === true };
    if (input.urgent) {
      const result = await deliverLegatusSeatMessage(req, input);
      if (!result.ok) return NextResponse.json(result, { status: result.status });
      return NextResponse.json({ ...result, project, state: result.outcome === "delivered" ? "delivered" : "queued", outcome: "accepted" }, { status: 202 });
    }
    try {
      return NextResponse.json(await queueLegatusMessage(input), { status: 202 });
    } catch (error) {
      if (error instanceof SeatAgendaRefusal) return NextResponse.json({ error: error.message, admission: "refused" }, { status: 409 });
      throw error;
    }
  }
  if (body.urgent !== undefined) return NextResponse.json({ error: "urgent agenda delivery requires the designated Legatus seat", admission: "refused" }, { status: 403 });
  const voice = body.voiceDelegatus as { sessionId?: unknown; proposalId?: unknown } | undefined;
  if (body.voiceDelegatus !== undefined && (!voice || typeof voice.sessionId !== "string" || typeof voice.proposalId !== "string"))
    return NextResponse.json({ code: "voice_admission_refused" }, { status: 400 });
  if (body.machine !== undefined) {
    const legatus = direct && caller && !hasRequesterRelayCustody(caller) ? mainLegatusSeat(caller) : null;
    if (!legatus && (isLinkedLegatusTarget(body.project) || isLinkedLegatusTarget(project)))
      return NextResponse.json({ error: LINKED_LEGATUS_REFUSAL.message, code: LINKED_LEGATUS_REFUSAL.code, admission: "refused" }, { status: 409 });
    if (body.requesterRequestId !== undefined)
      return NextResponse.json({ error: "a trusted requester relay may only use its local project", code: "orchestrator_relay_refused", admission: "refused" }, { status: 403 });
    if (typeof body.machine !== "string" || !body.machine.trim() || typeof body.clientMessageId !== "string" || !body.clientMessageId.trim() || body.clientMessageId.length > 128) {
      return NextResponse.json({ error: "machine and clientMessageId are required for a linked relay", code: "malformed", admission: "refused" }, { status: 400 });
    }
    if (body.boundMachineInstall !== undefined && body.boundMachineInstall !== body.machine) {
      return NextResponse.json({ error: "bound machine identity does not match the selected machine", code: "malformed", admission: "refused" }, { status: 400 });
    }
    const sender = legatus && caller
      ? { conversationId: caller, text: body.text, ownerQuote: false, seatEpoch: legatus.seatEpoch }
      : linkedRelayCaller(caller, project, body.text);
    if (!sender) return NextResponse.json({ error: "only this project's designated seat or a live owner relay for this project may relay over a link", code: "orchestrator_relay_refused", admission: "refused" }, { status: 403 });
    if (voice) return NextResponse.json({ error: "voice delegation requires the operator's confirmed proposal", code: "voice_admission_refused", admission: "refused" }, { status: 403 });
    try {
      const link = resolveSeatMessageMachine(body.machine, project, { exactInstallOnly: body.boundMachineInstall === body.machine });
      if (direct && !link)
        return NextResponse.json({ error: "Choose a linked machine for Legatus.", code: "machine_required", admission: "refused" }, { status: 409 });
      // The server builds an owner quote around the caller's context, so say
      // what counts toward the limit; only the context is the caller's to cut.
      if (link && sender.ownerQuote && sender.text.length > 8_000) return NextResponse.json({
        error: `The owner relay quote is ${sender.text.length} UTF-16 units; a linked seat message allows 8000. The owner's request, any forwarded messages and the fixed directive count toward it. Shorten the relay context, or tell the owner the request is too long to relay over the link.`,
        code: "message_too_long", admission: "refused" }, { status: 409 });
      if (link) {
        if (body.conversationId !== undefined)
          return NextResponse.json({ error: LINKED_RECIPIENT_REFUSAL.message, code: LINKED_RECIPIENT_REFUSAL.code, admission: "refused" }, { status: 409 });
        return NextResponse.json(queueSeatMessage(link, project, sender.text, sender.conversationId, body.clientMessageId,
          typeof body.seatMessageFence === "string" ? body.seatMessageFence : undefined, sender.seatEpoch, sender.ownerRequestId));
      }
    } catch (error) {
      if (error instanceof SeatMessageRefusal) return NextResponse.json({ error: error.message, code: error.code,
        // A newer attempt may own this key. Older clients must look up its
        // receipt, rather than turn this refusal into permission for a new key.
        ...(error.code === "seat_message_fenced" ? {} : { admission: "refused" }),
      }, { status: 409 });
      throw error;
    }
  }
  const admitted = admitOrchestratorRelay(req, project,
    typeof body.conversationId === "string" ? body.conversationId : undefined,
    body.text, typeof body.clientMessageId === "string" ? body.clientMessageId : undefined,
    voice ? { sessionId: voice.sessionId as string, proposalId: voice.proposalId as string } : undefined,
    false, body.requesterRequestId);
  if (!admitted.ok) return NextResponse.json({ error: admitted.error, code: admitted.code, ...(admitted.reason ? { reason: admitted.reason } : {}), admission: "refused" }, { status: admitted.status });
  const forwarded = new NextRequest(req.url, {
    method: "POST", headers: req.headers,
    body: JSON.stringify({
      orchestratorRelayProject: project,
      conversationId: admitted.recipient,
      clientMessageId: body.clientMessageId,
      text: body.text,
      ...(admitted.requesterRequestId ? { requesterRequestId: admitted.requesterRequestId } : {}),
      ...(voice ? { voiceDelegatus: voice } : {}),
      policy: "steer-or-queue",
      images: [],
    }),
  });
  inheritNativeRelayHandoff(req, forwarded);
  return conversationHostPOST(forwarded);
}

export const POST = workspaceRoute("/api/orchestrator/message", workspacePOST);
