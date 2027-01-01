import type { RuntimeEngine as FlowEngine, RuntimeRoleConfig as RoleConfig } from "@/lib/agent/runtimeConfig";
import type { PauseResumeActor } from "@/lib/pauseResumeActor";
import type { TaskSummaryContent } from "@/lib/tasks/types";
import type { MergeRecovery } from "@/lib/forge/postMerge";
import type { BackgroundWait } from "./backgroundTasks";

export type PipelineAccess = "read-only" | "read-write";
export type PipelineSandbox = "full" | "restricted";

/** A write whose stated expectation (`expectedStageDigest`, `expectedStageId`,
    `expectedAttempt`) no longer holds: nothing was changed. */
export type PipelineGuardErrorCode = "STAGE_CHANGED" | "short_id_ambiguous";
export type PipelineGuardField = "expectedStageDigest" | "expectedStageId" | "expectedAttempt" | "expectedConversationId" | "expectedRevision" | "addRounds" | "acceptedSha";

export type PipelineRepoPreflightErrorCode =
  | "missing"
  | "not_directory"
  | "repo_unreadable"
  | "repo_untraversable"
  | "initialization_refused"
  | "not_git"
  /** A Git probe could not reach a verdict — a spawn/exec failure, a timeout, or
      a transient non-zero exit that is not the definitive "not a git repository"
      message. Kept distinct so a hiccup never masquerades as not_git (#353 AC3). */
  | "probe_failed"
  | "git_metadata_unwritable"
  | "worktree_parent_unwritable";

export interface RepositoryInitialization {
  message: string;
  project: string;
  commit: string;
  committedFiles: string[];
  ignoredPaths: string[];
  defaultIgnorePatterns: string[];
}

export type PipelineRepoPreflight =
  | { ok: true; repoDir: string; gitCommonDir: string; worktreeParent: string; repositoryInitialization?: RepositoryInitialization }
  /** `detail` carries the underlying stderr/reason for a probe_failed transient so
      the failure preserves fidelity instead of collapsing to a generic code. */
  | { ok: false; code: PipelineRepoPreflightErrorCode; path: string; detail?: string };

export type PipelineRoleId =
  | "orchestrator"
  | "reviewer"
  | "verifier"
  | "builder"
  | "architect"
  | "cleaner"
  | "prod-auditor"
  | "deployer"
  | "merger"
  | "visual-critic";

/**
 * Production deployment stages need the interactive `confirm: "deploy"`
 * launch gate. The resolver admits Deployer only with mode=release in a run
 * stage: it validates and waits for the publication decision, or the recorded
 * operator switch, before a tag push. Ordinary deployment remains refused.
 */
export const PIPELINE_DISALLOWED_ROLE_IDS: readonly PipelineRoleId[] = ["deployer"];

/** Durable reference to the shared role registry introduced by issue #35. */
export type PipelineRoleRef = {
  roleId: PipelineRoleId;
  /** Typed parameter values the operator chose; substituted into the role's
      prompt scaffold at create time (falling back to registry defaults). */
  params?: Record<string, string | number>;
};

export type EffectivePipelineRole = RoleConfig & {
  serviceTier?: string;
  serviceTierSource?: "explicit" | "role-default";
  preferredServiceTier?: string;
  roleId: PipelineRoleId | null;
  access: PipelineAccess;
  promptScaffold: string | null;
};

export type PipelineStageKind = "run" | "review-loop";

export type PipelineEdgeKind = "pass" | "fail";

/** What a fail edge does once its `maxRounds` reviewed rounds are spent
    (#1868, #2187). `advance` (the default, and every edge without the field)
    reads `maxRounds` as the number of reviews: the last review's findings go to
    the target once more and, when that fix passes, the lane follows the
    source's own pass edge without re-running the source. A terminal source
    re-checks that fix once: a pass completes, a fail parks with the remaining
    findings, whether or not the fix wrote a new head.
    `stop-after-fix` counts and hands off the same way, and after that fix the
    lane waits in `needs_review` for the operator (#1938). `park` keeps the
    older count, one more review after `maxRounds` traversals, then stops for
    the operator before any fix. */
export type PipelineFailEdgeExhaustion = "advance" | "stop-after-fix" | "park";

export const PIPELINE_FAIL_EDGE_EXHAUSTIONS: readonly PipelineFailEdgeExhaustion[] = ["advance", "stop-after-fix", "park"];

/** Verdict-keyed fail successor (#353): where a `fail` verdict routes next, how
    many rounds of it the source reviews, and what happens once those are spent.
    Cycles live exclusively on fail edges; the pass graph stays acyclic so
    every pass path terminates. */
/** Where a run stage executes. A cloud runtime names its provider's hosted session. */
export type PipelineStageRuntime = "local" | "codex-cloud" | "claude-cloud";

export type PipelineFailEdge = { to: string; maxRounds: number; onExhausted?: PipelineFailEdgeExhaustion };

export type PipelineStageInput = {
  id: string;
  kind: PipelineStageKind;
  /** Omitted stages inherit the project default when the definition is created. */
  runtime?: PipelineStageRuntime;
  role?: PipelineRoleRef;
  engine?: FlowEngine;
  model?: string | null;
  effort?: string | null;
  serviceTier?: string | null;
  /** Preferred tier for automatic selection. Unlike serviceTier, this can
      fall back through the allowed pool's currently available catalog tiers. */
  preferredServiceTier?: string;
  agentMemoryMaxBytes?: number | null;
  /** How long a submitted cloud turn of this stage is observed, in minutes.
      Omitted or null takes the default; a local run ignores it. */
  cloudLimitMinutes?: number | null;
  /** Repository mutation policy, enforced when the stage settles. It does not
      select the engine's tool/network sandbox. */
  access?: PipelineAccess;
  /** Tool/network boundary, independent from the repository policy in
      `access`. Omitted stages run with full host access. */
  sandbox?: PipelineSandbox;
  /** Repository-relative files or directories a read-only stage may produce.
      The controller alone records these paths in Git. */
  outputs?: string[];
  /** The account this stage runs on (#1279). Omitted, the stage resolves its
      account the way every unattended launch does — inside whatever set the
      pipeline's project allows. Named, it is honored only when the project
      allows it; otherwise the stage is refused, never quietly reseated. */
  account?: string | null;
  "prompt": string;
  /** Pass edge: the stage activated when this one passes. Schema v3 allows any
      stage id (direct links, merges), constrained to an acyclic pass graph. */
  next: string | null;
  /** Fail edge; absent/null parks a failed stage for the operator as before. */
  onFail?: PipelineFailEdge | null;
};

export type PipelineStage = PipelineStageInput & {
  /** The resolved runtime, prompt text and access. What nobody named follows
      the role table until the stage starts (`tableRuntime.ts`). */
  effectiveRole: EffectivePipelineRole;
  /** Fields stated above that came from a default all the same: a cloud stage
      must carry its model, and may have inherited the project's cloud runtime. */
  tableDefaults?: ("runtime" | "model")[];
};

export type StageVerdictStatus = "pass" | "fail" | "needs_decision";

export const STAGE_FINDING_SEVERITIES = ["P0", "P1", "P2", "P3"] as const;
export type StageFindingSeverity = typeof STAGE_FINDING_SEVERITIES[number];

/** One finding with the rank its author gave it (graph slice 2). `severity:
    null` is a finding that arrived with no rank — every finding a fenced JSON
    verdict carried before ranking existed, which stays accepted. */
export type StageFinding = { severity: StageFindingSeverity | null; text: string };

export type StageVerdict = {
  /** The final screenshots a passing visual check looked at. */
  frames?: import("./verdict").RenderedFrame[];
  status: StageVerdictStatus;
  /** Explicit inability to proceed. Prose never classifies this state. */
  blocked?: boolean;
  /** Required when blocked is true; bounded independently of the output relay. */
  blockedReason?: string;
  /** Findings in severity order, most severe first, each rendered as
      `<severity> — <text>` when it carries one. This is what every reader of
      a verdict shows, and what the fail edge relays. */
  findings?: string[];
  /** The same findings as records, present when at least one carries a rank.
      Derived from `findings`, so a record round-trips through the store. */
  rankedFindings?: StageFinding[];
  confidence?: number;
};

export type PipelineAttemptState =
  | "pending"
  | "spawning"
  | "running"
  | "reviewing"
  | "committing"
  | "passed"
  | "failed"
  | "needs_decision"
  | "skipped";

/** Who launched an activation by hand: the actor of the `start`, retry,
    decision answer, review grant, accepted head or skip that put the cursor
    where it is. The cursor carries it until the next attempt is made, which
    takes it, so an attempt the engine makes on its own carries none. */
export type PipelineHandLaunch = { actor: PauseResumeActor; at: string };

/** Durable provenance for a cursor activation / attempt: which stage's attempt
    advanced here, along which verdict edge. Loop budgets are derived from these
    records (never a separate counter), so counts cannot drift from evidence. */
export type PipelineEdgeActivation = {
  stageId: string;
  attempt: number;
  edge: PipelineEdgeKind;
  /** On a fail activation: the source's budget was spent, so this is the
      one handoff past it (#1868). It spends no reviewed round, and the
      target's pass follows the source's pass edge. A terminal source
      completes on the final fix. */
  budgetSpent?: true;
  /** A terminal re-check retained from an older controller or review grant. */
  budgetRecheck?: true;
};

export type PipelineVerdictRecovery = {
  state: "pending" | "recovered" | "exhausted";
  checks: number;
  maxChecks: number;
  startedAt: string;
  lastCheckedAt: string;
  nextCheckAt: string | null;
  /** Content-free parser diagnostic for the latest rejected canonical turn. */
  reason: string;
  /** Identifies the selected assistant message without persisting its content. */
  messageTs: number | null;
};

/** What a pipeline's accepted revisions depend on (#1692).

    `internal` (explicitly requested, or a comparison delivery): the Viewer's
    own durable state is the authority. A stage passes on its attempt, its
    verdict and the exact clean local revision it was judged on; a review
    settles on the SHA the reviewer was fenced to, read from the local
    worktree. Nothing is pushed, fetched or read from a remote while the
    pipeline runs. Creating or starting one without `baseRef` still fetches
    `origin/<base>` once, time-bounded, so it starts from the current base —
    since #1799 the controller makes that fetch after the call is answered,
    outside the registry lease. Without origin it resolves local
    `refs/heads/<base>`; a pinned `baseRef` never touches the network.

    Omitted: an owner delivery with a remote uses `remote-branch`; an owner
    without one stays local. Comparison deliveries use `internal`.

    `remote-branch` (requires a delivery remote): Every accepted revision
    is pushed to the stored delivery branch, reviewers launch only on a published head,
    an approval settles only when the remote carries the reviewed SHA, and a
    terminal stage completes only once its revision is remotely durable. A
    publication failure is its own state beside the verdict and never rewrites
    it. */
export type PipelinePublication = "internal" | "remote-branch";

