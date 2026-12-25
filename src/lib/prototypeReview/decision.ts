import { seatMessageKeys } from "@/lib/orchestrator/seatDeliveryKeys";
import { currentSeat, SEND_SEAT_REVOKED_REASON } from "@/lib/orchestrator/seatChannel";
import { canonicalOrchestratorProject } from "@/lib/orchestrator/seats";
import { canonicalProject } from "@/lib/projects/aliases";
import { nativeAssociationCurrent } from "@/lib/attention/nativeCallerSources";
import { NATIVE_ASSOCIATION_AUTHORIZATION_ERROR } from "@/lib/attention/nativeAssociationForm";
import { NextRequest } from "next/server";
import { legatusDecisionRule } from "@/lib/memory/legatusCitation";
import { RoleMemoryRefusal } from "@/lib/memory/roleStore";
import { conversationHostPOST, sendRecordedLegatusDecision } from "@/app/api/conversation-host/handlers";
import { handleRuntimeRetry } from "@/lib/runtime/http";
import { SEND_DISCARDED_REASON, SEND_LOST_REASON, SEND_UNVERIFIED_REASON, SEND_UNRECORDED_REASON, SEND_UNSETTLEABLE_REASON, journalVerdict, resolveOriginalSend, resolveSendReceipt } from "@/lib/runtime/sendSettlement";
import { agentRegistry } from "@/lib/agent/registry";
import { taskFeedSource } from "@/lib/tasks/store";
import { OPERATOR_ONLY_FORM, releaseRound } from "@/lib/tasks/pendingDecision";
import { findSeatRound } from "./seatRounds";
import { runtimeHostClient } from "@/lib/runtime/client";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { activeDeliveryActor, telegramOwnerActor, authenticatedOwner, teamActor } from "@/lib/team";
import { assertWorkspaceProject, WorkspaceRefusal } from "@/lib/team/workspaceRoute";
import { directOperatorActivityAuthority } from "@/lib/agent/operatorAuthority";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/capabilityHeader";
import { ownerReviewDestination } from "@/lib/externalRelay/telegramPublication";
import { runsElsewhere } from "@/lib/links/linked";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "./model";
import { PrototypeError, PROTOTYPE_LIMITS } from "./input";
import { decisionLock, findPrototypeRound, mutatePrototypeRound, withPrototypeState } from "./store";
import { MAX_STRUCTURED_TEXT_BYTES } from "@/lib/runtime/structuredContent";
import { normalizePrototypeAnswers, recommendedAnswers } from "./questions";
import type { DecidePrototypeInput, PrototypeDecision, PrototypeDeliveryState, PrototypeReviewRound } from "./types";
import { prototypeWorld, type PrototypeWorld } from "./world";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { PROTOTYPE_DELIVERY_MAX_AGE_MS, PROTOTYPE_DELIVERY_MAX_ATTEMPTS, prototypeDeliveryExhausted, prototypeDeliverySettled } from "./deliveryPolicy";
import { prototypeTextLength } from "./textLength";
import { telegramPostSignals } from "./telegramPostSignals";
import { seatTickSignalVersion } from "@/lib/monitor/seatTick";
import { peekSeatTickState } from "@/lib/monitor/seatTickState";
import { redactMonitorText } from "@/lib/monitor/redact";
import { legatusDecisionsEnabled } from "@/lib/operator/settings";
import { legatusSeatForProject } from "@/lib/orchestrator/legatusSeat";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { existingPrototypeDismissal } from "@/lib/attention/dismissals";
import { explicitIssueReportApproval, ISSUE_REPORT_QUESTION_ID, issueReportOptions } from "@/lib/issueReports/approvalForm";
import { issueReportOperatorProof, issueReportPairedOwner } from "@/lib/issueReports/policy";
import { legatusOperatorOnlyForm, operatorOnlySeatQuestions } from "./legatusEligibility";
import { legatusDecisionOrigin, recordedLegatusDelivery, type PrototypeRoundRef } from "./legatusDelivery";
import { sameMessageOrigin } from "@/lib/runtime/messageOrigin";

/** The wake controller credits only complete bullets after recipient confirmation.
 * Its bounded item versions bind the exact saved answer and message key to a
 * seat epoch. A predecessor's showing, a cut/redacted answer, or an unlanded
 * plan cannot settle this decision. The original receipt keeps its own truth. */
function deliveredPrototypeWake(round: PrototypeReviewRound): PrototypeDecision["delivery"]["wakeReceipt"] | undefined {
  const seat = currentSeat(round.project);
  if (!seat?.conversationId) return;
  const signal = telegramPostSignals(round.project, [], [round]).find(item => item.id.startsWith("prototype-answer:"));
  if (!signal || redactMonitorText(signal.label) !== signal.label) return;
  const state = peekSeatTickState(canonicalOrchestratorProject(round.project));
  const itemVersion = seatTickSignalVersion(signal, { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch });
  if (!state.accounting || state.accounting.gap || state.seatEpoch !== seat.seatEpoch || !state.lastWakeAt || !state.itemsShown?.includes(itemVersion)) return;
  return { conversationId: seat.conversationId, seatEpoch: seat.seatEpoch, itemVersion, accountedThrough: state.lastWakeAt };
}
function wakeSeatCurrent(project: string, receipt: NonNullable<PrototypeDecision["delivery"]["wakeReceipt"]>): boolean {
  const seat = currentSeat(project);
  return seat?.conversationId === receipt.conversationId && seat.seatEpoch === receipt.seatEpoch;
}

