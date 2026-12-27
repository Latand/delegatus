import { laneHasUnpublishedChanges } from "@/lib/pipelines/taskFinish";
import { DEFAULT_FAIL_EDGE_ROUNDS, MAX_PIPELINE_STAGES } from "@/lib/pipelines/limits";
import { roleNameById } from "@/components/builderCopy";
import { reviewerBindingTargetsForRound } from "@/components/flows/flowModel";
import { currentConversationFile, currentMemberPath, isArchivedPredecessor } from "@/lib/accounts/identity";
import { applyPipelineSnapshot, preparePipelineCreation, revertPipelineSnapshot } from "@/hooks/useFiles";
import { getLocale, translate, type MessageKey, type TFunction } from "@/lib/i18n";
import type { FileEntry } from "@/lib/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { ReviewGroup as Flow } from "@/components/flows/reviewGroup";
import type { FlowEngine } from "@/lib/flows/types";
import { PIPELINE_DISALLOWED_ROLE_IDS } from "@/lib/pipelines/types";
import { cloudConversationPath, isCloudRuntime, stageExecution, validCloudTaskReference, type CloudAttemptRef } from "@/lib/pipelines/cloudStage";
import type {
  CreatePipelineRequest,
  EffectivePipelineRole,
  Pipeline,
  PipelineAccess,
  PipelineAction,
  PipelineAttemptState,
  PipelineEdgeKind,
  PipelineFailEdgeExhaustion,
  PipelineRepoPreflight,
  PipelineRepoPreflightErrorCode,
  PipelineStage,
  PipelineStageAttempt,
  PipelineRoleId,
  PipelineStageInput,
  PipelineStageKind,
  PipelineState,
  PatchPipelineRequest,
  StageVerdictStatus,
} from "@/lib/pipelines/types";
import {
  LIVE_ATTEMPT_STATES, PIPELINE_BUSY_STATES, latestAttempt, pipelineCursorActive, stageAttempts, stageChipState, type StageChipState,
} from "@/lib/pipelines/stageChip";
import { failEdgeMaxRounds, failEdgeRoundsUsed, pipelineReviewSummary, type PipelineReviewSummary } from "@/lib/pipelines/failEdgeBudget";

import type { PipelineLinkRefusalCode, PipelineLinkSource } from "@/lib/pipelines/linkSource";
import { PIPELINES_CHANGED_EVENT } from "./pipelineEvents";

export { PIPELINES_CHANGED_EVENT };

/** Client-safe list of the pipeline role ids an operator may assign to a stage,
    minus the ones a pipeline may not use (deployer needs interactive deploy
    confirmation). Mirrors the server's PIPELINE_ROLE_IDS; the API re-validates. */
export const PIPELINE_ROLE_OPTIONS: readonly PipelineRoleId[] = (
  ["orchestrator", "reviewer", "verifier", "builder", "architect", "cleaner", "prod-auditor", "deployer", "merger", "visual-critic"] as const
).filter((roleId) => !PIPELINE_DISALLOWED_ROLE_IDS.includes(roleId));

/** The stage-override form's raw values (issue #118 on-canvas controls). */
export type StageOverrideForm = { roleId: string; engine: FlowEngine; model: string; effort: string; prompt: string };

/**
 * Builds an override-stage PATCH body that carries ONLY the fields the operator
 * actually changed from the stage's current config (issue #118 Finding 4).
 * Sending an unchanged engine/model/effort would pin the previous role's runtime
 * as an explicit override and defeat the backend's "changing the role resets
 * unpinned runtime to its defaults" rule — so a role-only change must omit them.
 * The prompt too travels only when edited, so an untouched stage's stored
 * prompt is never rewritten by an unrelated override (issue #221 §5).
 */
export function stageOverrideBody(stage: PipelineStage, form: StageOverrideForm): Omit<PatchPipelineRequest, "action"> {
  const body: Omit<PatchPipelineRequest, "action"> = { stageId: stage.id };
  const prompt = form.prompt.trim();
  if (prompt && prompt !== stage.prompt) body.prompt = prompt;
  if (form.roleId !== (stage.role?.roleId ?? "")) body.role = form.roleId ? { roleId: form.roleId as PipelineRoleId } : null;
  if (form.engine !== stage.effectiveRole.engine) body.engine = form.engine;
  if (form.model.trim() !== (stage.effectiveRole.model ?? "")) body.model = form.model.trim() || null;
  if (form.effort !== (stage.effectiveRole.effort ?? "")) body.effort = form.effort || null;
  return body;
}

/**
 * A node can seed a pipeline (its transcript becomes the src lineage of stage 0)
 * whenever it is a claude/codex session — a root or a child, whether or not it
 * already hosts a review-loop flow. This is intentionally broader than
 * `canStartFlow`: the pipeline entry point (#93 AC3) must not inherit flow-only
 * eligibility, which excludes children and flow-hosting roots.
 */
export function canSourcePipeline(file: FileEntry): boolean {
  if (file.engine !== "claude" && file.engine !== "codex") return false;
  /* Claude children scan as kind "subagent" (agent-*.jsonl); they seed pipelines
     just like a root "session" does, so AC3 reaches every Claude child too. */
  if (file.root === "claude-projects") return file.kind === "session" || file.kind === "subagent";
  return file.root === "codex-sessions";
}

/** Stable DOM id for a pipeline's dashboard strip, so the on-board hub can
    reveal the always-available detailed surface (#93 §2.2). */
export function pipelineStripDomId(pipelineId: string): string {
  return `pipeline-strip-${pipelineId}`;
}

/**
 * Canonicalizes every stage attempt's `agentPath` to the transcript that
 * currently hosts its conversation (issues #325/#353). Durable pipeline records
 * freeze the launch-time path; an account migration rotates the member onto a
 * new transcript, and every projection that string-matches the frozen path —
 * group halos, rails, compact claiming, worker stacks, strip mounting, open
 * actions — silently drops the live generation, which then renders as a
 * detached standalone card while the pipeline group under-counts its members.
 * Applying this at the dashboard's data boundary repairs all of them at once.
 * Identity-stable: untouched records (the common case) return the same
 * references, so memoized consumers don't churn.
 */
export function resolvePipelineMemberPaths(pipelines: Pipeline[], files: readonly FileEntry[]): Pipeline[] {
  let changedAny = false;
  const out = pipelines.map((pipeline) => {
    let changed = false;
    const runs = pipeline.runs.map((run) => {
      let runChanged = false;
      const attempts = run.attempts.map((attempt) => {
        const path = currentMemberPath(attempt.agentPath, attempt.conversationId, files);
        if (path === attempt.agentPath) return attempt;
        runChanged = true;
        return { ...attempt, agentPath: path };
      });
      if (!runChanged) return run;
      changed = true;
      return { ...run, attempts };
    });
    if (!changed) return pipeline;
    changedAny = true;
    return { ...pipeline, runs };
  });
  return changedAny ? out : pipelines;
}

export function pipelinesForProject(pipelines: Pipeline[], project: string, files: FileEntry[]): Pipeline[] {
  return pipelinesForProjects(pipelines, new Set([project]), files);
}

/** The same fence over several projects at once (#1820): the cross-project
    Overview needs the union, and asking per project would walk every pipeline
    and every file once per project. */
export function pipelinesForProjects(pipelines: Pipeline[], projects: ReadonlySet<string>, files: FileEntry[]): Pipeline[] {
  const paths = new Set(files.filter((file) => projects.has(file.project)).map((file) => file.path));
  return pipelines.filter((pipeline) => {
    if (pipeline.state === "closed" && !pipeline.restored) return false;
    if (projects.has(pipeline.project)) return true;
    return pipeline.runs.some((run) => run.attempts.some((attempt) => Boolean(attempt.agentPath && paths.has(attempt.agentPath))));
  });
}
export function pipelineStateLabel(t: TFunction, source: PipelineState | Pipeline): string {
  if (typeof source === "string") return t(`pipelineState.${source}`);
  return laneHasUnpublishedChanges(source) ? t("taskHistory.unpublished") : t(`pipelineState.${source.state}`);
}

/** A lane that asks the operator for something. A paused lane is not one:
    someone paused it on purpose, and nothing is asked
    (docs/design/needs-attention.md §3, reason 10). */
export const PIPELINE_ATTENTION_STATES: ReadonlySet<PipelineState> = new Set(["needs_decision", "needs_review"]);

/** The line a needs_review lane carries on every card (#1938): the last
    verdict, the head it judged, and the current head nobody reviewed. */
export function pipelineReviewHeads(t: TFunction, source: Pick<Pipeline, "reviewPending" | "state" | "pausedState"> | PipelineReviewSummary | null): string | null {
  const review = source && "lastVerdict" in source ? source : source ? pipelineReviewSummary(source) : null;
  if (!review) return null;
  const short = (sha: string | null) => sha ? sha.slice(0, 8) : t("pipelineReview.unknownHead");
  return t("pipelineReview.heads", {
    verdict: t(`kanban.past.stageVerdict.${review.lastVerdict}`),
    reviewed: short(review.reviewedHead),
    current: short(review.currentHead),
  });
}


/* ── Stage chip state matrix (§3 of the #93 design) ─────────────────────── */

export { LIVE_ATTEMPT_STATES, PIPELINE_BUSY_STATES, latestAttempt, pipelineCursorActive, stageAttempts, stageChipState };
export type { StageChipState };

export const STAGE_TONES: Record<StageChipState, { color: string; soft: string }> = {
  pending: { color: "var(--color-muted)", soft: "var(--color-sunken)" },
  running: { color: "var(--color-accent)", soft: "var(--color-accent-soft)" },
  reviewing: { color: "var(--color-accent)", soft: "var(--color-accent-soft)" },
  committing: { color: "var(--color-accent)", soft: "var(--color-accent-soft)" },
  passed: { color: "var(--color-success)", soft: "var(--color-success-soft)" },
  failed: { color: "var(--color-danger)", soft: "var(--color-danger-soft)" },
  needs_decision: { color: "var(--color-warning)", soft: "var(--color-warning-soft)" },
  skipped: { color: "var(--color-muted)", soft: "var(--color-sunken)" },
};

/**
 * The glyph paired with every state so color is never the sole signal (AC4/AC8).
 * Every state carries a distinct, non-empty glyph: pending is no longer blank,
 * and committing (▾, landing the commit) reads apart from running (▸) even
 * though the §3 matrix gives them the same accent tone.
 */
export const STAGE_GLYPH: Record<StageChipState, string> = {
  pending: "○",
  running: "▸",
  reviewing: "⟳",
  committing: "▾",
  passed: "✓",
  failed: "✕",
  needs_decision: "●!",
  skipped: "↷",
};



/** Whether a stage is still open to configuration: it never ran, in a pipeline
    that is not over. The engine snapshots a stage's config at its first
    attempt, so the desktop's placeholder pane, the strip's configure chip and
    the phone's stage row all ask this one predicate rather than each keeping
    its own copy of the rule. */
