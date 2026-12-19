import { publicationSides } from "./side";
import { reachForMaterials } from "@/lib/artifact/materialGit";
import { nativeFormMediaUrl } from "./mediaGrant";
import { acceptNativeRelayHandoff, nativeRelayConversation } from "@/lib/orchestrator/nativeRelayHandoff";
import { legatusFormReceiptScope, legatusFormTarget } from "./legatusRead";
import { prototypePublishSchema } from "./input";
import { resolveIssueReportDigest, readIssueReportPreview } from "@/lib/issueReports/store";
import { issueReportApprovalForm } from "@/lib/issueReports/approvalForm";
import { operatorLocale } from "@/lib/operator/settings";
import { NextRequest, NextResponse } from "next/server";
import { rejectCrossOrigin } from "@/lib/sameOrigin";
import { keysOwnerRequest } from "@/lib/keys/access";
import { operatorSecretRequests, operatorSecretRequestsAcross } from "@/lib/secretRequests/operatorRead";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { refuseAnonymous, teamActor } from "@/lib/team";
import { parsePrototypeInput, PrototypeError } from "./input";
import { prototypeCriticGate, criticRefusal } from "./criticGate";
import { findPrototypeRound, publishPrototype, withPrototypeState, resolvePrototypeReviewId } from "./store";
import { operatorDecisions, operatorDecisionsAcross, readPrototypeReviews, readSeatRounds, readFormRound } from "./read";
import { findSeatRound, loadSeatRounds } from "./seatRounds";
import { loadTasksForList } from "@/lib/tasks/store";
import { browserDecisionActor, decidePrototype, refreshPrototypeDelivery, prototypeDelivery, type PrototypeDelivery, type PrototypeDeliveryPorts } from "./decision";
import { prototypeWorld, taskForPrototype, prototypeProjectReceiptScope, PROTOTYPE_RECEIPT_SCOPE_HEADER, type PrototypeCaller, type PrototypeWorld } from "./world";
import { deliverPrototypeDecision } from "./deliveryWorker";
import { operatorFormDeadline, type FormDeadlineOperatorAction } from "./formDeadlines";
import { runsElsewhere } from "@/lib/links/linked";
import type { DecidePrototypeInput } from "./types";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { canonicalProject } from "@/lib/projects/aliases";
import { postPrototypeReviewToTelegram } from "./telegramPost";
import { isTelegramDestinationConfigurationReason, safeTelegramPost } from "./telegramPostFailure";
import { ownerReviewDestination } from "@/lib/externalRelay/telegramPublication";

/** The operator's answer-timer actions on the decisions route (build plan, slice 5). */
const FORM_DEADLINE_OPERATOR_ACTIONS: readonly FormDeadlineOperatorAction[] = ["extend", "cancel", "restore"];

class PrototypeSeatAuthorityError extends PrototypeError {
  constructor() { super("taskless forms require the current authorized seat", 403); }
}

class PrototypeReceiptScopeError extends PrototypeError {
  constructor() { super("prototype receipt identity changed", 403); }
}

/** Bind the actual target to the identity that admitted its MCP receipt. */
function assertPrototypeReceiptScope(request: NextRequest, caller: PrototypeCaller, taskId: string | null): void {
  const expected = request.headers.get(PROTOTYPE_RECEIPT_SCOPE_HEADER);
  if (expected !== null && (!caller.conversationId || !caller.project
    || expected !== encodeURIComponent(prototypeProjectReceiptScope(caller.conversationId, taskId, caller.project)))) throw new PrototypeReceiptScopeError();
}