export type PrototypeDeliveryContext = NextRequest
  | { kind: "oauth-member"; memberId: string; authorize: (project?: string) => void }
  | { kind: "operator-in-process"; telegramUserId?: string; authorize: () => void } | { kind: "autonomous-seat"; conversationId: string; project: string; authorize: () => void }
  | { kind: "legatus"; conversationId: string; ruleId?: string; via?: "deadline"; authorize: (project?: string) => void;
      approveIssueReport?: (round: PrototypeReviewRound) => PrototypeDecision["issueReportApproval"] };
const inProcess = (request: PrototypeDeliveryContext): request is Extract<PrototypeDeliveryContext, { kind: string }> => "kind" in request && (request.kind === "oauth-member" || request.kind === "operator-in-process" || request.kind === "autonomous-seat" || request.kind === "legatus");

/** The persisted delivery text: retries use these exact bytes. A changed
    decision whose earlier message may already have reached the seat says it
    replaces that one. */
export function prototypeDecisionText(task: { id: string; text: string } | null, round: PrototypeReviewRound,
  decision: Pick<PrototypeDecision, "chosen" | "comment" | "answers" | "skipped" | "rejected" | "recommendedWithReservation">, amends?: { at: string }, actor: "operator" | "seat" | "legatus" = "operator"): string {
  const amendment = amends ? ` (amended)\nThis replaces the decision of ${amends.at} on the same round.` : "";
  const header = task && round.taskId !== null ? `Prototype review decision${amendment}\nTask: ${task.id} — ${task.text.split("\n")[0]}`
    : `${actor === "legatus" ? "Legatus" : actor === "seat" ? "Seat" : "Operator"} decision${amendment}\nAsked: ${round.title}, ${round.createdAt.slice(11,16)} UTC`;
  const chosen = round.variants.filter(v => decision.chosen.includes(v.number)).map(v => `${v.number} — ${v.name}`).join(", ");
  const rejection = `Rejected: none of the variants fits. Publish a new prototype round${round.taskId === null ? "" : " on this task"} that applies the corrections below; build no variant of this round.`;
  const footer = `\n\n${decision.rejected ? "Corrections" : "Comment"}:\n${decision.comment}\n\nEnd of prototype review decision.`;
  if (!round.questions?.length) return decision.rejected ? `${header}\nRound: ${round.title}\n${rejection}${footer}` : `${header}\nChosen: ${chosen}${footer}`;
  const answers = round.questions.map((q, i) => {
    const answer = decision.answers!.find(a => a.questionId === q.id)!;
    if (answer.skipped) return `${i + 1}. ${q.text}${q.multiple ? " (several allowed)" : ""}\n   Skipped by the ${actor}: already decided or no longer relevant — do not ask again.`;
    const selected = answer.options.map(index => `   ${String.fromCharCode(97 + index)}) ${q.options[index]!.label}${q.options[index]!.recommended ? " (recommended)" : ""}`);
    if (answer.other && !answer.customText) selected.push("   Other: see the comment");
    if (answer.customText) selected.push(`   ${actor === "legatus" ? "Legatus's" : actor === "seat" ? "Seat's" : "Owner's"} custom note:\n${answer.customText}`);
    return `${i + 1}. ${q.text}${q.multiple ? " (several allowed)" : ""}\n${selected.join("\n")}`;
  }).join("\n");
  return `${header}\nRound: ${round.title}\n\nAnswers:${decision.recommendedWithReservation ? " recommended with reservation; resolve the owner's open point below." : decision.skipped ? " skipped, use your recommendations." : ""}\n${answers}${decision.rejected ? `\n\n${rejection}` : round.variants.length ? `\n\nChosen: ${chosen || "none"}` : ""}${footer}`;
}

