export const DEFAULT_PUBLICATION_PUSH_MS = 15 * 60_000;
export const PIPELINE_PUBLICATION_PUSH_MS = 25 * 60_000;
export const RUNTIME_PUBLICATION_PUSH_MS = 30 * 60_000;
export const DEADLINE_RETRY_PUBLICATION_PUSH_MS = 45 * 60_000;
export const PUBLICATION_PACK_MARGIN_MS = 60_000;
// The forge closed idle SSH receive-pack sessions after about 360 s.
// See docs/design/container-publication-checks.md for the measurements.
export const PUBLICATION_TRANSPORT_HOOK_MS = 180_000;

/** Changed files a touched-test selection grows with: each changed test runs,
 * and each changed source file selects its sibling tests. */
const SELECTING_SOURCE = /\.(?:[cm]?[jt]sx?)$/;
/** Beyond 30 such files, the comparator's phase allowance (scripts/local-gate-tests.ts
 * comparisonPhaseBudgetMs): 15 minutes and one more minute for every four
 * more files, plus the pack. Smaller change sets keep their kind's budget. */
function selectionBudgetMs(changed: readonly string[]): number {
  const files = changed.filter(file => SELECTING_SOURCE.test(file)).length;
  return files <= 30 ? 0 : DEFAULT_PUBLICATION_PUSH_MS + Math.ceil((files - 30) / 4) * 60_000 + PUBLICATION_PACK_MARGIN_MS;
}

/** These changes select the measured engine suites or publication regressions.
 * A larger change set gets the comparator's larger phase allowance, never more
 * than the deadline retry budget. A recorded deadline grants that budget to
 * all retries of that head. The retry count never compounds the allowance. */
export function publicationPushBudgetMs(changed: readonly string[] | null, retryAfterDeadline = false): number {
  if (retryAfterDeadline) return DEADLINE_RETRY_PUBLICATION_PUSH_MS;
  if (changed === null) return RUNTIME_PUBLICATION_PUSH_MS;
  // Allow the observed multi-minute compilation and type checking under load,
  // with room for the remaining runtime verifiers and pack, under a finite cap.
  const kind = changed.some(file => file === "Dockerfile" || file.startsWith("bin/") || file.startsWith("src/runtime-host/")) ? RUNTIME_PUBLICATION_PUSH_MS
    : changed.some(file => /^src\/lib\/pipelines\/(?:engine(?:\.[^/]+)?\.ts|git\.ts|parkedPublication\.test\.ts|publication(?:\.test)?\.ts)$/.test(file))
      ? PIPELINE_PUBLICATION_PUSH_MS : DEFAULT_PUBLICATION_PUSH_MS;
  return Math.min(DEADLINE_RETRY_PUBLICATION_PUSH_MS, Math.max(kind, selectionBudgetMs(changed)));
}

export function publicationHookDeadline(pushBudgetMs: number, startedAt: number): number {
  return startedAt + pushBudgetMs - PUBLICATION_PACK_MARGIN_MS;
}
