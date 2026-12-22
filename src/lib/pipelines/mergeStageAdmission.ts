import type { Pipeline, PipelineDeliveryTarget, PipelineStage } from "./types";

export type MergeStageRefusal = { error: string; status: 409 };

/** Raised under the writer lease, where delivery ownership is decided. */
export class MergeStageRefusedError extends Error {
  readonly status = 409;
}

/** `prs` that names existing pull requests: `N`, `#N` or `N@reviewedSha`,
    separated by commas, semicolons or whitespace. Prose names none. */
function namesPullRequests(stage: PipelineStage): boolean {
  const tokens = String(stage.role?.params?.prs ?? "").split(/[\s,;]+/).filter(Boolean);
  return tokens.length > 0 && tokens.every(token => /^#?\d+(?:@[0-9a-f]{7,40})?$/i.test(token));
}

/** Stages reachable from `from` over pass and fail edges, without entering `barrier`. */
function reachable(stages: readonly PipelineStage[], from: readonly (string | null | undefined)[], barrier: string): Set<string> {
  const seen = new Set<string>();
  const pending = [...from];
  while (pending.length) {
    const id = pending.pop();
    if (!id || id === barrier || seen.has(id)) continue;
    seen.add(id);
    const stage = stages.find(item => item.id === id);
    pending.push(stage?.next, stage?.onFail?.to);
  }
  return seen;
}

/** Whether the lane commits work of its own that this merge stage would land.
    Work that only the merge stage's own edges lead to starts after the merge. */
function landsOwnWork(stages: readonly PipelineStage[], merge: PipelineStage): boolean {
  const before = reachable(stages, [stages[0]?.id], merge.id);
  const after = reachable(stages, [merge.next, merge.onFail?.to], merge.id);
  return stages.some(stage => stage.effectiveRole.access === "read-write" && stage.effectiveRole.roleId !== "merger"
    && (before.has(stage.id) || !after.has(stage.id)));
}

/**
 * Why a merge stage cannot stand in this lane, or null when it can. A lane
 * whose branch is never published has no pull request of its own to merge:
 * another lane owns its delivery branch, or its publication is internal while
 * the project has a remote.
 *
 * A batch merger stays allowed: it lands pull requests other lanes opened, so
 * it runs in an internal lane with no work of its own ahead of the merge, or
 * names them in `prs`.
 * Without a remote the work lands locally and there is nothing to refuse.
 *
 * `only` limits an edit to the stage it writes, so a lane stored with such a
 * stage before this rule keeps loading and stays editable.
 */
export function mergeStageRefusal(
  lane: Pick<Pipeline, "id" | "stages" | "publication">,
  target: PipelineDeliveryTarget | undefined,
  comparison: boolean,
  activeOwner: () => Pick<Pipeline, "id"> | null,
  only?: ReadonlySet<string>,
): MergeStageRefusal | null {
  if (!target?.remote) return null;
  const merges = lane.stages.filter(stage => stage.effectiveRole.roleId === "merger"
    && (!only || only.has(stage.id)) && !namesPullRequests(stage));
  if (!merges.length) return null;
  const refuse = (stage: PipelineStage, why: string, instead: string): MergeStageRefusal => ({ status: 409,
    error: `stage ${stage.id} is a merge stage, but this lane can never have a pull request of its own: ${why}. ${instead}. A stage that merges pull requests of other lanes names them in its role parameter prs.` });
  const found = activeOwner();
  const owner = found && found.id !== lane.id ? found : null;
  if (owner) {
    return refuse(merges[0]!, `lane ${owner.id} owns its delivery branch ${target.branch}, and a comparison lane never publishes`,
      `Give the merge stage to lane ${owner.id}, or publish this lane by creating it on a delivery branch of its own`);
  }
  if (comparison) {
    return refuse(merges[0]!, `it is a comparison lane on ${target.branch}, and a comparison lane never publishes`,
      "Give the merge stage to the lane that owns the branch (none does now), or publish this lane by creating it without delivery.comparison");
  }
  const own = lane.publication === "internal" ? merges.find(stage => landsOwnWork(lane.stages, stage)) : undefined;
  return own ? refuse(own, `its publication is internal, so its branch ${target.branch} is never pushed`,
    "Publish the lane by creating it without publication internal, or give the merge stage to the lane that owns the pull request") : null;
}
