import { readExistingPrototypeDismissals } from "@/lib/attention/dismissals";
import { runsElsewhere } from "@/lib/links/linked";
import { currentLegatusSeat, legatusConversationPrincipal, legatusSeatForProject } from "@/lib/orchestrator/legatusSeat";
import { workspacePrincipalAllows } from "@/lib/team/workspacePrincipal";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { PrototypeError } from "./input";
import { legatusReviewTask, historicalReviewTask } from "./legatusDecisions";
import { legatusOperatorOnlyForm, operatorOnlySeatQuestions } from "./legatusEligibility";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "./model";
import { legatusDecisionsEnabled } from "@/lib/operator/settings";
import { ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { legatusReportApproval } from "@/lib/issueReports/policy";
import { isCurrentOperatorSeat } from "@/lib/orchestrator/managerAuthoritySources";
import { agentRegistry } from "@/lib/agent/registry";
import { findSeatRound, existingDelegatedReportConsent } from "./seatRounds";

/** A known task (including null for a seat form) is a keyed read for media,
 * wake pages and disclosure checks. Only the initial by-id read needs discovery. */
export function legatusFormTarget(conversationId: string | null, reviewId: string, knownTask?: string | null, purpose: "read" | "agenda" = "read") {
  const seat = currentLegatusSeat(conversationId);
  if (!seat) throw new PrototypeError("only the current Legatus seat can read a form by review id", 403);
  if (!/^pr_[a-f0-9]{32}$/.test(reviewId)) throw new PrototypeError("invalid review id");
  const seatRound = knownTask == null ? findSeatRound(reviewId) : undefined;
  let taskId = knownTask ?? null;
  if (knownTask === undefined && !seatRound) taskId = legatusReviewTask(reviewId) ?? historicalReviewTask(reviewId);
  const task = taskId ? loadPrototypeTask(taskId) : null;
  const round = seatRound ?? task?.prototypeReviews?.find(entry => entry.id === reviewId);
  if (!round || round.taskId !== taskId) throw new PrototypeError("form not found", 404);
  const project = canonicalProject(task?.project ?? round.project);
  const principal = legatusConversationPrincipal(seat);
  if (canonicalProject(round.project) !== project || legatusSeatForProject(conversationId, project)?.seatEpoch !== seat.seatEpoch
    || (principal && !workspacePrincipalAllows(principal, project))
    || round.nativeAssociation || !round.questions?.length
    || (task && runsElsewhere(task))) throw new PrototypeError("Legatus cannot read this form", 403);
  if (purpose === "agenda" && (!legatusDecisionsEnabled() || round.decision || round.variants.length)) {
    throw new PrototypeError("Legatus cannot decide this form", 403);
  }
  const approval = purpose === "agenda" && seatRound?.questions?.some(q => q.id === ISSUE_REPORT_QUESTION_ID)
    && conversationId && isCurrentOperatorSeat(conversationId, agentRegistry()) ? legatusReportApproval(round) : null;
  const operatorOnly = purpose === "agenda" && conversationId
    ? legatusOperatorOnlyForm(round, conversationId, !!approval) : operatorOnlySeatQuestions(round);
  if ((isLegatusProject(project) && !(approval && project === seat.project)) || operatorOnly
    || (approval && !existingDelegatedReportConsent(approval.digest))) throw new PrototypeError("Legatus cannot read this form", 403);
  if (!round.decision) {
    const summary = prototypeReviewSummary(task?.prototypeReviews ?? []);
    if (readExistingPrototypeDismissals().get(`prototype:${reviewId}`)?.taskId === taskId
      || (task && (summary?.waitingReviewId !== reviewId || !prototypeWaitsOnOperator(summary, task)))) {
      throw new PrototypeError("form is no longer waiting", 409);
    }
  }
  return { round, project, taskId, reportDigest: approval?.digest, seatEpoch: seat.seatEpoch };
}

/** The by-id HTTP read must resolve the same seat and form as its MCP admission. */
export function legatusFormReceiptScope(conversationId: string, target: ReturnType<typeof legatusFormTarget>): string {
  return JSON.stringify(["legatus-form", conversationId, target.seatEpoch, target.project, target.taskId, target.round.id]);
}
