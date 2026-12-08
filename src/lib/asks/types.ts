/**
 * "Asks you" (docs/research/attention-classifier.md §7, retired 2026-12-04):
 * the mark a conversation entry may still carry from a stored record.
 * Browser-safe: no store and no filesystem here, so the reason model can
 * import it.
 */

/** The open ask `/api/files` stamps on a conversation's current entry. */
export interface OperatorAskMark {
  /** The ask's identity: the needs-you reason id and the report-log line's. */
  id: string;
  /** Epoch ms of the agent message that asks. A newer turn or a newer agent
      message means the operator answered or the agent moved on. */
  messageAt: number;
  /** The agent's own words: the sentence that asks, on one line. */
  gist: string;
}
