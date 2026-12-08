import type { DeliveryOperationOwner } from "@/lib/agent/registry";

/**
 * The reasons a message effect carries when it was handed to the engine and
 * the host never answered for it.
 *
 * The delivery queue writes them, and the settlement reads them: a journal
 * that refused the absorbing `uncertain` status leaves `failed` with this
 * reason instead, and that `failed` still means "may have arrived". Kept in a
 * module of their own so the settlement can read them without importing the
 * queue, which imports the settlement.
 */
export const DELIVERY_UNVERIFIED_AFTER_ACTUATION =
  "delivery was started and the structured host did not answer; whether it reached the recipient is unverified";
export const INJECTION_UNVERIFIED_AFTER_ACTUATION =
  "injection was issued and the structured host did not answer; whether it reached the thread is unverified";

export const SEND_LOST_REASON =
  "accepted for delivery but never executed; the delivery journal has fenced it, so it cannot arrive and may be sent again";

export function idleRefusalReason(reason: string | null | undefined): reason is "idle-continuation-cancelled" | "idle-continuation-pre-execution-refused" {
  return reason === "idle-continuation-cancelled" || reason === "idle-continuation-pre-execution-refused";
}

/** Older Viewers projected the same loss for a pristine refusal and one
    following a timed-out write. Only the original journal can distinguish them. */
export function projectedIdleLoss(owner: DeliveryOperationOwner | undefined) {
  if (owner?.terminalState !== "failed" || owner.terminalDisposition !== "lost"
    || owner.command.kind !== "send" || !owner.command.onlyIfIdle || owner.primaryFailure?.status === "rejected") return null;
  const reason = owner.terminalReason === SEND_LOST_REASON ? owner.primaryFailure?.reason : owner.terminalReason;
  return idleRefusalReason(reason) ? reason : null;
}
