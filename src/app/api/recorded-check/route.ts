import { NextRequest, NextResponse } from "next/server";
import { requestWorkspaceScope, workspaceDenied, workspaceRoute } from "@/lib/team/workspaceRoute";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { callerConversationId, requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { agentCapabilityClaim } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { readRecordedCheck, recordedCheck, RecordedCheckRefusal } from "@/lib/recordedChecks/api";
import { hardenedRedact } from "@/lib/view/compactText";
import { readRequestBody } from "@modelcontextprotocol/sdk/server/requestBody.js";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function workspacePOST(request: NextRequest) {
  const crossOrigin = rejectCrossOrigin(request); if (crossOrigin) return crossOrigin;
  const capabilityPresented = Boolean(request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim());
  const capabilityClaim = capabilityPresented ? agentCapabilityClaim(request) : "absent";
  const admittedCaller = capabilityClaim === "valid" ? callerConversationId(request) : null;
  if (capabilityPresented && (!admittedCaller || capabilityClaim !== "valid")) return workspaceDenied("caller");
  let read = false;
  try {
    const input = await readRequestBody(request, 16_384);
    if (input.tooLarge) return NextResponse.json({ error: "recorded check request exceeds its bound" }, { status: 413 });
    const body = JSON.parse(input.text);
    read = body?.action === "read";
    const caller = admittedCaller;
    if (read && !caller && requestWorkspaceScope(request)?.owner === false) return workspaceDenied();
    const operator = !caller && requireOperatorAuthority(request).ok;
    if (!caller && !operator) return NextResponse.json({ error: "recorded check caller is unavailable" }, { status: 403 });
    if (operator && body.action === "handoff") return NextResponse.json({ error: "handoff requires its originating stage" }, { status: 403 });
    const answer = read
      ? readRecordedCheck(body, caller ?? "operator", () => caller
        ? agentCapabilityClaim(request) === "valid" && callerConversationId(request) === caller
        : !callerConversationId(request) && requireOperatorAuthority(request).ok)
      : await recordedCheck(body, caller ?? "operator");
    return NextResponse.json(answer, { headers: { "cache-control": "private, no-store" } });
  } catch (error) {
    if (read && error instanceof RecordedCheckRefusal && error.status === 403) return workspaceDenied();
    return NextResponse.json({ error: hardenedRedact(error instanceof Error ? error.message : "recorded check observation is unavailable") },
      { status: error instanceof RecordedCheckRefusal ? error.status : 409 });
  }
}
export const POST = workspaceRoute("/api/recorded-check", workspacePOST);
