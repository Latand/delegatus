import { withMergeHoldDetail } from "./types";
import { provisioningStepView } from "./provisioningRecord";
import { cloudEngine, hasCloudDiff, cloudWaitLimit, isCloudRuntime, stageExecution, type CloudRuntime } from "./cloudStage";
import { hardenedRedact } from "@/lib/view/compactText";
/**
 * The bounded list projection behind `list_pipelines` (issue #863).
 *
 * `list_pipelines` used to filter the registry, slice it to `limit`, and hand
 * back whole `Pipeline` records. Each surviving row therefore still carried
 * `spec`, `stages[].prompt`, `stages[].effectiveRole.promptScaffold` and
 * `runs[].attempts[]` with every persisted `input`/`output` transcript body —
 * 365 KB per row, a 37 MB response for 100 rows. Everything downstream then paid
 * for that graph again: redaction walked it (1.1 s of CPU), and it was serialized
 * for the receipt row, the size metric, the content block and the SDK's
 * `structuredContent` before being written into SQLite. At concurrency 8 that was
 * a 12 s service p95 and gigabytes of RSS.
 *
 * A list row is a board card: identity, placement, state, cursor, and per-stage
 * counts. Full prompts, specs, relay inputs and transcript tails stay behind
 * `get_pipeline`, which is unchanged and remains the detail read.
 *
 * Ordering, the project/state/includeClosed predicates and the `limit` bound are
 * exactly the ones the previous implementation applied, so MCP stays at parity
 * with `GET /api/pipelines` filtered the same way.
 */
import type { RuntimeEngine as FlowEngine } from "@/lib/agent/runtimeConfig";

import { pipelineHiddenFromBoard } from "./laneMovement";
import { latestOperationalStageAttempt } from "./attemptSelection";
import { failEdgeExhaustion, failEdgeMaxRounds, pipelineReviewSummary, type PipelineReviewSummary } from "./failEdgeBudget";
import { selectArchivedPipelines, loadPipelinesForList, withDeliveryPublicationDetail } from "./store";
import type {
  Pipeline,
  PipelineAccess,
  PipelineAttemptState,
  PipelineCursorState,
  PipelineFailEdgeExhaustion,
  PipelineRoleId,
  PipelineStage,
  PipelineStageAttempt,
  PipelineStageKind,
  PipelineState,
  StageVerdictStatus,
} from "./types";

import { PIPELINE_LIST_DEFAULT_LIMIT, PIPELINE_LIST_MAX_LIMIT } from "./limits";
export { PIPELINE_LIST_DEFAULT_LIMIT, PIPELINE_LIST_MAX_LIMIT } from "./limits";

/** Free text an operator authored (a task title, a state detail, an attempt
    error) has no length bound in the registry, so a row would not have one
    either. Clamped rather than dropped: the first lines are what identifies a
    lane on the board, and `get_pipeline` still returns the untruncated value. */
const MAX_ROW_TEXT = 400;

/** Rows are projected in batches, yielding to the event loop between them, so a
    caller's deadline timer can actually fire mid-call instead of waiting for a
    synchronous walk to release the loop. */
const YIELD_EVERY_ROWS = 25;

/** `state: "open"` selects every state a lane can still move from (#1845). */
export const PIPELINE_OPEN_STATE = "open";

const TERMINAL_PIPELINE_STATES: ReadonlySet<string> = new Set<PipelineState>(["completed", "closed"]);

export type PipelineListFilter = {
  project?: string | null;
  /** A pipeline state, or `open` for every non-terminal one. */
  state?: string | null;
  includeClosed?: boolean;
  limit?: number | null;
};

/** The bounded view of one attempt: who ran, how it ended, where to look next. */
export type PipelineListAttempt = {
  execution: ReturnType<typeof boundedStageExecution>;
  n: number;
  state: PipelineAttemptState;
  verdict: StageVerdictStatus | null;
  conversationId: string | null;
  flowId: string | null;
  startedAt: string | null;
  completedAt: string | null;
  /** Clamped; present only when the attempt recorded one. */
  error: string | null;
} & Partial<NonNullable<ReturnType<typeof cloudAttemptRead>>>;

