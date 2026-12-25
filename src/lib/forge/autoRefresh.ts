import { createHash } from "node:crypto";
import type { CreatePipelineRequest, Pipeline, PipelineRefresh } from "@/lib/pipelines/types";
import type { MergeOnReviewSetting } from "@/lib/projects/settings";
import type { LiveMergerScope } from "@/lib/runtime/checkoutMergerRecovery";
import { mergeEligible } from "./autoMerge";
import { pipelineHasPullRequest } from "./resolve";

export type RefreshLineage = { srcPath: string | null; srcConversationId: string | null; srcDeputyConversationId?: string };
export type RefreshOptions = {
  creationRequest: { key: string; digest: string };
  refreshOf: { pipelineId: string; base: string; lineage: RefreshLineage };
};

/** Admission at a fresh conflict or BEHIND read; an old block starts no work. */
export function refreshAdmission(lane: Pipeline, pipelines: readonly Pipeline[], setting: MergeOnReviewSetting): boolean {
  return deliveryOwnership(lane, pipelines, setting) && lane.merge!.refresh?.attempt !== lane.merge!.attempts;
}

/** The finished lane still owns its PR's delivery branch, unchanged since it
 * was read, and no open lane works on that branch or PR. Shared by refresh
 * admission and the merge runner's own base update. */
export function deliveryOwnership(lane: Pipeline, pipelines: readonly Pipeline[], setting: MergeOnReviewSetting): boolean {
  const delivery = lane.delivery;
  const merge = lane.merge;
  const current = pipelines.find(candidate => candidate.id === lane.id);
  if (!current || current.repoDir !== lane.repoDir || current.lastPassedCommit !== lane.lastPassedCommit || current.merge?.updatedAt !== merge?.updatedAt
    || current.delivery?.target.branch !== delivery?.target.branch || current.delivery?.target.remote !== delivery?.target.remote
    || current.delivery?.target.repository !== delivery?.target.repository || current.delivery?.target.pr !== delivery?.target.pr
    || current.delivery?.active || current.delivery?.disposition !== "owner" || !mergeEligible(current)) return false;
  if (!setting.enabled || !mergeEligible(lane) || !delivery || delivery.disposition !== "owner" || delivery.active
    || !merge?.prNumber) return false;
  return !pipelines.some((other) => {
    if (other.id === lane.id || other.hiddenAt || other.state === "completed" || other.state === "closed") return false;
    const target = other.delivery?.target;
    return (target?.repository === delivery.target.repository && target.branch === delivery.target.branch)
      || pipelineHasPullRequest(other, merge.repository, merge.prNumber!);
  });
}

/** The child retains this immutable key in both the hot and archived stores. */
export function refreshTupleKey(lane: Pipeline, base: string, head: string): string {
  const tuple = [lane.merge!.repository, lane.merge!.prNumber, head, base];
  return `auto-refresh:${createHash("sha256").update(JSON.stringify(tuple)).digest("hex")}`;
}

export function refreshReservation(lane: Pipeline, base: string, head: string, now: number, baseBranch?: string): PipelineRefresh {
  const attempt = lane.merge!.attempts;
  const key = refreshTupleKey(lane, base, head);
  return { attempt, base, head, key, ...(baseBranch ? { baseBranch } : {}),
    digest: createHash("sha256").update(JSON.stringify([key, base, head, lane.merge!.prNumber, ...(baseBranch ? [baseBranch] : [])])).digest("hex"),
    requestedAt: new Date(now).toISOString(), pipelineId: null };
}

/** Hot reservations cover pending creation and older children with lane-based
 * keys. Created tuple-keyed children are also looked up in the durable index. */
export function refreshWasRequested(lane: Pipeline, pipelines: readonly Pipeline[], base: string, head: string): boolean {
  return pipelines.some(({ merge }) => merge?.repository === lane.merge!.repository
    && merge.prNumber === lane.merge!.prNumber && merge.refresh?.base === base && merge.refresh.head === head);
}

/** PR numbers named by a merger's authorized scope (`N@reviewedSha` pairs,
 * separated by commas, semicolons or whitespace), or null when a token is not
 * such a pair. An empty scope names none. */
