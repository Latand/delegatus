import type { ListLane } from "@/lib/pipelines/archiveList";
import path from "node:path";
import { claudeAccountsForPrivacy } from "@/lib/accounts/claude";
import { codexAccountsForPrivacy } from "@/lib/accounts/codex";
import { evidenceRoots, underRoot } from "@/lib/artifact/localFile";
import { readBridgeReportLog } from "@/lib/bridge/store";
import { readForgeCache } from "@/lib/forge/cache";
import { pipelineRepository } from "@/lib/forge/resolve";
import { githubRepositoryOfRemote } from "@/lib/forge/workLinks";
import { readHistory } from "@/lib/limitsHistoryStore";
import { findPipelineRecord, loadArchivedPipelinesForListAsync, loadPipelinesForListAsync, pipelineListSignature } from "@/lib/pipelines/store";
import { StateSnapshotChangedError } from "@/lib/state/sqliteStateStore";
import { recordedProjectRemotes } from "@/lib/projects/aliases";
import { namedProjectDirectory, resolveNamedProject, type NamedProjectDirectory } from "@/lib/projects/nameResolution";
import { readPrototypeReviews } from "@/lib/prototypeReview/read";
import { ledgerDeployments } from "@/lib/runtime/deploymentLedger";
import { ALBUM_PAGE_MAX, readTaskAlbum } from "@/lib/taskAlbum/album";
import type { AlbumItem } from "@/lib/taskAlbum/album";
import { productionAlbumDeps } from "@/lib/taskAlbum/world";
import { loadTasksForList } from "@/lib/tasks/store";
import type { BoardTask } from "@/lib/tasks/types";

import type { DoneWorld } from "./project";
import { preserveDoneFrame, removeDoneMedia } from "./media";
import { copyDoneFrameSource, prepareDoneFrameSource } from "./source";
import { recoverDoneFrame } from "./recover";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";

/*
 * The «Готово» projection's view of the Viewer's own records, read-only and
 * lease-free (docs/design/done-section.md §2): the forge cache, live and
 * archived lanes, the board's tasks, the deployment ledger, the bridge report
 * log, the limits history, prototype reviews and the task album. A source
 * that cannot be read contributes nothing this time; the next projection reads
 * it again.
 */

function quietly<T>(read: () => T, fallback: T): T {
  try {
    return read();
  } catch {
    return fallback;
  }
}

/** The path an album picture served from an evidence root names. */
function evidenceFile(src: string): string | null {
  if (!src.startsWith("/api/artifact?")) return null;
  const file = new URLSearchParams(src.slice("/api/artifact?".length)).get("path");
  return file && evidenceRoots().some((root) => underRoot(file, root)) ? file : null;
}

/** Recovery requires both the pipeline context and the exact recorded name.
 * Multiple exact copies remain ambiguous, so callers continue to PR/git. */
export function matchingDoneAlbumFrame(items: readonly AlbumItem[], pipelineId: string, frame: { src: string; caption: string }): AlbumItem | null {
  const requested = frameName(frame);
  if (!requested) return null;
  const matches = items.filter(item => item.source.stage?.pipelineId === pipelineId
    && item.src !== frame.src
    && frameName({src:item.src,caption:item.name ?? ""}) === requested);
  const unique = [...new Map(matches.map(item => [item.src,item])).values()];
  return unique.length === 1 ? unique[0]! : null;
}

