import type { FileEntry } from "@/lib/types";
import type { Pipeline, PipelineEdgeKind, PipelineStage, PipelineStageAttempt } from "@/lib/pipelines/types";
import { latestAttempt, stageFailEdgeRoundsUsed, stagePromptExtra, type StageChipState } from "@/components/pipelines/pipelineModel";
import { failEdgeMaxRounds, terminalReviewBudgetSpent, terminalReviewPark } from "@/lib/pipelines/failEdgeBudget";

import { graphOrder, operationalAttempts, type StageView } from "./pipelineGraph";

/**
 * The Stages sheet's pure half (#1695 K5b): which stage the sheet opens on,
 * which stages are finished, what each pane says about its stage, and which
 * pipeline actions the engine would accept right now. It reads the same record
 * and the same attempt rule the card graph does: a stage's attempts are its own
 * (`operationalAttempts`), never lineage-adopted helpers.
 */

const LIVE_STATES: ReadonlySet<StageChipState> = new Set(["running", "reviewing", "committing", "needs_decision"]);

export function pipelineEnded(pipeline: Pick<Pipeline, "state">): boolean {
  return pipeline.state === "completed" || pipeline.state === "closed";
}

/** The stage the sheet opens on: the one running or waiting on a decision, else
    the last one that started, else the first. */
export function currentStageId(pipeline: Pipeline, views: ReadonlyMap<string, StageView>): string | null {
  const order = graphOrder(pipeline);
  const live = order.find((stage) => LIVE_STATES.has(views.get(stage.id)?.state ?? "pending"));
  if (live) return live.id;
  const started = [...order].reverse().find((stage) => latestAttempt(pipeline, stage.id));
  return (started ?? order[0])?.id ?? null;
}

/** Stages "Collapse finished" folds: passed or skipped, or waiting again after passing. */
export function finishedStageIds(pipeline: Pipeline, views: ReadonlyMap<string, StageView>): string[] {
  return pipeline.stages.filter((stage) => {
    const view = views.get(stage.id);
    return view && (view.state === "passed" || view.state === "skipped" || (view.again && view.previous === "passed"));
  }).map((stage) => stage.id);
}

/** The attempt a pane shows: the one the operator picked, else the stage's latest own attempt. */
export function shownAttempt(pipeline: Pipeline, stageId: string, chosen: number | null): PipelineStageAttempt | null {
  const own = operationalAttempts(pipeline, stageId);
  return (chosen !== null ? own.find((attempt) => attempt.n === chosen) : undefined) ?? own.at(-1) ?? null;
}

export interface PaneFacts {
  /** The stage and edge that activated the shown attempt. */
  startedBy: { stageId: string; edge: PipelineEdgeKind } | null;
  /** For a stage with no attempt: the stage whose pass starts it. */
  runsAfter: string | null;
  /** For the latest attempt of a stage an upstream stage ran again after: what it last was. */
  nextAttempt: StageChipState | null;
  /** The stage's fail edge and the engine's spent budget. */
  onFail: { to: string; fired: number; max: number } | null;
}

export function paneFacts(pipeline: Pipeline, stage: PipelineStage, shown: PipelineStageAttempt | null, view: StageView | undefined): PaneFacts {
  const latest = latestAttempt(pipeline, stage.id);
  return {
    startedBy: shown?.activatedBy ? { stageId: shown.activatedBy.stageId, edge: shown.activatedBy.edge } : null,
    runsAfter: shown ? null : pipeline.stages.find((candidate) => candidate.next === stage.id)?.id ?? null,
    nextAttempt: view?.again && shown === latest ? view.previous : null,
    onFail: stage.onFail ? { to: stage.onFail.to, fired: stageFailEdgeRoundsUsed(pipeline, stage), max: failEdgeMaxRounds(pipeline, stage) } : null,
  };
}

/** What a waiting stage's first message will follow: the stage whose pass
    starts it, the stage after it, and where a failure sends the run. */
