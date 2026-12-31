import type { ProcessIdentity } from "@/lib/processIdentity";
import type { AccountContext } from "@/lib/accounts/contracts";
import type { CloudSessionUsage } from "@/lib/activity/tokenUsage";
import type { EffectivePipelineRole, PipelineStage, PipelineStageRuntime, PipelineStageAttempt } from "./types";
import { stageVerdictFrom, type ParsedStageVerdict, type RejectedStageVerdict } from "./verdict";

/** Budget of a cloud stage from its admission: preparation and submission. */
export const CLOUD_STAGE_TIMEOUT_MS = 30 * 60_000;
/** How long a submitted cloud turn is observed, from its task receipt, before the
 * lane parks (#4773). Builds and reviews run 40–120 minutes, and a reader or a
 * writer that is still running is not a reason to park. A stage may name its own. */
export const CLOUD_TURN_LIMIT_MS = 4 * 60 * 60_000;
/** The bounds of a stage's own `cloudLimitMinutes`. */
export const CLOUD_LIMIT_MIN_MINUTES = 10;
export const CLOUD_LIMIT_MAX_MINUTES = 24 * 60;
export const CLOUD_LIMIT_REFUSAL = `cloudLimitMinutes must be null or whole minutes from ${CLOUD_LIMIT_MIN_MINUTES} through ${CLOUD_LIMIT_MAX_MINUTES}`;
export const CLOUD_POLL_BASE_MS = 2_000;
export const CLOUD_POLL_MAX_MS = 30_000;
/** A finished turn's diff travels in small sequential container reads, so its
 * time grows with its size (#4797). This bounds each step of the export — the
 * setup, then every chunk — and restarts after each chunk that arrives. */
export const CLOUD_SAVE_STEP_MS = 3 * 60_000;
/** Ceiling on one whole export. The largest accepted diff, uncompressible, is
 * under 2,800 chunks; at the 0.63 s measured per chunk that is half an hour. */
export const CLOUD_SAVE_MAX_MS = 60 * 60_000;
/** One command of that export; a large checkout's diff outlasts the 15 seconds of an ordinary command. */
export const CLOUD_SAVE_COMMAND_MS = 2 * 60_000;
/** How long after the stage wait limit a held task is still watched for its diff. */
export const CLOUD_SAVE_WINDOW_MS = 24 * 60 * 60_000;
export const CLOUD_SAVE_RETRY_MAX_MS = 5 * 60_000;
/** Consecutive `environment_offline` refusals that prove the container is gone; a slow one gets these tries. */
export const CLOUD_SAVE_OFFLINE_LIMIT = 5;

export type CloudRuntime = Exclude<PipelineStageRuntime, "local">;
export function isCloudRuntime(value: unknown): value is CloudRuntime { return value === "codex-cloud" || value === "claude-cloud"; }
/** The provider's name in every operator-visible message. */
export function cloudLabel(runtime: CloudRuntime): string { return runtime === "claude-cloud" ? "Claude Cloud" : "Codex Cloud"; }
export function cloudEngine(runtime: CloudRuntime): "claude" | "codex" { return runtime === "claude-cloud" ? "claude" : "codex"; }
/** A submission with no receipt whose outcome is unknown: the provider may be running it. */
export function cloudSubmissionUnknown(cloud: CloudStageAttempt): boolean {
  return !cloud.taskId && (cloud.submissionUnresolved === true || cloud.phase === "submitting"
    || cloud.phase === "failed" && cloud.submissionUnresolved !== false);
}

/** How a cloud attempt's conversation is named where a local one names its
 * transcript file: the reader, the open agents, the Stages window and the
 * phone's screen all address it by this. No file stands behind it. */
