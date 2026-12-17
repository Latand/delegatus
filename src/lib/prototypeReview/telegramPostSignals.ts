import { prototypeDeliveryExhausted, prototypeDeliverySettled } from "./deliveryPolicy";
import { prototypeDeliveryPhase } from "./model";
import { canonicalProject } from "@/lib/projects/aliases";
import { linkedContext, runsElsewhere } from "@/lib/links/linked";
import type { BoardTask } from "@/lib/tasks/types";
import type { SeatTickSignalInput } from "@/lib/monitor/types";
import type { PrototypeReviewRound } from "./types";
import { readExistingPrototypeDismissals } from "@/lib/attention/dismissals";
import { mutatePrototypeRound } from "./store";
import { isTelegramBotErrorCode } from "@/lib/telegram/bot/contracts";
import { isTelegramDestinationConfigurationReason, telegramPostFailureDetail } from "./telegramPostFailure";

/** A dismissed round, read as the review list reads it: the dismissal names
    this round and the same task (or none). An unreadable store dismisses nothing. */
function dismissedRounds(): (round: PrototypeReviewRound) => boolean {
  let index: ReturnType<typeof readExistingPrototypeDismissals>;
  try { index = readExistingPrototypeDismissals(); } catch { return () => false; }
  return round => index.get(`prototype:${round.id}`)?.taskId === round.taskId;
}

type TelegramPostSignalRecipient = { conversationId: string; seatEpoch: number | null };

/** What the seat tick knows of earlier wakes: the failure signals landed
    wakes carried (kept across rotation), and this seat's shown item versions. */
export interface TelegramPostSignalDelivery {
  landed?: readonly { id: string; conversationId: string | null; seatEpoch: number | null }[];
  shown?: readonly string[];
  versionOf?: (signal: SeatTickSignalInput) => string;
  recipient?: TelegramPostSignalRecipient;
  /** Records the announcement on the round; false leaves the signal raised. */
  acknowledge?: (round: PrototypeReviewRound, recipient: TelegramPostSignalRecipient) => boolean;
}

/** Mark the observed failure, provided it still occupies the receipt. */
export function markTelegramPostSeatNotified(round: PrototypeReviewRound, recipient: TelegramPostSignalRecipient, at = new Date()): boolean {
  const post = round.telegramPost;
  if (!post) return false;
  try {
    return mutatePrototypeRound(round.taskId, round.id, held => {
      const current = held.telegramPost;
      if (!current || (current.state !== "failed" && current.state !== "uncertain")) return false;
      if (current.failureId !== post.failureId || current.key !== post.key || current.at !== post.at
        || current.state !== post.state || current.reason !== post.reason) return false;
      if (!current.seatNotified) current.seatNotified = { at: at.toISOString(), ...recipient };
      return true;
    });
  } catch { return false; /* A busy or missing store keeps the signal for the next check. */ }
}

/** Telegram failure signals only for rounds still waiting on the operator.
    A round that holds a decision or was dismissed needs no resend, and a
    receipt a seat wake already carried is not raised again, also not to a
    successor seat after rotation. */
function telegramFailureRaised(round: PrototypeReviewRound, dismissed: (round: PrototypeReviewRound) => boolean): boolean {
  const post = round.telegramPost;
  return !!post && ["failed", "uncertain"].includes(post.state) && !isTelegramDestinationConfigurationReason(post.reason)
    && !round.decision && !round.supersededBy && !post.seatNotified && !dismissed(round);
}

/** Failure obligations join the seat's existing wake agenda as durable items. */
export function telegramPostSignals(project: string, tasks: readonly BoardTask[], seatRounds: readonly PrototypeReviewRound[],
  delivery?: TelegramPostSignalDelivery): SeatTickSignalInput[] {
  const context = linkedContext();
  const rounds = [...tasks.filter(t => !runsElsewhere(t, context)).flatMap(t => t.prototypeReviews ?? []), ...seatRounds]
    .filter(r => canonicalProject(r.project) === canonicalProject(project));
  return [...rounds.filter(round => round.decision && !prototypeDeliverySettled(round.decision.delivery) && (["failed", "uncertain", "no-orchestrator"].includes(round.decision.delivery.state)
      || (round.decision.delivery.failures ?? 0) > 0 || prototypeDeliveryExhausted(round.decision, Date.now())
      || prototypeDeliveryPhase(round.decision.delivery, Date.now()) === "attention"))
    .map(round => {
      const byLegatus = round.decision!.decidedBy?.kind === "legatus";
      return { id: `prototype-answer:${round.id}:${round.decision!.delivery.clientMessageId}`, actionable: true,
        label: `Saved ${byLegatus ? "Legatus" : "operator"} answer needs delivery verification; reviewId ${round.id}${round.taskId ? `; taskId ${round.taskId}` : ""}. ${byLegatus ? "Legatus" : "The operator"} already answered. Verify operation ${round.decision!.delivery.operationId ?? "not admitted"} before acting; never resend an uncertain execution. Read read_prototype_review${round.taskId ? ` with taskId ${round.taskId}` : " without taskId"} for the full record. Saved answer follows:\n${round.decision!.delivery.text}` };
    }), ...telegramFailureSignals(rounds, delivery)];
}

function telegramFailureSignals(rounds: readonly PrototypeReviewRound[], delivery: TelegramPostSignalDelivery | undefined): SeatTickSignalInput[] {
  const failing = rounds.filter(round => round.telegramPost && ["failed", "uncertain"].includes(round.telegramPost.state));
  if (!failing.length) return [];
  const dismissed = dismissedRounds();
  const acknowledge = delivery?.acknowledge ?? markTelegramPostSeatNotified;
  return failing.filter(round => telegramFailureRaised(round, dismissed)).flatMap(r => {
    const post = r.telegramPost!;
    const reason = isTelegramBotErrorCode(post.reason) || post.reason === "destination_unavailable" ? post.reason : "unavailable";
      const detail = post.reasonDetail ? telegramPostFailureDetail(reason) : undefined;
    const guidance = post.state === "uncertain" ? "Check which parts reached Telegram using the existing receipt."
      : "Read the review and resend with resend_prototype_review_telegram and a fresh clientRequestId.";
    const label = (code: string, cause?: string) =>
      `Prototype Telegram post ${post.state}: ${code}${cause ? ` (${cause})` : ""}; reviewId ${r.id}. ${guidance}`;
    const signal = {
      id: post.failureId ? `prototype-telegram:failure:${r.id}:${post.failureId}` : `prototype-telegram:${r.id}:${post.key}`,
      actionable: true, label: label(reason, detail),
    };
    // A landed wake carried it: its landing recorded the signal, and that
    // record survives rotation, so no seat is woken for it again. It is also
    // written on the round, which outlives the bounded record.
    const landed = delivery?.landed?.find(entry => entry.id === signal.id);
    if (landed) {
      if (landed.conversationId) acknowledge(r, { conversationId: landed.conversationId, seatEpoch: landed.seatEpoch });
      return [];
    }
    // Older rows can have only the current seat's version of the original
    // label. Hash it for matching without returning its stored prose in a wake.
    if (!post.failureId && delivery?.recipient && delivery.versionOf && delivery.shown?.length) {
      const legacy = { ...signal, label: label(post.reason ?? "unavailable", post.reasonDetail) };
      if (delivery.shown.includes(delivery.versionOf(legacy)) && acknowledge(r, delivery.recipient)) return [];
    }
    return [signal];
  });
}