export function stageConfigurable(pipeline: Pipeline, stageId: string): boolean {
  return stageAttempts(pipeline, stageId).length === 0 && pipeline.state !== "completed" && pipeline.state !== "closed";
}

/** Pipeline lifecycle states that still project planned-stage placeholders on the
    board: a draft/provisioning/running/blocked pipeline shows its yet-to-launch
    stages as conversation-shaped placeholders inside its colored halo (#353).
    A completed/closed pipeline has no future stages, so it grows no placeholder. */
export const PIPELINE_PLACEHOLDER_STATES: ReadonlySet<PipelineState> = new Set([
  "draft",
  "provisioning",
  "running",
  "needs_decision",
  "paused",
]);

/** The stages of a pipeline that render as conversation-shaped placeholder cards
    (#353): a stage that has no PLACED board surface for its current work. That
    covers the yet-to-launch (future) stages AND the live cursor stage across its
    whole materialization arc — pending/spawning (no `agentPath`/`flowId` yet),
    then artifact path/flow publication, then scan discovery, right up until its
    transcript is actually a placed board rect. Reading the stored `agentPath`/
    `flowId` alone (the pre-R4 predicate) dropped the placeholder the instant the
    path appeared — before the scanned conversation had a placed rect — leaving the
    stage with zero pane, zero placeholder, zero halo through the whole publish →
    scan → place gap (#353 R4). Keying off actual board placement instead keeps
    exactly one surface continuously: the placeholder is retained until
    `stageHasBoardPresence` is true, then dissolves the instant the real pane lands
    (the live pane owns the slot) — so there is never a duplicate placeholder + pane
    once placement exists. The cursor stage keeps its placeholder until board
    presence even when its attempt has already SETTLED — a cursor parked in
    needs_decision (pathless, or with a published-yet-unplaced artifact) is
    excluded from compact history by layout, so its placeholder is the only surface
    that keeps the stage and its incident pass/fail/loop rails alive until a real
    board rect lands (#353 R5). A NON-cursor stage that has already materialized a
    transcript/flow but has no placed rect is compact navigable history folded out
    of the scene (compactPipelineArtifactPaths), never a placeholder — so a
    failed/folded/terminal attempt does not resurrect a big empty shell. Only
    placeholder-state pipelines grow any. `placedPaths`/`placedFlowIds` are the
    board's currently-placed node paths and review-deck flow ids; called without
    them (no placement knowledge) the predicate conservatively assumes nothing is
    placed yet and keeps the live stage's placeholder. */
export function pipelinePlaceholderStages(
  pipeline: Pipeline,
  placedPaths: ReadonlySet<string> = new Set(),
  placedFlowIds: ReadonlySet<string> = new Set(),
): PipelineStage[] {
  if (!PIPELINE_PLACEHOLDER_STATES.has(pipeline.state)) return [];
  return pipeline.stages.filter((stage) => {
    const attempt = latestAttempt(pipeline, stage.id);
    /* No operational attempt: a never-launched stage is a placeholder; an
       all-historical stage is compact navigable history, not a placeholder. */
    if (!attempt) return stageAttempts(pipeline, stage.id).length === 0;
    /* The attempt already owns a placed board rect (its transcript is a placed
       node, or its review deck is laid out): the live pane owns the slot, so no
       placeholder — this is what prevents a duplicate placeholder + pane. */
    if (stageHasBoardPresence(pipeline, stage, placedPaths, placedFlowIds)) return false;
    /* No placed rect yet. The CURRENT CURSOR stage of a pipeline PARKED in
       needs_decision keeps exactly one placeholder even though its attempt has
       settled: layout folds every terminal NON-cursor stage into compact navigable
       history but explicitly excludes the cursor stage from that history (a
       cursor's quiet history shelves, not an anchor — layout §slotStages). So a
       cursor attempt that parks in needs_decision before its transcript is a placed
       board rect — whether it is still pathless (agentPath/flowId null) or has
       published an artifact that has not yet been placed — has nowhere else to
       surface: without a placeholder it falls to zero pane / zero placeholder /
       zero halo and drops every incident pass/fail/loop rail (#353 R5). Keeping the
       placeholder until board presence lands (dissolved the instant the pane
       appears above) preserves the single continuous cursor surface across the
       park. This is gated on the parked (needs_decision) pipeline state — mirroring
       stageHasEvidence — so a merely quiet cursor whose failed transcript is a
       reachable folded under-deck still shelves (#343) rather than resurrecting an
       empty shell. */
    if (pipeline.state === "needs_decision" && pipeline.cursor?.stageId === stage.id) return true;
    /* A NON-cursor stage without a placed rect. A settled attempt
       (passed/failed/skipped/needs_decision) is terminal evidence — compact
       navigable history folded out of the scene (a failed attempt folded into an
       under-deck, a passed prior stage), never a placeholder, so it does not
       resurrect a big empty shell. Only an in-flight attempt keeps a placeholder:
       across pending → spawning → path/flow publication → scan → placement its
       live surface has no placed rect yet, so the stage would otherwise fall to
       zero pane / zero placeholder (the R4 materialization gap). */
    return LIVE_ATTEMPT_STATES.has(attempt.state);
  });
}

/**
 * Transcript artifacts represented by compact, navigable stage history rather
 * than a full conversation pane (#353 review round 2, revised by #507 review F2).
 *
 * Each declared stage projects into exactly ONE surface. On an ACTIVE pipeline
 * (running/paused/blocked — anything that still holds a cursor) every current
 * stage keeps its own full conversation pane: the LATEST attempt of every stage
 * is a real card inside the colored pipeline group, so a five-stage graph reads
 * as five real/placeholder cards rather than one live pane beside a rail of
 * compact history stubs (#507). Future stages hold conversation-shaped
 * placeholders; completed run stages and the live/completed reviewer keep their
 * transcript full-size beside them.
 *
 * Only genuinely superseded transcripts fold into compact navigable history that
 * stays out of the world scene (and so out of the minimap / Fit All bounds)
 * until opened: an EARLIER retry of a stage (any attempt that is not the stage's
 * latest) and the prior-round reviewer bindings of a review loop. Their verdict,
 * duration, model, and transcript remain reachable through the stage's evidence
 * controls.
 *
 * For a live review-loop cursor the retained pane is the reviewer transcript
 * itself (`attempt.agentPath`) — the pipeline folds its flow's round deck out of
 * the layout via compactPipelineLayoutFlows, so the reviewer renders as an
 * ordinary board card. A review cursor that has not spawned its reviewer yet
 * falls back to its flow implementer so the loop still shows a live pane.
 *
 * Completed and closed pipelines fold their full transcript chain — they have no
 * live stage and no future placeholders, so the whole run collapses to history.
 */
/**
 * The transcripts an ACTIVE (cursor-bearing, non-completed/closed/draft)
 * pipeline keeps as full-size real stage conversation cards (#507 F2): the
 * LATEST attempt of every current stage, plus the implementer a review cursor
 * stands in for before its reviewer transcript materializes. These are exactly
 * the paths {@link compactPipelineArtifactPaths} refuses to fold — extracted so
 * the board can also protect them from the idle-worker auto-collapse (#112),
 * which would otherwise fold an aged-idle passed stage into the pipeline worker
 * stack and either drop its real card or duplicate it beside the stack (#507
 * final review). Earlier retries and completed/closed pipeline history are
 * absent here, so their compaction is preserved.
 */
export function pipelineFullPanePaths(pipelines: readonly Pipeline[], flows: readonly Flow[]): Set<string> {
  const flowsById = new Map(flows.map((flow) => [flow.id, flow] as const));
  const fullPanePaths = new Set<string>();
  for (const pipeline of pipelines) {
    if (!pipeline.cursor || pipeline.state === "completed" || pipeline.state === "closed" || pipeline.state === "draft") continue;
    /* Every current stage stays a full conversation card (#507 F2): keep each
       stage's latest attempt transcript, not just the cursor's. Earlier retries
       are excluded here (only `latestAttempt` is retained) so they still fold. */
    for (const stage of pipeline.stages) {
      const attempt = latestAttempt(pipeline, stage.id);
      if (!attempt) continue;
      if (attempt.agentPath) {
        fullPanePaths.add(attempt.agentPath);
        continue;
      }
      /* A review stage whose reviewer transcript has not materialized yet keeps
         the implementer it reviews as its live pane: the flow's implementer, or
         the most recent preceding passed run. */
      if (stage.kind !== "review-loop") continue;
      const stageIndex = pipeline.stages.findIndex((candidate) => candidate.id === stage.id);
      const priorRunPath = pipeline.stages
        .slice(0, stageIndex)
        .reverse()
        .find((candidate) => {
          const prior = latestAttempt(pipeline, candidate.id);
          return candidate.kind === "run" && prior?.state === "passed" && prior.agentPath;
        });
      const implementerPath = attempt.flowId
        ? flowsById.get(attempt.flowId)?.implementerPath
        : priorRunPath
          ? latestAttempt(pipeline, priorRunPath.id)?.agentPath
          : null;
      if (implementerPath) fullPanePaths.add(implementerPath);
    }
  }
  return fullPanePaths;
}

export function compactPipelineArtifactPaths(
  pipelines: readonly Pipeline[],
  flows: readonly Flow[],
  files: readonly FileEntry[] = [],
): Set<string> {
  const flowsById = new Map(flows.map((flow) => [flow.id, flow] as const));
  const fullPanePaths = pipelineFullPanePaths(pipelines, flows);

  const compact = new Set<string>();
  for (const pipeline of pipelines) {
    for (const run of pipeline.runs) {
      for (const attempt of run.attempts) {
        if (attempt.agentPath && !fullPanePaths.has(attempt.agentPath)) compact.add(attempt.agentPath);
        const flow = attempt.flowId ? flowsById.get(attempt.flowId) : null;
        if (!flow) continue;
        if (!fullPanePaths.has(flow.implementerPath)) compact.add(flow.implementerPath);
        for (const round of flow.rounds) {
          for (const { path } of reviewerBindingTargetsForRound(flow, round, files)) {
            if (!fullPanePaths.has(path)) compact.add(path);
          }
        }
      }
    }
  }
  return compact;
}

/** Keep compact transcript evidence out of every world-scene source. */
export function excludeCompactPipelineArtifacts<T extends { path: string }>(
  files: T[],
  compactPaths: ReadonlySet<string>,
): T[] {
  return compactPaths.size ? files.filter((file) => !compactPaths.has(file.path)) : files;
}

/**
 * Pipeline review rounds live in the compact evidence rail, so their flow decks
 * leave board layout and minimap bounds. The real flow catalog remains available
 * to history controls and runtime actions.
 */