export function cloudConversationPath(pipelineId: string, stageId: string, attempt: number): string { return `cloud:${pipelineId}:${stageId}:${attempt}`; }
export function isCloudConversationPath(path: string | null | undefined): boolean { return path?.startsWith("cloud:") === true; }
/** The lane a cloud conversation belongs to, among these: its name starts with the lane's id. */
export function cloudConversationLane<T extends { id: string }>(path: string, pipelines: readonly T[]): T | null {
  return pipelines.find((pipeline) => path.startsWith(`cloud:${pipeline.id}:`)) ?? null;
}
/** The attempt a conversation of the cloud stands for, as the board names it. */
export type CloudAttemptRef = {
  pipelineId: string;
  stageId: string;
  /** The engine's own number of the attempt, which the read names. */
  attempt: number;
  runtime: CloudRuntime;
  /** The account that submitted the task, when the record names one. */
  accountId: string | null;
  /** The provider's own page of the task. */
  taskUrl: string | null;
  /** The stage was given up with nothing saying how the remote turn ended: it may still be running. */
  unresolved?: true;
};
/** Whether the provider may still add steps to a cloud attempt, by the engine's own last observation. */
export function cloudTurnRunning(pipeline: { closedAt?: string | null }, attempt: Pick<PipelineStageAttempt, "historical" | "completedAt" | "cloud">): boolean {
  const { cloud } = attempt;
  return cloud?.phase === "polling" && !pipeline.closedAt && !attempt.historical && !attempt.completedAt
    && !cloud.save?.completed && (cloud.observed?.state ?? "pending") === "pending";
}
/** What the record knows of how the remote turn ended. The stage's own state is
 * no answer: the engine also fails an attempt after its turn completed (a moved
 * head, a refused diff), and stops watching a task that may still be running. */
export function cloudTurnEnd(cloud: CloudStageAttempt): "completed" | "failed" | "unknown" {
  if (cloud.observed?.state === "completed" || cloud.phase === "completed" || cloud.result || cloud.patch || cloud.save?.completed) return "completed";
  return cloud.failureConfirmed || cloud.observed?.state === "failed" ? "failed" : "unknown";
}
/** Shared result projection, including durable records written before fallback was refused. */
export function stageExecution(stage: Pick<PipelineStage, "runtime">, attempt: PipelineStageAttempt | null | undefined) {
  const requestedRuntime = attempt?.definition ? attempt.definition.runtime ?? "local"
    : attempt?.cloud ? "codex-cloud" : attempt ? "local" : stage.runtime ?? "local";
  const movedLocal = attempt?.executionRuntime === "cloud-then-local" || !!attempt?.cloud?.fallback;
  const unresolved = !!attempt?.cloud && cloudSubmissionUnknown(attempt.cloud);
  const executionRuntime = movedLocal ? "local-after-cloud-failure" as const
    : attempt?.cloud?.taskId ? "cloud" as const
    : unresolved ? "unknown" as const
    : isCloudRuntime(requestedRuntime) ? "not-executed" as const
    : attempt?.startedAt ? "local" as const : "not-executed" as const;
  return { requestedRuntime, executionRuntime,
    reason: (movedLocal ? attempt?.cloud?.fallback?.reason ?? attempt?.cloud?.error ?? attempt?.error
      : unresolved ? attempt?.cloud?.error ?? attempt?.error ?? "Cloud submission outcome is unresolved"
      : attempt?.cloud?.phase === "failed" ? attempt.cloud.error ?? attempt.error
        : isCloudRuntime(requestedRuntime) && attempt?.state === "failed" ? attempt.error : null) ?? null };
}

/** Absent and null both mean the default limit. */
export function validCloudLimitMinutes(value: unknown): value is number | null | undefined {
  return value === undefined || value === null
    || Number.isSafeInteger(value) && Number(value) >= CLOUD_LIMIT_MIN_MINUTES && Number(value) <= CLOUD_LIMIT_MAX_MINUTES;
}

/** The observation limit a stage gets, in minutes. */
export function cloudTurnLimitMinutes(stageLimit: number | null | undefined): number {
  return stageLimit ?? CLOUD_TURN_LIMIT_MS / 60_000;
}

/** Hosted app-server notifications and reads must be scoped to this pair. */
export type CloudThreadReference = { threadId: string; turnId: string;
  hosted?: { environmentId: string; cwd: string; model: string } };

/** The assignment text a new journal's digests cover. */
export const CLAUDE_SUBMISSION_FORMAT = 2;

