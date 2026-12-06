import { APP_CONNECT_QUESTION } from "@/lib/forge/appConnectForm";
import { ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import type { PrototypeReviewRound } from "./types";

/** Seat approval forms reserve these questions for a person. Task authors choose their own question IDs. */
export function operatorOnlySeatQuestions(round: PrototypeReviewRound, approvedIssueReport = false): boolean {
  return round.taskId === null && !!round.questions?.some(question =>
    question.skippable === false || question.id === APP_CONNECT_QUESTION || (!approvedIssueReport && question.id === ISSUE_REPORT_QUESTION_ID));
}

export function legatusOperatorOnlyForm(round: PrototypeReviewRound, recipient: string, approvedIssueReport: boolean): boolean {
  return operatorOnlySeatQuestions(round, approvedIssueReport)
    || (round.taskId === null && round.source.conversationId === recipient && !approvedIssueReport);
}
