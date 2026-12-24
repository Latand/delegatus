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

/** Whether the lane commits work of its own that a merge stage would land: a
    writing stage the entry reaches over pass and fail edges without entering a
    merge stage. Work that starts only after a merge stage repairs the pull
    request that stage works on, and an unwired stage runs nothing. */
function landsOwnWork(stages: readonly PipelineStage[]): boolean {
  const seen = new Set<string>();
  const pending: (string | null | undefined)[] = [stages[0]?.id];
  while (pending.length) {
    const id = pending.pop();
    const stage = id && !seen.has(id) ? stages.find(item => item.id === id) : undefined;
    if (!stage || stage.effectiveRole.roleId === "merger") continue;
    if (stage.effectiveRole.access === "read-write") return true;
    seen.add(stage.id);
    pending.push(stage.next, stage.onFail?.to);
  }
  return false;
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
 * An edit passes the stages it started from as `before`. It is refused when it
 * makes any merge stage inadmissible, the edited stage or a neighbour, so the
 * order of edits cannot build a graph that creation refuses. A merge stage
 * that already was inadmissible is exempt, so a lane stored with one before
 * this rule keeps loading and stays editable.
 */
export function mergeStageRefusal(
  lane: Pick<Pipeline, "id" | "stages" | "publication">,
  target: PipelineDeliveryTarget | undefined,
  comparison: boolean,
  activeOwner: () => Pick<Pipeline, "id"> | null,
  before: readonly PipelineStage[] = [],
): MergeStageRefusal | null {
  if (!target?.remote) return null;
  const merges = (stages: readonly PipelineStage[]) =>
    stages.filter(stage => stage.effectiveRole.roleId === "merger" && !namesPullRequests(stage));
  if (!merges(lane.stages).length) return null;
  const found = activeOwner();
  const owner = found && found.id !== lane.id ? found : null;
  const inadmissible = (stages: readonly PipelineStage[]) =>
    owner || comparison || (lane.publication === "internal" && landsOwnWork(stages)) ? merges(stages) : [];
  const exempt = new Set(inadmissible(before).map(stage => stage.id));
  const stage = inadmissible(lane.stages).find(item => !exempt.has(item.id));
  if (!stage) return null;
  const refuse = (why: string, instead: string): MergeStageRefusal => ({ status: 409,
    error: `stage ${stage.id} is a merge stage, but this lane can never have a pull request of its own: ${why}. ${instead}. A stage that merges pull requests of other lanes names them in its role parameter prs.` });
  if (owner) {
    return refuse(`lane ${owner.id} owns its delivery branch ${target.branch}, and a comparison lane never publishes`,
      `Give the merge stage to lane ${owner.id}, or publish this lane by creating it on a delivery branch of its own`);
  }
  if (comparison) {
    return refuse(`it is a comparison lane on ${target.branch}, and a comparison lane never publishes`,
      "Give the merge stage to the lane that owns the branch (none does now), or publish this lane by creating it without delivery.comparison");
  }
  return refuse(`its publication is internal, so its branch ${target.branch} is never pushed`,
    "Publish the lane by creating it without publication internal, or give the merge stage to the lane that owns the pull request");
}