/** Claude's run and follow-up receipts, persisted before every remote write. */
export type ClaudeSubmission = {
  /** Recovery rebuilds the parts and compares digests, so a journal keeps the text
   * it began with. Absent is the first text, without the line about replies to a
   * hook; any change to the submitted bytes needs a new number. A number a later
   * version wrote stays readable, and recovery refuses to continue it. */
  format?: number;
  nonce: string;
  startedAt: number;
  /** Digest of the user whose login starts the run, beside the organization `environmentPrincipal` names. Saved before that request. */
  login?: string;
  sessionId?: string;
  sent: string[];
  sending?: { digest: string; token?: string; final?: boolean };
  lastToken?: string;
  complete?: boolean;
};

export type CloudStageSubmitInput = {
  environmentId: string; branch: string; headSha: string; prompt: string; model: string;
  writable?: boolean;
  preparePrompt?: (threadId: string) => Promise<string>;
  reasoningEffort: string | null; serviceTier?: string | null; environmentPrincipal?: string;
  environmentScope?: { repository: string; ref: string }; allowProviderModelFallback: false;
  account: AccountContext; signal: AbortSignal; assertCurrent: () => void;
  claudeSubmission?: ClaudeSubmission;
  checkpointSubmission?: (submission: ClaudeSubmission) => Promise<void>;
};
export type CloudSubmissionReceipt = { taskId: string; taskUrl: string; thread?: CloudThreadReference };
export type CloudSubmissionRecovery =
  | { state: "found"; receipt: CloudSubmissionReceipt }
  | { state: "absent" | "unknown"; reason: string };

export type CloudStageAttempt = {
  phase: "reserved" | "submitting" | "polling" | "completed" | "failed";
  environmentId: string;
  branch: string;
  headSha: string;
  /** Set when the attempt starts from a published, unreviewed head of an
      earlier attempt of this stage instead of the accepted head. `parentSha`
      is the accepted head the lane must still hold when the result settles. */
  continuedFrom?: { sha: string; parentSha: string; attempt: number };
  deadlineAt: string;
  /** The observation limit `deadlineAt` was set from, once a receipt or a retry
      granted one. Absent before that, and on attempts an earlier version stored. */
  limitMinutes?: number;
  nextPollAt: string;
  polls: number;
  taskId: string | null;
  taskUrl: string | null;
  thread?: CloudThreadReference;
  model: string | null;
  error?: string;
  accountId?: string;
  /** Frozen manual selection, distinct from routine readiness refreshes. */
  environmentSelection?: string;
  environmentBindingRevision?: number;
  environmentPrincipal?: string;
  /** A receiptless submission may still be executing remotely. */
  submissionUnresolved?: boolean;
  claudeSubmission?: ClaudeSubmission;
  /** One durable recovery admission; a restart while running keeps the outcome unknown. */
  submissionRecovery?: {
    state: "running" | "found" | "absent" | "unknown";
    deadlineAt: string;
    /** The process that runs the lookup, so a live one is told from a restart. */
    owner?: ProcessIdentity;
    /** The error the first dispatch ended with, kept whatever follows. */
    firstError?: string;
    /** How the recovery job ended. */
    ended?: string;
  };
  /** Withdrawing custody fences all later cloud replies, including a delayed submit reply. */
  submissionAbandoned?: { at: string; reason: string };
  failures?: number;
  fallbackEligible?: boolean;
  /** Only a terminal failed observation releases custody of a known task. */
  failureConfirmed?: boolean;
  fallback?: { at: string; reason: string };
  /** Older provider-record reconstructions can omit shell edits. Keep them as evidence only. */
  patch?: { digest: string; tree: string; applied?: boolean; applying?: boolean; source?: "provider-record" };
  /** Saving that diff, kept apart from the stage's own polling so a pause or a park
   * does not lose it. `completed` records that the turn finished, so only the
   * export is outstanding. All failures back off. Only ordinary refusals
   * spend `refusals`, and `offline` counts consecutive offline responses. `ended`
   * names why watching stopped without a diff. */
  save?: { failures: number; nextAt: string; completed?: true; offline?: number; refusals?: number; headChanged?: true; ended?: string };
  /** The provider's last answer about the task, and when it was read (#4773). */
  observed?: { state: CloudTaskObservation["state"]; at: string };
  result?: ParsedStageVerdict | RejectedStageVerdict;
};