export type PipelineBoundedWait = {
  startedAt: string;
  rounds: number;
  retryAfter: string;
  /** The largest budget any round of this wait asked for, and its backoff
      cap (#1678): a later round of a cheaper class keeps the wait's budget.
      Absent on waits persisted before these fields existed, which then read
      as the round's own class. */
  budgetMs?: number;
  retryMaxMs?: number;
};

/** The stage definition an attempt runs, bound in the record transaction that
    moves it out of `pending`, before its first spawn call (graph slice 1,
    ADR-0002 of automation-v2). Together with the attempt's `effectiveRole`,
    re-cloned at the same instant, it is everything the attempt reads about its
    stage: an edit accepted after it is bound applies from the next attempt. */
export type PipelineAttemptDefinition = {
  agentMemoryMaxBytes?: number | null;
  cloudLimitMinutes?: number | null;
  boundAt: string;
  runtime?: PipelineStageRuntime;
  /** `stageDigest` of the stage as it was bound. */
  stageDigest: string;
  "prompt": string;
  account: string | null;
  role: PipelineRoleRef | null;
  sandbox: PipelineSandbox | null;
  outputs: string[] | null;
};

export type PipelineGraphEditAction = "add-stage" | "remove-stage" | "reorder-stage" | "set-edge" | "override-stage";

/** The actor role of a graph edit the controller makes without an operator request. */
export const PIPELINE_CONTROLLER_ROLE = "pipeline-controller";

/** Why the controller made a graph edit by itself. */
export const PIPELINE_GRAPH_EDIT_CAUSES = ["codex-cybersecurity-refusal"] as const;
export type PipelineGraphEditCause = typeof PIPELINE_GRAPH_EDIT_CAUSES[number];

/** One accepted graph edit, as the pipeline's own journal keeps it. */
export type PipelineGraphEdit = {
  /** Increments per pipeline, and keeps incrementing past trimmed entries. */
  seq: number;
  at: string;
  /** The operator, or the agent conversation that made the edit. */
  actor: PauseResumeActor;
  action: PipelineGraphEditAction;
  stageId: string | null;
  /** The pipeline state the edit was accepted in. */
  pipelineState: PipelineState;
  /** `applied`: nothing had bound the stage yet, so its next attempt runs the
      edit. `pending-next-attempt`: an attempt of the stage is already bound
      and keeps its definition; the edit applies from `appliesFromAttempt`. */
  effect: "applied" | "pending-next-attempt";
  /** The first attempt of `stageId` that runs under this edit; null for an
      edge or an order change, which apply at the next routing decision. */
  appliesFromAttempt: number | null;
  /** An account value explicitly set or cleared by this override. */
  accountOverride?: string | null;
  summary: string;
  /** Set on a controller edit: the condition that made it. A record from a
      later release can carry a cause this one does not name. */
  cause?: PipelineGraphEditCause;
  runtimeSwitch?: { attempt: number; id: string };
};

/** What the server itself observed about a stage attempt's work at the moment
    the attempt reported completion (graph slice 2). Never taken from the
    caller: the call carries a verdict, findings and a summary, and nothing
    else. A field the server could not read is `null`, which states what the
    read found and says nothing about the work itself. */
export type PipelineStageProvenance = {
  /** Absent on older records. Pending reads survive a Viewer restart. */
  state?: "pending" | "complete" | "unknown";
  pullRequestState?: "pending" | "observed" | "absent" | "unknown";
  /** The worktree's checked-out commit, dirty tree included. */
  head: string | null;
  branch: string;
  /** Uncommitted paths the server saw, bounded; empty means a clean tree.
      `null` when the worktree could not be read at all. */
  uncommitted: string[] | null;
  /** The pull request the forge reports for `branch`, or null when there is
      none and when the forge could not be reached. */
  pullRequest: { url: string; number: number; state: string } | null;
  /** The stage's declared outputs, and whether the server found each in the
      worktree. Empty when the stage declares none. */
  outputs: Array<{ path: string; present: boolean | null }>;
};

/** A stage attempt's own completion report (graph slice 2): the intent the
    attempt stated through the MCP tool. The attempt settles when its turn
    completes, on this verdict. An explicit PR privacy rewrite request later
    admits only a replacement summary, retaining verdict and provenance. */
export type PipelineStageReport = {
  /** Shared with the pipeline's attributed journal entry for this call. */
  seq: number;
  at: string;
  /** Native turn that owned this report when its transcript exposed one. */
  turnStartedAt?: number | null;
  /** The calling conversation, resolved by the server from the call itself. */
  actor: PauseResumeActor;
  verdict: StageVerdict;
  summary: string | null;
  result?: string;
  taskSummary?: TaskSummaryContent;
  /** Unusable recorded checks excluded from this intent, never passing evidence. */
  excludedRecordedChecks?: import("@/lib/recordedChecks/reportGate").RecordedCheckExclusion[];
  provenance: PipelineStageProvenance;
  /** Exact admitted lane authority for the deferred observation. */
  provenanceFence?: string;
  /** Accepted calls this attempt has made, replacements included. */
  calls: number;
};

/** One accepted completion call, as the pipeline's own journal keeps it —
    the same attribution a graph edit carries in slice 1. */
export type PipelineStageReportEntry = {
  seq: number;
  at: string;
  actor: PauseResumeActor;
  stageId: string;
  attempt: number;
  status: StageVerdictStatus;
  /** How many findings the call carried, by severity, most severe first. */
  findings: number;
  /** The `seq` of the report this call replaced before settlement, or null. */
  replaces: number | null;
  provenanceState?: "pending" | "complete" | "unknown";
  provenanceAt?: string;
  summary: string | null;
};

export const MAX_DECISION_ANSWER_CHARS = 12_000;

/** Accepted answers are append-only, including their original request fence. */
export type PipelineDecisionAnswer = {
  clientRequestId: string;
  expectedRevision: string;
  stageId: string;
  attempt: number;
  nextAttempt: number;
  question: string;
  answer: string;
  actor: import("@/lib/pauseResumeActor").PauseResumeActor;
  at: string;
  /** The parked attempt's own conversation was asked first; `nextAttempt`
      starts only when it cannot take the answer. */
  sameConversation?: true;
};

export type PipelineRuntimeSeat = {
  engine: FlowEngine; model: string | null; effort: string | null;
  serviceTier: string | null; accountId: string | null;
};
/** An effort change of a running Codex attempt that cuts nothing: it waits in the
    conversation's own queue for the turn to end. Recorded before it is sent, so its outcome
    is followed across restarts. Only the newest one is kept. */
export type PipelineTurnEndChange = {
  /** The conversation operation that carries it. */
  id: string;
  requestedAt: string;
  /** What the running turn was on and what the next one takes. */
  fromEffort: string | null; toEffort: string;
  /** The stage's own choice and its resolved effort before this change, put back if it is refused. */
  stageEffort: string | null; configuredEffort: string | null;
  phase: "waiting" | "applied" | "failed" | "superseded";
  settledAt?: string; outcome?: string;
};
export type PipelineRuntimeSwitch = {
  id: string; seq: number; requestedAt: string; actor: PauseResumeActor;
  mode: "fork" | "handoff";
  /** A same-account, tier-only fork the live thread takes with
      `thread/settings/update`: nothing restarts (docs/design/turbo-mode.md §2.6).
      Additive on purpose: a release that predates it still reads the record as
      a fork and would finish it through its own restart path. */
  inPlace?: true;
  /** in-place only: `boundary` cuts a running turn after its tool item; `none` lets it finish. */
  cut?: "boundary" | "none";
  /** in-place only: what the live thread did with the tier. */
  tierCut?: "cut" | "armed" | "none" | "turn-ended" | "cancelled" | "host-gone" | "unknown";
  appliedServiceTier?: string | null;
  cutTurnId?: string;
  /** The Turbo episode that asked for this switch, when it did. */
  turbo?: string;
  from: PipelineRuntimeSeat & { conversationId: string; launchId: string | null; sessionId: string | null; agentPath: string | null };
  to: PipelineRuntimeSeat & { accountPinned: boolean;
    /** The account is one the project keeps as a fallback. */
    accountFallback?: true };
  phase: "requested" | "cutting" | "switching" | "continuing" | "committed" | "rolled-back" | "failed" | "superseded";
  cutAt?: string; continuedAt?: string; settledAt?: string; outcome?: string;
  /** handoff only: written before the switch asks the runtime to stop its
      source, so a source found gone afterwards reads as the switch's own stop. */
  stopDispatchedAt?: string;
  rollback?: boolean;
  reconfigureNoop?: boolean;
  /** Withdraws this attempt's execution authority before any teardown. */
  retry?: { requestedAt: string; reason: string; completedAt?: string; pendingReason?: string; operatorStoppedAt?: string;
    /** Cleanup could not be proven within its budget, or an operator stop
        withdrew it. The old attempt stays fenced and nothing polls it; only an
        explicit retry-stage opens a fresh cleanup window. */
    blockedAt?: string };
  continuationKey?: string;
  continuationDispatch?: { key: string; at: string };
  launch?: { clientAttemptId: string; launchId: string | null; conversationId: string | null };
  handoff?: { prompt: string; digest: string; bytes: number };
};

/** A confirmed usage exhaustion of one account. It stands while later reads
    only age that reading, and ends at its reset (unix seconds) or when a
    reading newer than `observedAt` shows capacity (issue #3158). A Codex hold
    also ends by age, unless the account's last known balance is paid and its
    spending is not approved; `paidBalance` keeps that for readings that carry
    no balance. */
export type PipelineAccountHold = { accountId: string; resetsAt: number | null; observedAt: string | null; paidBalance?: true };

