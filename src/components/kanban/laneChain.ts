import { laneAnswerDelivery } from "@/components/pipelines/laneQuestion";
import { cardChain, chainSteps, currentChipIndex, laneMergeWord, pipelineEnded } from "@/components/pipelines/pipelineBlockModel";
import { laneCpuWait, laneWait } from "@/lib/pipelines/laneStanding";
import { currentProviderWait, latestAttempt } from "@/lib/pipelines/stageChip";
import type { Pipeline } from "@/lib/pipelines/types";

import type { KanbanPipeline, KanbanStageChip } from "./pipelineSummary";

/*
 * The places of a lane's chain (docs/design/board-rewrite/README.md): its
 * stages in order, and one more place wherever the lane stands with no agent
 * at work, so no stage beside it reads as working. Pure; the desktop card and
 * the phone draw the same places.
 */

/** Where a lane stands when it stands on no stage. */
export type ChainHalt =
  | "not-started" | "preparing" | "paused" | "publishing" | "cpu-queue" | "limit" | "starting"
  /** After the last stage, on the pull request. */
  | "checks" | "merge";

/** How a stage behind the lane ended. */
export type PlaceEnd = "passed" | "failed" | "skipped";

export interface ChainPlace {
  key: string;
  at: "past" | "here" | "ahead";
  /** The stage, or null at a halt. */
  chip: KanbanStageChip | null;
  halt: ChainHalt | null;
  /** Set on a place behind the lane. */
  end: PlaceEnd | null;
}

interface Standing { halt: ChainHalt; side: "before" | "after" | "end" }

/** The cursor stage's agent has finished: what the lane does now comes after it. */
function stageFinished(pipeline: Pipeline): boolean {
  if (pipeline.cursor?.state !== "committing") return false;
  const attempt = latestAttempt(pipeline, pipeline.cursor.stageId);
  return Boolean(attempt?.completedAt) || attempt?.state === "committing" || attempt?.state === "passed";
}

function standing(pipeline: Pipeline): Standing | null {
  const side = stageFinished(pipeline) ? "after" : "before";
  if (pipeline.state === "draft") return { halt: "not-started", side: "before" };
  if (pipeline.state === "paused") return { halt: "paused", side };
  if (pipeline.state === "provisioning") return { halt: "preparing", side: "before" };
  if (laneCpuWait(pipeline)) return { halt: "cpu-queue", side };
  if (laneWait(pipeline)) return { halt: "publishing", side: "after" };
  if (pipeline.state === "running" && currentProviderWait(pipeline)) return { halt: "limit", side: "before" };
  if (pipeline.state === "running" && laneAnswerDelivery(pipeline)?.state === "waiting") return { halt: "starting", side: "before" };
  const merge = laneMergeWord(pipeline);
  if (merge === "waiting") return { halt: "checks", side: "end" };
  if (merge === "updating" || merge === "merging" || merge === "stopped") return { halt: "merge", side: "end" };
  return null;
}

const endOf = (chip: KanbanStageChip): PlaceEnd =>
  chip.state === "failed" || chip.state === "needs_decision" ? "failed" : chip.state === "skipped" ? "skipped" : "passed";

export function laneChain(summary: KanbanPipeline): ChainPlace[] {
  const { pipeline } = summary;
  const row = chainSteps(cardChain(summary), pipeline).sort((a, b) => a.order - b.order).map((step) => step.chip);
  if (!row.length) return [];
  const halt = standing(pipeline);
  const stage = (chip: KanbanStageChip, at: ChainPlace["at"]): ChainPlace => ({ key: chip.stage.id, at, chip, halt: null, end: at === "past" ? endOf(chip) : null });
  if (pipelineEnded(pipeline)) {
    /* A closed lane may end short of its last stage: what never ran is not behind it. */
    const places = row.map((chip) => stage(chip, chip.state === "pending" ? "ahead" : "past"));
    return halt ? [...places, { key: `halt:${halt.halt}`, at: "here", chip: null, halt: halt.halt, end: null }] : places;
  }
  const onCursor = row.findIndex((chip) => chip.stage.id === pipeline.cursor?.stageId);
  const current = pipeline.state === "draft" ? 0 : onCursor >= 0 ? onCursor : currentChipIndex(row);
  if (!halt) return row.map((chip, index) => stage(chip, index < current ? "past" : index === current ? "here" : "ahead"));
  const split = halt.side === "after" ? current + 1 : current;
  return [
    ...row.slice(0, split).map((chip) => stage(chip, "past")),
    { key: `halt:${halt.halt}`, at: "here", chip: null, halt: halt.halt, end: null },
    ...row.slice(split).map((chip) => stage(chip, "ahead")),
  ];
}

/** The attempt a fail edge of this one activated: where its work went back to. */
export function sentBackTo(pipeline: Pipeline, stageId: string, n: number): string | null {
  const edge = pipeline.cursor?.activatedBy;
  if (edge?.edge === "fail" && edge.stageId === stageId && edge.attempt === n) return pipeline.cursor!.stageId;
  for (const run of pipeline.runs) {
    if (run.attempts.some((attempt) => !attempt.historical && attempt.activatedBy?.edge === "fail" && attempt.activatedBy.stageId === stageId && attempt.activatedBy.attempt === n)) return run.stageId;
  }
  return null;
}

/** Count only the pass path. A repair can put the cursor past its
    reviewer even though the review still has to run again. */
export function laneStageProgress(summary: KanbanPipeline): { passed: number; total: number } {
  const { pipeline } = summary;
  const way = laneChain(summary).filter(place => place.chip && !place.chip.branch);
  let passed = 0;
  for (const { chip, end } of way) {
    if (!chip || (end !== "passed" && end !== "skipped") || chip.state === "pending") continue;
    const last = summary.views.get(chip.stage.id)?.attempt;
    if (last && chip.stage.onFail && sentBackTo(pipeline, chip.stage.id, last.n)) continue;
    passed++;
  }
  if (pipeline.state === "closed" && passed !== way.length) return { passed: 0, total: 0 };
  return { passed, total: way.length };
}

export function taskStageProgress(lanes: readonly KanbanPipeline[]): { passed: number; total: number } {
  let passed = 0, total = 0;
  for (const lane of lanes) {
    const compact = lane.pipeline.omitted?.texts ? lane.pipeline.stageProgress : undefined;
    const count = compact ?? laneStageProgress(lane);
    passed += count.passed;
    total += count.total;
  }
  return { passed, total };
}
