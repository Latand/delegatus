import { existingPrototypeDismissal } from "@/lib/attention/dismissals";
import { runsElsewhere } from "@/lib/links/linked";
import { currentLegatusSeat, legatusConversationPrincipal, legatusSeatForProject } from "@/lib/orchestrator/legatusSeat";
import { workspacePrincipalAllows } from "@/lib/team/workspacePrincipal";
import { existingTeamStore } from "@/lib/team/store";
import { canonicalProject } from "@/lib/projects/aliases";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import { loadPrototypeTask } from "@/lib/tasks/store";
import { issueReportWasShown } from "@/lib/issueReports/store";
import { issueReportOptionDigest } from "@/lib/issueReports/approvalForm";
import { PrototypeError } from "./input";
import { legatusReviewTask, historicalReviewTask } from "./legatusDecisions";
import { operatorOnlySeatQuestions } from "./legatusEligibility";
import { prototypeReviewSummary, prototypeWaitsOnOperator } from "./model";
import { findSeatRound, reportPreviewForRound } from "./seatRounds";

/** A known task (including null for a seat form) is a keyed read for media,
 * wake pages and disclosure checks. Only the initial by-id read needs discovery. */
export function legatusFormTarget(conversationId: string | null, reviewId: string, knownTask?: string | null, directory?: string) {
  const team = existingTeamStore();
  const workspaceRevision = team?.workspaceAccessRevision() ?? null;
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
  const principal = legatusConversationPrincipal(seat, team);
  if (canonicalProject(round.project) !== project || legatusSeatForProject(conversationId, project)?.seatEpoch !== seat.seatEpoch
    || (principal && !workspacePrincipalAllows(principal, project, team))
    || round.supersededBy || round.nativeAssociation || !round.questions?.length
    || (task && runsElsewhere(task))) throw new PrototypeError("Legatus cannot read this form", 403);
  const reportDigest = issueReportOptionDigest(round.questions?.[0]?.options[0]?.label);
  if (reportDigest && (!round.source.conversationId
    || !issueReportWasShown(reportDigest, round.source.conversationId, directory))) {
    throw new PrototypeError("the report has no proved preview in this project", 403);
  }
  const report = reportDigest ? reportPreviewForRound(seatRound, directory) : null;
  if ((!reportDigest && isLegatusProject(project)) || operatorOnlySeatQuestions(round, !!reportDigest))
    throw new PrototypeError("Legatus cannot read this form", 403);
  if (report && (!report.project || canonicalProject(report.project) !== project)) {
    throw new PrototypeError("the report has no proved preview in this project", 403);
  }
  if (!round.decision || reportDigest) {
    const summary = prototypeReviewSummary(task?.prototypeReviews ?? []);
    if (existingPrototypeDismissal(reviewId)?.taskId === taskId
      || (task && (summary?.waitingReviewId !== reviewId || !prototypeWaitsOnOperator(summary, task)))) {
      throw new PrototypeError("form is no longer waiting", 409);
    }
  }
  if ((principal || seat.workspace) && (!team || team.workspaceAccessRevision() !== workspaceRevision))
    throw new PrototypeError("form access changed", 403);
  const mediaAuthority = JSON.stringify([principal, seat.workspace ?? null, principal || seat.workspace ? workspaceRevision : null]);
  return { round, project, taskId, seatEpoch: seat.seatEpoch, mediaAuthority, reportDigest };
}

/** The by-id HTTP read must resolve the same seat and form as its MCP admission. */
export function legatusFormReceiptScope(conversationId: string, target: ReturnType<typeof legatusFormTarget>): string {
  return JSON.stringify(["legatus-form", conversationId, target.seatEpoch, target.project, target.taskId, target.round.id,
    ...(target.reportDigest ? [target.reportDigest] : [])]);
}