export type PipelineStageAttempt = {
  /** A fresh start that has not launched: it reads the role table until it does.
      A recovery of work that already ran never carries it. */
  readsRoleTable?: true;
  /** An explicit operator waiver admitted while this stage was a visual critic. */
  operatorCriticSkip?: true;
  accounting?: import("./accounting").AttemptAccounting;
  /** Setup evidence stays with this attempt across failures and explicit retries. */
  setup?: {
    /** Resolved execution cwd; the approved recipe keeps its relative cwd. */
    command: string[]; cwd: string; hash: string;
    state: "running" | "passed" | "failed";
    startedAt: string; completedAt: string | null; code: number | null;
    stdout: string; stderr: string;
  };
  memoryCap?: import("@/lib/runtime/agentMemoryConfig").AgentMemoryCap;
  n: number;
  cloud?: import("./cloudStage").CloudStageAttempt;
  /** What the controller last applied to the tasks for this submission, so later
      passes read none. A start itself is recorded on the task (`cloudStarts`);
      losing this only repeats a write that changes nothing. */
  cloudTaskSync?: { state: "started" | "returned"; taskIds: string[] };
  executionRuntime?: "local" | "cloud" | "cloud-then-local";
  /** Stop custody for pause or account evacuation. A replacement keeps this checkout. */
  suspension?: { reason: "pause" | "account"; detail: string; requestedAt: string; stoppedAt?: string; resumeRequestedAt?: string; stopRevision?: number; operatorStoppedAt?: string;
    /** The host was up when the pause asked for its stop, so its exit is the
        pause's own and resume continues the stage. */
    hostResident?: true;
    /** Explicit retry binds the current stage after stop and delivery settlement. */
    retryRequestedAt?: string;
    hold?: PipelineAccountHold };
  /** Controller decision recorded when resume confirms this attempt's host exit. */
  pausedHostExit?: string;
  /** Holds an account suspension of this attempt confirmed, kept when the
      attempt, never launched, launches again on another account. */
  accountHolds?: PipelineAccountHold[];
  runtimeSwitches?: PipelineRuntimeSwitch[];
  turnEndChange?: PipelineTurnEndChange;
  /** Monotonic verdict fence survives bounded switch-history retention. */
  runtimeEvidenceSince?: string;
  /** Explicit account policy for the live attempt after an apply-now edit. */
  runtimeAccountPin?: string | null;
  /** The Claude account an automatic relaunch of this attempt starts on: the
      account its predecessor was cut or lost on. Claude work never moves to
      another account by itself (operator decision, 2026-12-19). */
  claudeAccountKept?: string;
  /** Answer that created this continuation; forces lease-free activation. */
  decisionAnswerId?: string;
  /** Lineage-adopted evidence. Historical attempts never drive the execution cursor. */
  historical?: boolean;
  /** A review-loop attempt kept, with `historical`, when its stage was
      converted to a run stage: history of the legacy flow, never this stage's
      own attempt, so its verdict passes nothing. */
  legacyReview?: true;
  state: PipelineAttemptState;
  /** Durable custody across the pipeline/registry boundary. Rollback keeps draining these. */
  activation?: {
    id: string;
    phase: "reserved" | "reserving" | "dispatching" | "settled";
    input: Parameters<import("./engine").PipelinePorts["spawnAgent"]>[0];
    clientAttemptId: string;
    startedAt: string;
    fence: string;
    /** Admission begins after deferred input preparation; survives owner recovery. */
    admissionStartedAt?: string;
    owner?: import("@/lib/processIdentity").ProcessIdentity;
    replay?: boolean;
    /** The reserved prompt still needs asynchronous artifact preparation. */
    prepareInput?: boolean;
    closeRequested?: boolean;
    cancelRequested?: boolean;
  };
  effectiveRole: EffectivePipelineRole;
  /** Absent until the attempt leaves `pending`, and on attempts recorded
      before definitions were bound, which read the live stage. */
  definition?: PipelineAttemptDefinition | null;
  launchId: string | null;
  conversationId: string | null;
  sessionId: string | null;
  agentPath: string | null;
  paneId: string | null;
  /** Account that owns this launch. Optional for records written before #1371. */
  accountId?: string | null;
  /** Set to `accountId` when the launch landed on an account the project keeps
      as a fallback; stale once `accountId` differs. */
  fallbackAccountId?: string;
  /** Usage-limit history for this attempt. Claude checks each account's fresh
      capacity before excluding it again; `limitedAt` dates that observation and
      `turnId` keeps one delivery key per terminal limit turn. `engine` names
      the engine the limit was hit on; account ids are unique only within an
      engine. Entries written before it was recorded omit it. */
  usageLimitedAccounts?: Array<{ accountId: string; engine?: FlowEngine; resetsAt: number | null; limitedAt?: number | null; turnId?: string }>;
  /** Recovery expenditure survives condition changes and host relaunches. */
  providerRecoveryBudget?: {
    tries: number; startedAt: string; engine?: FlowEngine; triedAccounts?: string[];
    /** Auth and exhausted target failures remain excluded across quota resets. */
    failedAccounts?: string[];
  };
  /** Unknown-reset fallback is spent across automatic stage replacements. Manual retry starts anew. */
  providerFallbackRetries?: number;
  /** Bounded traversal of the refused launch, carried into successor admission. */
  refusalExitProgress?: import("./hostTerminationProof").HostTerminationProgress;
  providerWait?: {
    condition: import("./providerConditions").ProviderCondition;
    text: string;
    accountId: string | null;
    turnTs: number;
    tries: number;
    startedAt: string;
    resumeAt: string;
    resetsAt: number | null;
    /** The native provider refusal was the turn's only output. */
    limitOnly?: boolean;
    actionAt?: string;
    /** Persisted before sending; a lost acknowledgment still owes cancellation on control. */
    continuationRequestedAt?: string;
    /** First bounded receipt reconciliation after a newer provider cut appeared. */
    receiptWaitStartedAt?: string;
    switchedAccountId?: string;
    failedAccounts?: string[];
    capacityProbes?: number;
    retryCancelled?: boolean;
    /** Current custody obstacle for the parked refusal's exact host. */
    hostRetirementBlockedBy?: string;
    /** A parked quota cut owes a fresh retry-stage after resumeAt. An operator
        control change or a different park cancels this obligation. */
    stageRetry?: { controlGeneration: string | null; detail: string; fallback?: boolean };
  };
  providerRecoveries?: Array<{
    at: string;
    action: "wait" | "continue" | "switch" | "relaunch" | "park";
    condition: import("./providerConditions").ProviderCondition;
    summary: string;
  }>;
  flowId: string | null;
  /** Clean pipeline SHA expected when the first reviewer launches. */
  expectedReviewHeadSha?: string | null;
  /** Exact clean SHA captured by the first launched reviewer round. */
  reviewHeadSha?: string | null;
  /** Publication accepted only clean main integrations after this passed SHA.
      The review's exact-head fields continue to name what was reviewed. */
  publicationIntegration?: { passedSha: string; acceptedSha: string; mainSha: string };
  /** A failed or unfinished attempt's clean committed head that an authorized
      requester asked to publish so a cloud retry can start from it. It is
      continuation custody only: the stage did not pass, `lastPassedCommit`
      stays at `parentSha`, and nothing here counts as reviewed. */
  headContinuation?: { sha: string; parentSha: string; at: string; by: "operator" | "agent"; conversationId?: string;
    /** Why the stage was parked, restored to `stateDetail` once the publication settles. */
    parkedReason?: string;
    /** The head of this attempt the remote lane branch already held when this
        one was requested. It stays a start for a retry if this one never lands. */
    published?: Omit<NonNullable<PipelineStageAttempt["headContinuation"]>, "published"> };
  /** Automatic retries of a publication the stage cannot have caused to fail:
      a refusal of an unchanged head, or a push interrupted before it landed.
      Each failed operation is counted once; `exhausted` waits for an explicit
      push, while publicationRecovery keeps the per-head automatic bound. */
  publicationRetry?: { sha: string; operationId: string; failures: number; retryAt: string; exhausted?: boolean };
  /** Advisory script hints survive settlement and reach the seat lifecycle journal. */
  publicationLanguageHints?: { at: string; hints: import("@/lib/forge/publicationLanguage").PublicationLanguageHint[] };
  /** Gate infrastructure retries are independent of producer summary repairs.
      The accepted head and due time survive controller restarts. */
  pullRequestInspection?: { sha: string; failures: number; retryAt: string; detail: string; exhausted?: boolean };
  /** Bounded PR summary corrections preserve the accepted verdict and SHA.
      Persisted before delivery so a restart reuses the same request. */
  publicationTextRepair?: {
    sha: string;
    /** Legacy terminal outputs stay local; its PR still names the published head. */
    pullRequestHead?: string;
    stageId: string;
    attempt: number;
    rounds: number;
    maxRounds: number;
    detail: string;
    part: "title" | "body" | "title/body";
    state: "pending" | "answered" | "exhausted";
    reportSeq: number | null;
    requestedAt: string;
    delivered?: boolean;
    answeredAt?: string;
    producerUnavailable?: true;
    replacement?: { epoch: number; summary: string };
  };
  /** A legacy terminal report remains local after an ordinary PR forge
      refusal; retry the PR against the published head without publishing this
      output commit. */
  terminalOutputPublication?: { localSha: string; pullRequestHead: string };
  /** Authoritative projection of the embedded flow. The generation is a
      content digest, so reconciliation remains idempotent across processes and
      independently committed flow/pipeline writes. */
  reviewFlowSync?: {
    generation: string;
    sourceRevision?: number;
    roundCount: number;
    implementerHeadSha: string | null;
    reviewerHeadSha: string | null;
    verdict: import("@/lib/review/types").ReviewVerdict | null;
    relayState: import("@/lib/reviewHistory/types").FlowState;
    terminalState: import("@/lib/reviewHistory/types").FlowState | null;
    hostClaim?: import("@/lib/reviewHistory/types").FlowHostClaim | null;
    synchronizedAt: string;
    sourceUpdatedAt: string | null;
    lagMs: number | null;
  };
  startedAt: string | null;
  completedAt: string | null;
  /** Controller-observed head before committing a read-only stage's declared outputs. */
  outputBaseHead?: string;
  /** Bounded wait for a structured delivery controller that is between
      publications (#1191). `retryAfter` gates the next activation. Admission
      uses the phase counters below; other waits use wall-clock from
      `startedAt`. Persisted because the wait is spent between ticks —
      sleeping through it would hold the pipeline mutation past the flow
      pipeline controller's phase deadline. */
  controllerWait?: PipelineBoundedWait & {
    /** Cut whose chain owns an incomplete-history confirmation wait, before
        providerWait can open. The reader must prove closure before clearing it. */
    providerCutAt?: number;
  };
  /** Active spawn time and observed contention, excluding CPU/update holds.
      Kept on the attempt across activation replacement and controller restart. */
  spawnAdmissionBudget?: {
    spent: { host: number; writer: number; controller: number };
    kind: "host" | "writer" | "controller";
    /** Pre-counter retries retain their original shared allowance. */
    legacyLimitMs?: number;
    waitingSince?: string;
    inFlightSince?: string;
    inFlightKind?: "host" | "writer";
    lastFailure?: string;
    lastWriterFailure?: string;
  };
  outOfMemory?: Pick<import("@/lib/runtime/agentMemory").AgentMemoryKill, "at" | "limitBytes" | "limit">;
  memoryWait?: PipelineBoundedWait;
  /** Bounded wait for the remote pipeline branch after an approved review
      whose final remote read the network failed (#1692). Same shape and
      arithmetic as `controllerWait`, kept apart because that wait ends the
      moment a reviewer launch is under way, which an approved flow always is.
      Left in place when the budget runs out, as the record of the retries the
      park counts. */
  remoteHeadWait?: PipelineBoundedWait;
  /** Ownership preparation failures retain capped automatic retry backoff,
      including across controller restarts. Identity binds it to this accepted
      attempt and publication; a different operation cannot inherit its wait. */
  settlementPreparationWait?: PipelineBoundedWait & { identity: string; reason?: string };
  /** Runtime-host generation this attempt's agent was launched under (#1747).
      A release succession mints a new epoch and replaces every engine process
      it hosted, so an attempt still carrying the previous epoch is the only
      witness the controller has that a deploy cut its turn. Absent on attempts
      recorded before the field existed and on pane-hosted ones. */
  hostEpoch?: number;
  /** Claude restore continuation, retained on this attempt across controller
      restarts. Reserve each key before admission; an uncertain ACK reuses it.
      The initial instruction and two no-report nudges share this budget. */
  restoreContinuation?: {
    cutAt: string;
    conversationId: string;
    transcriptPath: string;
    promptBoundary: number | null;
    count: number;
    clientMessageId: string;
    requestedAt: string;
    deadline: string;
    acceptedAt?: string;
    /** Background work whose host is gone, by the names its transcript's fold
        reads back, for the message that says no notification is coming. */
    lostTasks?: string;
    /** The decision this continuation carries to a parked attempt's own
        conversation. Cleared once the conversation has it. */
    decisionAnswerId?: string;
  };
  /** Continuations this attempt was given because its host went away while it
      waited on background work, since a task last ran to its end or somebody
      answered the parked stage. A host that dies again after every resume
      spends it, whatever new work the agent starts in between. */
  lostWorkContinuations?: { count: number; at: string };
  /** One durable automatic replacement attempt per interrupted attempt and boot. */
  restartRecovery?: {
    bootId: string;
    requestedAt: string;
    /** Present only on compatibility records written by the continuation implementation. */
    clientMessageId?: string;
    lastRecordAt: number | null;
    /** Verified prompt ordinal before termination; retained across uncertain
        reads and later boots so a delivered operator prompt still fences it. */
    promptBoundary?: number;
    replacementAttempt?: number;
    replacedAttempt?: number;
    /** Set once a stop this recovery issued ended a live host: the evidence
        that stop was decided on, and the newest transcript record read after
        the host was gone. The cause is named from this while that record is
        still the newest, because the host's exit moves the evidence a later
        tick would read. */
    stopped?: { kind: "idle" | "dead" | "stalled"; restarted: boolean; lastRecordAt: number | null };
  };
  /** Prompt context for a fresh attempt created after this attempt was interrupted.
      `cause` is absent on records written before causes were told apart. */
  restartContext?: {
    previousAttempt: number;
    /** Null when the attempt was cut before its transcript was discovered. */
    transcriptPath: string | null;
    cause?: PipelineStageInterruptionCause;
    /** The interrupted attempt's newest message, bounded, for the replacement's first message. */
    lastReport?: string;
  };
  /** The succession this attempt's turn was open across, and the one
      continuation the controller owes it (#1747). `silentSince` is the newest
      transcript record at the moment the new epoch was first sighted: while it
      does not move, the transcript has been silent since the handover, and any
      later record — a resumed tool call, a prompt somebody else delivered —
      cancels the continuation. `resumedAt` is set once, so a replayed tick
      can never send a second one. */
  severedTurn?: {
    epoch: number;
    sightedAt: string;
    silentSince: number | null;
    resumedAt?: string;
    clientMessageId?: string;
  };
  /** Why a turn that ended did not settle this attempt (#1441): its agent
      still held harness-tracked background work, named in `tasks`. Cleared
      once the work has reported. */
  backgroundWait?: BackgroundWait;
  /** A controller commit interruption keeps the passed attempt retrying itself. */
  stageCommitWait?: { retryAt: string; detail: string; failures: number };
  /** Retrying a failed controller reset may only settle this reported commit. */
  artifactUnstageRetry?: { head: string; reportSeq: number };
  /** Mechanical retries retain this attempt, its accepted head and receipts. */
  settlementAdmissionRetry?: { retryAt: string; failures: number };
  /** A refused call stays counted until its original receipt is reconciled. */
  snapshotLaunchRetry?: { failures: number; requestKey: string; requestIndex: number; receiptPending?: true };
  spawnInterruptionRetry?: { retryAt: string; failures: number };
  /** The one verdict the controller asked this attempt for (#1756). Written
      when a completed turn carried no verdict the reader could accept:
      `messageTs` is the turn it was asked about, and a later completed turn
      still without one is the second silence that parks. `requestedAt` is set
      only once the delivery surface accepted the request, and `firstMissAt`
      bounds the whole wait, so a queue that never drains still parks the lane
      through the ordinary recovery checks. */
  verdictRequest?: {
    firstMissAt: string;
    messageTs: number;
    requestedAt?: string;
    clientMessageId?: string;
  };
  /** The one repair the controller asked this attempt for after a repository
      hook refused the commit of its passed work; the stage repairs its files
      or reports a blocked verdict, which parks. `detail` is the park text that refusal would have produced and
      `messageTs` the stage's last message when it was refused, so the repair
      is over on the first completed turn after it. `sendingAt` is stored
      before a request leaves and kept until the delivery surface answers, so a
      replay after a crash keeps it; only an outright refusal clears it, and
      never after `sendUncertain` recorded an answer that may have followed an
      admission; `requestedAt` takes that moment once the
      surface accepted the request. `outcome` and `settledAt` checkpoint the
      accepted or rejected repair before final settlement, so a rejected repair
      replays as parked with its reason. `refusedAt` bounds the whole wait. A
      refusal that finds this record already written parks. */
  commitRepair?: {
    refusedAt: string;
    detail: string;
    paths: string[];
    messageTs: number | null;
    sendingAt?: string;
    sendUncertain?: true;
    requestedAt?: string;
    clientMessageId?: string;
    /** Keyed delivery evidence; safeToReplace requires affirmative no-dispatch evidence. */
    delivery?: PipelineRepairDelivery;
    /** Missing on older settled repairs, which already permitted a commit. */
    outcome?: { status: "accepted" } | { status: "rejected"; reason: string;
      /** Only a lost publication repair delivery permits dead-producer adoption.
          Missing on legacy refusals, which must restore before any recommit. */
      source?: "abandonment" };
    settledAt?: string;
    /** Consumes the one recommit before Git runs. Recovery must advance from
        this head; a refused recommit checkpoints a rejected outcome. */
    recommit?: { at: string; head: string };
  };
  /** One post-accept publication repair, delivered to the recorded producer. The
      refused SHA remains accepted until committedSha is adopted. baseSha
      fences history repair to the unpublished suffix. A changed reviewed
      tree returns to its gate with the original budget activation. */
  publicationRepair?: NonNullable<PipelineStageAttempt["commitRepair"]> & {
    sha: string;
    baseSha: string;
    operationId: string;
    stageId: string;
    attempt: number;
    /** Clean checkpoint proved before the repair continuation was delivered. */
    cleanHead?: { sha: string; branch: string;
      /** Existing ignored files or collapsed directories, captured before delivery. */
      ignoredPaths?: string[] };
    /** Original trees retain refused output; phase makes cleanup replayable. */
    rollback?: { index: string; tree: string; afterTree: string; tracked: string[]; untracked: string[];
      /** Producer-created head proved before restoring the pre-repair ref. */
      head?: string;
      phase: "restore" | "clean" | "done" };
    commitStartedHead?: string;
    /** Dead-producer custody pins the branch and staged tree before committing.
        An unchanged intent can retry; a moved head needs the controller receipt. */
    commitCustody?: { branch: string; tree: string; paths: string[] };
    /** The producer's clean commit found after the repair window, kept by its
        own ref. It is published once the producer releases the checkout. */
    retainedHead?: string;
    committedSha?: string;
    republishQueued?: true;
    /** An environmental refusal grants a retry of the accepted tree only. */
    preserveTree?: true;
    reviewRequired?: boolean;
    /** The park the refusal would have caused (its cause and action on the
        first line). Every park after the repair starts with that line. */
    parkDetail?: string;
  };
  /** A parked publication released an idle, missing or expired producer turn.
      Also covers legacy/replacement attempts with no repair request record.
      Retained for audit; current affirmative activity still fences recovery. */
  publicationRepairAbandonment?: { at: string; reason: string };
  /** Fresh producer repair identity and durable lane-wide round. The original
      passed attempt remains history; controller restarts retain this budget. */
  publicationRepairFrom?: { stageId: string; attempt: number; round: number };
  /** One privacy-only metadata rewrite may replace the unpublished tip while
      retaining its verified published ancestor and a fresh commit receipt. */
  publicationMetadataRewrite?: { stageId: string; attempt: number; round: number; publishedSha: string };
  /** Spawn calls this attempt has made across its activations, immediate
      handshake retries included (#1678). Each consumed one client attempt id,
      so the next retry index starts here. Persisted before the call is made:
      a restart that interrupts a call still counts it, and the retry that
      follows cannot replay the interrupted call's id. An attempt an engine
      without this count left behind starts it past every id that engine
      could have spent (#1678 review 3). */
  spawnCalls?: number;
  /** Proven fenced first messages replaced in this attempt. Retained across
      successful spawn handshakes and controller restarts; at most three. */
  fencedMessageRetries?: number;
  /** A failed setup writer already received its automatic replacement. */
  spawnWriterRetried?: true;
  /** Socketless recovery hands a failed launch back to its runnable Viewer
      for at most ten minutes. Ownership changes and controller restarts keep
      this deadline; successful retirement clears it before replacement. */
  startupOwnerWait?: { launchId: string; deadline: string };
  /** A privacy conflict retains the original launch until its receipt proves
      delivery or safe retirement. The wall deadline survives controller restarts. */
  roleMemoryDispatchWait?: { launchId: string; deadline: string; reason?: string; detail?: string };
  /** Confirmed original delivery overrides only its matching privacy refusal.
      The receipt and generation must still agree on every later tick. */
  roleMemoryDelivery?: { launchId: string; conversationId: string; transcript: string; retryClaimId: string | null };
  /** After a privacy revision conflict or preparation exhaustion, require two stable revision
      observations across persisted ticks before composing again. */
  roleMemoryWait?: { revision: string; observations: number; retryAfter: string; ready?: boolean; detail?: string };
  roleMemoryFailures?: number;
  /** Launches this attempt reserved and then retired because their receipt
      settled `failed` before any host ran them (#1678): the runtime host was
      unreachable or the account mutation lock was busy. The receipt's own
      terminal verdict is what permits re-dispatch; a launch whose fate the
      receipt cannot vouch for is never retired here. Bounded, oldest first. */
  retiredLaunches?: Array<{
    launchId: string;
    conversationId: string | null;
    error: string;
    retiredAt: string;
  }>;
  /** Exactly-once relay (#353): the `{{prev.output}}` payload persisted when the
      cursor advanced here. Null on pre-v3 attempts, which fall back to the
      legacy positional scan. */
  input: string | null;
  activatedBy: PipelineEdgeActivation | null;
  /** The hand that launched this attempt, taken from the cursor; absent when
      the engine made it on its own. */
  launchedBy?: PipelineHandLaunch;
  output: string | null;
  /** Exact commit verified when an operator or agent skipped this attempt with acceptedSha. */
  acceptedSkipSha?: string;
  verdict: StageVerdict | null;
  /** A committed fixer self-fail accepted for independent review. Keeps the
      original verdict while publication recovery retries the accepted head. */
  acceptedForReview?: true;
  /** The completion the attempt reported for itself (graph slice 2), standing
      until its turn completes and settlement reads it. Absent on an attempt
      that never called, which settles from its fenced JSON verdict. */
  report?: PipelineStageReport | null;
  /** The newest completion refused because the agent's background work was
      still running. It becomes the report when that work ends with its host
      and nothing followed it; otherwise the resumed agent, or the attempt that
      replaces this one, is shown it. An accepted report clears it. `worktree`
      identifies the head and the uncommitted files it was filed over, null
      when they could not be read. */
  refusedReport?: Pick<PipelineStageReport, "at" | "turnStartedAt" | "actor" | "verdict" | "summary" | "result" | "taskSummary"> & { worktree?: string | null };
  /** Exclusions revalidated at final settlement, including fenced fallback
      verdicts that have no explicit stage report. */
  excludedRecordedChecks?: import("@/lib/recordedChecks/reportGate").RecordedCheckExclusion[];
  /** Persisted before switching away from a stage-created branch, so a
      controller restart must finish adopting this head before acceptance. */
  branchAdoption?: { branch: string; head: string; target: string; adoptedHead?: string };
  error: string | null;
  /** Set when a `needs_decision` verdict that carried findings was routed along
      this stage's fail edge as a fail (#1785). The verdict keeps the status the
      reviewer reported; this is what says the reviewer asked for a decision and
      the lane kept going instead of parking on it. */
  decisionRequested?: boolean;
  /** Set on the failed attempt whose findings were handed along a spent fail
      edge (#1868): they went to the fix stage, whose pass follows this gate's
      pass edge or completes. The verdict and findings stay on this attempt. */
  budgetSpent?: boolean;
  /** On a `budgetSpent` attempt: the head that review judged (#1938), compared
      with the head the fix writes to decide whether the lane may move on. */
  reviewedHead?: string | null;
  /** Bounded, append-only reconciliation receipt for terminal parser misses. */
  verdictRecovery?: PipelineVerdictRecovery;
  /** What a close could prove it did not finish (#1501): the authorized host
      processes still unresolved across identity-bound stops, each with the
      kernel identity it carried. While one of them is still that process, no
      close may terminalize this attempt, however dead the registry row looks;
      the record is cleared once every one is proven gone. */
  unresolvedTermination?: PipelineUnresolvedTermination;
  /** Legacy single-agent budget, migrated into priorWriterStops on read by the
      launch gate. Kept readable across upgrades. */
  priorWriterStop?: PipelinePriorWriterStop;
  /** Independent bounded budgets for earlier agents, visited in one sweep.
      Entries are removed once their recorded processes are proven gone. */
  priorWriterStops?: PipelinePriorWriterStop[];
  /** Tool permission requests this attempt's agent raised and nobody could
      answer, each denied so the turn went on (#2215). Bounded, oldest first. */
  permissionDenials?: PipelinePermissionDenial[];
};

