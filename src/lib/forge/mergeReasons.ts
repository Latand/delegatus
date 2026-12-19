/*
 * The merge runner's blocked reasons (#2187 §4.4), one plain sentence each.
 * Browser-safe: the runner writes them onto the record, and the board reads
 * them back to say each one in the operator's language.
 */
export const MERGE_REASONS = {
  refreshClosed: "the refresh was closed; finish the resolution review before retrying the merge",
  refreshReviewRequired: "the refresh has not passed its resolution review",
  refreshSameBase: "the refresh did not clear the conflict, and main has not moved since",
  conflict: "conflict with the base branch",
  noChecks: "no checks reported on this head",
  requiredEmpty: "no required checks are configured for the base branch",
  requiredUnknown: "the required check set is unknown",
  noPr: "no pull request is linked to this lane; open or attach its PR, then try the merge again",
  checksTimeout: "checks did not finish in 90 min",
  targetChanged: "the PR targets a different base branch",
  wrongLanding: "the merged PR does not match the lane head and target",
  unpublished: "the draft has no matching published commit",
  noRequired: "no required checks are configured for this draft",
  publishing: "the delivery is still publishing",
  ownership: "multiple lanes claim this pull request",
  ready: "waiting for ready confirmation",
  readyTimeout: "the PR remained a draft after 90 min",
  draft: "the PR is a draft",
  closed: "the PR was closed",
  headChanged: "the PR head changed after the lane finished",
  mainMoving: "main keeps moving",
  unreachable: "GitHub CLI not signed in or unreachable",
  settingOff: "the project's merge setting was turned off",
  changesRequested: "a reviewer requested changes",
  reviewRequired: "branch protection wants an approving review",
  protection: "branch protection wants something else (GitHub says BLOCKED)",
  batchLanding: "waiting for a batch merge to land",
  batchLandingUnknown: "a batch merge outcome is unconfirmed after its lease ended",
} as const;

export type MergeReasonKey = keyof typeof MERGE_REASONS;

/** Older stored reasons remain readable after their wording changes. */
export const LEGACY_MERGE_REASONS: Partial<Record<MergeReasonKey, readonly string[]>> = {
  refreshClosed: ["the refresh was closed before the PR merged"],
};

/** A reason with a part of its own: a named red check, or GitHub's words. */
export const MERGE_REASON_PATTERNS = {
  check: /^check "(.+)" failed(?:; the required check set is unknown)?$/,
  refusedMerge: /^GitHub refused the merge: (.+)$/,
  refusedRefresh: /^Delegatus could not start the refresh: (.+)$/,
  refusedUpdate: /^GitHub refused to update the branch: (.+)$/,
} as const;

export const checkFailedReason = (name: string): string => `check "${name}" failed`;

export function draftDetail(reason: string | null): string | null {
  const prefix = `${MERGE_REASONS.draft}: `;
  return reason?.startsWith(prefix) ? reason.slice(prefix.length) : null;
}

export const MERGE_READINESS_CHANGED = "PR readiness changed before merge dispatch";

export function pendingCheckNames(merge?: { state: string; reason: string | null } | null): string | null {
  if (!merge?.reason) return null;
  const prefix = `${MERGE_READINESS_CHANGED}: `;
  const reason = merge.state === "waiting-checks" ? merge.reason
    : merge.state === "queued" && merge.reason.startsWith(prefix) ? merge.reason.slice(prefix.length) : null;
  if (!reason || reason === "waiting for checks to settle") return null;
  return /^waiting for (.+)$/.exec(reason)?.[1] ?? null;
}

export function timedOutChecks(reason: string | null): string | null {
  const prefix = `${MERGE_REASONS.checksTimeout}: waiting for `;
  return reason?.startsWith(prefix) ? reason.slice(prefix.length) : null;
}
