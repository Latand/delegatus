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
