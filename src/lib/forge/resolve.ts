import type { ListLane } from "@/lib/pipelines/archiveList";
import type { Pipeline } from "@/lib/pipelines/types";
import { laneHasUnpublishedChanges } from "@/lib/pipelines/taskFinish";
import { recordedProjectRemote } from "@/lib/projects/aliases";
import type { TaskWorkLinkContext } from "@/lib/tasks/commands";
import type { BoardTask } from "@/lib/tasks/types";

import { forgeCacheView } from "./cache";
import {
  deliveryPullRequestRepository,
  EMPTY_FORGE_CACHE,
  githubRepositoryOfRemote,
  resolvePipelineLinks,
  resolveTaskLinks,
  type FilesWorkLinks,
  type ForgeCacheView,
  type ResolvedWorkLinks,
  type WorkLinkKind,
} from "./workLinks";

/*
 * Read-time joins for the board and the MCP reads (#2059). Only in-memory
 * lookups against the cache view and the remotes ledger, both mtime-cached:
 * no `gh`, no lock, nothing written, which is what keeps them on `/api/files`.
 */

/** The GitHub repository a pipeline's PR and links live in: the repository its
    delivery PR names (a fork PR's upstream, else the delivery remote's), else
    the remote this machine recorded behind its project key. */
export function pipelineRepository(
  pipeline: Pick<ListLane, "delivery" | "project">,
  recorded: (project: string) => string | null = recordedProjectRemote,
): string | null {
  return deliveryPullRequestRepository(pipeline.delivery?.target)
    ?? githubRepositoryOfRemote(recorded(pipeline.project));
}

export function taskRepository(
  task: Pick<BoardTask, "project">,
  recorded: (project: string) => string | null = recordedProjectRemote,
): string | null {
  return githubRepositoryOfRemote(recorded(task.project));
}

/** A task's repository: its project's remote, else the first repository a
    pipeline carrying it names. Demand, routing and display share this one rule. */
export function taskRepositoryOrCarrier(
  task: Pick<BoardTask, "project">,
  carriers: readonly Pick<Pipeline, "delivery" | "project">[],
  recorded: (project: string) => string | null = recordedProjectRemote,
): string | null {
  return taskRepository(task, recorded)
    ?? carriers.map((pipeline) => pipelineRepository(pipeline, recorded)).find(Boolean)
    ?? null;
}

/** What the cache says a number is, for normalizing a bare attach. */
export function cachedKindOf(cache: ForgeCacheView = forgeCacheView()) {
  return (repository: string, number: number): WorkLinkKind | null => {
    const view = cache.repository(repository);
    if (view?.pr(number)) return "pr";
    return view?.isIssue(number) ? "issue" : null;
  };
}

/** The canonical name of a repository, so a renamed one compares equal. */
export function canonicalRepository(cache: ForgeCacheView = forgeCacheView()) {
  return (repository: string) => cache.repository(repository)?.canonical ?? repository;
}

export function pipelineWorkLinks(
  pipeline: ListLane,
  cache: ForgeCacheView = forgeCacheView(),
  recorded: (project: string) => string | null = recordedProjectRemote,
): ResolvedWorkLinks {
  return resolvePipelineLinks(pipeline, pipelineRepository(pipeline, recorded), cache);
}

/** Project external publication without inventing a controller receipt.
    A merged link proves publication only for the head the forge observed. */
export function withBoardPublication(pipeline: Pipeline, cache?: ForgeCacheView, resolved?: ResolvedWorkLinks): Pipeline {
  if (!laneHasUnpublishedChanges(pipeline)) return pipeline;
  const view = cache ?? forgeCacheView();
  const { links } = resolved ?? pipelineWorkLinks(pipeline, view);
  const delivered = links.some(link => link.kind === "pr" && link.state === "merged"
    && view.repository(link.repository)?.pr(link.number)?.headRefOid === pipeline.lastPassedCommit);
  return delivered ? { ...pipeline, boardPublishedHead: pipeline.lastPassedCommit } : pipeline;
}

/** Whether a pipeline is associated with a specific PR, including every
    manual, delivery, provenance and cached association it carries. */