export type PipelineListStage = {
  id: string;
  kind: PipelineStageKind;
  roleId: PipelineRoleId | null;
  engine: FlowEngine | null;
  model: string | null;
  effort: string | null;
  access: PipelineAccess | null;
  next: string | null;
  /** `maxRounds` includes rounds continue-review granted (#1938). */
  onFail: { to: string; maxRounds: number; onExhausted: PipelineFailEdgeExhaustion } | null;
  attempts: number;
  latestAttempt: PipelineListAttempt | null;
};

export type PipelineListRow = {
  publicationRecovery?: NonNullable<Pipeline["publicationRecovery"]>[string];
  delivery?: Pick<NonNullable<Pipeline["delivery"]>, "target" | "disposition" | "publish" | "ownerId" | "epoch" | "active">;
  id: string;
  /** Clamped title. */
  task: string;
  taskIds: string[];
  project: string;
  repoDir: string;
  worktreeDir: string;
  branch: string;
  baseBranch: string;
  state: PipelineState;
  dismissedAt: string | null;
  /** Effective visibility of the current decision, as on the board. */
  hiddenFromBoard: boolean;
  pausedState: Pipeline["pausedState"];
  mergeHeldBy?: Pipeline["mergeHeldBy"];
  /** Clamped. */
  stateDetail: string | null;
  provisioningStep?: Pipeline["provisioningStep"];
  /** Whether a pinned specification exists — the body itself is a get_pipeline read. */
  hasSpec: boolean;
  createdAt: string;
  closedAt: string | null;
  hiddenAt: string | null;
  cursor: { stageId: string; state: PipelineCursorState } | null;
  attemptCount: number;
  unconfirmedHostCount: number;
  /** Present only in `needs_review` (#1938): the reviewed head, the current
      unreviewed head and the last verdict. */
  review?: PipelineReviewSummary;
  stages: PipelineListStage[];
  pos: { x: number; y: number } | null;
};

export type PipelineListProjectionOptions = {
  /**
   * Cancellation checkpoint, invoked around the registry read and between row
   * batches. Throwing abandons the projection — which is the point: the MCP
   * binding passes the call's deadline/abort check here so a caller that has
   * already given up stops the work rather than paying for a result nobody will
   * read. The registry parse itself is one synchronous step that cannot be
   * interrupted, so it is bracketed by checkpoints rather than split.
   */
  checkpoint?: () => void;
  /** Record source; defaults to the bounded, cached store read. */
  source?: () => readonly Pipeline[];
};

function deliveryProjection(pipeline: Pipeline): NonNullable<PipelineListRow["delivery"]> {
  const delivery = pipeline.delivery!;
  return { target: { ...delivery.target }, disposition: delivery.disposition, publish: delivery.publish,
    ownerId: delivery.ownerId, epoch: delivery.epoch, active: delivery.active };
}

function clampText(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  return value.length <= MAX_ROW_TEXT ? value : `${value.slice(0, MAX_ROW_TEXT)}…`;
}

function publicationRecoveryFields(pipeline: Pipeline): Pick<PipelineListRow, "publicationRecovery"> {
  const recovery = pipeline.publicationRecovery?.[pipeline.lastPassedCommit];
  return recovery ? { publicationRecovery: { ...recovery, history: structuredClone(recovery.history.slice(-4)) } } : {};
}

function boundedLimit(limit: number | null | undefined): number {
  if (typeof limit !== "number" || !Number.isFinite(limit)) return PIPELINE_LIST_DEFAULT_LIMIT;
  return Math.max(1, Math.min(PIPELINE_LIST_MAX_LIMIT, Math.trunc(limit)));
}

/**
 * The registry rows a list call selects, in registry order.
 *
 * Filters and stops at `limit` in one pass, before any row is materialized, so
 * nested history is never touched for a record that was going to be dropped.
 */