export type CloudTaskObservation = (
  | { state: "pending" | "completed"; model: string | null }
  | { state: "failed"; error: string; model: string | null }
) & { usage?: CloudSessionUsage };

export type CloudTaskAccess = {
  taskId: string;
  thread?: CloudThreadReference;
  account: AccountContext;
  environmentId: string;
  branch: string;
  headSha: string;
  signal: AbortSignal;
  /** Recheck lane and account authority immediately before each remote effect. */
  assertCurrent: () => void;
  /** The session's running totals as the final message and diff reads see them, also when that read then refuses. */
  onUsage?: (usage: CloudSessionUsage) => void;
};

/** One read of what a hosted session has recorded, newest first. `before` is the
 * provider's own continuation, opaque to every caller; null reads the newest. */
export type CloudTranscriptInput = CloudTaskAccess & {
  /** The login that submitted the task. A different one is refused before the session is read. */
  environmentPrincipal?: string;
  /** Claude's own journal: the submitting user, and the tokens its framing left in the session's text. */
  claudeSubmission?: Pick<ClaudeSubmission, "nonce" | "login">;
  /** Digest of the sign-in this installation already read the attempt under: proof enough when nothing else names the submitter. */
  provenBy?: string;
  before: string | null;
  limit: number;
};
export type CloudTranscriptEntry = { id: string; at: string | null; endedAt?: string | null; payload: Record<string, unknown> };
export type CloudTranscriptPage = {
  /** Newest first, as the provider lists them. */
  entries: CloudTranscriptEntry[];
  before: string | null;
  /** Digest of the sign-in this page was read under, shown to be the submitter's. Without it nothing is kept. */
  who?: string;
  /** Removes this login's token, organization and account ids; the values stay in the transport. */
  scrub: (text: string) => string;
};

/** Who an account is signed in as, as far as this machine knows. `who` compares with a page's; null when the sign-in names no user. */
export type CloudSignIn = { state: "nobody" | "unknown" } | { state: "somebody"; who: string | null };

/** A transport owns authenticated, abortable I/O and removes credentials from
 * every returned value/error. Hosted permissions are danger-full-access and
 * approvalPolicy never. The Legacy CLI cannot satisfy model fidelity. */
export interface CloudStageClient {
  supportsModel(model: string, reasoningEffort: string | null): boolean;
  /** Stage models may be aliases of the id a provider reports. Absent means exact equality. */
  sameModel?(reported: string, requested: string): boolean;
  submit(input: CloudStageSubmitInput): Promise<CloudSubmissionReceipt>;
  /** Read the original Claude identity and continue its receipt journal; never creates a session. */
  recoverSubmission?(input: CloudStageSubmitInput): Promise<CloudSubmissionRecovery>;
  poll(input: CloudTaskAccess): Promise<CloudTaskObservation>;
  /** Read from the thread record; it answers after the hosted container is gone. */
  readFinalMessage(input: CloudTaskAccess): Promise<{ message: string; model: string }>;
  /** Catalog read under this account's subscription, before any work is submitted. */
  hasEnvironment(input: { account: AccountContext; environmentId: string; signal: AbortSignal; assertCurrent: () => void }): Promise<boolean>;
  /** Queue account preparation before execution-capacity selection. Starts no session. */
  demandPreparation?(input: { project: string; repository: string; assertCurrent: () => void }): Promise<void>;
  prepareEnvironment?(input: import("@/lib/projects/codexCloudEnvironments").PrepareCloudEnvironmentInput): Promise<import("@/lib/projects/codexCloudEnvironments").CloudEnvironmentPreparation>;
  /** Read-only stages never request/apply a diff. */
  readDiff(input: CloudTaskAccess): Promise<string>;
  /** One page of the session's steps, for a person who has its window open.
   * It never resumes, steers or runs anything in the session. */
  readTranscript?(input: CloudTranscriptInput): Promise<CloudTranscriptPage>;
  /** Asks no provider: kept steps are shown by it while the provider is out of reach. */
  signedIn?(input: { account: AccountContext; signal: AbortSignal }): Promise<CloudSignIn>;
}

