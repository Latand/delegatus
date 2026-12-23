/**
 * The seat's side of a link proposal: the one decision form the operator
 * answers, by confirming on the other install and, where this install owes an
 * answer of its own, on the form, and the word back to the seat once it ends
 * (docs/design/linked-installs.md M.14).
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
import { labelRefusalText } from "./labels";
import { readSelf } from "./self";
import { readPeers } from "./state";

export const LINK_QUESTION = "link-installs";
const clip = (value: string, length: number) => value.length > length ? `${value.slice(0, length - 1)}…` : value;

/** Who has to answer the form here before this install connects to `url`: on a
    team install its owner, on a solo install the operator when no link record,
    in any state, names that address. Null when nobody has to. */
export function answerOwedHere(url: string): "owner" | "operator" | null {
  if (teamMode() === "team") return "owner";
  return readPeers().peers.some((peer) => peer.url === url) ? null : "operator";
}

/** The form: its one link opens the confirmation on the other install. `owed`
    names the answer this install also needs here (`proposalSeatPorts.held`).
    For an address with no link record the recommended option is the refusal, so
    only choosing to allow it approves. */
export function linkProposalForm(view: ProposalView, here: string, language: "en" | "uk", owed: ReturnType<typeof answerOwedHere> = null): PublishPrototypeInput {
  const uk = language === "uk";
  const machine = clip(here, 40), host = clip(view.host, 60);
  const projects = view.projects.length ? clip(view.projects.join(", "), 60) : "";
  const shared = !projects ? "" : uk ? ` і поділитися: ${projects}` : ` and share ${projects}`;
  const confirm = uk
    ? ` Підтвердьте на тій машині за посиланням; там буде код ${view.match}.`
    : ` Confirm on that machine through the link; it shows the code ${view.match}.`;
  const rest = owed === "operator" ? uk
    ? ` Зв’язку з цією адресою ще не записано: дозвольте тут і підтвердьте там (код ${view.match}).`
    : ` No link to it is on record: allow it here and confirm there (code ${view.match}).`
    : owed !== "owner" ? confirm : confirm + (uk
      ? " Потім власник цієї інсталяції відповідає тут: без цього вона не під’єднається."
      : " Then the owner of this install answers here: it connects only after that.");
  const local = owed === "operator";
  return {
    clientRequestId: `link-proposal:${view.id}`,
    title: uk ? "Пов’язати інсталяції" : "Link installs",
    questions: [{
      id: LINK_QUESTION, skippable: false,
      text: uk ? `Пов’язати ${machine} з ${host}${shared}?${rest}` : `Link ${machine} with ${host}${shared}?${rest}`,
      options: [
        { label: local ? uk ? "Дозволити; підтверджу на тій сторінці" : "Allow; I confirm on that page" : uk ? "Підтверджу на тій сторінці" : "I confirm on that page", ...(local ? {} : { recommended: true }) },
        { label: uk ? "Не пов’язувати" : "Do not link", ...(local ? { recommended: true } : {}) },
      ],
      links: [{ href: view.confirmUrl!, label: uk ? `Відкрити підтвердження на ${view.host}` : `Open the confirmation on ${view.host}` }],
    }],
  };
}

/** Publishes the form for a seat's waiting proposal and records it there. */
export async function publishLinkProposalForm(proposal: LinkProposal, authorize: () => void): Promise<string> {
  if (proposal.source.kind !== "seat") throw new Error("only a seat's proposal has a form");
  const view = proposalView(proposal);
  const form = linkProposalForm(view, readSelf()?.label ?? "", operatorLocale() ?? "en", answerOwedHere(proposal.url));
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
          : `failed (${row.error ?? "unknown"}).${labelRefusalText(row.error, row.detail, row.ownLabel)?.replace(/^/, " ") ?? ""}`;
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
     On a solo install an address with no link record waits for the operator to
     allow it on that form: a seat steered to a stranger's address would
     otherwise link as soon as the stranger confirmed. An agent's answer, a
     skip and an answer in the operator's own words allow nothing. */
  held(proposal) {
    const owed = answerOwedHere(proposal.url);
    if (!owed) return false;
    const decision = formDecision(proposal);
    if (!decision || !chose(decision, 0)) return true;
    const by = decision.decidedBy;
    if (owed === "operator") return !(by?.kind === "operator" && !decision.skipped && !decision.rejected
      && !decision.answers?.some((answer) => answer.other || answer.customText));
    const member = by?.kind === "member" ? existingTeamStore()?.member(by.memberId) : null;
    return !(member?.role === "owner" && member.status === "active");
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