export function prototypeFailure(error: unknown, route = "prototype review"): NextResponse {
  if (error instanceof PrototypeReceiptScopeError) return NextResponse.json({
    error: error.message, code: "workspace_forbidden", check: "prototype-receipt-scope",
  }, { status: error.status });
  if (error instanceof PrototypeSeatAuthorityError) return NextResponse.json({
    error: error.message, code: "workspace_forbidden", check: "prototype-seat-authority",
  }, { status: error.status });
  const ambiguous = error instanceof PrototypeError && (error as { code?: string }).code === "short_id_ambiguous";
  if (!(error instanceof PrototypeError)) console.error(`[prototype review] ${route}`, error);
  return NextResponse.json({
    error: error instanceof PrototypeError ? error.message : "prototype review is unavailable",
    ...(ambiguous ? { code: "short_id_ambiguous", field: "reviewId", retryable: false, candidates: (error as { candidates?: string[] }).candidates } : {}),
  }, { status: error instanceof PrototypeError ? error.status : 503 });
}
/** The same project fence as reads, resolved by round for taskless forms too. */
function resendTarget(request: NextRequest, reviewId: unknown, world: PrototypeWorld) {
  if (typeof reviewId !== "string" || !/^pr_[a-f0-9]{7,32}$/i.test(reviewId)) throw new PrototypeError("invalid reviewId");
  const caller = world.caller(request);
  const rounds = [...loadTasksForList().flatMap(task => task.prototypeReviews ?? []), ...loadSeatRounds()]
    .filter(round => !caller.conversationId || (caller.project && canonicalProject(round.project) === canonicalProject(caller.project)));
  reviewId = resolvePrototypeReviewId(rounds, reviewId);
  const task = loadTasksForList().find(t => t.prototypeReviews?.some(r => r.id === reviewId));
  const round = task?.prototypeReviews?.find(r => r.id === reviewId) ?? findSeatRound(String(reviewId));
  if (!round) throw new PrototypeError("review not found", 404);
  if (caller.conversationId && (!caller.project || canonicalProject(round.project) !== canonicalProject(caller.project))) throw new PrototypeError("prototype access is limited to the caller's project", 403);
  if (task) taskForPrototype(task.id, caller, true);
  return { caller, round };
}
export async function resendTelegramPOST(request: NextRequest, world: PrototypeWorld = prototypeWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    const body = await request.json();
    const { round } = resendTarget(request, body?.reviewId, world);
    if (typeof body.clientRequestId !== "string" || !body.clientRequestId.trim() || body.clientRequestId.length > 200) throw new PrototypeError("clientRequestId is required");
    if (round.decision) throw new PrototypeError("Рішення вже збережено. Щоб доставити відповідь поточному координатору, натисніть «Надіслати ще раз» біля стану доставки рішення.", 409);
    // Keep the existing refusal until pairing changes what a resend can do.
    // No post is admitted here; the sender rechecks the destination on retry.
    const previous = round.telegramPost;
    if (previous?.state === "failed" && isTelegramDestinationConfigurationReason(previous.reason)) {
      const destination = ownerReviewDestination();
      if (destination.reason && destination.reason === previous.reason && destination.detail === previous.destinationDetail) {
        return NextResponse.json({ reviewId: round.id, telegramPost: safeTelegramPost(previous) }, { headers: { "cache-control": "private, no-store" } });
      }
    }
    const key = `${round.id}:resend:${body.clientRequestId.trim()}`;
    const telegramPost = await postPrototypeReviewToTelegram(round, key);
    return NextResponse.json({ reviewId: round.id, telegramPost: safeTelegramPost(telegramPost) }, { headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "POST /api/prototype-reviews/telegram"); }
}
/** The project whose designated orchestrator is calling, or null. Only that
    seat may ask without a task (docs/design/operator-decision-forms.md §2.1). */
function seatProject(caller: PrototypeCaller,world: PrototypeWorld): string | null {
  if (!caller.conversationId) return null;
  if (!caller.project || world.orchestrator(caller.project) !== caller.conversationId) throw new PrototypeSeatAuthorityError();
  return caller.project;
}
/** The task a review read is about: the one named, or the caller's pipeline's
    own. A seat that names none reads its own questions (`taskId: null`). */
function readTarget(request: NextRequest,named: unknown,world: PrototypeWorld): { caller: PrototypeCaller; taskId: string | null; seat?: string } {
  const caller = world.caller(request);
  const stage = caller.conversationId ? world.stage(caller.conversationId) : null;
  const taskId = named ?? (stage?.taskIds.length === 1 ? stage.taskIds[0] : null);
  const seat = !stage && named === undefined ? seatProject(caller,world) : null;
  if (seat) { assertPrototypeReceiptScope(request, caller, null); return { caller, taskId: null, seat }; }
  if (typeof taskId !== "string" || !taskId) throw new PrototypeError("taskId is required outside a pipeline bound to one task; a project's orchestrator may omit it to read its own questions");
  taskForPrototype(taskId,caller);
  assertPrototypeReceiptScope(request, caller, taskId);
  return { caller, taskId };
}
/** The task a publication lands on, with every fence a publication passes.
    The project's orchestrator naming no task asks in its own conversation. */
