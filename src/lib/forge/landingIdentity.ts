import { deliveryPullRequestRepository, githubRepositoryOfRemote } from "./workLinks";

export type LandingIdentity = {
  prRepository?: string | null;
  prNumber?: number | null;
  headRepository?: string | null;
  branch?: string | null;
};

export function deliveryLandingIdentity(target: { remote: string; prRepository?: string; pr?: number; branch: string }): LandingIdentity {
  return { prRepository: deliveryPullRequestRepository(target), prNumber: target.pr,
    headRepository: githubRepositoryOfRemote(target.remote), branch: target.branch };
}

export function landingKeys(identity: LandingIdentity): string[] {
  const keys: string[] = [];
  if (identity.prRepository && identity.prNumber) keys.push(`pr:${identity.prRepository.toLowerCase()}#${identity.prNumber}`);
  if (identity.headRepository && identity.branch) keys.push(`ref:${identity.headRepository.toLowerCase()}:${identity.branch}`);
  return keys;
}

/** A batch reservation holds its keys for this long before the merger
 * records its merge intent; past it, an intent-less reservation holds nothing. */
export const BATCH_LANDING_ADMISSION_MS = 2 * 60_000;
/** After the merge intent, the hold lasts this long; past it, the auto-merge
 * sweep reconciles the reservation from the batch PR's live state. */
export const BATCH_LANDING_INTENT_MS = 15 * 60_000;
/** The merger stops before its merge request when less than this is left. */
export const BATCH_LANDING_MERGE_MARGIN_MS = 3 * 60_000;

/** A batch reservation that still holds a key. `expired` is a recorded merge
 * intent whose lease ran out before anyone confirmed the outcome. */
export type BatchLandingHold = { reservation: string; repository: string; batch: number | null; expired: boolean };

export type BatchLandingLease = { reservation: string; repository: string; batch: number | null; intent: boolean; expiresAt: number };