export function validCloudThreadReference(value: unknown): value is CloudThreadReference {
  const row = record(value);
  const hosted = record(row.hosted);
  return Object.keys(row).every(key => ["threadId", "turnId", "hosted"].includes(key))
    && Object.hasOwn(row, "threadId") && Object.hasOwn(row, "turnId")
    && [row.threadId, row.turnId].every(id => typeof id === "string" && /^[A-Za-z0-9_-]{1,160}$/.test(id))
    && (row.hosted === undefined || Object.keys(hosted).length === 3
      && Object.keys(hosted).every(key => ["environmentId", "cwd", "model"].includes(key))
      && typeof hosted.environmentId === "string" && /^ccarenv_[A-Za-z0-9_-]{1,160}$/.test(hosted.environmentId)
      && typeof hosted.cwd === "string" && hosted.cwd.startsWith("/") && hosted.cwd.length <= 4096 && !hosted.cwd.includes("\0")
      && typeof hosted.model === "string" && /^[A-Za-z0-9_.-]{1,128}$/.test(hosted.model));
}

export function validCloudTaskReference(taskId: unknown, taskUrl: unknown): boolean {
  if (typeof taskId !== "string" || !/^[A-Za-z0-9_-]{1,160}$/.test(taskId)
    || typeof taskUrl !== "string" || taskUrl.length > 2048) return false;
  try {
    const url = new URL(taskUrl);
    if (url.protocol === "codex:") return url.hostname === "threads" && url.pathname === `/${taskId}`
      && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(taskId)
      && !url.username && !url.password && !url.port && !url.hash
      && url.searchParams.size === 1 && url.searchParams.get("hostId") === "durable";
    return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash;
  } catch { return false; }
}