export function compactPipelineLayoutFlows(pipelines: readonly Pipeline[], flows: readonly Flow[]): Flow[] {
  const compactFlowIds = new Set<string>();
  for (const pipeline of pipelines) {
    for (const run of pipeline.runs) {
      for (const attempt of run.attempts) if (attempt.flowId) compactFlowIds.add(attempt.flowId);
    }
  }
  return compactFlowIds.size ? flows.filter((flow) => !compactFlowIds.has(flow.id)) : [...flows];
}

/** Tasks whose assignment or source transcript belongs to this pipeline. */
export function pipelineLineage(
  pipeline: Pipeline,
  flows: readonly Flow[] = [],
  files: readonly FileEntry[] = [],
): {
  paths: Set<string>;
  conversationIds: Set<string>;
} {
  const paths = new Set<string>();
  const conversationIds = new Set<string>();
  if (pipeline.srcPath) paths.add(pipeline.srcPath);
  if (pipeline.srcConversationId) conversationIds.add(pipeline.srcConversationId);
  const flowsById = new Map(flows.map((flow) => [flow.id, flow] as const));
  for (const run of pipeline.runs) {
    for (const attempt of run.attempts) {
      if (attempt.agentPath) paths.add(attempt.agentPath);
      if (attempt.conversationId) conversationIds.add(attempt.conversationId);
      const flow = attempt.flowId ? flowsById.get(attempt.flowId) : null;
      if (!flow) continue;
      paths.add(flow.implementerPath);
      if (flow.implementerConversationId) conversationIds.add(flow.implementerConversationId);
      for (const round of flow.rounds) {
        for (const binding of reviewerBindingTargetsForRound(flow, round, files)) {
          paths.add(binding.path);
          if (binding.conversationId) conversationIds.add(binding.conversationId);
        }
      }
    }
  }
  return { paths, conversationIds };
}

/** Tasks whose assignment or source transcript belongs to this pipeline. */
export function pipelineLinkedTasks(
  pipeline: Pipeline,
  tasks: readonly BoardTask[],
  flows: readonly Flow[] = [],
  files: readonly FileEntry[] = [],
): BoardTask[] {
  const taskIds = (pipeline as Pipeline & { taskIds?: readonly string[] }).taskIds;
  if (taskIds?.length) {
    const byId = new Map(tasks.map((task) => [task.id, task] as const));
    return taskIds.flatMap((id) => {
      const task = byId.get(id);
      return task ? [task] : [];
    });
  }
  const { paths, conversationIds } = pipelineLineage(pipeline, flows, files);
  if (!paths.size && !conversationIds.size) return [];
  return tasks.filter((task) =>
    (task.source ? paths.has(task.source.path) : false) ||
    task.assignments.some((assignment) =>
      Boolean(
        (assignment.path && paths.has(assignment.path)) ||
        (assignment.conversationId && conversationIds.has(assignment.conversationId)),
      ),
    ),
  );
}

/** Keep one explicitly opened compact-history pane per pipeline. */
export function replaceCompactPipelineEphemeral(
  current: readonly string[],
  nextPath: string,
  pipelines: readonly Pipeline[],
  flows: readonly Flow[],
  files: readonly FileEntry[] = [],
): string[] {
  const owner = pipelines.find((pipeline) => pipelineLineage(pipeline, flows, files).paths.has(nextPath));
  const ownerPaths = owner ? pipelineLineage(owner, flows, files).paths : null;
  const retained = ownerPaths ? current.filter((path) => !ownerPaths.has(path)) : [...current];
  return retained.includes(nextPath) ? retained : [...retained, nextPath];
}

/**
 * The board node that should host this pipeline's compact strip (§2.2 "Board
 * strip rule"): the current stage's latest attempt agent path, so controls sit
 * over the node the operator is watching. Returns null when the current stage is
 * a review-loop — the flow's own FlowStrip owns that slot — or when it hasn't
 * materialized a session yet, or the pipeline is closed. The current stage is the
 * cursor's, falling back to the last stage once the chain completes (matching the
 * hub's cursor read).
 */
export function pipelineBoardStripPath(pipeline: Pipeline): string | null {
  if (pipeline.state === "closed") return null;
  const stageId = pipeline.cursor?.stageId ?? pipeline.stages.at(-1)?.id ?? null;
  if (!stageId) return null;
  const stage = pipeline.stages.find((candidate) => candidate.id === stageId);
  if (!stage || stage.kind === "review-loop") return null;
  return latestAttempt(pipeline, stageId)?.agentPath ?? null;
}

/** Map from board node path → the pipeline whose compact strip mounts over it. */
export function pipelineStripByPath(pipelines: Pipeline[]): Map<string, Pipeline> {
  const map = new Map<string, Pipeline>();
  for (const pipeline of pipelines) {
    const path = pipelineBoardStripPath(pipeline);
    if (path) map.set(path, pipeline);
  }
  return map;
}


export function stageAccess(pipeline: Pipeline, stage: PipelineStage): PipelineAccess {
  const attempt = latestAttempt(pipeline, stage.id);
  return attempt?.effectiveRole.access ?? stage.access ?? (stage.kind === "review-loop" ? "read-only" : "read-write");
}

/** Ids of flows that actually have a board deck to reveal. A deck is created only
    when the flow's implementer is placed (buildSchemeLayout), so a flow counts as
    renderable only when it is open and its implementer path appears in
    `placedPaths` (the current layout's node paths). An open flow whose implementer
    is unplaced has zero decks, and Open-review/hops must stay disabled for it. */
export function renderableFlowIds(flows: Flow[], placedPaths: ReadonlySet<string>): Set<string> {
  return new Set(
    flows.filter((flow) => (flow.state !== "closed" || flow.restored) && placedPaths.has(flow.implementerPath)).map((flow) => flow.id),
  );
}

/** Legacy stage chips open the archive by durable id, even after the deck or
 * source transcript disappears. Native run stages retain scan-bound navigation. */
export function stageOpenTarget(
  stage: PipelineStage,
  attempt: PipelineStageAttempt | null,
  _renderableFlows?: ReadonlySet<string>,
  renderablePaths?: ReadonlySet<string>,
): { kind: "flow"; flowId: string } | { kind: "path"; path: string } | null {
  if (!attempt) return null;
  /* Retired attempts retain their original archive address. */
  if (stage.kind === "review-loop") {
    if (!attempt.flowId) return null;
    return { kind: "flow", flowId: attempt.flowId };
  }
  if (!attempt.agentPath) return null;
  /* A run transcript that has vanished from the scan can't be revealed, so the
     chip/Open-transcript stays disabled and never no-ops on a missing file. */
  if (renderablePaths && !renderablePaths.has(attempt.agentPath)) return null;
  return { kind: "path", path: attempt.agentPath };
}

/** What a stage-graph attempt points at for navigation: its stable conversation
    id (when the launch adopted one) alongside the transcript path recorded at
    launch. Either alone is enough to open the attempt — a path-only attempt (no
    adopted id yet) still resolves through `agentPath`. */
export type StageNavTarget = { conversationId: string | null; agentPath: string | null };

/** The navigation target for a stage attempt, or null when the attempt carries
    neither a conversation id nor a transcript path (a pending ghost with nothing
    to open). Both a materialized run and a path-only launch are navigable. */
export function attemptNavTarget(attempt: PipelineStageAttempt | null): StageNavTarget | null {
  if (!attempt) return null;
  if (!attempt.conversationId && !attempt.agentPath) return null;
  return { conversationId: attempt.conversationId, agentPath: attempt.agentPath };
}

/** The cloud task a stage attempt ran in, when it is a conversation the board
    can show: it really ran in the cloud (a task id was received, no move to
    this machine), it has no transcript here, and the provider bound a session
    to it or gave a page the engine itself would accept. A record with the page
    and no session still opens, so the page stays reachable; its feed says that
    the session cannot be read. */
export function cloudAttemptRef(pipeline: Pipeline, stageId: string, attempt: PipelineStageAttempt | null): CloudAttemptRef | null {
  const stage = pipeline.stages.find((candidate) => candidate.id === stageId);
  if (!stage || !attempt?.cloud?.taskId || attemptNavTarget(attempt) || stageExecution(stage, attempt).executionRuntime !== "cloud") return null;
  const { cloud } = attempt;
  const taskUrl = validCloudTaskReference(cloud.taskId, cloud.taskUrl) ? cloud.taskUrl : null;
  if (!cloud.thread && !taskUrl) return null;
  const declared = attempt.definition?.runtime ?? stage.runtime;
  return {
    pipelineId: pipeline.id, stageId, attempt: attempt.n, runtime: isCloudRuntime(declared) ? declared : "codex-cloud",
    accountId: cloud.accountId ?? attempt.accountId ?? null, taskUrl,
  };
}

/** What opens an attempt's conversation: its transcript here, or, for one that
    ran in the cloud, the cloud conversation. Every way into a stage's
    conversation asks this. */
export function attemptConversation(pipeline: Pipeline, stageId: string, attempt: PipelineStageAttempt | null): StageNavTarget | null {
  const local = attemptNavTarget(attempt);
  if (local) return local;
  return cloudAttemptRef(pipeline, stageId, attempt) ? { conversationId: null, agentPath: cloudConversationPath(pipeline.id, stageId, attempt!.n) } : null;
}

/** The stage's own conversations and parked question, independent of scan timing. */
export function stageAgentRowModel(pipeline: Pipeline, stageId: string) {
  const attempts = stageAttempts(pipeline, stageId).filter((attempt) => !attempt.historical);
  const latest = attempts.at(-1) ?? null;
  return {
    target: attemptConversation(pipeline, stageId, latest),
    question: latest?.state === "needs_decision" ? latest.report?.summary?.trim() || null : null,
    earlier: attempts.slice(0, -1).flatMap((attempt, index) => {
      const target = attemptConversation(pipeline, stageId, attempt);
      return target ? [{ n: attempt.n, position: index + 1, state: attempt.state, target }] : [];
    }),
  };
}

/** Whether the lane stands on a stage whose agent asked the operator a question: its conversation's composer is where the answer goes. */
export function stageAsksOperator(pipeline: Pipeline, stageId: string): boolean {
  return pipeline.state === "needs_decision" && Boolean(stageAgentRowModel(pipeline, stageId).question);
}

/** Resolve a stage-graph navigation target to the file its card should open.
    Precedence is strict: the stored conversation id resolves ONLY to its CURRENT
    (non-archived) generation — never to a folded predecessor — so a migrated
    attempt opens the live card; an id that survives only as an archived
    predecessor (its successor left the scan) yields nothing and the target then
    evaluates its `agentPath` fallback. A path-only attempt (no adopted id) and a
    recorded path that itself became an archived predecessor both resolve through
    `agentPath`, which redirects a folded path to its live generation. Returns
    null when nothing in the scanned file set matches yet — the caller leaves the
    click a no-op rather than opening a stale transcript. */