export function pipelineHasPullRequest(pipeline: Pipeline, repository: string, number: number): boolean {
  const cache = forgeCacheView();
  const canonical = canonicalRepository(cache);
  const target = canonical(repository);
  return pipelineWorkLinks(pipeline, cache).links.some((link) => link.kind === "pr"
    && link.number === number && canonical(link.repository) === target);
}

/** The single PR identity used by refresh admission and durable creation. */
export function lanePullRequest(pipeline: ListLane): { repository: string; number: number } | null {
  if (pipeline.delivery?.disposition === "comparison") return null;
  const deliveryPr = pipeline.delivery?.target.pr;
  if (deliveryPr) {
    const repository = deliveryPullRequestRepository(pipeline.delivery?.target) ?? pipelineRepository(pipeline);
    return repository ? { repository, number: deliveryPr } : null;
  }
  const prs = pipelineWorkLinks(pipeline).links.filter((link) => link.kind === "pr");
  return prs.length === 1 ? { repository: prs[0]!.repository, number: prs[0]!.number } : null;
}

/** Only delivery evidence can extend a hold to another lane. A manual link
 * can reference any PR, even from a draft that has never published. */
export function indexHeldPullRequests(lanes: readonly ListLane[]) {
  const held = new Map<string, Pipeline["mergeHeldBy"]>();
  const owners = lanes.filter(lane => lane.mergeHeldBy && lane.delivery?.disposition !== "comparison");
  if (!owners.length) return null;
  const cache = forgeCacheView();
  const canonical = canonicalRepository(cache);
  const key = (repository: string, number: number) => `${canonical(repository).toLowerCase()}#${number}`;
  for (const lane of owners) {
    if (lane.merge?.prNumber) {
      held.set(key(lane.merge.repository, lane.merge.prNumber), lane.mergeHeldBy);
    } else if (lane.delivery?.target.pr) {
      held.set(key(pipelineRepository(lane) ?? lane.delivery.target.repository, lane.delivery.target.pr), lane.mergeHeldBy);
    } else {
      const owned = pipelineWorkLinks(lane, cache).links.filter(link =>
        link.kind === "pr" && link.via.some(via => via === "provenance" || via === "delivery-branch" || via === "lane-branch"));
      if (owned.length === 1) held.set(key(owned[0]!.repository, owned[0]!.number), lane.mergeHeldBy);
    }
  }
  return (repository: string, number: number) => held.get(key(repository, number));
}

export function indexMergeHolds<T extends ListLane>(lanes: readonly T[], pullRequestOf: (lane: T) => ReturnType<typeof lanePullRequest> = lanePullRequest) {
  const lookup = indexHeldPullRequests(lanes);
  return (lane: T) => {
    if (lane.mergeHeldBy || !lookup) return lane.mergeHeldBy;
    if (lane.merge?.prNumber) return lookup(lane.merge.repository, lane.merge.prNumber);
    const pr = pullRequestOf(lane);
    if (pr) return lookup(pr.repository, pr.number);
    const target = lane.delivery?.target;
    return target?.pr ? lookup(target.repository, target.pr) : undefined;
  };
}

/** A lane's own PR evidence for decisions that must survive a cold forge cache. */
export function recordedLanePullRequest(pipeline: Pipeline): { repository: string; number: number } | null {
  if (pipeline.delivery?.disposition === "comparison") return null;
  if (pipeline.delivery?.target.pr) return lanePullRequest(pipeline);
  if (pipeline.merge?.prNumber) return { repository: pipeline.merge.repository, number: pipeline.merge.prNumber };
  const prs = pipelineWorkLinks(pipeline, EMPTY_FORGE_CACHE).links
    .filter(link => link.kind === "pr" || link.via.includes("provenance"));
  return prs.length === 1 ? { repository: prs[0]!.repository, number: prs[0]!.number } : null;
}

export function taskWorkLinks(task: Pick<BoardTask, "id" | "project" | "workLinks">, pipelines: readonly Pipeline[], cache: ForgeCacheView = forgeCacheView()): ResolvedWorkLinks {
  const linked = pipelines.filter((pipeline) => pipeline.taskIds?.includes(task.id));
  const carried = linked.map((pipeline) => pipelineWorkLinks(pipeline, cache));
  return resolveTaskLinks(task, carried, cache, taskRepositoryOrCarrier(task, linked));
}

