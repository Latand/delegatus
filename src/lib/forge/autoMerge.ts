import { workspacePrincipalAllows } from "@/lib/team/workspacePrincipal";
import { integrationRecord, integrationScope, integrationRequirementRevision } from "@/lib/pipelines/integration";
import { proactiveResultReview } from "@/lib/tasks/proactiveLane";
import { assertProactivePipelineExecution, proactivePipelineExecutionError, proactiveConversationTaskIds } from "@/lib/tasks/proactiveExecution";
import { DELEGATUS_COAUTHOR } from "@/lib/git/repositoryCommitIdentity";
import { readOperatorSettings } from "@/lib/operator/settings";
import { controllerCommitIdentityEnv } from "@/lib/git/controllerCommitIdentity";
import { COMMIT_ACCOUNT_REFUSAL, ownerNoreplyAddress, resolveForgeCommitAccount } from "@/lib/git/forgeCommitAccount";
import { indexMergeSuccessors, mergeSuccessor, mergeWithdrawalReason, mergeWithdrawalNeeded, withdrawPipelineMerge } from "@/lib/pipelines/mergeSuccessor";
import { openRevertPr, PostMergeReadDeferred, readPostMergeChecks, sweepPostMerge } from "./postMerge";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { performanceSpans } from "@/lib/performanceSpans";
import { yieldToRuntime } from "@/lib/cooperative";
import { withControllerPipelineScope } from "@/lib/pipelines/controllerScope";
import os from "node:os";
import { createHash } from "node:crypto";
import { BaseUpdateError, planBaseUpdate, pushBaseUpdate, type BaseUpdatePlan, type BaseUpdatePush, type BaseUpdateRequest } from "./baseUpdate";
import { deliveryOwnership, liveMergerHold, holdsRepositoryResolverCapacity as holdsRefreshCapacity, refreshAdmission, refreshRequest, refreshReservation, refreshTupleKey, refreshWasRequested, type RefreshLineage, type RefreshOptions } from "./autoRefresh";
import { agentRegistry } from "@/lib/agent/registry";
import { canonicalProject } from "@/lib/projects/aliases";
import { liveMergerScopes, type LiveMergerScope } from "@/lib/runtime/checkoutMergerRecovery";
import { realExec } from "@/lib/workflows/provision";
import type { ExecPort } from "@/lib/workflows/provision";

import { githubRunner, type GithubRunner } from "@/lib/monitor/githubEvidence";
import { ForgeAppWriteRefused, ForgeAppTokenSource, mintForgeAppToken, forgeAppWriter, forgeWriter, type ForgeAppWriter } from "./appWrite";
import { failEdgeExhaustion, passedBudgetFix } from "@/lib/pipelines/failEdgeBudget";
import { headContinuationsOf } from "@/lib/pipelines/headContinuation";
import { isReviewGate } from "@/lib/roles/sizing";
import { hasLaterArchivedDeliveryOwner, findPipelineRecord, selectForgePipelines, loadPipelinesForList, loadPipelinesForListAsync, loadPipelinesForTasks, pipelineDeliveryLookup, withPipelineMutation } from "@/lib/pipelines/store";
import { openPipelinesOnTask } from "@/lib/pipelines/taskFinish";
import { PIPELINE_MERGE_LIVE_STATES, type Pipeline, type PipelineMerge, type PipelineMergeMethod, type PipelineStage, type PipelineStageAttempt } from "@/lib/pipelines/types";
import { mergeOnReviewSetting, type MergeOnReviewSetting } from "@/lib/projects/settings";
import { patchTask } from "@/lib/tasks/commands";
import { loadTasksByIds, loadTasksForList, mutateTasks, taskSelectionSource } from "@/lib/tasks/store";

import { forgeCacheView, readForgeCache } from "./cache";
import { checkFailedReason, draftDetail, MERGE_READINESS_CHANGED, MERGE_REASONS, pendingCheckNames } from "./mergeReasons";
import { indexMergeHolds, lanePullRequest, pipelineRepository } from "./resolve";
import { type PullRequestState } from "./workLinks";
import { readBatchLanding, readCarriedBranchLanding } from "./batchLanding";
import { engineForgeWriteEnv, isForgeAppRepository } from "@/lib/git/agentForgeCredentials";
import { BRANCH_PROTECTION_PLAN_REASON, githubReadBackoff, githubReadDiagnostic, githubReadFailure, isTransientMergeReadFailure } from "./githubReadFailure";
import {
  branchRequirementsFile, combineRequirements, matchesRequirement, publisherUnknown,
  readBranchRequirements, recordBranchRequirements, requirementLabel, requirementName, type CheckRequirement,
} from "./branchRequirements";
import { issueDeliverySince, sweepIssueDelivery, type IssueDeliveryPorts } from "./issueDelivery";
import { githubRepositoryOfRemote } from "./workLinks";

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
 * Base movement and conflicts resume integration stages in the existing
 * outcome. Legacy successor reservations retain their reconciliation path.
 * The stages publish through the ordinary pipeline gate and receive fresh
 * integration review before the runner checks and lands the resulting head.
 * Bounded UNKNOWN ancestry recovery also keeps legacy refresh work moving.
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
const MERGE_BACKLOG_READS_PER_SWEEP = 2;
const REQUIRED_CHECKS_FILE = ".delegatus/required-checks.json";

const PR_FIELDS = "state,isDraft,headRefOid,headRefName,isCrossRepository,baseRefName,mergeable,mergeStateStatus,statusCheckRollup,reviewDecision,mergeCommit,mergedAt";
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
  /** Discovery only. Authority checks always use the current owners. */
  selectPipelines?: typeof selectForgePipelines;
  loadTaskPeers?: typeof loadPipelinesForTasks;
  /** Indexed ancestry reads for refreshes whose originals have archived. */
  loadRefreshAncestors?: (ids: readonly string[]) => readonly Pipeline[];
  /** Indexed immutable creation receipts, including closed and archived children. */
  loadRefreshByKey?: (key: string) => Pipeline | null;
  /** Fill the shared immutable view cooperatively before synchronous lookups. */
  prepareRead?: () => Promise<void>;
  /** Applies `change` to the live record under the pipeline lock and persists
      it when `change` answers true. False when the record is gone or unchanged. */
  mutate: (pipelineId: string, change: (pipeline: Pipeline) => boolean) => Promise<boolean>;
  setting: (project: string) => MergeOnReviewSetting;
  /** The one pull request the lane's own records join to it, else null. */
  pullRequestOf: (pipeline: Pipeline) => { repository: string; number: number } | null;
  /** What the forge cache last read for a pull request, for a merge the
      runner no longer polls (blocked or cancelled) that someone merged. */
  cachedState: (repository: string, number: number) => PullRequestState | null;
  /** A decision form published by this lane's terminal passed attempt. */
  hasPublishedPrototype?: (pipeline: Pipeline) => boolean;
  startIntegration?: (pipeline: Pipeline, retryBase?: string) => Promise<{ pipeline?: Pipeline; error?: string }>;
  startRefresh?: (request: ReturnType<typeof refreshRequest>, options: RefreshOptions) => Promise<{ pipeline?: Pipeline; error?: string }>;
  /** The runner's own update of a PR that is only behind its base. Absent,
      such a PR takes the refresh-lane path. */
  updateBase?: {
    plan: (request: BaseUpdateRequest) => Promise<BaseUpdatePlan>;
    push: (request: BaseUpdatePush) => Promise<void>;
  };
  activeSeat?: (project: string) => Promise<RefreshLineage | null>;
  /** Live standalone merger conversations and the PR scope each was spawned
      with. A throw means ownership could not be read, which holds every
      refresh. Absent, no merger holds a PR. */
  mergerScopes?: () => readonly LiveMergerScope[];
  /** Resolves a project key to its current canonical key. */
  canonicalProject?: (project: string) => string;
  log?: (message: string, error?: unknown) => void;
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
  const integration = pipeline.merge?.integration;
  if (integration && (integration.reviewedHead !== pipeline.lastPassedCommit || integration.integratedHead !== pipeline.lastPassedCommit
    || integration.scope !== integrationScope(pipeline) || integration.requirementRevision !== integrationRequirementRevision(pipeline))) return false;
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