export function resolveStageNavFile(target: StageNavTarget | null, files: readonly FileEntry[]): FileEntry | null {
  if (!target) return null;
  if (target.conversationId) {
    /* Only a live (non-archived) generation counts; currentConversationFile
       falls back to the archived predecessor when no successor is in scan, so
       reject that here and let agentPath take over. */
    const current = currentConversationFile(files, target.conversationId);
    if (current && !isArchivedPredecessor(current)) return current;
  }
  if (target.agentPath) {
    const path = currentMemberPath(target.agentPath, null, files);
    if (path) return files.find((entry) => entry.path === path) ?? null;
  }
  return null;
}

/** Resolve compact history after pipeline review decks leave the board. */
export function compactStageOpenTarget(
  stage: PipelineStage,
  attempt: PipelineStageAttempt | null,
  flows: readonly Flow[],
  renderableFlows?: ReadonlySet<string>,
  renderablePaths?: ReadonlySet<string>,
  files: readonly FileEntry[] = [],
): { kind: "flow"; flowId: string } | { kind: "path"; path: string } | null {
  const direct = stageOpenTarget(stage, attempt, renderableFlows, renderablePaths);
  if (direct || stage.kind !== "review-loop" || !attempt?.flowId) return direct;
  const flow = flows.find((candidate) => candidate.id === attempt.flowId);
  if (!flow) return null;
  for (const round of [...flow.rounds].reverse()) {
    const reviewerPath = [...reviewerBindingTargetsForRound(flow, round, files)]
      .reverse()
      .find(({ path }) => !renderablePaths || renderablePaths.has(path))
      ?.path;
    if (reviewerPath) return { kind: "path", path: reviewerPath };
  }
  if (!renderablePaths || renderablePaths.has(flow.implementerPath)) return { kind: "path", path: flow.implementerPath };
  return null;
}

/** First navigable artifact for a compact pipeline, newest stage first. */
export function compactPipelineOpenTarget(
  pipeline: Pipeline,
  flows: readonly Flow[],
  renderableFlows?: ReadonlySet<string>,
  renderablePaths?: ReadonlySet<string>,
  files: readonly FileEntry[] = [],
): { kind: "flow"; flowId: string } | { kind: "path"; path: string } | null {
  for (const stage of [...pipeline.stages].reverse()) {
    const target = compactStageOpenTarget(
      stage,
      latestAttempt(pipeline, stage.id),
      flows,
      renderableFlows,
      renderablePaths,
      files,
    );
    if (target) return target;
  }
  return null;
}

/**
 * Does a stage attempt have something the verdict popover can show — a
 * structured verdict, an error, or a park on this stage (inline Retry/Skip)? A
 * plain running/spawning attempt has none, so its trigger stays disabled rather
 * than opening a misleading "no findings" sheet (shared desktop + mobile).
 */
export function stageHasEvidence(pipeline: Pipeline, stage: PipelineStage, attempt: PipelineStageAttempt | null): boolean {
  if (!attempt) return false;
  if (attempt.verdict || attempt.error) return true;
  return pipeline.state === "needs_decision" && pipeline.cursor?.stageId === stage.id;
}

/**
 * Active retries and review rounds still need a bounded history entry point
 * even before the current attempt produces a verdict. Only count transcript
 * paths the board can actually open, matching the actions rendered by
 * VerdictPopover.
 */
export function stageHasNavigableHistory(
  pipeline: Pipeline,
  stage: PipelineStage,
  attempt: PipelineStageAttempt | null,
  flows: readonly Flow[] = [],
  availablePaths?: ReadonlySet<string>,
  files: readonly FileEntry[] = [],
): boolean {
  if (!attempt) return false;
  const pathAvailable = (path: string) => !availablePaths || availablePaths.has(path);
  const attempts = stageAttempts(pipeline, stage.id);
  if (attempts.some((candidate) => candidate.n !== attempt.n && Boolean(candidate.agentPath && pathAvailable(candidate.agentPath)))) return true;

  const flowIds = new Set(attempts.flatMap((item) => item.flowId ? [item.flowId] : []));
  const attemptPaths = new Set(attempts.flatMap((item) => item.agentPath ? [item.agentPath] : []));
  return flows.some((flow) => flowIds.has(flow.id) && flow.rounds.some((round) =>
    reviewerBindingTargetsForRound(flow, round, files).some(({ path }) =>
      !attemptPaths.has(path) && pathAvailable(path),
    ),
  ));
}

/** Mobile dock stages stay small only when every history entry point is empty. */
export function stageDockCompact(
  pipeline: Pipeline,
  stage: PipelineStage,
  attempt: PipelineStageAttempt | null,
  flows: readonly Flow[] = [],
  renderableFlows?: ReadonlySet<string>,
  renderablePaths?: ReadonlySet<string>,
  files: readonly FileEntry[] = [],
): boolean {
  return !stageHasEvidence(pipeline, stage, attempt)
    && !stageHasNavigableHistory(pipeline, stage, attempt, flows, renderablePaths, files)
    && compactStageOpenTarget(stage, attempt, flows, renderableFlows, renderablePaths, files) === null;
}

/** Localized label for a raw attempt state (the prior-attempt audit), so a
    verdict-less attempt never shows an English identifier in the uk UI. */
export function attemptStateLabel(t: TFunction, state: PipelineAttemptState): string {
  return t(`pipelineChipState.${state}`);
}

/** Short label a chip shows: the role's localized display name, or the stage id
    for raw role-less stages. */
export function stageChipLabel(t: TFunction, stage: PipelineStage): string {
  if (stage.role?.roleId) return roleNameById(t, stage.role.roleId);
  if (stage.kind === "review-loop") return t("pipelineStrip.reviewStage");
  return stage.id;
}

/** A stage id that names nothing the role does not already say. */
const GENERIC_STAGE_ID = /^(?:stage|step|s|run|task)[-_ ]?\d*$/i;
/** A stage id that is an identifier rather than a word: never drawn as a name. */
const OPAQUE_STAGE_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$|^[0-9a-f]{8,}$|^\d+$/i;

/**
 * A stage's name: its own id where the id says more than the role — `critique`,
 * `fix`, `diagnose` — and the role's name where the id only repeats the role or
 * names nothing (`stage-2`) (#1765). Stage ids are unique inside a pipeline, so
 * two stages of one pipeline never read alike.
 */
export function stageDisplayName(t: TFunction, stage: PipelineStage): string {
  const role = stageChipLabel(t, stage);
  const words = stage.id.replace(/[-_]+/g, " ").trim();
  if (!words || GENERIC_STAGE_ID.test(stage.id) || OPAQUE_STAGE_ID.test(stage.id)) return role;
  const humanized = words[0]!.toUpperCase() + words.slice(1);
  /* An id that IS the role (however it is cased) says nothing more; a role-less
     stage falls back to its own id anyway, and reads better capitalized. */
  if (stage.role?.roleId && stage.id.toLowerCase() === stage.role.roleId.toLowerCase()) return role;
  return humanized;
}

export function stageNames(t: TFunction, pipeline: Pipeline): Map<string, string> {
  return new Map(pipeline.stages.map((stage) => [stage.id, stageDisplayName(t, stage)] as const));
}

/** Which of its stage's own attempts a conversation is: `attempt` is its
    1-based place among the operational attempts (lineage-adopted history never
    counts), null when the pipeline record does not list it as one of them. */
export interface StageAttemptPlace {
  attempt: number | null;
  attempts: number;
}

export function stageAttemptPlace(
  pipeline: Pipeline,
  stageId: string,
  conversation: { path: string; conversationId?: string | null } | null,
): StageAttemptPlace {
  const own = stageAttempts(pipeline, stageId).filter((attempt) => !attempt.historical);
  const index = conversation
    ? own.findIndex((attempt) => attempt.agentPath === conversation.path
      || conversation.path === cloudConversationPath(pipeline.id, stageId, attempt.n)
      || (!!conversation.conversationId && attempt.conversationId === conversation.conversationId))
    : -1;
  return { attempt: index < 0 ? null : index + 1, attempts: own.length };
}

/** The place of a stage's latest own attempt: the stage as it stands now. */
export function stageLatestAttemptPlace(pipeline: Pipeline, stageId: string): StageAttemptPlace {
  const attempts = stageAttempts(pipeline, stageId).filter((attempt) => !attempt.historical).length;
  return { attempt: attempts ? attempts : null, attempts };
}

/**
 * The label a stage's conversation carries on every surface (#1865): the
 * stage's name, and once the stage has run twice or more, which attempt this
 * one is — «Critique · 2». A stage that ran once, or an attempt the record no
 * longer lists, reads as the name alone.
 */
export function stageCardLabel(t: TFunction, stage: PipelineStage, place: StageAttemptPlace): string {
  const { name, attempt } = stageCardLabelParts(t, stage, place);
  return attempt !== null ? t("kanban.stageAttempt", { stage: name, n: attempt }) : name;
}

/** The same label in its two parts, for a surface that sets the attempt number
    apart from the name (a muted suffix that survives the name's truncation):
    `attempt` is null where the label is the name alone. */
export function stageCardLabelParts(t: TFunction, stage: PipelineStage, place: StageAttemptPlace): { name: string; attempt: number | null } {
  const name = stageDisplayName(t, stage);
  return { name, attempt: place.attempt !== null && place.attempts > 1 ? place.attempt : null };
}

/**
 * The tooltip a stage label carries (#1865): the stage, which attempt of how
 * many, then the role preset the label gave up and the engine —
 * «Critique, attempt 2 of 2 · Architect · Claude». The role is left out where it
 * only repeats the stage's name.
 */
export function stageLabelTitle(t: TFunction, stage: PipelineStage, place: StageAttemptPlace, engine: string | null): string {
  const name = stageDisplayName(t, stage);
  const lead = place.attempt !== null && place.attempts > 1 ? t("kanban.stageAttemptOf", { stage: name, n: place.attempt, total: place.attempts }) : name;
  return [lead, stageRoleAside(t, stage), engine].filter(Boolean).join(" · ");
}

/** The role preset a stage label no longer carries, for a tooltip: null when
    it would only repeat the label's name. */
export function stageRoleAside(t: TFunction, stage: PipelineStage): string | null {
  const role = stageChipLabel(t, stage);
  return role === stageDisplayName(t, stage) ? null : role;
}

/**
 * The title a stage's surface carries on the board (#658): role first, then the
 * stage id, then the chain position — «Builder · integrate_v3_voice · stage 2/3».
 * Every stage surface (live pane, completed card, placeholder, collapsed status
 * row) reads this ONE derivation, so a pane is never titled by the first line of
 * its prompt: every stage prompt opens with the same shared preamble, which made
 * every pane on the board carry the identical meaningless title. The identity a
 * title must answer — which role, which stage, how far along — comes from the
 * declared chain instead, so it stays meaningful whatever the prompt says.
 * A role-less stage falls back to its id (stageChipLabel), which the id segment
 * would then repeat — so it is emitted once.
 */
