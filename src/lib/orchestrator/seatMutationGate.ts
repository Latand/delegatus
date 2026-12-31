import { NextResponse } from "next/server";

import { agentCapabilityClaim, internalServiceClaim } from "@/lib/agent/callerClaims";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { matchesOperatorSpawnCapability } from "@/lib/agent/operatorCapability";

import type { RevokedSeat } from "./seatAuthority";

/*
 * The HTTP half of the seat write fence (#5490). `src/proxy.ts` asks it for
 * every API mutation, and `workspaceRoute` again where a handler runs, so a
 * replaced orchestrator changes nothing over HTTP on any route, a new one
 * included. The decision itself is `seatAuthority.ts`, which MCP asks too.
 *
 * Free of the registry and the seat store, because the proxy is its own
 * bundle: the serving Viewer installs the judge at startup, beside the
 * capability resolver the identity gate uses.
 */

export type SeatWriteRefusal =
  | { code: "orchestrator_seat_revoked"; status: 403; retryable: false; error: string; seat: RevokedSeat }
  | { code: "orchestrator_seat_authority_unavailable"; status: 503; retryable: true; error: string };

type HeaderRequest = Pick<Request, "headers">;
export type SeatWriteJudge = (request: HeaderRequest) => SeatWriteRefusal | null;

const slot = globalThis as typeof globalThis & { __llvSeatWriteJudge?: SeatWriteJudge | null };

export function installSeatWriteJudge(judge: SeatWriteJudge | null): void {
  slot.__llvSeatWriteJudge = judge;
}

/** Mutating methods that change nothing here, or that decide for themselves. */
const OPEN_PATHS: ReadonlySet<string> = new Set([
  // Its tool policy judges each call.
  "/api/mcp",
  // Their handlers read the body first: the handoff to the successor, and the
  // repeat of the rotation that replaced the caller.
  "/api/orchestrator/message", "/api/orchestrator/rotate",
  // Reads that take a body.
  "/api/agent/snapshot", "/api/attention/needs-you", "/api/log/preflight", "/api/logs", "/api/memory/inject",
  "/api/pipelines/preflight", "/api/prototype-reviews/read", "/api/prototype-reviews/scope", "/api/search/memory",
  "/api/secret-requests/read", "/api/spawn/validate", "/api/streams",
]);

export function seatWriteRefusalResponse(refusal: SeatWriteRefusal): NextResponse<never> {
  return NextResponse.json({ error: refusal.error, code: refusal.code, retryable: refusal.retryable, admission: "refused" },
    { status: refusal.status }) as NextResponse<never>;
}

/**
 * The refusal an agent's HTTP mutation gets when its seat was replaced or its
 * authority cannot be established, or null. The operator, a member and the
 * Viewer's own processes present no conversation capability and pass. So does
 * a request with the MCP server's tag: its tool policy asked the same question
 * with the call's arguments in hand.
 */
export function seatMutationRefusal(request: HeaderRequest & { method: string }, pathname: string, judge: SeatWriteJudge | null | undefined = slot.__llvSeatWriteJudge): NextResponse<never> | null {
  if (["GET", "HEAD", "OPTIONS"].includes(request.method)) return null;
  const capability = request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim();
  if (!capability) return null;
  if (!pathname.startsWith("/api/") || OPEN_PATHS.has(pathname)) return null;
  const service = internalServiceClaim(request, { readOnly: true });
  if (service.claim === "valid" && service.service === "mcp") return null;
  if (judge) {
    const refusal = judge(request);
    return refusal && seatWriteRefusalResponse(refusal);
  }
  // A known agent while no judge is installed: its authority cannot be established.
  if (agentCapabilityClaim(request) !== "valid" || matchesOperatorSpawnCapability(capability)) return null;
  return seatWriteRefusalResponse({ code: "orchestrator_seat_authority_unavailable", status: 503, retryable: true,
    error: "orchestrator seat authority is not ready; retry the same request" });
}
