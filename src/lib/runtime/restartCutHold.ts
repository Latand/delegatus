/**
 * The host rows a startup pass holds for their restart cut evidence
 * (docs/design/restart-cut-recognition.md): evidence that could not be
 * decided, or that moved after it was. Until the deferral re-probe decides
 * such a row or reaches its cap, nothing replaces the predecessor's ownership
 * of it, and that includes the on-demand recovery a queued message asks for.
 * The message stays accepted for as long as the hold stands: no settlement
 * deadline ends it (sendSettlement.ts), and it is tried again as soon as its
 * row is released. Rows are released one by one. Stage recovery holds until
 * the evidence is resolved, including after the pending-work cap.
 *
 * Kept on the process object: instrumentation and routes can load separate
 * module instances in standalone.
 */
const shared = process as typeof process & {
  __llvRestartCutHeldHostKeys?: Set<string>;
  __llvRestartCutUnresolvedHostKeys?: Set<string>;
  /** Absent until a full pass has asked every row. Holds the checkout merger
      rows whose predecessor could not be judged yet. */
  __llvRestartCutWaitingMergers?: Set<string>;
};

function heldHostKeys(): Set<string> {
  return shared.__llvRestartCutHeldHostKeys ??= new Set();
}

function unresolvedHostKeys(): Set<string> {
  return shared.__llvRestartCutUnresolvedHostKeys ??= new Set();
}

export function holdRestartCutRow(hostKey: string, options: { admitPendingWork?: boolean } = {}): void {
  unresolvedHostKeys().add(hostKey);
  if (options.admitPendingWork) heldHostKeys().delete(hostKey);
  else heldHostKeys().add(hostKey);
}

/** A pass decided the row: nothing holds it any more. */
export function releaseRestartCutRow(hostKey: string): void {
  heldHostKeys().delete(hostKey);
  unresolvedHostKeys().delete(hostKey);
}

/** Replaces the held set with what a completed pass still holds. Each row has
    its own cap, past which pending work may take it. */
export function setRestartCutHeldRows(
  hostKeys: Iterable<string>,
  options: { admitPendingWork?: (hostKey: string) => boolean } = {},
): void {
  const unresolved = new Set(hostKeys);
  shared.__llvRestartCutUnresolvedHostKeys = unresolved;
  shared.__llvRestartCutHeldHostKeys = new Set([...unresolved].filter(key => !options.admitPendingWork?.(key)));
}

export function restartCutEvidenceHolds(hostKey: string): boolean {
  return heldHostKeys().has(hostKey);
}

/** Automatic stage replay requires resolved evidence, regardless of queue admission. */
export function restartCutEvidenceUnresolved(hostKey: string): boolean {
  return unresolvedHostKeys().has(hostKey);
}

/** A pass has asked the rows in its scope, or every row without one, whether
    the restart cut them. Later phases of startup decide no cut of their own. */
export function recordRestartCutRecognition(scope: ReadonlySet<string> | null, waitingMergers: Iterable<string>): void {
  const waiting = scope ? shared.__llvRestartCutWaitingMergers : new Set<string>();
  if (!waiting) return;
  for (const key of scope ?? []) waiting.delete(key);
  for (const key of waitingMergers) waiting.add(key);
  shared.__llvRestartCutWaitingMergers = waiting;
}

/** Whether this process has decided the row: a full pass asked it, and nothing
    holds it for another look. */
export function restartCutRecognized(hostKey: string): boolean {
  const waiting = shared.__llvRestartCutWaitingMergers;
  return waiting !== undefined && !waiting.has(hostKey) && !unresolvedHostKeys().has(hostKey);
}
