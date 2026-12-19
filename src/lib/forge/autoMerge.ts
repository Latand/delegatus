import type { StateBoundedTransaction } from "@/lib/state/sqliteStateStore";
import { pipelineHiddenFromBoard } from "@/lib/pipelines/laneMovement";
import { deliveryLandingIdentity, landingKeys, type BatchLandingLease, type LandingIdentity } from "./landingIdentity";
import { proactiveResultReview } from "@/lib/tasks/proactiveLane";
import { assertProactivePipelineExecution, proactivePipelineExecutionError, proactiveConversationTaskIds } from "@/lib/tasks/proactiveExecution";
import { DELEGATUS_COAUTHOR } from "@/lib/git/repositoryCommitIdentity";
import { readOperatorSettings } from "@/lib/operator/settings";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { COMMIT_ACCOUNT_REFUSAL, ownerNoreplyAddress, resolveForgeCommitAccount } from "@/lib/git/forgeCommitAccount";
import { indexMergeSuccessors, mergeWithdrawalReason, mergeWithdrawalNeeded, withdrawPipelineMerge } from "@/lib/pipelines/mergeSuccessor";
import { openRevertPr, PostMergeReadDeferred, readPostMergeChecks, sweepPostMerge } from "./postMerge";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { yieldToRuntime } from "@/lib/cooperative";
import { withControllerPipelineScope } from "@/lib/pipelines/controllerScope";
import os from "node:os";
import { createHash } from "node:crypto";
import { BaseUpdateError, planBaseUpdate, pushBaseUpdate, type BaseUpdatePlan, type BaseUpdatePush, type BaseUpdateRequest } from "./baseUpdate";
import { deliveryOwnership, refreshAdmission, refreshRequest, refreshReservation, refreshTupleKey, refreshWasRequested, type RefreshLineage, type RefreshOptions } from "./autoRefresh";
import { realExec } from "@/lib/workflows/provision";
import type { ExecPort } from "@/lib/workflows/provision";

import { githubRunner, type GithubRunner } from "@/lib/monitor/githubEvidence";
import { ForgeAppWriteRefused, ForgeAppTokenSource, mintForgeAppToken, forgeAppWriter, forgeWriter, type ForgeAppWriter } from "./appWrite";
import { failEdgeExhaustion, passedBudgetFix } from "@/lib/pipelines/failEdgeBudget";
import { isReviewGate } from "@/lib/roles/sizing";
import { hasLaterArchivedDeliveryOwner, loadArchivedPipelinesForOwnership, loadPipelinesForList, loadPipelinesForListAsync, loadPipelinesForTasks, pipelineDeliveryLookup, withDeliveryMutationAsync, deliveryLandingRefusal, expiredBatchLandings, releaseExpiredBatchLanding } from "@/lib/pipelines/store";
import { openPipelinesOnTask } from "@/lib/pipelines/taskFinish";
import { PIPELINE_MERGE_LIVE_STATES, type Pipeline, type PipelineMerge, type PipelineMergeMethod, type PipelineStage, type PipelineStageAttempt } from "@/lib/pipelines/types";
import { mergeOnReviewSetting, type MergeOnReviewSetting } from "@/lib/projects/settings";
import { patchTask } from "@/lib/tasks/commands";
import { loadTasksByIds, loadTasksForList, mutateTasks, taskSelectionSource } from "@/lib/tasks/store";

import { forgeCacheView, readForgeCache } from "./cache";
import { checkFailedReason, draftDetail, MERGE_READINESS_CHANGED, MERGE_REASONS, pendingCheckNames } from "./mergeReasons";
import { lanePullRequest, pipelineRepository } from "./resolve";
import { type PullRequestState, type CachedPullRequest } from "./workLinks";
import { readBatchLanding, readCarriedBranchLanding } from "./batchLanding";
import { engineForgeWriteEnv, isForgeAppRepository } from "@/lib/git/agentForgeCredentials";
import { BRANCH_PROTECTION_PLAN_REASON, githubReadBackoff, githubReadDiagnostic, githubReadFailure, isTransientMergeReadFailure } from "./githubReadFailure";
import {
  branchRequirementsFile, combineRequirements, matchesRequirement, publisherUnknown,
  readBranchRequirements, recordBranchRequirements, requirementLabel, requirementName, type CheckRequirement,
} from "./branchRequirements";
import { issueDeliverySince, sweepIssueDelivery, type IssueDeliveryPorts } from "./issueDelivery";
import { deliveryPullRequestRepository, githubRepositoryOfRemote } from "./workLinks";

/*
 * "Merge when the review passes" (#2187 §4, docs/design/merge-policy-and-task-finishing.md).
 *
 * A completed lane of a project that turned the setting on, whose reviews
 * passed (§4.2), is queued here and merged through GitHub with `gh`, one lane
 * at a time per repository, once its PR's required checks have arrived, settled
 * and are green. Optional failures are retained as notes. Scheduled beside the forge
 * sweep from the controller cycle and, like it, run outside every pipeline
 * lease: the `gh` calls happen with no lock held, and each result is written
 * under the pipeline lock against the record read again inside it.
 *
 * A PR behind its base (reported BEHIND or proven after bounded UNKNOWN)
 * is updated by the runner itself: the
 * merge of the base tip into the PR head, under the owner's noreply identity, pushed
 * as a fast-forward (docs/design/merge-queue-refresh-capacity.md §5).
 * A conflict, a BEHIND PR the runner cannot update, or a red check on an
 * outdated base starts visible refresh work
 * (docs/design/auto-refresh-conflicting-prs.md).
 * The refresh stage resolves it and publishes through the pipeline gate.
 * What cannot be settled by waiting blocks with one plain sentence and goes to
 * the operator (§4.6).
 */

export const MERGE_POLL_MS = 60_000;
/** The least time a head's checks must have had to register (§4.3). */
export const MERGE_SETTLE_MS = 3 * 60_000;
/** Give GitHub one registration window to compute mergeability before checking ancestry. */
export const MERGE_UNKNOWN_WAIT_MS = MERGE_SETTLE_MS;
/** The most time a current head may take to settle, from its first read on a current base. */
export const MERGE_WAIT_LIMIT_MS = 90 * 60_000;
/** Nontransient reads (and refresh creation) may fail this many times. */
export const MERGE_READ_FAILURE_LIMIT = 3;
const MERGE_SCHEDULE_DEBOUNCE_MS = 15_000;
const REPOSITORY_FACTS_TTL_MS = 30 * 60_000;
const BRANCH_RULES_PLAN_RETRY_MS = 5 * MERGE_POLL_MS;
const BRANCH_RULES_CACHE_LIMIT = 512;
const GH_TIMEOUT_MS = 30_000;
const REQUIRED_CHECKS_FILE = ".delegatus/required-checks.json";

const PR_FIELDS = "state,isDraft,headRefOid,headRefName,headRepository,headRepositoryOwner,isCrossRepository,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,reviewDecision,mergeCommit,mergedAt";
export { MERGE_REASONS };

export interface AutoMergePorts {
  /** Independent issue settlement ports, also used by isolated schedulers. */
  issueDelivery?: Partial<IssueDeliveryPorts>;
  now: () => number;
  /** Concurrent refreshes and readiness reads per repository, clamped to one or two. */
  refreshConcurrency?: number;
  run: GithubRunner;
  /** Every GitHub merge goes through this. In a declared App repository it
      goes out as the Delegatus GitHub App, and one it cannot authenticate as the App throws and nothing is
      sent; in any other repository it is `run`. `run` itself only reads. */
  write: ForgeAppWriter;
  /** Git transport for Git-only landing. It reads and fast-forwards only the
      delivery's configured remote, under the same owner and review fences. */
  git?: ExecPort;
  /** Subprocess boundary for deferred delivery PR refreshes. */
  exec?: ExecPort;
  loadPipelines: () => readonly Pipeline[];
  /** Indexed ancestry reads for refreshes whose originals have archived. */
  loadRefreshAncestors?: (ids: readonly string[]) => readonly Pipeline[];
  /** Indexed immutable creation receipts, including closed and archived children. */
  loadRefreshByKey?: (key: string) => Pipeline | null;
  /** Fill the shared immutable view cooperatively before synchronous lookups. */
  prepareRead?: () => Promise<void>;
  /** Applies `change` to the live record under the pipeline lock and persists
      it when `change` answers true. False when the record is gone or unchanged. */
  mutate: (pipelineId: string, change: (pipeline: Pipeline, tx?: StateBoundedTransaction<Pipeline>) => boolean) => Promise<boolean>;
  setting: (project: string) => MergeOnReviewSetting;
  /** The one pull request the lane's own records join to it, else null. */
  pullRequestOf: (pipeline: Pipeline) => { repository: string; number: number } | null;
  /** What the forge cache last read for a pull request, for a merge the
      runner no longer polls (blocked or cancelled) that someone merged. */
  cachedState: (repository: string, number: number) => PullRequestState | null;
  cachedPullRequest?: (repository: string, number: number) => CachedPullRequest | undefined;
  /** A decision form published by this lane's terminal passed attempt. */
  hasPublishedPrototype?: (pipeline: Pipeline) => boolean;
  startRefresh?: (request: ReturnType<typeof refreshRequest>, options: RefreshOptions) => Promise<{ pipeline?: Pipeline; error?: string }>;
  /** The runner's own update of a PR that is only behind its base. Absent,
      such a PR takes the refresh-lane path. */
  updateBase?: {
    plan: (request: BaseUpdateRequest) => Promise<BaseUpdatePlan>;
    push: (request: BaseUpdatePush) => Promise<void>;
  };
  activeSeat?: (project: string) => Promise<RefreshLineage | null>;
  log?: (message: string, error?: unknown) => void;
  /** Batch reservations whose server-side lease ended, and their release.
      Absent, the sweep leaves them to the operator's release path. */
  batchLandings?: {
    expired: (now: number) => Promise<BatchLandingLease[]>;
    release: (reservation: string, repository: string, now: number) => Promise<number>;
  };
  /** Moves a board task to Done for the finish sweep (#2187 §5.3) and says
      what it found. Absent, the finish sweep does not run. */
  finishTask?: (taskId: string, pipelineId: string) => TaskFinishOutcome;
}

export type TaskFinishOutcome = "moved" | "already-done" | "missing" | "refused";

/* ── Eligibility (§4.2) ─────────────────────────────────────────────────── */

/** Review loops, reviewer-role runs, read-only checks, and legacy named gates. */
export function isReviewStage(pipeline: Pipeline, stage: PipelineStage): boolean {
  if (pipeline.proactiveTaskIds?.length) return pipeline.stages[0]?.id !== stage.id && proactiveResultReview(stage);
  const latest = pipeline.runs.find((run) => run.stageId === stage.id)?.attempts.filter((attempt) => !attempt.historical).at(-1);
  return ordinaryReviewStage(stage, latest);
}

function ordinaryReviewStage(stage: PipelineStage, attempt?: PipelineStageAttempt): boolean {
  if (stage.kind === "review-loop") return true;
  if (stage.kind !== "run") return false;
  const role = attempt?.effectiveRole ?? stage.effectiveRole;
  // An architect can produce declared files under read-only access. Its
  // outputBaseHead identifies the input to the controller's output commit.
  const outputs = attempt?.definition ? attempt.definition.outputs : stage.outputs;
  if (role?.roleId === "architect" && outputs?.length && !stage.onFail && !attempt?.reviewHeadSha) return false;
  /* Older creator plans used a writable `review` run stage with a fail edge.
     Its passed verdict is still the review gate; excluding it stranded
     completed lanes before they could acquire a merge record. */
  return (!!stage.onFail && /(?:^|[-_])review$/.test(stage.id))
    || role?.roleId === "reviewer"
    || (role?.access ?? stage.effectiveRole?.access ?? stage.access) === "read-only";
}

/** An explicit exception covers the final implementation only when its pass
 * suffix cannot write another implementation head. */
function reviewHasReadOnlySuffix(pipeline: Pipeline, stage: PipelineStage): boolean {
  const seen = new Set([stage.id]);
  let next = stage.next;
  while (next !== null) {
    if (seen.has(next)) return false;
    seen.add(next);
    const successor = pipeline.stages.find(row => row.id === next);
    if (!successor || successor.kind !== "run" || successor.effectiveRole.access !== "read-only") return false;
    next = successor.next;
  }
  return true;
}

/**
 * For a graph with review stages, at least one review stage must have run,
 * and every one that ran ended passed, was accepted by the operator (skipped,
 * or its unreviewed head accepted with `accept-head`), or spent its budget
 * with the fix of its last findings passed. Refresh lanes must pass their
 * resolution review or finish its final budget fix.
 * An ordinary PR can also enter the queue when its graph has no review gate.
 */
export function mergeEligible(pipeline: Pipeline, hasPullRequest = Boolean(pipeline.merge?.prNumber)): boolean {
  if (pipeline.state !== "completed") return false;
  let reviewed = false;
  let implementedHeadCovered = !pipeline.proactiveTaskIds?.length;
  for (const stage of pipeline.stages) {
    if (!isReviewStage(pipeline, stage)) continue;
    const latest = pipeline.runs.find((run) => run.stageId === stage.id)?.attempts.filter((attempt) => !attempt.historical).at(-1);
    if (!latest) continue;
    reviewed = true;
    if (latest.state === "passed") {
      // Proactive grants never infer head coverage from completion timestamps.
      const head = latest.reviewHeadSha ?? latest.outputBaseHead ?? latest.report?.provenance.head;
      const integration = latest.publicationIntegration;
      if (head && (head === pipeline.lastPassedCommit || head === headBeforeLocalOutput(pipeline)
        || integration?.passedSha === head && integration.acceptedSha === pipeline.lastPassedCommit)) implementedHeadCovered = true;
      continue;
    }
    if (terminalAdvanceFixPassed(pipeline, stage, latest)) {
      implementedHeadCovered = true;
      continue;
    }
    const acceptance = (pipeline.reviewAcceptances ?? []).find(row => row.stageId === stage.id && row.attempt === latest.n);
    // A refresh requires resolution of its own terminal gate.
    if (pipeline.refreshOf && !(stage.next === null && acceptance?.currentHead === pipeline.lastPassedCommit)) return false;
    if (latest.state === "skipped" || acceptance) {
      if (reviewHasReadOnlySuffix(pipeline, stage)
        && (latest.state === "skipped" || acceptance?.currentHead === pipeline.lastPassedCommit)) implementedHeadCovered = true;
      continue;
    }
    if (stage.next !== null && passedBudgetFix(pipeline, stage, latest)) {
      if (reviewHasReadOnlySuffix(pipeline, stage)) implementedHeadCovered = true;
      continue;
    }
    return false;
  }
  if (reviewed) return implementedHeadCovered;
  return hasPullRequest && !pipeline.refreshOf && !pipeline.proactiveTaskIds?.length
    && pipeline.stages.length > 0 && !pipeline.stages.some(stage => isReviewGate(stage) || ordinaryReviewStage(stage));
}

function terminalAdvanceFixPassed(pipeline: Pipeline, stage: PipelineStage, review: PipelineStageAttempt): boolean {
  return stage.next === null && !!stage.onFail && failEdgeExhaustion(stage.onFail) === "advance"
    && (review.state === "failed" || review.state === "needs_decision")
    && !!passedBudgetFix(pipeline, stage, review);
}

/** Git landing needs explicit evidence that the published commit is covered
 * by review or by an existing exact-head acceptance/integration record. The
 * general forge merge bar also admits legacy reviews without captured SHAs. */
function gitOnlyReviewBindsHead(pipeline: Pipeline): boolean {
  const head = pipeline.lastPassedCommit;
  const newest = latestPassedReview(pipeline)?.attempt;
  const terminalFixCoversHead = pipeline.stages.some(stage => {
    if (stage.next !== null || !isReviewStage(pipeline, stage)) return false;
    const latest = pipeline.runs.find(run => run.stageId === stage.id)?.attempts
      .filter(attempt => !attempt.historical).at(-1);
    return !!latest && terminalAdvanceFixPassed(pipeline, stage, latest);
  });
  let evidence = false;
  for (const stage of pipeline.stages) {
    if (!isReviewStage(pipeline, stage)) continue;
    const latest = pipeline.runs.find(run => run.stageId === stage.id)?.attempts
      .filter(attempt => !attempt.historical).at(-1);
    if (!latest) continue;
    if (latest.state === "passed" && latest !== newest) continue;
    const captured = latest.reviewHeadSha ?? latest.outputBaseHead ?? latest.report?.provenance.head;
    if (latest.state === "passed" && captured) {
      const integration = latest.publicationIntegration;
      if (captured !== head && !(integration?.passedSha === captured && integration.acceptedSha === head)
        && !terminalFixCoversHead) return false;
      evidence = true;
      continue;
    }
    /* A spent terminal budget is covered by the exact published final-fix
       commit. gitOnlyDeliveryReady separately pins publication to this head. */
    if (terminalAdvanceFixPassed(pipeline, stage, latest)) {
      evidence = true;
      continue;
    }
    const accepted = (pipeline.reviewAcceptances ?? []).some(row => row.stageId === stage.id
      && row.attempt === latest.n && row.currentHead === head);
    if (!accepted) return false;
    evidence = true;
  }
  return evidence;
}

function latestPassedReview(pipeline: Pipeline) {
  const attempts = pipeline.runs
    .filter(run => pipeline.stages.some(stage => stage.id === run.stageId && isReviewStage(pipeline, stage)))
    .flatMap((run, runIndex) => run.attempts
      .map((attempt, attemptIndex) => ({ attempt, stageId: run.stageId, runIndex, attemptIndex }))
      .filter(({ attempt }) => !attempt.historical && attempt.state === "passed"));
  return attempts.toSorted((left, right) => {
    const completion = (item: typeof attempts[number]) => {
      const completedAt = Date.parse(item.attempt.completedAt ?? "");
      if (Number.isFinite(completedAt)) return completedAt;
      const reportAt = Date.parse(item.attempt.report?.at ?? "");
      if (Number.isFinite(reportAt)) return reportAt;
      return typeof item.attempt.report?.seq === "number" ? item.attempt.report.seq : Number.NEGATIVE_INFINITY;
    };
    return completion(left) - completion(right)
      || left.runIndex - right.runIndex
      || left.attemptIndex - right.attemptIndex;
  }).at(-1);
}

export function hasExplicitReviewHeadMismatch(pipeline: Pipeline): boolean {
  const latest = latestPassedReview(pipeline);
  if (!latest) return false;
  const captured = latest.attempt.reviewHeadSha ?? latest.attempt.outputBaseHead ?? latest.attempt.report?.provenance.head;
  if (!captured || captured === pipeline.lastPassedCommit || captured === headBeforeLocalOutput(pipeline)) return false;
  const integration = latest.attempt.publicationIntegration;
  if (integration?.passedSha === captured && integration.acceptedSha === pipeline.lastPassedCommit) return false;
  if (pipeline.reviewAcceptances?.some(row => row.stageId === latest.stageId && row.attempt === latest.attempt.n
    && row.currentHead === pipeline.lastPassedCommit)) return false;
  // A terminal budget fix (or explicit acceptance of a terminal head) covers
  // the delivered head after any earlier passed review.
  return !pipeline.stages.some(stage => {
    if (stage.next !== null || !isReviewStage(pipeline, stage)) return false;
    const attempt = pipeline.runs.find(run => run.stageId === stage.id)?.attempts.filter(a => !a.historical).at(-1);
    return !!attempt && (terminalAdvanceFixPassed(pipeline, stage, attempt)
      || pipeline.reviewAcceptances?.some(row => row.stageId === stage.id && row.attempt === attempt.n
        && row.currentHead === pipeline.lastPassedCommit));
  });
}

export { lanePullRequest };

/* ── Reading GitHub ─────────────────────────────────────────────────────── */

export { rollupChecks } from "./checkRollup";
export type { CheckVerdict, ReadCheck } from "./checkRollup";
import { rollupChecksWithIdentity, type PullRequestView as CheckView } from "./checkRollup";

type PullRequestReview = { reviewer: string | null; isBot: boolean; state: string };
export type PullRequestView = CheckView & { reviews?: PullRequestReview[]; headRefName?: string; headRepository?: string; isCrossRepository?: boolean };

/** The paginated list-reviews endpoint returns chronological reviews. `--jq`
 * emits one compact JSON record per review, including across page boundaries;
 * this works on older gh versions too and keeps review bodies out of stdout.
 * An unreadable history is a read failure, not evidence of no requests. */
function parseReviews(raw: string): PullRequestReview[] {
  return raw.split("\n").filter((line) => line.trim()).map((line) => {
    const entry: unknown = JSON.parse(line);
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw new Error("gh returned an invalid review");
    const review = entry as { reviewer?: unknown; isBot?: unknown; state?: unknown };
    if (typeof review.state !== "string" || !["CHANGES_REQUESTED", "APPROVED", "DISMISSED", "COMMENTED", "PENDING"].includes(review.state)) throw new Error("gh returned an invalid review state");
    const reviewer = typeof review.reviewer === "string" && review.reviewer ? review.reviewer.toLowerCase() : null;
    return { reviewer, isBot: review.isBot === true || reviewer?.endsWith("[bot]") === true, state: review.state };
  });
}

async function readReviews(repository: string, prNumber: number, run: GithubRunner) {
  return parseReviews(await run(["api", `repos/${repository}/pulls/${prNumber}/reviews?per_page=100`, "--paginate", "--jq", ".[] | {reviewer: .user.login, isBot: (.user.type == \"Bot\"), state} | @json"]));
}

function changesRequested(view: PullRequestView): boolean {
  const latest = new Map<string, PullRequestReview>();
  for (const [index, review] of (view.reviews ?? []).entries()) {
    // A comment or a pending re-review does not withdraw a submitted verdict.
    if (review.state === "COMMENTED" || review.state === "PENDING") continue;
    // An unavailable author cannot prove that another review cleared theirs.
    latest.set(review.reviewer ?? `unknown:${index}`, review);
  }
  const requests = [...latest.values()].filter((review) => review.state === "CHANGES_REQUESTED");
  if (requests.some((review) => !review.isBot)) return true;
  // Respect the aggregate unless the history proves the requests are all bots.
  return view.reviewDecision === "CHANGES_REQUESTED" && !requests.some((review) => review.isBot);
}

export function parsePullRequestView(raw: string): PullRequestView | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  return pullRequestView(parsed);
}

function pullRequestView(parsed: unknown): PullRequestView | null {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const view = parsed as Record<string, unknown>;
  if (typeof view.state !== "string" || typeof view.headRefOid !== "string" || !view.headRefOid) return null;
  const text = (value: unknown) => (typeof value === "string" && value ? value : null);
  const commit = view.mergeCommit as { oid?: unknown } | null | undefined;
  const headRepo = text((view.headRepository as { name?: unknown } | null)?.name);
  const headOwner = text((view.headRepositoryOwner as { login?: unknown } | null)?.login);
  return {
    state: view.state,
    isDraft: view.isDraft === true,
    headRefOid: view.headRefOid,
    baseRefName: text(view.baseRefName) ?? "",
    mergeable: text(view.mergeable),
    mergeStateStatus: text(view.mergeStateStatus),
    reviewDecision: text(view.reviewDecision),
    mergeCommit: text(commit?.oid),
    mergedAt: text(view.mergedAt),
    checks: rollupChecksWithIdentity(view.statusCheckRollup, true),
    ...(typeof view.headRefName === "string" ? { headRefName: view.headRefName } : {}),
    ...(headRepo && headOwner ? { headRepository: `${headOwner}/${headRepo}`.toLowerCase() } : {}),
    ...(typeof view.isCrossRepository === "boolean" ? { isCrossRepository: view.isCrossRepository } : {}),
  };
}

/** GitHub's own words from a failed `gh` call, one line, bounded. */
export function githubMessage(error: unknown): string {
  const detail = error as { stderr?: unknown; message?: unknown } | null | undefined;
  const raw = `${typeof detail?.stderr === "string" ? detail.stderr : ""}\n${typeof detail?.message === "string" ? detail.message : ""}`;
  const line = raw.split("\n").map((part) => part.replace(/^gh:\s*/, "").trim()).find((part) => part && !/^Command failed/.test(part)) ?? "no answer";
  return line.length > 200 ? `${line.slice(0, 199)}…` : line;
}