function publicationTarget(request: NextRequest,named: string | undefined,world: PrototypeWorld): { caller: PrototypeCaller; stage: ReturnType<PrototypeWorld["stage"]>; taskId: string | null; seat?: string } {
  const caller = world.caller(request);
  const stage = caller.conversationId ? world.stage(caller.conversationId) : null;
  const seat = !stage && !named ? seatProject(caller,world) : null;
  if (seat) { assertPrototypeReceiptScope(request, caller, null); return { caller, stage, taskId: null, seat }; }
  const taskId = stage ? stage.taskIds[0] : named;
  if (!taskId || (stage && stage.taskIds.length !== 1)) throw new PrototypeError("publication needs exactly one task; a pipeline caller inherits its pipeline's task, and only a project's orchestrator may ask without one");
  if (stage && named && named !== taskId) throw new PrototypeError("pipeline publication is bound to its own task",403);
  const task = taskForPrototype(taskId,caller,true);
  if (stage && canonicalProject(stage.project) !== canonicalProject(task.project)) throw new PrototypeError("pipeline and task projects differ",403);
  assertPrototypeReceiptScope(request, caller, taskId);
  return { caller, stage, taskId };
}
/** Who is asking and about which task, decided exactly as the publication or
    the read itself decides it. The MCP service keys a receipt by this answer
    and asks again before every replay, so a receipt is only ever answered to
    the caller and the task it was made for. */
export async function reviewScopePOST(request: NextRequest,world: PrototypeWorld = prototypeWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    const body = await request.json();
    if (!body || typeof body !== "object" || !["publish", "read", "resend"].includes(body.mode)) throw new PrototypeError("invalid scope request");
    if (body.taskId !== undefined && (typeof body.taskId !== "string" || !body.taskId)) throw new PrototypeError("invalid taskId");
    if (body.mode === "resend") {
      const { caller, round } = await withPrototypeState(() => resendTarget(request, body.reviewId, world));
      if (!caller.conversationId) throw new PrototypeError("caller could not be identified", 403);
      return NextResponse.json({ conversationId: caller.conversationId, taskId: round.taskId, reviewId: round.id });
    }
    const target = await withPrototypeState(() => body.mode === "publish" ? publicationTarget(request,body.taskId,world) : readTarget(request,body.taskId,world));
    if (!target.caller.conversationId) throw new PrototypeError("caller could not be identified",403);
    return NextResponse.json({ conversationId: target.caller.conversationId, taskId: target.taskId,
      project: target.caller.project ? canonicalProject(target.caller.project) : null },{ headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "POST /api/prototype-reviews/scope"); }
}
/** A seat's answered rounds whose message is not yet known delivered take the
    receipt's word before they are read, as a task's rounds do in reviewGET.
    The refresh only reads the receipt; it never sends. */