export function selectPipelineListRecords<T extends Pick<Pipeline, "project" | "state" | "hiddenAt">>(
  pipelines: readonly T[],
  filter: PipelineListFilter,
): readonly T[] {
  const limit = boundedLimit(filter.limit);
  const project = filter.project || null;
  const state = filter.state || null;
  const includeClosed = filter.includeClosed === true;
  const selected: T[] = [];
  for (const pipeline of pipelines) {
    if (project && pipeline.project !== project) continue;
    if (state === PIPELINE_OPEN_STATE ? TERMINAL_PIPELINE_STATES.has(pipeline.state) : state && pipeline.state !== state) continue;
    if (!includeClosed && pipeline.state === "closed") continue;
    /* Hidden is settled for listing purposes (#1274): a lane the operator
       discarded is not in flight, and a listing that reported it as active
       showed it to every project's seat, not only its owner's. `includeClosed`
       still returns it, which is where a settled record belongs. */
    if (!includeClosed && pipeline.hiddenAt) continue;
    selected.push(pipeline);
    if (selected.length >= limit) break;
  }
  return selected;
}

/** Select hot rows first, then read only enough cold history to fill the page. */
export async function loadPipelineListRecords(filter: PipelineListFilter, checkpoint: () => void = () => {}): Promise<readonly Pipeline[]> {
  checkpoint();
  const hot = selectPipelineListRecords(loadPipelinesForList(), filter);
  const remaining = boundedLimit(filter.limit) - hot.length;
  if (!filter.includeClosed || remaining <= 0) return hot;
  const archive = await selectArchivedPipelines(
    pipeline => { checkpoint(); return selectPipelineListRecords([pipeline], filter).length > 0; }, remaining,
  );
  return [...hot, ...archive];
}

export function boundedStageExecution(stage: PipelineStage, attempt: PipelineStageAttempt, reasonLimit = 400) {
  const execution = stageExecution(stage, attempt);
  // Redact before truncation so a clipped credential cannot evade detection.
  return { ...execution,
    ...(execution.executionRuntime === "cloud" ? { taskId: attempt.cloud!.taskId, taskUrl: attempt.cloud!.taskUrl } : {}),
    reason: clampChars(execution.reason === null ? null : hardenedRedact(execution.reason), reasonLimit) };
}

function custodyReleasedField(cloud: PipelineStageAttempt["cloud"]) {
  const released = cloud?.submissionAbandoned;
  return released ? { custodyReleased: { at: released.at, reason: clampChars(hardenedRedact(released.reason), 300) } } : {};
}

/** Cloud settlement stores output and a receipt without a local stage report.
 * Derive its bounded conclusion here for both stage and list readers, including
 * retained attempts. A copied role alone never proves remote execution. */
export function cloudAttemptRead(stage: PipelineStage, attempt: PipelineStageAttempt, summaryLimit = 2_000) {
  const execution = stageExecution(stage, attempt);
  if (execution.executionRuntime !== "cloud") return null;
  const cloud = attempt.cloud!;
  // A settled attempt reads its stage output. One that holds the agent's final
  // message but was never settled (its collection stopped or has not finished)
  // reads that stored message instead, flagged as unsettled, so the read does
  // not hide work that already finished. Earlier phases never expose it.
  const settled = cloud.phase === "completed" && !!attempt.verdict;
  const held = !settled && !attempt.report && !attempt.verdict && ["completed", "failed"].includes(cloud.phase) && cloud.result?.output
    ? hardenedRedact(cloud.result.output).trim() || null : null;
  const output = settled ? attempt.output?.trim() || null : held;
  const result = attempt.report
    ? (typeof attempt.report.result === "string" ? attempt.report.result : null)
    : clampLine(output, 159);
  return {
    summary: clampChars(attempt.report ? attempt.report.summary : output, summaryLimit),
    result: result !== null && result.length > 160 ? clampChars(result, 159) : result,
    ...(held ? { resultUnsettled: true as const } : {}),
    ...(hasCloudDiff(cloud) && !cloud.patch?.applied ? { diffSaved: true as const } : {}),
    // Tells a running turn from a stuck one while the attempt is unsettled (#4773).
    ...(cloud.taskId && !attempt.verdict ? { remoteTurn: {
      state: cloud.observed?.state ?? null, readAt: cloud.observed?.at ?? null,
      limitAt: new Date(cloudWaitLimit(cloud)).toISOString(),
      ...(cloud.limitMinutes ? { limitMinutes: cloud.limitMinutes } : {}) } } : {}),
    ...custodyReleasedField(cloud),
    runtime: attempt.effectiveRole ? {
      engine: isCloudRuntime(execution.requestedRuntime) ? cloudEngine(execution.requestedRuntime) : attempt.effectiveRole.engine,
      model: cloud.model,
      effort: attempt.effectiveRole.effort,
      accountId: cloud.accountId ?? attempt.accountId ?? null,
      serviceTier: attempt.effectiveRole.serviceTier ?? null,
      serviceTierSource: attempt.effectiveRole.serviceTierSource ?? null,
    } : null,
  };
}