export function stagePaneTitle(t: TFunction, stage: PipelineStage, index: number, total: number): string {
  const role = stageChipLabel(t, stage);
  const position = t("pipelineSlot.stageOf", { k: index + 1, n: total });
  return role === stage.id ? `${role} · ${position}` : `${role} · ${stage.id} · ${position}`;
}

/** A live conversation resolved to the pipeline stage it runs (#658): the stage's
    declared identity plus its position in the chain. */
export type PipelineStagePane = {
  pipeline: Pipeline;
  stage: PipelineStage;
  index: number;
  total: number;
};

/**
 * Which pipeline stage each live transcript belongs to, keyed by `agentPath`
 * (#658). One index shared by every surface that must name a stage conversation
 * — the board node and the full-window overlay both read it, so the two can
 * never disagree about what a pane is. Closed pipelines are excluded: their
 * transcripts are history, not a stage in flight.
 */
export function pipelineStageByAgentPath(pipelines: readonly Pipeline[]): Map<string, PipelineStagePane> {
  const map = new Map<string, PipelineStagePane>();
  for (const pipeline of pipelines) {
    if (pipeline.state === "closed") continue;
    pipeline.stages.forEach((stage, index) => {
      const attempt = latestAttempt(pipeline, stage.id);
      if (!attempt?.agentPath) return;
      map.set(attempt.agentPath, { pipeline, stage, index, total: pipeline.stages.length });
    });
  }
  return map;
}

/** The imposed title for a resolved stage pane, or undefined when a conversation
    is not a pipeline stage — the ONE composition point every pane-title call site
    goes through, so no surface can grow its own variant. */
export function stagePaneTitleOf(t: TFunction, pane: PipelineStagePane | null | undefined): string | undefined {
  return pane ? stagePaneTitle(t, pane.stage, pane.index, pane.total) : undefined;
}

/**
 * Whether a stage's board surface collapses to a one-line status row (#658).
 * Skipped and completed work is BEHIND the operator: rendering it at the same
 * weight as a pending or active stage — full stage-prompt block included — made
 * the board read as if finished work were still ahead. Such a stage collapses to
 * a badge + title + why-it-ended row, expandable on demand.
 * `needs_decision` never collapses: it is the one settled state that asks the
 * operator to act, so it keeps its full card.
 */
export function stageRowCollapsible(pipeline: Pipeline, stage: PipelineStage, presentation: "placeholder" | "completed"): boolean {
  const state = stageChipState(pipeline, stage);
  if (state === "skipped") return true;
  return presentation === "completed" && (state === "passed" || state === "failed");
}

/** First non-empty line of a multi-line record, bounded for a one-line row. */
function firstLine(value: string | null | undefined, max = 120): string {
  const line = (value ?? "").split("\n").map((part) => part.trim()).find((part) => part.length > 0) ?? "";
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * Why a settled stage ended the way it did, in one line (#658) — the substance
 * the collapsed status row carries in place of the stage prompt. The record the
 * engine actually wrote wins, in order: a recorded error, the verdict's first
 * finding, then the attempt's output summary. Without any of those the row states
 * the attempt's raw state, so the row is never blank.
 * A SKIP is the one outcome the engine narrates itself, in a hardcoded English
 * sentence it stamps into `output` — so a skipped attempt with nothing more
 * specific to say reads from the catalogue instead, and a Ukrainian badge and
 * title never sit beside an English line. Free-form agent output on a
 * passed/failed stage stays verbatim: that is data, not copy.
 */
export function stageOutcomeReason(
  t: TFunction,
  pipeline: Pipeline,
  stage: PipelineStage,
  attempt: PipelineStageAttempt | null = latestAttempt(pipeline, stage.id),
): string {
  const error = firstLine(attempt?.error);
  if (error) return error;
  const finding = firstLine(attempt?.verdict?.findings?.[0]);
  if (finding) return `${verdictStatusLabel(t, attempt!.verdict!.status)} — ${finding}`;
  if (attempt?.state === "skipped") return t("pipelineSlot.reasonSkipped");
  const output = firstLine(attempt?.output);
  if (output) return output;
  if (attempt?.verdict) return verdictStatusLabel(t, attempt.verdict.status);
  if (attempt) return attemptStateLabel(t, attempt.state);
  const state = stageChipState(pipeline, stage);
  return state === "pending" ? stageNotStartedReason(t, pipeline, stage) : t(`pipelineChipState.${state}`);
}

/**
 * Why a stage that has never run has not run (#1668). Repeating the badge's own
 * word — a `pending` chip beside the line "pending" — told the operator nothing,
 * and the two situations it collapsed are genuinely different: a stage queued
 * behind the one the chain is on, and a stage nothing will reach until the
 * operator answers. Both are stated as not started, because they are; this never
 * describes unstarted work as finished, and it never claims a stage is blocked
 * when it is merely later in the chain.
 */
export function stageNotStartedReason(t: TFunction, pipeline: Pipeline, stage: PipelineStage): string {
  if (pipeline.state === "needs_decision") return t("pipelineSlot.reasonHeldDecision");
  if (pipeline.state === "paused") return t("pipelineSlot.reasonHeldPaused");
  if (pipeline.state === "draft") return t("pipelineSlot.reasonPlanned");
  /* The chain is over and this stage has no attempt: it was never reached. */
  if (pipeline.state === "completed" || pipeline.state === "closed") return t("pipelineSlot.reasonNeverRan");
  const index = pipeline.stages.findIndex((entry) => entry.id === stage.id);
  const cursorIndex = pipeline.cursor ? pipeline.stages.findIndex((entry) => entry.id === pipeline.cursor!.stageId) : -1;
  const current = cursorIndex >= 0 && index > cursorIndex ? pipeline.stages[cursorIndex] : null;
  return current
    ? t("pipelineSlot.reasonQueuedAfter", { title: stageChipLabel(t, current), k: cursorIndex + 1, n: pipeline.stages.length })
    : t("pipelineSlot.reasonNotStarted");
}

/* A cursorless pipeline rests on its last in-flight stage; the live attempt states
   that mark it are exactly {@link LIVE_ATTEMPT_STATES}. */
const CURSORLESS_LIVE_STATES = LIVE_ATTEMPT_STATES;

/**
 * The 1-based array position of the stage a cursorless pipeline rests on (#353).
 * A live attempt (pending/spawning/running/reviewing/committing) marks the stage
 * the cursor held the moment it cleared, so a pipeline closed mid-flight keeps
 * that stage across pending, running, and every in-progress state. Once every
 * attempt has settled, the stage whose latest attempt completed most recently is
 * the terminal one — a completed jump/merge graph reports the stage it truly
 * ended on, and a pipeline closed on a failed, passed, or skipped stage keeps
 * that stage. Returns -1 when no attempt exists, so the caller keeps the n/n
 * fallback.
 */
function cursorlessStageIndex(pipeline: Pipeline): number {
  let liveIndex = -1;
  let settledIndex = -1;
  let settledAt = "";
  pipeline.stages.forEach((stage, candidateIndex) => {
    const attempt = latestAttempt(pipeline, stage.id);
    if (!attempt) return;
    if (CURSORLESS_LIVE_STATES.has(attempt.state)) liveIndex = candidateIndex;
    const stamp = attempt.completedAt ?? attempt.startedAt ?? "";
    if ((attempt.completedAt || attempt.startedAt) && (settledIndex === -1 || stamp >= settledAt)) {
      settledIndex = candidateIndex;
      settledAt = stamp;
    }
  });
  return liveIndex >= 0 ? liveIndex : settledIndex;
}

/**
 * The single source of the header "stage k/n" counter (#353): every consumer —
 * strip header, live-region announcement, dock, projection — reads this one
 * derivation so the counter stays consistent with the rendered members.
 * k is the 1-based cursor position; a completed or closed chain reads the
 * position of the stage it rests on, derived from its attempts.
 */
export function pipelineStagePosition(pipeline: Pipeline): { k: number; n: number } {
  const n = pipeline.stages.length;
  if (pipeline.cursor) {
    const index = pipeline.stages.findIndex((stage) => stage.id === pipeline.cursor!.stageId);
    return { k: index >= 0 ? index + 1 : n, n };
  }
  const restingIndex = cursorlessStageIndex(pipeline);
  return { k: restingIndex >= 0 ? restingIndex + 1 : n, n };
}

/** A spoken one-liner for a pipeline's current position — used by the board's
    live region so a state/cursor transition gets its own announcement alongside
    the spatial-nav messages. */
export function pipelineAnnouncement(t: TFunction, pipeline: Pipeline): string {
  const { k, n } = pipelineStagePosition(pipeline);
  const stage = pipeline.cursor ? pipeline.stages.find((candidate) => candidate.id === pipeline.cursor!.stageId) ?? null : null;
  const stageLabel = stage ? stageChipLabel(t, stage) : "";
  return t("pipelineStrip.announce", {
    task: pipeline.task,
    state: pipelineStateLabel(t, pipeline),
    stage: stageLabel,
    k,
    n,
  });
}

export const VERDICT_TONES: Record<StageVerdictStatus, { color: string; soft: string }> = {
  pass: { color: "var(--color-success)", soft: "var(--color-success-soft)" },
  fail: { color: "var(--color-danger)", soft: "var(--color-danger-soft)" },
  needs_decision: { color: "var(--color-warning)", soft: "var(--color-warning-soft)" },
};

export function verdictStatusLabel(t: TFunction, status: StageVerdictStatus): string {
  const key: MessageKey = status === "pass" ? "pipelineVerdict.pass" : status === "fail" ? "pipelineVerdict.fail" : "pipelineVerdict.needsDecision";
  return t(key);
}

/* ── Builder templates (§1.4) ───────────────────────────────────────────── */

/** A stage the builder edits before it becomes a {@link PipelineStageInput}. */
export type DraftStage = {
  key: string;
  kind: PipelineStageKind;
  roleId: string;
  engine: FlowEngine;
  model: string;
  effort: string;
  access: PipelineAccess;
  "prompt": string;
  roleParams: Record<string, string | number>;
  /** The operator edited engine/model/effort by hand, so role/param autofill must
      no longer clobber the runtime. Selecting a role preserves the pin (design
      §1.3); selecting "No role" clears it back to the pipeline default. */
  runtimeOverridden?: boolean;
};

export type PipelineTemplate = {
  id: string;
  labelKey: MessageKey;
  stages: Array<Pick<DraftStage, "kind" | "roleId" | "access" | "prompt">>;
};

/** Client-side starters. They only seed rows; persisted templates are a later
    slice. Stage prompts are PURE wiring tokens (issue #221 §5): the role
    scaffold carries the instructions, the tokens only route the task text /
    previous stage's output in — so the builder can show the wiring as a
    plain-language caption and treat any extra text as the operator's own
    additional prompt. */
export const PIPELINE_TEMPLATES: readonly PipelineTemplate[] = [
  {
    id: "planBuildReview",
    labelKey: "pipelineTemplates.planBuildReview",
    stages: [
      { kind: "run", roleId: "architect", access: "read-only", prompt: "{{task}}" },
      { kind: "run", roleId: "builder", access: "read-write", prompt: "{{prev.output}}" },
      { kind: "run", roleId: "reviewer", access: "read-only", prompt: "{{prev.output}}" },
    ],
  },
  {
    id: "buildReview",
    labelKey: "pipelineTemplates.buildReview",
    stages: [
      { kind: "run", roleId: "builder", access: "read-write", prompt: "{{task}}" },
      { kind: "run", roleId: "reviewer", access: "read-only", prompt: "{{prev.output}}" },
    ],
  },
  {
    id: "buildVerify",
    labelKey: "pipelineTemplates.buildVerify",
    stages: [
      { kind: "run", roleId: "builder", access: "read-write", prompt: "{{task}}" },
      { kind: "run", roleId: "verifier", access: "read-only", prompt: "{{prev.output}}" },
    ],
  },
  {
    id: "blank",
    labelKey: "pipelineTemplates.blank",
    stages: [
      { kind: "run", roleId: "", access: "read-write", prompt: "{{task}}" },
      { kind: "run", roleId: "", access: "read-write", prompt: "{{prev.output}}" },
    ],
  },
];

/* ── Stage prompt wiring (issue #221 §5) ────────────────────────────────────
   The {{task}}/{{prev.output}} tokens are plumbing the operator never needs to
   see: the engine substitutes them (and ALWAYS appends the pinned task) when it
   renders the stage prompt. The builder therefore splits a stored prompt into
   its wiring (shown as a plain-language caption) and the operator's additional
   text (the only editable part), and reassembles on save. */

const WIRING_TOKEN_RE = /\{\{(?:task|prev\.output)\}\}/g;

/** Default wiring for a stage by chain position: the first stage receives the
    task, every later one the previous stage's output. */
export function defaultStageWiring(index: number): string {
  return index > 0 ? "{{prev.output}}" : "{{task}}";
}

/** The operator-authored part of a stage prompt: everything except the wiring
    tokens, whitespace-normalized. */
export function stagePromptExtra(prompt: string): string {
  return prompt
    .replace(WIRING_TOKEN_RE, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Does the stage's prompt route the previous stage's output in? (The pinned
    task is always appended by the engine, so it needs no probe.) */
export function stageReceivesPrevOutput(prompt: string): boolean {
  return prompt.includes("{{prev.output}}");
}

/** Reassemble a stage prompt from its current wiring tokens plus the edited
    additional text. Token order is preserved; a prompt that lost every token
    (legacy free text) falls back to the position default so the stage never
    loses its input. */
export function buildStagePrompt(currentPrompt: string, extra: string, index: number): string {
  const tokens = [...new Set(currentPrompt.match(WIRING_TOKEN_RE) ?? [])];
  const wiring = tokens.length ? tokens.join("\n") : defaultStageWiring(index);
  const text = extra.trim();
  return text ? `${wiring}\n\n${text}` : wiring;
}

/**
 * The linear-chain invariant the API enforces (a review-loop needs a preceding
 * run) is owned client-side: stage 1 can never be a review-loop. Any reorder or
 * deletion that floats one to the front demotes it back to a run — without this
 * a review-loop moved up would submit and 400. A run stage may keep read-only
 * access, so only the kind changes.
 */
export function normalizeStageOrder(stages: DraftStage[]): DraftStage[] {
  const first = stages[0];
  if (first && first.kind === "review-loop") {
    return stages.map((stage, index) => (index === 0 ? { ...stage, kind: "run" as const } : stage));
  }
  return stages;
}

/**
 * The linear-chain invariant the #189 API enforces: no review-loop may precede
 * the first run stage (a review loop reviews a preceding run). For a non-empty
 * plan this reduces to "stage 0 is a run"; an empty plan is trivially valid. The
 * canvas builder guards its reorder/remove/add-review controls with this so it
 * never fires a PATCH the server would 400 (issue #136).
 */
export function reviewLoopChainValid(kinds: readonly PipelineStageKind[]): boolean {
  const firstRun = kinds.indexOf("run");
  const firstReview = kinds.indexOf("review-loop");
  return firstReview === -1 || (firstRun !== -1 && firstRun < firstReview);
}

/** Slugs a role id / kind into a URL-safe stage id, deduped with numeric suffixes. */
export function deriveStageId(kind: PipelineStageKind, roleId: string, taken: Set<string>): string {
  const base =
    (roleId ? roleId.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").toLowerCase() : "") ||
    (kind === "review-loop" ? "review" : "stage");
  let id = base;
  for (let n = 2; taken.has(id); n += 1) id = `${base}-${n}`;
  taken.add(id);
  return id;
}

/** Trims string params and drops the blank ones. Whitespace-only text would be
    rejected by the server's boundedText, so it is normalized to absent here
    (resolving to the registry default), keeping client and API in agreement. */
function sanitizeRoleParams(params: Record<string, string | number>): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [key, value] of Object.entries(params)) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) out[key] = trimmed;
    } else if (value !== undefined && value !== null) {
      out[key] = value;
    }
  }
  return out;
}