async function refreshSeatDeliveries(project: string,delivery: PrototypeDelivery): Promise<void> {
  for (const round of loadSeatRounds(project)) if (round.decision && round.decision.delivery.state !== "sent") await refreshPrototypeDelivery(null,round.id,delivery);
}
export async function reviewReadPOST(request: NextRequest,world: PrototypeWorld = prototypeWorld,delivery: PrototypeDelivery = prototypeDelivery): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  try {
    const body = await request.json();
    if (body?.reviewId !== undefined) {
      const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
      if (!acceptNativeRelayHandoff(request, body, "form-read")) throw new PrototypeError("form caller is unavailable", 403);
      const native = nativeRelayConversation(request);
      const caller = native ?? world.caller(request).conversationId;
      const target = legatusFormTarget(caller, body.reviewId, body.taskId);
      const expected = request.headers.get(PROTOTYPE_RECEIPT_SCOPE_HEADER);
      if (expected !== null && (!caller || expected !== encodeURIComponent(legatusFormReceiptScope(caller, target)))) throw new PrototypeReceiptScopeError();
      return NextResponse.json(readFormRound(target.round, native ? (id, kind) => nativeFormMediaUrl(native, target, id, kind) : undefined), { headers: { "cache-control": "private, no-store" } });
    }
    const target = readTarget(request,body?.taskId,world);
    if (target.taskId === null) {
      await refreshSeatDeliveries(target.seat!,delivery);
      return NextResponse.json(readSeatRounds(target.seat!),{ headers: { "cache-control": "private, no-store" } });
    }
    return reviewGET(request,target.taskId,world);
  } catch (error) { return prototypeFailure(error, "POST /api/prototype-reviews/read"); }
}
export async function publishPOST(request: NextRequest,world: PrototypeWorld = prototypeWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    let raw = await request.json();
    if (raw?.issueReport !== undefined) {
      if (!prototypePublishSchema.safeParse(raw).success || raw.taskId !== undefined || raw.title !== undefined || raw.questions !== undefined || raw.variants !== undefined || raw.dir !== undefined) throw new PrototypeError("issueReport is used alone with clientRequestId and issueReportRecommend");
      const target = await withPrototypeState(() => publicationTarget(request, undefined, world));
      if (target.taskId !== null || !target.seat) throw new PrototypeError("only the designated seat asks for issue-report approval", 403);
      const result = await resolveIssueReportDigest(raw.issueReport);
      if (result.kind === "ambiguous") return NextResponse.json({ error: "issueReport is ambiguous; pass more characters", code: "short_id_ambiguous", field: "issueReport", candidates: result.candidates }, { status: 409 });
      const preview = result.kind === "match" ? readIssueReportPreview(result.value) : null;
      if (!preview) throw new PrototypeError("issue-report preview not found", 404);
      raw = { clientRequestId: raw.clientRequestId, ...issueReportApprovalForm(preview, operatorLocale() ?? "en", raw.issueReportRecommend) };
    }
    const input = parsePrototypeInput(raw);
    const { caller, stage, taskId, seat } = await withPrototypeState(() => publicationTarget(request,input.taskId,world));
    if (taskId === null && !input.questions?.length) throw new PrototypeError("a decision asked without a task is a form: give it 1–7 questions");
    let critic;
    if (input.variants?.length) {
      const gate = await withPrototypeState(() => prototypeCriticGate(stage?.source.pipelineId ? world.pipeline(stage.source.pipelineId) : null, stage?.source.stageId ?? ""));
      if (!gate.ok) throw new PrototypeError(criticRefusal(gate.missing), 409);
      critic = gate.pass;
    }
    const round = await publishPrototype(input,taskId,stage?.source ?? { conversationId: caller.conversationId },seat,critic);
    await postPrototypeReviewToTelegram(round);
    return NextResponse.json({ reviewId: round.id, taskId, project: round.project, title: round.title, variants: round.variants.length,
      ...(round.critic ? { critic: { stageId: round.critic.stageId, attempt: round.critic.attempt, outcome: round.critic.outcome } } : {}),
      ...(round.questions ? { questions: round.questions.length } : {}),
      frames: round.variants.reduce((n,v) => n + v.frames.length,0), videos: round.variants.reduce((n,v) => n + v.videos.length,0) });
  } catch (error) { return prototypeFailure(error, "POST /api/prototype-reviews"); }
}
/** A read reports the decision's delivery as the background delivery last left it, and never waits on it. */
export async function reviewGET(request: NextRequest,taskId: string,world: PrototypeWorld = prototypeWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    if (request.nextUrl.searchParams.getAll("materialReach").length > 1) throw new PrototypeError("ambiguous review", 400);
    const task = taskForPrototype(taskId, world.caller(request));
    const selected = request.nextUrl.searchParams.get("materialReach");
    if (selected !== null) {
      // Only a stored round on this installation can ask Git a question.
      const round = task.prototypeReviews?.find(item => item.id === selected);
      if (!round || runsElsewhere(task)) throw new PrototypeError("review not found", 404);
      const sources = (value: NonNullable<typeof round>) => [...publicationSides(value).values()].map(side => side.source);
      const before = sources(round);
      const reach = await reachForMaterials(before, task.project, request.signal);
      const current = taskForPrototype(taskId, world.caller(request));
      const latest = current.prototypeReviews?.find(item => item.id === selected);
      if (current.project !== task.project || runsElsewhere(current) || !latest || latest.inputDigest !== round.inputDigest
        || JSON.stringify(sources(latest)) !== JSON.stringify(before))
        throw new PrototypeError("review changed", 409);
      return NextResponse.json({ reach }, { headers: { "cache-control": "private, no-store" } });
    }
    return NextResponse.json(readPrototypeReviews(task),{ headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "GET /api/tasks/[id]/prototypes"); }
}
export async function reviewPOST(request: NextRequest,taskId: string,world: PrototypeWorld = prototypeWorld,delivery: PrototypeDelivery = prototypeDelivery,now: () => number = Date.now): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  // A team install asks a missing or lapsed member session to sign in first.
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  const operator = directOperatorActivityAuthority(request);
  if (!operator.ok || request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return NextResponse.json({ error: "only the operator may decide prototypes" },{ status: 403 });
  try {
    const caller = world.caller(request);
    if (caller.conversationId) throw new PrototypeError("only the operator may decide prototypes",403);
    taskForPrototype(taskId,caller,true);
    const body = await request.json() as DecidePrototypeInput | { reviewId: string; retry: true };
    if (!body || typeof body !== "object" || typeof body.reviewId !== "string" || ("retry" in body && body.retry !== true)) throw new PrototypeError("invalid decision");
    /* A new decision is durable before the initial save answers; explicit
       retries wait for the delivery worker's verdict. */
    if ("retry" in body) await retryPrototypeDecision(request,taskId,body.reviewId,{ delivery, world, now });
    else if (decidePrototype(request,taskId,body,world)) deliverPrototypeDecision(taskId,body.reviewId,{ delivery, world, now });
    return NextResponse.json(readPrototypeReviews(taskForPrototype(taskId,caller)),{ headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "POST /api/tasks/[id]/prototypes"); }
}

/** The operator's own read of a project's open decisions: the «Рішення»
    column (docs/design/operator-decision-forms.md). An agent reads its
    project's rounds through read_prototype_review instead. */
export async function decisionsGET(request: NextRequest,project: string,world: PrototypeWorld = prototypeWorld,review: string | null = null,delivery: PrototypeDelivery = prototypeDelivery): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    if (!project) throw new PrototypeError("project is required");
    const owner = keysOwnerRequest(request);
    const caller = world.caller(request);
    if (caller.conversationId && (!caller.project || canonicalProject(caller.project) !== canonicalProject(project))) throw new PrototypeError("prototype access is limited to the caller's project",403);
    /* One round's record is what the feed polls while its message travels:
       the receipt moves it on here, as reviewGET does for a task's rounds. */
    if (review && /^pr_[a-f0-9]{32}$/.test(review)) {
      const key = canonicalProject(project);
      const seat = findSeatRound(review);
      if (seat) { if (canonicalProject(seat.project) === key) await refreshPrototypeDelivery(null,review,delivery); }
      else {
        const task = loadTasksForList().find(t => canonicalProject(t.project) === key && t.prototypeReviews?.some(r => r.id === review));
        if (task && !runsElsewhere(task)) await refreshPrototypeDelivery(task.id,review,delivery);
      }
    }
    const secretRequests = owner ? await operatorSecretRequests(project) : undefined;
    const decisions = operatorDecisions(project, undefined, review);
    return NextResponse.json({ ...decisions, ...(secretRequests && keysOwnerRequest(request) ? { secretRequests } : {}) },
      { headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "GET /api/projects/decisions"); }
}
/** Every project's open decisions in one list (`?scope=all`), the Legatus
    column's read (docs/design/legatus/build-plan.md, slice 4). `allows` is the
    caller's workspace reach, computed by the route from the same scope the
    project read is gated by; an agent is refused, since its read is limited to
    its own project. */