export type PipelinePriorWriterStop = {
  /** The earlier stage conversation the stops were sent to. */
  conversationId: string;
  tries: number;
  lastAt: string;
  /** What the last stop answered, verbatim. */
  error: string | null;
};

export type PipelinePermissionDenial = {
  /** The engine's control request id. */
  requestId: string;
  tool: string | null;
  command: string | null;
  /** The engine's `decision_reason`, which the deny message carried verbatim. */
  reason: string | null;
  reasonType: string | null;
  /** `unattended`: denied at once, a stage has no one to ask. `timeout`: an
      attended request nobody answered in time. */
  mode: "unattended" | "timeout";
  deniedAt: string;
};

export type PipelineUnresolvedTermination = {
  survivors: Array<{ pid: number; startIdentity: string | null; bootEpoch?: string | null }>;
  error: string;
  recordedAt: string;
  sourceRevision?: string;
};

export type PipelineStageRun = {
  stageId: string;
  attempts: PipelineStageAttempt[];
};

export type PipelineCursorState = "pending" | "spawning" | "running" | "reviewing" | "committing";

/** `needs_review` (#1938): a review stage's fail-edge budget was spent and the
    fix that received its last findings wrote a new head, so the current head
    was never reviewed. Not terminal: `continue-review` grants more rounds. */
