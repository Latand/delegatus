import { selfUpdateService } from "@/lib/selfUpdate/instance";
import { checkoutDeployments } from "@/lib/selfUpdate/deployments";
import { statePath } from "@/lib/configDir";
import { recordSeatDeploymentAdmission } from "@/lib/orchestrator/seatDeployments";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { matchesOperatorSpawnCapability } from "@/lib/agent/operatorCapability";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { readRetirementStatus } from "@/lib/runtime/structuredHostRetirementStatus";

import { isCanonicalBranchRef } from "@/lib/runtime/canonicalRevision";
import { parseViewerDeploymentListCursor, VIEWER_DEPLOYMENT_CURSOR_RESTART, viewerDeploymentPage } from "@/lib/runtime/contracts";
import { RuntimeHostUnavailableError, runtimeHostClient, runtimeHostRequestHealth } from "@/lib/runtime/client";
import { DeploymentRuntimeUnavailableError, requestViewerDeployment } from "@/lib/runtime/deploymentRuntime";
import { structuredStartupStatus } from "@/lib/runtime/startupStatus";
import { runtimeEventsRolledBack, RUNTIME_PLANE_ABSENT } from "@/lib/runtime/flags";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { authenticatedAgentSpawnCaller } from "@/app/api/spawn/admission";
import { agentRegistry } from "@/lib/agent/registry";
import { ProactiveExecutionFenced } from "@/lib/tasks/proactiveExecution";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const DEFAULT_LIST_LIMIT = 25;
const MAX_LIST_LIMIT = 100;

function deploymentListLimit(request: NextRequest): number {
  const rawLimit = request.nextUrl.searchParams.get("limit");
  // Legacy journal-projection readers omit the limit. Keep the largest bounded
  // page for them; MCP readers explicitly request their smaller default.
  if (rawLimit === null) return MAX_LIST_LIMIT;
  const parsedLimit = rawLimit && /^\d+$/.test(rawLimit)
    ? Number(rawLimit)
    : DEFAULT_LIST_LIMIT;
  return Math.max(1, Math.min(MAX_LIST_LIMIT, parsedLimit));
}

export async function GET(request: NextRequest): Promise<NextResponse> {
  if (runtimeEventsRolledBack()) {
    return NextResponse.json(
      { error: "runtime events are disabled", code: RUNTIME_PLANE_ABSENT },
      { status: 503 },
    );
  }
  const startup = structuredStartupStatus();
  const startupDetails = startup && (startup.state === "failed" || startup.phase !== "waiting for structured startup")
    ? { structuredHostStartup: startup } : {};
  const decision = await selfUpdateService().decide();
  if (decision.mode === "checkout" || decision.mode === "package") {
    await selfUpdateService().snapshot();
    // The same page the host answers: newest first, a keyset cursor, and
    // hasMore beside nextCursor, which deployment_status requires of both.
    let cursor: ReturnType<typeof parseViewerDeploymentListCursor>;
    try { cursor = parseViewerDeploymentListCursor(request.nextUrl.searchParams.get("cursor") ?? undefined); }
    catch (error) { return NextResponse.json({ error: (error as Error).message }, { status: 400 }); }
    try {
      const page = viewerDeploymentPage(checkoutDeployments(statePath("self-update")), deploymentListLimit(request), cursor,
        request.nextUrl.searchParams.get("compact") === "true");
      return NextResponse.json({ count: page.deployments.length, ...page, ...startupDetails });
    } catch (error) { return NextResponse.json({ error: error instanceof Error ? error.message : "Deployment ledger unavailable" }, { status: 503 }); }
  }
  const client = runtimeHostClient();
  if (!client) {
    return NextResponse.json(
      { error: "runtime host socket is unavailable", code: RUNTIME_PLANE_ABSENT },
      { status: 503 },
    );
  }
  const limit = deploymentListLimit(request);
  try {
    const page = await client.listViewerDeployments!({ limit,
      ...(request.nextUrl.searchParams.has("cursor") ? { cursor: request.nextUrl.searchParams.get("cursor")! } : {}),
      compact: request.nextUrl.searchParams.get("compact") === "true",
    });
    return NextResponse.json({
      count: page.deployments.length,
      ...page,
      runtimeHostRequests: runtimeHostRequestHealth(),
      ...startupDetails,
    });
  } catch (error) {
    return NextResponse.json(
      {
        error: error instanceof Error ? error.message : "runtime host is unavailable",
        runtimeHostRequests: runtimeHostRequestHealth(),
      },
      // A stale cursor is the caller's to restart; retrying it never succeeds.
      { status: error instanceof Error && (error.message === "deployment list cursor is invalid" || error.message === VIEWER_DEPLOYMENT_CURSOR_RESTART) ? 400 : 503 },
    );
  }
}

