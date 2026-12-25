/**
 * Compact MCP answers (#1845, slice 1).
 *
 * A seat drives lanes through these tools dozens of times a day, and every
 * answer lands in its context. Measured over one day, the write tools echoed the
 * whole pipeline record back — composed role scaffolds, stage prompts and the
 * spec — so a `create_pipeline` answered a median 10 KB to tell the caller an id
 * and a state. The projections here are what each answer carries instead. Each
 * one names where the full record still is: `get_pipeline` for a pipeline,
 * `deployment_status` without `compact` for a deployment, `agent_activity`
 * without `compact` for a liveness row.
 */
import { createHash } from "node:crypto";
import { liveFreshObservation } from "@/lib/accounts/accountProjection";
import { projectCeilingView, selectProjectAccount } from "@/lib/accounts/projectSelection";
import { accountReserves, accountReserveStatuses, type AccountReserve } from "@/lib/accounts/accountReserve";
import { isAntigravitySessionWindowActive } from "@/lib/limits/antigravityQuota";
import type { AccountProjectBinding } from "@/lib/accounts/projectBindings";
import type { DurableQuotaObservation } from "@/lib/accounts/migration/contracts";
import type { AgentLivenessRecord, AgentLivenessSnapshot } from "@/lib/lifecycle/liveness";
import { latestOperationalStageAttempt } from "@/lib/pipelines/attemptSelection";
import { boundedStageExecution, clampChars, clampLine, cloudAttemptRead } from "@/lib/pipelines/listProjection";
import { graphDigest, stageDigests } from "@/lib/pipelines/stageDigest";
import { attemptAccountPin, currentRuntimeSeat } from "@/lib/pipelines/runtimeSwitch";
import type { Pipeline, PipelineStage, PipelineStageAttempt, PipelineStageReport } from "@/lib/pipelines/types";
import { launchRuntimeLabel, variantForParams } from "@/lib/roles/paramConfig";
import type { ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { modelTierWindows, type LimitWindow } from "@/lib/types";

const ACK_DETAIL_CHARS = 200;
const ERROR_CHARS = 300;
const TITLE_CHARS = 80;
const SUMMARY_CHARS = 2_000;

export function pipelineCheckFields(pipeline: Pipeline) {
  const result = pipeline.delivery?.operation?.result;
  return {
    ...(pipeline.remoteAction ? { remoteCheck: { id: pipeline.remoteAction.id, action: pipeline.remoteAction.action,
      state: pipeline.remoteAction.state, ...(pipeline.remoteAction.acceptedSha ? { acceptedSha: pipeline.remoteAction.acceptedSha } : {}),
      ...(pipeline.remoteAction.error ? { error: clampChars(pipeline.remoteAction.error, ERROR_CHARS) } : {}) } } : {}),
    ...(pipeline.publicationAdmission ? { publicationAdmission: { id: pipeline.publicationAdmission.id, state: pipeline.publicationAdmission.state,
      ...(pipeline.publicationAdmission.error ? { error: clampChars(pipeline.publicationAdmission.error, ERROR_CHARS) } : {}) } } : {}),
    ...(pipeline.delivery?.operation ? { publicationCheck: { id: pipeline.delivery.operation.id,
      state: pipeline.delivery.operation.state, sha: pipeline.delivery.operation.sha,
      ...(result ? { result: result.ok ? { ok: true, remote: result.remote, sha: result.sha,
        ...(result.detail ? { detail: clampChars(result.detail, ERROR_CHARS) } : {}),
        ...(result.uncertain === undefined ? {} : { uncertain: result.uncertain }) }
        : { ok: false, error: clampChars(result.error, ERROR_CHARS) } } : {}) } } : {}),
    ...(pipeline.stateDetail === "accepted head verification and publication pending" ? { gitCheck: { state: "pending" as const } } : {}),
  };
}

/**
 * What a pipeline write answers: where the lane stands after the write and the
 * digests a guarded graph edit names next — what `create_pipeline` answers.
 */
export function pipelineAcknowledgement(pipeline: Pipeline) {
  const stages = (pipeline.stages ?? []).map((stage) => ({ stage, runtime: stageRuntime(stage, pipeline) }));
  return {
    pipelineId: pipeline.id,
    state: pipeline.state,
    stateDetail: clampChars(pipeline.stateDetail, ACK_DETAIL_CHARS),
    cursor: pipeline.cursor ? { stageId: pipeline.cursor.stageId, state: pipeline.cursor.state } : null,
    closedAt: pipeline.closedAt ?? null,
    ...pipelineCheckFields(pipeline),
    taskIds: [...(pipeline.taskIds ?? [])],
    ...finishesTaskFields(pipeline),
    branch: pipeline.branch,
    stages: stages.map(({ stage, runtime }) => ({
      id: stage.id,
      role: runtime.roleId,
      variant: runtime.variant,
      engine: runtime.engine,
      model: runtime.model,
      effort: runtime.effort,
      ...(runtime.serviceTier ? { serviceTier: runtime.serviceTier, serviceTierSource: runtime.serviceTierSource } : {}),
    })),
    runtimeLine: stages.map(({ stage, runtime }) => `${stage.id}: ${launchRuntimeLabel(runtime)}`).join(" · "),
    stageDigests: stageDigests(pipeline.stages ?? []),
    graphDigest: graphDigest(pipeline.stages ?? []),
  };
}

/**
 * Which model a stage runs and where it came from (docs/design/model-sizing-tiers.md
 * §3). A stage whose engine or model the request named is `(explicit)`: at
 * create, those input fields are present only when the caller sent them, and a
 * fix stage carries them only when its implementer did.
 */
function stageRuntime(stage: PipelineStage, pipeline: Pipeline) {
  const actual = latestOperationalStageAttempt(pipeline, stage.id)?.effectiveRole ?? stage.effectiveRole;
  const roleId = stage.effectiveRole?.roleId ?? stage.role?.roleId ?? null;
  return {
    roleId,
    variant: variantForParams(roleId, stage.role?.params),
    engine: stage.effectiveRole?.engine ?? stage.engine ?? "claude",
    model: stage.effectiveRole?.model ?? stage.model ?? null,
    effort: stage.effectiveRole?.effort ?? stage.effort ?? null,
    serviceTier: actual?.serviceTier,
    serviceTierSource: actual?.serviceTierSource,
    preferredServiceTier: actual?.preferredServiceTier,
    explicit: stage.engine !== undefined || (stage.model !== undefined && stage.model !== null),
  };
}

/**
 * What a `pipeline_action` answers: where the lane stands after the action, and
 * the digests when an edit or full answer asks for them. Routine actions
 * keep the revision while get_pipeline remains the guarded read.
 */
export function pipelineActionAcknowledgement(pipeline: Pipeline, includeDigests = false) {
  return {
    pipelineId: pipeline.id,
    state: pipeline.state,
    cursor: pipeline.cursor ? { stageId: pipeline.cursor.stageId, state: pipeline.cursor.state } : null,
    closedAt: pipeline.closedAt ?? null,
    ...pipelineCheckFields(pipeline),
    ...finishesTaskFields(pipeline),
    ...(includeDigests ? { stageDigests: stageDigests(pipeline.stages ?? []), graphDigest: graphDigest(pipeline.stages ?? []) } : {}),
  };
}

/** The tasks the lane finishes, and those whose move to Done waits (#2187
    §5), only when there are any. */
function finishesTaskFields(pipeline: Pipeline) {
  return {
    ...(pipeline.finishesTaskIds?.length ? { finishesTaskIds: [...pipeline.finishesTaskIds] } : {}),
    ...(pipeline.taskFinishWaits?.length ? { taskFinishWaits: pipeline.taskFinishWaits.map((wait) => ({ taskId: wait.taskId, open: wait.open.length })) } : {}),
  };
}

/**
 * The durable stage report is the authority for findings and the narrative.
 * A successful completion only needs enough metadata to identify that report;
 * `get_pipeline` with `stageId` reads its complete bounded record. Keep this
 * projection scalar/bounded so a large finding list cannot return through a
 * second field in the acknowledgement.
 */
export function stageReportAcknowledgement(report: PipelineStageReport) {
  const findings = report.verdict.findings ?? [];
  const severityCounts = { P0: 0, P1: 0, P2: 0, P3: 0 };
  for (const finding of report.verdict.rankedFindings ?? []) {
    if (finding.severity) severityCounts[finding.severity] += 1;
  }
  return {
    seq: report.seq,
    at: report.at,
    verdict: {
      status: report.verdict.status,
      findingCount: findings.length,
      severityCounts,
    },
    provenance: {
      ...(report.provenance.state ? { state: report.provenance.state, pullRequestState: report.provenance.pullRequestState } : {}),
      head: report.provenance.head,
      branch: report.provenance.branch,
      dirty: report.provenance.uncommitted === null ? null : report.provenance.uncommitted.length > 0,
      pullRequest: report.provenance.pullRequest,
      /* Declared outputs are capped by the pipeline schema. */
      outputs: report.provenance.outputs,
    },
    calls: report.calls,
  };
}

export class StageReadError extends Error {}

/** Stored text only: UTF-16 length and SHA-256 of its UTF-8 bytes. Missing
 * legacy attempt definitions remain unknown rather than borrowing today's prompt. */
function promptMetadata(prompt: string | undefined) {
  return typeof prompt === "string"
    ? { length: prompt.length, sha256: createHash("sha256").update(prompt).digest("hex") }
    : null;
}

function attemptFor(pipeline: Pipeline, stageId: string, attempt: number | undefined): PipelineStageAttempt | null {
  if (attempt === undefined) return latestOperationalStageAttempt(pipeline, stageId);
  const attempts = (pipeline.runs ?? []).find((run) => run.stageId === stageId)?.attempts ?? [];
  const found = attempts.find((candidate) => candidate.n === attempt);
  if (!found) {
    const known = attempts.map((candidate) => candidate.n);
    throw new StageReadError(`stage ${stageId} has no attempt ${attempt}; its attempts are ${known.length ? known.join(", ") : "none yet"}`);
  }
  return found;
}

/**
 * One stage and one of its attempts (the latest operational one by default):
 * what it concluded, with no prompt, scaffold, relay input or transcript tail.
 */
export function pipelineStageRead(pipeline: Pipeline, stageId: string, attempt?: number) {
  const stage = (pipeline.stages ?? []).find((candidate) => candidate.id === stageId);
  if (!stage) {
    const known = (pipeline.stages ?? []).map((candidate) => candidate.id);
    throw new StageReadError(`pipeline ${pipeline.id} has no stage ${stageId}; its stages are ${known.join(", ") || "none"}`);
  }
  const selected = attemptFor(pipeline, stageId, attempt);
  const attempts = (pipeline.runs ?? []).find((run) => run.stageId === stageId)?.attempts ?? [];
  const role = stage.effectiveRole;
  /* A stage report is accepted before the reporting turn settles. During that
     interval the attempt stays running and has no settled verdict yet, while
     its report is already the authoritative completion record. */
  const reportedVerdict = selected?.report?.verdict;
  const verdict = selected?.verdict ?? reportedVerdict;
  const runtimeSwitch = selected?.runtimeSwitches?.at(-1);
  // Handoff reservation persists successor identities before replacing the
  // source role. A failed/parked switch can retain that reservation, too.
  const reservedHandoff = runtimeSwitch?.mode === "handoff"
    && runtimeSwitch.phase !== "committed" && runtimeSwitch.phase !== "rolled-back"
    && !!runtimeSwitch.launch?.launchId && runtimeSwitch.launch.launchId === selected?.launchId;
  const hasRuntimeEvidence = selected && (selected.launchId || selected.conversationId || selected.agentPath
    // Legacy launched records can predate both binding and launch identities.
    || (!selected.definition && (!selected.cloud || selected.executionRuntime === "cloud-then-local" || selected.cloud.fallback)
      && selected.startedAt && selected.state !== "pending" && selected.state !== "spawning"));
  const cloud = selected ? cloudAttemptRead(stage, selected, SUMMARY_CHARS) : null;
  const result = selected?.report && "result" in selected.report && typeof selected.report.result === "string"
    ? selected.report.result : null;
  return {
    pipelineId: pipeline.id,
    ...pipelineCheckFields(pipeline),
    state: pipeline.state,
    cursor: pipeline.cursor ? { stageId: pipeline.cursor.stageId, state: pipeline.cursor.state } : null,
    stage: {
      id: stage.id,
      kind: stage.kind,
      roleId: role?.roleId ?? stage.role?.roleId ?? null,
      engine: role?.engine ?? stage.engine ?? null,
      model: role?.model ?? stage.model ?? null,
      effort: role?.effort ?? stage.effort ?? null,
      configured: {
        account: stage.account ?? null,
        serviceTier: role?.serviceTier ?? stage.serviceTier ?? null,
        serviceTierSource: role?.serviceTierSource ?? null,
        preferredServiceTier: role?.preferredServiceTier ?? stage.preferredServiceTier ?? null,
      },
      roleParams: stage.role?.params ?? null,
      access: role?.access ?? stage.access ?? null,
      promptMetadata: promptMetadata(stage.prompt),
      next: stage.next,
      onFail: stage.onFail ? { to: stage.onFail.to, maxRounds: stage.onFail.maxRounds, onExhausted: stage.onFail.onExhausted ?? "advance" } : null,
      attempts: attempts.length,
      stageDigest: stageDigests([stage])[stage.id] ?? null,
    },
    attempt: selected ? {
      execution: boundedStageExecution(stage, selected, ERROR_CHARS),
      runtimeSwitch: runtimeSwitch ?? null,
      /* Role copying, definition binding and start booking precede dispatch.
         A launch or conversation identity witnesses the persisted runtime,
         including switches; a requested switch target does not. */
      runtime: cloud?.runtime ?? (selected.effectiveRole && hasRuntimeEvidence && !reservedHandoff ? {
        ...currentRuntimeSeat(selected),
        serviceTierSource: selected.effectiveRole.serviceTierSource ?? null,
      } : null),
      accountPin: attemptAccountPin(stage, selected),
      roleParams: selected.definition?.role?.params ?? null,
      access: selected.effectiveRole?.access ?? null,
      promptMetadata: promptMetadata(selected.definition?.prompt),
      n: selected.n,
      state: selected.state,
      verdict: verdict?.status ?? null,
      findings: verdict?.findings ?? [],
      summary: cloud ? cloud.summary : clampChars(selected.report?.summary ?? null, SUMMARY_CHARS),
      result: cloud ? cloud.result : result !== null && result.length > 160 ? clampChars(result, 159) : result,
      ...(cloud?.resultUnsettled ? { resultUnsettled: true } : {}),
      ...(cloud?.diffSaved ? { diffSaved: true } : {}),
      ...(cloud?.remoteTurn ? { remoteTurn: cloud.remoteTurn } : {}),
      ...(cloud?.custodyReleased ? { custodyReleased: cloud.custodyReleased } : {}),
      decisionRequested: selected.decisionRequested === true,
      /* Findings handed to the fix stage after the budget was spent and never
         re-reviewed (#1868). */
      budgetSpent: selected.budgetSpent === true,
      conversationId: selected.conversationId ?? null,
      /* The launch pipeline_action retry-stage names beside the stage. */
      launchId: selected.launchId ?? null,
      flowId: selected.flowId ?? null,
      startedAt: selected.startedAt ?? null,
      completedAt: selected.completedAt ?? null,
      error: clampChars(selected.error, ERROR_CHARS),
      providerWait: selected.providerWait ? {
        tries: selected.providerWait.tries,
        resumeAt: selected.providerWait.resumeAt,
        lastError: clampChars(selected.providerWait.text, ERROR_CHARS),
        ...(selected.providerWait.hostRetirementBlockedBy ? {
          hostRetirementBlockedBy: clampChars(selected.providerWait.hostRetirementBlockedBy, ERROR_CHARS),
        } : {}),
      } : undefined,
      providerRecoveries: selected.providerRecoveries?.map(({ at, action, condition, summary }) => ({
        at, action, condition: condition.label, summary: clampChars(summary, ERROR_CHARS + 100),
      })),
    } : null,
  };
}

function deploymentStartedAt(deployment: ViewerDeploymentStatus): number {
  const created = Date.parse(deployment.createdAt);
  if (Number.isFinite(created)) return created;
  const updated = Date.parse(deployment.updatedAt);
  return Number.isFinite(updated) ? updated : Number.NEGATIVE_INFINITY;
}

/**
 * Newest-first by the instant a deployment started (#1845 defect C). Deployment
 * ids are random UUIDs, so id order says nothing about time; the id only breaks
 * a tie between two deployments admitted in the same instant.
 */
export function newestDeploymentsFirst<T extends ViewerDeploymentStatus>(deployments: readonly T[]): T[] {
  return [...deployments].sort((left, right) =>
    deploymentStartedAt(right) - deploymentStartedAt(left)
    || right.deploymentId.localeCompare(left.deploymentId));
}

export function compactDeployment(deployment: ViewerDeploymentStatus) {
  return {
    deploymentId: deployment.deploymentId,
    phase: deployment.phase,
    sha: deployment.revision,
    terminal: deployment.terminal,
    startedAt: deployment.createdAt ?? null,
    finishedAt: deployment.terminal ? deployment.updatedAt ?? null : null,
    error: clampChars(deployment.error, ERROR_CHARS),
    ...(deployment.protectedWork ? { protectedWork: deployment.protectedWork } : {}),
    ...(deployment.servingProgress ? { servingProgress: clampChars(deployment.servingProgress, ERROR_CHARS)! } : {}),
  };
}

function compactLivenessRow(row: AgentLivenessRecord) {
  return {
    conversationId: row.conversationId,
    title: clampLine(row.title, TITLE_CHARS) ?? "",
    turnState: row.turnState,
    lifecycle: row.lifecycle,
    /* Operator waits ride the compact row; diagnosing them must not require a
       second full read. */
    ...(row.reason === "permission_request" && row.permission
      ? {
          reason: row.reason,
          permission: { requestId: row.permission.id, requestBinding: row.permission.requestBinding, tool: row.permission.tool, command: row.permission.command, reason: row.permission.reason, since: row.permission.since },
        }
      : row.reason === "question" && row.question
        ? { reason: row.reason, question: row.question }
        : row.reason === "claude_api_request_stalled"
          ? { reason: row.reason, apiRequestAt: row.apiRequestAt }
          : {}),
    verified: row.verified ?? row.evidenceSource === "transcript",
    ...(row.activity ? { activity: row.activity } : {}),
    ...(row.verified === false || row.evidenceSource !== "transcript" ? {} : { silentForMs: row.silentForMs, stalledForMs: row.stalledForMs }),
    pipeline: row.pipeline
      ? { pipelineId: row.pipeline.pipelineId, stageId: row.pipeline.stageId, attempt: row.pipeline.attempt }
      : null,
  };
}

/** The liveness answer without transcript paths, host detail or the selection
    and timing reports: which conversations are live, stalled or gone. */
export function compactLiveness(snapshot: AgentLivenessSnapshot) {
  return {
    observedAt: snapshot.observedAt,
    count: snapshot.count,
    ...(snapshot.unresolvedProjectCount ? { unresolvedProjectCount: snapshot.unresolvedProjectCount } : {}),
    stalledCount: snapshot.stalledCount,
    stalledConfirmedCount: snapshot.stalledConfirmedCount,
    conversations: snapshot.conversations.map(compactLivenessRow),
  };
}

export type AccountLimitEngine = "claude" | "codex" | "copilot" | "antigravity";

type RequiredLimitEngine = "claude" | "codex" | "copilot";

export type AccountLimitsInput = {
  engine?: AccountLimitEngine;
  accountId?: string;
  accounts: Record<RequiredLimitEngine, ReadonlyArray<{ accountId: string; authPresent?: boolean; spendCredits?: boolean }>>
    & { antigravity?: ReadonlyArray<{ accountId: string; authPresent?: boolean; spendCredits?: boolean }> };
  active: Record<RequiredLimitEngine, string | null> & { antigravity?: string | null };
  observations: Record<RequiredLimitEngine, Readonly<Record<string, DurableQuotaObservation>>>
    & { antigravity?: Readonly<Record<string, DurableQuotaObservation>> };
  /** Server-resolved project and bindings used by the actual automatic selector. */
  project?: string | null;
  bindings?: readonly AccountProjectBinding[];
  /** Model explicitly named by the current surface; absent uses launch defaults. */
  model?: string | null;
  now: number;
  /** The operator's account reserves; omitted reads the installed record. */
  reserves?: readonly AccountReserve[];
};

function windowRow(window: LimitWindow | null | undefined) {
  if (!window) return null;
  return {
    usedPercent: window.usedPercent,
    resetsAt: window.resetsAt === null || window.resetsAt === undefined ? null : new Date(window.resetsAt * 1000).toISOString(),
  };
}

/**
 * Per account, the usage the Viewer last observed (#1845 row 11): the session
 * and weekly windows, every metered model tier, and when each resets. Read from
 * the durable quota observations the accounts panel reads, so asking never
 * reaches a provider.
 */
export function accountLimitRows(input: AccountLimitsInput) {
  const engines: AccountLimitEngine[] = input.engine ? [input.engine] : ["claude", "codex", "copilot", "antigravity"];
  const nowSec = Math.floor(input.now / 1000);
  const reserveRecord = input.reserves ?? accountReserves();
  return engines.flatMap((engine) => {
    const engineAccounts = input.accounts[engine] ?? [];
    const observationMap = input.observations[engine] ?? {};
    const nextChosen = engine === "copilot" || engine === "antigravity" ? null : selectProjectAccount({
      project: input.project ?? null,
      engine,
      accounts: engineAccounts.map((account) => ({ id: account.accountId, authPresent: account.authPresent ?? true })),
      observations: Object.values(observationMap),
      bindings: [...(input.bindings ?? [])],
      preferredId: input.active[engine] ?? null,
      model: input.model,
      now: input.now,
    });
    const nextChosenId = nextChosen?.kind === "available" ? nextChosen.accountId : null;
    /* Weekly ceilings of the caller's project (the default 95 % without one):
       what each account answers to and which readings are over it. */
    const ceilingView = engine === "claude" || engine === "codex"
      ? projectCeilingView({
        project: input.project ?? null, engine,
        accounts: engineAccounts.map((account) => ({ id: account.accountId, authPresent: account.authPresent ?? true })),
        observations: Object.values(observationMap), bindings: [...(input.bindings ?? [])], model: input.model, now: input.now,
        ceilingsIgnored: nextChosen?.kind === "available" && nextChosen.ceilingsIgnored === true,
      })
      : null;
    const reserves = accountReserveStatuses(engine, engineAccounts.map((account) => account.accountId), Object.values(observationMap), input.now, input.model, reserveRecord);
    return engineAccounts
      .filter((account) => !input.accountId || account.accountId === input.accountId)
      .map((account) => {
        const observation = observationMap[account.accountId];
        const breach = ceilingView?.overCeiling.find((item) => item.accountId === account.accountId);
        const rawLimits = observation?.limits ?? null;
        const antigravityExpired = engine === "antigravity"
          && rawLimits?.session != null
          && !isAntigravitySessionWindowActive(rawLimits.session, nowSec);
        const limits = antigravityExpired ? null : rawLimits;
        return {
          engine,
          /* No label: it is free text the operator typed and may name a person;
             the account id is the one identity this answer carries. */
          accountId: account.accountId,
          ...(engine === "codex" ? { spendCredits: account.spendCredits === true, credits: limits?.credits ?? null } : {}),
          active: (input.active[engine] ?? null) === account.accountId,
          ...(nextChosenId ? { nextChosen: nextChosenId === account.accountId } : {}),
          ...(ceilingView?.ceilings[account.accountId] !== undefined ? { ceiling: ceilingView.ceilings[account.accountId] } : {}),
          ...(breach ? { overCeiling: { window: breach.window, usedPercent: breach.usedPercent, ceiling: breach.ceiling, resetsAt: breach.resetsAt } } : {}),
          ...(ceilingView?.ceilingsIgnored && nextChosenId === account.accountId ? { ceilingsIgnored: true } : {}),
          /* The operator's reserve: its shape, the pace and today's spend, and
             whether it refuses new automatic work now. */
          ...(reserves.has(account.accountId) ? { reserve: (({ shape, percent, daytime, active, blocks, pacePerDay, todaySpend, until }) => ({
            shape, percent, daytime, active, blocks, pacePerDay, todaySpend, until: until === null ? null : new Date(until * 1000).toISOString(),
          }))(reserves.get(account.accountId)!) } : {}),
          /* Whether the observation is recent enough for launch selection to
             act on — the same test the accounts panel draws "stale" from. */
          fresh: liveFreshObservation(observation, input.now),
          plan: limits?.plan ?? null,
          session: windowRow(limits?.session),
          weekly: windowRow(limits?.weekly),
          tiers: modelTierWindows(limits).map((tier) => ({ tier: tier.tier, ...windowRow(tier)! })),
          observedAt: observation?.observedAt ?? null,
        };
      });
  });
}
