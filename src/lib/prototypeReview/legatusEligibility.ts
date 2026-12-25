import { APP_CONNECT_QUESTION } from "@/lib/forge/appConnectForm";
import { ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { orchestratorSeatIdentityForConversation } from "@/lib/orchestrator/seats";
import { isLegatusProject } from "@/lib/projects/serviceProject";
import type { PrototypeReviewRound } from "./types";

/** Seat approval forms reserve these questions for a person. Task authors choose their own question IDs
    and reserve a whole round with `operatorOnly`. */
export function operatorOnlySeatQuestions(round: PrototypeReviewRound, approvedIssueReport = false): boolean {
  if (round.operatorOnly) return true;
  return round.taskId === null && !!round.questions?.some(question =>
    question.skippable === false || question.id === APP_CONNECT_QUESTION || (!approvedIssueReport && question.id === ISSUE_REPORT_QUESTION_ID));
}

/** A taskless question from any Legatus seat, current or former, asks the
 * operator. A rotation must not hand it to the successor to answer. */
export function legatusOperatorOnlyForm(round: PrototypeReviewRound, approvedIssueReport: boolean): boolean {
  if (operatorOnlySeatQuestions(round, approvedIssueReport)) return true;
  if (round.taskId !== null || approvedIssueReport || !round.source.conversationId) return false;
  const author = orchestratorSeatIdentityForConversation(round.source.conversationId);
  return !!author && isLegatusProject(author.project);
}
