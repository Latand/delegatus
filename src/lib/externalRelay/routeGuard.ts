import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { accessKeyWithheld } from "@/lib/team";
import { conversationWorkspacePrincipal } from "@/lib/team/workspacePrincipal";
import { callerConversationId, requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { internalServiceClaim } from "@/lib/agent/callerClaims";
import { matchesOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { agentRegistry } from "@/lib/agent/registry";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";
import { isStagingMode } from "@/lib/staging";
import { ExternalRelayError } from "./client";
import { liveOwnerRelayConversation } from "./ownerAuthority";
export const RELAY_CLONE_MCP_CALLER_HEADER = "x-delegatus-mcp-clone-caller";

/** Recheck the designated seat or registered operator root against the live registry. */
export function relayCloneConversationAllowed(conversation: string): boolean {
  const registry = agentRegistry();
  // The pairing is installation-wide. Match the MCP workspace fence for member-bound conversations.
  if (conversationWorkspacePrincipal(id => registry.conversation(id as `conversation_${string}`), conversation)) return false;
  if (isCurrentOperatorSeat(conversation, registry)) return true;
  const current = registry.conversationAuthorityFacts(conversation);
  if (!current?.hasGeneration || current.superseded) return false;
  return registry.mcpCallerSnapshot(conversation, [], process.env.LLV_ROOT_CONVERSATION_ID?.trim() || null)
    .rootConversationId === current.id;
}

export function relayCloneCapabilityIdentity(request: Pick<NextRequest, "headers">): string | null {
  const capability = request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim();
  if (!capability) return null;
  const conversation = callerConversationId(request);
  if (conversation) return relayCloneConversationAllowed(conversation) ? conversation : null;
  return matchesOperatorSpawnCapability(capability) ? "operator" : null;
}

export function guardRelayRoute(request: NextRequest, options?: { seats: true }): NextResponse | null {
  const origin = rejectCrossOrigin(request);
  if (origin) return origin;
  const forwarded = options?.seats ? request.headers.get(RELAY_CLONE_MCP_CALLER_HEADER) : null;
  const hasCapability = options?.seats && request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER);
  if (hasCapability || forwarded !== null) {
    const service = forwarded !== null ? internalServiceClaim(request, { readOnly: true }) : null;
    const allowed = hasCapability ? relayCloneCapabilityIdentity(request)
      : forwarded && /^conversation_[a-zA-Z0-9_-]{1,128}$/.test(forwarded)
        && service?.claim === "valid" && service.service === "mcp" && relayCloneConversationAllowed(forwarded);
    if (!allowed)
      return NextResponse.json({ error: "relay_clones_refused", code: "relay_clones_refused" }, { status: 403 });
    return isStagingMode() ? NextResponse.json({ error: "staging" }, { status: 409 }) : null;
  }
  if (accessKeyWithheld(request))
    return NextResponse.json({ error: "owner_required" }, { status: 403 });
  const authority = requireOperatorAuthority(request);
  if (!authority.ok)
    return NextResponse.json(
      { error: "operator_only" },
      { status: authority.status },
    );
  if (isStagingMode())
    return NextResponse.json({ error: "staging" }, { status: 409 });
  return null;
}
/** The same guard runs again after input decoding, lock admission and DNS. */
export function assertRelayCloneCaller(request: NextRequest, signal: AbortSignal | null = request.signal): void {
  signal?.throwIfAborted();
  const denied = guardRelayRoute(request, { seats: true });
  if (denied) throw new ExternalRelayError(denied.status === 403 ? "relay_clones_refused" : "staging", denied.status);
}

export function cloneRouteError(error: unknown): NextResponse {
  if (!(error instanceof ExternalRelayError)) {
    const response = relayRouteError(error);
    return response.status === 500 ? NextResponse.json({ error: "local_error" }, { status: 502 }) : response;
  }
  return NextResponse.json({
    error: error.code,
    code: error.code,
    ...(error.retryAfterSeconds !== null ? { retryAfterSeconds: error.retryAfterSeconds } : {}),
    ...(error.code === "clone_request_open" ? { open: error.payload } : {}),
  }, { status: error.status >= 400 && error.status < 500 ? error.status : 502 });
}
/**
 * A request this install turns away before any call to the relay service.
 * Its own code keeps the UI from reporting it as the service's refusal.
 */
export function refusedHere(): NextResponse {
  return NextResponse.json({ error: "refused_here" }, { status: 400 });
}
export function relayRouteError(error: unknown): NextResponse {
  if (error instanceof ExternalRelayError)
    return NextResponse.json(
      { error: error.code },
      { status: error.status >= 400 && error.status < 500 ? error.status : 409 },
    );
  // A service reply that failed its schema.
  if (error instanceof ZodError)
    return NextResponse.json({ error: "malformed" }, { status: 502 });
  // A request body that is not JSON.
  if (error instanceof SyntaxError) return refusedHere();
  return NextResponse.json({ error: "local_error" }, { status: 500 });
}

/** Ordinary installation agents may read; a live Telegram reply cannot carry another group's history. */
export function guardOwnerHistoryRoute(request: NextRequest): NextResponse | null {
  const origin = rejectCrossOrigin(request);
  if (origin) return origin;
  if (isStagingMode()) return NextResponse.json({ error: "staging" }, { status: 409 });
  const conversation = callerConversationId(request);
  if (conversation) return liveOwnerRelayConversation(conversation)
    ? NextResponse.json({ error: "Group history cannot be read while answering in Telegram.", code: "owner_history_refused" }, { status: 403 }) : null;
  return guardRelayRoute(request);
}