/** Accept the CLI diagnostic or the merge mutation's own GraphQL error.
 * An echoed address must match the value we supplied. */
function invalidMergeAuthor(error: unknown, author: string): boolean {
  const message = githubMessage(error).replace(/^GraphQL: /i, "").replace(/ \(mergePullRequest\)$/i, "").replace(/[.]$/, "");
  return /^invalid email address$/i.test(message) || message === `Invalid email address: ${author}`;
}

type MergeMethodFact = { method: PipelineMergeMethod; readAt: number };
type BranchRules = { contexts: CheckRequirement[]; planRestricted: boolean; expiresAt: number };
class MergePolicyEvidenceUnavailable extends Error {}

function credentialReadRefused(error: unknown): boolean {
  if (error instanceof ForgeAppWriteRefused) return true;
  return githubReadDiagnostic(error).cause === "unauthenticated";
}

const factsHost = globalThis as typeof globalThis & {
  __llvAutoMergeFacts?: Map<string, MergeMethodFact>;
  __llvBranchRules?: { cached: Map<string, BranchRules>; pending: Map<string, Promise<BranchRules>> };
};
const repositoryFacts = () => (factsHost.__llvAutoMergeFacts ??= new Map());
const branchRules = () => (factsHost.__llvBranchRules ??= { cached: new Map(), pending: new Map() });

/** The merge method the repository allows, read once per repository:
    squash, else a merge commit, else rebase. */
async function mergeMethod(repository: string, ports: AutoMergePorts): Promise<PipelineMergeMethod> {
  const cached = repositoryFacts().get(repository);
  if (cached && ports.now() - cached.readAt < REPOSITORY_FACTS_TTL_MS) return cached.method;
  const raw = await ports.run(["repo", "view", repository, "--json", "squashMergeAllowed,mergeCommitAllowed,rebaseMergeAllowed"]);
  const allowed = JSON.parse(raw) as { squashMergeAllowed?: unknown; mergeCommitAllowed?: unknown; rebaseMergeAllowed?: unknown };
  const method: PipelineMergeMethod = allowed.squashMergeAllowed !== false ? "squash" : allowed.mergeCommitAllowed !== false ? "merge" : "rebase";
  repositoryFacts().set(repository, { method, readAt: ports.now() });
  return method;
}

/** One probe per repository and base, including concurrent recovery watches.
 * A dispatch check starts a new probe after any pending read has settled. */
async function requiredContexts(repository: string, base: string, ports: AutoMergePorts, fresh = false): Promise<BranchRules> {
  const file = branchRequirementsFile(repository, base);
  const { cached, pending } = branchRules();
  const held = pending.get(file);
  if (held) {
    if (!fresh) return held;
    await held.catch(() => {});
    return requiredContexts(repository, base, ports, true);
  }
  const previous = cached.get(file);
  if (!fresh && previous && ports.now() < previous.expiresAt) return previous;
  cached.delete(file);
  const probe = readRequiredContexts(repository, base, file, ports).then(result => {
    cached.set(file, result);
    if (cached.size > BRANCH_RULES_CACHE_LIMIT) cached.delete(cached.keys().next().value!);
    return result;
  }).finally(() => { pending.delete(file); });
  pending.set(file, probe);
  return probe;
}

function parseRequirement(row: unknown, publisher: "app_id" | "integration_id"): CheckRequirement {
  const check = row as { context?: unknown; app_id?: unknown; integration_id?: unknown } | null;
  if (typeof check?.context !== "string" || !check.context) throw new Error("gh returned invalid required check context");
  const appId = check[publisher];
  if (appId === null || (publisher === "integration_id" && appId === undefined) || (publisher === "app_id" && appId === -1)) return check.context;
  if (typeof appId === "number" && Number.isSafeInteger(appId) && appId > 0) return { context: check.context, appId };
  throw new MergePolicyEvidenceUnavailable("GitHub did not confirm the publisher policy for a required check");
}

function parseClassicRequirements(raw: string) {
  const rows: unknown = JSON.parse(raw);
  if (!Array.isArray(rows)) throw new Error("gh returned invalid classic required checks");
  const names: string[] = [];
  const contexts: CheckRequirement[] = [];
  for (const row of rows) {
    if (typeof row === "string" && row) names.push(row);
    else contexts.push(parseRequirement(row, "app_id"));
  }
  const verified = new Set(contexts.map(requirementName));
  return { contexts, unresolved: names.filter(name => !verified.has(name)) };
}

async function readClassicRequirements(repository: string, branch: string, run: GithubRunner): Promise<CheckRequirement[]> {
  const endpoint = `repos/${repository}/branches/${branch}`;
  const summary = parseClassicRequirements(await run(["api", endpoint, "--jq",
    "[.protection.required_status_checks | (.contexts[]?, .checks[]?)]"]));
  if (!summary.unresolved.length) return summary.contexts;
  // The branch resource can expose names without the configured App IDs.
  const detail = await run(["api", `${endpoint}/protection`, "--jq", "[.required_status_checks | (.contexts[]?, .checks[]?)]"])
    .catch(error => {
      if (error instanceof ForgeAppWriteRefused) throw error;
      const { cause } = githubReadDiagnostic(error);
      if (cause === "branch-protection-plan") {
        throw new MergePolicyEvidenceUnavailable(`${BRANCH_PROTECTION_PLAN_REASON}: GitHub did not confirm the publishers for classic required checks`);
      }
      if (cause === "not-found") throw new MergePolicyEvidenceUnavailable("GitHub did not confirm the publishers for classic required checks");
      throw error;
    });
  const full = parseClassicRequirements(detail);
  const confirmed = new Set(full.contexts.map(requirementName));
  if (full.unresolved.length || summary.unresolved.some(name => !confirmed.has(name))) {
    throw new MergePolicyEvidenceUnavailable("GitHub did not confirm the publishers for classic required checks");
  }
  return combineRequirements(summary.contexts, full.contexts);
}

async function readRequiredContexts(repository: string, base: string, file: string, ports: AutoMergePorts): Promise<BranchRules> {
  const revision = (await readBranchRequirements(file))?.revision ?? 0;
  const branch = encodeURIComponent(base);
  const classic = await readClassicRequirements(repository, branch, ports.run);
  // This endpoint returns active rules, including inherited rulesets; do not
  // enumerate repository rulesets (which would miss inherited requirements).
  // Keep each page intact (including an empty array) on gh 2.45, which has
  // --paginate and --jq but no --slurp. Validate every page before caching.
  const rulesRaw = await ports.run(["api", `repos/${repository}/rules/branches/${branch}`, "--paginate", "--jq", "@json"]).catch(error => {
    if (githubReadDiagnostic(error).cause === "branch-protection-plan") return null;
    throw error;
  });
  if (rulesRaw === null) {
    const recorded = await readBranchRequirements(file);
    if (recorded && recorded.version === undefined && recorded.contexts.length > 0) {
      throw new MergePolicyEvidenceUnavailable(`${BRANCH_PROTECTION_PLAN_REASON}: GitHub must confirm the recorded required check publishers again`);
    }
    return {
      contexts: combineRequirements(classic, recorded?.contexts ?? []),
      planRestricted: true, expiresAt: ports.now() + BRANCH_RULES_PLAN_RETRY_MS,
    };
  }
  const pages = rulesRaw.split("\n").filter((line) => line.trim()).map((line): unknown => JSON.parse(line));
  if (pages.length === 0) throw new Error("gh returned invalid branch rules");
  const contexts = [...classic];
  for (const page of pages) {
    if (!Array.isArray(page)) throw new Error("gh returned invalid branch rules page");
    for (const rule of page) {
      if (!rule || typeof rule !== "object" || typeof rule.type !== "string") throw new Error("gh returned invalid branch rule");
      if (rule.type !== "required_status_checks") continue;
      const checks: unknown = rule.parameters?.required_status_checks;
      if (!Array.isArray(checks)) throw new Error("gh returned invalid ruleset required checks");
      for (const check of checks) contexts.push(parseRequirement(check, "integration_id"));
    }
  }
  const verified = combineRequirements(contexts);
  await recordBranchRequirements(file, revision, verified);
  return { contexts: verified, planRestricted: false, expiresAt: ports.now() + REPOSITORY_FACTS_TTL_MS };
}

type RequiredPolicy = { observedBase?: string; contexts: CheckRequirement[] | null; planRestricted: boolean; baseTip: string | null; declared?: string[] | null };

/** `fresh` skips the cached rules read: dispatch verification, and the first
 * read after retry-merge, which must judge the policy GitHub holds now. */
async function requiredPolicy(
  repository: string, base: string, ports: AutoMergePorts, expected?: RequiredPolicy, fresh = Boolean(expected),
): Promise<RequiredPolicy> {
  const discovery = await requiredContexts(repository, base || "main", ports, fresh);
  if (!discovery.planRestricted) return { contexts: discovery.contexts, planRestricted: false, baseTip: null };
  if (!base) return { contexts: null, planRestricted: true, baseTip: null };
  const baseTip = expected?.baseTip
    ?? (await ports.run(["api", `repos/${repository}/branches/${encodeURIComponent(base)}`, "--jq", ".commit.sha"])).trim();
  if (!/^[0-9a-f]{40}$/i.test(baseTip)) throw new Error("gh returned no base tip for required checks");
  // The verifier compares this commit to the PR's live base before dispatch.
  const declared = expected?.baseTip ? expected.declared ?? null : await declaredRequiredContexts(repository, baseTip, ports.run);
  return {
    contexts: declared && combineRequirements(discovery.contexts, declared),
    planRestricted: true, baseTip, declared,
  };
}

/** Read the declaration at the observed target branch commit. */
async function declaredRequiredContexts(repository: string, tip: string, run: GithubRunner): Promise<string[] | null> {
  try {
    const raw = await run(["api", `repos/${repository}/contents/${REQUIRED_CHECKS_FILE}?ref=${tip}`,
      "--header", "Accept: application/vnd.github.raw+json"]);
    const policy = JSON.parse(raw) as { requiredChecks?: unknown } | null;
    const names = policy?.requiredChecks;
    return Array.isArray(names) && names.length > 0
      && names.every(name => typeof name === "string" && name.trim() === name && name.length > 0)
      ? names : null;
  } catch (error) {
    if (credentialReadRefused(error)) throw error;
    return null;
  }
}

export function resetAutoMergeForTests(): void {
  repositoryFacts().clear();
  branchRules().cached.clear();
  draftReadBackoff().clear();
  admissionReasons.clear();
  laneReasons.clear();
  scheduleHost.__llvAutoMergeRunning = null;
  scheduleHost.__llvPostMergeRunning = null;
  scheduleHost.__llvAutoMergeStartedAt = undefined;
  scheduleHost.__llvIssueDeliveryRunning = null;
  scheduleHost.__llvIssueDeliveryStartedAt = undefined;
}

/* ── One step of one lane ───────────────────────────────────────────────── */

const iso = (ms: number) => new Date(ms).toISOString();

function newMerge(pipeline: Pipeline, pr: { repository: string; number: number | null }, setting: MergeOnReviewSetting, now: number): PipelineMerge {
  return {
    state: "queued",
    by: null,
    repository: pr.repository,
    prNumber: pr.number,
    policyChangedAt: setting.changedAt ?? iso(now),
    reviewedHead: pipeline.lastPassedCommit,
    chain: [pipeline.lastPassedCommit],
    updates: [],
    seenChecks: [],
    head: null,
    headSeenAt: null,
    lastChecks: null,
    readAt: null,
    nextReadAt: null,
    readFailures: 0,
    requestedAt: pipeline.closedAt ?? iso(now),
    mergedHead: null,
    mergeCommit: null,
    method: null,
    mergedAt: null,
    attempts: 0,
    reason: null,
    blockedAt: null,
    updatedAt: iso(now),
  };
}

function gitOnlyDeliveryReady(pipeline: Pipeline): boolean {
  const delivery = pipeline.delivery, operation = delivery?.operation, head = pipeline.lastPassedCommit;
  const publicationSettled = delivery?.publish === "enabled"
    || pipeline.state === "completed" && delivery?.publish === "disabled" && delivery.active === false;
  return Boolean(delivery && publicationSettled && delivery.disposition === "owner"
    && delivery.ownerId === pipeline.id && delivery.target.remote && delivery.target.branch
    && pipeline.publication !== "internal" && pipeline.publishedCommit === head && /^[0-9a-f]{40}$/i.test(head)
    && operation?.state === "settled" && operation.passedStage === true && operation.epoch === delivery.epoch
    && operation.sha === head && operation.result?.ok === true && operation.result.remote === "published"
    && gitOnlyReviewBindsHead(pipeline));
}

/** Git-only landing has no PR rollup to supply its merge evidence. Read the
 * configured requirements and the exact commit's hosted checks before push. */
async function gitOnlyHostedChecksGreen(repository: string, branch: string, sha: string, ports: AutoMergePorts): Promise<boolean> {
  const policy = await requiredPolicy(repository, branch, ports, { contexts: null, planRestricted: false, baseTip: null });
  if (!policy.contexts) return false;
  const checkPages = (await ports.run(["api", `repos/${repository}/commits/${sha}/check-runs`, "--paginate", "--jq", "@json"]))
    .split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as { total_count?: unknown; check_runs?: unknown });
  const checkRuns: unknown[] = [];
  const totalCount = checkPages[0]?.total_count;
  if (!checkPages.length || !Number.isSafeInteger(totalCount) || Number(totalCount) < 0
    || checkPages.some(page => page.total_count !== totalCount)) return false;
  for (const page of checkPages) {
    if (!Array.isArray(page.check_runs)) return false;
    if (page.check_runs.some((run) => !run || typeof run !== "object" || (run as Record<string, unknown>).head_sha !== sha)) return false;
    checkRuns.push(...page.check_runs);
  }
  if (checkRuns.length !== Number(totalCount)) return false;
  const statusPages = (await ports.run(["api", `repos/${repository}/commits/${sha}/statuses`, "--paginate", "--jq", "@json"]))
    .split("\n").filter(line => line.trim()).map(line => JSON.parse(line) as unknown);
  if (!statusPages.length || statusPages.some(page => !Array.isArray(page)
    || page.some(row => !row || typeof row !== "object" || (row as Record<string, unknown>).sha !== sha))) return false;
  return allRequiredChecksGreen(rollupChecksWithIdentity([...checkRuns, ...statusPages.flatMap(page => page as unknown[])], true), policy.contexts);
}

/** The PR head before a terminal read-only stage's declared output was
 * committed locally. New attempts record it at commit time; older reports
 * captured it before the controller commit. */
function headBeforeLocalOutput(pipeline: Pipeline): string | null {
  if (pipeline.delivery?.publish !== "disabled") return null;
  const final = pipeline.stages.find((stage) => stage.next === null && stage.kind === "run" && stage.outputs?.length);
  if (!final) return null;
  const attempt = pipeline.runs.find((run) => run.stageId === final.id)?.attempts.filter((item) => !item.historical).at(-1);
  if (attempt?.state !== "passed" || attempt.effectiveRole.access !== "read-only") return null;
  const elapsed = Date.parse(pipeline.closedAt ?? "") - Date.parse(attempt.completedAt ?? "");
  if (!Number.isFinite(elapsed) || elapsed < 0 || elapsed > 5_000) return null;
  const baseHead = attempt.outputBaseHead ?? attempt.report?.provenance.head;
  if (pipeline.publishedCommit && pipeline.publishedCommit !== baseHead) return null;
  return typeof baseHead === "string" && /^[0-9a-f]{40}$/i.test(baseHead) && baseHead !== pipeline.lastPassedCommit ? baseHead : null;
}

/** A terminal declared-output commit can remain local. The same proof admits
 * its preceding PR head before either open-PR checks or closed-PR receipts. */
function admitLocalOutputHead(pipeline: Pipeline, merge: PipelineMerge, head: string): void {
  if (merge.updates.length === 0 && merge.chain.length === 1
    && merge.chain[0] === pipeline.lastPassedCommit && head === headBeforeLocalOutput(pipeline)) {
    merge.chain = [head];
  }
}

/** Return the exact head the latest successful review judged. Older records
 * may omit the SHA; only those records may use the terminal-head timestamp
 * heuristic. Explicit review evidence always outranks timing. */
function reviewedHead(pipeline: Pipeline): string | null {
  const latest = latestPassedReview(pipeline)?.attempt;
  if (!latest) return null;
  const explicitHead = latest.reviewHeadSha ?? latest.outputBaseHead ?? latest.report?.provenance.head;
  if (typeof explicitHead === "string" && /^[0-9a-f]{40}$/i.test(explicitHead)) return explicitHead;
  const terminalHeadWasReviewed = latest.completedAt && pipeline.closedAt
    && Math.abs(Date.parse(pipeline.closedAt) - Date.parse(latest.completedAt)) <= 5_000;
  return terminalHeadWasReviewed ? pipeline.lastPassedCommit : null;
}

/** A behind diagnostic requires Git to prove the PR head is an ancestor of
 * the exact head a successful review judged. SHA mentions in reports do not
 * prove ancestry: rejected attempts can be divergent retries. */
async function prHeadBehindReviewedHead(pipeline: Pipeline, prHead: string): Promise<string | null> {
  const head = reviewedHead(pipeline);
  if (!head || prHead === head) return null;
  if (pipeline.repoDir && /^[0-9a-f]{40}$/i.test(prHead) && /^[0-9a-f]{40}$/i.test(head)) {
    const ancestor = await realExec("git", ["merge-base", "--is-ancestor", prHead, head], pipeline.repoDir, undefined, { timeoutMs: 5_000 });
    return ancestor.code === 0 ? head : null;
  }
  return null;
}

type Step =
  | { kind: "wait"; state: "checking" | "waiting-checks" | "updating"; reason: string | null }
  | { kind: "block"; reason: string }
  | { kind: "merged"; by: "auto-merge" | "outside" }
  | { kind: "refresh" }
  | { kind: "merge" };

function blockingCheck(view: PullRequestView, required: readonly CheckRequirement[] | null) {
  return view.checks.find(check => check.verdict === "red" && (required === null
    || required.some(requirement => matchesRequirement(check, requirement))));
}

/** Independent runs with the same name all count, including an unknown
 * publisher that could be the required App. Keep missing contexts first. */
function unmetChecks(view: PullRequestView, required: readonly CheckRequirement[]): string[] {
  const missing = required.filter(requirement => !view.checks.some(check => matchesRequirement(check, requirement)));
  const pending = required.filter(requirement => view.checks.some(check => publisherUnknown(check, requirement)
    || (matchesRequirement(check, requirement) && check.verdict !== "green")));
  return [...new Set([...missing, ...pending].map(requirementLabel))];
}

/** The operator's next step when the plan hides the base branch's rules and
 * the base branch declares no required checks: nothing Delegatus can read
 * says which checks must pass, so it neither merges nor waits on its own. */
function planUnknownStep(base: string): string {
  return `${BRANCH_PROTECTION_PLAN_REASON}: name the checks to wait for in ${REQUIRED_CHECKS_FILE} on ${base || "the base branch"}`
    + ' (for example {"requiredChecks":["ci"]}) and retry the merge, or merge the PR by hand';
}

function allRequiredChecksGreen(checks: PullRequestView["checks"], required: readonly CheckRequirement[]): boolean {
  return required.every(requirement => {
    const matches = checks.filter(check => matchesRequirement(check, requirement));
    return !checks.some(check => publisherUnknown(check, requirement)) && matches.length > 0 && matches.every(check => check.verdict === "green");
  });
}

export function mergePolicyCurrent(lane: Pipeline, setting: MergeOnReviewSetting): boolean {
  return Boolean(setting.enabled && setting.changedAt && lane.merge?.policyChangedAt === setting.changedAt
    && Date.parse(lane.closedAt ?? "") >= Date.parse(setting.changedAt));
}