/** Folds the builder's draft stages into the ordered, id/next-derived POST body.
    Runtime fields (engine/model/effort) are the operator's only when
    `runtimeOverridden` is set; otherwise they are catalog autofill for display,
    so they are omitted and the server resolves the current role/Builder defaults.
    Emitting them would freeze stale values across registry changes and can pair a
    stale engine with a fresh default model into a 400. */
export function draftStagesToInput(drafts: DraftStage[]): PipelineStageInput[] {
  const taken = new Set<string>();
  const ids = drafts.map((draft) => deriveStageId(draft.kind, draft.roleId, taken));
  return drafts.map((draft, index) => {
    const params = sanitizeRoleParams(draft.roleParams);
    return {
      id: ids[index]!,
      kind: draft.kind,
      ...(draft.roleId
        ? { role: { roleId: draft.roleId as PipelineRoleId, ...(Object.keys(params).length ? { params } : {}) } }
        : {}),
      ...(draft.runtimeOverridden
        ? {
            engine: draft.engine,
            ...(draft.model.trim() ? { model: draft.model.trim() } : {}),
            ...(draft.effort ? { effort: draft.effort } : {}),
          }
        : {}),
      ...(draft.kind === "review-loop" ? {} : { access: draft.access }),
      "prompt": draft.prompt,
      next: ids[index + 1] ?? null,
    };
  });
}

export type PipelineClientResult = {
  pipeline?: Pipeline;
  error?: string;
  /** The draft exists, and a follow-up step after its creation failed. */
  warning?: string;
  code?: PipelineRepoPreflightErrorCode;
  field?: "repoDir";
  path?: string;
  accepted?: boolean;
  queued?: { queuedAt: string; reason: string };
  current?: () => boolean;
};

/** A resolved PR or issue link, and the linked task the draft joins (null: none). */
export type PipelineDraftSource = { source: PipelineLinkSource; taskId: string | null };

export type PipelineLinkClientResult =
  | { ok: true; repoDir: string; source: PipelineLinkSource }
  | { ok: false; code: PipelineLinkRefusalCode | "repository" | "failed"; error: string; params?: Record<string, string | number> };

/** Reads a pasted PR or issue link against the picker's admitted checkout. */
export async function resolvePipelineLinkSource(link: string, repoDir: string, signal?: AbortSignal): Promise<PipelineLinkClientResult> {
  try {
    const response = await fetch("/api/pipelines/source", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ link, repoDir }),
      signal,
    });
    const json = (await response.json().catch(() => null)) as PipelineLinkClientResult | null;
    if (json && typeof json === "object" && "ok" in json && (json.ok ? !!json.source : !!json.code)) return json;
    return { ok: false, code: "failed", error: translate(getLocale(), "pipelineModel.failed", { status: response.status }) };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return { ok: false, code: "failed", error: translate(getLocale(), "common.serverUnavailable") };
  }
}

export type PipelinePreflightClientResult = PipelineRepoPreflight & { error?: string };

export async function preflightPipelineRepository(
  repoDir: string,
  signal?: AbortSignal,
): Promise<PipelinePreflightClientResult> {
  try {
    const response = await fetch("/api/pipelines/preflight", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoDir }),
      signal,
    });
    const json = (await response.json().catch(() => null)) as (PipelineRepoPreflight & { error?: string }) | null;
    if (response.ok && json?.ok) return json;
    if (json && !json.ok && json.code) return { ok: false, code: json.code, path: json.path, ...(json.code === "initialization_refused" && json.error ? { error: json.error } : {}) };
    return { ok: false, code: "missing", path: repoDir, error: translate(getLocale(), "pipelineModel.failed", { status: response.status }) };
  } catch (error) {
    if (error instanceof DOMException && error.name === "AbortError") throw error;
    return { ok: false, code: "missing", path: repoDir, error: translate(getLocale(), "common.serverUnavailable") };
  }
}

export async function createPipeline(req: CreatePipelineRequest, link?: { attachLink: string; kind: "issue" | "pr" }): Promise<PipelineClientResult> {
  const reservation = await preparePipelineCreation();
  if (!reservation) return { error: translate(getLocale(), "pipelineCreation.capacity") };
  const interrupted = (): PipelineClientResult => ({ error: translate(getLocale(),
    reservation.signal.reason?.name === "TimeoutError" ? "pipelineCreation.unavailable" : "pipelineCreation.revoked") });
  let onAbort!: () => void;
  const aborted = new Promise<PipelineClientResult>(resolve => {
    onAbort = () => resolve(interrupted());
    reservation.signal.addEventListener("abort", onAbort, { once: true });
    if (reservation.signal.aborted) onAbort();
  });
  // Bound both headers and body decoding, even if a transport ignores abort.
  // An elapsed response deadline says nothing about the server's outcome.
  const create = async (): Promise<PipelineClientResult> => {
    try {
      if (!reservation.current()) return interrupted();
      const response = await fetch("/api/pipelines", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(req),
        signal: reservation.signal,
      });
      if (!reservation.current()) return interrupted();
      const json = (await response.json().catch(() => null)) as PipelineClientResult | null;
      if (!reservation.current()) return interrupted();
      if (response.ok && json?.pipeline) {
        if (response.status === 202) {
          if (!json.queued || !Number.isFinite(Date.parse(json.queued.queuedAt))) return { error: translate(getLocale(), "pipelineCreation.unavailable") };
          const recovered = await reservation.accept(json.pipeline, json.queued.queuedAt, link);
          if (!reservation.current()) return interrupted();
          return { pipeline: json.pipeline, accepted: true, current: reservation.current,
            ...(!recovered ? { warning: translate(getLocale(), "pipelineCreation.persistence") } : {}) };
        }
        /* The POST echo IS the new record — apply it straight into the client
           cache so the draft's builder appears immediately (issue #221 §3). An
           auto-started pipeline also spawns agents, so only that path still pays
           the full board refetch. */
        applyPipelineSnapshot(json.pipeline, true);
        if (req.autoStart !== false) window.dispatchEvent(new Event(PIPELINES_CHANGED_EVENT));
        return { pipeline: json.pipeline, current: reservation.current };
      }
      return {
        error: json?.error ?? translate(getLocale(), "pipelineModel.failed", { status: response.status }),
        ...(json?.code ? { code: json.code, field: json.field, path: json.path } : {}),
      };
    } catch {
      return { error: translate(getLocale(), "common.serverUnavailable") };
    }
  };
  try { return await Promise.race([aborted, create()]); }
  finally {
    reservation.signal.removeEventListener("abort", onAbort);
    reservation.release();
  }
}

