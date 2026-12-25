import { issueReportFormLanguage, issueReportOptionDigest, ISSUE_REPORT_QUESTION_ID } from "@/lib/issueReports/approvalForm";
import { issueReportProject } from "@/lib/issueReports/ownership";
import { issueReportWasShown, readIssueReportFormSource } from "@/lib/issueReports/store";
import { canonicalProject } from "@/lib/projects/aliases";
import type { PrototypeReviewRound } from "./types";

type SeatForm = Pick<PrototypeReviewRound, "project" | "title" | "questions" | "source"> & { variants: readonly unknown[] };

export function isIssueReportSeatForm(round: Pick<SeatForm, "questions">): boolean {
  return round.questions?.some(question => question.id === ISSUE_REPORT_QUESTION_ID
    || question.options.some(option => issueReportOptionDigest(option.label) !== undefined)) ?? false;
}

/** Check source ownership before trusting a retained question or shown receipt. */
export function authorizedReportFormDigest(round: SeatForm, directory?: string): string | undefined {
  const askingSeat = round.source?.conversationId;
  const digest = issueReportOptionDigest(round.questions?.[0]?.options[0]?.label);
  if (!askingSeat || !digest) return;
  const project = canonicalProject(round.project);
  const source = readIssueReportFormSource(digest, preview => issueReportProject(preview) === project, directory);
  if (source && issueReportWasShown(digest, askingSeat, directory) && issueReportFormLanguage(round, source)) return digest;
}

export function seatFormSourceVisible(round: SeatForm, directory?: string): boolean {
  return !isIssueReportSeatForm(round) || authorizedReportFormDigest(round, directory) !== undefined;
}