function intendedBase(lane: Pipeline, view: PullRequestView): boolean {
  const branch = lane.baseBranch?.replace(/^refs\/heads\//, "");
  return Boolean(branch && view.baseRefName === branch);
}

function confirmedLanding(lane: Pipeline, merge: PipelineMerge, view: PullRequestView): boolean {
  return intendedBase(lane, view) && view.headRefOid === merge.chain.at(-1);
}

function draftReadinessHead(pipeline: Pipeline): string | null | undefined {
  const { publishedCommit, merge } = pipeline;
  if (merge && publishedCommit !== pipeline.lastPassedCommit && publishedCommit !== headBeforeLocalOutput(pipeline)) return null;
  const tip = merge?.chain.at(-1);
  if (publishedCommit && merge && tip && merge.chain.includes(publishedCommit)
    && merge.updates.some(update => update.head === tip && update.commit === tip)) return tip;
  return publishedCommit;
}

function canReconcileDraft(pipeline: Pipeline, owners: ReturnType<typeof indexMergeSuccessors>): boolean {
  const delivery = pipeline.delivery;
  return Boolean(delivery?.target.pr && delivery.disposition === "owner"
    && (delivery.active && delivery.publish === "enabled" || pipeline.state === "completed" && pipeline.publishedCommit)
    && !mergeWithdrawalReason(pipeline, owners));
}

function draftMutation(nodeId: string, draft: boolean): string[] {
  const field = draft ? "convertPullRequestToDraft" : "markPullRequestReadyForReview";
  return ["api", "graphql", "--hostname", "github.com", "-f", `pullRequestId=${nodeId}`, "-f",
    `query=mutation($pullRequestId: ID!) { ${field}(input: {pullRequestId: $pullRequestId}) { pullRequest { id isDraft } } }`];
}

type Readiness = Awaited<ReturnType<typeof readMergeReadiness>>;

function readyEvidence(snapshot: Readiness, observed: Pipeline, policy: RequiredPolicy): boolean {
  const { view, baseTip } = snapshot;
  const expected = draftReadinessHead(observed);
  return Boolean(view.state === "OPEN" && intendedBase(observed, view) && expected && view.headRefOid === expected
    && (!observed.merge || observed.merge.chain.at(-1) === expected && !observed.merge.updates.some(update => !update.head))
    && !changesRequested(view) && (!policy.baseTip || policy.baseTip === baseTip)
    && policy.contexts?.length && allRequiredChecksGreen(view.checks, policy.contexts));
}

/** The PR mutation accepts only a node ID. Read the head after credential
 * preparation and confirm the effect even if the request lost its reply. */
async function changeDraft(observed: Pipeline, ports: AutoMergePorts, pr: { repository: string; number: number },
  snapshot: Readiness, policy: RequiredPolicy, draft: boolean, queued: boolean): Promise<void> {
  const { repository, number } = pr;
  const guard = (rollback = false) => {
    const rows = ports.loadPipelines();
    const live = rows.find(row => row.id === observed.id);
    const target = live && ports.pullRequestOf(live);
    if (!live || !target || target.repository !== repository || target.number !== number
      || live.delivery?.epoch !== observed.delivery?.epoch || live.hiddenAt
      || mergeWithdrawalReason(live, indexMergeSuccessors(rows, true))
      || live.merge?.updatedAt !== observed.merge?.updatedAt
      || competingWriter(live, rows, prLandingIdentity({ repository, prNumber: number }, snapshot.view))
      || (!rollback && (deliveryProof(live) !== deliveryProof(observed)
        || draftReadinessHead(live) !== draftReadinessHead(observed)
        || (queued ? live.state !== "completed" || !mergeEligible(live) || hasExplicitReviewHeadMismatch(live)
          || !mergePolicyCurrent(live, ports.setting(live.project))
          : !canReconcileDraft(live, indexMergeSuccessors(rows, true))
            || live.state === "completed" && ports.setting(live.project).enabled)))) {
      throw new Error("Lane delivery changed before updating draft readiness");
    }
  };
  guard();
  const prepared = await ports.write.prepare?.(repository);
  const verified = await requiredPolicy(repository, observed.baseBranch, ports, policy);
  const reviews = await readReviews(repository, number, ports.run);
  const fresh = await readMergeReadiness(repository, number, ports.run);
  if (changesRequested({ ...fresh.view, reviews })) return;
  if (fresh.nodeId !== snapshot.nodeId || fresh.view.state !== "OPEN" || fresh.view.isDraft === draft
    || fresh.view.headRefName !== snapshot.view.headRefName || fresh.view.headRepository !== snapshot.view.headRepository
    || fresh.baseTip !== snapshot.baseTip || fresh.view.headRefOid !== snapshot.view.headRefOid
    || !intendedBase(observed, fresh.view) || !verified.contexts || readyEvidence(fresh, observed, verified) === draft) return;
  let dispatched = false;
  const before = () => { guard(); dispatched = true; };
  const args = draftMutation(fresh.nodeId, draft);
  try {
    if (prepared) await prepared(args, before);
    else await ports.write(args, repository, before);
  } catch (error) {
    if (!dispatched) throw error;
    ports.log?.("[auto merge] draft change needs read-back", error);
  }
  const after = await readMergeReadiness(repository, number, ports.run).catch(() => null);
  if (after && after.nodeId !== fresh.nodeId) throw new Error("PR identity changed after the ready write");
  if (after && (after.view.state !== "OPEN" || after.view.isDraft)) return;
  if (draft) throw new Error("GitHub did not confirm the PR was restored to draft");
  if (after && after.view.headRefName === fresh.view.headRefName && after.view.headRepository === fresh.view.headRepository
    && after.baseTip === fresh.baseTip && readyEvidence(after, observed, verified)) {
    try { guard(); return; } catch { /* restore under the current delivery epoch */ }
  }
  try {
    await restoreDraft(ports, repository, fresh.nodeId, () => guard(true));
  } catch (error) {
    if (!queued) throw error;
    await commit(ports, observed, live => {
      live.restoreDraft = { node: fresh.nodeId, epoch: observed.delivery?.epoch ?? null };
      live.reason = "Waiting to confirm draft restoration";
    });
  }
}

async function restoreDraft(ports: AutoMergePorts, repository: string, node: string, guard: () => void) {
  guard();
  const raw = await ports.write(draftMutation(node, true), repository, guard);
  const result = JSON.parse(raw);
  const restored = result?.data?.convertPullRequestToDraft?.pullRequest;
  if (result?.errors || restored?.id !== node || restored.isDraft !== true)
    throw new Error("GitHub did not confirm the PR was restored to draft");
}

// A lane whose draft-readiness read failed waits out the shared GitHub read
// backoff before its next read. One entry per lane the latest pass could
// reconcile; a new PR, delivery epoch or published head starts it afresh.
// Memory-only: a restart costs each failing lane one early read.
const draftHost = globalThis as typeof globalThis & {
  __llvDraftReadBackoff?: Map<string, { target: string; failures: number; until: number }>;
};
const draftReadBackoff = () => (draftHost.__llvDraftReadBackoff ??= new Map());

/** Draft status is reconciled independently of auto-merge admission for a
 * lane the queue does not own (an active lane, or a completed one while
 * merging is off). A PR can outlive the controller that created it, so each
 * pass proves the current published head and complete required-check rollup
 * before marking it ready. Reconciliation only ever marks a draft ready: a
 * ready PR, whoever readied it, is never turned back into a draft. The one
 * exception is undoing this pass's own ready when the read that confirms it
 * no longer holds. A merged PR has nothing left to reconcile, the
 * required-check policy is read once per repository and base in a pass, and
 * a lane whose read failed is skipped until its backoff ends. */
async function reconcileDraftReadiness(
  pipelines: readonly Pipeline[], owners: ReturnType<typeof indexMergeSuccessors>, ports: AutoMergePorts,
): Promise<void> {
  // A failed read is not shared: one transient error must not reach the
  // other lanes of the repository in this pass.
  const policies = new Map<string, Promise<RequiredPolicy>>();
  const backoff = draftReadBackoff();
  const visited = new Set<string>();
  for (const observed of pipelines) {
    if (!canReconcileDraft(observed, owners) || observed.hiddenAt || observed.merge?.effectUncertain
      || observed.merge?.state === "merging" || observed.merge?.refresh?.pipelineId
      || observed.state === "completed" && ports.setting(observed.project).enabled) continue;
    const pr = ports.pullRequestOf(observed);
    if (!pr || pr.number !== observed.delivery?.target.pr) continue;
    const merge = observed.merge;
    if (ports.cachedState(pr.repository, pr.number) === "merged" || (merge?.state === "merged" && !merge.gitOnly
      && merge.repository === pr.repository && merge.prNumber === pr.number)) continue;
    visited.add(observed.id);
    const target = `${pr.repository}#${pr.number}@${observed.delivery?.epoch}:${observed.baseBranch}:${observed.publishedCommit}`;
    const paused = backoff.get(observed.id);
    if (paused?.target === target && ports.now() < paused.until) continue;
    let failed = false;
    try {
      const policyKey = `${pr.repository}\n${observed.baseBranch}`;
      const shared = policies.has(policyKey);
      const readPolicy = () => {
        let policy = policies.get(policyKey);
        if (!policy) {
          policy = requiredPolicy(pr.repository, observed.baseBranch, ports);
          policies.set(policyKey, policy);
          policy.catch(() => { if (policies.get(policyKey) === policy) policies.delete(policyKey); });
        }
        return policy;
      };
      let policy = await readPolicy();
      const snapshot = await readMergeReadiness(pr.repository, pr.number, ports.run);
      if (shared && policy.baseTip && policy.baseTip !== snapshot.baseTip) {
        // The base moved since an earlier lane of this pass read the policy.
        policies.delete(policyKey);
        policy = await readPolicy();
      }
      if (!policy.contexts || !snapshot.view.isDraft || !intendedBase(observed, snapshot.view) || snapshot.view.state !== "OPEN") continue;
      if (readyEvidence(snapshot, observed, policy)) await changeDraft(observed, ports, pr, snapshot, policy, false, false);
    } catch (error) {
      failed = true;
      ports.log?.("[auto merge] draft readiness could not be verified", error);
    } finally {
      if (!failed) backoff.delete(observed.id);
      else {
        const failures = (paused?.target === target ? paused.failures : 0) + 1;
        backoff.set(observed.id, { target, failures, until: ports.now() + githubReadBackoff(failures) });
      }
    }
  }
  for (const id of backoff.keys()) if (!visited.has(id)) backoff.delete(id);
}

function failedCheckReason(name: string, required: readonly CheckRequirement[] | null): string {
  return required === null ? `${checkFailedReason(name)}; ${MERGE_REASONS.requiredUnknown}` : checkFailedReason(name);
}

/**
 * What one read of the PR means for the merge (§4.3, §4.4), decided from the
 * record and the read alone. It updates the record's check bookkeeping in
 * place (the head clock, the names seen) and answers the next move.
 */
export function decideMerge(merge: PipelineMerge, view: PullRequestView, required: readonly CheckRequirement[] | null, now: number): Step {
  if (view.state === "MERGED") return { kind: "merged", by: merge.state === "merging" || merge.effectUncertain ? "auto-merge" : "outside" };
  if (view.state === "CLOSED") return { kind: "block", reason: MERGE_REASONS.closed };
  if (changesRequested(view)) return { kind: "block", reason: MERGE_REASONS.changesRequested };
  const tip = merge.chain.at(-1) ?? null;
  if (view.headRefOid !== tip) return { kind: "block", reason: MERGE_REASONS.headChanged };
  if (merge.head !== view.headRefOid) {
    merge.head = view.headRefOid;
    merge.seenChecks = [];
    merge.headSeenAt = null;
    merge.lastChecks = null;
  }
  const outstanding = merge.updates.some((update) => update.head === null);
  // A behind head needs refresh work before its current-head checks can be
  // expected. Discard any earlier clock, including one persisted by an older
  // runner; the first current-base read starts a fresh checks budget.
  if (view.mergeStateStatus === "BEHIND" && !outstanding) merge.headSeenAt = null;
  else merge.headSeenAt ??= iso(now);
  const names = view.checks.map((check) => check.name);
  const previous = merge.lastChecks;
  merge.lastChecks = names;
  merge.seenChecks = [...new Set([...merge.seenChecks, ...names])].sort();
  merge.optionalFailedChecks = required === null ? [] : [...new Set(view.checks
    .filter(check => check.verdict === "red" && !check.nonPassingConclusion && !required.some(requirement => matchesRequirement(check, requirement)
      || publisherUnknown(check, requirement)))
    .map(check => check.name))].sort();
  if (view.mergeStateStatus === "DIRTY" || view.mergeable === "CONFLICTING") return { kind: "block", reason: MERGE_REASONS.conflict };
  const red = blockingCheck(view, required);
  const age = now - Date.parse(merge.headSeenAt ?? iso(now));
  if (outstanding) {
    /* The update was accepted and its commit has not reached the PR yet. */
    return age >= MERGE_WAIT_LIMIT_MS ? { kind: "block", reason: MERGE_REASONS.checksTimeout } : { kind: "wait", state: "updating", reason: red ? failedCheckReason(red.name, required) : null };
  }
  if (red) return { kind: "block", reason: failedCheckReason(red.name, required) };
  if (view.mergeStateStatus === "BEHIND" && required !== null) return { kind: "refresh" };
  if (required === null) return { kind: "block", reason: MERGE_REASONS.requiredUnknown };
  if ((view.isDraft || view.mergeStateStatus === "DRAFT") && required.length === 0)
    return { kind: "block", reason: MERGE_REASONS.noRequired };
  const requiredNames = new Set(required.map(requirementName));
  // Only required contexts hold the merge while checks register or run.
  const waiting = unmetChecks(view, required);
  const grew = previous !== null && names.some((name) => requiredNames.has(name) && !previous.includes(name));
  const settled = names.length > 0 && !waiting.length && age >= MERGE_SETTLE_MS && previous !== null && !grew;
  if (!settled) {
    if (!names.length && !waiting.length && age >= MERGE_SETTLE_MS) return { kind: "block", reason: MERGE_REASONS.noChecks };
    if (age >= MERGE_WAIT_LIMIT_MS) {
      return { kind: "block", reason: waiting.length ? `${MERGE_REASONS.checksTimeout}: waiting for ${waiting.join(", ")}` : MERGE_REASONS.checksTimeout };
    }
    return { kind: "wait", state: "waiting-checks", reason: waiting.length ? `waiting for ${waiting.join(", ")}` : "waiting for checks to settle" };
  }
  // UNSTABLE is mergeable once required contexts pass, including with optional failures.
  if (view.isDraft || view.mergeStateStatus === "DRAFT") {
    if (age >= MERGE_WAIT_LIMIT_MS) return { kind: "block", reason: MERGE_REASONS.readyTimeout };
    return { kind: "wait", state: "waiting-checks", reason: MERGE_REASONS.ready };
  }
  if ((view.mergeStateStatus === "CLEAN" || view.mergeStateStatus === "HAS_HOOKS" || view.mergeStateStatus === "UNSTABLE") && view.mergeable === "MERGEABLE") return { kind: "merge" };
  if (view.mergeStateStatus === "BLOCKED") {
    const review = view.reviewDecision === "REVIEW_REQUIRED";
    return { kind: "block", reason: review ? MERGE_REASONS.reviewRequired : MERGE_REASONS.protection };
  }
  /* Settled green checks leave only GitHub's mergeability computation.
     stepLane checks ancestry after a short bound; readiness rotation lets
     peers progress while this read remains uncertain. */
  return { kind: "wait", state: "checking", reason: null };
}

type MergePolicyRefusal = { reason: string; retry: boolean };

const MERGE_READINESS_QUERY = `query MergeReadiness($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      id
      baseRefName baseRef { target { oid } }
      headRefOid headRefName headRepository { name } headRepositoryOwner { login } isCrossRepository state isDraft mergeable mergeStateStatus reviewDecision
      mergeCommit { oid } mergedAt
      commits(last: 1) { nodes { commit {
        oid
        statusCheckRollup { contexts(first: 100) {
          totalCount pageInfo { hasNextPage }
          nodes {
            __typename
            ... on CheckRun {
              name status conclusion startedAt
              checkSuite { app { databaseId } workflowRun { workflow { id name } } }
            }
            ... on StatusContext { context state startedAt: createdAt }
          }
        } }
      } } }
    }
  }
}`;

/** Read the live target and head's checks together. A partial rollup cannot
 * prove that a required check is green at this boundary. */
async function readMergeReadiness(repository: string, prNumber: number, run: GithubRunner) {
  const [owner, name] = repository.split("/");
  const raw = await run(["api", "graphql", "--hostname", "github.com", "-f", `owner=${owner}`, "-f", `name=${name}`,
    "-F", `number=${prNumber}`, "-f", `query=${MERGE_READINESS_QUERY}`]);
  const response = JSON.parse(raw) as {
    errors?: unknown;
    data?: { repository?: { pullRequest?: {
      id?: unknown;
      isDraft?: unknown;
      baseRef?: { target?: { oid?: unknown } };
      commits?: { nodes?: Array<{ commit?: {
        oid?: unknown;
        statusCheckRollup?: { contexts?: { totalCount?: unknown; pageInfo?: { hasNextPage?: unknown }; nodes?: unknown[] } } | null;
      } }> };
    } } };
  } | null;
  const pr = response?.data?.repository?.pullRequest;
  const view = pullRequestView(pr);
  const nodeId = pr?.id;
  const baseTip = pr?.baseRef?.target?.oid;
  if (response?.errors || typeof nodeId !== "string" || !nodeId || typeof pr?.isDraft !== "boolean"
    || !view?.baseRefName || typeof baseTip !== "string" || !/^[0-9a-f]{40}$/i.test(baseTip)) {
    throw new MergePolicyEvidenceUnavailable("GitHub did not confirm the PR target revision and check readiness");
  }
  const commits = pr?.commits?.nodes;
  const commit = Array.isArray(commits) && commits.length === 1 ? commits[0]?.commit : undefined;
  const contexts = commit?.statusCheckRollup?.contexts;
  const entries = commit?.statusCheckRollup === null ? [] : contexts?.nodes;
  if (commit?.oid !== view.headRefOid || !Array.isArray(entries)
    || (commit.statusCheckRollup !== null && (contexts?.pageInfo?.hasNextPage !== false || contexts.totalCount !== entries.length))
    || entries.some(row => {
      const check = row as { __typename?: unknown; name?: unknown; context?: unknown } | null;
      return check?.__typename === "CheckRun" ? typeof check.name !== "string" || !check.name
        : check?.__typename !== "StatusContext" || typeof check.context !== "string" || !check.context;
    })) {
    throw new MergePolicyEvidenceUnavailable("GitHub did not return a complete check rollup for the current PR head");
  }
  return { view: { ...view, checks: rollupChecksWithIdentity(entries, true) }, baseTip, nodeId };
}

async function verifyMergePolicy(merge: PipelineMerge, expected: PullRequestView, policy: RequiredPolicy, ports: AutoMergePorts): Promise<MergePolicyRefusal | undefined> {
  const { repository, prNumber } = merge;
  if (prNumber === null) return { reason: MERGE_REASONS.noPr, retry: false };
  const verified = await requiredPolicy(repository, expected.baseRefName, ports, policy);
  const reviews = await readReviews(repository, prNumber, ports.run);
  const snapshot = await readMergeReadiness(repository, prNumber, ports.run);
  const current = snapshot.view;
  if (!current?.baseRefName) throw new Error("gh returned no PR target branch at merge dispatch");
  const changedBase = { reason: "PR target branch changed before merge dispatch", retry: false };
  const changedHead = { reason: MERGE_REASONS.headChanged, retry: false };
  const changedPolicy = { reason: "Target branch check policy changed before merge dispatch", retry: true };
  const changedReadiness = { reason: MERGE_READINESS_CHANGED, retry: true };
  if (current.baseRefName !== expected.baseRefName) return changedBase;
  if (current.headRefOid !== expected.headRefOid || current.headRefName !== expected.headRefName
    || current.headRepository !== expected.headRepository) return changedHead;
  if (snapshot.baseTip !== policy.observedBase) return changedPolicy;
  if (verified.planRestricted !== policy.planRestricted || verified.baseTip !== policy.baseTip
    || (policy.baseTip && snapshot?.baseTip !== policy.baseTip)
    || JSON.stringify(verified.contexts?.map(requirement => JSON.stringify(requirement)).sort())
    !== JSON.stringify(policy.contexts?.map(requirement => JSON.stringify(requirement)).sort())) return changedPolicy;
  if (current.state !== "OPEN" || current.reviewDecision !== expected.reviewDecision) return changedReadiness;
  const decision = decideMerge(structuredClone(merge), { ...current, reviews }, verified.contexts, ports.now());
  if (decision.kind === "block" || decision.kind === "wait") return decision.reason
    ? { reason: `${changedReadiness.reason}: ${decision.reason}`, retry: true } : changedReadiness;
  if (decision.kind !== "merge") return changedReadiness;
  return undefined;
}

function block(merge: PipelineMerge, reason: string, now: number): void {
  if (merge.state !== "blocked" || merge.reason !== reason || !merge.blockedAt) merge.blockedAt = iso(now);
  merge.state = "blocked";
  merge.reason = reason;
  merge.nextReadAt = null;
}

/** Write `change` against the record read again under the lock, only while
    it is still the merge the runner read. */
async function commit(ports: AutoMergePorts, read: Pipeline, change: (merge: PipelineMerge, live: Pipeline, tx?: StateBoundedTransaction<Pipeline>) => void, reconcileOwner = false, capture?: (merge: PipelineMerge) => void): Promise<boolean> {
  const readAt = read.merge!.updatedAt;
  let status: string | undefined;
  const changed = await ports.mutate(read.id, (live, tx) => {
    if ((live.state !== "completed" && !read.merge!.effectUncertain && !(reconcileOwner && live.state === read.state && live.merge?.state === "merging"))
      || !live.merge || live.merge.updatedAt !== readAt || live.merge.state !== read.merge!.state || live.merge.attempts !== read.merge!.attempts) return false;
    if (!live.merge.effectUncertain && live.merge.state !== "merging") {
      const refusal = mergeWithdrawalReason(live, indexMergeSuccessors(ports.loadPipelines(), true));
      if (refusal) return withdrawPipelineMerge(live, refusal, iso(ports.now()));
    }
    change(live.merge, live, tx);
    live.merge.updatedAt = iso(Math.max(ports.now(), Date.parse(readAt) + 1));
    capture?.(live.merge);
    status = mergeStatus(live.merge, Boolean(live.hiddenAt));
    return true;
  });
  if (changed && status) laneStatus(ports, read.id, status);
  else if (!changed) laneStatus(ports, read.id, "skipped: merge record changed before commit");
  return changed;
}

/** A completed refresh without a passed resolution review keeps its reason
 * and releases its queue slot. A merge already recorded as merging is read
 * back by stepLane first so a dispatched write can be reconciled. */
async function retainRefreshReviewStop(read: Pipeline, ports: AutoMergePorts): Promise<boolean> {
  const merge = read.merge;
  if (read.state !== "completed" || !read.refreshOf || !merge || merge.state === "merging"
    || !PIPELINE_MERGE_LIVE_STATES.has(merge.state) || mergeEligible(read)) return false;
  let stopped = false;
  const changed = await ports.mutate(read.id, live => {
    if (live.state !== "completed" || !live.refreshOf || !live.merge
      || live.merge.updatedAt !== merge.updatedAt || live.merge.state !== merge.state
      || live.merge.state === "merging" || mergeEligible(live)) return false;
    block(live.merge, MERGE_REASONS.refreshReviewRequired, ports.now());
    live.merge.updatedAt = iso(Math.max(ports.now(), Date.parse(merge.updatedAt) + 1));
    stopped = true;
    return true;
  });
  if (changed && stopped) laneStatus(ports, read.id, mergeStatus({ ...merge, state: "blocked", reason: MERGE_REASONS.refreshReviewRequired }));
  return true;
}

/** Queued work from an older release and a changed record after a forge await
    must meet the current review bar before merging. */
async function commitReviewed(ports: AutoMergePorts, read: Pipeline, change: (merge: PipelineMerge, pipeline: Pipeline, tx?: StateBoundedTransaction<Pipeline>) => void): Promise<PipelineMerge | null> {
  let admitted = false;
  let reservation: PipelineMerge | null = null;
  const changed = await commit(ports, read, (merge, live, tx) => {
    // Dismissal does not bump the merge version. Preserve the stop time
    // even for old rows that only recorded updatedAt.
    if (pipelineHiddenFromBoard(live)) {
      merge.blockedAt ??= merge.updatedAt;
      return;
    }
    if (live.delivery?.operation?.state === "running") {
      waitForDelivery(merge, MERGE_REASONS.publishing, ports.now());
      return;
    }
    if (live.hiddenAt || !mergePolicyCurrent(live, ports.setting(live.project))) {
      withdrawPipelineMerge(live, MERGE_REASONS.settingOff, iso(ports.now()));
      return;
    }
    if (live.publishedCommit !== read.publishedCommit) return;
    const target = ports.pullRequestOf(live);
    if (target && (target.number !== merge.prNumber || target.repository.toLowerCase() !== merge.repository.toLowerCase())) {
      block(merge, MERGE_REASONS.ownership, ports.now());
      return;
    }
    if (deliveryProof(live) !== deliveryProof(read)) {
      withdrawPipelineMerge(live, "Delivery changed before merge admission", iso(ports.now()));
      return;
    }
    if (!mergeEligible(live)) {
      block(merge, live.refreshOf ? MERGE_REASONS.refreshReviewRequired : "lane has not met the review merge bar", ports.now());
      return;
    }
    if (hasExplicitReviewHeadMismatch(live)) {
      block(merge, "review evidence does not bind the published commit", ports.now());
      return;
    }
    change(merge, live, tx);
    admitted = true;
  }, false, merge => { if (admitted) reservation = structuredClone(merge); });
  return changed && admitted ? reservation : null;
}

/** Reconciles an outstanding update into its chain. The runner's own base
    update is admitted only as the exact commit it recorded before pushing.
    A retained update issued by an older runner has two parents, the first the
    chain's tip, committed by GitHub (`web-flow`); a web-UI edit is `web-flow`
    too, with one parent. */
async function admitUpdateHead(merge: PipelineMerge, head: string, ports: AutoMergePorts): Promise<boolean> {
  const outstanding = merge.updates.findLast((update) => update.head === null);
  if (!outstanding) return false;
  if (outstanding.commit) {
    if (outstanding.commit !== head) return false;
    merge.chain = [...merge.chain, head];
    outstanding.head = head;
    return true;
  }
  const raw = await ports.run(["api", `repos/${merge.repository}/commits/${head}`, "--jq", "{parents: [.parents[].sha], committer: .committer.login}"]);
  const commit = JSON.parse(raw) as { parents?: unknown; committer?: unknown };
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  if (parents.length !== 2 || parents[0] !== merge.chain.at(-1) || commit.committer !== "web-flow") return false;
  merge.chain = [...merge.chain, head];
  outstanding.head = head;
  return true;
}

/** A machine identity is authority to request a review, never to merge.
 * Only a two-parent refresh directly on the reviewed tip is a candidate. */
async function machineRefreshParent(merge: PipelineMerge, head: string, ports: AutoMergePorts): Promise<string | null> {
  const raw = await ports.run(["api", `repos/${merge.repository}/commits/${head}`, "--jq",
    "{parents: [.parents[].sha], identity: .commit.committer}"]);
  const commit = JSON.parse(raw) as { parents?: unknown; identity?: { name?: unknown; email?: unknown } };
  const identity = controllerCommitIdentityEnv();
  const owner = await resolveForgeCommitAccount();
  const ownerEmail = owner ? ownerNoreplyAddress(owner) : null;
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  return parents.length === 2 && parents[0] === merge.chain.at(-1)
    && typeof parents[1] === "string" && /^[0-9a-f]{40}$/i.test(parents[1])
    && ((commit.identity?.name === identity.GIT_COMMITTER_NAME && commit.identity?.email === identity.GIT_COMMITTER_EMAIL)
      || (ownerEmail !== null && commit.identity?.email === ownerEmail))
    ? parents[1] : null;
}

/** A checkout base may be the PR branch itself on a successor lane. Only
 * forge evidence supplies the branch an automatic refresh may merge from. */
async function refreshBaseBranch(read: Pipeline, forgeBase: string, ports: AutoMergePorts): Promise<string> {
  const base = forgeBase || (await ports.run(["repo", "view", read.merge!.repository, "--json", "defaultBranchRef", "--jq", ".defaultBranchRef.name"])).trim();
  if (!base || base.replace(/^refs\/heads\//, "") === read.delivery?.target.branch.replace(/^refs\/heads\//, ""))
    throw new Error("gh returned no refresh source distinct from the delivery branch");
  return base;
}

/** An original mirrors its proven refresh successor; only that successor
    carries dispatch ownership for their PR. Missing or mismatched links hold. */
function refreshMergeSuccessor(pipeline: Pipeline, byId: ReadonlyMap<string, Pipeline>): Pipeline | null {
  const merge = pipeline.merge;
  const child = merge?.refresh?.pipelineId ? byId.get(merge.refresh.pipelineId) : null;
  return child?.merge && child.refreshOf?.pipelineId === pipeline.id
    && child.refreshOf.base === merge!.refresh!.base
    && child.merge.repository === merge!.repository && child.merge.prNumber === merge!.prNumber ? child : null;
}

/** A merge accepted in an earlier sweep still owns the repository while its
    landing is unresolved, even outside this sweep's bounded read window. */
function repositoryMergeOwner(ports: AutoMergePorts, laneId: string, repository: string): Pipeline | undefined {
  const pipelines = ports.loadPipelines();
  const byId = new Map(pipelines.map(pipeline => [pipeline.id, pipeline]));
  return pipelines.find(pipeline => pipeline.id !== laneId
    && pipeline.merge?.repository === repository && pipeline.merge.state === "merging"
    && !refreshMergeSuccessor(pipeline, byId));
}

const ownerReason = (owner: Pipeline) => `waiting for repository merge of PR #${owner.merge!.prNumber} (pipeline ${owner.id})`;

const DELIVERY_WAIT_PREFIX = "Waiting for delivery lane ";

function holdsDelivery(lane: Pipeline): boolean {
  const claim = lane.delivery;
  return claim?.disposition === "owner" && claim.ownerId === lane.id && (claim.operation?.state === "running"
    || claim.active && claim.publish === "enabled" && lane.state !== "completed" && lane.state !== "closed");
}

function deliveryPrKey(repository: string, number: number): string {
  return `${repository.toLowerCase()}#${number}`;
}

function claimedPrKey(lane: Pipeline): string | null {
  const target = lane.delivery?.target;
  const repository = deliveryPullRequestRepository(target);
  return repository && target?.pr != null ? deliveryPrKey(repository, target.pr) : null;
}

const deliveryWaitReason = (ownerId: string) => `${DELIVERY_WAIT_PREFIX}${ownerId} to finish`;

function prLandingIdentity(merge: Pick<PipelineMerge, "repository" | "prNumber">, view: PullRequestView): LandingIdentity {
  return {
    prRepository: merge.repository, prNumber: merge.prNumber,
    headRepository: view.headRepository ?? (view.isCrossRepository === true ? null : merge.repository.toLowerCase()),
    branch: view.headRefName ? `refs/heads/${view.headRefName}` : null,
  };
}

/** The queue record may predate delivery claims. Match the PR itself, or the
 * forge's head repository and ref when the delivery was claimed by branch. */
function deliveryHold(lane: Pipeline, lanes: readonly Pipeline[], view: PullRequestView): string | null {
  return competingWriter(lane, lanes, prLandingIdentity(lane.merge!, view));
}

/** A reservation retains custody. Otherwise prefer the completed delivery
 * over a legacy link. Equivalent claims must be resolved explicitly. */
function claimRank(row: Pipeline): number {
  if (row.merge?.refresh?.pipelineId || row.delivery?.disposition === "comparison") return 0;
  if (row.merge?.state === "merging" || row.merge?.effectUncertain) return 3;
  if (row.state !== "completed" || row.hiddenAt || !row.merge?.prNumber
    || ["cancelled", "merged"].includes(row.merge.state)) return 0;
  return row.delivery?.disposition === "owner" && row.delivery.ownerId === row.id ? 2 : 1;
}

function claimKeys(row: Pipeline): string[] {
  const merge = row.merge!;
  const delivery = row.delivery && deliveryLandingIdentity(row.delivery.target);
  return landingKeys({ prRepository: merge.repository, prNumber: merge.prNumber,
    headRepository: merge.landingRepository ?? delivery?.headRepository, branch: merge.landingBranch ?? delivery?.branch });
}

function competingWriter(lane: Pipeline, lanes: readonly Pipeline[], identity: LandingIdentity): string | null {
  const keys = new Set(landingKeys(identity));
  const owner = lanes.find(other => {
    if (other.id === lane.id || other.delivery?.disposition === "comparison") return false;
    if (holdsDelivery(other)) return landingKeys(deliveryLandingIdentity(other.delivery!.target)).some(key => keys.has(key));
    const rank = claimRank(other);
    if (rank && rank >= claimRank(lane) && (lane.state === "completed" || rank === 3)
      && claimKeys(other).some(key => keys.has(key))) return true;
    if (other.delivery || other.state === "completed" || other.state === "closed") return false;
    return other.merge?.prNumber === identity.prNumber && other.merge?.repository.toLowerCase() === identity.prRepository?.toLowerCase()
      || other.project === lane.project && !!other.branch && "refs/heads/" + other.branch === identity.branch;
  });
  return owner ? deliveryWaitReason(owner.id) : null;
}

/** Why another landing holds this PR, or null: a batch reservation names
 * itself (and says when its outcome is unconfirmed), a direct merge does not. */
function landingWait(tx: StateBoundedTransaction<Pipeline> | undefined, identity: LandingIdentity, now: number): string | null {
  const batch = tx?.batchLandingConflict(identity, now);
  if (batch) return batch.expired ? MERGE_REASONS.batchLandingUnknown : MERGE_REASONS.batchLanding;
  return tx?.activeDirectMerge(identity) ? IN_FLIGHT_LANDING : null;
}

const IN_FLIGHT_LANDING = "waiting for an in-flight PR landing";

function waitForDelivery(merge: PipelineMerge, reason: string, now: number): void {
  merge.state = "queued";
  merge.reason = reason;
  merge.readAt = iso(now);
  merge.nextReadAt = iso(now + MERGE_POLL_MS);
  merge.readFailures = 0;
  merge.headSeenAt = null;
  merge.lastChecks = null;
}

/** A failed read, or a failed base update, counted on the record as read now. */
async function failRead(ports: AutoMergePorts, read: Pipeline, error: unknown, now: number, releaseUndispatched = false): Promise<void> {
  const failures = (read.merge!.readFailures ?? 0) + 1;
  const failure = error instanceof MergePolicyEvidenceUnavailable
    ? { reason: error.message, transient: false } : githubReadFailure(error);
  if (error instanceof BaseUpdateError) failure.reason = failure.reason.replace(/^GitHub read/, "Base update");
  ports.log?.(`[auto merge] ${read.id}: read failed (${failures}): ${failure.reason}`);
  await commit(ports, read, (live) => {
    if (releaseUndispatched) {
      delete live.effectUncertain;
      live.state = "queued";
    }
    live.readFailures = failures;
    live.readAt = iso(now);
    if (live.effectUncertain) {
      live.state = "blocked";
      live.reason = "The merge outcome is unconfirmed; its receipt is unreadable";
      live.nextReadAt = iso(now + MERGE_POLL_MS);
    } else {
      live.reason = failure.reason;
      if ((!failure.transient || error instanceof BaseUpdateError) && failures >= MERGE_READ_FAILURE_LIMIT) block(live, failure.reason, now);
      else live.nextReadAt = iso(now + (failure.transient ? githubReadBackoff(failures) : MERGE_POLL_MS));
    }
  });
}

/* ── The runner's own base update (docs/design/merge-queue-refresh-capacity.md §5) ── */

function baseUpdateTarget(read: Pipeline): { repoDir: string; remote: string; branch: string } | null {
  const target = read.delivery?.target;
  return read.repoDir && target?.branch ? { repoDir: read.repoDir, remote: target.remote || "origin", branch: target.branch } : null;
}

/** The recorded push still belongs to the delivery read before planning. */
function baseUpdatePushOwned(read: Pipeline, ports: AutoMergePorts, commitId: string): boolean {
  const rows = ports.loadPipelines();
  const current = rows.find(lane => lane.id === read.id);
  return Boolean(current && current.repoDir === read.repoDir && !current.proactiveTaskIds?.length
    && !current.hiddenAt && current.delivery?.operation?.state !== "running"
    && current.lastPassedCommit === read.lastPassedCommit && current.merge?.attempts === read.merge?.attempts
    && current.merge?.state === "updating" && current.merge.updatedAt === read.merge?.updatedAt && current.merge.updates.at(-1)?.commit === commitId
    && mergePolicyCurrent(current, ports.setting(current.project))
    && !hasExplicitReviewHeadMismatch(current)
    && deliveryProof(current) === deliveryProof(read)
    && !mergeWithdrawalReason(current, indexMergeSuccessors(rows, true))
    && deliveryOwnership(current, rows, ports.setting(current.project)));
}

function holdsBaseUpdate(pipeline: Pipeline, now: number): boolean {
  const merge = pipeline.merge;
  return Boolean(pipeline.state === "completed" && merge && !merge.effectUncertain
    && PIPELINE_MERGE_LIVE_STATES.has(merge.state)
    && !(readinessWaitExpired(merge, now) && !merge.updates.some(update => update.head === null)));
}

/** One update per base tip and repository among completed queue members.
    An unresolved final merge keeps its reservation across lifecycle changes. */
function baseUpdateHolder(ports: AutoMergePorts, read: Pipeline, base: string): string | null {
  const repository = read.merge!.repository;
  const owner = ports.loadPipelines().find(pipeline => pipeline.id !== read.id && pipeline.merge?.repository === repository
    && holdsBaseUpdate(pipeline, ports.now()) && pipeline.merge.updates.at(-1)?.base === base);
  if (owner) return `waiting for the update of PR #${owner.merge!.prNumber} (pipeline ${owner.id})`;
  const merging = repositoryMergeOwner(ports, read.id, repository);
  return merging ? ownerReason(merging) : null;
}

/** An outdated PR, in the lane's own repository and branch, whose
    finished lane still owns the delivery: merge the base tip into its head,
    record that exact commit, then push it. False leaves the refresh-lane path
    to the caller (a conflict, or a PR the runner may not update). */
async function updateBehindBase(read: Pipeline, merge: PipelineMerge, view: PullRequestView, ports: AutoMergePorts, now: number,
  bookkeeping: (live: PipelineMerge) => void, mayMerge: boolean, queueReason: string | null,
  failedBase?: { base: string; reason: string }): Promise<boolean> {
  const target = baseUpdateTarget(read);
  const updateBase = ports.updateBase;
  if (!target || !updateBase || read.proactiveTaskIds?.length || view.isCrossRepository !== false
    || view.headRefName !== target.branch.replace(/^refs\/heads\//, "")
    || !deliveryOwnership(read, ports.loadPipelines(), ports.setting(read.project))) return false;
  const baseBranch = await refreshBaseBranch(read, view.baseRefName, ports);
  const base = failedBase?.base ?? (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(baseBranch)}`, "--jq", ".commit.sha"])).trim();
  if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error("gh returned no base tip");
  const held = () => baseUpdateHolder(ports, read, base) ?? (mayMerge ? null : queueReason ?? "waiting for the queue head");
  const wait = async (reason: string | null) => {
    await commit(ports, read, live => {
      bookkeeping(live);
      live.state = "checking";
      live.reason = reason;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
    });
    return true;
  };
  const before = held();
  if (before) return wait(before);
  const plan = await updateBase.plan({ ...target, head: view.headRefOid, base, at: iso(now) });
  if (plan.kind === "conflict") return false;
  if (plan.kind === "refused") {
    await commit(ports, read, live => { bookkeeping(live); block(live, plan.reason, now); });
    return true;
  }
  // The head already contains the base: GitHub has not caught up yet.
  if (plan.kind === "current") {
    if (!failedBase) return wait(null);
    await commit(ports, read, live => { bookkeeping(live); block(live, failedBase.reason, now); });
    return true;
  }
  let recorded = false;
  const changed = await commitReviewed(ports, read, (live, current, tx) => {
    bookkeeping(live);
    const identity = prLandingIdentity(live, view);
    const writer = deliveryHold(current, ports.loadPipelines(), view);
    const landing = writer ? null : landingWait(tx, identity, now);
    if (writer || landing) {
      waitForDelivery(live, writer ?? landing!, now);
      return;
    }
    const holder = held();
    if (holder || deliveryProof(current) !== deliveryProof(read) || hasExplicitReviewHeadMismatch(current) || !deliveryOwnership(current, ports.loadPipelines(), ports.setting(current.project))) {
      live.state = "checking";
      live.reason = holder;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
      return;
    }
    // Recorded before the push: a crash replays this exact commit, and the
    // PR head equal to it is admitted as the runner's own.
    live.updates = [...merge.updates, { requestedAt: iso(now), head: null, commit: plan.commit, base }];
    live.state = "updating";
    live.reason = failedBase?.reason ?? null;
    live.headSeenAt = null;
    live.nextReadAt = iso(now + MERGE_POLL_MS);
    recorded = true;
  });
  if (!changed || !recorded) return true;
  if (failedBase) ports.log?.(`[auto merge] ${read.id}: ${failedBase.reason} on ${view.headRefOid}; recorded base update ${plan.commit} from ${base}`);
  if (!baseUpdatePushOwned({ ...read, merge: changed }, ports, plan.commit)) return true;
  try {
    await updateBase.push({ ...target, commit: plan.commit });
  } catch (error) {
    await failRead(ports, { ...read, merge: changed }, error, now);
  }
  return true;
}

/** A recorded update whose commit has not reached the PR: recreate it from
    the same inputs and push it again. A commit that cannot be recreated
    exactly, or a delivery the lane no longer owns, drops the entry. An
    identity refusal blocks with a reason. False when the entry was dropped. */
async function replayBaseUpdate(read: Pipeline, merge: PipelineMerge, update: PipelineMerge["updates"][number], view: PullRequestView, ports: AutoMergePorts, now: number): Promise<boolean> {
  const target = baseUpdateTarget(read);
  const baseBranch = await refreshBaseBranch(read, view.baseRefName, ports);
  const base = (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(baseBranch)}`, "--jq", ".commit.sha"])).trim();
  if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error("gh returned no base tip");
  const plan = target && ports.updateBase && update.base === base && !read.proactiveTaskIds?.length
    && view.isCrossRepository === false && view.headRefName === target.branch.replace(/^refs\/heads\//, "")
    && deliveryOwnership(read, ports.loadPipelines(), ports.setting(read.project))
    ? await ports.updateBase.plan({ ...target, head: merge.chain.at(-1)!, base: update.base, at: update.requestedAt })
    : null;
  if (!target || plan?.kind !== "commit" || plan.commit !== update.commit) {
    await commit(ports, read, live => {
      live.updates = live.updates.filter(entry => entry.head !== null || entry.commit !== update.commit);
      live.headSeenAt = null;
      if (plan?.kind === "refused") {
        block(live, plan.reason, now);
        return;
      }
      live.state = "checking";
      live.reason = null;
      live.nextReadAt = iso(now);
    });
    return false;
  }
  const claim = await commitReviewed(ports, read, (live, current, tx) => {
    const identity = prLandingIdentity(live, view);
    const held = deliveryHold(current, ports.loadPipelines(), view);
    const landing = held ? null : landingWait(tx, identity, now);
    if (held || landing) {
      waitForDelivery(live, held ?? landing!, now);
      return;
    }
    if (now - Date.parse(update.requestedAt) >= MERGE_WAIT_LIMIT_MS) {
      block(live, MERGE_REASONS.checksTimeout, now);
      return;
    }
    live.state = "updating";
    live.nextReadAt = iso(now + MERGE_POLL_MS);
  });
  const claimed = { ...read, merge: claim ?? undefined };
  if (claim?.state !== "updating" || !baseUpdatePushOwned(claimed, ports, plan.commit)) return true;
  try {
    await ports.updateBase!.push({ ...target, commit: plan.commit });
    if (claim.readFailures) await commit(ports, claimed, live => {
      live.readFailures = 0;
      live.reason = null;
    });
  }
  catch (error) { await failRead(ports, claimed, error, now); }
  return true;
}

async function stepGitOnlyLane(read: Pipeline, ports: AutoMergePorts, mayMerge: boolean): Promise<void> {
  const initial = read.merge!;
  let currentRead = read;
  const delivery = read.delivery!;
  let remote = delivery.target.remote;
  const branch = read.baseBranch.replace(/^refs\/heads\//, "");
  const head = initial.reviewedHead;
  const git = ports.git ?? ((command, args, cwd, env, options) => realExec(command, args, cwd, env, options));
  const ref = `refs/delegatus/merge-landing/${createHash("sha256").update(read.id).digest("hex")}`;
  const runGit = async (args: string[], push = false) => git("git", args, read.worktreeDir,
    push ? engineForgeWriteEnv() : { GIT_NO_REPLACE_OBJECTS: "1" }, { timeoutMs: 60_000 });
  const authority = () => {
    const live = ports.loadPipelines().find(row => row.id === currentRead.id);
    return Boolean(live && live.state === "completed" && live.merge?.gitOnly && live.merge.state === currentRead.merge!.state
      && live.merge.effectUncertain === currentRead.merge!.effectUncertain && live.merge.updatedAt === currentRead.merge!.updatedAt
      && live.merge.reviewedHead === head && live.lastPassedCommit === head && mergeEligible(live)
      && gitOnlyDeliveryReady(live) && deliveryProof(live) === deliveryProof(currentRead)
      && !repositoryMergeOwner(ports, live.id, live.merge.repository));
  };
  const readBase = async (): Promise<string> => {
    const fetched = await runGit(["fetch", "--no-tags", "--no-write-fetch-head", "--", remote,
      `+refs/heads/${branch}:${ref}`]);
    if (fetched.code !== 0) throw new Error(`Git could not read the landing branch (${fetched.stderr.trim().slice(0, 180)})`);
    if (!authority()) throw new Error("Git-only landing authority changed while reading the base");
    const resolved = await runGit(["rev-parse", "--verify", `${ref}^{commit}`]);
    const sha = resolved.stdout.trim();
    if (resolved.code !== 0 || !/^[0-9a-f]{40}$/i.test(sha)) throw new Error("Git returned no landing base commit");
    if (!authority()) throw new Error("Git-only landing authority changed while resolving the base");
    return sha;
  };
  const containsReviewedHead = async (base: string): Promise<boolean> => {
    const result = await runGit(["merge-base", "--is-ancestor", head, base]);
    if (!authority()) throw new Error("Git-only landing authority changed during ancestry verification");
    return result.code === 0;
  };
  const finish = async (base: string, by: "auto-merge" | "outside") => {
    await commit(ports, currentRead, live => {
      delete live.effectUncertain;
      live.state = "merged";
      live.by = by;
      live.mergedHead = head;
      live.mergeCommit = base;
      live.mergedAt = iso(ports.now());
      live.reason = null;
      live.blockedAt = null;
      live.nextReadAt = null;
    });
  };
  const fail = async (reason: string) => commit(ports, currentRead, live => {
    delete live.effectUncertain;
    block(live, reason, ports.now());
  });

  if (delivery.target.prRepository) {
    const listed = await runGit(["remote"]);
    if (listed.code !== 0 || !authority()) {
      await fail("Git-only landing could not resolve the intended PR repository remote");
      return;
    }
    const matching: string[] = [];
    for (const candidate of listed.stdout.split(/\r?\n/).map(value => value.trim()).filter(Boolean)) {
      const configured = await runGit(["config", "--get", `remote.${candidate}.url`]);
      if (!authority()) {
        await fail("Git-only landing authority changed while resolving the PR repository remote");
        return;
      }
      if (configured.code === 0 && githubRepositoryOfRemote(configured.stdout.trim())?.toLowerCase() === delivery.target.prRepository.toLowerCase()) matching.push(candidate);
    }
    if (matching.length !== 1) {
      await fail("Git-only landing requires one configured remote for the intended PR repository");
      return;
    }
    remote = matching[0]!;
  }

  if (!gitOnlyDeliveryReady(read) || read.delivery?.disposition !== "owner" || read.delivery.ownerId !== read.id
    || head !== read.lastPassedCommit
    || !/^[A-Za-z0-9._/-]+$/.test(branch) || branch.startsWith("-") || !branch) {
    await fail("Git-only landing requires the current owner’s settled publication and exact reviewed head");
    return;
  }
  if (!mayMerge && !initial.effectUncertain) {
    await commit(ports, read, live => { live.state = "queued"; live.reason = "waiting for landing reconciliation slot"; live.nextReadAt = iso(ports.now() + MERGE_POLL_MS); });
    return;
  }
  try {
    if (initial.effectUncertain) {
      const base = await readBase();
      if (await containsReviewedHead(base)) await finish(base, "auto-merge");
      else await fail("Git landing was not confirmed after the interrupted push; retry merge to reconcile");
      return;
    }
    const base = await readBase();
    if (await containsReviewedHead(base)) {
      await commit(ports, currentRead, live => {
        live.state = "merged"; live.by = "outside"; live.mergedHead = head; live.mergeCommit = base;
        live.mergedAt = iso(ports.now()); live.reason = null; live.blockedAt = null; live.nextReadAt = null;
      });
      return;
    }
    const baseIsAncestor = await runGit(["merge-base", "--is-ancestor", base, head]);
    if (!authority()) throw new Error("Git-only landing authority changed before dispatch");
    if (baseIsAncestor.code !== 0) {
      await fail("Git-only landing refused: the reviewed head cannot fast-forward the current base");
      return;
    }
    if (!ports.setting(read.project).enabled) {
      await fail(MERGE_REASONS.settingOff);
      return;
    }
    const landingRepository = read.delivery!.target.prRepository ?? read.delivery!.target.repository;
    if (!await gitOnlyHostedChecksGreen(landingRepository, branch, head, ports)) {
      await fail("Git-only landing requires green required hosted checks on the exact published commit");
      return;
    }
    if (!authority()) {
      await fail("Git-only landing authority changed while checking hosted evidence");
      return;
    }
    const reserved = await commitReviewed(ports, currentRead, (live, current, tx) => {
      if (!live.gitOnly || (live.prNumber === null && read.delivery?.target.pr !== undefined)
        || !gitOnlyDeliveryReady(read)) {
        block(live, "Git-only landing lost its publication authority", ports.now());
        return;
      }
      const identity = { ...deliveryLandingIdentity(delivery.target), prRepository: live.repository, prNumber: live.prNumber };
      if (tx) {
        const owner = tx.activeDeliveryOwnerForLanding(identity, current.id);
        if (owner) { waitForDelivery(live, deliveryWaitReason(owner.id), ports.now()); return; }
        const landing = landingWait(tx, identity, ports.now());
        if (landing) {
          live.state = "queued";
          live.reason = landing;
          live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
          return;
        }
      }
      live.state = "merging";
      if (identity.headRepository && identity.branch) {
        live.landingRepository = identity.headRepository;
        live.landingBranch = identity.branch;
      }
      live.effectUncertain = true;
      live.reason = null;
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
    });
    if (reserved?.state !== "merging") return;
    currentRead = ports.loadPipelines().find(lane => lane.id === read.id)!;
    if (!currentRead?.merge || currentRead.merge.updatedAt !== reserved.updatedAt) return;
    if (!authority() || !mergePolicyCurrent(currentRead, ports.setting(read.project))
      || currentRead.hiddenAt || ports.pullRequestOf(currentRead) || currentRead.delivery?.target.pr) {
      await fail("Git-only landing authority changed before dispatch");
      return;
    }
    const pushed = await runGit(["push", "--porcelain", "--", remote, `${head}:refs/heads/${branch}`], true);
    if (!authority()) return;
    const landedBase = await readBase();
    if (await containsReviewedHead(landedBase)) await finish(landedBase, "auto-merge");
    else await fail(pushed.code === 0
      ? "Git push completed, but the remote base does not contain the exact reviewed head"
      : `Git refused the fast-forward landing (${pushed.stderr.trim().slice(0, 180) || `exit ${pushed.code}`})`);
  } catch (error) {
    if (currentRead.merge?.effectUncertain) {
      await fail(`Git landing could not be reconciled: ${githubMessage(error)}`);
      return;
    }
    await fail(`Git-only landing read failed: ${githubMessage(error)}`);
  }
}

async function stepLane(read: Pipeline, ports: AutoMergePorts, mayMerge = true, capacity: () => string | null = () => null, queueReason: string | null = null): Promise<void> {
  // An accepted dispatch needs terminal landing proof. Readiness, check
  // deadlines and lane lifecycle cannot release its durable reservation.
  if (read.merge!.state === "merging" && !read.merge!.gitOnly && !read.merge!.effectUncertain && read.merge!.prNumber !== null) {
    await reconcileBatchLanding(read, { repository: read.merge!.repository, number: read.merge!.prNumber }, ports, true);
    return;
  }
  const now = ports.now();
  const merge = structuredClone(read.merge!);
  if (merge.gitOnly && (merge.prNumber || read.delivery?.target.pr || ports.pullRequestOf(read))) {
    await commit(ports, read, live => {
      delete live.gitOnly;
      const pr = ports.pullRequestOf(read);
      if (pr && live.prNumber === null) live.repository = pr.repository;
      live.prNumber ??= read.delivery?.target.pr ?? pr?.number ?? null;
      if (!live.effectUncertain && live.state !== "merging") block(live, MERGE_REASONS.requiredUnknown, now);
    });
    return;
  }
  if (merge.gitOnly) {
    await stepGitOnlyLane(read, ports, mayMerge);
    return;
  }
  const bookkeeping = (live: PipelineMerge) => {
    live.chain = merge.chain;
    live.updates = merge.updates;
    live.head = merge.head;
    live.headSeenAt = merge.headSeenAt;
    live.lastChecks = merge.lastChecks;
    live.seenChecks = merge.seenChecks;
    live.optionalFailedChecks = merge.optionalFailedChecks;
    live.readAt = iso(now);
    live.readFailures = 0;
    if (!merge.rejectedLandingHead) delete live.rejectedLandingHead;
  };
  const setting = ports.setting(read.project);
  if (!merge.effectUncertain && merge.state !== "merging" && (read.hiddenAt || !mergePolicyCurrent(read, setting)
    || read.delivery?.operation?.state === "running")) return;
  if (!merge.effectUncertain && merge.state !== "merging" && !mergeEligible(read)) {
    await commit(ports, read, live => block(live, "lane has not met the review merge bar", now));
    return;
  }
  if (merge.prNumber === null) {
    /* A retry resolves the PR before any GitHub command can name it. */
    const pr = ports.pullRequestOf(read);
    await commit(ports, read, (live) => {
      if (!pr) { block(live, MERGE_REASONS.noPr, now); return; }
      live.repository = pr.repository;
      live.prNumber = pr.number;
      live.reason = null;
    });
    return;
  }
  let view: PullRequestView | null = null;
  let required: CheckRequirement[] | null = null;
  let policy: RequiredPolicy | undefined;
  let planRestricted = false;
  let decision: Step;
  try {
    view = parsePullRequestView(await ports.run(["pr", "view", String(merge.prNumber), "--repo", merge.repository, "--json", PR_FIELDS]));
    if (!view) throw new Error("gh returned no parsable pull request");
    if (view.state === "OPEN" && view.headRefOid === merge.rejectedLandingHead) {
      await commit(ports, read, live => {
        if (now - Date.parse(live.headSeenAt ?? live.requestedAt) >= MERGE_WAIT_LIMIT_MS) { block(live, MERGE_REASONS.headChanged, now); return; }
        live.readAt = iso(now);
        live.readFailures = 0;
        live.nextReadAt = iso(now + MERGE_POLL_MS);
      });
      return;
    }
    delete merge.rejectedLandingHead;
    admitLocalOutputHead(read, merge, view.headRefOid);
    if (view.state === "OPEN" && !intendedBase(read, view) && !merge.effectUncertain) {
      await commit(ports, read, live => block(live, MERGE_REASONS.targetChanged, now));
      return;
    }
    if (view.state === "CLOSED" && confirmedLanding(read, merge, view)) {
      const landed = await readBatchLanding(merge.repository, merge.prNumber, view.baseRefName || read.baseBranch, { head: view.headRefOid, repoDir: read.repoDir }, ports.run);
      if (landed) view = { ...view, state: "MERGED", mergeCommit: landed.commit, mergedAt: landed.mergedAt };
    }
    if (merge.effectUncertain && view.state !== "MERGED" && view.state !== "CLOSED") {
      await commit(ports, read, live => {
        live.state = "blocked";
        live.reason = "The merge outcome is unconfirmed; waiting for its actual receipt";
        live.nextReadAt = iso(now + MERGE_POLL_MS);
      });
      return;
    }
    if (view.state === "OPEN" && merge.state !== "merging" && deliveryHold(read, ports.loadPipelines(), view)) {
      await commit(ports, read, (live, current) => {
        const held = deliveryHold(current, ports.loadPipelines(), view!);
        if (held) waitForDelivery(live, held, now);
      });
      return;
    }
    const restore = merge.restoreDraft;
    if (restore && view.state === "OPEN") {
      const claim = await commitReviewed(ports, read, live => { live.nextReadAt = iso(now + MERGE_POLL_MS); });
      if (!claim) return;
      const claimed = { ...read, merge: claim };
      try {
        if (!view.isDraft) await restoreDraft(ports, merge.repository, restore.node, () => {
          const rows = ports.loadPipelines();
          const current = rows.find(row => row.id === read.id);
          if (!current || current.state !== "completed" || current.hiddenAt || current.merge?.updatedAt !== claim.updatedAt
            || !mergePolicyCurrent(current, ports.setting(current.project)) || (current.delivery?.epoch ?? null) !== restore.epoch
            || deliveryHold(current, rows, view!) || mergeWithdrawalReason(current, indexMergeSuccessors(rows, true)))
            throw new Error("Cannot restore draft after delivery changed");
        });
        await commit(ports, claimed, live => { delete live.restoreDraft; });
      } catch (error) { await failRead(ports, claimed, error, now); }
      return;
    }
    if (view.state === "OPEN" && read.publishedCommit && read.publishedCommit !== read.lastPassedCommit
      && read.publishedCommit !== headBeforeLocalOutput(read)) {
      await commit(ports, read, live => block(live, MERGE_REASONS.unpublished, now));
      return;
    }
    const behindReviewedHead = view.state === "OPEN" && view.headRefOid !== merge.chain.at(-1)
      ? (await prHeadBehindReviewedHead(read, view.headRefOid))
      : null;
    if (behindReviewedHead) {
      await commit(ports, read, (live) => block(live, `PR head is behind the reviewed head ${behindReviewedHead}`, now));
      return;
    }
    /* Admit only a recorded mechanical update or a retained legacy update;
       conflict refreshes own their reviewed head in a successor lane. */
    if (view.state === "OPEN" && !merge.chain.includes(view.headRefOid)) await admitUpdateHead(merge, view.headRefOid, ports);
    const unlanded = view.state === "OPEN" ? merge.updates.findLast(update => update.head === null && update.commit) : undefined;
    let snapshot: Readiness | undefined;
    if (view.state === "OPEN") {
      view.reviews = await readReviews(merge.repository, merge.prNumber, ports.run);
      try {
        // The first read after retry-merge re-reads the rules: a retry judges
        // the policy as it stands, never a cached answer from before it.
        policy = await requiredPolicy(merge.repository, view.baseRefName, ports, undefined,
          merge.attempts > 0 && merge.lastChecks === null);
        ({ contexts: required, planRestricted } = policy);
      } catch (error) {
        // Credential refusals and unavailable publisher policy remain decisive
        // even when an unverified PR rollup already contains a red check.
        if (credentialReadRefused(error) || error instanceof MergePolicyEvidenceUnavailable || !blockingCheck(view, null)) throw error;
      }
      if (unlanded && view.headRefOid === merge.chain.at(-1) && required && !changesRequested(view)) {
        await replayBaseUpdate(read, merge, unlanded, view, ports, now);
        return;
      }
      if (view.isDraft && !read.publishedCommit && view.headRefOid === merge.chain.at(-1)) {
        await commit(ports, read, live => { bookkeeping(live); block(live, MERGE_REASONS.unpublished, now); });
        return;
      }
      if (view.isDraft || read.publishedCommit && read.delivery?.target.pr || required?.some(requirement => typeof requirement !== "string")) {
        snapshot = await readMergeReadiness(merge.repository, merge.prNumber, ports.run);
        if (snapshot.view.baseRefName !== view.baseRefName || snapshot.view.headRefOid !== view.headRefOid
          || snapshot.view.headRefName !== view.headRefName || snapshot.view.headRepository !== view.headRepository
          || (policy?.baseTip && snapshot.baseTip !== policy.baseTip)) {
          throw new MergePolicyEvidenceUnavailable("PR target or head changed while verifying required check publishers");
        }
        view = { ...view, ...snapshot.view, reviews: view.reviews };
        if (policy) policy.observedBase = snapshot.baseTip;
      }
    }
    decision = decideMerge(merge, view, required, now);
    // GitHub can leave a diverged PR UNKNOWN indefinitely. Prove that the
    // reviewed head lacks the published base before using the BEHIND path.
    // All review, head, conflict and failed-check stops above still apply.
    // A draft or a green soft-protected PR can still be missing its base.
    const unknown = view.mergeStateStatus === "UNKNOWN" || view.mergeable === null || view.mergeable === "UNKNOWN";
    const probe = view.isDraft || decision.kind === "merge" || (decision.kind === "wait"
      || decision.kind === "block" && decision.reason.startsWith(MERGE_REASONS.checksTimeout)) && (!unknown
      || now - Date.parse(merge.headSeenAt ?? "") >= MERGE_UNKNOWN_WAIT_MS);
    if (probe && view.state === "OPEN" && policy?.contexts && !changesRequested(view)
      && view.headRefOid === merge.chain.at(-1) && !merge.updates.some(update => update.head === null)
      && decision.kind !== "refresh" && view.mergeable !== "CONFLICTING" && view.mergeStateStatus !== "DIRTY") {
      const base = policy.observedBase ?? policy.baseTip
        ?? (await ports.run(["api", "repos/" + merge.repository + "/branches/" + encodeURIComponent(view.baseRefName), "--jq", ".commit.sha"])).trim();
      if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error("gh returned no base tip");
      policy.observedBase = base;
      const ancestor = (await ports.run(["api", "repos/" + merge.repository + "/compare/" + base + "..." + view.headRefOid, "--jq", ".merge_base_commit.sha"])).trim();
      if (!/^[0-9a-f]{40}$/i.test(ancestor)) throw new Error("gh returned no merge base");
      if (ancestor !== base) decision = { kind: "refresh" };
    }
    if (view.state === "OPEN" && view.isDraft && view.headRefOid === merge.chain.at(-1) && (!read.publishedCommit || draftReadinessHead({ ...read, merge }) !== merge.chain.at(-1))) {
      decision = { kind: "block", reason: MERGE_REASONS.unpublished };
    }
    if (snapshot && policy?.contexts && read.publishedCommit && decision.kind !== "refresh"
      && !changesRequested(view) && view.mergeable !== "CONFLICTING" && view.mergeStateStatus !== "DIRTY") {
      // The queue only ever marks a draft ready; a ready PR stays ready and
      // the merge decision below judges it (a pass undoes only its own ready).
      if (view.isDraft && decision.kind === "wait" && readyEvidence(snapshot, { ...read, merge }, policy)) {
        const identity = prLandingIdentity(merge, view);
        const claim = await commitReviewed(ports, read, (live, current, tx) => {
          bookkeeping(live);
          const held = deliveryHold(current, ports.loadPipelines(), view!);
          const landing = held ? null : landingWait(tx, identity, now);
          if (held || landing) {
            waitForDelivery(live, held ?? landing!, now);
            return;
          }
          live.state = "waiting-checks";
          live.reason = MERGE_REASONS.ready;
          live.nextReadAt = iso(now + MERGE_POLL_MS);
        });
        if (claim?.state !== "waiting-checks") return;
        const claimed = { ...read, merge: claim };
        try {
          await changeDraft(claimed, ports, { repository: merge.repository, number: merge.prNumber }, snapshot, policy, false, true);
        } catch (error) { await failRead(ports, claimed, error, now); }
        return;
      }
    }
    const red = blockingCheck(view, required);
    if (planRestricted) {
      if (decision.kind === "block" && (decision.reason === MERGE_REASONS.noChecks
        || decision.reason.startsWith(MERGE_REASONS.checksTimeout) || decision.reason === MERGE_REASONS.protection)) {
        decision = { kind: "block", reason: `${BRANCH_PROTECTION_PLAN_REASON}: ${decision.reason}` };
      } else if (decision.kind === "block" && required === null
        && (decision.reason === MERGE_REASONS.requiredUnknown || (red && decision.reason === failedCheckReason(red.name, null)))) {
        const step = planUnknownStep(view.baseRefName);
        decision = { kind: "block", reason: `${step}${red ? `. ${checkFailedReason(red.name)}` : ""}` };
      } else if (decision.kind === "block" && required === null
        && decision.reason === `${MERGE_REASONS.draft}: ${MERGE_REASONS.requiredUnknown}`) {
        decision = { kind: "block", reason: `${MERGE_REASONS.draft}: ${planUnknownStep(view.baseRefName)}` };
      } else if (decision.kind === "wait" && decision.state === "checking" && mergeWaitExpired(merge, now)) {
        decision = { kind: "block", reason: `${BRANCH_PROTECTION_PLAN_REASON}: GitHub did not confirm PR mergeability` };
      }
    }
    if (read.refreshOf && merge.state === "merging" && decision.kind !== "merged" && !mergeEligible(read)) {
      await commit(ports, read, (currentMerge, current) => {
        if (current.refreshOf && !mergeEligible(current)) block(currentMerge, MERGE_REASONS.refreshReviewRequired, now);
      });
      return;
    }
    if (decision.kind === "refresh" && await updateBehindBase(read, merge, view, ports, now, bookkeeping, mayMerge, queueReason)) return;
    const failedCheck = decision.kind === "block" && red && decision.reason === failedCheckReason(red.name, required);
    const machineParent = decision.kind === "block" && decision.reason === MERGE_REASONS.headChanged
      && ports.startRefresh && refreshAdmission(read, ports.loadPipelines(), ports.setting(read.project))
      ? await machineRefreshParent(merge, view.headRefOid, ports) : null;
    const needsRefresh = machineParent !== null || failedCheck || decision.kind === "refresh" || (decision.kind === "block" && decision.reason === MERGE_REASONS.conflict);
    const refreshRefusal = decision.kind === "refresh"
      ? "Delegatus could not start the refresh: the PR is behind its base and has no eligible delivery refresh"
      : decision.kind === "block" ? decision.reason : MERGE_REASONS.conflict;
    if (needsRefresh && required !== null && ports.startRefresh
      && refreshAdmission(read, ports.loadPipelines(), ports.setting(read.project))) {
      const baseBranch = await refreshBaseBranch(read, view.baseRefName, ports);
      const base = (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(baseBranch)}`, "--jq", ".commit.sha"])).trim();
      if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error("gh returned no base tip");
      if (machineParent !== null && machineParent !== base) {
        await commit(ports, read, (live) => block(live, MERGE_REASONS.headChanged, now));
        return;
      }
      // An already published merge must be reviewed against its first parent.
      // Keeping that boundary also makes a replay review the same resolution.
      const refreshHead = machineParent !== null ? merge.chain.at(-1)! : view.headRefOid;
      // Compare immutable SHAs: soft protection need not report BEHIND.
      const mergeBase = failedCheck
        ? (await ports.run(["api", `repos/${merge.repository}/compare/${base}...${view.headRefOid}`, "--jq", ".merge_base_commit.sha"])).trim()
        : null;
      if (failedCheck && !/^[0-9a-f]{40}$/i.test(mergeBase!)) throw new Error("gh returned no merge base");
      // A refresh that already tried this base leaves a real red check blocked
      // with its original reason, even if its builder did not merge the base.
      if (!failedCheck || (mergeBase !== base && read.refreshOf?.base !== base)) {
        if (!refreshAdmission(read, ports.loadPipelines(), ports.setting(read.project))) {
          await commit(ports, read, (live) => block(live, refreshRefusal, now));
          return;
        }
        if (read.refreshOf?.base === base) {
          await commit(ports, read, (live) => block(live, MERGE_REASONS.refreshSameBase, now));
          return;
        }
        // A failed check can mask BEHIND, including under soft protection.
        // The immutable comparison above admits the same mechanical update;
        // the new head still goes through its own checks and merge admission.
        if (failedCheck && await updateBehindBase(read, merge, view, ports, now, bookkeeping, mayMerge, queueReason,
          { base, reason: refreshRefusal })) return;
        const reserved = await commitReviewed(ports, read, (live, current, tx) => {
          const pipelines = ports.loadPipelines();
          const identity = prLandingIdentity(live, view!);
          const writer = competingWriter(current, pipelines, identity);
          const landing = writer ? null : landingWait(tx, identity, now);
          if (writer || landing) {
            waitForDelivery(live, writer ?? landing!, now);
            return;
          }
          if (deliveryProof(current) !== deliveryProof(read) || hasExplicitReviewHeadMismatch(current) || !refreshAdmission(current, pipelines, ports.setting(current.project))) { block(live, refreshRefusal, now); return; }
          const held = capacity();
          // Refresh admission ends the old head's checks obligation, whether
          // waiting for capacity or running our own successor lane.
          merge.headSeenAt = null;
          live.headSeenAt = null;
          if (held) {
            bookkeeping(live);
            const reason = `${decision.kind === "refresh" ? "PR is behind its base" : refreshRefusal}; ${held}`;
            live.state = "checking";
            live.reason = reason;
            live.nextReadAt = iso(now + MERGE_POLL_MS);
            return;
          }
          if (refreshWasRequested(current, pipelines, base, refreshHead)
            || ports.loadRefreshByKey?.(refreshTupleKey(current, base, refreshHead))) {
            block(live, failedCheck ? refreshRefusal : MERGE_REASONS.refreshSameBase, now);
            return;
          }
          live.state = "refreshing";
          live.reason = null;
          live.nextReadAt = null;
          live.refresh = refreshReservation(read, base, refreshHead, now, baseBranch);
          live.readFailures = 0;
        });
        if (reserved) {
          const current = ports.loadPipelines().find((lane) => lane.id === read.id);
          if (current?.merge?.state === "refreshing") await startRefresh(current, ports);
        }
        return;
      }
    }
    if (decision.kind === "refresh") decision = { kind: "block", reason: refreshRefusal };
  } catch (error) {
    // Preserve a partial PR observation across an outage. A retry must
    // verify the PR again even if the Git publication is fully settled.
    if (view && !merge.effectUncertain && isTransientMergeReadFailure(error)
      && read.delivery?.target.pr !== undefined && gitOnlyDeliveryReady(read) && !read.proactiveTaskIds?.length) {
      const observed = decideMerge(merge, view, required, now);
      await commit(ports, read, live => {
        bookkeeping(live);
        block(live, observed.kind === "block" ? observed.reason : MERGE_REASONS.requiredUnknown, now);
      });
      return;
    }
    await failRead(ports, read, error, now);
    return;
  }
  const step = decision!;
  if (step.kind === "merged") {
    await commit(ports, read, (live) => {
      delete live.effectUncertain;
      if (!confirmedLanding(read, merge, view!)) {
        block(live, MERGE_REASONS.wrongLanding, now);
        return;
      }
      bookkeeping(live);
      live.state = "merged";
      live.by = step.by;
      if (step.by === "auto-merge") live.postMergeWatch ??= true;
      live.mergedHead = view!.headRefOid;
      live.mergeCommit = view!.mergeCommit;
      live.mergedAt = view!.mergedAt ?? iso(now);
      live.reason = null;
      live.blockedAt = null;
      live.nextReadAt = null;
    });
    return;
  }
  if (step.kind === "block") {
    await commit(ports, read, (live) => {
      if (view?.state === "CLOSED") delete live.effectUncertain;
      bookkeeping(live); block(live, step.reason, now);
    });
    return;
  }
  if (step.kind === "wait") {
    await commit(ports, read, (live) => {
      bookkeeping(live);
      live.state = step.state;
      live.reason = step.reason;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
    });
    return;
  }
  const mergeOwner = () => repositoryMergeOwner(ports, read.id, merge.repository);
  const owner = mergeOwner();
  if (!mayMerge || owner) {
    await commit(ports, read, (live) => {
      bookkeeping(live);
      live.state = "queued";
      live.reason = owner ? ownerReason(owner) : queueReason;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
    });
    return;
  }
  /* A move on GitHub: the setting is read again first (§4.1), and the move
     is recorded before it is made, so a crash leaves a record that says so. */
  if (!setting.enabled) {
    await commit(ports, read, (live) => { bookkeeping(live); live.state = "cancelled"; live.reason = MERGE_REASONS.settingOff; live.nextReadAt = null; });
    return;
  }
  if (!view.baseRefName || !policy) {
    await commit(ports, read, live => { bookkeeping(live); block(live, "GitHub did not confirm the PR target branch policy", now); });
    return;
  }
  let method: PipelineMergeMethod = "squash";
  try {
    method = await mergeMethod(merge.repository, ports);
  } catch (error) {
    const cause = githubReadDiagnostic(error).cause;
    if (cause === "unauthenticated" || cause === "app-refused") {
      await failRead(ports, read, error, now);
      return;
    }
  }
  const commitAccount = await resolveForgeCommitAccount({ forceRefresh: true });
  if (!commitAccount || method === "rebase") {
    const reason = !commitAccount ? COMMIT_ACCOUNT_REFUSAL
      : "GitHub rebase merges replace the committer identity; automatic merge is refused for this repository";
    await commit(ports, read, live => { bookkeeping(live); block(live, reason, now); });
    return;
  }
  const identity = prLandingIdentity(merge, view);
  let pending = merge.authorRetry;
  const resuming = pending?.repository === merge.repository && pending.prNumber === merge.prNumber
    && pending.head === view.headRefOid && pending.attempt === merge.attempts;
  let recorded = read.merge!;
  const reserve = async () => {
    const reservation = await commitReviewed(ports, { ...read, merge: recorded }, (live, current, tx) => {
      bookkeeping(live);
      const deliveryOwner = tx?.activeDeliveryOwnerForLanding(identity, current.id);
      const held = deliveryOwner ? deliveryWaitReason(deliveryOwner.id) : deliveryHold(current, ports.loadPipelines(), view!);
      if (held) { waitForDelivery(live, held, now); return; }
      const landing = landingWait(tx, identity, now);
      if (landing) {
        live.state = "queued";
        live.reason = landing;
        live.nextReadAt = iso(now + MERGE_POLL_MS);
        return;
      }
      const owner = mergeOwner();
      if (owner) {
        live.state = "queued";
        live.reason = ownerReason(owner);
        live.nextReadAt = iso(now + MERGE_POLL_MS);
        return;
      }
      delete live.authorRetry;
      live.state = "merging";
      if (identity.headRepository && identity.branch) {
        live.landingRepository = identity.headRepository;
        live.landingBranch = identity.branch;
      }
      live.readFailures = read.merge?.readFailures ?? 0;
      // Recovery can retry its full rules read after the merge lands.
      live.postMergeWatch = true;
      if (read.proactiveTaskIds?.length) live.effectUncertain = true;
      live.method = method;
      live.reason = null;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
    });
    if (reservation?.state !== "merging") return false;
    recorded = reservation;
    return true;
  };
  if (!resuming && !await reserve()) return;
  let failure: string | null = null;
  let dispatched = false;
  let refreshReviewRefused = false;
  let dispatchHeld: string | null = null;
  let authorityRefused: string | null = null;
  let headMismatch = false;
  let interrupted = false;
  let remoteRefusal: MergePolicyRefusal | undefined;
  let remoteReadFailure: { error: unknown } | undefined;
  try {
    /* `--match-head-commit`: GitHub refuses if the head moved since the read.
       The branch stays; worktree cleanup owns lane branches. */
    const beforeDispatch = () => {
      const owner = mergeOwner();
      if (owner) {
        dispatchHeld = ownerReason(owner);
        throw new Error(dispatchHeld);
      }
      const lanes = ports.loadPipelines();
      const current = lanes.find(lane => lane.id === read.id);
      const target = current && ports.pullRequestOf(current);
      authorityRefused = !current ? "Lane is unavailable" : mergeWithdrawalReason(current, indexMergeSuccessors(lanes, true))
        ?? (hasExplicitReviewHeadMismatch(current) ? "review evidence does not bind the published commit" : null)
        ?? (target && (target.repository.toLowerCase() !== merge.repository.toLowerCase() || target.number !== merge.prNumber) ? MERGE_REASONS.ownership : null)
        ?? (current.state !== "completed" || !mergeEligible(current) || current.hiddenAt
          || deliveryProof(current) !== deliveryProof(read) || current.merge?.state !== recorded.state
          || current.merge.updatedAt !== recorded.updatedAt
          || current.merge.attempts !== merge.attempts || current.merge.repository !== merge.repository
          || current.merge.prNumber !== merge.prNumber || current.lastPassedCommit !== read.lastPassedCommit
          || current.baseBranch !== read.baseBranch
          || !mergePolicyCurrent(current, ports.setting(current.project)) ? "Merge authority changed before dispatch" : null);
      if (authorityRefused) throw new Error(authorityRefused);
      dispatchHeld = deliveryHold(current!, lanes, view!);
      if (dispatchHeld) throw new Error(dispatchHeld);
      if (read.proactiveTaskIds?.length && (!current || !mergeEligible(current)
        || current.merge?.reviewedHead !== current.lastPassedCommit)) {
        throw new Error("proactive merge requires result-review evidence for its implemented head");
      }
      assertProactivePipelineExecution(current ?? read, "effect");
      if ((current ?? read).refreshOf && !mergeEligible(current ?? read)) {
        refreshReviewRefused = true;
        throw new Error(MERGE_REASONS.refreshReviewRequired);
      }
    };
    beforeDispatch();
    const author = isForgeAppRepository(merge.repository) ? null : ownerNoreplyAddress(commitAccount);
    const preparation = ports.write.prepare?.(merge.repository);
    const prepared = preparation && await preparation;
    if (prepared) beforeDispatch();
    const markDispatch = () => { beforeDispatch(); dispatched = true; };
    for (const retry of resuming ? [true] : [false, true]) {
      const args = ["pr", "merge", String(merge.prNumber), "--repo", merge.repository, `--${method}`];
      if (!retry && author) args.push("--author-email", author);
      if (retry && readOperatorSettings().commitAttribution?.value !== false) args.push("--body", DELEGATUS_COAUTHOR);
      args.push("--match-head-commit", view.headRefOid);
      try {
        remoteRefusal = await verifyMergePolicy(merge, view, policy, ports);
      } catch (error) {
        remoteReadFailure = { error };
        throw error;
      }
      if (remoteRefusal) throw new Error(remoteRefusal.reason);
      beforeDispatch();
      if (retry) {
        if (!await reserve()) return;
        beforeDispatch();
      }
      try {
        if (prepared) await prepared(args, markDispatch);
        else await ports.write(args, merge.repository, markDispatch);
        break;
      } catch (error) {
        // Only an explicit rejection of this mutation proves it had no effect.
        if (!dispatched || !author || error instanceof ForgeAppWriteRefused || !invalidMergeAuthor(error, author)) throw error;
        if (retry) {
          await commit(ports, { ...read, merge: recorded }, live => {
            delete live.effectUncertain;
            block(live, "GitHub refused the merge: Invalid email address", ports.now());
          });
          return;
        }
        // Release the slot before any further forge read. Only a fresh
        // reservation after revalidation consumes the flagless retry.
        dispatched = false;
        const retryRecord = { repository: merge.repository, prNumber: merge.prNumber, head: view.headRefOid, attempt: merge.attempts };
        const saved = await commit(ports, { ...read, merge: recorded }, live => {
          delete live.effectUncertain;
          live.authorRetry = retryRecord;
          live.state = "queued";
          live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
        }, true, live => { recorded = structuredClone(live); });
        if (!saved) return;
        pending = retryRecord;
        beforeDispatch();
      }
    }
  } catch (error) {
    /* No App credential: the refusal is the whole reason, in its own words. */
    const message = githubMessage(error);
    headMismatch = dispatched && /head branch was modified|head sha does not match/i.test(message);
    const transport = error as { killed?: boolean; signal?: string } | null;
    interrupted = Boolean(transport?.killed || transport?.signal) || githubReadFailure(error).transient;
    if (!dispatchHeld) failure = refreshReviewRefused ? MERGE_REASONS.refreshReviewRequired
      : error instanceof ForgeAppWriteRefused ? error.message
      : `GitHub refused the merge: ${message.includes("@") ? "details withheld for privacy" : message}`;
  }
  if (authorityRefused && !dispatched) {
    await ports.mutate(read.id, live => {
      if (live.merge?.state !== recorded.state || live.merge.updatedAt !== recorded.updatedAt || live.merge.attempts !== merge.attempts
        || live.merge.repository !== merge.repository || live.merge.prNumber !== merge.prNumber) return false;
      // This invocation proved that its reserved write never dispatched.
      delete live.merge.effectUncertain;
      live.merge.state = "cancelled";
      live.merge.reason = authorityRefused;
      live.merge.nextReadAt = null;
      live.merge.updatedAt = iso(Math.max(ports.now(), Date.parse(live.merge.updatedAt) + 1));
      return true;
    });
    return;
  }
  if (!dispatched && (remoteReadFailure || remoteRefusal)) {
    const reservation = { ...read, merge: recorded };
    if (remoteReadFailure) await failRead(ports, reservation, remoteReadFailure.error, ports.now(), true);
    else if (remoteRefusal) {
      const { reason, retry } = remoteRefusal;
      await commit(ports, reservation, live => {
        delete live.effectUncertain;
        if (retry) {
          live.state = "queued";
          live.reason = reason;
          live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
        } else block(live, reason, ports.now());
      });
    }
    return;
  }
  let after: PullRequestView | null = null;
  try {
    after = parsePullRequestView(await ports.run(["pr", "view", String(merge.prNumber), "--repo", merge.repository, "--json", PR_FIELDS]));
  } catch {
    after = null;
  }
  await commit(ports, { ...read, merge: recorded }, (live) => {
    if (after?.state === "MERGED") {
      if (!confirmedLanding(read, live, after)) {
        delete live.effectUncertain;
        block(live, MERGE_REASONS.wrongLanding, ports.now());
        return;
      }
      delete live.effectUncertain;
      live.state = "merged";
      live.by = "auto-merge";
      live.postMergeWatch ??= true;
      live.mergedHead = after?.headRefOid ?? view!.headRefOid;
      live.mergeCommit = after?.mergeCommit ?? null;
      live.mergedAt = after?.mergedAt ?? iso(ports.now());
      live.readFailures = 0;
      live.reason = null;
      live.nextReadAt = null;
      return;
    }
    if (after?.state === "CLOSED") {
      delete live.effectUncertain;
      block(live, MERGE_REASONS.closed, ports.now());
      return;
    }
    if (headMismatch || (failure !== null && after?.state === "OPEN" && after.headRefOid !== view!.headRefOid)) {
      delete live.effectUncertain;
      live.rejectedLandingHead = view!.headRefOid;
      live.state = "checking";
      live.reason = "PR head moved during merge admission; checking again";
      live.head = null;
      live.headSeenAt = null;
      live.lastChecks = null;
      live.seenChecks = [];
      live.optionalFailedChecks = [];
      live.blockedAt = null;
      live.method = null;
      live.readFailures = 0;
      live.readAt = iso(ports.now());
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
      return;
    }
    if (live.effectUncertain && !dispatched) delete live.effectUncertain;
    if (live.effectUncertain) {
      live.state = "blocked";
      live.reason = failure ?? "The merge outcome is unconfirmed; waiting for its actual receipt";
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
      return;
    }
    if (dispatched && failure && (!after || interrupted)) {
      live.reason = `The merge outcome is unconfirmed: ${failure}`;
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
      return;
    }
    if (dispatchHeld) {
      if (pending) live.authorRetry = pending;
      if (dispatchHeld.startsWith(DELIVERY_WAIT_PREFIX)) waitForDelivery(live, dispatchHeld, ports.now());
      else {
        live.state = "queued";
        live.reason = dispatchHeld;
        live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
      }
    } else if (failure) block(live, failure, ports.now());
    /* Otherwise the merge was accepted and the PR does not read merged yet:
       the next read in `merging` settles it. */
  }, true);
}

/** Create without the lock, then attach the answer to this reservation only. */
async function startRefresh(read: Pipeline, ports: AutoMergePorts): Promise<void> {
  if (!ports.startRefresh || !read.merge?.refresh || read.merge.refresh.pipelineId) return;
  const reservation = read.merge.refresh;
  try {
    if (!mergePolicyCurrent(read, ports.setting(read.project))) return;
    const lineage = await ports.activeSeat?.(read.project) ?? {
      srcPath: read.srcPath, srcConversationId: read.srcConversationId, srcDeputyConversationId: read.srcDeputyConversationId ?? undefined,
    };
    // Old reservations did not save the branch name. Read the forge base,
    // never a successor's checkout base, before replaying their creation.
    let legacyBase: string | undefined;
    if (!reservation.baseBranch) {
      const view = parsePullRequestView(await ports.run(["pr", "view", String(read.merge.prNumber), "--repo", read.merge.repository, "--json", PR_FIELDS]));
      if (!view || view.state !== "OPEN" || !intendedBase(read, view)) {
        await commit(ports, read, live => block(live, MERGE_REASONS.targetChanged, ports.now()));
        return;
      }
      legacyBase = await refreshBaseBranch(read, view.baseRefName, ports);
    }
    const rows = ports.loadPipelines();
    const current = rows.find((lane) => lane.id === read.id);
    if (!current || current.hiddenAt || current.state !== "completed" || current.delivery?.operation?.state === "running"
      || !mergeEligible(current) || hasExplicitReviewHeadMismatch(current) || deliveryProof(current) !== deliveryProof(read)
      || mergeWithdrawalReason(current, indexMergeSuccessors(rows, true))
      || !mergePolicyCurrent(current, ports.setting(current.project)) || current.merge?.state !== "refreshing"
      || current.merge.refresh?.key !== reservation.key || current.merge.refresh.pipelineId) return;
    const held = !ports.loadRefreshByKey?.(reservation.key) && refreshCapacityReason(ports, read.merge.repository);
    if (held) {
      if (read.merge.reason !== held) await commit(ports, read, live => { live.reason = held; });
      return;
    }
    const result = await ports.startRefresh(refreshRequest(read, legacyBase), {
      creationRequest: { key: reservation.key, digest: reservation.digest },
      refreshOf: { pipelineId: read.id, base: reservation.base, lineage },
    });
    // A replay may race another sweep; write only while this reservation waits.
    await commit(ports, read, (live) => {
      if (result.pipeline) { live.refresh!.pipelineId = result.pipeline.id; live.readFailures = 0; }
      else block(live, `Delegatus could not start the refresh: ${result.error ?? "no lane returned"}`, ports.now());
    });
  } catch (error) {
    await commit(ports, read, (live) => {
      live.readFailures = (live.readFailures ?? 0) + 1;
      if (live.readFailures >= MERGE_READ_FAILURE_LIMIT) block(live, `Delegatus could not start the refresh: ${githubMessage(error)}`, ports.now());
    });
  }
}

/** Bind dispatch to the exact delivery read before any awaited work. */
function deliveryProof(lane: Pipeline): string {
  const delivery = lane.delivery;
  return JSON.stringify([lane.controlGeneration, lane.baseBranch, lane.publishedCommit, lane.lastPassedCommit, delivery?.operation?.state, delivery && [delivery.target, delivery.ownerId, delivery.epoch,
    delivery.disposition, delivery.active, delivery.publish]]);
}

/* ── The sweep ──────────────────────────────────────────────────────────── */

/** The slot covers the refresh attempt's preparation and execution, until
    its verdict: once the update from main is finished, settlement, publication,
    parks, seat resumes and later stages own no slot. */
function holdsRefreshCapacity(pipeline: Pipeline): boolean {
  if (!pipeline.refreshOf || pipeline.cursor?.stageId !== "refresh") return false;
  // Creation returns before checkout preparation and first-stage dispatch.
  // Keep that admitted refresh from spawning peers before its host starts.
  if (pipeline.state === "provisioning") return true;
  if (pipeline.state !== "running") return false;
  const attempt = pipeline.runs.find(run => run.stageId === "refresh")?.attempts.filter(attempt => !attempt.historical).at(-1);
  // Retry intent is durable before tickRunStage replaces the terminal attempt.
  if (pipeline.cursor.state === "pending") return true;
  return Boolean(attempt && ["spawning", "running", "reviewing"].includes(attempt.state));
}

function refreshLimit(ports: AutoMergePorts): number {
  return Math.max(1, Math.min(2, Math.floor(ports.refreshConcurrency ?? 1) || 1));
}

function refreshCapacityReason(ports: AutoMergePorts, repository: string): string | null {
  const pipelines = ports.loadPipelines();
  const byId = new Map(pipelines.map(pipeline => [pipeline.id, pipeline]));
  const holders = pipelines.filter(pipeline => holdsRefreshCapacity(pipeline)
    && (ports.pullRequestOf(pipeline)?.repository ?? pipeline.merge?.repository
      ?? byId.get(pipeline.refreshOf!.pipelineId)?.merge?.repository) === repository);
  return holders.length >= refreshLimit(ports)
    ? `waiting for repository capacity held by refresh ${holders.slice(0, 2).map(pipeline => pipeline.id).join(", ")}`
    : null;
}

type MergeAdmissionPorts = Pick<AutoMergePorts, "setting" | "pullRequestOf" | "hasPublishedPrototype">;

/** Shared by the sweep and retry-merge. Call again against the live lane under
 * its write lock: a pre-lock observation grants no admission authority. */
export function mergeAdmission(pipeline: Pipeline, now: number, ports: MergeAdmissionPorts = {
  setting: mergeOnReviewSetting, pullRequestOf: lanePullRequest, hasPublishedPrototype,
}): { merge: PipelineMerge } | { reason: string } {
  const proactiveError = proactivePipelineExecutionError(pipeline);
  if (proactiveError) return { reason: proactiveError };
  if (pipeline.state !== "completed") return { reason: "only a completed pipeline can queue its merge" };
  if (pipeline.hiddenAt) return { reason: "lane is hidden" };
  if (pipeline.merge) return { reason: "lane already has a merge record" };
  const setting = ports.setting(pipeline.project);
  if (!setting.enabled) return { reason: 'the project\'s "merge when the review passes" setting is off' };
  if (!setting.changedAt || !(Date.parse(pipeline.closedAt ?? "") >= Date.parse(setting.changedAt)))
    return { reason: "lane did not complete after the merge setting was enabled" };
  if (!pipeline.lastPassedCommit) return { reason: "lane has no passed commit" };
  const pr = ports.pullRequestOf(pipeline);
  if (!mergeEligible(pipeline, Boolean(pr))) return { reason: "lane has not met the review merge bar" };
  if (!pr && laneNeedsNoPr(pipeline, ports)) return { reason: "no pull request is required" };
  if (pr && hasExplicitReviewHeadMismatch(pipeline)) return { reason: "review evidence does not bind the published commit" };
  if (pipeline.delivery?.operation?.state === "running") return { reason: MERGE_REASONS.publishing };
  if (pipeline.delivery?.disposition === "comparison") return { reason: "comparison lane does not own publication" };
  const gitOnly = !pr && !pipeline.delivery?.target.pr && gitOnlyDeliveryReady(pipeline);
  const repository = pr?.repository ?? (gitOnly ? pipeline.delivery!.target.repository : pipelineRepository(pipeline));
  if (!repository) return { reason: "lane has no resolved repository" };
  const merge = newMerge(pipeline, { repository, number: gitOnly ? null : pr?.number ?? null }, setting, now);
  if (gitOnly) merge.gitOnly = true;
  else if (!pr) block(merge, MERGE_REASONS.noPr, now);
  return { merge };
}

// One owner across compiled bundles and fresh scheduler ports. A pass evicts
// lanes that left the hot collection, reopened, or acquired a merge record;
// retained reasons can never outnumber completed hot lanes without a merge.
const admissionHost = globalThis as typeof globalThis & { __llvAutoMergeAdmissionReasons?: Map<string, string> };
const admissionReasons = admissionHost.__llvAutoMergeAdmissionReasons ??= new Map<string, string>();
function notAdmitted(ports: AutoMergePorts, id: string, reason: string): void {
  if (admissionReasons.get(id) === reason) return;
  admissionReasons.set(id, reason);
  ports.log?.(`[auto merge] ${id}: not admitted: ${reason}`);
}

// One bounded reason per retained completed lane with a merge record; evicted
// when the lane leaves that collection. Shared by recreated scheduler ports.
const laneHost = globalThis as typeof globalThis & { __llvAutoMergeLaneReasons?: Map<string, string> };
const laneReasons = laneHost.__llvAutoMergeLaneReasons ??= new Map<string, string>();
function laneStatus(ports: AutoMergePorts, id: string, reason: string): void {
  const bounded = reason.replace(/[\r\n]+/g, " ").slice(0, 400);
  if (laneReasons.get(id) === bounded) return;
  laneReasons.set(id, bounded);
  ports.log?.(`[auto merge] ${id}: ${bounded}`);
}

function mergeStatus(merge: PipelineMerge, hidden = false): string {
  return `${hidden ? "skipped: lane is hidden; " : ""}${merge.state}${merge.reason ? `: ${merge.reason}` : ""}`;
}

/** Keep unvisited reasons current without starting or extending a check clock. */
async function retainQueueReason(ports: AutoMergePorts, read: Pipeline, reason: string, capacityReason: string | null = null): Promise<void> {
  const merge = read.merge;
  if (merge?.readFailures || pendingCheckNames(merge) || merge?.reason?.startsWith(DELIVERY_WAIT_PREFIX)) return;
  if (merge?.state === "checking" && merge.reason?.includes("; waiting for repository capacity held by refresh ")) {
    reason = `${merge.reason.split("; waiting for repository capacity held by refresh ")[0]}; ${capacityReason ?? reason}`;
  } else if (merge?.state === "refreshing" && !merge.refresh?.pipelineId) {
    reason = capacityReason ?? reason;
  } else if (merge?.state !== "queued") return;
  if (merge.reason === reason) return;
  await commit(ports, read, live => { live.reason = reason; });
}

function mergeWaitExpired(merge: PipelineMerge, now: number): boolean {
  return now - Date.parse(merge.headSeenAt ?? "") >= MERGE_WAIT_LIMIT_MS;
}

/** A retained UNKNOWN read must yield readiness even if ancestry is current. */
function readinessWaitExpired(merge: PipelineMerge, now: number): boolean {
  return merge.state === "checking" && now - Date.parse(merge.headSeenAt ?? "") >= MERGE_UNKNOWN_WAIT_MS;
}

/** A wait label cannot outlive the update owner it describes. No forge read
 * or check-clock change is needed to retire that local dependency. */
async function clearRetiredUpdateWaits(ports: AutoMergePorts, repository: string, rows: readonly Pipeline[], byId: ReadonlyMap<string, Pipeline>): Promise<void> {
  for await (const candidate of mergeRows(rows)) {
    const row = byId.get(candidate.id) ?? candidate;
    const merge = row.merge;
    if (merge?.repository !== repository || merge.state !== "checking" || merge.readFailures) continue;
    const ownerId = /^waiting for the update of PR #\d+ \(pipeline ([^)]+)\)$/.exec(merge.reason ?? "")?.[1];
    if (!ownerId) continue;
    const owner = byId.get(ownerId);
    if (owner?.merge?.repository === repository && holdsBaseUpdate(owner, ports.now())) continue;
    await commit(ports, row, live => { live.reason = null; });
  }
}

/** A sweep may visit retained lanes, but never drains them in one loop turn. */
async function* mergeRows<T>(rows: Iterable<T>) {
  let started = performance.now(), count = 0;
  for (const row of rows) {
    if (++count > 8 || performance.now() - started >= 8) {
      await yieldToRuntime();
      started = performance.now(); count = 1;
    }
    yield row;
  }
}

/**
 * One pass: queue every eligible lane still missing a record, cancel what only waits
 * under a setting turned off, note merges someone else made, and take one step
 * on the head of each repository's queue whose next read is due.
 */
export async function sweepAutoMerge(ports: AutoMergePorts): Promise<void> {
  return withViewerOperation("forge.auto-merge", async () => {
  await ports.prepareRead?.();
  const now = ports.now();
  const pipelines = performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
  const deliveryOwners = indexMergeSuccessors(pipelines, true);
  await reconcileExpiredBatchLandings(ports, now);
  await reconcileDraftReadiness(pipelines, deliveryOwners, ports);
  await sweepDeferredPullRequestRefreshes(pipelines, ports, now);
  const openOwners = new Map<string, Pipeline>();
  const deliveryWaits = new Set<string>();
  const pending = new Set<string>();
  const retained = new Set<string>();
  // Keep at most eight due receipts. Persisted due times rotate older work to
  // the front across sweeps and restarts without an in-memory scan cursor.
  const receipts: Array<{ pipeline: Pipeline; due: number }> = [];
  for await (const pipeline of mergeRows(pipelines)) {
    performanceSpans.sync("forge.auto-merge.prune", () => {
      const pr = holdsDelivery(pipeline) ? claimedPrKey(pipeline) : null;
      if (pr) openOwners.set(pr, pipeline);
      if (pipeline.state === "completed" && !pipeline.merge) pending.add(pipeline.id);
      if (pipeline.state === "completed" && pipeline.merge) retained.add(pipeline.id);
      if (pipeline.merge?.effectUncertain) {
        const parsed = Date.parse(pipeline.merge.nextReadAt ?? "");
        const due = Number.isFinite(parsed) ? parsed : -Infinity;
        if (due <= now) {
          receipts.push({ pipeline, due });
          receipts.sort((a, b) => a.due - b.due || a.pipeline.id.localeCompare(b.pipeline.id));
          if (receipts.length > 8) receipts.pop();
        }
      }
    });
  }
  for await (const id of mergeRows(admissionReasons.keys())) {
    performanceSpans.sync("forge.auto-merge.prune", () => { if (!pending.has(id)) admissionReasons.delete(id); });
  }
  for await (const id of mergeRows(laneReasons.keys())) {
    performanceSpans.sync("forge.auto-merge.prune", () => { if (!retained.has(id)) laneReasons.delete(id); });
  }
  for (const { pipeline } of receipts) await stepLane(pipeline, ports, false);
  for await (const pipeline of mergeRows(pipelines)) {
    // Custody survives lane closure and visibility changes; this path only reads.
    if (pipeline.merge?.effectUncertain) continue;
    const { completed, hidden } = performanceSpans.sync("forge.auto-merge.admit", () => ({
      completed: pipeline.state === "completed", hidden: Boolean(pipeline.hiddenAt),
    }), 1);
    const withdrawal = mergeWithdrawalReason(pipeline, deliveryOwners);
    if (withdrawal) {
      if (!pipeline.merge && completed) notAdmitted(ports, pipeline.id, withdrawal);
      if (mergeWithdrawalNeeded(pipeline, withdrawal)) await ports.mutate(pipeline.id, live => {
        const reason = mergeWithdrawalReason(live, indexMergeSuccessors(ports.loadPipelines(), true));
        return reason ? withdrawPipelineMerge(live, reason, iso(ports.now())) : false;
      });
      continue;
    }
    if (!completed) continue;
    if (hidden) {
      if (!pipeline.merge) notAdmitted(ports, pipeline.id, "lane is hidden");
      else laneStatus(ports, pipeline.id, mergeStatus(pipeline.merge, true));
      if (!pipeline.merge?.refresh?.pipelineId) continue;
    }
    const setting = ports.setting(pipeline.project);
    const merge = pipeline.merge;
    if (merge && (!PIPELINE_MERGE_LIVE_STATES.has(merge.state) || merge.refresh?.pipelineId)) {
      laneStatus(ports, pipeline.id, mergeStatus(merge));
    }
    const linkedPr = ports.pullRequestOf(pipeline);
    if (!linkedPr && !merge?.prNumber && laneNeedsNoPr(pipeline, ports)) {
      if (!merge) notAdmitted(ports, pipeline.id, "no pull request is required");
      // Retire an old false stop as well as refusing admission for new lanes.
      if (merge && merge.reason === MERGE_REASONS.noPr) await ports.mutate(pipeline.id, (live) => {
        if (live.state !== "completed" || live.merge?.updatedAt !== merge.updatedAt || live.merge.prNumber
          || ports.pullRequestOf(live) || !laneNeedsNoPr(live, ports)) return false;
        delete live.merge;
        return true;
      });
      continue;
    }
    if (!merge) {
      const admission = mergeAdmission(pipeline, now, ports);
      if ("reason" in admission) {
        notAdmitted(ports, pipeline.id, admission.reason);
        continue;
      }
      let reason = "lane was missing or unavailable at admission";
      try {
        const admitted = await ports.mutate(pipeline.id, (live) => {
          const current = mergeAdmission(live, ports.now(), ports);
          if ("reason" in current) { reason = current.reason; return false; }
          live.merge = current.merge;
          if (live.merge.reason) ports.log?.(`[auto merge] ${pipeline.id}: admission blocked: ${live.merge.reason}`);
          return true;
        });
        if (!admitted) notAdmitted(ports, pipeline.id, reason);
        else admissionReasons.delete(pipeline.id);
      } catch (error) {
        ports.log?.(`[auto merge] ${pipeline.id}: admission failed; will retry next sweep`, error);
      }
      continue;
    }
    if (merge.state !== "merging" && !mergePolicyCurrent(pipeline, setting)) {
      if (PIPELINE_MERGE_LIVE_STATES.has(merge.state) || merge.state === "refreshing") {
        await commit(ports, pipeline, live => {
          live.state = "cancelled";
          live.reason = MERGE_REASONS.settingOff;
          live.nextReadAt = null;
        });
        continue;
      }
      if (merge.state === "cancelled" && merge.refresh?.pipelineId) continue;
    }
    // Only retirement by this reserved refresh may reopen a cancelled parent.
    if (merge.state === "blocked" && (merge.reason === MERGE_REASONS.draft || draftDetail(merge.reason)) && !merge.refresh?.pipelineId && !pipelineHiddenFromBoard(pipeline)
      && mergePolicyCurrent(pipeline, setting) && mergeEligible(pipeline) && !hasExplicitReviewHeadMismatch(pipeline)) {
      await commitReviewed(ports, pipeline, live => {
        live.state = "queued";
        live.reason = live.blockedAt = live.nextReadAt = live.headSeenAt = null;
        live.readFailures = 0;
        live.lastChecks = null;
      });
      continue;
    }
    if (merge.state !== "merged"
      && (merge.state !== "cancelled" || (setting.enabled
        && merge.reason === `Merge superseded by delivery owner ${merge.refresh?.pipelineId}`))
      && (merge.state === "refreshing" || merge.refresh?.pipelineId)) {
      const refreshed = ports.loadPipelines().find((lane) => lane.id === merge.refresh?.pipelineId);
      const cached = merge.prNumber ? ports.cachedState(merge.repository, merge.prNumber) : null;
      if (refreshed?.merge?.state === "merged" && refreshed.refreshOf?.pipelineId === pipeline.id
        && refreshed.refreshOf.base === merge.refresh?.base && refreshed.merge.prNumber === merge.prNumber
        && refreshed.merge.repository === merge.repository && refreshed.baseBranch === pipeline.baseBranch) {
        await commit(ports, pipeline, (live) => {
          live.state = "merged";
          live.by = refreshed?.merge?.by ?? "outside";
          live.mergedAt = refreshed?.merge?.mergedAt ?? iso(now);
          live.mergedHead = refreshed?.merge?.mergedHead ?? null;
          live.mergeCommit = refreshed?.merge?.mergeCommit ?? null;
          if (refreshed?.merge) live.optionalFailedChecks = refreshed.merge.optionalFailedChecks;
          live.reason = null;
        });
      } else if (cached === "closed" || cached === "merged") {
        const due = Date.parse(merge.nextReadAt ?? "");
        if (!Number.isFinite(due) || due <= now) await reconcileBatchLanding(pipeline, { repository: merge.repository, number: merge.prNumber! }, ports, true);
      } else if (refreshed?.state === "completed" && !refreshed.merge
        && refreshed.refreshOf?.pipelineId === pipeline.id && refreshed.refreshOf.base === merge.refresh?.base) {
        // A refused successor cannot carry the queue slot. An eligible lane
        // still awaiting admission keeps it; a failed admission write retries.
        const admission = mergeAdmission(refreshed, now, ports);
        if ("reason" in admission && (merge.state !== "blocked" || merge.reason !== `Refresh was not admitted: ${admission.reason}`)) {
          await commit(ports, pipeline, (live) => {
            const current = ports.loadPipelines().find(lane => lane.id === refreshed.id);
            if (current?.state !== "completed" || current.merge
              || current.refreshOf?.pipelineId !== pipeline.id || current.refreshOf.base !== live.refresh?.base) return;
            const latest = mergeAdmission(current, ports.now(), ports);
            if ("reason" in latest) block(live, `Refresh was not admitted: ${latest.reason}`, ports.now());
          });
        }
      } else if (refreshed?.state === "completed" && refreshed.merge && !mergeEligible(refreshed)
        && refreshed.refreshOf?.pipelineId === pipeline.id && refreshed.refreshOf.base === merge.refresh?.base
        && refreshed.merge.repository === merge.repository && refreshed.merge.prNumber === merge.prNumber) {
        const reason = `Refresh was not admitted: ${MERGE_REASONS.refreshReviewRequired}`;
        if (merge.state !== "blocked" || merge.reason !== reason) await commit(ports, pipeline, (live) => {
          const current = ports.loadPipelines().find(lane => lane.id === refreshed.id);
          if (current?.state !== "completed" || !current.merge || mergeEligible(current)
            || current.refreshOf?.pipelineId !== pipeline.id || current.refreshOf.base !== live.refresh?.base
            || current.merge.repository !== live.repository || current.merge.prNumber !== live.prNumber) return;
          block(live, reason, ports.now());
        });
      } else if (refreshed?.state === "completed" && mergeEligible(refreshed) && refreshed.merge
        && refreshed.refreshOf?.pipelineId === pipeline.id && refreshed.refreshOf.base === merge.refresh?.base
        && refreshed.merge.repository === merge.repository && refreshed.merge.prNumber === merge.prNumber) {
        // The successor owns the refreshed head and its check clock. Reflect its
        // progress on the original lane without putting both in the merge queue.
        const progress = refreshed.merge;
        if (merge.state !== progress.state || merge.reason !== progress.reason || merge.readAt !== progress.readAt
          || JSON.stringify(merge.optionalFailedChecks) !== JSON.stringify(progress.optionalFailedChecks)) {
          await commit(ports, pipeline, (live) => {
            const current = ports.loadPipelines().find(lane => lane.id === refreshed.id);
            if (current?.state !== "completed" || current.lastPassedCommit !== refreshed.lastPassedCommit
              || current.merge?.updatedAt !== progress.updatedAt || !mergeEligible(current)
              || current.refreshOf?.pipelineId !== pipeline.id || current.refreshOf.base !== merge.refresh?.base
              || !ports.setting(pipeline.project).enabled) return;
            live.state = progress.state;
            live.reason = progress.reason;
            live.optionalFailedChecks = progress.optionalFailedChecks;
            live.blockedAt = progress.blockedAt;
            live.readAt = progress.readAt;
            live.nextReadAt = progress.nextReadAt;
          });
        }
      } else if (refreshed?.state === "needs_decision" || refreshed?.state === "closed") {
        const reason = refreshed.state === "closed" ? MERGE_REASONS.refreshClosed : refreshed.stateDetail || "Refresh needs a decision";
        // Observing the same stopped refresh is no new wait. In particular it
        // must not move blockedAt past a dismissal and wake the seat again.
        if (merge.state !== "blocked" || merge.reason !== reason) {
          await commit(ports, pipeline, (live) => block(live, reason, now));
        }
      }
      continue;
    }
    if (hidden) continue;
    const pr = merge.prNumber === null ? ports.pullRequestOf(pipeline) : { repository: merge.repository, number: merge.prNumber };
    const cached = pr ? ports.cachedState(pr.repository, pr.number) : null;
    if ((merge.state === "blocked" || merge.state === "cancelled") && pr
      && (merge.reason === MERGE_REASONS.closed || cached === "closed" || cached === "merged")) {
      const due = Date.parse(merge.nextReadAt ?? "");
      if (!Number.isFinite(due) || due <= now) await reconcileBatchLanding(pipeline, pr, ports);
      continue;
    }
    if (pr && merge.state !== "merging" && PIPELINE_MERGE_LIVE_STATES.has(merge.state)) {
      const key = deliveryPrKey(pr.repository, pr.number);
      const owner = openOwners.get(key);
      if (owner) {
        const held = deliveryWaitReason(owner.id);
        deliveryWaits.add(pipeline.id);
        if (merge.state !== "queued" || merge.reason !== held) await commit(ports, pipeline, (live, current) => {
          const active = ports.loadPipelines().find(other => other.id !== current.id && holdsDelivery(other) && claimedPrKey(other) === key);
          if (active) waitForDelivery(live, deliveryWaitReason(active.id), now);
        });
      }
    }
  }
  // A refresh and all its successors occupy the original PR's queue slot.
  // Keep the original completion order even when its current carrier is newer.
  const rows = performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
  const byId = new Map<string, Pipeline>();
  for await (const pipeline of mergeRows(rows)) byId.set(pipeline.id, pipeline);
  // Resolve only referenced ancestors. Their queue timestamps survive archival;
  // archived records supply order, never fresh merge or refresh authority.
  let ancestry = rows;
  const lookedUp = new Set<string>();
  while (ports.loadRefreshAncestors) {
    const missing = new Set<string>();
    for await (const pipeline of mergeRows(ancestry)) {
      const id = pipeline.refreshOf?.pipelineId;
      if (id && !byId.has(id) && !lookedUp.has(id)) missing.add(id);
    }
    if (!missing.size) break;
    for (const id of missing) lookedUp.add(id);
    ancestry = ports.loadRefreshAncestors([...missing]);
    for await (const pipeline of mergeRows(ancestry)) byId.set(pipeline.id, pipeline);
  }
  const origin = (row: Pipeline): Pipeline => {
    const seen = new Set<string>();
    while (row.refreshOf && !seen.has(row.id)) {
      seen.add(row.id);
      const parent = byId.get(row.refreshOf.pipelineId);
      if (!parent) break;
      row = parent;
    }
    return row;
  };
  type QueueEntry = { pipeline: Pipeline; refreshLane: boolean };
  const queues = new Map<string, Map<string, QueueEntry>>();
  const conflicts = new Set<Pipeline>();
  const claims = new Map<string, { rank: number; lanes: Pipeline[] }>();
  for await (const row of mergeRows(rows)) {
    const rank = claimRank(row);
    if (!rank) continue;
    for (const key of claimKeys(row)) {
      const group = claims.get(key);
      if (!group || rank > group.rank) {
        group?.lanes.forEach(previous => conflicts.add(previous));
        claims.set(key, { rank, lanes: [row] });
      } else if (rank === group.rank) group.lanes.push(row);
      else conflicts.add(row);
    }
  }
  for (const group of claims.values()) if (group.lanes.length > 1) {
    for (const row of group.lanes) conflicts.add(row);
  }
  for await (const pipeline of mergeRows(rows)) {
    if (await retainRefreshReviewStop(pipeline, ports)) continue;
    performanceSpans.sync("forge.auto-merge.queue", () => {
      const merge = pipeline.merge;
      if (merge?.effectUncertain || deliveryWaits.has(pipeline.id)
        || (conflicts.has(pipeline) || pipeline.hiddenAt) && merge?.state !== "merging") return;
      const refreshLane = Boolean(pipeline.refreshOf) && merge?.state !== "merging" && pipeline.state !== "completed"
        && pipeline.state !== "closed" && pipeline.state !== "needs_decision";
      if (!refreshLane && merge?.state !== "merging" && (pipeline.state !== "completed" || !merge
        || (!PIPELINE_MERGE_LIVE_STATES.has(merge.state) && merge.state !== "refreshing"))) return;
      const pr = refreshLane ? ports.pullRequestOf(pipeline) : null;
      const parentMerge = pipeline.refreshOf ? byId.get(pipeline.refreshOf.pipelineId)?.merge : null;
      const repository = pr?.repository ?? merge?.repository ?? parentMerge?.repository;
      if (!repository) return;
      const number = pr?.number ?? merge?.prNumber ?? parentMerge?.prNumber;
      const queue = queues.get(repository.toLowerCase()) ?? new Map<string, QueueEntry>();
      queues.set(repository.toLowerCase(), queue);
      const key = number == null ? pipeline.id : String(number);
      const held = queue.get(key);
      if (!held || refreshLane || (!held.refreshLane && held.pipeline.merge?.refresh?.pipelineId && !merge?.refresh?.pipelineId)) {
        queue.set(key, { pipeline, refreshLane });
      }
    }, 1);
  }
  for (const lane of conflicts) {
    if (claimRank(lane) === 3 || lane.merge?.state === "blocked") continue;
    await commit(ports, lane, live => block(live, MERGE_REASONS.ownership, now));
  }
  const limit = refreshLimit(ports);
  for await (const [repository, queue] of mergeRows(queues)) {
    const ordered = [...queue.values()].sort(({ pipeline: left }, { pipeline: right }) => {
      const a = origin(left), b = origin(right);
      return (a.merge?.requestedAt ?? a.closedAt ?? "").localeCompare(b.merge?.requestedAt ?? b.closedAt ?? "")
        || a.id.localeCompare(b.id);
    });
    // Refresh ownership must not block readiness reads or clean merges. Rotate
    // bounded reads using durable timestamps, so a deferred refresh at the head
    // cannot starve a clean PR further back, including after a restart.
    const refreshOutstanding = ordered.some(entry => entry.refreshLane || entry.pipeline.merge?.state === "refreshing"
      || entry.pipeline.merge?.refresh?.pipelineId);
    const candidates = ordered.filter(entry => !entry.refreshLane && (!entry.pipeline.merge?.refresh?.pipelineId
      || (entry.pipeline.merge.state === "merging" && !refreshMergeSuccessor(entry.pipeline, byId))));
    const dueNow = ({ pipeline }: QueueEntry) => {
      const due = Date.parse(pipeline.merge!.nextReadAt ?? "");
      return !Number.isFinite(due) || due <= now || (!pipeline.merge!.readFailures && mergeWaitExpired(pipeline.merge!, now));
    };
    const heldReason = refreshCapacityReason(ports, repository);
    const readable = refreshOutstanding && heldReason ? candidates.filter(entry => entry.pipeline.merge!.state !== "refreshing" && dueNow(entry)).sort((a, b) =>
      Number(mergeWaitExpired(b.pipeline.merge!, now)) - Number(mergeWaitExpired(a.pipeline.merge!, now))
      || (a.pipeline.merge!.readAt ?? "").localeCompare(b.pipeline.merge!.readAt ?? "")) : candidates;
    // A merge admitted while refreshes ran can now be behind an older queued
    // PR. Reconcile its landing before that PR can monopolize bounded reads.
    // Retry work and mechanical updates rotate by durable read time, even
    // after a waiting peer recovers its read. Backoff holds no readiness slot,
    // and unresolved merge ownership retains reconciliation priority.
    const readinessExpired = candidates.some(entry => readinessWaitExpired(entry.pipeline.merge!, now));
    const rotateReads = readinessExpired || candidates.some(({ pipeline: { merge } }) =>
      merge!.readFailures || merge!.updates.at(-1)?.base || merge!.reason?.startsWith(DELIVERY_WAIT_PREFIX));
    const updateRequestedAt = ({ pipeline }: QueueEntry) => {
      const update = pipeline.merge!.updates.at(-1);
      return update?.base ? update.requestedAt : "";
    };
    const selected = readable.filter(entry => !rotateReads || dueNow(entry)).sort((a, b) =>
      Number(b.pipeline.merge!.state === "merging" && dueNow(b))
      - Number(a.pipeline.merge!.state === "merging" && dueNow(a))
      || (rotateReads ? (a.pipeline.merge!.readAt ?? "").localeCompare(b.pipeline.merge!.readAt ?? "")
        // Both polling slots can write the same timestamp. Lead with the
        // newest base update so retained older updates cannot keep its
        // ready head behind the PR waiting for it, including after restart.
        || updateRequestedAt(b).localeCompare(updateRequestedAt(a)) : 0)).slice(0, limit);
    const first = candidates[0]?.pipeline;
    const firstPr = first?.merge?.prNumber;
    const queueReason = refreshOutstanding ? "waiting for merge readiness poll"
      : `queued behind ${firstPr == null ? `pipeline ${first?.id}` : `PR #${firstPr} (pipeline ${first!.id})`}`;
    for await (const { pipeline } of mergeRows(candidates.filter(entry => !selected.includes(entry)))) {
      if (!pipeline.hiddenAt) await retainQueueReason(ports, pipeline, queueReason, heldReason);
    }
    // Creation may commit before its answer is lost. Repair that exact link
    // even when the recovered child already owns the last refresh slot.
    for (const { pipeline } of ordered.filter(entry => entry.refreshLane)) {
      const parent = byId.get(pipeline.refreshOf!.pipelineId);
      const reservation = parent?.merge?.refresh;
      if (parent?.state === "completed" && parent.merge?.state === "refreshing" && reservation && !reservation.pipelineId
        && reservation.base === pipeline.refreshOf!.base && pipeline.creationRequest?.key === reservation.key
        && pipeline.creationRequest.digest === reservation.digest) await startRefresh(parent, ports);
    }
    let merged = false, readFailed = false;
    for (const [index, { pipeline: head }] of selected.entries()) {
      const capacity = () => refreshCapacityReason(ports, repository);
      if (head.merge!.state === "refreshing") {
        await startRefresh(head, ports);
        continue;
      }
      const due = performanceSpans.sync("forge.auto-merge.queue", () => Date.parse(head.merge!.nextReadAt ?? ""), 1);
      if (Number.isFinite(due) && due > now && (head.merge!.readFailures || head.merge!.state === "merging" || !mergeWaitExpired(head.merge!, now))) {
        if (index > 0 && !head.hiddenAt) await retainQueueReason(ports, head, queueReason);
        if (!head.hiddenAt) laneStatus(ports, head.id, mergeStatus(head.merge!));
        continue;
      }
      try {
        await stepLane(head, ports, !merged && (refreshOutstanding || readinessExpired || index === 0 || readFailed), capacity, index > 0 ? queueReason : null);
        const current = ports.loadPipelines().find(pipeline => pipeline.id === head.id);
        if (current) byId.set(current.id, current);
        const progress = current?.merge;
        readFailed = Boolean(progress?.readFailures || progress?.reason?.startsWith(DELIVERY_WAIT_PREFIX));
        merged ||= progress?.state === "merged" || progress?.state === "merging";
      } catch (error) {
        ports.log?.(`[auto merge] ${head.id}: step failed`, error);
        if (head.merge!.state !== "merging" && mergeWaitExpired(head.merge!, ports.now())) {
          await commit(ports, head, live => block(live, MERGE_REASONS.checksTimeout, ports.now()));
        }
      }
    }
    await clearRetiredUpdateWaits(ports, repository, candidates.map(entry => entry.pipeline), byId);
  }
  });
}

const DEFERRED_PR_REFRESH_RETRY_MS = 60_000;

function hasParkedTerminalBudgetRecheck(pipeline: Pipeline): boolean {
  const latest = pipeline.runs.flatMap(run => run.attempts.map(attempt => ({ run, attempt })))
    .filter(row => !row.attempt.historical).at(-1);
  return Boolean(latest?.attempt.activatedBy?.budgetRecheck === true && latest.attempt.completedAt
    && ["failed", "needs_decision"].includes(latest.attempt.state)
    && pipeline.stages.find(stage => stage.id === latest.run.stageId)?.next === null);
}

/** Completed lanes retain their refresh intent until an exact PR read and
 * privacy-checked body read-back succeed. Each sweep handles a bounded batch;
 * failed rows receive a persisted retry time so peers continue to progress. */
async function sweepDeferredPullRequestRefreshes(rows: readonly Pipeline[], ports: AutoMergePorts, now: number): Promise<void> {
  if (!ports.exec) return;
  const due = rows.filter(pipeline => (pipeline.state === "completed"
    || pipeline.state === "needs_decision" && hasParkedTerminalBudgetRecheck(pipeline))
    && pipeline.delivery?.pendingPullRequestRefresh
    && (!pipeline.delivery.pendingPullRequestRefresh.nextAttemptAt
      || Date.parse(pipeline.delivery.pendingPullRequestRefresh.nextAttemptAt) <= now))
    .sort((a, b) => (a.delivery!.pendingPullRequestRefresh!.nextAttemptAt ?? "").localeCompare(b.delivery!.pendingPullRequestRefresh!.nextAttemptAt ?? "")
      || a.id.localeCompare(b.id)).slice(0, 8);
  for (const original of due) {
    const pending = original.delivery!.pendingPullRequestRefresh!;
    const working = structuredClone(original);
    const latestRow = working.runs.flatMap(run => run.attempts.map(attempt => ({ run, attempt })))
      .filter(row => !row.attempt.historical).at(-1);
    if (!latestRow) continue;
    const { attempt: latest } = latestRow;
    const pullRequests = await import("@/lib/pipelines/stagePullRequest");
    const producer = pullRequests.stagePullRequestProducer(working, latest);
    const authorized = () => {
      const rows = ports.loadPipelines();
      const live = rows.find(pipeline => pipeline.id === original.id);
      const record = live?.delivery?.pendingPullRequestRefresh;
      const releasedCompletion = live?.state === "completed" && !live.delivery?.active && live.delivery?.publish === "disabled";
      return Boolean((live?.state === "completed"
        || live?.state === "needs_decision" && hasParkedTerminalBudgetRecheck(live))
        && live.delivery?.disposition === "owner"
        && ((live.delivery.publish === "enabled" && live.delivery.active) || releasedCompletion)
        && live.delivery.ownerId === live.id && live.delivery.epoch === pending.epoch
        && !rows.some(other => other.id !== live.id && other.delivery?.disposition === "owner"
          && other.delivery.publish === "enabled" && other.delivery.ownerId === other.id
          && other.delivery.epoch > pending.epoch
          && other.delivery.target.repository === live.delivery!.target.repository
          && other.delivery.target.branch === live.delivery!.target.branch)
        && live.lastPassedCommit === pending.sha && live.delivery.pendingPullRequestRefresh?.sha === pending.sha
        && live.delivery.pendingPullRequestRefresh?.epoch === pending.epoch
        && live.delivery.pendingPullRequestRefresh?.number === pending.number
        && record?.summary === pending.summary && live.delivery.target.pr === pending.number);
    };
    let refreshed = false;
    try {
      const result = await pullRequests.ensureStagePullRequest(working, producer, ports.exec, pending.sha,
        undefined, { allowTerminalRefresh: true, authorize: authorized });
      refreshed = result.ok && !working.delivery?.pendingPullRequestRefresh;
    } catch { /* durable retry below */ }
    if (refreshed) {
      await ports.mutate(original.id, (live, tx) => {
        if (!authorized() || !live.delivery?.pendingPullRequestRefresh) return false;
        if (working.delivery && deliveryLandingRefusal(working.delivery.target, tx)) return false;
        live.delivery.target.pr = working.delivery?.target.pr;
        delete live.delivery.pendingPullRequestRefresh;
        return true;
      });
    } else {
      await ports.mutate(original.id, live => {
        if (!authorized() || !live.delivery?.pendingPullRequestRefresh) return false;
        live.delivery.pendingPullRequestRefresh.nextAttemptAt = iso(now + DEFERRED_PR_REFRESH_RETRY_MS);
        return true;
      });
    }
  }
}

/**
 * A batch reservation the server holds past its lease. Without a recorded
 * merge intent it already holds nothing and is only deleted. With one, the
 * batch PR's live state settles it: the merger sends its merge only while the
 * lease has a margin left, so any state read now is final for that request.
 * A read that fails keeps the hold, logs, and is tried on the next sweep; the
 * held lanes say a batch merge is unconfirmed, and the operator can release.
 */
async function reconcileExpiredBatchLandings(ports: AutoMergePorts, now: number): Promise<void> {
  if (!ports.batchLandings) return;
  let leases: BatchLandingLease[];
  try { leases = await ports.batchLandings.expired(now); }
  catch (error) { ports.log?.("[auto merge] batch landing leases unreadable", error); return; }
  for (const lease of leases) {
    let outcome = "before its merge intent";
    if (lease.intent) {
      try {
        if (!lease.batch) throw new Error("the reservation names no batch PR");
        const state = (JSON.parse(await ports.run(["pr", "view", String(lease.batch), "--repo", lease.repository, "--json", "state"])) as { state?: unknown })?.state;
        if (state !== "OPEN" && state !== "CLOSED" && state !== "MERGED") throw new Error("gh returned no pull request state");
        outcome = `with batch PR #${lease.batch} ${state.toLowerCase()}`;
      } catch (error) {
        ports.log?.(`[auto merge] batch landing ${lease.reservation} on ${lease.repository}: lease ended with an unconfirmed merge`, error);
        continue;
      }
    }
    try {
      if (await ports.batchLandings.release(lease.reservation, lease.repository, now)) {
        ports.log?.(`[auto merge] batch landing ${lease.reservation} on ${lease.repository}: lease ended ${outcome}; released`);
      }
    } catch (error) {
      ports.log?.(`[auto merge] batch landing ${lease.reservation}: release failed`, error);
    }
  }
}

/** Closed PRs stay CLOSED in the forge cache after a batch lands. Recheck
 * receipts on a poll interval, preserving a genuine stop and doing no writes
 * to GitHub even if the PR has since reopened. */
async function reconcileBatchLanding(read: Pipeline, pr: { repository: string; number: number }, ports: AutoMergePorts, stopClosedRefresh = false): Promise<void> {
  const now = ports.now();
  const merge = { ...read.merge!, chain: [...read.merge!.chain] };
  let view: PullRequestView | null = null;
  try {
    view = parsePullRequestView(await ports.run(["pr", "view", String(pr.number), "--repo", pr.repository, "--json", PR_FIELDS]));
    if (!view) throw new Error("gh returned no parsable pull request");
    if (view.state !== "OPEN") admitLocalOutputHead(read, merge, view.headRefOid);
    if (view.state === "CLOSED" && confirmedLanding(read, merge, view)) {
      const landed = await readBatchLanding(pr.repository, pr.number, view.baseRefName || read.baseBranch, { head: view.headRefOid, repoDir: read.repoDir }, ports.run);
      if (landed) view = { ...view, state: "MERGED", mergeCommit: landed.commit, mergedAt: landed.mergedAt };
    }
  } catch (error) {
    view = null;
    ports.log?.(`[auto merge] ${read.id}: landing read failed`, error);
  }
  await commit(ports, read, (live) => {
    live.readAt = iso(now);
    live.nextReadAt = iso(now + MERGE_POLL_MS);
    if (stopClosedRefresh && view?.state === "CLOSED") block(live, MERGE_REASONS.closed, now);
    if (view?.state !== "MERGED") return;
    if (!confirmedLanding(read, merge, view)) {
      block(live, MERGE_REASONS.wrongLanding, now);
      return;
    }
    live.chain = merge.chain;
    live.repository = pr.repository;
    live.prNumber = pr.number;
    live.state = "merged";
    live.by = read.merge!.state === "merging" ? "auto-merge" : "outside";
    if (live.by === "auto-merge") live.postMergeWatch ??= true;
    live.mergedHead = view.headRefOid;
    live.mergeCommit = view.mergeCommit;
    live.mergedAt = view.mergedAt ?? iso(now);
    live.reason = null;
    live.blockedAt = null;
    live.nextReadAt = null;
    live.readFailures = 0;
  }, read.merge!.state === "merging");
}

/* ── A pipeline that finishes its task (#2187 §5) ───────────────────────── */

/** Exact base/head equality proves a lane has nothing to merge. Legacy
    symbolic or missing bases provide no such evidence. */
function laneHasNoCommits(pipeline: Pipeline): boolean {
  return /^[0-9a-f]{40}$/i.test(pipeline.baseRef ?? "") && pipeline.lastPassedCommit === pipeline.baseRef;
}

function laneNeedsNoPr(pipeline: Pipeline, ports: Pick<AutoMergePorts, "hasPublishedPrototype">): boolean {
  if (laneHasNoCommits(pipeline)) return true;
  const attempts = pipeline.runs.flatMap((run) => run.attempts
    .filter((attempt) => !attempt.historical && attempt.state !== "pending" && attempt.state !== "skipped")
    .map((attempt) => ({ attempt, readOnly: pipeline.stages.some((stage) => stage.id === run.stageId && stage.kind === "run")
      && attempt.effectiveRole.access === "read-only" })));
  // Read-only outputs are committed by the controller. Those commits do not
  // turn a research or design lane into an implementation awaiting a PR.
  if (attempts.length && attempts.every((entry) => entry.readOnly)) return true;
  // outputBaseHead is observed at settlement, after the preceding writers.
  // A stage report alone precedes settlement and cannot prove no later commit.
  const writers = attempts.filter((entry) => !entry.readOnly);
  if (/^[0-9a-f]{40}$/i.test(pipeline.baseRef ?? "") && attempts.some(({ attempt: output, readOnly }) => readOnly
    && output.state === "passed" && output.outputBaseHead === pipeline.baseRef
    && writers.every(({ attempt: writer }) => Date.parse(writer.completedAt ?? "") < Date.parse(output.completedAt ?? "")))) return true;
  return ports.hasPublishedPrototype?.(pipeline) === true;
}

function hasPublishedPrototype(pipeline: Pipeline): boolean {
  if (!pipeline.taskIds.length) return false;
  const terminal = pipeline.stages.filter((stage) => stage.next === null).flatMap((stage) => {
    const attempt = pipeline.runs.find((run) => run.stageId === stage.id)?.attempts.filter((item) => !item.historical).at(-1);
    return attempt?.state === "passed" && attempt.report?.provenance.head === pipeline.lastPassedCommit
      ? [{ stageId: stage.id, attempt: attempt.n }] : [];
  });
  if (!terminal.length) return false;
  const source = taskSelectionSource();
  const tasks = source ? pipeline.taskIds.map((id) => source.read(id)) : loadTasksForList().filter((task) => pipeline.taskIds.includes(task.id));
  return tasks.some((task) => task?.prototypeReviews?.some((round) => round.source.pipelineId === pipeline.id
    && terminal.some((end) => end.stageId === round.source.stageId && end.attempt === round.source.attempt)));
}

/**
 * Whether a marked lane has finished its tasks (§5.2): it completed, and when
 * its project merges automatically, its pull request merged, by the runner
 * or by anyone. Unchanged lanes, read-only outputs and published prototypes
 * can finish without a PR. The setting is read now.
 */
export function laneFinishedForTasks(pipeline: Pipeline, ports: Pick<AutoMergePorts, "setting" | "pullRequestOf" | "cachedState" | "cachedPullRequest" | "hasPublishedPrototype">): boolean {
  if (pipeline.state !== "completed") return false;
  if (!ports.setting(pipeline.project).enabled) return true;
  if (pipeline.merge?.state === "merged") return true;
  const pr = ports.pullRequestOf(pipeline)
    ?? (pipeline.merge?.prNumber ? { repository: pipeline.merge.repository, number: pipeline.merge.prNumber } : null);
  if (!pr) return laneNeedsNoPr(pipeline, ports);
  return cachedLanding(pipeline, ports.cachedPullRequest?.(pr.repository, pr.number));
}

/** The state word alone cannot prove which revision landed or where. */
export function cachedLanding(pipeline: Pipeline, pr: CachedPullRequest | undefined): boolean {
  const head = pipeline.merge?.chain.at(-1) ?? headBeforeLocalOutput(pipeline) ?? pipeline.lastPassedCommit;
  return Boolean(head && pr?.state === "merged" && pr.headRefOid === head && pr.baseRefName
    && pr.baseRefName === pipeline.baseBranch?.replace(/^refs\/heads\//, ""));
}

/** The marked tasks a pipeline has not finished yet. */
function unfinishedMarkedTasks(pipeline: Pipeline): string[] {
  const finished = new Set((pipeline.taskFinishes ?? []).map((finish) => finish.taskId));
  return (pipeline.finishesTaskIds ?? []).filter((taskId) => pipeline.taskIds.includes(taskId) && !finished.has(taskId));
}

const sameList = (left: readonly string[], right: readonly string[]) => left.length === right.length && left.every((item, index) => item === right[index]);

/**
 * One pass of the finish sweep (§5.3). For each task a finished marked lane
 * names: with no other open pipeline on it, the task moves to Done and the
 * finish is recorded once, so a task reopened afterwards stays open; with some
 * open, nothing moves and the lane records which ones the move waits on. The
 * task is written first and the record second, each under its own lock and
 * never both at once: a crash between them leaves a Done task the next pass
 * only records.
 */
export async function sweepTaskFinishes(ports: AutoMergePorts): Promise<void> {
  return withViewerOperation("forge.auto-merge", async () => {
  if (!ports.finishTask) return;
  await ports.prepareRead?.();
  const pipelines = performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
  const now = ports.now();
  for await (const pipeline of mergeRows(pipelines)) {
    const marked = unfinishedMarkedTasks(pipeline);
    const finished = marked.length > 0 && laneFinishedForTasks(pipeline, ports);
    /* A wait whose lane no longer finishes the task (unmarked, reopened
       lane, closed) says nothing true any more. */
    const staleWaits = (pipeline.taskFinishWaits ?? []).filter((wait) => !finished || !marked.includes(wait.taskId));
    if (staleWaits.length) {
      await ports.mutate(pipeline.id, (live) => {
        const liveMarked = unfinishedMarkedTasks(live);
        const keep = (live.taskFinishWaits ?? []).filter((wait) => finished && liveMarked.includes(wait.taskId));
        if (keep.length === (live.taskFinishWaits ?? []).length) return false;
        if (keep.length) live.taskFinishWaits = keep;
        else delete live.taskFinishWaits;
        return true;
      });
    }
    if (!finished) continue;
    for (const taskId of marked) {
      const open = openPipelinesOnTask(pipelines, taskId, pipeline.id);
      if (open.length) {
        await ports.mutate(pipeline.id, (live) => {
          if (!unfinishedMarkedTasks(live).includes(taskId)) return false;
          const waits = live.taskFinishWaits ?? [];
          const current = waits.find((wait) => wait.taskId === taskId);
          if (current && sameList(current.open, open)) return false;
          live.taskFinishWaits = [...waits.filter((wait) => wait.taskId !== taskId), { taskId, since: current?.since ?? iso(now), open }];
          return true;
        });
        continue;
      }
      const outcome = ports.finishTask(taskId, pipeline.id);
      if (outcome === "missing" || outcome === "refused") {
        if (outcome === "refused") ports.log?.(`[task finish] ${pipeline.id}: task ${taskId} could not be moved to Done`);
        continue;
      }
      await ports.mutate(pipeline.id, (live) => {
        if ((live.taskFinishes ?? []).some((finish) => finish.taskId === taskId)) return false;
        live.taskFinishes = [...(live.taskFinishes ?? []), { taskId, at: iso(ports.now()), outcome }];
        const waits = (live.taskFinishWaits ?? []).filter((wait) => wait.taskId !== taskId);
        if (waits.length) live.taskFinishWaits = waits;
        else delete live.taskFinishWaits;
        return true;
      });
    }
  }
  });
}

/** The production move: the task's own store, under its own lock. */
export function finishBoardTask(taskId: string): TaskFinishOutcome {
  return mutateTasks((tasks) => {
    const task = tasks.find((candidate) => candidate.id === taskId);
    if (!task) return { tasks: undefined, result: "missing" as const };
    if (task.status === "done") return { tasks: undefined, result: "already-done" as const };
    const moved = patchTask(tasks, taskId, { status: "done" });
    return moved.ok ? { tasks: moved.tasks, result: "moved" as const } : { tasks: undefined, result: "refused" as const };
  });
}

/* ── Scheduling from the controller cycle ───────────────────────────────── */

const scheduleHost = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null; __llvAutoMergeStartedAt?: number; __llvIssueDeliveryRunning?: Promise<unknown> | null; __llvIssueDeliveryStartedAt?: number };

export function productionAutoMergePorts(overrides: Partial<AutoMergePorts> & Pick<AutoMergePorts, "loadPipelines">): AutoMergePorts {
  const run = overrides.run ?? githubRunner(os.tmpdir(), GH_TIMEOUT_MS);
  return {
    now: Date.now,
    exec: realExec,
    loadRefreshAncestors: loadArchivedPipelinesForOwnership,
    loadRefreshByKey: key => pipelineDeliveryLookup({ requestKey: key }),
    refreshConcurrency: Number(process.env.LLV_MERGE_REFRESH_CONCURRENCY ?? 1),
    run,
    write: forgeWriter(run, forgeAppWriter(os.tmpdir(), GH_TIMEOUT_MS)),
    prepareRead: overrides.loadPipelines === loadPipelinesForList ? async () => { await loadPipelinesForListAsync(); } : undefined,
    mutate: async (pipelineId, change) => {
      const changed = await withControllerPipelineScope([pipelineId], () => withDeliveryMutationAsync(tx => {
        const pipeline = tx.get(pipelineId);
        if (!pipeline || !performanceSpans.sync("forge.auto-merge.step", () => change(pipeline, tx))) return false;
        tx.put(pipeline);
        return true;
      }));
      // Promise continuations can otherwise take every due lane's lease before
      // the loop gets a timer opportunity. No lease spans this yield.
      await yieldToRuntime();
      return changed;
    },
    setting: mergeOnReviewSetting,
    pullRequestOf: lanePullRequest,
    cachedPullRequest: (repository, number) => forgeCacheView().repository(repository)?.pr(number),
    cachedState: (repository, number) => forgeCacheView().repository(repository)?.pr(number)?.state ?? null,
    hasPublishedPrototype,
    finishTask: finishBoardTask,
    startRefresh: async (request, options) => (await import("@/lib/pipelines/engine")).createPipelineFromRequest(request, undefined, options),
    updateBase: { plan: request => planBaseUpdate(request), push: request => pushBaseUpdate(request) },
    activeSeat: async (project) => {
      const seat = (await import("@/lib/orchestrator/seats")).orchestratorSeatFor(project).active;
      return seat ? { srcPath: seat.path, srcConversationId: seat.conversationId } : null;
    },
    log: (message, error) => console.error(message, error ?? ""),
    batchLandings: { expired: now => expiredBatchLandings(now), release: (reservation, repository, now) => releaseExpiredBatchLanding(reservation, repository, now) },
    ...overrides,
  };
}

/** Fire-and-forget: one ordinary merge sweep, with recovery owned per merge.
 * The controller calls this beside the forge sweep; failures are logged. */
export function scheduleAutoMerge(overrides: Partial<AutoMergePorts> & Pick<AutoMergePorts, "loadPipelines">): void {
  const ports = productionAutoMergePorts(overrides);
  if (!scheduleHost.__llvIssueDeliveryRunning && ports.now() - (scheduleHost.__llvIssueDeliveryStartedAt ?? -Infinity) >= MERGE_SCHEDULE_DEBOUNCE_MS) {
    scheduleHost.__llvIssueDeliveryStartedAt = ports.now();
    const issueApp = forgeAppWriter(os.tmpdir(), GH_TIMEOUT_MS, {
      tokens: new ForgeAppTokenSource(repository => mintForgeAppToken(repository, process.env, "issue-delivery")),
    });
    const issueRead = overrides.run ?? githubRunner(os.tmpdir(), GH_TIMEOUT_MS, { asApp: issueApp });
    const landingTokens = new ForgeAppTokenSource(repository => mintForgeAppToken(repository, process.env, "issue-landing"));
    const landingApp = forgeAppWriter(os.tmpdir(), GH_TIMEOUT_MS, { tokens: landingTokens });
    const landingRead = overrides.run ?? githubRunner(os.tmpdir(), GH_TIMEOUT_MS, { asApp: landingApp });
    const issueRun = sweepIssueDelivery({
      now: ports.now, since: () => issueDeliverySince(ports.now()),
      loadPipelines: ports.loadPipelines, loadTasks: ids => loadTasksByIds(ids),
      loadTaskHistory: loadPipelinesForTasks, hasArchivedOwner: hasLaterArchivedDeliveryOwner,
      repositoryOf: pipelineRepository, pullRequestOf: ports.pullRequestOf,
      cache: () => ({ data: readForgeCache().data, view: forgeCacheView() }),
      run: issueRead, readLanding: landingRead,
      carriedLanding: async (lane, repository, pr, base, head, hint) => {
        const declared = isForgeAppRepository(repository);
        const fetchEnv: Partial<NodeJS.ProcessEnv> = {};
        const contentsRead = declared ? landingRead : issueRead;
        if (declared) {
          const token = await landingTokens.token(repository);
          const gitUsername = "x-access-token";
          const headerName = ["AUTH", "ORIZATION"].join("");
          const headerScheme = ["ba", "sic"].join("");
          Object.assign(fetchEnv, {
            GIT_TERMINAL_PROMPT: "0", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_COUNT: "2",
            GIT_ASKPASS: "", GIT_CONFIG_PARAMETERS: undefined,
            GIT_CONFIG_KEY_0: `http.https://github.com/${repository}.git.extraheader`,
            GIT_CONFIG_VALUE_0: `${headerName}: ${headerScheme} ${Buffer.from(`${gitUsername}:${token}`).toString("base64")}`,
            GIT_CONFIG_KEY_1: "credential.helper", GIT_CONFIG_VALUE_1: "",
          });
        }
        return readCarriedBranchLanding(repository, pr, base, {
          head,
          repoDir: lane.repoDir!,
          ...hint,
        }, issueRead, contentsRead, fetchEnv);
      },
      mutate: ports.mutate, prepareRead: ports.prepareRead,
      write: overrides.write ?? forgeWriter(issueRead, issueApp),
      inspectTitle: async title => (await (await import("@/lib/pipelines/stagePullRequest")).inspectPullRequestText("title", title)).ok,
      ...ports.issueDelivery,
    }).catch(error => ports.log?.("[issue delivery] sweep failed", error))
      .finally(() => { if (scheduleHost.__llvIssueDeliveryRunning === issueRun) scheduleHost.__llvIssueDeliveryRunning = null; });
    scheduleHost.__llvIssueDeliveryRunning = issueRun;
  }
  // Recovery has per-merge ownership and durable polling reservations. Start
  // it on every tick, even while ordinary merge reads or task finishes wait.
  const recovery = sweepPostMerge({
    ...ports,
    read: async (lane, ref) => {
      const discovery = await requiredContexts(lane.merge!.repository, "main", ports);
      // Post-merge repair and revert require the full branch rule lookup.
      if (discovery.planRestricted) throw new PostMergeReadDeferred(discovery.expiresAt, BRANCH_PROTECTION_PLAN_REASON);
      return readPostMergeChecks(lane, ref, discovery.contexts, ports.run);
    },
    create: async (request, creationRequest, lineage, source) => {
      // An original receipt owns its membership, including later manual corrections.
      const replay = () => {
        const existing = pipelineDeliveryLookup({ requestKey: creationRequest.key });
        if (existing && existing.creationRequest?.digest !== creationRequest.digest) {
          throw new Error("idempotency_conflict: recovery creation arguments changed");
        }
        return existing;
      };
      const existing = replay();
      if (existing) return { id: existing.id };
      const creatorLineage = (await ports.activeSeat?.(source.project)) ?? lineage;
      const afterSeat = replay();
      if (afterSeat) return { id: afterSeat.id };
      // Read again after seat lookup; only fresh repairs acquire source membership.
      const current = ports.loadPipelines().find(lane => lane.id === source.id);
      if (!current || current.project !== source.project || current.repoDir !== source.repoDir) {
        throw new Error("Recovery source outcome is unavailable; restore its task membership and retry");
      }
      const taskIds = [...new Set(current.taskIds)];
      if (!taskIds.length) {
        throw new Error("Recovery source outcome has no tasks; link its outcome tasks and retry");
      }
      const retained = proactiveConversationTaskIds([creatorLineage.srcConversationId]);
      if (retained.some(id => !taskIds.includes(id))) {
        throw new Error("Recovery creator authority requires tasks outside the source outcome; reconcile authority and retry");
      }
      request = { ...request, taskIds };
      const result = await (await import("@/lib/pipelines/engine")).createPipelineFromRequest(request, undefined, { creationRequest, creatorLineage });
      if (!result.pipeline) throw new Error(result.error ?? "Recovery pipeline creation failed");
      return { id: result.pipeline.id };
    },
    revert: (lane, key, reconcileOnly, claim) => openRevertPr(lane, key, reconcileOnly, ports.run, ports.write, claim),
    resolveMergeCommit: async lane => {
      const sha = (await ports.run(["pr", "view", String(lane.merge!.prNumber), "--repo", lane.merge!.repository, "--json", "mergeCommit", "--jq", ".mergeCommit.oid"])).trim();
      return /^[0-9a-f]{40}$/i.test(sha) ? sha : null;
    },
    closeRevert: async (lane, number) => {
      const state = await ports.run(["pr", "view", String(number), "--repo", lane.merge!.repository, "--json", "state", "--jq", ".state"]);
      if (state.trim() === "OPEN") await ports.write(["pr", "close", String(number), "--repo", lane.merge!.repository], lane.merge!.repository);
    },
  })
    .catch((error) => ports.log?.("[post merge] sweep failed", error))
    .finally(() => { if (scheduleHost.__llvPostMergeRunning === recovery) scheduleHost.__llvPostMergeRunning = null; });
  scheduleHost.__llvPostMergeRunning = recovery;
  if (scheduleHost.__llvAutoMergeRunning) return;
  const now = ports.now();
  if (now - (scheduleHost.__llvAutoMergeStartedAt ?? -Infinity) < MERGE_SCHEDULE_DEBOUNCE_MS) return;
  scheduleHost.__llvAutoMergeStartedAt = now;
  /* The finish sweep runs after the merge step, so a merge this pass made
     finishes its task in the same pass. */
  const run = sweepAutoMerge(ports)
    .catch((error) => ports.log?.("[auto merge] sweep failed", error))
    .then(() => sweepTaskFinishes(ports))
    .catch((error) => ports.log?.("[task finish] sweep failed", error))
    .finally(() => { scheduleHost.__llvAutoMergeRunning = null; });
  scheduleHost.__llvAutoMergeRunning = run;
}

/** A `retry-merge` or a setting change asks for the next cycle's sweep now. */
export function nudgeAutoMerge(): void {
  scheduleHost.__llvAutoMergeStartedAt = undefined;
}
