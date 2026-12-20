import type { PrototypeAnswer, PrototypeQuestion, PrototypeReviewRound } from "@/lib/prototypeReview/types";

/*
 * The operator's approval of one Delegatus bug report (#2518), asked in a
 * decision form (docs/design/operator-decision-forms.md). Free of server
 * imports: the board's evidence fixture draws the same form.
 *
 * An agent's account of what the operator said proves nothing: the seat that
 * wants to publish is the one that would report the "yes". So publication
 * reads the operator's answer where Delegatus stored it, on the seat's form,
 * with the person who decided it. The seat asks with publish_prototype_review
 * and this exact form; nothing else counts.
 *
 * The form names the text it is for. Its approving option is the sentence
 * that carries the preview's whole digest, so a form for another text has
 * another option and another form, and a "yes" cannot move from the text the
 * operator read to an edited one. The digest goes whole: a prefix of it can be
 * matched by a second text found by trying wordings, and the yes for one
 * would then publish the other.
 */

export type IssueReportLanguage = "en" | "uk";

/** The seat and reporter share this response policy; the decision form below
    still binds publication to the exact preview. */
export const ISSUE_REPORT_RESPONSE_RULE = "A plain decline ends the report. Revise only when the operator requests an edit or reopens reporting; preview edits again and obtain fresh exact-text approval before publication.";

/** The form's one question. */
export const ISSUE_REPORT_QUESTION_ID = "publish-report";

/** The option that approves this exact preview, one per interface language. */
export function issueReportApprovalReplies(digest: string): Record<IssueReportLanguage, string> {
  return { en: `Yes, publish report ${digest}`, uk: `Так, публікуй звіт ${digest}` };
}

/** The option that approves this exact preview and asks the seat to fix the
    defect upstream too. It carries the whole digest for the same reason. */
export function issueReportFixReplies(digest: string): Record<IssueReportLanguage, string> {
  return { en: `Yes, publish report ${digest} and open a fix PR`, uk: `Так, публікуй звіт ${digest} і відкрий PR з виправленням` };
}

/** What the seat recommends, in the form's option order. "edit" (change the
    text first) is never a recommendation: the seat revises before it asks. */
export const ISSUE_REPORT_CHOICES = ["publish", "publish-and-fix", "fix-locally", "decline"] as const;
export type IssueReportChoice = typeof ISSUE_REPORT_CHOICES[number];

export function issueReportOptionDigest(label: unknown): string | undefined {
  if (typeof label !== "string") return;
  const digest = label.match(/ ([a-f0-9]{64})(?: |$)/)?.[1];
  return digest && [issueReportApprovalReplies(digest), issueReportFixReplies(digest)]
    .some((replies) => Object.values(replies).includes(label)) ? digest : undefined;
}

/** Whether this option label asks for the upstream fix as well as publication. */
export function issueReportFixRequested(label: unknown): boolean {
  const digest = issueReportOptionDigest(label);
  return !!digest && Object.values(issueReportFixReplies(digest)).includes(label as string);
}

/** The decision form that asks the operator about one preview, in their
    language, with the seat's recommended choice marked. */
export function issueReportApprovalForm(preview: { digest: string; title: string }, language: IssueReportLanguage, recommend: IssueReportChoice = "publish"): { title: string; questions: PrototypeQuestion[] } {
  const uk = language === "uk";
  const options: Record<IssueReportChoice | "edit", string> = {
    publish: issueReportApprovalReplies(preview.digest)[language],
    "publish-and-fix": issueReportFixReplies(preview.digest)[language],
    "fix-locally": uk ? "Не публікуй; виправ лише локально" : "Do not publish; fix it locally only",
    edit: uk ? "Ні, спершу змініть текст" : "No, change the text first",
    decline: uk ? "Ні, не публікуйте" : "No, do not publish it",
  };
  return {
    title: uk ? "Опублікувати звіт про помилку?" : "Publish the bug report?",
    questions: [{
      id: ISSUE_REPORT_QUESTION_ID,
      text: uk
        ? `Опублікувати звіт «${preview.title}» без змін як публічний issue у репозиторії Delegatus? Текст у чаті. Агент може й виправити помилку.`
        : `File the report «${preview.title}» exactly as previewed in chat as a public issue in the Delegatus repository? The agent can also fix it.`,
      options: (["publish", "publish-and-fix", "fix-locally", "edit", "decline"] as const)
        .map((choice) => ({ label: options[choice], ...(choice === recommend ? { recommended: true } : {}) })),
      other: true,
    }],
  };
}

