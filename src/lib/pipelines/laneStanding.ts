import { parseCpuQueueDetail } from "@/lib/runtime/cpuQueueText";
import { latestAttempt, type StageChipState } from "./stageChip";
import type { Pipeline } from "./types";

/* What an open lane does when no agent works in it: it is held, its finished
   stage's result is being committed and published, or its next step waits for
   a CPU slot. Pure reads of the record, shared by every card surface. */

const LIVE_STAGE: ReadonlySet<StageChipState> = new Set(["running", "reviewing", "committing"]);

/** A paused lane keeps its cursor and its attempt as they were, so its live
    stage must be read as held, not as working. */
export function stageHeld(pipeline: Pick<Pipeline, "state">, state: StageChipState): boolean {
  return pipeline.state === "paused" && LIVE_STAGE.has(state);
}

/** The lane's wait for a CPU slot. A pause outranks it: a publication already
    under way writes its queue over the detail of a lane paused meanwhile. */
export function laneCpuWait(pipeline: Pick<Pipeline, "state" | "stateDetail">): ReturnType<typeof parseCpuQueueDetail> {
  return pipeline.state === "paused" ? null : parseCpuQueueDetail(pipeline.stateDetail);
}

export interface LaneWait {
  reason: "publishing" | "cpu-queue";
  /** When the stage's work ended, where the record says so. */
  since: string | null;
}

/** What a running lane waits on after its agent finished, or null while a
    stage works. The attempt stays under a `committing` cursor from its verdict
    until its commit is published. */
export function laneWait(pipeline: Pipeline): LaneWait | null {
  if (pipeline.state !== "running") return null;
  if (laneCpuWait(pipeline)) return { reason: "cpu-queue", since: null };
  if (pipeline.cursor?.state !== "committing") return null;
  const attempt = latestAttempt(pipeline, pipeline.cursor.stageId);
  if (attempt?.state !== "committing" && attempt?.state !== "passed") return null;
  return { reason: "publishing", since: attempt.completedAt ?? null };
}

/** One wait for a card with several lanes: a publication moves by itself, so it is named before a queue. */
export function lanesWait(pipelines: readonly Pipeline[]): LaneWait | null {
  const waits = pipelines.flatMap((pipeline) => laneWait(pipeline) ?? []);
  return waits.find((wait) => wait.reason === "publishing") ?? waits[0] ?? null;
}

/** The fields of a lane that a card's status and step are drawn from. An open
    page compares a digest of them to learn that a lane moved. */
export function laneStandingRow(pipeline: Pipeline): unknown[] {
  const attempt = pipeline.cursor ? latestAttempt(pipeline, pipeline.cursor.stageId) : null;
  return [pipeline.id, pipeline.state, pipeline.stateDetail, pipeline.hiddenAt ?? null, pipeline.cursor?.stageId ?? null, pipeline.cursor?.state ?? null,
    attempt?.n ?? null, attempt?.state ?? null, pipeline.merge?.state ?? null];
}