export type PipelineState = "draft" | "provisioning" | "running" | "needs_decision" | "needs_review" | "paused" | "completed" | "closed";

/** Why review budget stopped this lane: an unreviewed fix in needs_review
    (#1938), or a failed terminal re-check in needs_decision. */
export type PipelineReviewPending = {
  /** A terminal budget re-check judged the current head and failed: retain the decision. */
  terminalRecheck?: true;
  /** The review stage whose fail-edge budget is spent, and its last attempt. */
  stageId: string;
  attempt: number;
  /** The fix stage that received the last findings, and its passed attempt. */
  fixStageId: string;
  fixAttempt: number;
  /** The head the last review judged; null on a handoff recorded before
      reviewed heads were captured. */
  reviewedHead: string | null;
  /** The head the fix wrote; terminalRecheck marks a failed review of it. */
  currentHead: string;
  /** The last review's verdict and how many findings it carried. */
  verdict: StageVerdictStatus;
  findings: number;
  at: string;
};

/** Historical accepted budget extension, append-only. New extensions are
    refused; existing records remain readable and their receipts replayable. */
export type PipelineReviewGrant = {
  clientRequestId: string;
  expectedRevision: string;
  stageId: string;
  /** Failed terminal attempt whose granted fixes must return to this reviewer. */
  terminalAttempt?: number;
  rounds: number;
  reviewedHead: string | null;
  currentHead: string;
  actor: import("@/lib/pauseResumeActor").PauseResumeActor;
  at: string;
};

/** One accepted `accept-head` (#2187 §3.4), append-only: the operator or the
    creator took a head the last fix wrote and nobody reviewed, and the lane
    went on along the review stage's pass edge as `advance` would have. */
export type PipelineReviewAcceptance = {
  clientRequestId: string;
  expectedRevision: string;
  /** The review stage whose spent budget stopped the lane, and its last attempt. */
  stageId: string;
  attempt: number;
  /** The fix that took the last findings, and its passed attempt. */
  fixStageId: string;
  fixAttempt: number;
  reviewedHead: string | null;
  /** The head accepted without a review. */
  currentHead: string;
  actor: import("@/lib/pauseResumeActor").PauseResumeActor;
  at: string;
};

/** Where a converted review's round limit came from: the caller's edit, the
    limit recorded on the stage's review flow, or the limit every review flow
    the pipeline engine created carried. */
export type PipelineLegacyReviewLimitSource = "request" | "flow" | "default";

/** One explicit conversion of a legacy review-loop stage into run stages,
    append-only. `original` is the definition as it was, kept immutable so the
    conversion can be reverted while nothing has run under it. */
export type PipelineLegacyReviewConversion = {
  clientRequestId: string;
  expectedRevision: string;
  stageId: string;
  fixerStageId: string;
  implementerStageId: string;
  reviewLimit: number;
  reviewLimitSource: PipelineLegacyReviewLimitSource;
  original: {
    stages: PipelineStage[];
    run: PipelineStageRun;
    cursor: Pipeline["cursor"];
    /** Absent on conversions that did not rewrite it. */
    stateDetail?: string | null;
  };
  /** `graphDigest` of the stages the conversion wrote; a revert requires it. */
  convertedGraphDigest: string;
  actor: import("@/lib/pauseResumeActor").PauseResumeActor;
  at: string;
  reverted?: { clientRequestId: string; actor: import("@/lib/pauseResumeActor").PauseResumeActor; at: string };
};

/** A stage host a close asked the runtime to kill without confirming that it
    died (#670). Durable, so the possible survivor stays addressable: the board
    keeps showing the closed lane until a later close settles it. */
export type PipelineUnconfirmedHost = {
  stageId: string;
  attempt: number;
  conversationId: string | null;
  agentPath: string | null;
  paneId: string | null;
  launchId?: string | null;
  parkedRefusal?: true;
  operationId: string | null;
  detail: string;
  at: string;
};

export type PipelineCreationIntent = {
  kind: "task-spawn";
  taskId: string;
  launchId: string;
};

/** Durable receipt of finished-attempt host reaping (#574, #1123). Each stage
    attempt is settled independently, so an idle host can be retired while the
    rest of its pipeline runs or waits for a decision. */
export type PipelineTerminalReap = {
  /** Retry custody for a controller batch spread over bounded attempt windows. */
  attemptRounds?: Record<string, number>;
  /** Sweeps in the current unsettled batch that dispatched at least one kill,
      or were cut off by the budget. Reset when a later attempt becomes eligible. */
  rounds: number;
  /** Hosts whose termination this reap evidenced, across all batches. */
  stopped: number;
  lastAt: string;
  /** Stage-attempt keys already proved absent, stopped, or handed to the idle
      lifecycle after the runtime reported a later active turn. */
  settledAttempts: string[];
  /** Set once the current batch has no unfinished host, or the round ceiling is
      reached. A later finished attempt opens a new batch. */
  settledAt: string | null;
};

export type PublicationOrigin =
  | { source: "automatic-recovery"; decisionId: null }
  | { source: "owner-action"; actor: import("@/lib/pauseResumeActor").PauseResumeActor; memberId?: string;
      decisionId: string; retry?: { after: string; challenge: string } };

export type PipelineDeliveryTarget = {
  repository: string;
  remote: string;
  branch: string;
  pr?: number;
  /** `<owner>/<repo>` holding `pr` when that is not the repository `remote`
      pushes to: a PR from a fork, whose number names a PR of the checkout's
      origin. Absent: `pr` is a PR of the delivery remote's repository. */
  prRepository?: string;
  rejectedHead?: string;
};

export type PipelineRepairDelivery = {
  operationId: string | null;
  state: "unreserved" | "in-flight" | "delivered" | "failed" | "unavailable";
  safeToReplace: boolean;
};

export type PipelinePublicationRecovery = {
  sha: string;
  /** Recoverable failures across attempts, manual retries and ownership epochs. */
  failures: number;
  /** Failed publication attempts; superseded admissions are excluded. */
  totalAttempts: number;
  /** First verified App git 403 for this accepted head, retained on takeover. */
  app403Since?: string;
  /** Newest 64 refusal and supersession records. totalAttempts also counts
      failed attempts omitted from this bounded history. */
  history: Array<{ operationId: string; origin?: PublicationOrigin; epoch: number; at: string;
    cause: "cpu-admission" | "infrastructure-deadline" | "interrupted" | "check-failure" | "app-git-403" | "environment" | "remote-refusal" | "superseded";
    detail: string; retryAt: string | null }>;
};

export type PipelinePublicationFailure = {
  step: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  durationMs: number;
  outputTail: string;
  /** Tracked files the accepted head changes against its base branch; absent
      when that could not be read. Zero means the stage cannot have caused it. */
  changedFiles?: number;
  /** The command budget the step ran past, when that is what ended it. */
  timedOutMs?: number;
  /** The push budget at which the repository hook stopped a check that was
      still running, so the push carries no verdict. */
  hookBudgetMs?: number;
  /** The check the hook named as stopped without a verdict. */
  hookStoppedCheck?: string;
  /** Full output proved a deadline with no decisive check or cleanup refusal. */
  retryableDeadline?: boolean;
  /** The proven deadline expired during CPU admission before checks started. */
  admissionDeadline?: true;
  /** The local preparation could not reserve memory headroom for types. */
  memoryAdmissionDeferred?: true;
  /** The scanner reported only a configuration fault, and this head changes
      none of its script inputs. Computed on complete output before redaction. */
  privacyConfigurationFault?: true;
  /** Role memory stayed busy under another state writer through the
      publisher's bounded wait, so the privacy gate's learned-rule values were
      never read and nothing was sent. Retried like any other unfinished push. */
  roleMemoryBusy?: true;
  /** Git refused HTTP access after its App credential helper verified a fresh mint. */
  retryableApp403?: boolean;
  /** Observation clock captured with the refusal, before recovery can restart. */
  observedAt?: string;
};