export function mergerScopePullRequests(prs: string): number[] | null {
  const numbers: number[] = [];
  for (const token of prs.split(/[\s,;]+/).filter(Boolean)) {
    const pair = /^#?(\d+)@[0-9a-f]{7,40}$/i.exec(token);
    if (!pair) return null;
    numbers.push(Number(pair[1]));
  }
  return numbers;
}

/** Why no refresh lane may start for this PR while a live standalone merger
 * of the lane's project holds it in its authorized scope, or while that hold
 * cannot be read; null when no merger holds it. A merger of another project
 * holds nothing here; one whose project or scope cannot be read holds
 * whatever it might name. */
export function liveMergerHold(lane: Pipeline, scopes: () => readonly LiveMergerScope[], canonical: (project: string) => string = project => project): string | null {
  const pr = lane.merge?.prNumber;
  if (!pr) return null;
  let read: readonly LiveMergerScope[];
  try { read = scopes(); }
  catch (error) {
    return `refresh skipped: merger ownership of PR #${pr} could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  const project = canonical(lane.project);
  for (const scope of read) {
    if (scope.project !== null && canonical(scope.project) !== project) continue;
    if (scope.prs === null) {
      return `refresh skipped: live merger ${scope.conversationId} recorded no authorized PR scope, so its ownership of PR #${pr} could not be read`;
    }
    const numbers = mergerScopePullRequests(scope.prs);
    if (numbers === null) {
      return `refresh skipped: live merger ${scope.conversationId} has an unreadable authorized PR scope, so its ownership of PR #${pr} could not be read`;
    }
    if (!numbers.includes(pr)) continue;
    if (scope.project === null) {
      return `refresh skipped: live merger ${scope.conversationId} names PR #${pr} but no project, so its ownership could not be read`;
    }
    return `refresh held: live merger ${scope.conversationId} holds PR #${pr} in its authorized scope`;
  }
  return null;
}

/** Account and tier are selected against live capacity at each stage launch.
 * The stages name their roles only: their engine, model, effort and service
 * tier come from the project's role resolution at creation, as for any other
 * stage with a role and no explicit runtime. */
export function refreshRequest(lane: Pipeline, legacyBase = "main"): CreatePipelineRequest {
  const merge = lane.merge!;
  const refresh = merge.refresh!;
  const target = lane.delivery!.target;
  const base = refresh.baseBranch ?? legacyBase;
  const facts = `PR #${merge.prNumber}; finished lane ${lane.id}; base ${base} at ${refresh.base}; admitted PR head ${refresh.head}; delivery ${target.branch}.`;
  const merger = { roleId: "merger" as const, params: { prs: `${merge.prNumber}@${refresh.head}` } };
  return {
    task: `#${merge.prNumber} ${lane.task.split("\n")[0]!.slice(0, 60)}: merge current ${base}, review the merge resolution only`,
    ...(lane.prTitle ? { prTitle: lane.prTitle } : {}),
    taskIds: lane.taskIds,
    finishesTask: lane.finishesTaskIds ?? false,
    repoDir: lane.repoDir,
    baseBranch: base,
    delivery: { branch: target.branch, remote: target.remote, pr: merge.prNumber!, ...(target.prRepository ? { prRepository: target.prRepository } : {}) },
    publication: "remote-branch",
    autoStart: true,
    spec: `Automatic refresh is authorized for a PR behind or in conflict with its base branch.
A content-preserving refresh from ${base} gets one review of the resolution only.
${facts}
Both sides keep their behaviour. Use the Git publication identity and attribution chosen at launch. Keep the engine's noreply Co-Authored-By trailer. Never rebase, force-push or call GitHub update-branch. A semantic conflict parks needs_decision with its file:line and @@ hunk. Review only the resolution. The project's checks must pass.`,
    stages: [
      { id: "refresh", kind: "run", role: merger, next: "review", onFail: null,
        "prompt": `Merge current origin/${base} into this PR's delivery branch ${target.branch} as a merge commit on top of ${refresh.head}. ${facts}
Resolve every conflict so the PR keeps its behaviour and ${base} keeps everything it merged. Never rebase, force-push or call GitHub update-branch. Use the Git publication identity and attribution chosen at launch. Keep your engine's noreply Co-Authored-By trailer.
Run tests of files the PR touches and files the resolution changed, by explicit path using the project's test command and the assembled gate guidance, with isolated HOME, XDG_CONFIG_HOME, TMPDIR and LLV_STATE_DIR, and a closed LLV_VIEWER_CONTROL_URL.
If resolving a conflict would change either side's behaviour, run git merge --abort and report needs_decision with exactly one finding naming the file:line, the @@ hunk header and the behaviour each resolution would change. This stage has no fail edge. Never guess.` },
      { id: "review", kind: "run", role: { roleId: "reviewer" }, next: null,
        onFail: { to: "fix", maxRounds: 1, onExhausted: "advance" },
        "prompt": `Review only the refresh merge on PR #${merge.prNumber}: git show --remerge-diff of the merge commit on top of the admitted PR head ${refresh.head}, plus ${base}'s changes to files the PR touches (git diff ${refresh.head}...<merge>^2 -- <those files>). Confirm no hunk of either side was lost or changed in behaviour and focused tests pass on the merged head.` },
      { id: "fix", kind: "run", role: merger, next: "review", onFail: null,
        "prompt": `Fix the resolution findings on this PR's delivery branch ${target.branch}. Never rebase, force-push or call update-branch. Your verdict is pass unless blocked.` },
    ],
  };
}