export function draftFacts(pipeline: Pipeline, stage: PipelineStage): { after: string | null; then: string | null; onFail: { to: string; max: number } | null } {
  return {
    after: pipeline.stages.find((candidate) => candidate.next === stage.id)?.id ?? null,
    then: stage.next,
    onFail: stage.onFail ? { to: stage.onFail.to, max: stage.onFail.maxRounds } : null,
  };
}

/** The stage's position in the record, which `buildStagePrompt` uses for its default wiring. */
export function stageWiringIndex(pipeline: Pipeline, stageId: string): number {
  return Math.max(0, pipeline.stages.findIndex((stage) => stage.id === stageId));
}

/** A stage the operator can still edit: it has never started (the engine's "already started" rule). */
export function stageNotStarted(pipeline: Pipeline, stageId: string): boolean {
  return (pipeline.runs.find((run) => run.stageId === stageId)?.attempts.length ?? 0) === 0;
}

/** A stage whose first message can still be opened and edited: no attempt yet, on a pipeline still going. */
export function stageDraftable(pipeline: Pipeline, stageId: string): boolean {
  return !pipelineEnded(pipeline) && stageNotStarted(pipeline, stageId);
}

/** An attempt the engine recorded and never launched: no start, no launch, no conversation. */
export function neverLaunched(attempt: PipelineStageAttempt): boolean {
  return !attempt.startedAt && !attempt.launchId && !attempt.conversationId && !attempt.agentPath;
}

/**
 * What became of an operator's edit of a stage's first message, judged from
 * the stage as a record shows it. An attempt freezes the stage's prompt (the
 * engine refuses `override-stage` from then on), so a stage that has one
 * holds exactly the words its first turn got:
 *   - `waiting`: no attempt, the pipeline still going; the edit stands.
 *   - `untouched`: the edit's words are the ones it began from; nothing to deliver.
 *   - `included`: the stage holds the edit's words.
 *   - `ended-before-start`: the pipeline ended before the stage ever launched.
 *   - `undelivered`: the stage started with other words.
 *   - `unread`: the row carries no prompt (`omitted`), so only the full lane tells.
 */
export type DraftOutcome = "waiting" | "untouched" | "included" | "ended-before-start" | "undelivered" | "unread";

export function draftOutcome(pipeline: Pipeline, stageId: string, draft: { text: string; base: string }): DraftOutcome {
  const stage = pipeline.stages.find((entry) => entry.id === stageId);
  const attempts = pipeline.runs.find((run) => run.stageId === stageId)?.attempts ?? [];
  const text = stagePromptExtra(draft.text);
  if (text === stagePromptExtra(draft.base)) return attempts.length || pipelineEnded(pipeline) ? "untouched" : "waiting";
  if (!attempts.length) return pipelineEnded(pipeline) ? "ended-before-start" : "waiting";
  if (pipeline.omitted) return "unread";
  if (stage && stagePromptExtra(stage.prompt) === text) return "included";
  if (pipelineEnded(pipeline) && attempts.every(neverLaunched)) return "ended-before-start";
  return "undelivered";
}

/** A stop from a menu targets only the running attempt that menu showed. */
export function runningPauseTarget(pipeline: Pipeline) {
  const stageId = pipeline.cursor?.stageId;
  if (!stageId || pipeline.state !== "running" || pipeline.cursor?.state !== "running"
    || !pipeline.stages.some(stage => stage.id === stageId && stage.kind === "run")) return null;
  const attempt = latestAttempt(pipeline, stageId);
  return attempt?.state === "running" && !attempt.suspension && (!attempt.cloud || attempt.cloud.fallback)
    ? { expectedStageId: stageId, expectedAttempt: attempt.n } : null;
}

export type PipelineActionKind = "pause" | "resume" | "retry-stage" | "skip-stage" | "close" | "continue-review" | "accept-head" | "retry-merge" | "dismiss";

export interface PipelineActionOption {
  action: PipelineActionKind;
  /** Why the engine would refuse it now, or null when it would accept it. */
  refusal: "draft" | "ended" | "no-decision" | "no-review" | "budget-fixed" | "other-stage" | "no-merge" | null;
  /** The stage retry and skip act on: the one the pipeline waits on. */
  stageId: string | null;
  /** The `n` of that stage's latest own attempt, which retry and skip expect; `0` when it has none yet. */
  attempt: number | null;
}

