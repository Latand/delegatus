import { refreshReservation } from "@/lib/forge/autoRefresh";
import { ORIGIN_MAIN_SHA } from "./engine.fixture";
import { integrationRecord } from "./integration";
import { buildPipeline } from "./store";
import type { Pipeline } from "./types";

export function resolverFixture(id: string, now: string, paired = true): Pipeline {
  const pr = id === "item-a" ? 11 : 12;
  const p = buildPipeline({
    id, task: "Resolver capacity", project: "viewer", repoDir: "/fixture/repo", srcPath: null,
    srcConversationId: null, now, state: "draft", publication: "remote-branch",
    stages: [{ id: "feature", kind: "run", prompt: "Feature", next: null, effectiveRole: {
      roleId: null, engine: "codex", model: null, effort: null, access: "read-write", promptScaffold: null,
    } }],
  });
  Object.assign(p, { state: "completed", cursor: null, closedAt: now, baseBranch: "main",
    baseRef: ORIGIN_MAIN_SHA, lastPassedCommit: ORIGIN_MAIN_SHA });
  p.delivery = {
    target: { repository: "repo-capacity", remote: "https://example.invalid/owner/repo.git", branch: `refs/heads/${p.branch}`, pr },
    disposition: "owner", publish: "disabled", active: false, ownerId: id, epoch: 1, journal: [],
  };
  p.merge = {
    state: "refreshing", by: null, repository: "acme/widgets", prNumber: pr, policyChangedAt: now,
    reviewedHead: ORIGIN_MAIN_SHA, chain: [ORIGIN_MAIN_SHA], updates: [], seenChecks: [],
    head: null, headSeenAt: null, lastChecks: null, readAt: null, nextReadAt: null, requestedAt: now,
    mergedHead: null, mergeCommit: null, method: null, mergedAt: null, attempts: 0, reason: null,
    blockedAt: null, updatedAt: now,
  };
  p.merge.refresh = refreshReservation(p, "b".repeat(40), ORIGIN_MAIN_SHA, Date.parse(now), "main");
  p.merge.integration = integrationRecord(p, now);
  if (paired) p.merge.integration.batch = {
    owner: "item-a", items: ["item-a", "item-b"], cursor: 0, deadline: p.merge.integration.deadline,
  };
  return p;
}