/** The full owner reply stays on the round even when it exceeds a send envelope. */
function ownerDeliveryText(text: string, round: PrototypeReviewRound): string {
  if (Buffer.byteLength(text) <= MAX_STRUCTURED_TEXT_BYTES) return text;
  const tail = `\n\nOwner text continues. Read read_prototype_review${round.taskId ? ` with ${JSON.stringify({ taskId: round.taskId })}` : " without taskId"} and find round ${round.id} for the complete originalReply and custom answers before acting.`;
  const bytes = Buffer.from(text);
  let end = MAX_STRUCTURED_TEXT_BYTES - Buffer.byteLength(tail);
  while ((bytes[end]! & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end).toString("utf8") + tail;
}

export interface PrototypeDeliveryResult { state: PrototypeDeliveryState; operationId?: string }
/** Seam at the existing send/receipt boundary, never at a text-only fake queue.
    No operator request is at hand when a delivery runs in the background, so
    the send names the person who decided as its trusted actor. */
export interface PrototypeDelivery {
  recover(decision: PrototypeDecision): Promise<PrototypeDeliveryResult | null>;
  send(decision: PrototypeDecision, round?: PrototypeRoundRef): Promise<PrototypeDeliveryResult>;
  retry(decision: PrototypeDecision, round?: PrototypeRoundRef): Promise<PrototypeDeliveryResult>;
  /** Fence and verify the old execution before following a replacement seat. */
  retire?(decision: PrototypeDecision): Promise<PrototypeDeliveryResult>;
}
export async function prototypeDeliveryResponse(response: Response): Promise<PrototypeDeliveryResult> {
  const body = await response.json();
  const state = body.receipt?.status === "delivered" || body.outcome === "delivered" ? "sent" : response.ok ? "pending"
    : body.admission === "refused" || body.code === "member_required" ? "failed" : "uncertain";
  return { state, ...(typeof body.operationId === "string" ? { operationId: body.operationId } : {}) };
}
/** An in-process request to the Viewer's own routes, from loopback. */
const viewerRequest = (pathname: string, body?: unknown) => new NextRequest(new URL(pathname, "http://localhost"), {
  method: "POST", headers: { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const journalRequiresVerification = (reason: string | null | undefined) =>
  reason === SEND_DISCARDED_REASON || reason === SEND_UNVERIFIED_REASON || reason === SEND_UNRECORDED_REASON || reason === SEND_UNSETTLEABLE_REASON;
function decisionDeliveryOrigin(decision: PrototypeDecision) {
  const author = decision.decidedBy;
  if (author?.kind === "legatus") return legatusDecisionOrigin(author.conversationId);
  return author?.kind === "agent" ? author : { kind: "operator" as const };
}

export const prototypeDelivery: PrototypeDelivery = {
  async recover(decision) {
    const delivery = decision.delivery;
    let operationId = delivery.operationId;
    if (!operationId) {
      const original = await resolveOriginalSend({ conversationId: delivery.conversationId!, clientMessageId: delivery.clientMessageId,
        text: delivery.text, origin: decisionDeliveryOrigin(decision) });
      if (original.kind === "absent") {
        // The admission ledger also remembers compacted keys. Absence in the
        // active rows alone cannot authorize another send after retention.
        const admission = await withPrototypeState(() => agentRegistry().deliveryAdmissionForKey(delivery.conversationId!,delivery.clientMessageId));
        if (admission.outcome === "not-executed") return null;
        if (admission.outcome !== "admitted") return { state: "uncertain" };
        // A compacted key cannot prove who authored the recorded operation.
        if (decision.decidedBy?.kind === "legatus") return { state: "uncertain" };
        operationId = admission.operationId;
      } else if (original.kind === "found") operationId = original.operationId;
      else return { state: "uncertain" };
    }
    const receipt = await resolveSendReceipt(operationId);
    if (receipt?.state === "delivered") return { state: "sent",operationId };
    // An explicitly admitted retry has its own owner and outcome. Only that
    // durable link can follow a journal leaf past the original terminal row.
    if (receipt?.state === "failed") {
      if (receipt.reason === SEND_DISCARDED_REASON) return { state: "uncertain", operationId };
      const journal = await runtimeHostClient()?.operationStatus(operationId, { currentRetryLeaf: true }).catch(() => null);
      if (journal && journal.operationId !== operationId) {
        const linked = await withPrototypeState(() => {
          const owner = agentRegistry().deliverySnapshotForOperation(journal.operationId).deliveryOperationOwners[journal.operationId];
          return !!owner?.retryOfOperationId && owner.conversationId === delivery.conversationId && owner.clientMessageId === delivery.clientMessageId
            && (decision.decidedBy?.kind !== "legatus" || sameMessageOrigin(owner.command.origin, decisionDeliveryOrigin(decision)));
        });
        if (!linked) return { state: "uncertain", operationId };
        const retry = await resolveSendReceipt(journal.operationId);
        return { state: retry?.state === "delivered" ? "sent" : retry?.state === "in-flight" ? "pending" : retry?.resend === "safe" ? "failed" : "uncertain", operationId: journal.operationId };
      }
      // A terminal journal failure proves non-execution too. An open journal
      // cannot undo the durable reservation's terminal outcome.
      const verdict = journal && journalVerdict(journal.receipt.status, journal.receipt.reason);
      if (verdict?.state === "delivered") return { state: "sent", operationId };
      if (journalRequiresVerification(journal?.receipt.reason)) return { state: "uncertain", operationId };
      return { state: receipt.resend === "safe" || verdict?.disposition === "lost" ? "failed" : "uncertain", operationId };
    }
    return { state: receipt?.state === "in-flight" ? "pending" : "uncertain", operationId };
  },
  async retire(decision) {
    const operationId = decision.delivery.operationId!;
    const client = runtimeHostClient();
    if (!client) return { state: "uncertain", operationId };
    let journal = await client.operationStatus(operationId, { currentRetryLeaf: true });
    if (!journal) return { state: "uncertain", operationId };
    if (["pending", "queued"].includes(journal.receipt.status)) {
      try {
        journal = await client.transitionOperation(journal.operationId, "failed", { reason: SEND_SEAT_REVOKED_REASON }, { fromStatuses: ["pending", "queued"] });
      } catch {
        journal = await client.operationStatus(operationId, { currentRetryLeaf: true });
      }
    }
    if (journalRequiresVerification(journal?.receipt.reason)) return { state: "uncertain", operationId };
    const verdict = journal && journalVerdict(journal.receipt.status, journal.receipt.reason);
    if (verdict?.state === "delivered") return { state: "sent", operationId: journal!.operationId };
    return { state: verdict?.disposition === "lost" ? "failed" : "uncertain", operationId: journal?.operationId ?? operationId };
  },
  async send(decision, round) {
    if (decision.decidedBy?.kind === "legatus") {
      if (!round) return { state: "failed" };
      return prototypeDeliveryResponse(await sendRecordedLegatusDecision(round, decision.delivery.clientMessageId));
    }
    return prototypeDeliveryResponse(await conversationHostPOST(viewerRequest("/api/conversation-host", { conversationId: decision.delivery.conversationId,
      clientMessageId: decision.delivery.clientMessageId, text: decision.delivery.text, policy: "steer-or-queue", images: [] }),
    { actor: decision.decidedBy ?? { kind: "operator" } }));
  },
  async retry(decision, round) {
    const operationId = decision.delivery.operationId!;
    return prototypeDeliveryResponse(await handleRuntimeRetry(viewerRequest(`/api/runtime/operations/${operationId}`), operationId, undefined, () => {
      if (!prototypeAuthorCurrent(decision)) throw new PrototypeError("decision author is no longer authorized", 403);
      if (decision.decidedBy?.kind === "legatus") {
        const saved = round && recordedLegatusDelivery(round, decision.delivery.clientMessageId);
        if (!saved || saved.delivery.operationId !== operationId || saved.delivery.conversationId !== decision.delivery.conversationId
          || saved.delivery.text !== decision.delivery.text || saved.origin.conversationId !== decision.decidedBy.conversationId) {
          throw new PrototypeError("the recorded Legatus decision changed before retry", 409);
        }
      }
    }));
  },
};

function prototypeAuthorCurrent(decision: PrototypeDecision): boolean {
  const actor = decision.decidedBy ?? { kind: "operator" };
  if (actor.kind === "agent" || actor.kind === "legatus") return true;
  if (!activeDeliveryActor(actor)) return false;
  if (!decision.telegramUserId) return true;
  const owner = telegramOwnerActor(decision.telegramUserId);
  return owner?.kind === actor.kind && (actor.kind !== "member" || owner.kind === "member" && owner.memberId === actor.memberId);
}

/** Refreshes a saved answer from its receipt; a read never sends or retries. */
export async function refreshPrototypeDelivery(taskId: string | null,reviewId: string,delivery = prototypeDelivery): Promise<void> {
  const held = findPrototypeRound(taskId,reviewId)?.decision;
  if (!held?.delivery.conversationId || prototypeDeliverySettled(held.delivery)) return;
  await withFileTransaction(decisionLock(reviewId),"prototype decision is busy",async () => {
    const decision = findPrototypeRound(taskId,reviewId)?.decision;
    if (!decision?.delivery.conversationId || prototypeDeliverySettled(decision.delivery)) return;
    if (decision.revision !== undefined && !decision.delivery.dispatchedAt && !decision.delivery.operationId) return;
    const key = decision.delivery.clientMessageId;
    const recovered: PrototypeDeliveryResult = await delivery.recover(decision).then(result => result ?? { state: "failed" as const },() => ({ state: "uncertain" as const }));
    if (recovered.state !== decision.delivery.state || recovered.operationId !== decision.delivery.operationId) {
      mutatePrototypeRound(taskId,reviewId,round => {
        if (round.decision?.delivery.clientMessageId === key) Object.assign(round.decision.delivery,recovered);
      });
    }
  });
}

const messageKey = (reviewId: string, revision: number) => revision === 1 ? `${seatMessageKeys.decision}${reviewId}` : `${seatMessageKeys.decision}${reviewId}:${revision}`;
export function browserDecisionActor(request: NextRequest, project: string | null, expectedProject?: string) {
  const actor = teamActor(request);
  if (actor.kind === "anonymous") throw new PrototypeError("sign in required", 401);
  if ((actor.kind !== "member" && actor.kind !== "operator") || !directOperatorActivityAuthority(request).ok
    || request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER)) throw new PrototypeError("only the operator may decide prototypes", 403);
  if (!project || (expectedProject !== undefined && canonicalProject(project) !== expectedProject)) throw new PrototypeError("review not found", 404);
  try { assertWorkspaceProject(request, project); }
  catch (error) {
    if (error instanceof WorkspaceRefusal) throw new PrototypeError("workspace access denied", 403);
    throw error;
  }
  return actor;
}

function decidedBy(request: PrototypeDeliveryContext, project: string, expectedProject?: string): NonNullable<PrototypeDecision["decidedBy"]> {
  if (inProcess(request)) {
    if (request.kind === "oauth-member") return { kind: "member", memberId: request.memberId };
    if (request.kind === "legatus") {
      try {
        const citation = legatusDecisionRule(project, request.conversationId, request.ruleId);
        return { kind: "legatus", conversationId: request.conversationId, ...citation, ...(request.via === "deadline" ? { via: "deadline" as const } : {}) };
      } catch (error) {
        if (error instanceof RoleMemoryRefusal) throw new PrototypeError(error.message, 409);
        throw error;
      }
    }
    if (request.kind === "autonomous-seat") return { kind: "agent", conversationId: request.conversationId };
    if (request.telegramUserId !== undefined) {
      const actor = telegramOwnerActor(request.telegramUserId);
      if (!actor) throw new PrototypeError("Цей Telegram-акаунт не має чинного доступу до команди. Перевірте доступ і прив’язку Telegram у налаштуваннях Delegatus", 403);
      return actor;
    }
    return { kind: "operator" };
  }
  return browserDecisionActor(request, project, expectedProject);
}
/**
 * Records the operator's decision and answers at once; the message to the
 * seat goes in the background (`deliveryWorker.ts`). Answers whether a
 * delivery attempt is owed now: a new or changed decision, or a retry. The
 * same decision again changes nothing. A changed decision replaces the earlier
 * one while that one was never handed to the send path, and otherwise goes as
 * an amendment under a key of its own.
 */
export function decidePrototype(request: PrototypeDeliveryContext,taskId: string | null,input: DecidePrototypeInput | { reviewId: string; retry: true },
  world: PrototypeWorld = prototypeWorld, expectedProject?: string): boolean {
  const reviewId = input.reviewId;
  if (!/^pr_[a-f0-9]{32}$/.test(reviewId)) throw new PrototypeError("invalid review id");
  if (inProcess(request)) request.authorize();
  return mutatePrototypeRound(taskId,reviewId,(round,task) => {
    const project = task?.project ?? round.project;
    let issueReportApproval: PrototypeDecision["issueReportApproval"];
    if (inProcess(request)) {
      request.authorize(project);
      /* The person paths are the browser and the owner's Telegram reply. Every
         other in-process caller is a model choosing words for the person. */
      if (round.operatorOnly && request.kind !== "operator-in-process" && !("retry" in input)) {
        throw new PrototypeError("only a person answers this form: in Delegatus or by a Telegram reply", 403, OPERATOR_ONLY_FORM);
      }
      if (request.kind === "legatus") {
        const seat = legatusSeatForProject(request.conversationId, project);
        if (!legatusDecisionsEnabled() || !seat) {
          throw new PrototypeError("Legatus decisions require the enabled setting and the current Legatus seat's project access", 403);
        }
        if (taskId === null && round.questions?.some(question => question.id === ISSUE_REPORT_QUESTION_ID)) {
          issueReportApproval = request.approveIssueReport?.(round);
        }
        const ownReportForm = issueReportApproval && project === seat.project;
        if (round.nativeAssociation || (isLegatusProject(project) && !ownReportForm) || !round.questions?.length || round.variants.length
          // An answer timer the operator could see and cancel may still settle Legatus's own question.
          || (request.via === "deadline" ? operatorOnlySeatQuestions(round, !!issueReportApproval) : legatusOperatorOnlyForm(round, !!issueReportApproval))
          || "retry" in input || input.originalReply !== undefined || input.reject || input.recommendedWithReservation) {
          throw new PrototypeError("Legatus cannot decide this form", 403);
        }
        if (round.decision) throw new PrototypeError("prototype round is already decided", 409);
        const hidden = existingPrototypeDismissal(reviewId);
        if (hidden?.taskId === taskId || (task && !prototypeWaitsOnOperator(prototypeReviewSummary(task.prototypeReviews ?? []), task))) {
          throw new PrototypeError("prototype round is no longer waiting", 409);
        }
      }
      if (request.kind === "autonomous-seat" && (round.nativeAssociation || canonicalOrchestratorProject(task?.project ?? round.project ?? "") !== request.project)) throw new PrototypeError("autonomy cannot decide this form", 403);
      if (task && (runsElsewhere(task) || (request.kind !== "oauth-member" && !round.decision && prototypeReviewSummary(task.prototypeReviews ?? [])?.waitingReviewId !== round.id))) {
        throw new PrototypeError("prototype round is no longer waiting", 409);
      }
    }
    let nativeAssociationApproval: PrototypeDecision["nativeAssociationApproval"];
    if (round.nativeAssociation) {
      if (inProcess(request) && request.kind === "oauth-member") throw new PrototypeError(NATIVE_ASSOCIATION_AUTHORIZATION_ERROR, 403);
      if (inProcess(request)) nativeAssociationApproval = "paired-owner";
      else {
        if (!directOperatorActivityAuthority(request).ok || request.headers.has(VIEWER_SPAWN_CAPABILITY_HEADER) || !authenticatedOwner(request, ownerReviewDestination().chatId)) {
          throw new PrototypeError(NATIVE_ASSOCIATION_AUTHORIZATION_ERROR, 403);
        }
        nativeAssociationApproval = "owner-session";
      }
    }
    const actor = decidedBy(request, project, expectedProject);
    const reportOperatorProof = taskId === null && round.questions?.some(question => question.id === ISSUE_REPORT_QUESTION_ID)
      && (inProcess(request) ? request.kind === "operator-in-process" && !!request.telegramUserId && issueReportPairedOwner() === request.telegramUserId : issueReportOperatorProof(request))
      ? true : undefined;
    if ("retry" in input) {
      if (!round.decision) throw new PrototypeError("save a decision before retrying");
      if (prototypeDeliverySettled(round.decision.delivery)) return false;
      // The operator asked again: the backoff starts over and so does the wait before attention.
      delete round.decision.delivery.failures; delete round.decision.delivery.failingSince;
      delete round.decision.delivery.attempts; delete round.decision.delivery.exhaustedAt;
      round.decision.delivery.startedAt = new Date().toISOString();
      // An authenticated person explicitly adopts this exact saved reply. A
      // legacy operator record alone supplies no member identity for recovery.
      if ((!round.decision.decidedBy || round.decision.decidedBy.kind === "operator") && actor.kind === "member") {
        round.decision.decidedBy = actor;
        delete round.decision.telegramUserId;
      }
      return true;
    }
    if (input.reject !== undefined && input.reject !== true) throw new PrototypeError("invalid reject");
    const ownerReply = input.originalReply !== undefined;
    if (ownerReply && (typeof input.originalReply !== "string" || prototypeTextLength(input.originalReply) > PROTOTYPE_LIMITS.comment)) throw new PrototypeError("original reply exceeds 20000 characters");
    if (input.recommendedWithReservation !== undefined && (input.recommendedWithReservation !== true || !ownerReply || input.skip || typeof input.comment !== "string" || !input.comment.trim())) throw new PrototypeError("reservation requires the owner's note and explicit answers");
    if (input.reject && !round.variants.length) throw new PrototypeError("reject: this round has no variants to reject");
    if (input.reject && Array.isArray(input.chosen) && input.chosen.length) throw new PrototypeError("chosen: a rejection chooses no variant");
    if (input.reject && (typeof input.comment !== "string" || !input.comment.trim())) throw new PrototypeError("comment: write or dictate what to redo");
    if (!Array.isArray(input.chosen) || (!input.chosen.length && !round.questions?.length && !input.reject && !ownerReply) || input.chosen.length > 9 || new Set(input.chosen).size !== input.chosen.length
      || input.chosen.some(n => !round.variants.some(v => v.number === n))) throw new PrototypeError("choose one or more declared variants");
    if (typeof input.comment !== "string" || prototypeTextLength(input.comment) > PROTOTYPE_LIMITS.comment) throw new PrototypeError("comment exceeds 20000 characters");
    const questionnaire = Boolean(round.questions?.length);
    if (input.skip !== undefined && input.skip !== true) throw new PrototypeError("invalid skip");
    if (questionnaire ? (input.skip === true ? input.answers !== undefined : input.answers === undefined)
      : input.skip !== undefined || input.answers !== undefined) throw new PrototypeError("provide answers or skip for a questionnaire only");
    let answers: PrototypeDecision["answers"];
    try { if (questionnaire) answers = input.skip ? recommendedAnswers(round.questions!) : normalizePrototypeAnswers(round.questions!, input.answers, input.comment, ownerReply, ownerReply || inProcess(request) && request.kind === "autonomous-seat"); }
    catch (error) { throw new PrototypeError((error as Error).message); }
    if (issueReportApproval && (input.skip || !explicitIssueReportApproval(answers, ISSUE_REPORT_QUESTION_ID, issueReportOptions(round)))) {
      throw new PrototypeError("Choose the exact report approval option explicitly or leave this form for the operator", 403);
    }
    const skipped = input.skip ? true : undefined;
    const chosen = [...input.chosen].sort((a,b) => a-b);
    if (round.nativeAssociation && !input.skip && !input.reject && !input.recommendedWithReservation
      && ["identity", "evidence"].every(id => {
        const answer = answers?.find(answer => answer.questionId === id);
        return answer && !answer.skipped && !answer.other && !answer.customText && answer.options.length === 1 && answer.options[0] === 1;
      }) && !nativeAssociationCurrent(round.nativeAssociation)) {
      throw new PrototypeError("This native session changed or ended. Nothing was approved; ask the live session to request a new association.", 409);
    }
    const prior = round.decision;
    /* The same answers from someone else are a decision of their own: a person
       who confirms what an agent chose becomes the one who decided it. */
    if (prior && JSON.stringify(prior.decidedBy ?? { kind: "operator" }) === JSON.stringify(actor) && prior.comment === input.comment && JSON.stringify(prior.chosen) === JSON.stringify(chosen)
      && JSON.stringify(prior.answers) === JSON.stringify(answers) && prior.skipped === skipped && prior.rejected === input.reject
      && prior.originalReply === input.originalReply && prior.recommendedWithReservation === input.recommendedWithReservation
      && prior.reportOperatorProof === reportOperatorProof && prior.nativeAssociationApproval === nativeAssociationApproval) return false;
    if (prior && inProcess(request) && request.kind !== "oauth-member" && !round.nativeAssociation) {
      const ownerReplacesLegatus = request.kind === "operator-in-process" && prior.decidedBy?.kind === "legatus"
        && (!task || task.prototypeReviews?.at(-1)?.id === round.id);
      if (!ownerReplacesLegatus) throw new PrototypeError("prototype round is already decided", 409);
    }
    /* A record written before revisions existed may have been handed over
       without a mark, unless it never had anyone to go to. */
    const handedOver = prior && (prior.revision === undefined ? prior.delivery.state !== "no-orchestrator" : prior.delivery.dispatchedAt !== undefined);
    const revision = (prior ? prior.revision ?? 1 : round.priorDelegatedReport?.revision ?? 0) + 1;
    const recipient = world.orchestrator(project);
    const autonomous = inProcess(request) && request.kind === "autonomous-seat";
    let completeText = prototypeDecisionText(task, round, { chosen, comment: input.comment, answers, skipped, rejected: input.reject, recommendedWithReservation: input.recommendedWithReservation }, handedOver ? { at: prior.at } : round.priorDelegatedReport, actor.kind === "legatus" ? "legatus" : autonomous ? "seat" : "operator");
    if (actor.kind === "legatus" && task) completeText = `Legatus decision.\n${completeText}`;
    if (actor.kind === "legatus" && actor.via === "deadline") completeText = `The operator's answer deadline passed; Legatus took the recommended answers.\n${completeText}`;
    if (autonomous) completeText = `Autonomous seat decision. The operator can amend this form to undo.\n${completeText}`;
    const text = ownerReply ? ownerDeliveryText(completeText, round) : completeText;
    if (questionnaire && Buffer.byteLength(text) > MAX_STRUCTURED_TEXT_BYTES) throw new PrototypeError("the answer is too long to send; shorten the comment");
    if (prior?.issueReportApproval) round.priorDelegatedReport = { at: prior.at, revision: prior.revision ?? 1 };
    round.decision = { chosen, ...(ownerReply ? { originalReply: input.originalReply } : {}), ...(input.recommendedWithReservation ? { recommendedWithReservation: true as const } : {}),
      ...(input.reject ? { rejected: true as const } : {}), ...(answers ? { answers } : {}), ...(skipped ? { skipped } : {}), comment: input.comment, at: new Date().toISOString(),
      ...(reportOperatorProof ? { reportOperatorProof } : {}),
      ...(issueReportApproval ? { issueReportApproval } : {}),
      decidedBy: actor, ...(inProcess(request) && request.kind === "operator-in-process" && request.telegramUserId ? { telegramUserId: request.telegramUserId } : {}), ...(nativeAssociationApproval ? { nativeAssociationApproval } : {}), revision, delivery: {
        state: recipient ? "pending" : "no-orchestrator", conversationId: recipient, clientMessageId: messageKey(reviewId, revision), text } };
    releaseRound(round, "decision", round.decision.at);
    return true;
  }, !inProcess(request) || request.kind === "operator-in-process" || request.kind === "oauth-member");
}

/** A delivery attempt's word on a decision that changed meanwhile is about a
    message nobody owes any more, so it is never written over the new one. */
class SupersededDecision extends Error {}
export interface PrototypeDeliveryPorts { delivery: PrototypeDelivery; world: PrototypeWorld; now: () => number }

function closedPrototypeTarget(round: PrototypeReviewRound, world: PrototypeWorld): NonNullable<PrototypeDecision["delivery"]["settlement"]>["reason"] | null {
  if (!round.source.pipelineId) return null;
  const pipeline = world.pipeline(round.source.pipelineId);
  if (!pipeline || pipeline.id !== round.source.pipelineId || canonicalProject(pipeline.project) !== canonicalProject(round.project)) return null;
  if (pipeline.state === "closed") return "target-pipeline-closed";
  // A publisher normally completes before the operator answers its form.
  // Completion alone therefore leaves the answer owed to the seat.
  const attempt = pipeline.runs.find(run => run.stageId === round.source.stageId)?.attempts.find(attempt => attempt.n === round.source.attempt);
  return attempt?.state === "skipped" ? "target-stage-closed" : null;
}
/**
 * One attempt to deliver a saved decision, under the round's decision lock so
 * no other attempt, in this process or another, sends at the same time.
 * A message never handed to the send path goes at once, to the project's
 * current seat; one that was is recovered from its receipt, the admission
 * ledger and the journal first, and a failure the journal proves never ran is
 * sent again through the runtime's own retry under the same key. Answers the
 * decision as it now stands, or null when the round or its decision is gone.
 */
export async function attemptPrototypeDelivery(taskId: string | null, reviewId: string, ports: PrototypeDeliveryPorts): Promise<PrototypeDecision | null> {
  const roundAt = () => taskId === null ? findSeatRound(reviewId)
    : taskFeedSource()?.get(taskId)?.prototypeReviews?.find(round => round.id === reviewId);
  const current = () => withPrototypeState(() => roundAt()?.decision ?? null);
  try {
    return await withViewerOperation("prototype.delivery", () => withFileTransaction(decisionLock(reviewId), "prototype decision is busy", async () => {
      const round = await withPrototypeState(roundAt);
      let decision = round?.decision;
      if (!round || !decision || prototypeDeliverySettled(decision.delivery)) return decision ?? null;
      const key = decision.delivery.clientMessageId;
      const wakeReceipt = await withPrototypeState(() => deliveredPrototypeWake(round));
      const at = () => new Date(ports.now()).toISOString();
      const update = (change: (held: PrototypeDecision) => void) => withPrototypeState(() => mutatePrototypeRound(taskId, reviewId, held => {
        if (held.decision?.delivery.clientMessageId !== key) throw new SupersededDecision();
        change(held.decision);
        return structuredClone(held.decision);
      }));
      const revalidate = async () => {
        const held = await current();
        if (held?.delivery.clientMessageId !== key) throw new SupersededDecision();
        return held;
      };
      const settleClosedTarget = () => withPrototypeState(() => {
        const latest = roundAt();
        if (latest?.decision?.delivery.clientMessageId !== key) throw new SupersededDecision();
        const reason = closedPrototypeTarget(latest, ports.world);
        if (!reason) return null;
        return mutatePrototypeRound(taskId, reviewId, held => {
          if (held.decision?.delivery.clientMessageId !== key) throw new SupersededDecision();
          held.decision.delivery.settlement = { at: at(), reason };
          return structuredClone(held.decision);
        });
      });
      const closed = await settleClosedTarget();
      if (closed) return closed;
      if (wakeReceipt) return update(held => {
        if (!wakeSeatCurrent(round.project, wakeReceipt)) return;
        held.delivery.state = "sent";
        held.delivery.wakeReceipt = wakeReceipt;
        delete held.delivery.failures; delete held.delivery.failingSince; delete held.delivery.exhaustedAt;
      });
      const expired = () => ports.now() - Date.parse(decision!.delivery.startedAt ?? decision!.delivery.dispatchedAt ?? decision!.at) >= PROTOTYPE_DELIVERY_MAX_AGE_MS;
      const retireExpired = () => update(held => {
        held.delivery.exhaustedAt ??= at();
        held.delivery.settlement = { at: at(), reason: "delivery-expired" };
      });
      const exhausted = prototypeDeliveryExhausted(decision, ports.now());
      if (exhausted && !decision.delivery.exhaustedAt) {
        decision = await update(held => { held.delivery.exhaustedAt = at(); });
      }
      const handedOver = decision.delivery.dispatchedAt !== undefined || decision.delivery.operationId !== undefined
        || (decision.revision === undefined && decision.delivery.state !== "no-orchestrator");
      if (!decision.delivery.conversationId) {
        const seat = await withPrototypeState(() => ports.world.orchestrator(round.project));
        if (!seat) return expired() ? retireExpired() : decision;
        decision = await update(held => { held.delivery.conversationId = seat; held.delivery.state = "pending"; });
      }
      let recovered = handedOver ? await ports.delivery.recover(decision).catch((): PrototypeDeliveryResult => ({ state: "uncertain" })) : null;
      // Re-read every captured decision and seat after asynchronous evidence.
      decision = await revalidate();
      const closedAfterRecovery = await settleClosedTarget();
      if (closedAfterRecovery) return closedAfterRecovery;
      if (expired() && recovered?.state !== "sent") return retireExpired();
      let seat = await withPrototypeState(() => ports.world.orchestrator(round.project));
      if ((recovered?.state === "failed" || recovered?.state === "pending" || recovered?.state === "uncertain") && recovered.operationId && seat && seat !== decision.delivery.conversationId) {
        decision = await update(held => { held.delivery.operationId = recovered!.operationId; });
        recovered = ports.delivery.retire ? await ports.delivery.retire(decision).catch((): PrototypeDeliveryResult => ({ state: "uncertain" })) : recovered;
        decision = await revalidate();
        seat = await withPrototypeState(() => ports.world.orchestrator(round.project));
        if (recovered.state === "failed" && seat && seat !== decision.delivery.conversationId) {
          decision = await update(held => {
            held.delivery.predecessors = [...held.delivery.predecessors ?? [], { conversationId: held.delivery.conversationId!, operationId: recovered!.operationId! }].slice(-PROTOTYPE_DELIVERY_MAX_ATTEMPTS);
            held.delivery.conversationId = seat;
            delete held.delivery.operationId;
          });
          recovered = null;
        }
      }
      const mayDispatch = () => withPrototypeState(() => prototypeAuthorCurrent(decision!));
      let result: PrototypeDeliveryResult;
      if (!seat && recovered?.state !== "sent") result = { state: "no-orchestrator", ...(recovered?.operationId ? { operationId: recovered.operationId } : {}) };
      else if (recovered === null || recovered.state === "failed" && recovered.operationId) {
        if (exhausted) {
          result = recovered ?? { state: decision.delivery.state };
        } else {
          if (!await mayDispatch()) result = { state: "failed" };
          else {
            const closedBeforeDispatch = await settleClosedTarget();
            if (closedBeforeDispatch) return closedBeforeDispatch;
            if (expired()) return retireExpired();
            decision = await update(held => {
              if (ports.world.orchestrator(round.project) !== seat) throw new SupersededDecision();
              if (recovered === null && seat) held.delivery.conversationId = seat;
              if (recovered?.operationId) held.delivery.operationId = recovered.operationId;
              held.delivery.state = "pending";
              held.delivery.dispatchedAt ??= at();
              held.delivery.attempts = (held.delivery.attempts ?? 0) + 1;
            });
            if (expired()) return retireExpired();
            // Dispatch authorization is checked again by the real ingress. The
            // retry path also checks the original member immediately before use.
            result = await (recovered === null ? ports.delivery.send(decision, round) : ports.delivery.retry(decision, round))
              .catch((): PrototypeDeliveryResult => ({ state: "uncertain" }));
          }
        }
      } else result = recovered;
      const failed = recovered?.state === "failed" || result.state === "failed" || result.state === "uncertain";
      return update(held => {
        held.delivery.state = result.state;
        if (result.operationId) held.delivery.operationId = result.operationId;
        if (result.state === "sent") {
          delete held.delivery.failures; delete held.delivery.failingSince; delete held.delivery.exhaustedAt;
        } else if (failed) {
          held.delivery.failures = (held.delivery.failures ?? 0) + 1;
          held.delivery.failingSince ??= at();
        }
        if (prototypeDeliveryExhausted(held, ports.now())) held.delivery.exhaustedAt ??= at();
        if (result.state !== "sent" && ports.now() - Date.parse(held.delivery.startedAt ?? held.delivery.dispatchedAt ?? held.at) >= PROTOTYPE_DELIVERY_MAX_AGE_MS)
          held.delivery.settlement = { at: at(), reason: "delivery-expired" };
      });
    }));
  } catch (error) {
    if (error instanceof SupersededDecision) return current();
    if ((error as { status?: unknown }).status === 404) return null;
    throw error;
  }
}
