/**
 * The seat's side of a link proposal: the one decision form the operator
 * answers by confirming on the other install, and the word back to the seat
 * once it ends (docs/design/linked-installs.md M.14).
 */
import { currentSeat } from "@/lib/orchestrator/seatChannel";
import { operatorLocale } from "@/lib/operator/settings";
import { prototypeDelivery } from "@/lib/prototypeReview/decision";
import { findSeatRound, mutateSeatRound } from "@/lib/prototypeReview/seatRounds";
import { publishPrototype } from "@/lib/prototypeReview/store";
import { postPrototypeReviewToTelegram } from "@/lib/prototypeReview/telegramPost";
import type { PrototypeReviewRound, PublishPrototypeInput } from "@/lib/prototypeReview/types";
import { teamMode } from "@/lib/team/sessions";
import { existingTeamStore } from "@/lib/team/store";

import { setProposalForm, proposalView, type LinkProposal, type ProposalSeatPorts, type ProposalView } from "./linkProposals";
import { readSelf } from "./self";

export const LINK_QUESTION = "link-installs";
const clip = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

/** The form: its one link opens the confirmation on the other install. A team
    install also needs its owner's answer here (`proposalSeatPorts.held`). */
export function linkProposalForm(view: ProposalView, here: string, language: "en" | "uk", ownerAnswers = false): PublishPrototypeInput {
  const uk = language === "uk";
  const machine = clip(here, 40), host = clip(view.host, 60);
  const projects = view.projects.length ? clip(view.projects.join(", "), 60) : "";
  const owner = !ownerAnswers ? "" : uk
    ? " Потім власник цієї інсталяції відповідає тут: без цього вона не під’єднається."
    : " Then the owner of this install answers here: it connects only after that.";
  return {
    clientRequestId: `link-proposal:${view.id}`,
    title: uk ? "Пов’язати інсталяції" : "Link installs",
    questions: [{
      id: LINK_QUESTION, skippable: false,
      text: uk
        ? `Пов’язати ${machine} з ${host}${projects ? ` і поділитися: ${projects}` : ""}? Підтвердьте на тій машині за посиланням; там буде код ${view.match}.${owner}`
        : `Link ${machine} with ${host}${projects ? ` and share ${projects}` : ""}? Confirm on that machine through the link; it shows the code ${view.match}.${owner}`,
      options: [
        { label: uk ? "Підтверджу на тій сторінці" : "I confirm on that page", recommended: true },
        { label: uk ? "Не пов’язувати" : "Do not link" },
      ],
      links: [{ href: view.confirmUrl!, label: uk ? `Відкрити підтвердження на ${view.host}` : `Open the confirmation on ${view.host}` }],
    }],
  };
}

/** Publishes the form for a seat's waiting proposal and records it there. */
export async function publishLinkProposalForm(proposal: LinkProposal, authorize: () => void): Promise<string> {
  if (proposal.source.kind !== "seat") throw new Error("only a seat's proposal has a form");
  const view = proposalView(proposal);
  const form = linkProposalForm(view, readSelf()?.label ?? "", operatorLocale() ?? "en", teamMode() === "team");
  const round = await publishPrototype(form, null, { conversationId: proposal.source.conversationId }, proposal.source.project, undefined, authorize,
    new Set([view.confirmUrl!]));
  setProposalForm(proposal.id, round.id);
  // The link travels to the operator's phone as every decision form does. The
  // form is published by now, so a failed post leaves the proposal standing.
  await postPrototypeReviewToTelegram(round).catch(() => { console.warn("[linked installs] link form was not posted to Telegram"); });
  return round.id;
}

export function linkProposalNotice(row: LinkProposal): string {
  const host = new URL(row.url).host;
  const outcome = row.status === "linked"
    ? `linked.${row.projects.length ? row.error === "cannot-share" ? " A proposed project could not be shared from this machine; check Linked installs." : ` Shared from this machine: ${row.projects.map((project) => project.name).join(", ")}.` : " No project is shared yet; link_share_project shares one."}`
    : row.status === "refused" ? "the operator refused it on that machine."
      : row.status === "expired" ? "nobody confirmed in time. Call link_propose again to ask again."
        : row.status === "cancelled" ? "withdrawn."
          : `failed (${row.error ?? "unknown"}).`;
  return `Link with ${host}: ${outcome}`;
}

const formDecision = (proposal: LinkProposal) => proposal.reviewId ? findSeatRound(proposal.reviewId)?.decision : undefined;
const chose = (decision: NonNullable<PrototypeReviewRound["decision"]>, option: number) =>
  decision.answers?.some((answer) => answer.questionId === LINK_QUESTION && !answer.skipped && answer.options.length === 1 && answer.options[0] === option) === true;

export const proposalSeatPorts: ProposalSeatPorts = {
  declined(proposal) {
    const decision = formDecision(proposal);
    return !!decision && (decision.decidedBy?.kind === "operator" || decision.decidedBy?.kind === "member")
      && (decision.rejected === true || chose(decision, 1));
  },
  /* Connecting with a pair code is the owner's action on a team install, so
     there a seat's proposal waits for an owner to choose the link on its form.
     A solo install has one operator, whose confirmation on the other side is
     the whole consent. */
  held(proposal) {
    if (teamMode() !== "team") return false;
    const decision = formDecision(proposal);
    const by = decision?.decidedBy;
    const member = by?.kind === "member" ? existingTeamStore()?.member(by.memberId) : null;
    return !(decision && member?.role === "owner" && member.status === "active" && chose(decision, 0));
  },
  async settled(proposal) {
    if (proposal.source.kind !== "seat") return true;
    if (proposal.reviewId && findSeatRound(proposal.reviewId)) mutateSeatRound(proposal.reviewId, (round) => {
      if (round.decision) return;
      round.decision = { chosen: [], comment: `Linked installs: ${proposal.status}`, at: new Date().toISOString(),
        decidedBy: { kind: "agent", conversationId: (proposal.source as { conversationId: string }).conversationId },
        delivery: { state: "sent", clientMessageId: `link-proposal:${proposal.id}:close`, conversationId: null, text: "" } };
    });
    const seat = currentSeat(proposal.source.project);
    if (!seat?.conversationId) return false;
    const result = await prototypeDelivery.send({ chosen: [], comment: "", at: new Date().toISOString(),
      decidedBy: { kind: "agent", conversationId: proposal.source.conversationId },
      delivery: { state: "pending", clientMessageId: `link-proposal:${proposal.id}:${proposal.status}`, conversationId: seat.conversationId, text: linkProposalNotice(proposal) } });
    return result.state === "sent";
  },
};