function attemptRow(attempt: PipelineStageAttempt | null, stage: PipelineStage): PipelineListAttempt | null {
  if (!attempt) return null;
  return {
    execution: boundedStageExecution(stage, attempt),
    n: attempt.n,
    state: attempt.state,
    verdict: attempt.verdict?.status ?? null,
    conversationId: attempt.conversationId ?? null,
    flowId: attempt.flowId ?? null,
    startedAt: attempt.startedAt ?? null,
    completedAt: attempt.completedAt ?? null,
    error: clampText(attempt.error),
    ...cloudAttemptRead(stage, attempt, MAX_ROW_TEXT),
  };
}

function stageRow(
  pipeline: Pipeline,
  stage: PipelineStage,
  attempts: readonly PipelineStageAttempt[],
): PipelineListStage {
  const role = stage.effectiveRole;
  return {
    id: stage.id,
    kind: stage.kind,
    roleId: role?.roleId ?? stage.role?.roleId ?? null,
    engine: role?.engine ?? stage.engine ?? null,
    model: role?.model ?? stage.model ?? null,
    effort: role?.effort ?? stage.effort ?? null,
    access: role?.access ?? stage.access ?? null,
    next: stage.next,
    onFail: stage.onFail ? { to: stage.onFail.to, maxRounds: failEdgeMaxRounds(pipeline, stage), onExhausted: failEdgeExhaustion(stage.onFail) } : null,
    attempts: attempts.length,
    /* The canonical selector, not "the last element": a lineage-adopted
       historical attempt is evidence, never the stage's current work. */
    latestAttempt: attemptRow(latestOperationalStageAttempt(pipeline, stage.id), stage),
  };
}

/** One registry record as a board card. Every field is a scalar copy: no part of
    the source record is aliased into the row, so nothing the caller receives can
    retain the cached registry graph. */
export function pipelineListRow(record: Pipeline): PipelineListRow {
  /* Partial harnesses hand in records without runs; normalizing once here keeps
     every reader below — including the shared attempt selector — on the type. */
  const pipeline: Pipeline = record.runs ? record : { ...record, runs: [] };
  const attemptsByStage = new Map<string, readonly PipelineStageAttempt[]>();
  let attemptCount = 0;
  for (const run of pipeline.runs) {
    const attempts = run.attempts ?? [];
    attemptsByStage.set(run.stageId, attempts);
    attemptCount += attempts.length;
  }
  return {
    ...(pipeline.delivery ? { delivery: deliveryProjection(pipeline) } : {}),
    id: pipeline.id,
    task: clampText(pipeline.task) ?? "",
    ...publicationRecoveryFields(pipeline),
    taskIds: [...(pipeline.taskIds ?? [])],
    project: pipeline.project,
    repoDir: pipeline.repoDir,
    worktreeDir: pipeline.worktreeDir,
    branch: pipeline.branch,
    baseBranch: pipeline.baseBranch,
    state: pipeline.state,
    dismissedAt: pipeline.dismissedAt ?? null,
    hiddenFromBoard: pipelineHiddenFromBoard(pipeline),
    pausedState: pipeline.pausedState ?? null,
    ...(pipeline.mergeHeldBy ? { mergeHeldBy: pipeline.mergeHeldBy } : {}),
    stateDetail: clampText(withMergeHoldDetail(withDeliveryPublicationDetail(pipeline)).stateDetail),
    ...(pipeline.provisioningJob ? { provisioningStep: provisioningStepView(pipeline) } : {}),
    hasSpec: typeof pipeline.spec === "string" && pipeline.spec.length > 0,
    createdAt: pipeline.createdAt,
    closedAt: pipeline.closedAt ?? null,
    hiddenAt: pipeline.hiddenAt ?? null,
    cursor: pipeline.cursor ? { stageId: pipeline.cursor.stageId, state: pipeline.cursor.state } : null,
    attemptCount,
    unconfirmedHostCount: pipeline.unconfirmedHosts?.length ?? 0,
    ...reviewField(pipeline),
    stages: (pipeline.stages ?? []).map((stage) => stageRow(pipeline, stage, attemptsByStage.get(stage.id) ?? [])),
    pos: pipeline.pos ? { x: pipeline.pos.x, y: pipeline.pos.y } : null,
  };
}