export async function decisionsAcrossGET(request: NextRequest, allows: (project: string) => boolean, world: PrototypeWorld = prototypeWorld): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  try {
    const caller = world.caller(request);
    if (caller.conversationId) throw new PrototypeError("prototype access is limited to the caller's project",403);
    const owner = keysOwnerRequest(request);
    const secretRequests = owner ? await operatorSecretRequestsAcross(allows) : undefined;
    const decisions = operatorDecisionsAcross(allows);
    return NextResponse.json({ ...decisions, ...(secretRequests && keysOwnerRequest(request) ? { secretRequests } : {}) },
      { headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "GET /api/projects/decisions?scope=all"); }
}
/** One answer from the column: a seat's question or a task's waiting round,
    found by its id within the project, decided through the same decision path
    as the review window. The answer is the column's next read. */
export async function decisionsPOST(request: NextRequest,world: PrototypeWorld = prototypeWorld,delivery: PrototypeDelivery = prototypeDelivery): Promise<NextResponse> {
  const rejected = rejectCrossOrigin(request); if (rejected) return rejected;
  // A team install asks a missing or lapsed member session to sign in first.
  const anonymous = refuseAnonymous(teamActor(request)); if (anonymous) return anonymous;
  const operator = directOperatorActivityAuthority(request);
  if (!operator.ok || request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) return NextResponse.json({ error: "only the operator may decide prototypes" },{ status: 403 });
  try {
    const caller = world.caller(request);
    if (caller.conversationId) throw new PrototypeError("only the operator may decide prototypes",403);
    const raw = await request.json() as (DecidePrototypeInput | { reviewId: string; retry: true } | { reviewId: string; deadline: unknown }) & { project?: unknown };
    if (!raw || typeof raw !== "object" || typeof raw.project !== "string" || !raw.project || typeof raw.reviewId !== "string" || ("retry" in raw && raw.retry !== true)) throw new PrototypeError("invalid decision");
    if ("deadline" in raw && (!FORM_DEADLINE_OPERATOR_ACTIONS.includes(raw.deadline as FormDeadlineOperatorAction) || Object.keys(raw).some(field => !["project", "reviewId", "deadline"].includes(field)))) {
      throw new PrototypeError("deadline: extend, cancel or restore, with project and reviewId only");
    }
    const { project, ...body } = raw;
    const key = canonicalProject(project);
    const seat = findSeatRound(body.reviewId);
    let taskId: string | null = null;
    if (seat) {
      if (canonicalProject(seat.project) !== key) throw new PrototypeError("review not found",404);
    } else {
      const task = loadTasksForList().find(t => canonicalProject(t.project) === key && t.prototypeReviews?.some(r => r.id === body.reviewId));
      if (!task) throw new PrototypeError("review not found",404);
      taskId = taskForPrototype(task.id,caller,true).id;
    }
    if ("deadline" in body) {
      await operatorFormDeadline({ reviewId: body.reviewId, action: body.deadline as FormDeadlineOperatorAction,
        authorize: formProject => browserDecisionActor(request, formProject, key) });
    } else if ("retry" in body) await retryPrototypeDecision(request,taskId,body.reviewId,{ delivery, world, now: Date.now }, key);
    else if (decidePrototype(request,taskId,body,world,key)) deliverPrototypeDecision(taskId,body.reviewId,{ delivery, world, now: Date.now });
    return NextResponse.json(operatorDecisions(key),{ headers: { "cache-control": "private, no-store" } });
  } catch (error) { return prototypeFailure(error, "POST /api/projects/decisions"); }
}

