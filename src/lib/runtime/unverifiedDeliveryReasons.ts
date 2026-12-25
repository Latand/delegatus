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
/**
 * The reason on a send the delivery record had already ended when its executor
 * reached it, while the journal still held it exactly as admitted. The journal
 * checks that in the transaction that writes this reason, so the reason itself
 * proves the recipient never received the message.
 */
export const DELIVERY_NEVER_HANDED_OVER =
  "delivery was ended before any executor took it; the message was never handed to the recipient and may be sent again";
export const INJECTION_UNVERIFIED_AFTER_ACTUATION =
  "injection was issued and the structured host did not answer; whether it reached the thread is unverified";
export const DELIVERY_UNVERIFIED_BY_EARLIER_EXECUTOR =
  "delivery was started by an earlier executor; whether it reached the recipient is unverified";