/** A compact stage's latest attempt: how it stands, plus only the signals a
    seat acts on without opening the stage. Its conclusion (summary, result,
    runtime, task link) is a `get_pipeline` read with `stageId`. */
export type PipelineCompactAttempt = {
  n: number;
  state: PipelineAttemptState;
  verdict: StageVerdictStatus | null;
  /** Only when the run left the runtime it was asked for, or carries a reason. */
  execution?: ReturnType<typeof stageExecution>;
  /** The cloud runtime a task was accepted in, while the attempt has no verdict. */
  runsIn?: CloudRuntime;
} & Partial<Pick<NonNullable<ReturnType<typeof cloudAttemptRead>>, "remoteTurn" | "resultUnsettled" | "diffSaved" | "custodyReleased">>;

/** The compact row (#1845): what a seat polling its lanes reads — which lane,
    where it stands, and how each stage's latest attempt ended. Everything else
    on the card is one `get_pipeline` away. */
export type PipelineCompactRow = {
  publicationRecovery?: PipelineListRow["publicationRecovery"];
  delivery?: PipelineListRow["delivery"];
  id: string;
  /** First line of the title, clamped. */
  task: string;
  state: PipelineState;
  dismissedAt: string | null;
  /** Effective visibility of the current decision, as on the board. */
  hiddenFromBoard: boolean;
  cursor: { stageId: string; state: PipelineCursorState } | null;
  mergeHeldBy?: Pipeline["mergeHeldBy"];
  /** Clamped. */
  stateDetail: string | null;
  provisioningStep?: Pipeline["provisioningStep"];
  /** As on the full row (#1938). */
  review?: PipelineReviewSummary;
  stages: Array<{ id: string; latestAttempt: PipelineCompactAttempt | null }>;
};

const COMPACT_TASK_CHARS = 120;
const COMPACT_DETAIL_CHARS = 200;

export function clampLine(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  const line = value.split("\n", 1)[0]!.trim();
  return line.length <= limit ? line : `${line.slice(0, limit)}…`;
}

export function clampChars(value: string | null | undefined, limit: number): string | null {
  if (typeof value !== "string") return null;
  return value.length <= limit ? value : `${value.slice(0, limit)}…`;
}