/** The cards that aggregate a pipeline's links, keyed by task id, so an edit on
    the pipeline redraws them from its own answer rather than the next poll.
    `pipelines` is the registry the edit left; the edited record stands in for
    its own row whatever that read returned. */
export function carryingTaskWorkLinks(
  pipeline: Pipeline,
  tasks: readonly BoardTask[],
  pipelines: readonly Pipeline[],
  cache: ForgeCacheView = forgeCacheView(),
): Record<string, ResolvedWorkLinks> {
  const carrying = tasks.filter((task) => pipeline.taskIds?.includes(task.id));
  if (!carrying.length) return {};
  const current = [pipeline, ...pipelines.filter((candidate) => candidate.id !== pipeline.id)];
  return Object.fromEntries(carrying.map((task) => [task.id, taskWorkLinks(task, current, cache)]));
}

/** The compact list row's one string: `#2059 open`, `no PR`, or null. */
export function pullRequestSummary(resolved: ResolvedWorkLinks): string | null {
  const pr = resolved.links.find((link) => link.kind === "pr");
  if (pr) return `#${pr.number}${pr.state ? ` ${pr.state}` : ""}`;
  return resolved.noPr ? "no PR" : null;
}

/** `/api/files`' map, over exactly the records the response carries, keeping
    only the entries with something to draw. */
export function workLinksForBoard(
  pipelines: readonly Pipeline[],
  tasks: readonly BoardTask[],
  cache: ForgeCacheView = forgeCacheView(),
  resolveRecordedRemote: (project: string) => string | null = recordedProjectRemote,
): FilesWorkLinks {
  const byPipeline = new Map<string, ResolvedWorkLinks>();
  const byTask = new Map<string, ResolvedWorkLinks[]>();
  const out: FilesWorkLinks = { pipelines: {}, tasks: {} };
  /* One ledger lookup per project, not per pipeline. */
  const remotes = new Map<string, string | null>();
  const recorded = (project: string) => {
    if (!remotes.has(project)) remotes.set(project, resolveRecordedRemote(project));
    return remotes.get(project)!;
  };
  for (const pipeline of pipelines) {
    const resolved = pipelineWorkLinks(pipeline, cache, recorded);
    byPipeline.set(pipeline.id, resolved);
    if (resolved.links.length || resolved.noPr) out.pipelines[pipeline.id] = resolved;
    for (const taskId of pipeline.taskIds ?? []) {
      const list = byTask.get(taskId) ?? [];
      list.push(resolved);
      byTask.set(taskId, list);
    }
  }
  for (const task of tasks) {
    const carried = byTask.get(task.id) ?? [];
    const numberedHold = (task.hold?.kind === "pr" || task.hold?.kind === "issue") && /^\d+$/.test(task.hold.ref ?? "");
    if (!carried.length && !task.workLinks?.length && !numberedHold) continue;
    const repository = taskRepositoryOrCarrier(task, pipelines.filter((pipeline) => pipeline.taskIds?.includes(task.id)), recorded);
    const resolved = resolveTaskLinks(task, carried, cache, repository);
    if (resolved.links.length || (numberedHold && resolved.repository)) out.tasks[task.id] = resolved;
  }
  return out;
}

/** What `patchTask` needs for attachLinks/detachLinks. A task's repository is
    its project's remote, else the delivery repository of a pipeline it
    carries; the pipelines are read only when that is needed. */
export function taskWorkLinkContext(loadPipelines: () => readonly Pipeline[]): (task: BoardTask) => TaskWorkLinkContext {
  const cache = forgeCacheView();
  return (task) => {
    let carried: readonly Pipeline[] | null = null;
    const pipelines = () => (carried ??= loadPipelines().filter((pipeline) => pipeline.taskIds?.includes(task.id)));
    const canonical = canonicalRepository(cache);
    return {
      repository: taskRepositoryOrCarrier(task, pipelines()),
      kindOf: cachedKindOf(cache),
      canonical,
      autoVia: (link) => taskWorkLinks({ ...task, workLinks: [] }, pipelines(), cache).links
        .find((found) => found.number === link.number && found.repository === canonical(link.repository))?.via ?? null,
    };
  };
}