/** Integration is another attempt of the outcome that already owns delivery. */
export function integrationStages(lane: Pipeline): CreatePipelineRequest["stages"] {
  const ids: Record<string, string> = { refresh: "integration-resolve", review: "integration-review", fix: "integration-fix" };
  return refreshRequest(lane).stages.map(stage => ({
    ...stage, id: ids[stage.id]!, next: stage.next ? ids[stage.next]! : null,
    ...(stage.onFail ? { onFail: { ...stage.onFail, to: ids[stage.onFail.to]!, onExhausted: "park" as const } } : {}),
    "prompt": stage.id === "review"
      ? `Review integration onto ${lane.merge!.refresh!.base}. Preserve the feature review as historical evidence of its original head. Inspect the integrated tree and ALL base changes since that reviewed head, including transitive contracts, consumers, defaults, configuration, schema, generators, lockfiles, toolchain and policy. Unchanged feature diff does not establish applicability. Require project checks against this exact tree. Unknown impact requires a conservative integration review. Report through this stage's ordinary stage_report.`
      : `${stage.prompt}\nThis is integration work in the existing outcome. Its reservation is ${lane.merge!.refresh!.key}. Work only on this item's branch under the current delivery epoch; do not create another pipeline.`,
  }));
}

/** Both durable integrations and retained legacy carriers write under the
 * repository's resolver capacity. Review stages do not hold that capacity. */
export function isRepositoryResolver(pipeline: Pipeline): boolean {
  const id = pipeline.cursor?.stageId;
  return Boolean(id && (pipeline.merge?.integration && ["integration-resolve", "integration-fix"].includes(id)
    || pipeline.refreshOf && ["refresh", "fix"].includes(id)));
}

export function holdsRepositoryResolverCapacity(pipeline: Pipeline, includeRetryIntent = true): boolean {
  if (!isRepositoryResolver(pipeline)) return false;
  if (pipeline.state === "provisioning") return true;
  if (pipeline.state !== "running") return false;
  const attempt = pipeline.runs.find(run => run.stageId === pipeline.cursor!.stageId)?.attempts.filter(item => !item.historical).at(-1);
  if (attempt?.providerWait && !attempt.providerWait.actionAt && !attempt.providerWait.continuationRequestedAt) return false;
  if (pipeline.merge?.integration) {
    // Two reviews may enqueue fixes together. Only the mutation that
    // persists an attempt acquires capacity at dispatch.
    return attempt ? ["pending", "spawning", "running"].includes(attempt.state) : includeRetryIntent;
  }
  // Preserve legacy retry reservations at sweep admission. Dispatch itself is
  // serialized by the pipeline mutation lease: terminal retry intents have no
  // worker yet, so two resumed carriers must not wait on each other forever.
  if (includeRetryIntent && pipeline.cursor!.state === "pending") return true;
  return Boolean(attempt && ["pending", "spawning", "running", "reviewing"].includes(attempt.state));
}