/**
 * #795 — the deploy door for HTTP callers, at parity with the MCP binding and
 * the raw runtime-host socket: the same request shape (a deploy target and an
 * idempotency key), the same admission, the same serialized coordinator.
 *
 * The deploy DECISION belongs to the designated agent and is enforced where
 * that agent acts — the deploy binding derives authority from the
 * server-attributed designated-seat identity. No confirmation proof exists
 * anywhere anymore, so nothing here forwards or verifies one.
 *
 * A request names its target one of two ways. `revision` names a commit by full SHA or unique tracked-branch prefix:
 * an exact-SHA deployment ships one immutable commit, and "deploy whatever the
 * host picks" is not a request. `ref` names a branch of the canonical
 * repository (#1033) and the host resolves it to a commit machine-to-machine,
 * so no caller has to carry a SHA through its own notes — the mangled tail in
 * #1032 deployed a revision that never existed for six hours. Either way the
 * ledger records the exact resolved SHA.
 */
export async function POST(request: NextRequest): Promise<NextResponse> { return deploymentPost(request, false); }

/** Also mounted as POST /deployments/reconcile. An older Viewer has no such
 * route and therefore cannot mistake reconciliation for deployment admission. */
export async function PATCH(request: NextRequest): Promise<NextResponse> { return deploymentPost(request, true); }

class AgentDeploymentRefused extends Error {}

