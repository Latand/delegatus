import type { Pipeline } from "./types";

/**
 * The latest instant the engine stamped on a lane as it moved: a round
 * starting or ending, a launch waiting on its controller, a verdict re-read.
 * None of them changes while a lane sits parked on one decision.
 *
 * One definition for every "hidden until something newer" rule: the phone's
 * dismissed-lane predicate (#1671) and the kanban group hide (#1695) read the
 * same stamps, so the two can never disagree about whether a lane moved.
 * Pure and client-safe.
 */
export function laneMovedAt(pipeline: Pipeline): number {
  let latest = Number.NEGATIVE_INFINITY;
  for (const run of pipeline.runs) {
    for (const attempt of run.attempts) {
      const stamps = [attempt.startedAt, attempt.completedAt, attempt.controllerWait?.startedAt, attempt.verdictRecovery?.startedAt, attempt.verdictRecovery?.lastCheckedAt];
      for (const stamp of stamps) {
        const at = stamp ? Date.parse(stamp) : Number.NaN;
        if (at > latest) latest = at;
      }
    }
  }
  return latest;
}

/** How long a lane stands stopped before the seat is told about it again, and
    before board maintenance triages it. */
export const LANE_STUCK_AFTER_MS = 6 * 60 * 60_000;

/** A lane that stands stopped: parked on a decision, left with an unreviewed
    head, or paused, and not closed. */
export function isStoppedLane(pipeline: Pick<Pipeline, "state" | "closedAt" | "hiddenAt">): boolean {
  return !pipeline.closedAt && !pipeline.hiddenAt
    && (pipeline.state === "needs_decision" || pipeline.state === "needs_review" || pipeline.state === "paused");
}

/**
 * Since when a stopped lane has stood, or null when it stands on nothing. One
 * definition for the seat tick, board maintenance, the Gantt and «Needs you».
 *
 * A park is dated by the lane's last recorded movement (`laneMovedAt`), else by
 * its creation, which is what a lane that never ran a stage has. A pause begins
 * at `pausedAt`, and a lane paused while already parked has stood since it
 * parked. Nothing but the record's own stamps is read, so a lane parked without
 * a new one counts from its last.
 */
export function laneStoppedSinceMs(pipeline: Pipeline): number | null {
  if (!isStoppedLane(pipeline)) return null;
  const parse = (stamp: string | null | undefined) => {
    const at = Date.parse(stamp ?? "");
    return Number.isFinite(at) ? at : null;
  };
  const moved = laneMovedAt(pipeline);
  const lastMovement = Number.isFinite(moved) ? moved : parse(pipeline.createdAt);
  if (pipeline.state !== "paused") return lastMovement;
  const paused = parse(pipeline.pausedAt);
  if (paused === null) return lastMovement;
  const parked = pipeline.pausedState === "needs_decision" || pipeline.pausedState === "needs_review";
  return parked && lastMovement !== null ? Math.min(lastMovement, paused) : paused;
}

/**
 * The movement a surface drew a lane at, as it travels with a dismissal:
 * `laneMovedAt`, or null for a lane that never ran a round.
 */
export function drawnLaneMovement(pipeline: Pipeline): number | null {
  const moved = laneMovedAt(pipeline);
  return Number.isFinite(moved) ? moved : null;
}

/**
 * Whether the lane moved after a surface drew it at `drawn`
 * (docs/design/needs-attention.md §5): a dismissal from that surface would
 * clear a decision nobody saw. A caller that did not say what it drew (an
 * agent) clears the lane as it stands, so `undefined` never counts as moved.
 */
export function laneMovedSince(pipeline: Pipeline, drawn: number | null | undefined): boolean {
  return drawn !== undefined && laneMovedAt(pipeline) > (drawn ?? Number.NEGATIVE_INFINITY);
}

/** A finished head can inherit a dismissal from an earlier decision. The
 * dismissal only covers the finished work once that round has settled. */
export function finishedLaneWorkDismissed(pipeline: Pipeline): boolean {
  if (!pipeline.dismissedAt) return false;
  const dismissed = Date.parse(pipeline.dismissedAt);
  const finished = Date.parse(pipeline.closedAt ?? "");
  return laneMovedAt(pipeline) <= dismissed && (!Number.isFinite(finished) || finished <= dismissed);
}

/** Whether Hide still covers the decision the lane currently waits on.
 * A later round makes the old dismissal historical. Shared by UI and MCP. */
export function pipelineHiddenFromBoard(pipeline: Pipeline): boolean {
  if (!pipeline.dismissedAt) return false;
  const dismissed = Date.parse(pipeline.dismissedAt);
  if (pipeline.state === "completed" && pipeline.merge?.state === "blocked") {
    return dismissed >= Date.parse(pipeline.merge.blockedAt ?? pipeline.merge.updatedAt);
  }
  if (pipeline.state !== "needs_decision" && pipeline.state !== "needs_review") return false;
  return laneMovedAt(pipeline) <= dismissed;
}

/** What a lane's dismissal records, or null while nobody dismissed it. */
export type LaneDismissalMark = { dismissedAt: string; dismissedBy: NonNullable<Pipeline["dismissedBy"]> | null; dismissedNote: string | null };
export const laneDismissalMark = (pipeline: Pick<Pipeline, "dismissedAt" | "dismissedBy" | "dismissedNote">): LaneDismissalMark | null => pipeline.dismissedAt
  ? { dismissedAt: pipeline.dismissedAt, dismissedBy: pipeline.dismissedBy ?? null, dismissedNote: pipeline.dismissedNote ?? null } : null;