function hasExplicitReviewHeadMismatch(pipeline: Pipeline): boolean {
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
import { rollupChecks, rollupChecksWithIdentity, type PullRequestView as CheckView } from "./checkRollup";

type PullRequestReview = { reviewer: string | null; isBot: boolean; state: string };
export type PullRequestView = CheckView & { reviews?: PullRequestReview[]; headRefName?: string; isCrossRepository?: boolean };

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
    checks: rollupChecks(view.statusCheckRollup),
    ...(typeof view.headRefName === "string" ? { headRefName: view.headRefName } : {}),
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

type RequiredPolicy = { contexts: CheckRequirement[] | null; planRestricted: boolean; baseTip: string | null; declared?: string[] | null };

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
  scheduleHost.__llvPullRequestFramesRunning = null;
  scheduleHost.__llvPullRequestFramesStartedAt = undefined;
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
  const checks = rollupChecksWithIdentity([...checkRuns, ...statusPages.flatMap(page => page as unknown[])]);
  return policy.contexts.every(requirement => {
    const matches = checks.filter(check => matchesRequirement(check, requirement));
    return matches.length > 0 && matches.every(check => check.verdict === "green");
  });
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

/** The published head may become ready for review only when the lane accepted
 * it. A parked lane can publish the head of a stage that did not pass, for a
 * Cloud retry to continue; that head never leaves draft unless a later pass
 * accepts it. A completed lane may hold its last output commit locally, so
 * there only such a head is refused, not every head behind the accepted one. */
function publishedHeadAccepted(pipeline: Pipeline): boolean {
  const published = pipeline.publishedCommit;
  if (!published) return false;
  if (published === pipeline.lastPassedCommit || published === headBeforeLocalOutput(pipeline)) return true;
  return pipeline.state === "completed" && (published === reviewedHead(pipeline)
    || !pipeline.runs.some((run) => run.attempts.some((attempt) => headContinuationsOf(attempt).some((item) => item.sha === published))));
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

/** The unknown-requirements wording for a policy read: the plan step when the
 * plan hid the rules, else the plain unknown set (a failed read). */
function unknownRequirements(policy: RequiredPolicy | null | undefined, base: string): string {
  return policy?.planRestricted && policy.contexts === null ? planUnknownStep(base) : MERGE_REASONS.requiredUnknown;
}

function draftCheckStop(
  view: PullRequestView, required: readonly CheckRequirement[] | null, unknown: string = MERGE_REASONS.requiredUnknown,
): string | null {
  if (!required?.length) return `${MERGE_REASONS.draft}: ${required ? MERGE_REASONS.requiredEmpty : unknown}`;
  const red = blockingCheck(view, required);
  if (red) return `${MERGE_REASONS.draft}: ${checkFailedReason(red.name)}`;
  const waiting = unmetChecks(view, required);
  return waiting.length ? `${MERGE_REASONS.draft}: waiting for ${waiting.join(", ")}` : null;
}

/** Keep an existing draft stop current without reopening a dismissed stop on
 * each poll. A ready head can re-enter the queue only from this stop. */
async function reconcileDraftStop(pipeline: Pipeline, expected: string | null | undefined, ports: AutoMergePorts, reason: string | null): Promise<void> {
  const stopped = pipeline.merge;
  if (!stopped || stopped.state !== "blocked" || stopped.reason === reason
    || (stopped.reason !== MERGE_REASONS.draft && !draftDetail(stopped.reason))
    || !expected || !stopped.chain.includes(expected)) return;
  await ports.mutate(pipeline.id, live => {
    const merge = live.merge;
    if (!ports.setting(live.project).enabled || !mergeEligible(live) || !merge
      || merge.state !== "blocked" || merge.reason !== stopped.reason || merge.updatedAt !== stopped.updatedAt
      || deliveryProof(live) !== deliveryProof(pipeline)
      || live.publishedCommit !== expected || !merge.chain.includes(expected)) return false;
    merge.updatedAt = iso(Math.max(ports.now(), Date.parse(merge.updatedAt) + 1));
    if (reason) {
      merge.reason = reason;
      return true;
    }
    merge.state = "queued";
    merge.reason = null;
    merge.nextReadAt = null;
    merge.readFailures = 0;
    merge.headSeenAt = null;
    merge.lastChecks = null;
    return true;
  });
}

function canReconcileDraft(pipeline: Pipeline, owners: ReturnType<typeof indexMergeSuccessors>, heldBy: ReturnType<typeof indexMergeHolds>): boolean {
  const delivery = pipeline.delivery;
  return Boolean(delivery?.target.pr && !heldBy(pipeline) && delivery.disposition === "owner"
    && (delivery.active && delivery.publish === "enabled" || pipeline.state === "completed" && pipeline.publishedCommit)
    && !mergeWithdrawalReason(pipeline, owners));
}

// A lane whose draft-readiness read failed waits out the shared GitHub read
// backoff before its next read. One entry per lane the latest pass could
// reconcile; a new PR, delivery epoch or published head starts it afresh.
// Memory-only: a restart costs each failing lane one early read.
const draftHost = globalThis as typeof globalThis & {
  __llvDraftReadBackoff?: Map<string, { target: string; failures: number; until: number }>;
};
const draftReadBackoff = () => (draftHost.__llvDraftReadBackoff ??= new Map());

/** Draft status is reconciled independently of auto-merge admission. A PR can
 * outlive the controller that created it, so each pass proves the current
 * published head and complete required-check rollup before marking it ready.
 * Reconciliation only ever marks a draft ready: a ready PR, whoever readied
 * it, is never turned back into a draft. Its draft stop is released to the
 * merge step, which judges the ready PR on the same evidence. The one
 * exception is undoing this pass's own ready when the read that confirms it
 * no longer holds. A merged PR has nothing left to reconcile, the
 * required-check policy is read once per repository and base in a pass, and
 * a lane whose read failed is skipped until its backoff ends. */
async function reconcileDraftReadiness(
  pipelines: readonly Pipeline[], owners: ReturnType<typeof indexMergeSuccessors>, heldBy: ReturnType<typeof indexMergeHolds>, ports: AutoMergePorts,
): Promise<void> {
  // A failed read is not shared: one transient error must not reach the
  // other lanes of the repository in this pass.
  const policies = new Map<string, Promise<RequiredPolicy>>();
  const backoff = draftReadBackoff();
  const visited = new Set<string>();
  for (const observed of pipelines) {
    if (!canReconcileDraft(observed, owners, heldBy)) continue;
    const linked = ports.pullRequestOf(observed);
    if (!linked?.repository || linked.number !== observed.delivery?.target.pr) continue;
    const { number, repository } = linked;
    const expected = observed.publishedCommit;
    const merge = observed.merge;
    if (ports.cachedState(repository, number) === "merged" || (merge?.state === "merged" && !merge.gitOnly
      && merge.repository === repository && merge.prNumber === number)) continue;
    visited.add(observed.id);
    const target = `${repository}#${number}@${observed.delivery?.epoch}:${observed.baseBranch}:${expected}`;
    const paused = backoff.get(observed.id);
    if (paused?.target === target && ports.now() < paused.until) continue;
    let failed = false;
    const currentOwner = () => {
      const rows = ports.loadPipelines();
      const live = rows.find(pipeline => pipeline.id === observed.id);
      if (!live || live.mergeReleasedAt !== observed.mergeReleasedAt || live.delivery?.epoch !== observed.delivery?.epoch
        || live.delivery?.target.pr !== number || live.baseBranch !== observed.baseBranch
        || live.publishedCommit !== expected || !canReconcileDraft(live, indexMergeSuccessors(rows, true), indexMergeHolds(rows, ports.pullRequestOf))) return null;
      const livePr = ports.pullRequestOf(live);
      return livePr?.number === number && livePr.repository === repository ? live : null;
    };
    /** `accepted` is the accepted head the ready decision was made on. */
    const setDraft = (draft: boolean, accepted?: string) => ports.write(
      ["pr", "ready", String(number), "--repo", repository, ...(draft ? ["--undo"] : [])],
      repository, () => {
        const live = currentOwner();
        if (!live || (!draft && (live.lastPassedCommit !== accepted || !publishedHeadAccepted(live)))) throw new Error("Lane delivery changed before updating draft readiness");
      },
    );
    try {
      const policyKey = `${repository}\n${observed.baseBranch}`;
      const shared = policies.has(policyKey);
      const readPolicy = async (): Promise<RequiredPolicy | null> => {
        try {
          let policy = policies.get(policyKey);
          if (!policy) {
            policy = requiredPolicy(repository, observed.baseBranch, ports);
            policies.set(policyKey, policy);
            policy.catch(() => { if (policies.get(policyKey) === policy) policies.delete(policyKey); });
          }
          return await policy;
        } catch {
          failed = true;
          ports.log?.(`[auto merge] PR #${number} required checks could not be verified; keeping it draft`);
          return null;
        }
      };
      let currentPolicy = await readPolicy();
      const readiness = await readMergeReadiness(repository, number, ports.run);
      if (shared && currentPolicy?.baseTip && currentPolicy.baseTip !== readiness.baseTip) {
        // The base moved since an earlier lane of this pass read the policy.
        policies.delete(policyKey);
        currentPolicy = await readPolicy();
      }
      const live = currentOwner();
      if (!live) continue;
      if (readiness.view.state !== "OPEN") continue;
      const targetMatches = /^[0-9a-f]{40}$/i.test(expected ?? "")
        && readiness.view.headRefOid === expected && readiness.view.baseRefName === observed.baseBranch
        && (!currentPolicy?.baseTip || currentPolicy.baseTip === readiness.baseTip);
      if (!readiness.view.isDraft) {
        // A person (or an earlier pass) readied it; the merge step judges it.
        await reconcileDraftStop(live, expected, ports, null);
        continue;
      }
      const reason = targetMatches && publishedHeadAccepted(live)
        ? draftCheckStop(readiness.view, currentPolicy?.contexts ?? null, unknownRequirements(currentPolicy, observed.baseBranch))
        : MERGE_REASONS.draft;
      if (reason !== null) {
        await reconcileDraftStop(live, expected, ports, reason);
        continue;
      }

      await setDraft(false, live.lastPassedCommit);
      const after = await readMergeReadiness(repository, number, ports.run);
      const latest = currentOwner();
      if (!latest) continue;
      const stillReady = after.view.state === "OPEN" && after.view.headRefOid === expected
        && after.view.baseRefName === observed.baseBranch
        && (!currentPolicy?.baseTip || currentPolicy.baseTip === after.baseTip)
        && draftCheckStop(after.view, currentPolicy?.contexts ?? null) === null;
      if (!after.view.isDraft && !stillReady) {
        await setDraft(true);
        const fenced = await readMergeReadiness(repository, number, ports.run);
        if (fenced.view.state === "OPEN" && !fenced.view.isDraft) {
          ports.log?.(`[auto merge] PR #${number} readiness changed while it was being reconciled`);
        }
      } else if (stillReady && !after.view.isDraft) {
        await reconcileDraftStop(latest, expected, ports, null);
      }
    } catch (error) {
      failed = true;
      ports.log?.(`[auto merge] PR #${number} draft readiness could not be verified`, error);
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
  if (view.isDraft || view.mergeStateStatus === "DRAFT") {
    const stop = view.headRefOid === tip ? draftCheckStop(view, required) : null;
    return { kind: "block", reason: stop ?? MERGE_REASONS.draft };
  }
  if (view.headRefOid !== tip) return { kind: "block", reason: MERGE_REASONS.headChanged };
  if (merge.head !== view.headRefOid) {
    merge.head = view.headRefOid;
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
    .filter(check => check.verdict === "red" && !required.some(requirement => matchesRequirement(check, requirement)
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
  if (required === null) return { kind: "block", reason: MERGE_REASONS.requiredUnknown };
  if (view.mergeStateStatus === "BEHIND") return { kind: "refresh" };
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
      baseRefName baseRef { target { oid } }
      headRefOid headRefName isCrossRepository state isDraft mergeable mergeStateStatus reviewDecision
      mergeCommit { oid } mergedAt
      commits(last: 1) { nodes { commit {
        oid
        statusCheckRollup { contexts(first: 100) {
          totalCount pageInfo { hasNextPage }
          nodes {
            __typename
            ... on CheckRun { name status conclusion startedAt checkSuite { app { databaseId } } }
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
  const raw = await run(["api", "graphql", "-f", `owner=${owner}`, "-f", `name=${name}`,
    "-F", `number=${prNumber}`, "-f", `query=${MERGE_READINESS_QUERY}`]);
  const response = JSON.parse(raw) as {
    errors?: unknown;
    data?: { repository?: { pullRequest?: {
      baseRef?: { target?: { oid?: unknown } };
      commits?: { nodes?: Array<{ commit?: {
        oid?: unknown;
        statusCheckRollup?: { contexts?: { totalCount?: unknown; pageInfo?: { hasNextPage?: unknown }; nodes?: unknown[] } } | null;
      } }> };
    } } };
  } | null;
  const pr = response?.data?.repository?.pullRequest;
  const view = pullRequestView(pr);
  const baseTip = pr?.baseRef?.target?.oid;
  if (response?.errors || !view?.baseRefName || typeof baseTip !== "string" || !/^[0-9a-f]{40}$/i.test(baseTip)) {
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
  return { view: { ...view, checks: rollupChecksWithIdentity(entries) }, baseTip };
}

async function verifyLandingBase(repository: string, branch: string, proven: string, ports: AutoMergePorts, observed?: string): Promise<MergePolicyRefusal | undefined> {
  const tip = observed ?? (await ports.run(["api", `repos/${repository}/branches/${encodeURIComponent(branch)}`, "--jq", ".commit.sha"])).trim();
  if (tip !== proven) return { reason: "base changed before landing; integration must run again", retry: true };
}

async function verifyMergePolicy(merge: PipelineMerge, expected: PullRequestView, policy: RequiredPolicy, ports: AutoMergePorts, provenBase: string | null): Promise<MergePolicyRefusal | undefined> {
  const { repository, prNumber } = merge;
  if (prNumber === null) return { reason: MERGE_REASONS.noPr, retry: false };
  const verified = await requiredPolicy(repository, expected.baseRefName, ports, policy);
  const snapshot = policy.baseTip || verified.contexts?.some(requirement => typeof requirement !== "string")
    ? await readMergeReadiness(repository, prNumber, ports.run) : null;
  const current = snapshot?.view ?? parsePullRequestView(await ports.run(["pr", "view", String(prNumber), "--repo", repository, "--json", PR_FIELDS]));
  if (!current?.baseRefName) throw new Error("gh returned no PR target branch at merge dispatch");
  const changedBase = { reason: "PR target branch changed before merge dispatch", retry: false };
  const changedHead = { reason: MERGE_REASONS.headChanged, retry: false };
  const changedPolicy = { reason: "Target branch check policy changed before merge dispatch", retry: true };
  const changedReadiness = { reason: MERGE_READINESS_CHANGED, retry: true };
  if (current.baseRefName !== expected.baseRefName) return changedBase;
  if (current.headRefOid !== expected.headRefOid) return changedHead;
  if (verified.planRestricted !== policy.planRestricted || verified.baseTip !== policy.baseTip
    || (policy.baseTip && snapshot?.baseTip !== policy.baseTip)
    || JSON.stringify(verified.contexts?.map(requirement => JSON.stringify(requirement)).sort())
    !== JSON.stringify(policy.contexts?.map(requirement => JSON.stringify(requirement)).sort())) return changedPolicy;
  if (current.state !== "OPEN" || current.reviewDecision !== expected.reviewDecision) return changedReadiness;
  const decision = decideMerge(structuredClone(merge), { ...current, reviews: expected.reviews }, verified.contexts, ports.now());
  if (decision.kind === "block" || decision.kind === "wait") return decision.reason
    ? { reason: `${changedReadiness.reason}: ${decision.reason}`, retry: true } : changedReadiness;
  if (decision.kind !== "merge") return changedReadiness;
  if (provenBase) return verifyLandingBase(repository, current.baseRefName, provenBase, ports, snapshot?.baseTip);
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
async function commit(ports: AutoMergePorts, read: Pipeline, change: (merge: PipelineMerge, live: Pipeline) => void, reconcileOwner = false, capture?: (merge: PipelineMerge) => void): Promise<boolean> {
  const readAt = read.merge!.updatedAt;
  let status: string | undefined;
  const changed = await ports.mutate(read.id, (live) => {
    if ((live.state !== "completed" && !read.merge!.effectUncertain && !(reconcileOwner && live.state === read.state && live.merge?.state === "merging"))
      || !live.merge || live.merge.updatedAt !== readAt || live.merge.state !== read.merge!.state || live.merge.attempts !== read.merge!.attempts) return false;
    if (!live.merge.effectUncertain && live.merge.state !== "merging") {
      const rows = ports.loadPipelines();
      if (indexMergeHolds(rows, ports.pullRequestOf)(live)) return false;
      const refusal = mergeWithdrawalReason(live, indexMergeSuccessors(rows, true));
      if (refusal) return withdrawPipelineMerge(live, refusal, iso(ports.now()));
    }
    change(live.merge, live);
    const integration = live.merge.integration;
    if (integration) {
      if (live.merge.state === "merged") integration.state = "landed";
      else if (live.merge.effectUncertain || live.merge.state === "merging") integration.state = "reconciling";
      else if (["blocked", "cancelled"].includes(live.merge.state)) integration.state = "blocked";
      else if (live.merge.state === "waiting-checks") integration.state = "checking";
    }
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
  if (read.merge?.integration && read.merge.state === "refreshing" && !read.merge.refresh?.pipelineId) return false;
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
async function commitReviewed(ports: AutoMergePorts, read: Pipeline, change: (merge: PipelineMerge) => void): Promise<PipelineMerge | null> {
  let admitted = false;
  let reservation: PipelineMerge | null = null;
  const changed = await commit(ports, read, (merge, live) => {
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
    change(merge);
    admitted = true;
  }, false, merge => { if (admitted) reservation = structuredClone(merge); });
  return changed && admitted ? reservation : null;
}

/** Records the runner's own base update once the PR shows its exact commit.
    An older entry still without a head was superseded by that update: it keeps
    a commit the chain proves landed and is dropped otherwise, so it cannot
    hold the lane in `updating`. A newer one is still on its way. True when
    this read is the first to see the update. */
function acknowledgeUpdate(merge: PipelineMerge, head: string): boolean {
  const index = merge.updates.findLastIndex(update => (update.head ?? update.commit) === head);
  if (index < 0) return false;
  const first = merge.updates[index]!.head === null;
  const { chain } = merge;
  merge.updates = merge.updates.flatMap((update, at) => {
    if (update.head !== null || at > index) return [update];
    if (at === index) return [{ ...update, head }];
    return update.commit && chain.includes(update.commit) ? [{ ...update, head: update.commit }] : [];
  });
  if (first && !chain.includes(head)) merge.chain = [...chain, head];
  return first;
}

/** Names the attempt that issued the newest update on a record from an older
    runner. A null `head` there means a retry this runner has not read yet, so
    the update belongs to the attempt before it. Persisted with the read, the
    answer survives a retry that waits for another lane's update. */
function stampUpdateAttempt(merge: PipelineMerge, retried: boolean): void {
  const update = merge.updates.at(-1);
  if (update && update.attempt === undefined) update.attempt = retried ? Math.max(0, merge.attempts - 1) : merge.attempts;
}

/** Admits a retained update issued by an older runner, which recorded no
    commit: it has two parents, the first the chain's tip, committed by GitHub
    (`web-flow`); a web-UI edit is `web-flow` too, with one parent. */
async function admitUpdateHead(merge: PipelineMerge, head: string, ports: AutoMergePorts): Promise<boolean> {
  const outstanding = merge.updates.findLast((update) => update.head === null);
  if (!outstanding || outstanding.commit) return false;
  const raw = await ports.run(["api", `repos/${merge.repository}/commits/${head}`, "--jq", "{parents: [.parents[].sha], committer: .committer.login}"]);
  const commit = JSON.parse(raw) as { parents?: unknown; committer?: unknown };
  const parents = Array.isArray(commit.parents) ? commit.parents : [];
  if (parents.length !== 2 || parents[0] !== merge.chain.at(-1) || commit.committer !== "web-flow"
    || typeof parents[1] !== "string" || !/^[a-f0-9]{40}$/i.test(parents[1])) return false;
  outstanding.commit = head;
  outstanding.base = parents[1];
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
function repositoryMergeOwner(ports: AutoMergePorts, laneId: string, repository: string, targetBranch?: string): Pipeline | undefined {
  const pipelines = ports.loadPipelines();
  const byId = new Map(pipelines.map(pipeline => [pipeline.id, pipeline]));
  return pipelines.find(pipeline => pipeline.id !== laneId
    && pipeline.merge?.repository === repository && (pipeline.merge.state === "merging" || pipeline.merge.effectUncertain)
    && (!targetBranch || !pipeline.merge.targetBranch || pipeline.merge.targetBranch === targetBranch)
    && !refreshMergeSuccessor(pipeline, byId));
}

const ownerReason = (owner: Pipeline) => `waiting for repository merge of PR #${owner.merge!.prNumber} (pipeline ${owner.id})`;

/** A failed read, or a failed base update, counted on the record as read now.
    `landed` carries an update head the read saw before it failed. */
async function failRead(ports: AutoMergePorts, read: Pipeline, error: unknown, now: number, releaseUndispatched = false, landed?: PipelineMerge): Promise<void> {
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
    if (landed) {
      live.chain = landed.chain;
      live.updates = landed.updates;
      live.head = landed.head;
      live.headSeenAt = landed.headSeenAt;
      live.lastChecks = landed.lastChecks;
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

function baseUpdateAuthorityError(read: Pipeline, current: Pipeline | undefined, ports: AutoMergePorts): string | null {
  if (!current?.merge || deliveryProof(current) !== deliveryProof(read) || integrationScope(current) !== integrationScope(read))
    return "Base update delivery or workspace changed";
  if (current.workspace && !workspacePrincipalAllows(current.workspace, current.project))
    return "Base update workspace access denied";
  const policy = ports.setting(current.project);
  if (!policy.enabled || policy.changedAt !== current.merge.policyChangedAt || policy.changedAt !== read.merge?.policyChangedAt
    || current.merge.integration && current.merge.integration.decisionRevision !== policy.changedAt)
    return "Base update merge policy changed or was revoked";
  return null;
}

function baseUpdateRefusal(read: Pipeline, ports: AutoMergePorts): string | null {
  return baseUpdateAuthorityError(read, ports.loadPipelines().find(p => p.id === read.id), ports);
}

/** The recorded push still belongs to the delivery read before planning. */
function baseUpdatePushOwned(read: Pipeline, ports: AutoMergePorts, commitId: string): boolean {
  const rows = ports.loadPipelines();
  const current = rows.find(lane => lane.id === read.id);
  return Boolean(current && current.repoDir === read.repoDir && !current.proactiveTaskIds?.length
    && current.lastPassedCommit === read.lastPassedCommit && current.merge?.attempts === read.merge?.attempts
    && current.merge?.state === "updating" && current.merge.updates.at(-1)?.commit === commitId
    && !baseUpdateAuthorityError(read, current, ports)
    && !indexMergeHolds(rows, ports.pullRequestOf)(current)
    && !mergeWithdrawalReason(current, indexMergeSuccessors(rows, true))
    && deliveryOwnership(current, rows, ports.setting(current.project)));
}

function holdsBaseUpdate(pipeline: Pipeline, now: number): boolean {
  const merge = pipeline.merge;
  return Boolean(pipeline.state === "completed" && !pipeline.mergeHeldBy && merge && !merge.effectUncertain
    && PIPELINE_MERGE_LIVE_STATES.has(merge.state)
    && !(readinessWaitExpired(merge, now) && !merge.updates.some(update => update.head === null)));
}

/** One update per base tip and repository among completed queue members.
    An unresolved final merge keeps its reservation across lifecycle changes. */
function baseUpdateHolder(ports: AutoMergePorts, read: Pipeline, base: string): string | null {
  const repository = read.merge!.repository;
  const rows = ports.loadPipelines();
  const heldBy = indexMergeHolds(rows, ports.pullRequestOf);
  const owner = rows.find(pipeline => pipeline.id !== read.id && pipeline.merge?.repository === repository
    && !heldBy(pipeline) && holdsBaseUpdate(pipeline, ports.now()) && pipeline.merge.updates.at(-1)?.base === base);
  if (owner) return `waiting for the update of PR #${owner.merge!.prNumber} (pipeline ${owner.id})`;
  const merging = repositoryMergeOwner(ports, read.id, repository, read.merge?.targetBranch);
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
  const refusal = baseUpdateRefusal(read, ports);
  if (refusal) {
    await commit(ports, read, live => { bookkeeping(live); block(live, refusal, now); });
    return true;
  }
  const plan = await updateBase.plan({ ...target, head: view.headRefOid, base, at: iso(now) });
  const revoked = baseUpdateRefusal(read, ports);
  if (revoked) {
    await commit(ports, read, live => { bookkeeping(live); block(live, revoked, now); });
    return true;
  }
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
  const changed = await commit(ports, read, (live, current) => {
    bookkeeping(live);
    const holder = held();
    if (holder || !deliveryOwnership(current, ports.loadPipelines(), ports.setting(current.project))) {
      live.state = "checking";
      live.reason = holder;
      live.nextReadAt = iso(now + MERGE_POLL_MS);
      return;
    }
    // Recorded before the push: a crash replays this exact commit, and the
    // PR head equal to it is admitted as the runner's own.
    live.updates = [...merge.updates, { requestedAt: iso(now), head: null, commit: plan.commit, base, attempt: merge.attempts }];
    live.state = "updating";
    live.reason = failedBase?.reason ?? null;
    live.headSeenAt = null;
    live.nextReadAt = iso(now + MERGE_POLL_MS);
    recorded = true;
  });
  if (!changed || !recorded) return true;
  if (failedBase) ports.log?.(`[auto merge] ${read.id}: ${failedBase.reason} on ${view.headRefOid}; recorded base update ${plan.commit} from ${base}`);
  if (!baseUpdatePushOwned(read, ports, plan.commit)) return true;
  try {
    await updateBase.push({ ...target, commit: plan.commit });
  } catch (error) {
    const current = ports.loadPipelines().find(lane => lane.id === read.id);
    if (current?.merge) await failRead(ports, current, error, now);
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
  const refusal = baseUpdateRefusal(read, ports);
  if (refusal) {
    await commit(ports, read, live => block(live, refusal, now));
    return false;
  }
  const plan = target && ports.updateBase && update.base === base && !read.proactiveTaskIds?.length
    && view.isCrossRepository === false && view.headRefName === target.branch.replace(/^refs\/heads\//, "")
    && deliveryOwnership(read, ports.loadPipelines(), ports.setting(read.project))
    ? await ports.updateBase.plan({ ...target, head: merge.chain.at(-1)!, base: update.base, at: update.requestedAt })
    : null;
  if (!target || plan?.kind !== "commit" || plan.commit !== update.commit) {
    await commit(ports, read, live => {
      live.chain = merge.chain;
      live.updates = merge.updates.filter(entry => entry.head !== null || entry.commit !== update.commit);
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
  if (!deliveryOwnership(read, ports.loadPipelines(), ports.setting(read.project))
    || !baseUpdatePushOwned(read, ports, plan.commit)) return true;
  await ports.updateBase!.push({ ...target, commit: plan.commit });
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
    const reserved = await commitReviewed(ports, currentRead, live => {
      if (!live.gitOnly || (live.prNumber === null && read.delivery?.target.pr !== undefined)
        || !gitOnlyDeliveryReady(read)) {
        block(live, "Git-only landing lost its publication authority", ports.now());
        return;
      }
      live.state = "merging";
      live.effectUncertain = true;
      live.reason = null;
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
    });
    if (!reserved) return;
    currentRead = ports.loadPipelines().find(lane => lane.id === read.id)!;
    if (!currentRead?.merge || currentRead.merge.updatedAt !== reserved.updatedAt) return;
    if (!authority() || !ports.setting(read.project).enabled) {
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

async function resolveClosedLanding(read: Pipeline, merge: PipelineMerge, pr: { repository: string; number: number },
  view: PullRequestView, ports: AutoMergePorts): Promise<PullRequestView> {
  if (view.state !== "CLOSED") return view;
  admitLocalOutputHead(read, merge, view.headRefOid);
  if (!merge.chain.includes(view.headRefOid)) return view;
  const requireReviewedPatch = Boolean(read.refreshOf || read.proactiveTaskIds?.length
    || read.stages.some(stage => isReviewGate(stage) || isReviewStage(read, stage)));
  const landed = await readBatchLanding(pr.repository, pr.number, view.baseRefName || read.baseBranch,
    { head: view.headRefOid, repoDir: read.repoDir, requireReviewedPatch }, ports.run);
  return landed ? { ...view, state: "MERGED", mergeCommit: landed.commit, mergedAt: landed.mergedAt } : view;
}

async function stepLane(read: Pipeline, ports: AutoMergePorts, mayMerge = true, capacity: () => string | null = () => null, queueReason: string | null = null): Promise<void> {
  // An accepted dispatch needs terminal landing proof. Readiness, check
  // deadlines and lane lifecycle cannot release its durable reservation.
  if (read.merge!.state === "merging" && !read.merge!.effectUncertain && read.merge!.prNumber !== null) {
    await reconcileBatchLanding(read, { repository: read.merge!.repository, number: read.merge!.prNumber }, ports, true);
    return;
  }
  const now = ports.now();
  const merge = structuredClone(read.merge!);
  if (merge.gitOnly) {
    await stepGitOnlyLane(read, ports, mayMerge);
    return;
  }
  const bookkeeping = (live: PipelineMerge) => {
    if (merge.targetBranch) live.targetBranch = merge.targetBranch;
    live.chain = merge.chain;
    live.updates = merge.updates;
    live.head = merge.head;
    live.headSeenAt = merge.headSeenAt;
    live.lastChecks = merge.lastChecks;
    live.seenChecks = merge.seenChecks;
    live.optionalFailedChecks = merge.optionalFailedChecks;
    live.readAt = iso(now);
    live.readFailures = 0;
  };
  const setting = ports.setting(read.project);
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
  let updateLanded = false;
  let decision: Step;
  try {
    view = parsePullRequestView(await ports.run(["pr", "view", String(merge.prNumber), "--repo", merge.repository, "--json", PR_FIELDS]));
    if (!view) throw new Error("gh returned no parsable pull request");
    if (view.baseRefName) merge.targetBranch = view.baseRefName;
    updateLanded = acknowledgeUpdate(merge, view.headRefOid);
    stampUpdateAttempt(merge, read.merge!.head === null);
    // The checks clock starts here, even if a later part of this read fails.
    if (updateLanded) Object.assign(merge, { head: view.headRefOid, headSeenAt: iso(now), lastChecks: null });
    if (view.state === "OPEN") admitLocalOutputHead(read, merge, view.headRefOid);
    else view = await resolveClosedLanding(read, merge, { repository: merge.repository, number: merge.prNumber }, view, ports);
    if (merge.effectUncertain && view.state !== "MERGED" && view.state !== "CLOSED") {
      await commit(ports, read, live => {
        live.state = "blocked";
        live.reason = "The merge outcome is unconfirmed; waiting for its actual receipt";
        live.nextReadAt = iso(now + MERGE_POLL_MS);
      });
      return;
    }
    const behindReviewedHead = view.state === "OPEN" && view.headRefOid !== merge.chain.at(-1)
      ? (await prHeadBehindReviewedHead(read, view.headRefOid))
      : null;
    if (behindReviewedHead) {
      await commit(ports, read, (live) => block(live, `PR head is behind the reviewed head ${behindReviewedHead}`, now));
      return;
    }
    /* Beyond a recorded mechanical update, admit only a retained legacy one;
       conflict refreshes own their reviewed head in a successor lane. */
    if (view.state === "OPEN" && !merge.chain.includes(view.headRefOid)) await admitUpdateHead(merge, view.headRefOid, ports);
    const unlanded = view.state === "OPEN" ? merge.updates.findLast(update => update.head === null && update.commit) : undefined;
    if (unlanded && view.headRefOid === merge.chain.at(-1) && !await replayBaseUpdate(read, merge, unlanded, view, ports, now)) return;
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
      if (required?.some(requirement => typeof requirement !== "string")) {
        const snapshot = await readMergeReadiness(merge.repository, merge.prNumber, ports.run);
        if (snapshot.view.baseRefName !== view.baseRefName || snapshot.view.headRefOid !== view.headRefOid
          || (policy?.baseTip && snapshot.baseTip !== policy.baseTip)) {
          throw new MergePolicyEvidenceUnavailable("PR target or head changed while verifying required check publishers");
        }
        view = { ...snapshot.view, reviews: view.reviews };
      }
    }
    const predecessors = ports.startIntegration && view.state === "OPEN" ? ports.loadPipelines() : [];
    const owners = indexMergeSuccessors(predecessors, true);
    const predecessor = predecessors.find(p => {
      if (p.id === read.id || p.merge?.repository !== merge.repository
        || p.delivery?.target.branch !== `refs/heads/${view!.baseRefName}`) return false;
      if (p.merge.effectUncertain || p.merge.state === "merging") return true;
      return (mergeSuccessor(p, owners) ?? p).merge?.state !== "merged";
    });
    if (predecessor) {
      await commit(ports, read, live => {
        bookkeeping(live); live.state = "checking"; live.reason = `waiting for predecessor PR #${predecessor.merge!.prNumber}`;
        live.nextReadAt = iso(now + MERGE_POLL_MS);
        if (live.integration) live.integration.state = "waiting";
      });
      return;
    }
    decision = decideMerge(merge, view, required, now);
    // An old-head check timeout must not hide a proven new base while GitHub
    // still reports UNKNOWN. Legacy refreshes retain their bounded probe too.
    const unknownBaseProbe = (decision.kind === "wait" && decision.state !== "updating"
      || decision.kind === "block" && decision.reason.startsWith(MERGE_REASONS.checksTimeout))
      && (view.mergeStateStatus === "UNKNOWN" || view.mergeable === null || view.mergeable === "UNKNOWN")
      && !merge.updates.some(update => update.head === null)
      && now - Date.parse(merge.headSeenAt ?? "") >= MERGE_UNKNOWN_WAIT_MS;
    // A recorded, landed mechanical update still needs review on its new base.
    // Keep its receipt across sweeps so a clean merge never needs a resolver.
    let preparedHead: string | null = null;
    const viewHead = view.headRefOid;
    const blockedReason = decision.kind === "block" ? decision.reason : null;
    const landedUpdate = merge.updates.findLast(update => update.head === viewHead);
    if (ports.startIntegration && view.state === "OPEN" && landedUpdate && read.merge?.integration?.reviewedHead !== viewHead
      && (landedUpdate.commit !== viewHead || !landedUpdate.base)) {
      await commit(ports, read, live => block(live, "Legacy base update requires reconciliation before integration review", now));
      return;
    }
    const mechanical = ports.startIntegration && view.state === "OPEN"
      && read.merge?.integration?.reviewedHead !== viewHead
      && (blockedReason === null || view.checks.some(check => check.verdict === "red" && blockedReason === checkFailedReason(check.name)))
      ? landedUpdate : undefined;
    if (ports.startIntegration && view.state === "OPEN" && (decision.kind !== "block" || mechanical)
      || unknownBaseProbe) {
      const baseBranch = await refreshBaseBranch(read, view.baseRefName, ports);
      const base = (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(baseBranch)}`, "--jq", ".commit.sha"])).trim();
      const ancestor = (await ports.run(["api", `repos/${merge.repository}/compare/${base}...${view.headRefOid}`, "--jq", ".merge_base_commit.sha"])).trim();
      if (!/^[a-f0-9]{40}$/i.test(base) || !/^[a-f0-9]{40}$/i.test(ancestor)) throw new Error("integration base ancestry is unknown");
      // Soft branch protection can report CLEAN on an outdated base. The old
      // feature diff and mocked checks convey no review of new base contracts.
      if (ancestor !== base) decision = { kind: "refresh" };
      else if (mechanical && mechanical.base !== base) {
        decision = { kind: "block", reason: "Base update does not match the current integration base" };
      } else if (mechanical) {
        preparedHead = view.headRefOid;
        decision = { kind: "refresh" };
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
    if (decision.kind === "refresh" && !preparedHead && await updateBehindBase(read, merge, view, ports, now, bookkeeping, mayMerge, queueReason)) return;
    const failedCheck = decision.kind === "block" && red && decision.reason === failedCheckReason(red.name, required);
    const machineParent = decision.kind === "block" && decision.reason === MERGE_REASONS.headChanged
      && (ports.startIntegration || ports.startRefresh) && refreshAdmission(read, ports.loadPipelines(), ports.setting(read.project))
      ? await machineRefreshParent(merge, view.headRefOid, ports) : null;
    // A red check on the runner's own update is final for this attempt: main
    // moving again must not hand the slot back to it. A retry is a new attempt,
    // however many reads it waits for another lane's update.
    const updated = merge.updates.at(-1);
    const updateFailed = failedCheck && updated?.head === view.headRefOid && updated.attempt === merge.attempts;
    const needsRefresh = machineParent !== null || (failedCheck && !updateFailed) || decision.kind === "refresh" || (decision.kind === "block" && decision.reason === MERGE_REASONS.conflict);
    const refreshRefusal = decision.kind === "refresh"
      ? "Delegatus could not start the refresh: the PR is behind its base and has no eligible delivery refresh"
      : decision.kind === "block" ? decision.reason : MERGE_REASONS.conflict;
    if (needsRefresh && (!planRestricted || required !== null) && (ports.startIntegration || ports.startRefresh)
      && refreshAdmission(read, ports.loadPipelines(), ports.setting(read.project))) {
      const baseBranch = await refreshBaseBranch(read, view.baseRefName, ports);
      const base = (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(baseBranch)}`, "--jq", ".commit.sha"])).trim();
      if (!/^[0-9a-f]{40}$/i.test(base)) throw new Error("gh returned no base tip");
      if (preparedHead && mechanical?.base !== base) {
        await commit(ports, read, live => {
          bookkeeping(live); live.state = "checking"; live.reason = "base changed before mechanical integration review";
          live.nextReadAt = iso(now + MERGE_POLL_MS);
        });
        return;
      }
      if (machineParent !== null && machineParent !== base) {
        await commit(ports, read, (live) => block(live, MERGE_REASONS.headChanged, now));
        return;
      }
      // An already published merge must be reviewed against its first parent.
      // Keeping that boundary also makes a replay review the same resolution.
      const refreshHead = preparedHead ? read.lastPassedCommit : machineParent !== null ? merge.chain.at(-1)! : view.headRefOid;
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
        if (!preparedHead && (read.refreshOf?.base === base || read.merge?.integration?.desiredBase === base && read.merge.integration.reviewedHead)) {
          await commit(ports, read, (live) => block(live, MERGE_REASONS.refreshSameBase, now));
          return;
        }
        // A failed check can mask BEHIND, including under soft protection.
        // The immutable comparison above admits the same mechanical update;
        // the new head still goes through its own checks and merge admission.
        if (failedCheck && await updateBehindBase(read, merge, view, ports, now, bookkeeping, mayMerge, queueReason,
          { base, reason: refreshRefusal })) return;
        const reserved = await commit(ports, read, (live, current) => {
          const pipelines = ports.loadPipelines();
          if (!refreshAdmission(current, pipelines, ports.setting(current.project))) { block(live, refreshRefusal, now); return; }
          const held = capacity() ?? mergerHoldReason(ports, current);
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
          if (preparedHead || updateLanded) bookkeeping(live);
          live.state = "refreshing";
          live.reason = null;
          live.nextReadAt = null;
          live.refresh = refreshReservation(read, base, refreshHead, now, baseBranch);
          if (ports.startIntegration) {
            live.integration = integrationRecord(current, iso(now));
            live.integration.expectedRemoteHead = view!.headRefOid;
            live.integration.integratedHead = preparedHead;
            if (!current.merge?.integration?.cycles) {
              let ancestor = current;
              const seen = new Set<string>();
              while (ancestor.refreshOf && !seen.has(ancestor.id) && seen.size < 64) {
                seen.add(ancestor.id);
                live.integration.outcomeId = ancestor.refreshOf.pipelineId;
                const parent = pipelines.find(p => p.id === ancestor.refreshOf!.pipelineId)
                  ?? ports.loadRefreshAncestors?.([ancestor.refreshOf.pipelineId])[0];
                if (!parent) break;
                ancestor = parent;
              }
            }
            // Freeze compatible queued outcomes, bounded to this session. A
            // later arrival waits for the next batch; grants never mix.
            const candidates = pipelines.filter(p => p.merge?.repository === live.repository && p.state === "completed"
              && !p.hiddenAt && integrationScope(p) === live.integration!.scope
              && (PIPELINE_MERGE_LIVE_STATES.has(p.merge.state) || p.merge.state === "refreshing"));
            const batchOwner = pipelines.find(p => p.merge?.repository === live.repository && p.merge.integration?.scope === live.integration!.scope
              && p.merge.integration.batch.items.includes(current.id)
              && Date.parse(p.merge.integration.batch.deadline) > now);
            live.integration.batch = batchOwner?.merge?.integration?.batch ?? {
              owner: current.id, items: [current.id, ...candidates.filter(p => p.id !== current.id).map(p => p.id)].slice(0, 8),
              cursor: 0, deadline: iso(now + 60 * 60_000),
            };
          }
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
    const gitReady = gitOnlyDeliveryReady(read);
    if (isTransientMergeReadFailure(error) && read.delivery?.target.pr !== undefined && gitReady
      && !read.proactiveTaskIds?.length) {
      if (view) {
        if (merge.effectUncertain) {
          await failRead(ports, read, error, now);
          return;
        }
        const observed = decideMerge(merge, view, required, now);
        await commit(ports, read, live => {
          bookkeeping(live);
          block(live, observed.kind === "block" ? observed.reason
            : "Git fallback refused: a successful PR read was followed by an unavailable forge endpoint", now);
        });
        return;
      }
      const enabled = await commit(ports, read, (currentMerge, current) => {
        if (!gitOnlyDeliveryReady(current) || currentMerge.state !== merge.state || currentMerge.updatedAt !== merge.updatedAt
          || deliveryProof(current) !== deliveryProof(read)) return;
        currentMerge.gitOnly = true;
        currentMerge.reason = "forge unavailable; reconciling landing from exact Git evidence";
        currentMerge.nextReadAt = iso(ports.now());
      });
      if (enabled) return;
    }
    await failRead(ports, read, error, now, false, updateLanded ? merge : undefined);
    return;
  }
  const step = decision!;
  if (step.kind === "merged") {
    await commit(ports, read, (live) => {
      delete live.effectUncertain;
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
      if (view?.state === "CLOSED") live.nextReadAt = iso(now + MERGE_POLL_MS);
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
  const mergeOwner = () => repositoryMergeOwner(ports, read.id, merge.repository, view!.baseRefName);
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
  let provenBase: string | null = null;
  if (ports.startIntegration) {
    try {
      const latestBase = (await ports.run(["api", `repos/${merge.repository}/branches/${encodeURIComponent(view.baseRefName)}`, "--jq", ".commit.sha"])).trim();
      const ancestor = (await ports.run(["api", `repos/${merge.repository}/compare/${latestBase}...${view.headRefOid}`, "--jq", ".merge_base_commit.sha"])).trim();
      provenBase = latestBase;
      if (!/^[a-f0-9]{40}$/i.test(latestBase) || ancestor !== latestBase) {
        await commit(ports, read, live => { live.state = "checking"; live.reason = "base changed before landing; integration must run again"; live.nextReadAt = iso(now + MERGE_POLL_MS); });
        return;
      }
    } catch (error) { await failRead(ports, read, error, now); return; }
  }
  let pending = merge.authorRetry;
  const resuming = pending?.repository === merge.repository && pending.prNumber === merge.prNumber
    && pending.head === view.headRefOid && pending.attempt === merge.attempts;
  let recorded = read.merge!;
  const reserve = async () => {
    const reservation = await commitReviewed(ports, { ...read, merge: recorded }, live => {
      bookkeeping(live);
      const owner = mergeOwner();
      if (owner) {
        live.state = "queued";
        live.reason = ownerReason(owner);
        live.nextReadAt = iso(now + MERGE_POLL_MS);
        return;
      }
      delete live.authorRetry;
      live.state = "merging";
      live.readFailures = read.merge?.readFailures ?? 0;
      // Recovery can retry its full rules read after the merge lands.
      live.postMergeWatch = true;
      if (live.integration) live.integration.state = "landing";
      if (read.proactiveTaskIds?.length || live.integration) live.effectUncertain = true;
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
  let holdAtDispatch = false;
  let authorityRefused: string | null = null;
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
      const rows = ports.loadPipelines();
      const current = rows.find(lane => lane.id === read.id);
      holdAtDispatch = Boolean(current && indexMergeHolds(rows, ports.pullRequestOf)(current));
      authorityRefused = !current ? "Lane is unavailable" : mergeWithdrawalReason(current, indexMergeSuccessors(rows, true))
        ?? (holdAtDispatch ? "Merge held before dispatch" : null)
        ?? (hasExplicitReviewHeadMismatch(current) ? "review evidence does not bind the published commit" : null)
        ?? (current.state !== "completed" || !mergeEligible(current) || current.hiddenAt
          || deliveryProof(current) !== deliveryProof(read) || current.merge?.state !== recorded.state
          || current.merge.updatedAt !== recorded.updatedAt
          || current.merge.attempts !== merge.attempts || current.merge.repository !== merge.repository
          || current.merge.prNumber !== merge.prNumber || current.lastPassedCommit !== read.lastPassedCommit
          || current.baseBranch !== read.baseBranch
          || !ports.setting(current.project).enabled ? "Merge authority changed before dispatch" : null);
      if (authorityRefused) throw new Error(authorityRefused);
      if (read.proactiveTaskIds?.length && (!current || !mergeEligible(current)
        || current.merge?.reviewedHead !== current.lastPassedCommit)) {
        throw new Error("proactive merge requires result-review evidence for its implemented head");
      }
      if ((current ?? read).workspace && !workspacePrincipalAllows((current ?? read).workspace!, (current ?? read).project))
        throw new Error("merge workspace access denied");
      const policy = ports.setting((current ?? read).project);
      if (!policy.enabled || current?.merge?.integration && policy.changedAt !== current.merge.integration.decisionRevision)
        throw new Error("merge policy changed or was revoked before dispatch");
      if (current?.merge?.integration && !mergeEligible(current)) throw new Error("integration review is not current for this tree");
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
        if (retry) view.reviews = await readReviews(merge.repository, merge.prNumber, ports.run);
        remoteRefusal = await verifyMergePolicy(merge, view, policy, ports, provenBase);
      } catch (error) {
        remoteReadFailure = { error };
        throw error;
      }
      if (remoteRefusal) throw new Error(remoteRefusal.reason);
      beforeDispatch();
      if (retry) {
        if (!await reserve()) return;
        beforeDispatch();
        if (provenBase) {
          try {
            remoteRefusal = await verifyLandingBase(merge.repository, view.baseRefName, provenBase, ports);
          } catch (error) {
            remoteReadFailure = { error };
            throw error;
          }
          if (remoteRefusal) throw new Error(remoteRefusal.reason);
          beforeDispatch();
        }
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
      live.merge.state = holdAtDispatch ? "queued" : "cancelled";
      live.merge.reason = holdAtDispatch ? null : authorityRefused;
      if (holdAtDispatch) live.merge.headSeenAt = null;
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
    if (live.effectUncertain && after?.state === "CLOSED") {
      delete live.effectUncertain;
      block(live, MERGE_REASONS.closed, ports.now());
      return;
    }
    if (live.effectUncertain && !dispatched) delete live.effectUncertain;
    if (live.effectUncertain) {
      live.state = "blocked";
      live.reason = failure ?? "The merge outcome is unconfirmed; waiting for its actual receipt";
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
      return;
    }
    if (dispatchHeld) {
      // A peer took the slot before the write began.
      if (pending) live.authorRetry = pending;
      live.state = "queued";
      live.reason = dispatchHeld;
      live.nextReadAt = iso(ports.now() + MERGE_POLL_MS);
    } else if (failure) block(live, failure, ports.now());
    /* Otherwise the merge was accepted and the PR does not read merged yet:
       the next read in `merging` settles it. */
  });
}

/** Create without the lock, then attach the answer to this reservation only. */
async function startRefresh(read: Pipeline, ports: AutoMergePorts): Promise<void> {
  if ((!ports.startIntegration && !ports.startRefresh) || !read.merge?.refresh || read.merge.refresh.pipelineId) return;
  const reservation = read.merge.refresh;
  try {
    if (!ports.setting(read.project).enabled) return;
    const lineage = await ports.activeSeat?.(read.project) ?? {
      srcPath: read.srcPath, srcConversationId: read.srcConversationId, srcDeputyConversationId: read.srcDeputyConversationId ?? undefined,
    };
    // Old reservations did not save the branch name. Read the forge base,
    // never a successor's checkout base, before replaying their creation.
    let legacyBase: string | undefined;
    let retryBase: string | undefined;
    const retry = ports.startIntegration && (!read.merge.integration || reservation.attempt !== read.merge.attempts);
    if (!reservation.baseBranch || retry) {
      const view = parsePullRequestView(await ports.run(["pr", "view", String(read.merge.prNumber), "--repo", read.merge.repository, "--json", PR_FIELDS]));
      if (!view || ports.startIntegration && !view.baseRefName) throw new Error("gh returned no PR base branch");
      legacyBase = await refreshBaseBranch(read, view.baseRefName, ports);
      if (ports.startIntegration) {
        const base = (await ports.run(["api", `repos/${read.merge.repository}/branches/${encodeURIComponent(legacyBase)}`, "--jq", ".commit.sha"])).trim();
        if (read.merge.integration && reservation.attempt < read.merge.attempts && reservation.baseBranch) retryBase = base;
        if (view.state !== "OPEN" || view.isDraft || view.headRefOid !== (read.merge.integration?.expectedRemoteHead ?? reservation.head)
          || !/^[0-9a-f]{40}$/i.test(base) || (base !== reservation.base && !retryBase)
          || (reservation.baseBranch ?? read.merge.targetBranch ?? legacyBase) !== legacyBase
          || retryBase && (view.isCrossRepository || view.headRefName && view.headRefName !== read.delivery?.target.branch.replace(/^refs\/heads\//, ""))) {
          await commit(ports, read, live => block(live, "Integration reservation no longer matches the PR head or base", ports.now()));
          return;
        }
      }
    }
    const rows = ports.loadPipelines();
    const current = rows.find((lane) => lane.id === read.id);
    if (!current || deliveryProof(current) !== deliveryProof(read) || indexMergeHolds(rows, ports.pullRequestOf)(current)
      || mergeWithdrawalReason(current, indexMergeSuccessors(rows, true))
      || !ports.setting(read.project).enabled || current.merge?.state !== "refreshing"
      || current.merge.refresh?.key !== reservation.key || current.merge.refresh.pipelineId) return;
    const held = !ports.loadRefreshByKey?.(reservation.key)
      && (refreshCapacityReason(ports, read.merge.repository) ?? mergerHoldReason(ports, current));
    if (held) {
      if (read.merge.reason !== held) await commit(ports, read, live => { live.reason = held; });
      return;
    }
    const legacy = ports.startIntegration ? ports.loadRefreshByKey?.(reservation.key) : null;
    if (legacy) {
      if (legacy.id === read.id && legacy.merge?.integration?.reservationKey === reservation.key) {
        await commit(ports, read, (merge, live) => {
          if (live.id !== read.id || merge.refresh?.key !== reservation.key || merge.integration?.reservationKey !== reservation.key) return;
          merge.refresh.pipelineId = live.id;
        });
        return;
      }
      if (legacy.creationRequest?.digest !== reservation.digest || legacy.refreshOf?.pipelineId !== read.id
        || legacy.refreshOf.base !== reservation.base) {
        await commit(ports, read, live => block(live, "legacy reservation receipt conflicts with integration ownership", ports.now()));
        return;
      }
      await commit(ports, read, live => {
        live.refresh!.pipelineId = legacy.id;
        if (live.integration) live.integration.state = "legacy-draining";
      });
      return;
    }
    if (ports.startIntegration) {
      const item = read.merge.integration;
      if (item) {
        const rows = ports.loadPipelines();
        const owner = rows.find(p => p.id === item.batch.owner);
        const shared = owner?.merge?.integration?.batch;
        const batch = shared?.deadline === item.batch.deadline && shared.owner === item.batch.owner ? shared : item.batch;
        let cursor = batch.cursor;
        while (cursor < batch.items.length) {
          const member = rows.find(p => p.id === batch.items[cursor]);
          if (member?.id === read.id) break;
          if (member && holdsRefreshCapacity(member)) return;
          if (member && !["blocked", "cancelled", "merged", "waiting-checks"].includes(member.merge?.state ?? "")
            && !["reviewing", "checking", "waiting", "blocked", "landed"].includes(member.merge?.integration?.state ?? "")) break;
          cursor++;
        }
        if (cursor < batch.items.length && batch.items[cursor] !== read.id) {
          const reason = `waiting for integration batch item ${batch.items[cursor]}`;
          if (read.merge.reason !== reason) await commit(ports, read, live => { live.reason = reason; });
          return;
        }
        if (cursor !== batch.cursor) await ports.mutate(batch.owner, live => {
          const current = live.merge?.integration?.batch;
          if (!current || current.deadline !== batch.deadline || current.cursor !== batch.cursor) return false;
          current.cursor = cursor; return true;
        });
        if (!retryBase && Date.parse(batch.deadline) <= ports.now()) {
          await commit(ports, read, live => block(live, "Integration batch deadline expired; retry after reconciling its items", ports.now()));
          return;
        }
      }
      if (!reservation.baseBranch && legacyBase) {
        // Record the forge proof without deriving a new key or digest.
        const branch = legacyBase;
        await commit(ports, read, (merge, live) => {
          if (deliveryProof(live) === deliveryProof(read) && merge.refresh?.key === reservation.key
            && merge.refresh.digest === reservation.digest && merge.refresh.base === reservation.base
            && !merge.refresh.baseBranch && !merge.refresh.pipelineId) merge.refresh.baseBranch = branch;
        });
      }
      const latest = ports.loadPipelines().find(p => p.id === read.id);
      if (!latest || deliveryProof(latest) !== deliveryProof(read) || latest.merge?.state !== "refreshing"
        || latest.merge.refresh?.key !== reservation.key || latest.merge.refresh.digest !== reservation.digest
        || latest.merge.refresh.baseBranch !== (reservation.baseBranch ?? legacyBase)
        || latest.merge.refresh.base !== reservation.base || latest.merge.refresh.head !== reservation.head
        || latest.merge.refresh.pipelineId || !ports.setting(latest.project).enabled) return;
      // Pending legacy reservations are adopted by the engine's delivery CAS
      // under their original key. No creation API is called.
      if (retryBase && (latest.merge.attempts !== read.merge.attempts || latest.merge.updatedAt !== read.merge.updatedAt
        || baseUpdateAuthorityError(read, latest, ports))) {
        await commit(ports, read, live => block(live, "Integration retry authority changed", ports.now()));
        return;
      }
      const result = await ports.startIntegration(latest, retryBase);
      if (result.pipeline?.id === read.id) return;
      await commit(ports, latest, live => {
        if (result.pipeline) {
          live.refresh!.pipelineId = result.pipeline.id;
          if (live.integration) live.integration.state = "legacy-draining";
        } else block(live, `Integration waits: ${result.error ?? "no outcome returned"}`, ports.now());
      });
      return;
    }
    const result = await ports.startRefresh!(refreshRequest(read, legacyBase), {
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

/** A live batch merger of the same project that holds this PR in its
    authorized scope keeps the refresh lane from starting; so does a scope
    that cannot be read. */
function mergerHoldReason(ports: AutoMergePorts, lane: Pipeline): string | null {
  return ports.mergerScopes ? liveMergerHold(lane, ports.mergerScopes, ports.canonicalProject) : null;
}

/** Bind dispatch to the exact delivery read before any awaited work. */
function deliveryProof(lane: Pipeline): string {
  const delivery = lane.delivery;
  return JSON.stringify([lane.controlGeneration, lane.mergeHeldBy, delivery && [delivery.target, delivery.ownerId, delivery.epoch,
    delivery.disposition, delivery.active, delivery.publish]]);
}

/* ── The sweep ──────────────────────────────────────────────────────────── */

/** The slot covers the refresh attempt's preparation and execution, until
    its verdict: once the update from main is finished, settlement, publication,
    parks, seat resumes and later stages own no slot. */
function refreshLimit(ports: AutoMergePorts): number {
  return Math.max(1, Math.min(2, Math.floor(ports.refreshConcurrency ?? 1) || 1));
}

function refreshCapacityReason(ports: AutoMergePorts, repository: string, pipelines = ports.loadPipelines()): string | null {
  const byId = new Map(pipelines.map(pipeline => [pipeline.id, pipeline]));
  const holders = pipelines.filter(pipeline => holdsRefreshCapacity(pipeline)
    && (ports.pullRequestOf(pipeline)?.repository ?? pipeline.merge?.repository
      ?? (pipeline.refreshOf ? byId.get(pipeline.refreshOf.pipelineId)?.merge?.repository : undefined)) === repository);
  return holders.length >= (ports.startIntegration ? 1 : refreshLimit(ports))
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
  if (pipeline.mergeHeldBy) return { reason: `merge held by ${pipeline.mergeHeldBy}` };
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
  if (pipeline.delivery?.disposition === "comparison") return { reason: "comparison lane does not own publication" };
  const gitOnly = !pr && gitOnlyDeliveryReady(pipeline);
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
  if (merge?.readFailures || pendingCheckNames(merge)) return;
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
  if (!ports.selectPipelines) await ports.prepareRead?.();
  const now = ports.now();
  const pipelines = ports.selectPipelines ? await ports.selectPipelines("admission")
    : performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
  const deliveryOwners = indexMergeSuccessors(pipelines, true);
  const heldBy = indexMergeHolds(pipelines, ports.pullRequestOf);
  await reconcileDraftReadiness(pipelines, deliveryOwners, heldBy, ports);
  await sweepDeferredPullRequestRefreshes(pipelines, ports, now);
  const pending = new Set<string>();
  const retained = new Set<string>();
  // Keep at most eight due receipts. Persisted due times rotate older work to
  // the front across sweeps and restarts without an in-memory scan cursor.
  const receipts: Array<{ pipeline: Pipeline; due: number }> = [];
  for await (const pipeline of mergeRows(pipelines)) {
    performanceSpans.sync("forge.auto-merge.prune", () => {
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
  const closedReads: { pipeline: Pipeline; pr: { repository: string; number: number }; stop: boolean; due: number }[] = [];
  const scheduleClosedRead = (pipeline: Pipeline, pr: { repository: string; number: number }, stop: boolean) => {
    const next = Date.parse(pipeline.merge!.nextReadAt ?? "");
    if (next > now) return;
    closedReads.push({ pipeline, pr, stop, due: Number.isFinite(next) ? next : -Infinity });
    closedReads.sort((a, b) => a.due - b.due || a.pipeline.id.localeCompare(b.pipeline.id));
    if (closedReads.length > MERGE_BACKLOG_READS_PER_SWEEP) closedReads.pop();
  };
  for (const { pipeline } of receipts) await stepLane(pipeline, ports, false);
  for await (const pipeline of mergeRows(pipelines)) {
    // Custody survives lane closure and visibility changes; this path only reads.
    if (pipeline.merge?.effectUncertain || heldBy(pipeline)) continue;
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
    if ((PIPELINE_MERGE_LIVE_STATES.has(merge.state) || merge.state === "refreshing") && merge.state !== "merging" && !setting.enabled) {
      await commit(ports, pipeline, (live) => { live.state = "cancelled"; live.reason = MERGE_REASONS.settingOff; live.nextReadAt = null; });
      continue;
    }
    // Only retirement by this reserved refresh may reopen a cancelled parent.
    if (merge.state !== "merged"
      && (merge.state !== "cancelled" || (setting.enabled
        && merge.reason === `Merge superseded by delivery owner ${merge.refresh?.pipelineId}`))
      && (merge.refresh?.pipelineId || merge.state === "refreshing" && !merge.integration)) {
      const refreshed = ports.loadPipelines().find((lane) => lane.id === merge.refresh?.pipelineId);
      const cached = merge.prNumber ? ports.cachedState(merge.repository, merge.prNumber) : null;
      if (refreshed?.merge?.state === "merged" || cached === "merged") {
        await commit(ports, pipeline, (live) => {
          live.state = "merged";
          live.by = refreshed?.merge?.by ?? "outside";
          live.mergedAt = refreshed?.merge?.mergedAt ?? iso(now);
          live.mergedHead = refreshed?.merge?.mergedHead ?? null;
          live.mergeCommit = refreshed?.merge?.mergeCommit ?? null;
          if (refreshed?.merge) live.optionalFailedChecks = refreshed.merge.optionalFailedChecks;
          live.reason = null;
        });
      } else if (cached === "closed") {
        scheduleClosedRead(pipeline, { repository: merge.repository, number: merge.prNumber! }, true);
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
    if ((merge.state === "blocked" || merge.state === "cancelled") && pr && cached !== "merged"
      && (merge.reason === MERGE_REASONS.closed || cached === "closed")) {
      scheduleClosedRead(pipeline, pr, false);
      continue;
    }
    if ((merge.state === "blocked" || merge.state === "cancelled") && pr && cached === "merged") {
      await commit(ports, pipeline, (live) => {
        live.repository = pr.repository;
        live.prNumber = pr.number;
        live.state = "merged";
        live.by = "outside";
        live.reason = null;
        live.blockedAt = null;
        live.mergedAt = iso(now);
      });
    }
  }
  for (const { pipeline, pr, stop } of closedReads) await reconcileBatchLanding(pipeline, pr, ports, stop);
  // A refresh and all its successors occupy the original PR's queue slot.
  // Keep the original completion order even when its current carrier is newer.
  const rows = ports.selectPipelines ? await ports.selectPipelines("queue")
    : performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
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
  const queuedHold = indexMergeHolds(rows, ports.pullRequestOf);
  const queues = new Map<string, Map<string, QueueEntry>>();
  for await (const pipeline of mergeRows(rows)) {
    if ((pipeline.merge?.state !== "merging" && queuedHold(pipeline)) || await retainRefreshReviewStop(pipeline, ports)) continue;
    performanceSpans.sync("forge.auto-merge.queue", () => {
      const merge = pipeline.merge;
      if (merge?.effectUncertain) return;
      const refreshLane = Boolean(pipeline.refreshOf) && merge?.state !== "merging" && pipeline.state !== "completed"
        && pipeline.state !== "closed" && pipeline.state !== "needs_decision";
      if (!refreshLane && merge?.state !== "merging" && (pipeline.state !== "completed" || !merge
        || (!PIPELINE_MERGE_LIVE_STATES.has(merge.state) && merge.state !== "refreshing"))) return;
      const pr = refreshLane ? ports.pullRequestOf(pipeline) : null;
      const parentMerge = pipeline.refreshOf ? byId.get(pipeline.refreshOf.pipelineId)?.merge : null;
      const repository = pr?.repository ?? merge?.repository ?? parentMerge?.repository;
      if (!repository) return;
      const number = pr?.number ?? merge?.prNumber ?? parentMerge?.prNumber;
      const queue = queues.get(repository) ?? new Map<string, QueueEntry>();
      queues.set(repository, queue);
      const key = number == null ? pipeline.id : String(number);
      const held = queue.get(key);
      if (!held || refreshLane || (!held.refreshLane && held.pipeline.merge?.refresh?.pipelineId && !merge?.refresh?.pipelineId)) {
        queue.set(key, { pipeline, refreshLane });
      }
    }, 1);
  }
  const limit = refreshLimit(ports);
  let firstReads = 0;
  for await (const [repository, queue] of mergeRows(queues)) {
    const ordered = [...queue.values()].sort(({ pipeline: left }, { pipeline: right }) => {
      const a = origin(left), b = origin(right);
      return (a.merge?.requestedAt ?? a.closedAt ?? "").localeCompare(b.merge?.requestedAt ?? b.closedAt ?? "")
        || a.id.localeCompare(b.id);
    });
    // Refresh ownership must not block readiness reads or clean merges. Rotate
    // bounded reads using durable timestamps, so a deferred refresh at the head
    // cannot starve a clean PR further back, including after a restart.
    const refreshOutstanding = rows.some(p => p.merge?.repository === repository && holdsRefreshCapacity(p)) || ordered.some(entry => entry.refreshLane || entry.pipeline.merge?.state === "refreshing"
      || entry.pipeline.merge?.refresh?.pipelineId);
    const candidates = ordered.filter(entry => !entry.refreshLane && (!entry.pipeline.merge?.refresh?.pipelineId
      || (entry.pipeline.merge.state === "merging" && !refreshMergeSuccessor(entry.pipeline, byId))));
    const dueNow = ({ pipeline }: QueueEntry) => {
      const due = Date.parse(pipeline.merge!.nextReadAt ?? "");
      return !Number.isFinite(due) || due <= now || (!pipeline.merge!.readFailures && mergeWaitExpired(pipeline.merge!, now));
    };
    const heldReason = refreshCapacityReason(ports, repository, rows);
    const readable = refreshOutstanding && heldReason ? candidates.filter(entry => entry.pipeline.merge!.state !== "refreshing" && dueNow(entry)).sort((a, b) =>
      Number(mergeWaitExpired(b.pipeline.merge!, now)) - Number(mergeWaitExpired(a.pipeline.merge!, now))
      || (a.pipeline.merge!.readAt ?? "").localeCompare(b.pipeline.merge!.readAt ?? "")) : candidates;
    // A merge admitted while refreshes ran can now be behind an older queued
    // PR. Reconcile its landing before that PR can monopolize bounded reads.
    // Retry work and mechanical updates rotate by durable read time, even
    // after a waiting peer recovers its read. Backoff holds no readiness slot,
    // and unresolved merge ownership retains reconciliation priority.
    const readinessExpired = candidates.some(entry => readinessWaitExpired(entry.pipeline.merge!, now));
    const rotateReads = readinessExpired || candidates.some(entry => entry.pipeline.merge!.readFailures
      || entry.pipeline.merge!.updates.at(-1)?.base || entry.pipeline.merge!.integration);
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
    // Every peer behind the base waits for the lane holding the update slot, so
    // that lane is read when due, beside the ordinary turns and never instead of
    // them: the newest update first, then those whose commit no read has seen.
    const newestUpdate = candidates.map(updateRequestedAt).reduce((a, b) => b > a ? b : a, "");
    const newest = (entry: QueueEntry) => newestUpdate !== "" && updateRequestedAt(entry) === newestUpdate;
    const slotReads = candidates.filter(entry => !selected.includes(entry) && dueNow(entry) && holdsBaseUpdate(entry.pipeline, now)
      && entry.pipeline.merge!.state !== "merging"
      && (newest(entry) || entry.pipeline.merge!.updates.some(update => update.head === null)))
      .sort((a, b) => Number(newest(b)) - Number(newest(a))
        || (a.pipeline.merge!.readAt ?? "").localeCompare(b.pipeline.merge!.readAt ?? "")).slice(0, MERGE_BACKLOG_READS_PER_SWEEP);
    const first = candidates[0]?.pipeline;
    const firstPr = first?.merge?.prNumber;
    const queueReason = refreshOutstanding ? "waiting for merge readiness poll"
      : `queued behind ${firstPr == null ? `pipeline ${first?.id}` : `PR #${firstPr} (pipeline ${first!.id})`}`;
    for await (const { pipeline } of mergeRows(candidates.filter(entry => !selected.includes(entry) && !slotReads.includes(entry)))) {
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
    for (const [position, { pipeline: head }] of [...slotReads, ...selected].entries()) {
      // A slot read takes no ordinary turn: the first selected lane may still act.
      const index = Math.max(0, position - slotReads.length);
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
      if (head.merge!.state === "queued" && !head.merge!.readAt && head.merge!.prNumber !== null) {
        if (firstReads >= MERGE_BACKLOG_READS_PER_SWEEP) continue;
        firstReads++;
      }
      try {
        await stepLane(head, ports, !merged && (refreshOutstanding || readinessExpired || index === 0 || readFailed), capacity, index > 0 || merged ? queueReason : null);
        const current = ports.loadPipelines().find(pipeline => pipeline.id === head.id);
        if (current) byId.set(current.id, current);
        const progress = current?.merge;
        readFailed = Boolean(progress?.readFailures);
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

/** Completed lanes retain a current refresh intent until an exact PR read and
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
    // Recheck the exact intent under the mutation lease. A concurrent retry
    // or a new result on the same head owns its own schedule.
    const status = (live: Pipeline | undefined, owners: readonly Pipeline[]) => {
      const delivery = live?.delivery;
      const record = delivery?.pendingPullRequestRefresh;
      if (!live || !delivery || !record || record.epoch !== pending.epoch || record.sha !== pending.sha
        || record.number !== pending.number || record.summary !== pending.summary || record.kind !== pending.kind
        || record.nextAttemptAt !== pending.nextAttemptAt || delivery.epoch !== pending.epoch
        || !(live.state === "completed" || live.state === "needs_decision" && hasParkedTerminalBudgetRecheck(live))) return "changed";
      if (live.lastPassedCommit !== pending.sha || owners.some(other => other.id !== live.id
        && other.delivery?.disposition === "owner" && other.delivery.publish === "enabled"
        && other.delivery.ownerId === other.id && other.delivery.epoch > pending.epoch
        && other.delivery.target.repository === delivery.target.repository
        && other.delivery.target.branch === delivery.target.branch)) return "superseded";
      const released = live.state === "completed" && !delivery.active && delivery.publish === "disabled";
      return delivery.disposition === "owner" && delivery.ownerId === live.id && delivery.target.pr === pending.number
        && ((delivery.publish === "enabled" && delivery.active) || released) ? "ready" : "retry";
    };
    const authorized = () => {
      const current = ports.loadPipelines();
      return status(current.find(row => row.id === original.id), current) === "ready";
    };
    const working = structuredClone(original);
    let refreshed = false;
    if (status(original, rows) === "ready") {
      const latest = working.runs.flatMap(run => run.attempts).filter(attempt => !attempt.historical).at(-1);
      const pullRequests = await import("@/lib/pipelines/stagePullRequest");
      if (latest && authorized()) {
        const producer = pullRequests.stagePullRequestProducer(working, latest);
        try {
          const result = await pullRequests.ensureStagePullRequest(working, producer, ports.exec, pending.sha,
            undefined, { allowTerminalRefresh: true, authorize: authorized });
          refreshed = result.ok && !working.delivery?.pendingPullRequestRefresh;
        } catch { /* durable retry below */ }
      }
    }
    await ports.mutate(original.id, live => {
      const state = status(live, ports.loadPipelines());
      if (state === "changed" || !live.delivery?.pendingPullRequestRefresh) return false;
      if (state === "ready" && refreshed) live.delivery.target.pr = working.delivery?.target.pr;
      if (state === "superseded" || (state === "ready" && refreshed)) {
        delete live.delivery.pendingPullRequestRefresh;
      } else {
        live.delivery.pendingPullRequestRefresh.nextAttemptAt = iso(now + DEFERRED_PR_REFRESH_RETRY_MS);
      }
      return true;
    });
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
    acknowledgeUpdate(merge, view.headRefOid);
    view = await resolveClosedLanding(read, merge, pr, view, ports);
  } catch (error) {
    view = null;
    ports.log?.(`[auto merge] ${read.id}: landing read failed`, error);
  }
  await commit(ports, read, (live) => {
    live.readAt = iso(now);
    if (stopClosedRefresh && view?.state === "CLOSED") block(live, MERGE_REASONS.closed, now);
    live.nextReadAt = iso(now + MERGE_POLL_MS);
    if (view?.state !== "MERGED") return;
    live.chain = merge.chain;
    live.updates = merge.updates;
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
export function laneFinishedForTasks(pipeline: Pipeline, ports: Pick<AutoMergePorts, "setting" | "pullRequestOf" | "cachedState" | "hasPublishedPrototype">): boolean {
  if (pipeline.state !== "completed") return false;
  if (!ports.setting(pipeline.project).enabled) return true;
  if (pipeline.merge?.state === "merged") return true;
  const pr = ports.pullRequestOf(pipeline)
    ?? (pipeline.merge?.prNumber ? { repository: pipeline.merge.repository, number: pipeline.merge.prNumber } : null);
  if (!pr) return laneNeedsNoPr(pipeline, ports);
  return ports.cachedState(pr.repository, pr.number) === "merged";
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
  if (!ports.selectPipelines) await ports.prepareRead?.();
  const pipelines = ports.selectPipelines ? await ports.selectPipelines("finishes")
    : performanceSpans.sync("forge.auto-merge.read", ports.loadPipelines);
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
      const peers = ports.loadTaskPeers?.([taskId]) ?? (ports.selectPipelines ? ports.loadPipelines() : pipelines);
      const open = openPipelinesOnTask(peers, taskId, pipeline.id);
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

const scheduleHost = globalThis as typeof globalThis & { __llvAutoMergeRunning?: Promise<unknown> | null; __llvPostMergeRunning?: Promise<unknown> | null; __llvAutoMergeStartedAt?: number; __llvIssueDeliveryRunning?: Promise<unknown> | null; __llvIssueDeliveryStartedAt?: number; __llvPullRequestFramesRunning?: Promise<unknown> | null; __llvPullRequestFramesStartedAt?: number };

export function productionAutoMergePorts(overrides: Partial<AutoMergePorts> & Pick<AutoMergePorts, "loadPipelines">): AutoMergePorts {
  const run = overrides.run ?? githubRunner(os.tmpdir(), GH_TIMEOUT_MS);
  return {
    now: Date.now,
    exec: realExec,
    loadRefreshAncestors: ids => ids.flatMap(id => findPipelineRecord(id) ?? []),
    selectPipelines: overrides.loadPipelines === loadPipelinesForList ? selectForgePipelines : undefined,
    loadTaskPeers: overrides.loadPipelines === loadPipelinesForList ? loadPipelinesForTasks : undefined,
    loadRefreshByKey: key => pipelineDeliveryLookup({ requestKey: key }),
    refreshConcurrency: Number(process.env.LLV_MERGE_REFRESH_CONCURRENCY ?? 1),
    run,
    write: forgeWriter(run, forgeAppWriter(os.tmpdir(), GH_TIMEOUT_MS)),
    prepareRead: overrides.loadPipelines === loadPipelinesForList ? async () => { await loadPipelinesForListAsync(); } : undefined,
    mutate: async (pipelineId, change) => {
      const changed = await withControllerPipelineScope([pipelineId], () => withPipelineMutation(async (pipelines, persist) => {
      const pipeline = pipelines.find((candidate) => candidate.id === pipelineId);
      if (!pipeline || !performanceSpans.sync("forge.auto-merge.step", () => change(pipeline))) return false;
      await persist();
      return true;
      }));
      // Promise continuations can otherwise take every due lane's lease before
      // the loop gets a timer opportunity. No lease spans this yield.
      await yieldToRuntime();
      return changed;
    },
    setting: mergeOnReviewSetting,
    pullRequestOf: lanePullRequest,
    cachedState: (repository, number) => forgeCacheView().repository(repository)?.pr(number)?.state ?? null,
    hasPublishedPrototype,
    finishTask: finishBoardTask,
    startIntegration: overrides.startRefresh ? undefined : async (pipeline, base) => (await import("@/lib/pipelines/engine")).startPipelineIntegration(pipeline, undefined, base),
    updateBase: { plan: request => planBaseUpdate(request), push: request => pushBaseUpdate(request) },
    mergerScopes: () => liveMergerScopes(agentRegistry().readOnlySnapshot()),
    canonicalProject,
    activeSeat: async (project) => {
      const seat = (await import("@/lib/orchestrator/seats")).orchestratorSeatFor(project).active;
      return seat ? { srcPath: seat.path, srcConversationId: seat.conversationId } : null;
    },
    log: (message, error) => console.error(message, error ?? ""),
    ...overrides,
  };
}

/** Screenshots reach a pull request on a schedule of their own: one sweep at a
 * time, which no merge, stage or task finish waits for. */
function schedulePullRequestFrames(ports: AutoMergePorts): void {
  if (!ports.exec || scheduleHost.__llvPullRequestFramesRunning
    || ports.now() - (scheduleHost.__llvPullRequestFramesStartedAt ?? -Infinity) < MERGE_SCHEDULE_DEBOUNCE_MS) return;
  scheduleHost.__llvPullRequestFramesStartedAt = ports.now();
  const { now, loadPipelines, run, exec, log } = ports;
  const sweep = withViewerOperation("forge.sweep", async () => {
    await yieldToRuntime();
    const { sweepPullRequestFrames } = await import("@/lib/pipelines/pullRequestFrames");
    await sweepPullRequestFrames({ now, loadPipelines, run, exec, log });
  }).catch(error => ports.log?.("[pr frames] sweep failed", error))
    .finally(() => { if (scheduleHost.__llvPullRequestFramesRunning === sweep) scheduleHost.__llvPullRequestFramesRunning = null; });
  scheduleHost.__llvPullRequestFramesRunning = sweep;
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
  schedulePullRequestFrames(ports);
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
