import { publicationChallengeFor } from "@/lib/pipelines/publicationGrant";
import { workspaceRecords } from "@/lib/team/workspaceRecords";
import { briefWarningAnswer, briefWarnings } from "@/lib/pipelines/briefWarnings";
import { assertWorkspaceProject, assertWorkspaceReadProject, WorkspaceRefusal, workspaceRoute } from "@/lib/team/workspaceRoute";
import { NextRequest, NextResponse } from "next/server";

import { recordOperatorRequest } from "@/lib/activity/requestLedger";
import { authenticatedAgentSpawnCaller } from "@/app/api/spawn/admission";
import { agentRegistry } from "@/lib/agent/registry";
import { directOperatorActivityAuthority, requireOperatorAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { OPERATOR_PAUSE_RESUME_ACTOR, type PauseResumeActor } from "@/lib/pauseResumeActor";
import { registryIdentities, revokedSeatPipelineRefusal, SeatRevocationStoreUnavailableError } from "@/lib/orchestrator/seatAuthority";
import { activeOrchestratorSeats } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { carryingTaskWorkLinks, pipelineWorkLinks, withBoardPublication } from "@/lib/forge/resolve";
import type { ResolvedWorkLinks } from "@/lib/forge/workLinks";
import { requestPipelineTick } from "@/lib/pipelines/controllerSignal";
import { readPipelineCreationReceipt } from "@/lib/pipelines/creationQueue";
import { getPipeline, patchPipeline, type PipelineCloseReport, type PipelinePatchResult } from "@/lib/pipelines/engine";
import type { LegacyReviewPreview } from "@/lib/pipelines/legacyReviewDefinition";
import { loadPipelines, pipelineRevision } from "@/lib/pipelines/store";
import { loadTasks } from "@/lib/tasks/store";
import { graphDigest, stageDigests } from "@/lib/pipelines/stageDigest";
import { PIPELINE_ACTIONS, type PatchPipelineRequest, type Pipeline, type PipelineAction, type PipelineGraphEdit, type PipelineGuardErrorCode, type PipelineGuardField, type PipelineRepoPreflightErrorCode } from "@/lib/pipelines/types";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import type { ENGINE_NOT_CONNECTED, EngineNotConnectedDetails } from "@/lib/accounts/engineConnection";
import { StoreBusyBeforeAdmissionError } from "@/lib/state/fileTransaction";
import type { ApiError } from "@/lib/types";
import { refuseAnonymous, teamActor } from "@/lib/team";
import { TeamError } from "@/lib/team/members";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const ACTIONS = new Set<PipelineAction>(PIPELINE_ACTIONS);

const CONTROLLER_ACTIONS = new Set<PipelineAction>(["start", "resume", "retry-stage", "skip-stage", "resolve-decision", "continue-review", "accept-head", "retry-merge", "set-merge-hold"]);

type PipelineApiError = ApiError & {
  code?: TeamError["code"] | "workspace_forbidden" | "RUNTIME_SWITCH_IN_PROGRESS" | "STAGE_ALREADY_REPORTED" | "ATTEMPT_STARTING" | "RUNTIME_SWITCH_UNAVAILABLE" | PipelineRepoPreflightErrorCode | PipelineGuardErrorCode | "store_busy" | typeof ENGINE_NOT_CONNECTED
    | "WORK_LINK_INVALID" | "WORK_LINK_AUTO" | "WORK_LINK_LIMIT" | "orchestrator_seat_revoked" | "orchestrator_seat_authority_unavailable" | "TASK_RUNS_ELSEWHERE" | "STAGE_KIND_RETIRED" | "PIPELINE_ARCHIVED";
  /** With ENGINE_NOT_CONNECTED: the stage, role and engine (#1876). */
  details?: EngineNotConnectedDetails;
  /** #1766: set when the registry lock refused before the action was admitted,
      so the identical request may be repeated. */
  retryable?: true;
  field?: "repoDir" | PipelineGuardField;
  path?: string;
  /** Present when a close was refused: the hosts it stopped and the one it could not. */
  close?: PipelineCloseReport;
  /** Present when a legacy review conversion was refused: the editable preview. */
  legacyReviewPreview?: LegacyReviewPreview;
};

function pipelineControlAdmission(req: NextRequest): { actor: PauseResumeActor } | { refusal: NextResponse<PipelineApiError> } {
  if (!req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)) return { actor: OPERATOR_PAUSE_RESUME_ACTOR };
  const registry = agentRegistry();
  const caller = authenticatedAgentSpawnCaller(req, undefined, registry);
  if ("error" in caller) return { refusal: NextResponse.json({ error: caller.error }, { status: caller.status ?? 403 }) };
  if (caller.kind === "operator") return { actor: OPERATOR_PAUSE_RESUME_ACTOR };
  try {
    const revoked = revokedSeatPipelineRefusal(caller.conversationId, registryIdentities);
    if (revoked) return { refusal: NextResponse.json({ error: revoked, code: "orchestrator_seat_revoked" }, { status: 403 }) };
    return { actor: { kind: "agent", conversationId: caller.conversationId, role: null } };
  } catch (error) {
    if (error instanceof SeatRevocationStoreUnavailableError) {
      return { refusal: NextResponse.json({ error: error.message, code: "orchestrator_seat_authority_unavailable", retryable: true }, { status: 503 }) };
    }
    throw error;
  }
}