export function productionDoneWorld(options: { recover?: boolean } = {}): DoneWorld {
  let tasks: Map<string, BoardTask> | null = null;
  const taskList = () => {
    tasks ??= new Map(quietly(() => loadTasksForList(), [] as readonly BoardTask[]).map((task) => [task.id, task] as const));
    return tasks;
  };
  let pipelines: Promise<readonly ListLane[]> | null = null;
  // A lane can move between the two sources. Retry both together on a
  // revision race and defer the projection if the second snapshot also moves.
  const available = (result: PromiseSettledResult<readonly ListLane[]>): readonly ListLane[] => {
    if (result.status === "fulfilled") return result.value;
    if (result.reason instanceof StateSnapshotChangedError) throw result.reason;
    return [];
  };
  const readLanes = async () => {
    const start = quietly(pipelineListSignature, null);
    // Let the first archive fill publish before retrying a failed live read.
    const [live, archived] = await Promise.allSettled([loadPipelinesForListAsync(), loadArchivedPipelinesForListAsync()]);
    if (start !== quietly(pipelineListSignature, null)) throw new StateSnapshotChangedError();
    return [...available(live), ...available(archived)];
  };
  const laneList = () => (pipelines ??= readLanes().catch(error => {
    if (error instanceof StateSnapshotChangedError) return readLanes();
    throw error;
  }));
  // Resolve the remote document once per sweep, including for missing projects.
  let remotes: Readonly<Record<string, string>> | undefined;
  const projectRemotes = () => remotes ??= recordedProjectRemotes();
  const remote = (project: string) => {
    const recorded = projectRemotes();
    return Object.hasOwn(recorded, project) ? recorded[project]! : null;
  };
  let repositories: NamedProjectDirectory | null = null;
  const labels = new Map<string, Map<string, string>>();
  // One pass owns this bounded tier cache; a new pass reads fresh decisions.
  const rounds = new Map<string, ReturnType<typeof readPrototypeReviews>["rounds"]>();
  return {
    async preserveFrame(key, frame, refs, replaceProvisional = false, observedAt = Date.now(), expectedPreviousSrc) {
      return withViewerOperation("done.frame-source", async () => {
        if (!await prepareDoneFrameSource(frame.src)) return { frame, settled: false };
        let deferred = false;
        const saved = await preserveDoneFrame(key, frame, async (src, staging) => {
          const copy = await copyDoneFrameSource(src,staging);
          if (copy || src !== frame.src) return copy;
          // Network/git recovery runs on the background sweep. Reads keep
          // answering the persisted rows while that refinement is pending.
          if (!options.recover) { deferred = true; return null; }
          const lane = (await laneList()).find(lane => lane.id === refs.pipelineId);
          if (!lane) return null;
          const matching: AlbumItem[] = [];
          for (const taskId of refs.taskIds ?? []) {
            const page = await readTaskAlbum(taskId,{limit:ALBUM_PAGE_MAX},productionAlbumDeps());
            matching.push(...page.items);
          }
          const alternative = matchingDoneAlbumFrame(matching,lane.id,frame);
          if (alternative) {
            const found = await copyDoneFrameSource(alternative.src,staging);
            if (found) return found;
          }
          const requestedName = frameName(frame);
          const name = requestedName || frame.caption;
          return refs.pr ? recoverDoneFrame({repository:refs.pr.repository,number:refs.pr.number,repoDir:lane.repoDir,branch:lane.branch,name},staging) : null;
        }, observedAt, replaceProvisional, expectedPreviousSrc);
        return deferred ? { frame, settled:false } : { frame:saved, settled:true };
      });
    },
    removeFrames: removeDoneMedia,
    now: () => Date.now(),
    forge: () => quietly(() => readForgeCache().data, { schemaVersion: 1 as const, repositories: {} }),
    pipelines: laneList,
    tasks: () => [...taskList().values()],
    deployments: () => {
      const read = quietly(() => ledgerDeployments(20), { state: "unreadable" as const, error: "" });
      return read.state === "ok" ? read.value.map((deployment) => ({ deploymentId: deployment.deploymentId, revision: deployment.revision, phase: deployment.phase, terminal: deployment.terminal, updatedAt: deployment.updatedAt })) : [];
    },
    reports: () => quietly(() => readBridgeReportLog().reports, []),
    limits: () => quietly(() => readHistory().series, {}),
    pipelineRepository: (pipeline) => quietly(() => pipelineRepository(pipeline, remote), null),
    pipelineRecord: (pipelineId) => quietly(() => findPipelineRecord(pipelineId), null),
    repositoryProject(repository) {
      return quietly(() => {
        if (!repositories) {
          const remotes = projectRemotes();
          repositories = namedProjectDirectory({}, Object.keys(remotes));
          // This projection receives a full repository identifier from forge
          // records. Restrict its candidates to that identity vocabulary.
          repositories.names = new Map();
          for (const [project, remote] of Object.entries(remotes)) {
            const name = githubRepositoryOfRemote(remote)?.toLowerCase();
            if (!name) continue;
            const candidates = repositories.names.get(name) ?? new Set<string>();
            candidates.add(repositories.canonical(project)); repositories.names.set(name, candidates);
          }
        }
        return resolveNamedProject(repository, repositories);
      }, null);
    },
    accountLabel(engine, accountId) {
      if (!labels.has(engine)) {
        const list = quietly(() => (engine === "codex" ? codexAccountsForPrivacy() : engine === "claude" ? claudeAccountsForPrivacy() : []), []);
        labels.set(engine, new Map(list.filter((account) => account.label).map((account) => [account.id, account.label] as const)));
      }
      return labels.get(engine)!.get(accountId) ?? null;
    },
    rounds(taskId) {
      const task = taskList().get(taskId);
      // Empty tasks have no frame tier to resolve. Reading their review would
      // still reread the dismissal document twice for every finished lane.
      if (!task?.prototypeReviews?.length && !task?.prototypeReviewReplica?.rounds.length) return [];
      const held = rounds.get(taskId);
      if (held) return held;
      const read = quietly(() => readPrototypeReviews(task).rounds, []);
      rounds.set(taskId, read);
      if (rounds.size > 64) rounds.delete(rounds.keys().next().value!);
      return read;
    },
    async album(taskId, pipeline) {
      const page = await readTaskAlbum(taskId, { limit: ALBUM_PAGE_MAX }, productionAlbumDeps());
      const roles = new Map(pipeline.stages.map((stage) => [stage.id, stage.effectiveRole?.roleId ?? ("role" in stage ? stage.role?.roleId : null) ?? null] as const));
      const own = page.items.filter((item) => item.source.stage?.pipelineId === pipeline.id);
      const hit = own.find((item) => roles.get(item.source.stage!.stageId) === "visual-critic") ?? own.find((item) => evidenceFile(item.src) !== null);
      return { frame: hit ? { src: hit.src, caption: hit.name ?? "" } : null, settled: !page.indexing };
    },
  };
}

function frameName(frame: { src: string; caption: string }): string {
  let name = frame.caption;
  try {
    const sourcePath = new URL(frame.src, "http://localhost").searchParams.get("path");
    if (sourcePath) name = path.basename(sourcePath);
  } catch { /* use the recorded caption */ }
  return path.basename(name.trim()).toLocaleLowerCase("en-US");
}
