import { laneNeedKind } from "@/lib/attention/routeTypes";
import type { Pipeline } from "@/lib/pipelines/types";

import { cardState, laneState } from "../kanban/cardState";
import type { KanbanCard } from "../kanban/kanbanModel";
import { pipelineHiddenFromBoard } from "../mobile/mobileBoardModel";

/*
 * The Overview's one door to the state a project's board draws. A lane and a
 * card are read by `laneState` and `cardState` (`../kanban/cardState.ts`), the
 * functions behind the card's own state line; nothing here decides a state.
 */

/** Who moves a stopped lane on: its orchestrator, the operator on the lane's own form, or nobody yet. */
export type StopHolder = "seat" | "you" | "nobody";

/** Where a stopped lane stands, or null when it did not stop, or someone cleared it, or an automatic retry holds it. */
export function laneStopNow(pipeline: Pipeline): { holder: StopHolder; sinceMs: number | null } | null {
  if (!laneNeedKind(pipeline) || pipelineHiddenFromBoard(pipeline)) return null;
  const state = laneState(pipeline);
  if (state.cleared) return null;
  if (state.owner === "seat") return { holder: "seat", sinceMs: state.sinceMs };
  /* A stop that became a form is that form, which counts as one. */
  if (state.owner === "you") return state.answer === "question" ? { holder: "you", sinceMs: state.sinceMs } : null;
  return state.owner === "waiting" && !state.route ? { holder: "nobody", sinceMs: state.sinceMs } : null;
}

/** Whether work moves on a card now: an agent works on it, or a lane of it runs between two agents. */
export function cardInProgress(card: KanbanCard, now: number): boolean {
  if (card.working > 0) return true;
  if (!card.pipelines.length) return false;
  return Boolean(cardState(card, now)?.lanes.some((lane) => lane.owner === "working"));
}

/** Whether the lane stands at a stage whose agent has not begun: that stage starts next. A stage that began and rests, a commit or a merge is none. */
export function stageStartsNext(pipeline: Pipeline): boolean {
  return pipeline.state === "running" && (pipeline.cursor?.state === "pending" || pipeline.cursor?.state === "spawning");
}
