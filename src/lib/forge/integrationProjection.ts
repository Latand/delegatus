import type { Pipeline } from "@/lib/pipelines/types";
import { indexMergeSuccessors, mergeWithdrawalReason } from "@/lib/pipelines/mergeSuccessor";
import { mergeOnReviewSetting, type MergeOnReviewSetting } from "@/lib/projects/settings";
import { cachedLanding, hasExplicitReviewHeadMismatch, mergeEligible } from "./autoMerge";
import type { FilesWorkLinks, ForgeCacheView } from "./workLinks";

/** Read model only. Join the authorized board rows to the same cache snapshot
 * as the work links. Never create an actionable merge from this projection. */
export function projectIntegration(rows: Pipeline[], links: FilesWorkLinks, cache: ForgeCacheView,
  setting = mergeOnReviewSetting): Pipeline[] {
  const policies = new Map<string, MergeOnReviewSetting>();
  const owners = indexMergeSuccessors(rows, true);
  return rows.map(lane => {
    if (lane.state !== "completed" || lane.hiddenAt || mergeWithdrawalReason(lane, owners)
      || (lane.merge && lane.merge.state !== "cancelled")) return lane;
    const prs = links.pipelines[lane.id]?.links.filter(link => link.kind === "pr") ?? [];
    const pr = lane.delivery?.target.pr ? prs.find(link => link.number === lane.delivery!.target.pr && link.via.includes("delivery-pr"))
      : prs.length === 1 ? prs[0] : undefined;
    if (!pr && !lane.merge?.prNumber) return lane;
    const number = pr?.number ?? lane.merge!.prNumber!;
    const repository = pr?.repository ?? lane.merge!.repository;
    const evidence = cache.repository(repository)?.pr(number);
    const landed = cachedLanding(lane, evidence);
    /* The forge says merged but the cache cannot prove which head landed or
       where (a row read before base branches were stored, or a merge after a
       further push): the PR is not waiting on anyone, so name nothing. */
    if (!landed && evidence?.state === "merged") return lane;
    const policy = policies.get(lane.project) ?? setting(lane.project);
    policies.set(lane.project, policy);
    const reason = landed ? "merged"
      : !policy.enabled ? "off"
      : !lane.closedAt || !policy.changedAt || !Number.isFinite(Date.parse(lane.closedAt) - Date.parse(policy.changedAt)) ? "unavailable"
      : Date.parse(lane.closedAt) < Date.parse(policy.changedAt) ? "earlier"
      : lane.delivery?.operation?.state === "running" ? "publishing"
      : !lane.lastPassedCommit || !mergeEligible(lane, true) || hasExplicitReviewHeadMismatch(lane) ? "review"
      : lane.merge || !evidence ? "unavailable"
      : evidence.state === "closed" ? "closed" : "admission";
    return { ...lane, integrationHint: { number, reason } };
  });
}