export function isCloudStageAttempt(value: unknown): value is CloudStageAttempt {
  const row = record(value);
  const result = record(row.result);
  return ["reserved", "submitting", "polling", "completed", "failed"].includes(String(row.phase))
    && typeof row.environmentId === "string" && typeof row.branch === "string"
    && typeof row.headSha === "string" && /^[a-f0-9]{40}$/i.test(row.headSha)
    && (row.continuedFrom === undefined || (/^[a-f0-9]{40}$/i.test(String(record(row.continuedFrom).sha))
      && /^[a-f0-9]{40}$/i.test(String(record(row.continuedFrom).parentSha))
      && Number.isSafeInteger(record(row.continuedFrom).attempt) && Number(record(row.continuedFrom).attempt) > 0
      && String(record(row.continuedFrom).sha).toLowerCase() === row.headSha.toLowerCase()))
    && typeof row.deadlineAt === "string" && Number.isFinite(Date.parse(row.deadlineAt))
    && (row.limitMinutes === undefined || Number.isSafeInteger(row.limitMinutes) && Number(row.limitMinutes) > 0)
    && typeof row.nextPollAt === "string" && Number.isFinite(Date.parse(row.nextPollAt))
    && Number.isSafeInteger(row.polls) && Number(row.polls) >= 0
    && (row.taskId === null ? row.taskUrl === null : validCloudTaskReference(row.taskId, row.taskUrl))
    && (row.thread === undefined || validCloudThreadReference(row.thread))
    && (row.model === null || typeof row.model === "string")
    && (row.error === undefined || typeof row.error === "string")
    && (row.accountId === undefined || typeof row.accountId === "string")
    && (row.environmentSelection === undefined || typeof row.environmentSelection === "string" && row.environmentSelection.length <= 1024)
    && (row.environmentBindingRevision === undefined || Number.isSafeInteger(row.environmentBindingRevision) && Number(row.environmentBindingRevision) > 0)
    && (row.environmentPrincipal === undefined || typeof row.environmentPrincipal === "string" && /^[a-f0-9]{64}$/.test(row.environmentPrincipal))
    && (row.submissionUnresolved === undefined || typeof row.submissionUnresolved === "boolean")
    && (row.claudeSubmission === undefined || validClaudeSubmission(row.claudeSubmission))
    && (row.submissionRecovery === undefined || ["running", "found", "absent", "unknown"].includes(String(record(row.submissionRecovery).state))
      && Number.isFinite(Date.parse(String(record(row.submissionRecovery).deadlineAt)))
      && validRecoveryTrace(record(row.submissionRecovery)))
    && (row.submissionAbandoned === undefined || typeof record(row.submissionAbandoned).reason === "string"
      && Number.isFinite(Date.parse(String(record(row.submissionAbandoned).at))))
    && (row.failures === undefined || Number.isSafeInteger(row.failures) && Number(row.failures) >= 0 && Number(row.failures) <= 3)
    && (row.fallbackEligible === undefined || typeof row.fallbackEligible === "boolean")
    && (row.failureConfirmed === undefined || typeof row.failureConfirmed === "boolean")
    && (row.fallback === undefined || typeof record(row.fallback).reason === "string"
      && typeof record(row.fallback).at === "string" && Number.isFinite(Date.parse(String(record(row.fallback).at))))
    && (row.patch === undefined || /^[a-f0-9]{64}$/.test(String(record(row.patch).digest))
      && /^[a-f0-9]{40}$/.test(String(record(row.patch).tree))
      && (record(row.patch).source === undefined || record(row.patch).source === "provider-record")
      && (record(row.patch).applied === undefined || typeof record(row.patch).applied === "boolean")
      && (record(row.patch).applying === undefined || typeof record(row.patch).applying === "boolean"))
    && (row.save === undefined || Number.isSafeInteger(record(row.save).failures) && Number(record(row.save).failures) >= 0
      && Number.isFinite(Date.parse(String(record(row.save).nextAt)))
      && (record(row.save).completed === undefined || record(row.save).completed === true)
      && (record(row.save).offline === undefined || Number.isSafeInteger(record(row.save).offline) && Number(record(row.save).offline) > 0)
      && (record(row.save).refusals === undefined || Number.isSafeInteger(record(row.save).refusals) && Number(record(row.save).refusals) > 0)
      && (record(row.save).headChanged === undefined || record(row.save).headChanged === true)
      && (record(row.save).ended === undefined || typeof record(row.save).ended === "string"))
    && (row.observed === undefined || ["pending", "completed", "failed"].includes(String(record(row.observed).state))
      && Number.isFinite(Date.parse(String(record(row.observed).at))))
    && (row.result === undefined || typeof result.output === "string"
      && (typeof result.failureReason === "string" || stageVerdictFrom(result.verdict) !== null))
    && (!["polling", "completed"].includes(String(row.phase)) || typeof row.taskId === "string")
    && (row.phase !== "completed" || row.result !== undefined)
    && (row.phase !== "failed" || typeof row.error === "string");
}

function validRecoveryTrace(recovery: Record<string, unknown>): boolean {
  const owner = recovery.owner === undefined ? null : record(recovery.owner);
  const optionalText = (value: unknown) => value === undefined || value === null || typeof value === "string";
  return [recovery.firstError, recovery.ended].every(value => value === undefined || typeof value === "string")
    && (!owner || Number.isSafeInteger(owner.pid) && Number(owner.pid) > 0
      && optionalText(owner.startIdentity) && optionalText(owner.bootEpoch));
}

