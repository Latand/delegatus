import { createHash } from "node:crypto";
import type { Pipeline } from "@/lib/pipelines/types";

/** The creation receipt of the lane that repairs a red main. Only the
    post-merge watch creates a lane under it: every caller's own create is
    recorded under a key the server prefixes, so no request can carry one. */
type Receipt = NonNullable<Pipeline["creationRequest"]>;

export const RED_MAIN_FIX_STAGE = "fix";
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

export function redMainReceipt(merge: { repository: string; mergeCommit?: string | null }): Receipt {
  const key = `red-main:${sha256(JSON.stringify([merge.repository, merge.mergeCommit]))}`;
  return { key, digest: sha256(key) };
}

export function isRedMainReceipt(receipt: Receipt | null | undefined): boolean {
  return !!receipt && /^red-main:[0-9a-f]{64}$/.test(receipt.key) && receipt.digest === sha256(receipt.key);
}

/** The one stage of that lane which writes. A stage added to the lane later is
    other work and has no part in this. */
export function repairsRedMain(lane: Pick<Pipeline, "creationRequest"> | null | undefined, stageId: string | null | undefined): boolean {
  return stageId === RED_MAIN_FIX_STAGE && isRedMainReceipt(lane?.creationRequest);
}
