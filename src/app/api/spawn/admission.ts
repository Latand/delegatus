import crypto from "node:crypto";
import type { NextRequest } from "next/server";

import type { ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { AgentRegistry } from "@/lib/agent/registry";
import { matchesOperatorSpawnCapability, OperatorSpawnCapabilityError } from "@/lib/agent/operatorCapability";
import { VIEWER_SPAWN_CAPABILITY_HEADER, VIEWER_SPAWN_ENDPOINT } from "@/lib/agent/spawnPolicy";
import { spawnParentForCaller } from "@/lib/orchestrator/deputies";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { effectiveWorkerLimit } from "@/lib/operator/workerLimit";

export const AGENT_SPAWN_LIVE_CHILD_CAP = 20;
export const AGENT_SPAWN_LINEAGE_ERROR = `Agent-initiated spawns require role; reviewer spawns also require reviews (the implementer conversation or transcript). The parent is inferred from the authenticated caller conversation; src stays optional verification. POST ${VIEWER_SPAWN_ENDPOINT} with {engine, model, cwd, prompt, role, src?, reviews?}.`;

export type AuthenticatedSpawnCaller =
  /** `conversationId` is the actor. `parentConversationId`, when present,
      is the lineage parent it spawns under: a seat's deputy spawns as its
      seat, so the seat owns the child (docs/design/ghost-seat.md §4). */
  | { kind: "agent"; conversationId: ViewerConversationId; liveChildrenCap: number; parentConversationId?: ViewerConversationId }
  | { kind: "operator"; conversationId: null; liveChildrenCap: undefined };

export type SpawnLineageSelector = {
  role?: unknown;
  reviews?: unknown;
  src?: unknown;
  parent?: unknown;
  parentConversationId?: unknown;
};

export function spawnLineageSelectorForCaller(
  caller: AuthenticatedSpawnCaller | null,
  body: SpawnLineageSelector,
): SpawnLineageSelector {
  if (caller?.kind === "agent") {
    return { parentConversationId: caller.parentConversationId ?? caller.conversationId, role: body.role, reviews: body.reviews };
  }
  if (caller?.kind === "operator") {
    return { src: body.src, role: body.role, reviews: body.reviews };
  }
  return body;
}

export function isAgentInitiatedSpawn(req: Pick<NextRequest, "headers">): boolean {
  const capability = req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim();
  if (capability) {
    // The operator and the internal MCP transport can present the operator
    // capability. A conversation capability still requires caller validation.
    try { if (!matchesOperatorSpawnCapability(capability)) return true; }
    catch { return true; }
  }
  if (req.headers.get("sec-fetch-site") !== "same-origin") return true;
  const origin = req.headers.get("origin");
  const host = req.headers.get("host");
  if (!origin || !host) return true;
  try {
    return new URL(origin).host !== host;
  } catch {
    return true;
  }
}

export const REVIEWER_REQUIRES_REVIEWS_ERROR = "reviewer requires reviews";
export const REVIEWS_REQUIRE_REVIEWER_ERROR = "reviews requires role: reviewer";

/**
 * The mandatory reviewer contract, as ONE predicate (#1641).
 *
 * `/api/spawn` and `/api/spawn/validate` both call this, so the validator
 * cannot report a launch admissible that the route then refuses. That drift is
 * what left a reviewer spawn rejected for a missing `reviews` permanently
 * unknown: the route answered a bare 400 without a request-bound fence, and
 * recovery — which trusts only the fence — had nothing terminal to read.
 *
 * `role` is the RESOLVED role id (or null when the request names none), so a
 * role alias or override cannot smuggle a reviewer past the check.
 */
export function mandatoryReviewsError(role: string | null, body: { reviews?: unknown }): string | null {
  if (role === "reviewer") {
    return typeof body.reviews === "string" && body.reviews.trim() ? null : REVIEWER_REQUIRES_REVIEWS_ERROR;
  }
  return body.reviews === undefined ? null : REVIEWS_REQUIRE_REVIEWER_ERROR;
}

/** Lineage no longer gates admission on `src` (#341): the durable parent is
    inferred from the authenticated caller conversation, so agent-initiated
    requests only need their admission identity (`role`, plus `reviews` for
    reviewers). A present `src` stays verified against the caller. */
export function agentSpawnLineageError(
  req: Pick<NextRequest, "headers">,
  body: { src?: unknown; role?: unknown; reviews?: unknown },
): string | null {
  if (!isAgentInitiatedSpawn(req)) return null;
  if (body.src !== undefined && (typeof body.src !== "string" || !body.src.trim())) return AGENT_SPAWN_LINEAGE_ERROR;
  if (typeof body.role !== "string" || !body.role.trim()) return AGENT_SPAWN_LINEAGE_ERROR;
  if (body.role.trim() === "reviewer" && mandatoryReviewsError("reviewer", body)) return AGENT_SPAWN_LINEAGE_ERROR;
  return null;
}

export function authenticatedAgentSpawnCaller(
  req: Pick<NextRequest, "headers">,
  src: unknown,
  registry: AgentRegistry,
): AuthenticatedSpawnCaller | { error: string; status?: number } {
  const capability = req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)?.trim() ?? "";
  const digest = capability && /^[A-Za-z0-9_-]{43}$/.test(capability)
    ? crypto.createHash("sha256").update(capability).digest("hex")
    : "";
  const conversationId = registry.conversationIdForSpawnCapabilityDigest(digest);
  if (conversationId) {
    /* `src` became optional for capability callers (#341): the authenticated
       conversation is the parent either way. When present it must still
       resolve to the caller, so a spoofed selector keeps its rejection. */
    if (src !== undefined && src !== null) {
      const source = typeof src === "string" ? registry.conversationForPath(src.trim()) : null;
      if (!source || source.id !== conversationId) {
        return { error: "src must identify the authenticated caller conversation" };
      }
    }
    const parentConversationId = spawnParentForCaller(conversationId) as ViewerConversationId;
    const canonicalParentId = registry.canonicalConversationId(parentConversationId);
    const seat = activeOrchestratorSeats().find(candidate => candidate.conversationId
      && registry.canonicalConversationId(candidate.conversationId as ViewerConversationId) === canonicalParentId);
    return {
      kind: "agent",
      conversationId,
      liveChildrenCap: seat ? Math.max(AGENT_SPAWN_LIVE_CHILD_CAP, effectiveWorkerLimit(seat.project).value) : AGENT_SPAWN_LIVE_CHILD_CAP,
      ...(parentConversationId !== conversationId ? { parentConversationId } : {}),
    };
  }
  try {
    if (matchesOperatorSpawnCapability(capability)) {
      return { kind: "operator", conversationId: null, liveChildrenCap: undefined };
    }
  } catch (error) {
    if (error instanceof OperatorSpawnCapabilityError) return { error: error.message, status: 503 };
    throw error;
  }
  return { error: `Agent spawn requests require ${VIEWER_SPAWN_CAPABILITY_HEADER}: $LLV_SPAWN_CAPABILITY from the caller launch.` };
}