export function validClaudeSubmission(value: unknown): value is ClaudeSubmission {
  const row = record(value), sending = record(row.sending);
  const digest = (value: unknown) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
  const token = (value: unknown) => typeof value === "string" && /^[a-f0-9]{32}$/.test(value);
  return token(row.nonce) && (row.format === undefined || Number.isSafeInteger(row.format) && Number(row.format) > 0) && Number.isSafeInteger(row.startedAt) && Number(row.startedAt) >= 0
    && (row.login === undefined || digest(row.login))
    && (row.sessionId === undefined || typeof row.sessionId === "string" && /^(?:session|cse)_[A-Za-z0-9_-]{1,150}$/.test(row.sessionId))
    && Array.isArray(row.sent) && row.sent.length <= 100 && row.sent.every(digest)
    && (row.sending === undefined || digest(sending.digest) && (sending.token === undefined || token(sending.token)) && (sending.final === undefined || typeof sending.final === "boolean"))
    && (row.lastToken === undefined || token(row.lastToken))
    && (row.complete === undefined || typeof row.complete === "boolean")
    && (row.complete !== true || typeof row.sessionId === "string" && token(row.lastToken) && row.sending === undefined);
}

export function cloudStageConfigurationError(stage: Pick<PipelineStage, "runtime" | "kind" | "effectiveRole" | "outputs" | "model">): string | null {
  if (stage.runtime === undefined || stage.runtime === "local") return null;
  if (!isCloudRuntime(stage.runtime)) return "stage runtime must be local, codex-cloud or claude-cloud";
  const role = stage.effectiveRole;
  const claude = stage.runtime === "claude-cloud";
  const reviewer = (claude ? ["reviewer", "verifier", "architect"] : ["reviewer", "verifier"]).includes(role.roleId ?? "") && role.access === "read-only";
  const builder = role.roleId === "builder" && role.access === "read-write";
  if (stage.kind !== "run" || role.engine !== cloudEngine(stage.runtime) || (!reviewer && !builder) || stage.outputs?.length) {
    return claude ? "claude-cloud requires a Claude reviewer, verifier, architect or writable builder run stage without worktree outputs"
      : "codex-cloud requires a Codex reviewer, verifier or writable builder run stage without worktree outputs";
  }
  if (typeof stage.model !== "string" || !stage.model.trim() || stage.model !== stage.effectiveRole.model) {
    return `${stage.runtime} requires an explicit stage model matching the bound role model`;
  }
  return null;
}

/** Execution admission stays separate from durable shape validation, so a
 * stage saved by an older release can still be read and failed normally. */
export function cloudServiceTierError(role: Pick<EffectivePipelineRole, "serviceTier" | "serviceTierSource">, runtime: CloudRuntime = "codex-cloud"): string | null {
  return role.serviceTier && role.serviceTierSource !== "role-default"
    ? `${runtime} cannot honour an explicit service tier; remove the tier requirement to use this runtime` : null;
}

export function cloudTransportError(client: CloudStageClient | undefined, model: string, reasoningEffort: string | null, label = "Codex Cloud"): string | null {
  if (!client) return `${label} transport is not configured; a verified current-cloud transport is required`;
  if (!client.supportsModel(model, reasoningEffort)) return `${label} transport cannot honour the explicit stage model and reasoning effort`;
  return null;
}

export function hasCloudDiff(cloud: CloudStageAttempt): boolean {
  return !!cloud.patch && cloud.patch.source === undefined;
}

/** A finished turn whose diff is still being exported waits for the export, not the stage. */
export function cloudWaitLimit(cloud: CloudStageAttempt): number {
  return Date.parse(cloud.deadlineAt) + (cloud.save?.completed && !hasCloudDiff(cloud) ? CLOUD_SAVE_WINDOW_MS : 0);
}

export function cloudSaveDelay(failures: number): number {
  return Math.min(CLOUD_SAVE_RETRY_MAX_MS, CLOUD_POLL_BASE_MS * 2 ** Math.min(Math.max(0, failures - 1), 8));
}

/** A held task's failed read waits longer than an ordinary poll before its
 * next try: 30 seconds, then two minutes. */
export function cloudObserveRetryDelay(failures: number): number {
  return CLOUD_POLL_MAX_MS * 4 ** (Math.max(1, failures) - 1);
}

/** Count and due time are durable, so a Viewer restart cannot reset the backoff. */
export function cloudPollDelay(polls: number): number {
  return Math.min(CLOUD_POLL_MAX_MS, CLOUD_POLL_BASE_MS * 2 ** Math.min(polls, 4));
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
