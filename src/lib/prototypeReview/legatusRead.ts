import { existingPrototypeDismissal } from "@/lib/attention/dismissals";
import { runsElsewhere } from "@/lib/links/linked";
import { currentLegatusSeat, legatusConversationPrincipal, legatusSeatForProject } from "@/lib/orchestrator/legatusSeat";
import { workspacePrincipalAllows } from "@/lib/team/workspacePrincipal";
import { existingTeamStore } from "@/lib/team/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { loadPrototypeTask, taskSelectionSource } from "@/lib/tasks/store";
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
import type { PrototypeReviewRound } from "./types";

/** The one form of an agenda project a read answers: the taskless round this very
 * seat conversation published. It grants reading alone; decidePrototype keeps
 * its own refusal, and the seat, grant, epoch and receipt checks still apply. */
function publishedBySeat(round: PrototypeReviewRound, seat: NonNullable<ReturnType<typeof currentLegatusSeat>>): boolean {
  return round.taskId === null && round.source.conversationId === seat.conversationId
    && canonicalProject(round.project) === canonicalProject(seat.project);
}

/** A known task (including null for a seat form) is a keyed read for media,
 * wake pages and disclosure checks. Only the initial by-id read needs discovery. */
export function legatusFormTarget(conversationId: string | null, reviewId: string, knownTask?: string | null, purpose: "read" | "agenda" = "read") {
  const team = existingTeamStore();
  const workspaceRevision = team?.workspaceAccessRevision() ?? null;
  const seat = currentLegatusSeat(conversationId);
  if (!seat) throw new PrototypeError("only the current Legatus seat can read a form by review id", 403);
  if (!/^pr_[a-f0-9]{32}$/.test(reviewId)) throw new PrototypeError("invalid review id");
  const seatRound = knownTask == null ? findSeatRound(reviewId) : undefined;
  let taskId = knownTask ?? null;
  if (knownTask === undefined && !seatRound) taskId = legatusReviewTask(reviewId) ?? historicalReviewTask(reviewId);
  // Legacy service-bound rounds retain their form-level refusal by review id.
  // A submitted task id still resolves through the ordinary task boundary.
  const task = taskId ? knownTask === undefined ? taskSelectionSource()?.read(taskId) : loadPrototypeTask(taskId) : null;
  const round = seatRound ?? task?.prototypeReviews?.find(entry => entry.id === reviewId);
  if (!round || round.taskId !== taskId) throw new PrototypeError("form not found", 404);
  const project = canonicalProject(task?.project ?? round.project);
  const principal = legatusConversationPrincipal(seat, team);
  if (canonicalProject(round.project) !== project || legatusSeatForProject(conversationId, project)?.seatEpoch !== seat.seatEpoch
    || (principal && !workspacePrincipalAllows(principal, project, team))
    || round.nativeAssociation || !round.questions?.length
    || (task && runsElsewhere(task))) throw new PrototypeError("Legatus cannot read this form", 403);
  if (purpose === "agenda" && (!legatusDecisionsEnabled() || round.decision || round.variants.length)) {
    throw new PrototypeError("Legatus cannot decide this form", 403);
  }
  const approval = purpose === "agenda" && seatRound?.questions?.some(q => q.id === ISSUE_REPORT_QUESTION_ID)
    && conversationId && isCurrentOperatorSeat(conversationId, agentRegistry()) ? legatusReportApproval(round) : null;
  const operatorOnly = purpose === "agenda" ? legatusOperatorOnlyForm(round, !!approval) : operatorOnlySeatQuestions(round);
  // The publisher may read its own form back; a wake lists only what Legatus may decide.
  const ownRead = purpose === "read" && publishedBySeat(round, seat);
  if ((!ownRead && ((isLegatusProject(project) && !(approval && project === seat.project)) || operatorOnly))
    || (approval && !existingDelegatedReportConsent(approval.digest))) throw new PrototypeError("Legatus cannot read this form", 403);
  if (!round.decision) {
    const summary = prototypeReviewSummary(task?.prototypeReviews ?? []);
    if (existingPrototypeDismissal(reviewId)?.taskId === taskId
      || (task && (summary?.waitingReviewId !== reviewId || !prototypeWaitsOnOperator(summary, task)))) {
      throw new PrototypeError("form is no longer waiting", 409);
    }
  }
  if ((principal || seat.workspace) && (!team || team.workspaceAccessRevision() !== workspaceRevision))
    throw new PrototypeError("form access changed", 403);
  const mediaAuthority = JSON.stringify([principal, seat.workspace ?? null, principal || seat.workspace ? workspaceRevision : null]);
  return { round, project, taskId, reportDigest: approval?.digest, seatEpoch: seat.seatEpoch, mediaAuthority };
}

/** The by-id HTTP read must resolve the same seat and form as its MCP admission. */
export function legatusFormReceiptScope(conversationId: string, target: ReturnType<typeof legatusFormTarget>): string {
  return JSON.stringify(["legatus-form", conversationId, target.seatEpoch, target.project, target.taskId, target.round.id]);
}