function compactAttempt(stage: PipelineStage, attempt: PipelineStageAttempt): PipelineCompactAttempt {
  const { requestedRuntime, executionRuntime, reason } = boundedStageExecution(stage, attempt, COMPACT_DETAIL_CHARS);
  // "not-executed" alone only says the run has not started.
  const moved = executionRuntime !== "not-executed" && executionRuntime !== (isCloudRuntime(requestedRuntime) ? "cloud" : "local");
  const open = !attempt.verdict;
  const cloud = open ? cloudAttemptRead(stage, attempt) : null;
  return {
    n: attempt.n,
    state: attempt.state,
    verdict: attempt.verdict?.status ?? null,
    ...(moved || reason !== null ? { execution: { requestedRuntime, executionRuntime, reason } } : {}),
    ...(open && isCloudRuntime(requestedRuntime) && executionRuntime === "cloud" ? { runsIn: requestedRuntime } : {}),
    ...(cloud?.remoteTurn ? { remoteTurn: cloud.remoteTurn } : {}),
    ...(cloud?.resultUnsettled ? { resultUnsettled: true as const } : {}),
    ...(cloud?.diffSaved ? { diffSaved: true as const } : {}),
    // Read apart from `cloud`: a submission is also released when no receipt ever arrived.
    ...(open ? custodyReleasedField(attempt.cloud) : {}),
  };
}

export function pipelineCompactRow(record: Pipeline): PipelineCompactRow {
  const pipeline: Pipeline = record.runs ? record : { ...record, runs: [] };
  return {
    ...publicationRecoveryFields(pipeline),
    ...(pipeline.delivery ? { delivery: deliveryProjection(pipeline) } : {}),
    id: pipeline.id,
    task: clampLine(pipeline.task, COMPACT_TASK_CHARS) ?? "",
    state: pipeline.state,
    dismissedAt: pipeline.dismissedAt ?? null,
    hiddenFromBoard: pipelineHiddenFromBoard(pipeline),
    cursor: pipeline.cursor ? { stageId: pipeline.cursor.stageId, state: pipeline.cursor.state } : null,
    ...(pipeline.mergeHeldBy ? { mergeHeldBy: pipeline.mergeHeldBy } : {}),
    stateDetail: clampChars(withMergeHoldDetail(withDeliveryPublicationDetail(pipeline)).stateDetail, COMPACT_DETAIL_CHARS),
    ...(pipeline.provisioningJob ? { provisioningStep: provisioningStepView(pipeline) } : {}),
    ...reviewField(pipeline),
    stages: (pipeline.stages ?? []).map((stage) => {
      const attempt = latestOperationalStageAttempt(pipeline, stage.id);
      return { id: stage.id, latestAttempt: attempt ? compactAttempt(stage, attempt) : null };
    }),
  };
}

function reviewField(pipeline: Pipeline): { review?: PipelineReviewSummary } {
  const review = pipelineReviewSummary(pipeline);
  return review ? { review } : {};
}

function yieldToEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, 0); });
}

/**
 * Read, filter, slice and project a bounded page of list rows.
 *
 * Async on purpose. The old binding was one synchronous walk, so the 30 s
 * deadline timer `createViewerMcpServer` arms could not fire while it owned the
 * event loop: a timed-out caller left the work running to completion and still
 * paid for the receipt write. Yielding between row batches gives that timer a
 * turn, and `checkpoint` is what turns it into an abandoned call.
 */
export async function projectPipelineListRows(
  filter: PipelineListFilter,
  options: PipelineListProjectionOptions = {},
): Promise<PipelineListRow[]> {
  return projectPipelineRows(filter, options, pipelineListRow);
}

/** The same page as {@link projectPipelineListRows}, as compact rows. */
export async function projectPipelineCompactRows(
  filter: PipelineListFilter,
  options: PipelineListProjectionOptions = {},
): Promise<PipelineCompactRow[]> {
  return projectPipelineRows(filter, options, pipelineCompactRow);
}

async function projectPipelineRows<Row>(
  filter: PipelineListFilter,
  options: PipelineListProjectionOptions,
  project: (pipeline: Pipeline) => Row,
): Promise<Row[]> {
  const checkpoint = options.checkpoint ?? (() => {});
  checkpoint();
  const selected = options.source
    ? selectPipelineListRecords(options.source(), filter)
    : await loadPipelineListRecords(filter, checkpoint);
  checkpoint();
  const rows: Row[] = [];
  for (const pipeline of selected) {
    if (rows.length > 0 && rows.length % YIELD_EVERY_ROWS === 0) {
      await yieldToEventLoop();
      checkpoint();
    }
    rows.push(project(pipeline));
  }
  return rows;
}