/**
 * Folds a client-side template straight into POST-able stage inputs (issue #196
 * template-first flow). Runtime fields are left to the server (no
 * `runtimeOverridden`), so each role resolves its current registry defaults —
 * the same rule the builder's own submit follows.
 */
export function templateStageInputs(template: PipelineTemplate): PipelineStageInput[] {
  const stages = draftStagesToInput(
    template.stages.map((stage, index) => ({
      key: `tpl-${index}`,
      kind: stage.kind,
      roleId: stage.roleId,
      engine: "claude" as FlowEngine,
      model: "",
      effort: "",
      access: stage.access,
      "prompt": stage.prompt,
      roleParams: {},
    })),
  );
  for (const reviewer of [...stages]) {
    if (reviewer.role?.roleId !== "reviewer") continue;
    const taken = new Set(stages.map(stage => stage.id));
    const fixerId = deriveStageId("run", reviewer.id + "-fix", taken);
    reviewer.onFail = { to: fixerId, maxRounds: DEFAULT_FAIL_EDGE_ROUNDS, onExhausted: "advance" };
    stages.push({ id: fixerId, kind: "run", role: { roleId: "builder" }, access: "read-write", prompt: "{{prev.output}}", next: reviewer.id });
  }
  return stages;
}

/** The default action every fresh draft carries (#353): one implement
    conversation wired to the task, so no empty shell ever reaches the board. */
export function defaultDraftStageInputs(): PipelineStageInput[] {
  return [{ id: "implement", kind: "run", role: { roleId: "builder" }, prompt: "{{task}}", next: null }];
}

/**
 * Creates a draft pipeline from a repository that passed the picker preflight,
 * then POSTs `autoStart:false`. A template carries the full role chain from the
 * first render; without one the draft seeds the default implement conversation
 * (#353 — every pipeline contains at least one default action). The 1-stage
 * floor is enforced at Start.
 */
export async function createDraftPipeline(
  _project: string,
  repoPrefill?: string,
  template?: PipelineTemplate,
  /** Source transcript wired as stage 0's lineage (the node `⇢ pipeline` entry);
      its cwd also wins the repo resolution, like a handoff draft's does. */
  src?: string,
  /** A pasted PR or issue (rank 4 of docs/research/competitors-2026-10.md):
      its title, base, PR delivery and linked task. Still a draft. */
  from?: PipelineDraftSource,
): Promise<PipelineClientResult> {
  const repoDir = (repoPrefill ?? "").trim();
  if (!repoDir) return { error: translate(getLocale(), "common.serverUnavailable") };
  const created = await createPipeline({
    task: translate(getLocale(), "pipelineBuilder.untitledTask"),
    repoDir,
    stages: template ? templateStageInputs(template) : defaultDraftStageInputs(),
    ...(src ? { src } : {}),
    ...(from ? { ...from.source.request, ...(from.taskId ? { taskIds: [from.taskId] } : {}) } : {}),
    autoStart: false,
  }, from?.source.attachLink ? { attachLink: from.source.attachLink, kind: from.source.kind } : undefined);
  if (!created.pipeline || created.accepted || !from?.source.attachLink || created.current?.() === false) return created;
  const failure = await attachDraftLink(created.pipeline.id, from.source, created.current);
  if (created.current?.() === false) return { error: translate(getLocale(), "pipelineCreation.revoked") };
  return failure ? { ...created, warning: failure } : created;
}

/** A new lane names nothing about an issue, so the issue is attached to the
    draft; a failed attach is retried on the same draft. Null: attached. */
export function attachDraftLink(pipelineId: string, source: Pick<PipelineLinkSource, "attachLink" | "kind">, current?: () => boolean): Promise<string | null> {
  if (!source.attachLink) return Promise.resolve(null);
  return patchPipeline(pipelineId, "attach-link", { link: source.attachLink, kind: source.kind }, undefined, current);
}

/**
 * Does a stage already have a live board surface? A run stage is present once
 * its latest attempt's transcript is a placed node. A review-loop is present
 * once EITHER its flow has a placed round deck OR — the pipeline lane (issue
 * #560) — the current round's reviewer transcript is itself a placed node. The
 * pipeline embeds the review stage as the same canonical conversation window as
 * every other stage: the live/latest round's reviewer conversation renders in
 * the stage slot (prior rounds fold to evidence), so `agentPath` is the right
 * probe there too. Without this a running review round showed only its prompt
 * placeholder while the reviewer was already working (Fix #604 symptom).
 */
export function stageHasBoardPresence(
  pipeline: Pipeline,
  stage: PipelineStage,
  placedPaths: ReadonlySet<string>,
  placedFlowIds: ReadonlySet<string>,
): boolean {
  const attempt = latestAttempt(pipeline, stage.id);
  if (!attempt) return false;
  if (Boolean(attempt.agentPath) && placedPaths.has(attempt.agentPath!)) return true;
  if (stage.kind === "review-loop") return Boolean(attempt.flowId && placedFlowIds.has(attempt.flowId));
  return false;
}

export type PipelineStagePresentation = "materialized" | "evidence" | "queued" | "waiting";

const EVIDENCE_ATTEMPT_STATES = new Set(["passed", "failed", "needs_decision", "skipped"]);

export function pipelineStagePresentation(
  pipeline: Pipeline,
  stage: PipelineStage,
  placedPaths: ReadonlySet<string>,
  placedFlowIds: ReadonlySet<string>,
): PipelineStagePresentation {
  if (stageHasBoardPresence(pipeline, stage, placedPaths, placedFlowIds)) return "materialized";
  const attempts = stageAttempts(pipeline, stage.id);
  if (attempts.some((attempt) => EVIDENCE_ATTEMPT_STATES.has(attempt.state))) return "evidence";
  if (pipeline.cursor?.stageId === stage.id && pipelineCursorActive(pipeline)) return "queued";
  return "waiting";
}

/* ── Board projection (#353): one derivation for every truthful surface ──── */

export type PipelineBoardEdge = {
  from: string;
  to: string;
  kind: PipelineEdgeKind;
  /** Fail edges: rounds already traversed / budget, derived from durable
      activation records (never a stored counter). */
  usedRounds?: number;
  maxRounds?: number;
  /** The edge the engine will traverse next (the active cursor stage's pass
      edge) — drives the "which edge runs next" highlight. */
  isNext: boolean;
};

export type PipelineBoardMember = {
  stageId: string;
  /** Materialized attempts of this stage (0 = placeholder-only). */
  attempts: number;
  presentation: PipelineStagePresentation;
};

export type PipelineBoardProjection = {
  id: string;
  /** Header counter — identical to the strip/dock/announcement k/n. */
  position: { k: number; n: number };
  members: PipelineBoardMember[];
  edges: PipelineBoardEdge[];
  /** Total materialized attempts across all stages; the invariant gate asserts
      members' attempt sum equals this. */
  materializedAttempts: number;
  /** Every transcript path this pipeline's group claims (lineage). */
  lineagePaths: Set<string>;
  /** Zero-stage shells stay outside every board surface (#353). */
  onBoard: boolean;
};

/** Rounds a stage's fail edge has already traversed. The engine's own budget
    function, so no displayed n/max can disagree with the routing decision. */
export { failEdgeRoundsUsed as stageFailEdgeRoundsUsed };

/**
 * Is a stage's fail edge frozen evidence (#353)? A fail edge freezes the instant
 * its verdict routes the cursor along it, while the target attempt is still
 * forming, so the edit control mirrors the API's guard by reading the in-flight
 * cursor activation. That keeps the picker disabled the moment the edge freezes,
 * matching the server the edit would reach.
 */
export function stageFailEdgeFrozen(pipeline: Pipeline, stage: PipelineStage): boolean {
  if (pipeline.cursor?.activatedBy?.edge === "fail" && pipeline.cursor.activatedBy.stageId === stage.id) return true;
  return failEdgeRoundsUsed(pipeline, stage) > 0;
}

/** Verdict-keyed edge list of the conversation graph, with the predicted next
    edge marked (the active cursor stage's pass edge). */
export function pipelineBoardEdges(pipeline: Pipeline): PipelineBoardEdge[] {
  const cursorActive = pipelineCursorActive(pipeline);
  const edges: PipelineBoardEdge[] = [];
  for (const stage of pipeline.stages) {
    if (stage.next) {
      edges.push({
        from: stage.id,
        to: stage.next,
        kind: "pass",
        isNext: cursorActive && pipeline.cursor?.stageId === stage.id,
      });
    }
    if (stage.onFail) {
      edges.push({
        from: stage.id,
        to: stage.onFail.to,
        kind: "fail",
        usedRounds: failEdgeRoundsUsed(pipeline, stage),
        maxRounds: failEdgeMaxRounds(pipeline, stage),
        isNext: false,
      });
    }
  }
  return edges;
}

/**
 * The single derivation source for the board's pipeline surfaces (#353, the
 * reopened release gate): header counts, member list, edge list, and claimed
 * lineage all come from here, so the strip header, halo membership, dock, and
 * connector layers cannot disagree with one another.
 */
export function pipelineBoardProjection(
  pipeline: Pipeline,
  flows: readonly Flow[] = [],
  files: readonly FileEntry[] = [],
  placedPaths: ReadonlySet<string> = new Set(),
  placedFlowIds: ReadonlySet<string> = new Set(),
): PipelineBoardProjection {
  const members = pipeline.stages.map((stage) => ({
    stageId: stage.id,
    attempts: stageAttempts(pipeline, stage.id).length,
    presentation: pipelineStagePresentation(pipeline, stage, placedPaths, placedFlowIds),
  }));
  return {
    id: pipeline.id,
    position: pipelineStagePosition(pipeline),
    members,
    edges: pipelineBoardEdges(pipeline),
    materializedAttempts: pipeline.runs.reduce((sum, run) => sum + run.attempts.length, 0),
    lineagePaths: pipelineLineage(pipeline, flows, files).paths,
    onBoard: pipeline.stages.length > 0 && (pipeline.state !== "closed" || Boolean(pipeline.restored)),
  };
}

