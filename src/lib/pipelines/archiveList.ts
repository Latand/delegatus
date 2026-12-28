import { firstLine } from "@/lib/done/title";
import { redactBounded } from "@/lib/monitor/redact";
import { pipelineCompletedUnreviewed } from "./failEdgeBudget";
import { finishedLaneWorkDismissed } from "./laneMovement";
import type { Pipeline } from "./types";

export const PR_TITLE_LIMIT = 120;

export function openTaskWaits(lane: Pipeline) {
  return Math.max(0, ...(lane.taskFinishWaits ?? []).map(wait => wait.open.length));
}

/** The worker computes decisions that need full graph edges or raw text
 * before discarding those inputs. Never use a list row as a write source. */
export function archiveListRow(lane: Pipeline) {
  const { id, project, repoDir, branch, baseBranch, lastPassedCommit, state, createdAt, closedAt,
    hiddenAt, taskIds, finishesTaskIds, workLinks, publication, mergeHeldBy, delivery, merge } = lane;
  return {
    id, project, repoDir, branch, baseBranch, lastPassedCommit, state, createdAt, closedAt,
    hiddenAt, taskIds, finishesTaskIds, workLinks, publication, mergeHeldBy,
    task: firstLine(lane.task),
    ...(lane.name ? { name: lane.name } : {}),
    archiveFacts: {
      seatTitle: redactBounded(lane.task.split("\n", 1)[0] ?? "", PR_TITLE_LIMIT),
      unreviewed: !!pipelineCompletedUnreviewed(lane),
      taskWaits: openTaskWaits(lane),
      dismissed: finishedLaneWorkDismissed(lane),
    },
    delivery: delivery && { target: delivery.target, disposition: delivery.disposition, active: delivery.active,
      epoch: delivery.epoch, ownerId: delivery.ownerId },
    merge: merge && { state: merge.state, mergedAt: merge.mergedAt, repository: merge.repository,
      prNumber: merge.prNumber, reason: merge.reason },
    stages: lane.stages.map(stage => ({ id: stage.id, access: stage.access,
      ...(stage.doing ? { doing: stage.doing } : {}),
      effectiveRole: { access: stage.effectiveRole?.access, roleId: stage.effectiveRole?.roleId ?? stage.role?.roleId } })),
    runs: lane.runs.map(run => ({ stageId: run.stageId, attempts: run.attempts.map(attempt => {
      const number = attempt.report?.provenance?.pullRequest?.number;
      return {
        state: attempt.state, historical: attempt.historical, legacyReview: attempt.legacyReview,
        completedAt: attempt.completedAt, conversationId: attempt.conversationId, agentPath: attempt.agentPath,
        usageLimitedAccounts: attempt.usageLimitedAccounts?.map(({ engine, accountId, limitedAt }) => ({ engine, accountId, limitedAt })),
        report: number === undefined ? undefined : { provenance: { pullRequest: { number } } },
      };
    }) })),
  };
}

export type ArchivedLane = ReturnType<typeof archiveListRow>;
export type ListLane = Pipeline | ArchivedLane;