export type PipelinePublicationResult = (
  | { ok: true; sha: string; remote: "published" | "unavailable"; detail?: string; uncertain?: boolean }
  | { ok: true; sha: string; remote: "unreachable"; detail: string; uncertain?: boolean }
  | { ok: false; error: string }
) & { failure?: PipelinePublicationFailure; outcome?: "not-landed" | "superseded";
  /** Monotonic phase timings and sampled local preparation peak. */
  phaseTimings?: { preparationMs: number; checksMs: number; transportMs: number; peakRssBytes?: number } };

export type PipelineDelivery = {
  target: PipelineDeliveryTarget;
  disposition: "owner" | "comparison";
  publish: "enabled" | "disabled";
  ownerId: string;
  epoch: number;
  active: boolean;
  releasedAt?: string;
  /** Failure already released or explicitly acknowledged by takeover. */
  settledFailure?: string;
  /** A forge identity/ancestry refusal remains authoritative across retries
      and process restarts until the same PR is read back at the accepted head. */
  pullRequestRefusal?: { epoch: number; sha: string; number: number | null; head: string | null; reason: string };
  /** Body refresh deferred while Git proved publication. A review pass can
      replace only an existing marked result for an older head. */
  pendingPullRequestRefresh?: { epoch: number; sha: string; number: number; summary: string; summarySource?: "stage-summary"; kind?: "review-pass" | "fix-review"; nextAttemptAt?: string };
  /** A Git-verified pass handed off to review while the forge could not list
      its first PR. The controller retries discovery/creation from this pass. */
  pendingFirstPullRequest?: { epoch: number; sha: string; stageId: string; attempt: number };
  operation?: {
    id: string;
    origin?: PublicationOrigin;
    /** Pending reservation consumed by this execution. Keeps logical recovery
        identity through native admission without reusing an execution id. */
    reservationId?: string;
    epoch: number;
    sha: string;
    requestKey?: string;
    /** This reservation continues the committing pass. False records that its
        successful push reached a later refusal, which needs an explicit retry. */
    passedStage?: boolean;
    /** Admission snapshot, checked before an asynchronous publisher starts. */
    fence?: string;
    /** Absolute limit carried by an automatic App-403 retry through admission. */
    app403Deadline?: string;
    state: "pending" | "running" | "settled";
    executor?: { pid: number; identity: string | null; lock: string; lockIdentity?: string; finished?: boolean;
      /** Current child's execution limit; its private ledger credits admission
          waits even when the Viewer generation has exited. */
      command?: { deadline: string; waitRoot: string };
      /** Run-specific inherited fence; a later shared-lock owner cannot supply it. */
      runLock?: { path: string; identity: string };
      result?: PipelinePublicationResult };
    result?: PipelinePublicationResult;
  };
  journal: Array<{ at: string; kind: "claim" | "comparison" | "release" | "takeover" | "denied" | "recovery"; ownerId: string; epoch: number; conversationId: string | null; reason: string }>;
};

export type PipelineStageHostRef = {
  stageId: string;
  attempt: number;
  conversationId: string | null;
  agentPath: string | null;
  paneId: string | null;
  /** Set for a conversation a stage agent spawned and the pipeline adopted, so
      the report distinguishes it from the stage's own launch. */
  adopted?: true;
  /** The attempt's immutable launch identity. A stop that has to act on the
      registry row alone (#1501) binds the row to this launch's receipt. */
  launchId?: string | null;
};

/**
 * What closing a pipeline did to its stage hosts, and what it left on disk
 * (#670). `stopped` is empty and `alreadyStopped` may be populated when nothing
 * was burning quota; a non-empty `stillRunning` keeps the closed lane visible.
 */
export type PipelineCloseReport = {
  /** Recorded hosts still awaiting teardown. */
  pending: PipelineStageHostRef[];
  /** Runtime-host continuation fences still awaiting cancellation. Older close
      receipts omit this list. A host stop cannot settle these fences. */
  pendingContinuations?: Array<PipelineStageHostRef & { conversationId: string; detail?: string }>;
  /** Pending while launch reconciliation, continuation, host, flow or worktree work is owed. */
  status: "pending" | "settled";
  /** Hosts this close terminated, with termination evidenced. */
  stopped: PipelineStageHostRef[];
  /** Launched stages — settled or parked included — whose host was already gone. */
  alreadyStopped: PipelineStageHostRef[];
  /** Kills the runtime accepted without confirming termination in time. The
      operation id keeps the possible survivor addressable. */
  unconfirmed: Array<PipelineStageHostRef & { operationId: string | null; detail: string }>;
  /** Review rounds whose live reviewer this close terminated through the flow.
      Headless reviewers are child processes with no registry entry, so they are
      counted here rather than in `stopped`. */
  reviewers: Array<{ stageId: string; attempt: number; flowId: string; round: number }>;
  /** Unconfirmed hosts the operator explicitly dismissed on this close. */
  acknowledged: Array<PipelineStageHostRef & { detail: string }>;
  /** Hosts that survived teardown, so the close cannot claim to be clean. */
  stillRunning: Array<PipelineStageHostRef & { error: string }>;
  /** Stop failures demoted by durable terminal evidence. */
  notes: Array<PipelineStageHostRef & { detail: string }>;
  /** Uncommitted stage work preserved in the worktree; null when unprovisioned. */
  worktree: { dir: string; uncommitted: string[]; truncated: boolean; error?: string } | null;
};

/** Evidence belongs to the recorded host even when a review round replaces it. */
export type PipelineCloseHostEvidence = Pick<PipelineStageAttempt,
  "effectiveRole" | "startedAt" | "state" | "error" | "completedAt" | "verdict" | "unresolvedTermination">;

/** Durable close custody, understood regardless of the activation feature flag. */
export type PipelineCloseTeardown = {
  /** Optional for obligations written before host evidence was frozen. */
  hosts?: Array<{ target: PipelineStageHostRef; evidence: PipelineCloseHostEvidence }>;
  id: string;
  phase: "pending" | "running" | "settled";
  owner?: import("@/lib/processIdentity").ProcessIdentity;
  waitingForActivation: boolean;
  acknowledgeHosts: boolean;
  flow: { id: string; stageId: string; attempt: number } | null;
};

/** Nothing of the pipeline is still running: its close teardown settled with
    every host confirmed gone, no close waits on a spawn, and no delivery is in
    flight. A completed or closed pipeline that fails this still owns its
    checkout. */
export function pipelineActivitySettled(pipeline: {
  closeTeardown?: Pick<PipelineCloseTeardown, "phase"> | null;
  closeReport?: Pick<PipelineCloseReport, "stillRunning" | "unconfirmed"> | null;
  activationCloseRequested?: boolean | null;
  delivery?: { active?: boolean | null; operation?: { state?: string | null } | null } | null;
}): boolean {
  if (pipeline.closeTeardown && (pipeline.closeTeardown.phase !== "settled" || pipeline.closeReport?.stillRunning.length || pipeline.closeReport?.unconfirmed.length)) return false;
  if (pipeline.activationCloseRequested) return false;
  if (pipeline.delivery?.active || pipeline.delivery?.operation?.state === "running") return false;
  return true;
}

export type PipelineRemoteAction = {
  id: string;
  action: "retry-stage" | "takeover" | "skip-stage";
  state: "pending" | "settled";
  fence: string;
  at: string;
  settledAt?: string;
  error?: string;
  actor: import("@/lib/pauseResumeActor").PauseResumeActor | null;
  /** Full commit requested by an exact skip, retained before Git runs. */
  acceptedSha?: string;
  /** Older intents can misattribute agent skips to the operator; actor alone is no waiver. */
  operatorCriticSkip?: true;
  retryReceipt?: { launchId: string; state: import("./engine").PipelineSpawnReceipt["state"]; claimId?: string };
  takeover?: { expectedOwner: string; expectedEpoch: number; reason: string };
};

export type PipelineConversationSource = {
  conversationId: string;
  branch: string;
  head: string;
  capturedAt: string;
};