/** An explicit resend waits for its delivery verdict instead of acknowledging a
 * counter reset. Unknown execution never grants permission to send again. */
async function retryPrototypeDecision(request: NextRequest, taskId: string | null, reviewId: string,
  ports: PrototypeDeliveryPorts, expectedProject?: string): Promise<void> {
  if (decidePrototype(request, taskId, { reviewId, retry: true }, ports.world, expectedProject)) {
    await deliverPrototypeDecision(taskId, reviewId, ports);
    const decision = await withPrototypeState(() => findPrototypeRound(taskId, reviewId)?.decision);
    if (decision?.delivery.state === "uncertain") throw new PrototypeError(
      "Доставку попередньої спроби не підтверджено. Перевіряємо повідомлення та підтверджені пробудження поточного координатора. Повторне надсилання призупинено через ризик дублювання; збережена відповідь залишається у формі.", 409);
    if (decision?.delivery.state === "failed") throw new PrototypeError(
      "Збережену відповідь поки не вдалося доставити. Delegatus повторить спробу в межах бюджету доставки.", 503);
    if (decision?.delivery.state === "no-orchestrator" || !decision?.delivery.conversationId) throw new PrototypeError(
      "Відповідь збережено. Для доставки потрібен чинний координатор проєкту.", 409);
  }
}