function pipelineCallerProven(req: NextRequest) {
  return Boolean(req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER)) || directOperatorActivityAuthority(req).ok;
}

async function workspaceGET(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse<{ ok: true; pipeline: Pipeline; publicationRetryChallenge?: string; revision: string; stageDigests: Record<string, string>; graphDigest: string } | ApiError>> {
  const { id } = await ctx.params;
  try {
    let pipeline = getPipeline(id);
    if (!pipeline) {
      const read = await readPipelineCreationReceipt(id);
      pipeline = getPipeline(id);
      if (!pipeline) {
        if (read.kind !== "found") return read.kind === "unavailable"
          ? NextResponse.json({ error: "creation status unavailable" }, { status: 503 })
          : NextResponse.json({ error: "pipeline not found" }, { status: 404 });
        assertWorkspaceReadProject(req, read.receipt.project);
        return NextResponse.json({ error: read.receipt.state === "queued" ? "creation queued" : "creation refused",
          code: read.receipt.state === "queued" ? "pipeline_queued" : "pipeline_creation_refused",
          queuedCreation: { ...read.receipt, taskIds: workspaceRecords(req).taskIds(read.receipt.taskIds) } }, { status: 404 });
      }
    }
    /* #1695 C7 and graph slice 1: the digests a guarded graph edit names as
       `expectedStageDigest` — a stage's for override-stage and set-edge, the
       whole plan's for add-stage, remove-stage and reorder-stage. */
    const { project } = pipeline;
    assertWorkspaceReadProject(req, project);
    const warnings = briefWarnings(pipeline);
    const retrySha = req.nextUrl.searchParams.get("publicationRetrySha") ?? undefined;
    const publicationRetryChallenge = publicationChallengeFor(pipeline, () => {
      const admission = pipelineControlAdmission(req);
      if ("refusal" in admission || !pipelineCallerProven(req) || refuseAnonymous(teamActor(req))) return null;
      assertWorkspaceProject(req, project);
      return admission.actor;
    }, retrySha);
    return NextResponse.json({ ok: true, pipeline: workspaceRecords(req).lane(withBoardPublication(pipeline)), publicationRetryChallenge, ...(warnings.length ? { briefWarnings: warnings } : {}), revision: pipelineRevision(pipeline), stageDigests: stageDigests(pipeline.stages), graphDigest: graphDigest(pipeline.stages) });
  } catch (error) {
    if (error instanceof WorkspaceRefusal) throw error;
    return NextResponse.json({ error: error instanceof Error ? error.message : "pipeline registry unreadable" }, { status: 500 });
  }
}

async function workspacePATCH(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse<{ ok: true; pipeline: Pipeline; revision: string; close?: PipelineCloseReport; graphEdit?: PipelineGraphEdit; convertedStages?: PipelinePatchResult["convertedStages"]; legacyReview?: PipelinePatchResult["legacyReview"]; workLinks?: ResolvedWorkLinks; taskWorkLinks?: Record<string, ResolvedWorkLinks> } | PipelineApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const admission = pipelineControlAdmission(req);
  if ("refusal" in admission) return admission.refusal;
  const human = teamActor(req);
  const anonymous = refuseAnonymous(human);
  if (anonymous) return anonymous;
  let body: PatchPipelineRequest;
  try {
    const raw = await req.json();
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return NextResponse.json({ error: "request body must be an object" }, { status: 400 });
    body = raw as PatchPipelineRequest;
  } catch {
    return NextResponse.json({ error: "invalid JSON" }, { status: 400 });
  }
  if (!ACTIONS.has(body.action)) {
    return NextResponse.json({ error: `unknown pipeline action (allowed: ${PIPELINE_ACTIONS.join(", ")})` }, { status: 400 });
  }
  const { id } = await ctx.params;
  if (body.action === "update-draft" && body.repoDir !== undefined) {
    const authority = requireOperatorAuthority(req);
    if (!authority.ok) return NextResponse.json({ error: authority.error }, { status: authority.status });
  }
  try {
    // A replacement summary needs a verified operator or an attributed agent.
    if (body.action === "publish" && body.prSummary !== undefined && admission.actor.kind === "operator") {
      const authority = directOperatorActivityAuthority(req);
      if (!authority.ok) return NextResponse.json({ error: authority.error }, { status: authority.status });
    }
    // publish passes the admitted caller; the engine decides what it may accept.
    // Admission alone names a capability-free local caller the operator, so the
    // engine also learns whether that is proven: a held publication retry needs it.
    // An omitted capability proves no operator waiver. Capabilities were
    // authenticated above; a capability-free skip needs direct user authority.
    let skipActor = body.action === "skip-stage" && !req.headers.get(VIEWER_SPAWN_CAPABILITY_HEADER) && !directOperatorActivityAuthority(req).ok ? null : admission.actor;
    if (body.action === "skip-stage" && skipActor?.kind === "agent" && skipActor.conversationId) {
      const registry = agentRegistry();
      const pipeline = getPipeline(id);
      const caller = registry.canonicalConversationId(skipActor.conversationId as `conversation_${string}`);
      const isSeat = pipeline && activeOrchestratorSeats().some(seat => seat.conversationId
        && canonicalProject(seat.project) === canonicalProject(pipeline.project)
        && registry.canonicalConversationId(seat.conversationId as `conversation_${string}`) === caller);
      if (isSeat) skipActor = { ...skipActor, role: "orchestrator", designatedSeat: true };
    }
    const actor = body.action === "set-merge-hold" || body.action === "retry-merge"
      ? admission.actor.kind === "agent" || directOperatorActivityAuthority(req).ok ? admission.actor : null
      : body.action === "skip-stage" ? skipActor
      : body.action === "resolve-decision" || body.action === "retry-stage" || body.action === "continue-review" || body.action === "accept-head" || body.action === "override-stage"
      || body.action === "publish"
      ? admission.actor
      : undefined;
    const callerProven = pipelineCallerProven(req);
    const result = await patchPipeline(id, body, undefined, actor, undefined, human.kind === "member" ? human.memberId : undefined, callerProven);
    if (!result.pipeline) return NextResponse.json({
      error: result.error ?? "could not update pipeline",
      /* A malformed guard names its field without a code: each travels on its own. */
      ...(result.code ? { code: result.code } : {}),
      ...(result.field ? { field: result.field } : {}),
      ...(result.path ? { path: result.path } : {}),
      ...(result.details ? { details: result.details } : {}),
      /* #1026: a draft stage edit runs the same batched stage validation the
         create path does, so its caller gets the same field-level list. */
      ...(result.violations?.length ? { violations: result.violations } : {}),
      ...(result.close ? { close: result.close } : {}),
      ...(result.legacyReviewPreview ? { legacyReviewPreview: result.legacyReviewPreview } : {}),
    }, { status: result.status ?? 400 });
    if (CONTROLLER_ACTIONS.has(body.action)) requestPipelineTick();
    /* The operator's answer to a decision is a request to the lane; an
       agent's answer (named by its capability) is not recorded. */
    if (body.action === "resolve-decision" && directOperatorActivityAuthority(req).ok) {
      recordOperatorRequest(req, {
        kind: "decision",
        idempotencyKey: result.decisionAnswer ? `decision:${result.pipeline.id}:${result.decisionAnswer.clientRequestId}` : null,
        project: result.pipeline.project,
      });
    }
    const records = workspaceRecords(req);
    return NextResponse.json({ ok: true, pipeline: records.lane(withBoardPublication(result.pipeline)), ...records.answer(result.pipeline.project, { ...briefWarningAnswer(result), revision: pipelineRevision(result.pipeline), ...(result.decisionAnswer ? { decisionAnswer: result.decisionAnswer, replayed: result.replayed } : {}), ...(result.reviewContinuation ? { reviewContinuation: result.reviewContinuation, replayed: result.replayed } : {}), ...(result.reviewAcceptance ? { reviewAcceptance: result.reviewAcceptance, replayed: result.replayed } : {}), ...(result.legacyReviewPreview ? { legacyReviewPreview: result.legacyReviewPreview } : {}), ...(result.legacyReviewConversion ? { legacyReviewConversion: result.legacyReviewConversion, replayed: result.replayed } : {}), ...(result.close ? { close: result.close } : {}), ...(result.graphEdit ? { graphEdit: result.graphEdit } : {}), ...(result.runtimeSwitch !== undefined ? { runtimeSwitch: result.runtimeSwitch, replayed: result.replayed, appliedNow: result.appliedNow } : {}), ...(result.convertedStages?.length ? { convertedStages: result.convertedStages } : {}), ...(result.legacyReview?.length ? { legacyReview: result.legacyReview } : {}), ...(body.action === "attach-link" || body.action === "detach-link" ? {
      workLinks: pipelineWorkLinks(result.pipeline),
      /* The task cards that aggregate this pipeline redraw from the same answer. */
      taskWorkLinks: carryingTaskWorkLinks(result.pipeline, records.tasks(loadTasks()), records.lanes(loadPipelines())),
    } : {}) }, { id: result.pipeline.id }) });
  } catch (error) {
    if (error instanceof TeamError) return NextResponse.json({ error: error.message, code: error.code }, { status: error.status });
    /* #1766: nothing was admitted, so the same action may be repeated. */
    if (error instanceof StoreBusyBeforeAdmissionError) {
      return NextResponse.json({ error: error.message, code: "store_busy", retryable: true }, { status: 503 });
    }
    return NextResponse.json({ error: error instanceof Error ? error.message : "could not update pipeline" }, { status: 500 });
  }
}

async function workspaceDELETE(
  req: NextRequest,
  ctx: { params: Promise<{ id: string }> },
): Promise<NextResponse<{ ok: true; pipeline: Pipeline } | ApiError>> {
  const rejection = rejectCrossOrigin(req);
  if (rejection) return rejection;
  const admission = pipelineControlAdmission(req);
  if ("refusal" in admission) return admission.refusal;
  const { id } = await ctx.params;
  try {
    const result = await patchPipeline(id, { action: "delete" });
    if (!result.pipeline) return NextResponse.json({ error: result.error ?? "could not delete pipeline" }, { status: result.status ?? 400 });
    return NextResponse.json({ ok: true, pipeline: workspaceRecords(req).lane(withBoardPublication(result.pipeline)) });
  } catch (error) {
    return NextResponse.json({ error: error instanceof Error ? error.message : "could not delete pipeline" }, { status: 500 });
  }
}

export const GET = workspaceRoute("/api/pipelines/[id]", workspaceGET);

export const PATCH = workspaceRoute("/api/pipelines/[id]", workspacePATCH);

export const DELETE = workspaceRoute("/api/pipelines/[id]", workspaceDELETE);
