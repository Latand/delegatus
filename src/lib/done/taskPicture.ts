import type { Pipeline, PipelineEdgeActivation } from "@/lib/pipelines/types";
import type { RenderedFrame } from "@/lib/pipelines/verdict";
import { pipelineFinished } from "./candidates";
import type { DoneFrame, DoneItemV1 } from "./types";

export type StagePicture = {
  pipelineId: string; stageId: string; attempt: number; at: string; frame: RenderedFrame;
};

/** A return is effective as soon as the cursor moves. Its provenance then
    survives on the repair attempt, even after the cursor moves on again. */
export function lanePicture(lane: Pipeline): StagePicture | null {
  const returns = new Set<string>();
  const remember = (edge?: PipelineEdgeActivation | null) => {
    if (edge?.edge === "fail") returns.add(`${edge.stageId}:${edge.attempt}`);
  };
  remember(lane.cursor?.activatedBy);
  for (const run of lane.runs) for (const attempt of run.attempts) {
    if (!attempt.historical) remember(attempt.activatedBy);
  }
  let cutoff = -Infinity;
  let newest = -Infinity;
  let picture: StagePicture | null = null;
  for (const { stageId, attempts } of lane.runs) for (const attempt of attempts) {
    if (attempt.historical) continue;
    const at = attempt.completedAt;
    if (returns.has(`${stageId}:${attempt.n}`)) {
      if (!at || !Number.isFinite(Date.parse(at))) return null;
      cutoff = Math.max(cutoff, Date.parse(at));
    }
    const frame = attempt.verdict?.frames?.[0];
    if (!frame || !at || attempt.state !== "passed" || attempt.verdict?.status !== "pass") continue;
    if (Date.parse(at) > newest) {
      newest = Date.parse(at);
      picture = { pipelineId: lane.id, stageId, attempt: attempt.n, at, frame };
    }
  }
  return newest > cutoff ? picture : null;
}

export function settlePicture(lane: Pipeline): void {
  const picture = lanePicture(lane);
  if (picture) lane.picture = picture;
  else delete lane.picture;
}

/** The compact board and the full lane use the same choice. A summary
    intentionally omits the verdict's frames. */
export function taskPicture(lanes: readonly Pipeline[]): StagePicture | null {
  let selected: StagePicture | null = null;
  for (const lane of lanes) {
    const next = lane.omitted?.texts ? lane.picture : lanePicture(lane);
    if (next && (!selected || Date.parse(next.at) > Date.parse(selected.at)
      || (next.at === selected.at && next.pipelineId < selected.pipelineId))) selected = next;
  }
  return selected;
}

/** Only thumbnails already retained by the finished-work projector qualify.
    Never re-index an album or load an archived conversation on a board read. */
export function finishedPicture(taskId: string, projects: readonly string[], lanes: readonly Pipeline[], rows: readonly DoneItemV1[]): DoneFrame | null {
  const eligible = new Set(lanes.filter(pipelineFinished).map(lane => lane.id));
  let selected: DoneItemV1 | undefined;
  for (const row of rows) {
    if (!row.project || !projects.includes(row.project) || !row.refs.taskIds?.includes(taskId)
      || !row.refs.pipelineId || !eligible.has(row.refs.pipelineId) || !row.frame || row.frame.unavailable) continue;
    if (!selected || Date.parse(row.at) > Date.parse(selected.at)) selected = row;
  }
  return selected?.frame ?? null;
}