export type Pipeline = {
  /** Server-attributed member scope, retained across stage retries and restart. */
  workspace?: import("@/lib/accounts/migration/contracts").LaunchProfile["workspace"];
  /** Receipt-owned invention provenance, retained across attachment edits. */
  proactiveTaskIds?: string[];
  /** Historical context only; never grants creator or spawn authority. */
  conversationSource?: PipelineConversationSource;
  closeTeardown?: PipelineCloseTeardown;
  closeReport?: PipelineCloseReport;
  /** Flow ids created by a stale controller snapshot and retained until their cleanup succeeds. */
  pendingReviewFlowCleanup?: string[];
  /** Retained until a close requested during spawn has completed teardown. */
  activationCloseRequested?: boolean;
  /** Viewer publication ownership. Agent tools remain unrestricted. */
  delivery?: PipelineDelivery;
  remoteAction?: PipelineRemoteAction;
  /** Legacy lanes observe their repository identity before claiming delivery. */
  publicationAdmission?: { id: string; origin?: PublicationOrigin; sha: string; fence: string; state: "pending" | "settled"; error?: string };
  /** Opt-in. After a failure only a fresh owner decision can reserve a retry. */
  publicationRetryGate?: { after?: string };
  /** Per-head publication recovery survives a takeover and a new stage attempt. */
  publicationRecovery?: Record<string, PipelinePublicationRecovery>;
  creationRequest?: { key: string; digest: string };
  id: string;
  task: string;
  /** Public PR title, independent of the board title. Defaults to derived English prose. */
  prTitle?: string;
  /** Durable board-task membership. The legacy `task` field remains the title. */
  taskIds: string[];
  /** Launch-correlated creation evidence reserved before task-spawn actuation. */
  creationIntent?: PipelineCreationIntent;
  /** Declaration frozen at lane creation; null fields are unknown. */
  taskClass?: import("./accounting").LaneClass;
  /** Pinned specification and acceptance criteria, matching Flow.spec from #85. */
  spec?: string;
  /** Caller-produced source handoff and tracked skill references, shared by stage runtimes. */
  inputContext?: import("./prompts").StagePromptContext;
  project: string;
  repoDir: string;
  worktreeDir: string;
  branch: string;
  baseBranch: string;
  baseRef: string;
  /** The caller explicitly pinned baseRef; automatically fetched bases are not pins. */
  baseRefPinned?: boolean;
  lastPassedCommit: string;
  /** Omitted publishes when the owner delivery has a remote; otherwise local-only. See {@link PipelinePublication}. */
  publication?: PipelinePublication;
  /** The revision the orchestrator last published to the delivery branch under
      the `remote-branch` policy. Under that policy the review layer fences
      every round on the published head, so publication is the pipeline's job,
      not a stage's; recording what landed lets a steady state skip the remote
      probe entirely. Null while nothing is published. */
  publishedCommit?: string | null;
  /** Fresh publication producer attempts spent by this lane. Kept separately
      from attempt history so controller recovery reads the budget in constant work. */
  publicationProducerRepairs?: number;
  stages: PipelineStage[];
  runs: PipelineStageRun[];
  /** The cursor carries the durable relay record (#353): the forwarded input and
      the activating edge are persisted in the same atomic write as the verdict
      that advanced here, so a crash between advance and spawn replays the
      identical prompt. */
  cursor: { repeatReason?: import("./accounting").RepeatReason; admittedAt?: string; stageId: string; state: PipelineCursorState; input: string | null; activatedBy: PipelineEdgeActivation | null; launchedBy?: PipelineHandLaunch } | null;
  state: PipelineState;
  pausedState: Exclude<PipelineState, "paused" | "draft"> | null;
  /** When the pipeline was last paused, and when it was last resumed. Durable
      because they are the only record a pause/resume transition leaves: the
      lifecycle journal (#686) derives its `stage_paused`/`stage_resumed` events
      from them, and a key built on the timestamp is what lets a second pause
      after a resume be a genuinely new event instead of a replay of the first. */
  pausedAt?: string | null;
  /** Last pause's reason, condition and server-attributed author. Legacy pauses have none. */
  pause?: import("./pauseMetadata").PipelinePause;
  resumedAt?: string | null;
  /** Durable control token: even same-clock pause/resume cancels old work. */
  controlGeneration?: string;
  stateDetail: string | null;
  /** The bounded backoff a lane in `provisioning` is waiting out after a
      transient Git or network failure (#2115, #2176, #2220). Cleared when
      provisioning succeeds or parks. */
  provisioningWait?: PipelineBoundedWait;
  /** Server-owned controller evidence. Never returned by a public projection. */
  provisioningJob?: import("./provisioningRecord").ProvisioningRecord;
  /** The controller verified this lane's checkout before preparing dependencies. */
  checkoutVerified?: true;
  lastProvisioningInterruption?: import("./provisioningRecord").ProvisionInterruption;
  provisioningStep?: import("./provisioningRecord").ProvisioningStepView;
  srcPath: string | null;
  srcConversationId: string | null;
  /** The seat's parallel self that created the lane on the seat's behalf
      (docs/design/ghost-seat.md §4 rules 2-3): `srcConversationId` stays the
      seat, which owns the lane, and this keeps the hand that made it. */
  srcDeputyConversationId?: string | null;
  createdAt: string;
  closedAt: string | null;
  hiddenAt?: string | null;
  /** When the operator took this lane off the phone board's queue (#1671).
      Presentation only and reversible: the lane's state, hosts, worktree and
      transcripts are untouched, and `undismiss` clears it. `hiddenAt` cannot
      carry this, because every reader takes it to mean closed or discarded. */
  dismissedAt?: string | null;
  /** Who cleared the lane off the queue at `dismissedAt`, attributed on the
      server (docs/design/needs-attention.md §5). Absent on a dismissal written
      before attribution existed. */
  dismissedNote?: string;
  dismissedBy?: import("@/lib/attention/dismissalTypes").DismissedBy | null;
  /** Projection only, never stored: who answers what the lane waits on when
      it is not the operator (docs/design/attention-auto-resolve.md), stamped
      by `/api/files` for the movement it names. */
  attentionRoute?: import("@/lib/attention/routeTypes").AttentionRouteMark;
  /** PRs and issues attached by hand (#2059), at most MAX_WORK_LINKS. What the
      pipeline's own branches, `delivery.pr` and stage provenance say is joined
      at read time and never stored here. */
  workLinks?: import("@/lib/forge/workLinks").StoredWorkLink[];
  /** Durable settlement of issues delivered by this lane. */
  issueDelivery?: import("@/lib/forge/issueDelivery").IssueDelivery[];
  /** Hosts the last close could not confirm terminated. Present only while one
      is outstanding; a close that confirms every kill clears it. */
  unconfirmedHosts?: PipelineUnconfirmedHost[];
  /** Bounded physical-process proofs for outstanding hosts. A changed source
      identity invalidates its cursor; completed hosts retain no proof state. */
  hostTerminationProofs?: Record<string, import("./hostTerminationProof").HostTerminationProgress>;
  /** Receipt of the finished-host sweep completion triggers (#574). Absent
      until the pipeline first settles terminally with launched hosts to check. */
  terminalReap?: PipelineTerminalReap;
  /** Read-model marker set when a hidden container is projected for a pinned
      member, or for a closed lane still holding an unconfirmed host. */
  restored?: boolean;
  /** Durable user pin for the desktop board's world-space pipeline group. */
  pos?: { x: number; y: number };
  /** Accepted graph edits, oldest first, at most MAX_PIPELINE_GRAPH_EDITS. */
  graphEdits?: PipelineGraphEdit[];
  decisionAnswers?: PipelineDecisionAnswer[];
  /** Present exactly while `state` (or `pausedState`) is `needs_review` (#1938). */
  reviewPending?: PipelineReviewPending;
  /** Accepted continue-review grants, oldest first (#1938). */
  reviewGrants?: PipelineReviewGrant[];
  /** Accepted accept-head answers, oldest first (#2187 §3.4). */
  reviewAcceptances?: PipelineReviewAcceptance[];
  /** Explicit legacy review-loop conversions, oldest first. */
  legacyReviewConversions?: PipelineLegacyReviewConversion[];
  /** Accepted stage completion calls, oldest first, at most
      MAX_PIPELINE_STAGE_REPORTS (graph slice 2). */
  stageReports?: PipelineStageReportEntry[];
  /** The merge runner's record (#2187 §4.4), present once a completed lane
      was queued to merge under its project's "merge when the review passes"
      setting, or once its PR was seen merged by anyone. */
  merge?: PipelineMerge;
  /** Present while automatic readiness and merge are held, even before a PR exists. */
  mergeHeldBy?: "creator" | "project seat" | "operator";
  /** A completed lane gets its normal archive window again on release. */
  mergeReleasedAt?: string;
  /** The linked tasks this pipeline finishes (#2187 §5.1), a subset of
      `taskIds`. When the lane is finished (§5.2) each moves to Done, once no
      other started pipeline on it is still open. Absent reads as none. */
  finishesTaskIds?: string[];
  /** Each task this pipeline moved to Done, or found there already, once
      (§5.3): a task the operator reopens afterwards is left open. */
  taskFinishes?: PipelineTaskFinish[];
  /** A finished marked pipeline's tasks whose move waits on other open
      pipelines on the same task, with their ids. Cleared by the move. */
  taskFinishWaits?: PipelineTaskFinishWait[];
  /** The conflict and base movement this successor was created to refresh. */
  refreshOf?: PipelineRefreshOf;
  /** Board summary only: the stored lane's revision, the value
      `GET /api/pipelines/:id` answers as `revision`. Never stored. */
  boardRevision?: string;
  /** Presentation only. Accepted head verified before omitting the publication
      result or by a linked merged PR in the forge cache. */
  boardPublishedHead?: string;
  /** Presentation only. A linked machine sends the wait without commit ids. */
  remoteUnpublished?: true;
  /** Board summary only, on a lane that names no task: the tasks its own
      conversations link to it that the summary did not carry, by the task's
      project. The lane's menu reads them by id. Never stored. */
  boardLinkedTaskIds?: Record<string, string[]>;
  /** Board summary only: long texts and attempt bodies were left out. */
  omitted?: { texts: true };
};

export type PipelineTaskFinish = {
  taskId: string;
  at: string;
  /** `moved`: this pipeline moved the task to Done; `already-done`: the task
      was there when the pipeline finished, and only the finish is recorded. */
  outcome: "moved" | "already-done";
};

export type PipelineTaskFinishWait = {
  taskId: string;
  since: string;
  /** The other open pipelines the move waits on. */
  open: string[];
};

/** Where an automatic merge stands (#2187 §4.4). `queued`, `checking`,
    `waiting-checks`, `updating` and `merging` belong to the runner; `merged`
    is final; `blocked` waits for `retry-merge`; `cancelled` means the setting
    was turned off while the merge only waited. `refreshing` belongs to a
    successor pipeline and stays outside the runner's queue. Once that successor
    completes, its merge progress is reflected here; the record with
    `refresh.pipelineId` remains delegated and never enters the queue itself. */
export type PipelineMergeState = "refreshing" | "queued" | "checking" | "waiting-checks" | "updating" | "merging" | "merged" | "blocked" | "cancelled";

export const PIPELINE_MERGE_LIVE_STATES: ReadonlySet<PipelineMergeState> = new Set(["queued", "checking", "waiting-checks", "updating", "merging"]);

export type PipelineMergeMethod = "squash" | "merge" | "rebase";

export type PipelineRefreshOf = {
  pipelineId: string;
  base: string;
};

export type PipelineRefresh = {
  /** Forge base captured with the tip; absent on older reservations. */
  baseBranch?: string;
  attempt: number;
  base: string;
  head: string;
  key: string;
  digest: string;
  requestedAt: string;
  pipelineId: string | null;
};

export type MergeAdmissionAudit = {
  actor: { kind: "operator" } | { kind: "seat"; conversationId: string };
  at: string;
  beforeSetting: boolean;
  review?: { conversationId: string; buildConversationId: string; head: string; at: string; epoch: number };
};

export type PipelineMerge = {
  explicitAdmission?: MergeAdmissionAudit;
  /** No PR was created; landing is a guarded Git fast-forward of the exact
      reviewed publication and is confirmed from the remote base ref. */
  gitOnly?: true;
  /** A proactive write began without a terminal forge receipt. Only receipt
      reconciliation, never a repeated write, may advance it automatically. */
  effectUncertain?: boolean;
  /** A definitive author refusal leaves one retry without the override. */
  authorRetry?: { repository: string; prNumber: number; head: string; attempt: number };
  /** Enrolled when this release automatically lands the PR. */
  postMergeWatch?: boolean;
  /** Required main checks passed on this exact merge commit. */
  postMergeVerifiedAt?: string;
  recovery?: MergeRecovery;
  /** Durable create reservation; a missing id is replayed on the next sweep. */
  refresh?: PipelineRefresh;
  state: PipelineMergeState;
  /** Who merged it: the runner, or anyone else (the PR was seen merged). */
  by: "auto-merge" | "outside" | null;
  /** `<owner>/<repo>`, lower-cased, and the pull request's number.
      A missing PR stays null while blocked or retrying its resolution. */
  repository: string;
  prNumber: number | null;
  /** The setting's `changedAt` the lane was queued under. */
  policyChangedAt: string;
  /** The head the lane finished on (its `lastPassedCommit`). */
  reviewedHead: string;
  /** `reviewedHead`, then each head the runner's own updates produced. The PR
      head must be in it. */
  chain: string[];
  /** One entry per base update: an older runner's `update-branch`, or the
      runner's own merge of the base tip `base` into the chain tip, the exact
      `commit` it recorded before pushing. `head` stays null until the update's
      commit is seen on the PR and admitted to the chain. `attempt` is the value
      of `attempts` that issued it: a red check on its head is final only within
      that attempt. Records from an older runner lack it until their next read. */
  updates: Array<{ requestedAt: string; head: string | null; commit?: string; base?: string; attempt?: number }>;
  /** Every check name seen on any head of this PR, a union. */
  seenChecks: string[];
  /** Optional red checks on the last observed open head; retained after landing. */
  optionalFailedChecks?: string[];
  /** The head the check clock runs for, when it was first seen, and the check
      names of the previous read of that head. */
  head: string | null;
  headSeenAt: string | null;
  lastChecks: string[] | null;
  /** When the runner last read the PR, and the earliest it reads again. */
  readAt: string | null;
  nextReadAt: string | null;
  /** Reads in a row that `gh` could not answer. */
  readFailures?: number;
  /** When the lane entered the queue: its completion. Orders the queue. */
  requestedAt: string;
  mergedHead: string | null;
  mergeCommit: string | null;
  method: PipelineMergeMethod | null;
  mergedAt: string | null;
  /** Accepted `retry-merge` answers. */
  attempts: number;
  /** Plain sentence while `blocked` or `cancelled`, or what the runner waits on. */
  reason: string | null;
  blockedAt: string | null;
  updatedAt: string;
};