export function partitionPipelineSurfaces(
  pipelines: readonly Pipeline[],
  memberfulGroupIds: ReadonlySet<string>,
): { memberful: Pipeline[]; shelf: Pipeline[] } {
  const memberful: Pipeline[] = [];
  const shelf: Pipeline[] = [];
  for (const pipeline of pipelines) {
    if (pipeline.state === "closed" && !pipeline.restored) continue;
    if (memberfulGroupIds.has(pipeline.id)) memberful.push(pipeline);
    else shelf.push(pipeline);
  }
  return { memberful, shelf };
}

/** Actions whose side effects reach past the pipeline record (spawned/killed
    agents, closed flows, freed panes) — only these still trigger the full
    /api/files refetch. Draft-shape edits ride the PATCH echo alone. */
const PIPELINE_REFRESH_ACTIONS: ReadonlySet<PipelineAction> = new Set([
  "start",
  "retry-stage",
  "skip-stage",
  "resume",
  "pause",
  "close",
]);

/** Neutral resolution a not-yet-echoed optimistic stage renders with; the PATCH
    echo replaces it (typically within one frame's worth of round-trip). */
const OPTIMISTIC_EFFECTIVE_ROLE: Omit<EffectivePipelineRole, "access"> = {
  roleId: null,
  engine: "claude",
  model: "",
  effort: "",
  promptScaffold: null,
};

/** Clears a dangling pass edge (target gone or self-referential) and a fail edge
    whose target left the plan, matching the safety net the server applies
    (replaceDraftStages). Every intentional edge is preserved, so a local insert
    or removal keeps a custom jump/merge or fail loop as authored (#353). */
function pruneStageEdges(stages: PipelineStage[]): PipelineStage[] {
  const keptIds = new Set(stages.map((stage) => stage.id));
  return stages.map((stage) => ({
    ...stage,
    next: stage.next != null && stage.next !== stage.id && keptIds.has(stage.next) ? stage.next : null,
    onFail: stage.onFail && keptIds.has(stage.onFail.to) ? stage.onFail : null,
  }));
}

/** The pipeline as it will look once `add-stage` persists — applied locally
    before the PATCH so the new placeholder window appears instantly (§3). The
    new stage is spliced into its own seam only (predecessor → new → predecessor's
    old target); every other stage's intentional edge is preserved, mirroring the
    server (#353). */
export function optimisticAddStage(pipeline: Pipeline, input: PipelineStageInput, index: number): Pipeline {
  const stages = [...pipeline.stages];
  const at = Math.max(0, Math.min(index, stages.length));
  const predecessor = at > 0 ? stages[at - 1]! : null;
  const stage: PipelineStage = {
    ...input,
    next: predecessor ? predecessor.next ?? null : stages[at]?.id ?? null,
    effectiveRole: {
      ...OPTIMISTIC_EFFECTIVE_ROLE,
      roleId: input.role?.roleId ?? null,
      ...(input.engine ? { engine: input.engine } : {}),
      access: input.access ?? (input.kind === "review-loop" ? "read-only" : "read-write"),
    },
  };
  if (predecessor) stages[at - 1] = { ...predecessor, next: stage.id };
  stages.splice(at, 0, stage);
  return { ...pipeline, stages: pruneStageEdges(stages) };
}

/** Add review inserts one native reviewer run after an existing stage. */
export function canAddReviewAfter(pipeline: Pick<Pipeline, "stages">, index: number): boolean {
  return Number.isInteger(index) && index >= 0 && index < pipeline.stages.length
    && pipeline.stages.length < MAX_PIPELINE_STAGES;
}

/** Default for a newly added review. The server echo carries any stored selection. */
const ADDED_REVIEW_ROUNDS = DEFAULT_FAIL_EDGE_ROUNDS;

/**
 * The pipeline as it will look once the board's Add review persists (#2187
 * §3.2): the engine stores a `review-loop` it is sent as a read-only reviewer
 * run stage whose `advance` fail edge goes to a fix stage copied from the
 * implementer, the run whose pass edge the seam points at the reviewer, and
 * the fix passes back to the review. Both stages appear in one frame, so the
 * canvas does not redraw twice. A predecessor that cannot fix (not a
 * read-write run) makes the engine store the stage as sent, and so does this.
 */
export function optimisticAddReview(pipeline: Pipeline, input: PipelineStageInput, index: number): Pipeline {
  const single = optimisticAddStage(pipeline, input, index);
  const at = Math.max(0, Math.min(index, pipeline.stages.length));
  const implementer = at > 0 ? pipeline.stages[at - 1]! : null;
  if (!implementer || implementer.kind !== "run" || implementer.effectiveRole.access !== "read-write"
    || pipeline.stages.length + 2 > MAX_PIPELINE_STAGES) return single;
  const taken = new Set(single.stages.map((stage) => stage.id));
  const base = `${input.id}-fix`;
  let fixerId = base;
  for (let n = 2; taken.has(fixerId); n += 1) fixerId = `${base}-${n}`;
  const stages = single.stages.flatMap((stage): PipelineStage[] => {
    if (stage.id !== input.id) return [stage];
    const reviewer: PipelineStage = {
      ...stage,
      kind: "run",
      onFail: { to: fixerId, maxRounds: ADDED_REVIEW_ROUNDS, onExhausted: "advance" },
      effectiveRole: { ...stage.effectiveRole, access: "read-only" },
    };
    const fixer: PipelineStage = {
      id: fixerId, kind: "run", prompt: "{{prev.output}}",
      ...(implementer.role ? { role: implementer.role } : {}),
      ...(implementer.engine !== undefined ? { engine: implementer.engine } : {}),
      ...(implementer.access !== undefined ? { access: implementer.access } : {}),
      next: input.id,
      onFail: null,
      effectiveRole: implementer.effectiveRole,
    };
    return [reviewer, fixer];
  });
  return { ...single, stages };
}

/** The pipeline as it will look once `remove-stage` persists. Predecessors that
    pointed at the removed stage bypass to its pass target (the chain stays
    connected); fail edges to it park. Every other edge is preserved (#353). */
export function optimisticRemoveStage(pipeline: Pipeline, stageId: string): Pipeline {
  const removed = pipeline.stages.find((stage) => stage.id === stageId);
  const bypass = removed?.next && removed.next !== removed.id ? removed.next : null;
  const stages = pipeline.stages
    .filter((stage) => stage.id !== stageId)
    .map((stage) => ({
      ...stage,
      next: stage.next === stageId ? bypass : stage.next,
      onFail: stage.onFail?.to === stageId ? null : stage.onFail,
    }));
  return { ...pipeline, stages: pruneStageEdges(stages) };
}

/** The pipeline as it will look once `reorder-stage` persists (#507 on-canvas
    reorder). Moves the stage to its new chain slot and preserves every stage's
    intentional pass/fail edge by id — matching the server's `replaceDraftStages`,
    which relinks by identity rather than by array position — then prunes any edge
    left dangling or self-referential. A review-loop floated to the entry demotes
    to a run so the moved chain stays startable (mirrors `normalizeStageOrder`);
    the on-canvas control only ever fires a move `reviewLoopChainValid` allows, so
    this is a defensive floor, never the normal path. */
export function optimisticReorderStage(pipeline: Pipeline, stageId: string, toIndex: number): Pipeline {
  const from = pipeline.stages.findIndex((stage) => stage.id === stageId);
  if (from < 0) return pipeline;
  const stages = [...pipeline.stages];
  const [moved] = stages.splice(from, 1);
  const at = Math.max(0, Math.min(toIndex, stages.length));
  stages.splice(at, 0, moved!);
  const entry = stages[0];
  const normalized = entry && entry.kind === "review-loop"
    ? stages.map((stage, index) => (index === 0 ? { ...stage, kind: "run" as const } : stage))
    : stages;
  return { ...pipeline, stages: pruneStageEdges(normalized) };
}

/** The pipeline as it will look once `set-edge` persists (#353). */
export function optimisticSetEdge(
  pipeline: Pipeline,
  stageId: string,
  edge: PipelineEdgeKind,
  to: string | null,
  maxRounds?: number,
  onExhausted?: PipelineFailEdgeExhaustion,
): Pipeline {
  return {
    ...pipeline,
    stages: pipeline.stages.map((stage) => {
      if (stage.id !== stageId) return stage;
      if (edge === "pass") return { ...stage, next: to };
      return { ...stage, onFail: to === null ? null : { to, maxRounds: maxRounds ?? DEFAULT_FAIL_EDGE_ROUNDS, ...(onExhausted ? { onExhausted } : {}) } };
    }),
  };
}

/** Issues a `set-edge` PATCH with the optimistic echo applied (#353). */
export async function setPipelineEdge(
  pipeline: Pipeline,
  stageId: string,
  edge: PipelineEdgeKind,
  to: string | null,
  maxRounds?: number,
  onExhausted?: PipelineFailEdgeExhaustion,
): Promise<string | null> {
  return patchPipeline(
    pipeline.id,
    "set-edge",
    { stageId, edge, to, ...(maxRounds !== undefined ? { maxRounds } : {}), ...(onExhausted !== undefined ? { onExhausted } : {}) },
    optimisticSetEdge(pipeline, stageId, edge, to, maxRounds, onExhausted),
  );
}

export async function patchPipeline(
  id: string,
  action: PipelineAction,
  extra?: Omit<PatchPipelineRequest, "action">,
  /** Locally predicted post-PATCH pipeline: applied to the client cache BEFORE
      the request so the mutation is perceived instantly, confirmed by the echo,
      rolled back on failure (issue #221 §3). */
  optimistic?: Pipeline,
  current: () => boolean = () => true,
): Promise<string | null> {
  if (!current()) return translate(getLocale(), "pipelineCreation.revoked");
  if (optimistic) applyPipelineSnapshot(optimistic, false);
  try {
    const response = await fetch(`/api/pipelines/${encodeURIComponent(id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action, ...extra }),
    });
    const json = (await response.json().catch(() => null)) as { pipeline?: Pipeline; error?: string } | null;
    if (!current()) return translate(getLocale(), "pipelineCreation.revoked");
    if (response.ok) {
      /* The PATCH echo is the authoritative post-mutation record: applying it
         updates every mounted board surface without a scan refetch. */
      if (json?.pipeline) applyPipelineSnapshot(json.pipeline, true);
      else if (optimistic) revertPipelineSnapshot(id);
      if (PIPELINE_REFRESH_ACTIONS.has(action)) window.dispatchEvent(new Event(PIPELINES_CHANGED_EVENT));
      return null;
    }
    if (optimistic) revertPipelineSnapshot(id);
    return json?.error ?? translate(getLocale(), "pipelineModel.failed", { status: response.status });
  } catch {
    if (optimistic) revertPipelineSnapshot(id);
    return translate(getLocale(), "common.serverUnavailable");
  }
}