/** The three-option form asked before the fix options existed. A round asked
    that way still publishes on its first option; its other two never approve. */
function legacyIssueReportApprovalForm(preview: { digest: string; title: string }, language: IssueReportLanguage): { title: string; questions: PrototypeQuestion[] } {
  const uk = language === "uk";
  return {
    title: uk ? "Опублікувати звіт про помилку?" : "Publish the bug report?",
    questions: [{
      id: ISSUE_REPORT_QUESTION_ID,
      text: uk
        ? `Опублікувати звіт «${preview.title}» без жодних змін як публічний issue в репозиторії Delegatus? Повний текст показано в чаті.`
        : `File the report «${preview.title}» exactly as previewed in chat as a public issue in the Delegatus repository?`,
      options: [
        { label: issueReportApprovalReplies(preview.digest)[language], recommended: true },
        { label: uk ? "Ні, спершу змініть текст" : "No, change the text first" },
        { label: uk ? "Ні, не публікуйте" : "No, do not publish it" },
      ],
      other: true,
    }],
  };
}

/** The language of the approval form this round asks, when it asks exactly
    the form for this preview; null for any other round. */
export function issueReportFormLanguage(round: Pick<PrototypeReviewRound, "title" | "questions"> & { variants: readonly unknown[] },
  preview: { digest: string; title: string }): IssueReportLanguage | null {
  if (round.variants.length) return null;
  /* Field by field, so a stored round's key order cannot matter. */
  const shape = (form: { title: string; questions?: PrototypeQuestion[] }) => JSON.stringify([form.title, (form.questions ?? []).map((question) =>
    [question.id, question.text, question.multiple === true, question.other === true, question.options.map((option) => [option.label, option.recommended === true])])]);
  const asked = shape(round);
  return (["en", "uk"] as const).find((language) => [legacyIssueReportApprovalForm(preview, language),
    ...ISSUE_REPORT_CHOICES.map((choice) => issueReportApprovalForm(preview, language, choice))]
    .some((form) => shape(form) === asked)) ?? null;
}

/** A person chose an approving option, explicitly: a form taken on its
    recommendations, a set-aside question, «Other», a custom note and an
    agent's decision approve nothing. Pass the question's options to admit
    every option that names the report (publish, publish and fix); without
    them only the first option approves, which is what other forms reusing
    this check mean. */
export function issueReportDecisionApproves(decision: PrototypeReviewRound["decision"], questionId = ISSUE_REPORT_QUESTION_ID,
  options?: readonly { label: string }[]): boolean {
  if (!decision || decision.skipped || decision.rejected || decision.recommendedWithReservation) return false;
  if (decision.decidedBy?.kind !== "operator" && decision.decidedBy?.kind !== "member") return false;
  return explicitIssueReportApproval(decision.answers, questionId, options);
}

export function explicitIssueReportApproval(answers: PrototypeAnswer[] | undefined, questionId = ISSUE_REPORT_QUESTION_ID,
  options?: readonly { label: string }[]): boolean {
  const answer = answers?.find((entry) => entry.questionId === questionId);
  if (!answer || answer.skipped || answer.other || answer.customText || answer.options.length !== 1) return false;
  const index = answer.options[0]!;
  if (!options) return index === 0;
  const digest = issueReportOptionDigest(options[0]?.label);
  return !!digest && issueReportOptionDigest(options[index]?.label) === digest;
}

/** The label of the option a decision chose on the report question, if one. */
export function issueReportChosenLabel(round: Pick<PrototypeReviewRound, "questions" | "decision">): string | undefined {
  const question = round.questions?.find((entry) => entry.id === ISSUE_REPORT_QUESTION_ID);
  const answer = round.decision?.answers?.find((entry) => entry.questionId === ISSUE_REPORT_QUESTION_ID);
  return answer?.options.length === 1 ? question?.options[answer.options[0]!]?.label : undefined;
}

/** The options of a round's report question, for the approval checks above. */
export function issueReportOptions(round: Pick<PrototypeReviewRound, "questions"> | undefined): readonly { label: string }[] | undefined {
  return round?.questions?.find((entry) => entry.id === ISSUE_REPORT_QUESTION_ID)?.options;
}