/** Project a hold alongside the current stage detail without changing controller state. */
export function withMergeHoldDetail(pipeline: Pipeline): Pipeline {
  if (!pipeline.mergeHeldBy) return pipeline;
  const hold = `Merge held by ${pipeline.mergeHeldBy}`;
  if (pipeline.stateDetail?.startsWith(hold)) return pipeline;
  return { ...pipeline, stateDetail: [hold, pipeline.stateDetail].filter(Boolean).join(" · ") };
}

export type CreatePipelineRequest = {
  taskClass?: import("./accounting").DeclaredClass;
  /** `prRepository`: see {@link PipelineDeliveryTarget}; it must be the checkout's origin. */
  delivery?: { branch: string; remote?: string; pr?: number; prRepository?: string; rejectedHead?: string; comparison?: boolean };
  task: string;
  /** Public PR title, independent of the board title. Defaults to derived English prose. */
  prTitle?: string;
  mergeHold?: boolean;
  taskIds?: string[];
  /** #2187 §5.1: `true` marks every linked task as one this pipeline
      finishes, a list marks those ids; an id outside `taskIds` is dropped
      and named in the answer. */
  finishesTask?: boolean | string[];
  spec?: string;
  /** Caller-produced source handoff and tracked skill references, shared by stage runtimes. */
  inputContext?: import("./prompts").StagePromptContext;
  repoDir: string;
  /** Merge target branch; defaults to main when the pipeline starts. */
  baseBranch?: string;
  /** Explicit git commit-ish to pin; defaults to the fetched origin branch. */
  baseRef?: string;
  stages: PipelineStageInput[];
  /** Creator transcript. API callers may omit it only when caller authentication can derive it. */
  src?: string;
  autoStart?: boolean;
  /** Omitted follows the delivery remote; internal never pushes; remote-branch requires a remote. */
  requirePublicationRetryGrant?: boolean;
  publication?: PipelinePublication;
};

/* The accepted actions, declared once (#774). The MCP tool schema publishes
   these to callers and the PATCH route admits exactly this set; an action added
   to one and forgotten in the other is the defect this constant prevents. */
export const PIPELINE_ACTIONS = [
  "publish",
  "set-delivery-remote",
  "takeover",
  "start",
  "update-draft",
  "set-position",
  "add-stage",
  "remove-stage",
  "reorder-stage",
  "set-edge",
  "pause",
  "resume",
  "retry-stage",
  "resolve-decision",
  "continue-review",
  "accept-head",
  "preview-legacy-review",
  "convert-legacy-review",
  "revert-legacy-review",
  "skip-stage",
  "override-stage",
  "link-task",
  "unlink-task",
  "set-src",
  "delete",
  "close",
  "dismiss",
  "undismiss",
  "attach-link",
  "detach-link",
  "retry-merge",
  "set-merge-hold",
] as const;

export type PipelineAction = (typeof PIPELINE_ACTIONS)[number];

export type PatchPipelineRequest = {
  admitBeforeSetting?: boolean;
  reviewConversationId?: string;
  repeatReason?: import("./accounting").RepeatReason;
  /** Required for resolve-decision, continue-review and accept-head, preserved as its durable receipt key. */
  clientRequestId?: string;
  /** Opaque revision returned by get_pipeline or the pipeline detail route. */
  expectedRevision?: string;
  /** Answer to the settled question, up to MAX_DECISION_ANSWER_CHARS. */
  answer?: string;
  /** for continue-review (#1938): review rounds to add, 1..MAX_FAIL_EDGE_ROUNDS. */
  addRounds?: number;
  /** for preview/convert-legacy-review: the finite review limit to convert to,
      1..MAX_FAIL_EDGE_ROUNDS; absent, the stage's recorded limit is used. */
  reviewLimit?: number;
  /** for preview/convert-legacy-review: the run stage whose role the fixer
      copies, when more than one run passes into the review. */
  implementerStageId?: string;
  expectedOwner?: string;
  expectedEpoch?: number;
  publicationRetryChallenge?: string;
  acceptedSha?: string;
  /** publish: public replacement for a parked PR body, guarded by expectedRevision. */
  prSummary?: string;
  /** set-delivery-remote: configured Git remote name, default origin; fills an empty target only. */
  remote?: string;
  reason?: string;
  /** Pause immediately stops the running turn only when explicitly requested. */
  stopNow?: boolean;
  /** pause only: a date or a cached account usage window below a percentage. */
  resumeCondition?: import("./pauseMetadata").PipelineResumeCondition;
  action: PipelineAction;
  mergeHold?: boolean;
  applyNow?: boolean;
  /** override-stage applyNow without a cut. `none` lets the running turn finish: Turbo's revert of a
      tier, and a Codex effort change on the same account (the composer's persistent mode). */
  applyNowCut?: "boundary" | "none";
  /** override-stage: the Turbo episode key; boundary tier changes affect the running attempt only. */
  turbo?: string;
  /** Board task used by link-task and unlink-task. */
  taskId?: string;
  /** for link-task (#2187 §5.1): whether this pipeline finishes the task.
      On a task already linked it only sets or clears the flag; absent leaves
      the flag as it is. */
  finishes?: boolean;
  /** for attach-link and detach-link (#2059): a PR or issue as `#123`, `123`,
      `PR 123`, `owner/repo#123` or a github.com URL, or a list of them. */
  link?: string | number | Array<string | number>;
  /** for attach-link: overrides whether the number is a PR or an issue. */
  kind?: import("@/lib/forge/workLinks").WorkLinkKind;
  /** attach-link only: true marks partial delivery, false marks full delivery. */
  part?: boolean;
  /** Creator transcript used by set-src. */
  srcPath?: string;
  /** Explicit authorization to replace existing creator lineage. */
  overwrite?: boolean;
  agentMemoryMaxBytes?: number | null;
  /** for override-stage: the stage's cloud observation limit; null returns to the default. */
  cloudLimitMinutes?: number | null;
  /** for override-stage: the not-yet-started stage to re-configure (issue #118
      on-canvas stage controls). Only fields present are changed; a stage that
      already ran an attempt is rejected so the override always targets the future.
      `role` swaps the canonical role (resolved through the registry like create,
      with the same param + disallowed-role validation); `null` clears it back to
      the Builder default. Changing the role resets any unpinned engine/model/
      effort to the new role's defaults; an explicit engine/model/effort still wins. */
  stageId?: string;
  /** retry-stage identity fence for a retry initiated from a launch receipt. */
  launchId?: string;
  /** The read a graph edit was made against (#1695 C7, graph slice 1). On
      override-stage and set-edge it is the `stageDigest` of `stageId`, which
      covers the stage's edges; on add-stage, remove-stage and reorder-stage it
      is the `graphDigest` of the whole ordered plan. `GET /api/pipelines/:id`
      and `get_pipeline` answer both. A plan that no longer has it answers 409
      `STAGE_CHANGED` and is left unchanged. */
  expectedStageDigest?: string;
  /** For retry-stage, skip-stage, resolve-decision and immediate pause, the stage the caller saw. A pipeline no longer waiting on it answers 409 `STAGE_CHANGED`
      before anything is closed, reset or started. Deliberately not `stageId`,
      which on retry-stage names a launch-receipt retry. */
  expectedStageId?: string;
  /** with `expectedStageId`: the `n` of that stage's latest own (non-historical)
      attempt the caller saw, or `0` when it saw none yet (a provisioning park).
      A different latest attempt answers 409 `STAGE_CHANGED`; `null` and other
      non-integers are malformed. On override-stage with `applyNow` it stands
      alone and names the running attempt the caller saw. */
  expectedAttempt?: number;
  /** for override-stage with `applyNow`: the conversation the caller saw
      running the attempt. An attempt another conversation runs by then answers
      409 `STAGE_CHANGED` before any runtime or definition is changed. */
  expectedConversationId?: string;
  runtime?: PipelineStageRuntime;
  role?: PipelineRoleRef | null;
  engine?: FlowEngine;
  model?: string | null;
  effort?: string | null;
  serviceTier?: string | null;
  /** for override-stage: the not-yet-started run stage's access. Review-loop
      stages stay read-only (the resolver rejects read-write there). */
  access?: PipelineAccess;
  /** for override-stage: the account the stage runs on (#1279); `null` clears
      the pin back to the project's ordinary selection. Refused when the
      project's binding does not allow the named account. */
  account?: string | null;
  prompt?: string;
  task?: string;
  spec?: string;
  repoDir?: string;
  /** for set-position: exact world coordinates selected by a user drag. */
  pos?: { x: number; y: number };
  stage?: PipelineStageInput;
  /** add-stage: explicitly splice into this stage's pass edge. */
  after?: string;
  index?: number;
  stageIds?: string[];
  toIndex?: number;
  /** for close: dismiss the hosts a previous close could not confirm, once the
      operator has judged them (a recycled pane id can look alive forever, so an
      unidentifiable host would otherwise pin the closed lane to the board).
      Only unconfirmed hosts are dismissed; one proven to be still running still
      refuses the close. */
  acknowledgeHosts?: boolean;
  /** for set-edge (#353): rewires `stageId`'s pass or fail edge. `to: null`
      clears it (a cleared pass edge makes the stage terminal). A stage that has
      already run keeps its pass edge frozen (history names its successor); a
      fail edge freezes once traversed. `maxRounds` bounds fail-edge cycles. */
  edge?: PipelineEdgeKind;
  to?: string | null;
  maxRounds?: number;
  /** Fail edges only: what happens once `maxRounds` is spent (#1868). */
  onExhausted?: PipelineFailEdgeExhaustion;
};

export type PipelinesResponse = {
  pipelines: Pipeline[];
};

/** Why a running stage attempt was replaced: the service restarted under it,
    its host was found gone, or Delegatus stopped a host whose turn went silent. */
export type PipelineStageInterruptionCause = "restart" | "host-lost" | "engine-stop";