/**
 * The actions the pipeline menu offers, each with the refusal the engine's
 * own preconditions would give (`patchPipeline`): a draft is only started or
 * edited elsewhere, an ended pipeline takes nothing, pause and resume swap,
 * retry and skip apply to the stage a `needs_decision` pipeline waits on, and
 * taking the head as it is (`accept-head`, #2187) applies to `needs_review` and legacy terminal review parks.
 * New continuation grants are refused by the fixed budget rule.
 */
export function pipelineActionOptions(pipeline: Pipeline): PipelineActionOption[] {
  const ended = pipelineEnded(pipeline);
  const draft = pipeline.state === "draft";
  const general = draft ? "draft" : ended ? "ended" : null;
  const decisionStage = pipeline.state === "needs_decision" ? pipeline.cursor?.stageId ?? null : null;
  const attempt = decisionStage ? latestAttempt(pipeline, decisionStage)?.n ?? 0 : null;
  const decisionAttempt = decisionStage ? latestAttempt(pipeline, decisionStage) : null;
  return [
    pipeline.state === "paused"
      ? { action: "resume", refusal: null, stageId: null, attempt: null }
      : { action: "pause", refusal: general, stageId: null, attempt: null },
    { action: "retry-stage", refusal: general ?? (terminalReviewBudgetSpent(decisionAttempt, true) ? "no-decision" : decisionStage ? null : "no-decision"), stageId: decisionStage, attempt },
    { action: "skip-stage", refusal: general ?? (terminalReviewBudgetSpent(decisionAttempt) ? "no-decision" : decisionStage ? null : "no-decision"), stageId: decisionStage, attempt },
    { action: "close", refusal: general, stageId: null, attempt: null },
    { action: "continue-review", refusal: general ?? "budget-fixed", stageId: null, attempt: null },
    { action: "accept-head", refusal: general ?? (pipeline.state === "needs_review" || terminalReviewPark(pipeline) ? null : "no-review"), stageId: null, attempt: null },
    /* A completed lane's stopped merge (#2187 §4.6): tried again, or left
       with its PR open, which is a dismissal of the need. */
    { action: "retry-merge", refusal: pipeline.state === "completed" && (pipeline.merge?.state === "blocked" || pipeline.merge?.state === "cancelled") ? null : "no-merge", stageId: null, attempt: null },
    { action: "dismiss", refusal: draft ? "draft" : pipeline.state === "closed" ? "ended" : null, stageId: null, attempt: null },
  ];
}

/**
 * Whether a pipeline read shows the state an action leads to, for an action
 * whose answer never arrived. It says what the pipeline is now, never that
 * this page's request did it: another client may have acted, and a request
 * still on its way may act later.
 */
export function actionObserved(action: PipelineActionKind, stageId: string | null, now: Pipeline): boolean {
  if (action === "pause") return now.state === "paused";
  if (action === "resume") return now.state !== "paused" && !pipelineEnded(now);
  if (action === "close") return now.state === "closed";
  if (action === "continue-review") return now.state !== "needs_review" && now.state !== "needs_decision";
  if (action === "accept-head") return now.state !== "needs_review" && !terminalReviewPark(now);
  if (action === "retry-merge") return now.merge !== undefined && now.merge.state !== "blocked" && now.merge.state !== "cancelled";
  if (action === "dismiss") return Boolean(now.dismissedAt);
  return now.state !== "needs_decision" || now.cursor?.stageId !== stageId;
}

/** A failed receipt alone cannot authorize retry of a closed or superseded stage. */
export function launchRetryEligible(file: FileEntry, owner?: { pipeline: Pipeline; stage: PipelineStage } | null): boolean {
  if (!owner) return !file.durableLineage?.memberships.some((item) => item.kind === "pipeline");
  const option = pipelineActionOptions(owner.pipeline).find((item) => item.action === "retry-stage");
  return option?.refusal === null && option.stageId === owner.stage.id
    && latestAttempt(owner.pipeline, owner.stage.id)?.launchId === file.spawn?.launchId;
}