async function deploymentPost(request: NextRequest, reconcileOnly: boolean): Promise<NextResponse> {
  const rejection = rejectCrossOrigin(request);
  if (rejection) return rejection;
  if (request.nextUrl.searchParams.get("kind") === "host-retirement") {
    // The MCP process attributes its own session before using this existing
    // trusted control credential. A browser or a worker capability cannot
    // assert the identity in this internal read envelope.
    if (!matchesOperatorSpawnCapability(request.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER) ?? "")) {
      return NextResponse.json({ error: "retirement observation requires authenticated MCP attribution" }, { status: 403 });
    }
    const parsed = retirementReadSchema.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({ error: "invalid retirement observation request" }, { status: 400 });
    const { authentication, ...query } = parsed.data;
    try { return NextResponse.json(readRetirementStatus(query, authentication)); }
    catch (error) {
      return NextResponse.json({ error: error instanceof Error ? error.message : "retirement observation unavailable" }, { status: 403 });
    }
  }
  if (runtimeEventsRolledBack()) {
    return NextResponse.json(
      { error: "runtime events are disabled", code: RUNTIME_PLANE_ABSENT },
      { status: 503 },
    );
  }
  let body: { trackedRevision?: unknown; approvedRevision?: unknown; revision?: unknown; ref?: unknown; idempotencyKey?: unknown; reconcileOnly?: unknown };
  try { body = await request.json() as typeof body; }
  catch { return NextResponse.json({ error: "invalid JSON" }, { status: 400 }); }
  if (typeof body.idempotencyKey !== "string") return NextResponse.json({ error: "idempotencyKey is required" }, { status: 400 });
  if (reconcileOnly) body.reconcileOnly = true;
  if (body.reconcileOnly !== undefined && typeof body.reconcileOnly !== "boolean") return NextResponse.json({ error: "invalid reconciliation flag" }, { status: 400 });
  if ([body.ref, body.revision, body.trackedRevision].filter(value => value !== undefined).length > 1) {
    return NextResponse.json(
      { error: "a deployment names either revision or ref, not both", reason: "target_ambiguous" },
      { status: 400 },
    );
  }
  let target: { revision: string } | { ref: string } | { trackedRevision: string; approvedRevision?: string };
  if (body.approvedRevision !== undefined && (body.trackedRevision === undefined || typeof body.approvedRevision !== "string" || !/^[0-9a-f]{40}$/.test(body.approvedRevision))) {
    return NextResponse.json({ error: "a grant requires a tracked target and a full approved SHA" }, { status: 400 });
  }
  if (body.ref !== undefined) {
    if (typeof body.ref !== "string" || !isCanonicalBranchRef(body.ref)) {
      return NextResponse.json(
        { error: "ref must name a canonical repository branch as refs/heads/<branch>", reason: "ref_invalid" },
        { status: 400 },
      );
    }
    target = { ref: body.ref };
  } else {
    const requested = body.trackedRevision ?? body.revision;
    if (typeof requested !== "string" || !/^[0-9a-f]{7,40}$/i.test(requested)) {
      return NextResponse.json(
        { error: "revision must be a commit SHA or prefix of at least 7 characters", reason: "revision_invalid" },
        { status: 400 },
      );
    }
    target = body.trackedRevision === undefined ? { revision: requested.toLowerCase() }
      : { trackedRevision: requested.toLowerCase(), ...(typeof body.approvedRevision === "string" ? { approvedRevision: body.approvedRevision } : {}) };
  }

  try {
    const authorize = () => {
      if (!request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return;
      const registry = agentRegistry();
      const caller = authenticatedAgentSpawnCaller(request, undefined, registry);
      if ("error" in caller) throw new ProactiveExecutionFenced(caller.error);
      if (caller.kind === "agent") throw new AgentDeploymentRefused("an agent requests a deployment through deploy_exact_sha");
    };
    authorize();
    const service = selfUpdateService();
    const decision = await service.decide();
    authorize();
    if (decision.mode !== "managed") {
      const receipt = await service.deployRevision({ ...target, idempotencyKey: body.idempotencyKey, ...(body.reconcileOnly === true ? { reconcileOnly: true } : {}) }, authorize);
      await recordSeatDeploymentAdmission(body.idempotencyKey, receipt).catch(error => {
        console.error("[deploy admission] could not record the seat wake", error);
      });
      return NextResponse.json(receipt, { status: receipt.state === "accepted" ? 202 : 409 });
    }
    if (body.approvedRevision !== undefined && body.reconcileOnly !== true
      && !await service.updateGrantMayReplayOrAdmit(body.approvedRevision as string, body.idempotencyKey)) {
      return NextResponse.json({ error: "the approved revision is no longer the newest verified update", code: "deploy_revision_refused",
        outcome: "not-executed", evidence: "not-admitted", retryable: false }, { status: 422 });
    }
    authorize();
    const receipt = await requestViewerDeployment({ ...target, idempotencyKey: body.idempotencyKey, ...(body.reconcileOnly === true ? { reconcileOnly: true } : {}) }, authorize);
    await recordSeatDeploymentAdmission(body.idempotencyKey, receipt).catch(error => {
      console.error("[deploy admission] could not record the seat wake", error);
    });
    return NextResponse.json(receipt, { status: receipt.state === "busy" ? 409 : 202 });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "deploy_revision_refused") {
      return NextResponse.json({ error: error.message, code: error.code, outcome: "not-executed",
        evidence: "not-admitted", nextAction: "new-request-permitted", retryable: false }, { status: 422 });
    }
    if (error instanceof Error && "code" in error && error.code === "deploy_admission_timeout") {
      return NextResponse.json({ error: error.message, code: error.code, outcome: "not-executed",
        evidence: "not-admitted", nextAction: "retry-same-key", retryable: true }, { status: 409 });
    }
    if (error && typeof error === "object" && "code" in error && error.code === "deploy_attempt_superseded") {
      return NextResponse.json({ error: "This admission attempt was refused before execution. Retry with the same request key.",
        code: "deploy_attempt_superseded", outcome: "not-executed", evidence: "not-admitted", nextAction: "retry-same-key", retryable: true }, { status: 409 });
    }
    // The service is shared through globalThis by independently bundled Next
    // entry points. Its Error constructor can belong to a different bundle.
    if (error && typeof error === "object" && "code" in error && error.code === "deploy_not_admitted") {
      return NextResponse.json({ error: "Deployment was not admitted; this request key is permanently closed. A new key is permitted.", code: "deploy_not_admitted", outcome: "not-executed", evidence: "not-admitted", retryable: false, nextAction: "new-request-permitted" }, { status: 409 });
    }
    if (error instanceof AgentDeploymentRefused) {
      return NextResponse.json({ error: error.message, code: "deploy_caller_not_designated" }, { status: 403 });
    }
    if (error instanceof ProactiveExecutionFenced) return NextResponse.json({ error: error.message }, { status: 403 });
    if (error instanceof DeploymentRuntimeUnavailableError) {
      return NextResponse.json(
        { error: error.message, code: RUNTIME_PLANE_ABSENT },
        { status: 503 },
      );
    }
    const status = error instanceof Error && error.message === "idempotency-conflict" || error instanceof RuntimeHostUnavailableError && error.code === "idempotency-conflict" ? 409 : 503;
    return NextResponse.json({ error: error instanceof Error ? error.message : "viewer deployment request failed" }, { status });
  }
}

const retirementReadSchema = z.object({
  project: z.string().min(1).max(256),
  limit: z.number().int().min(1).max(100),
  cursor: z.string().min(1).max(512).optional(),
  authentication: z.union([
    z.object({ conversationId: z.string().min(1).max(256), seatProject: z.string().min(1).max(256) }).strict(),
    z.object({ conversationId: z.string().min(1).max(256), launchId: z.string().min(1).max(256) }).strict(),
  ]),
}).strict();
