import type { BridgeReportV1 } from "@/lib/bridge/types";
import type { ForgeCacheFile } from "@/lib/forge/cache";
import type { Pipeline } from "@/lib/pipelines/types";
import type { BoardTask } from "@/lib/tasks/types";
import type { LimitSample } from "@/lib/types";

import { albumPass, DONE_FRAME_LIMIT, type AlbumPass } from "./albumPass";
import { doneCandidates, type DoneCandidate, type DoneDeployment } from "./candidates";
import { lookupDoneFrame, type DoneFramePorts } from "./frames";
import { doneActivation, doneDatabase, doneFloor, readDoneMemory, readDoneRowsReadonly, writeDoneProjection } from "./store";
import type { DoneItemV1 } from "./types";

/*
 * The «Готово» projection (docs/design/done-section.md §3): read the sources
 * since the store's activation, insert the keys the store has never seen,
 * refresh what an unacknowledged row may show, and leave every acknowledged
 * row alone. The release that owns traffic runs it every minute (`sweep.ts`)
 * and the read route runs it too, each at most once every 30 s per process, so
 * an outcome reaches the store while its source still holds it, tab or no tab.
 */

/** A projection runs at most this often per process. */
export const DONE_PROJECTION_THROTTLE_MS = 30_000;

export interface DoneWorld extends DoneFramePorts {
  preserveFrame?(key: string, frame: NonNullable<DoneItemV1["frame"]>, refs: DoneItemV1["refs"], replaceProvisional?: boolean, observedAt?: number, expectedPreviousSrc?: string, pass?: AlbumPass): Promise<{ frame: NonNullable<DoneItemV1["frame"]>; settled: boolean }>;
  removeFrames?(keys: readonly string[]): Promise<void>;
  now(): number;
  forge(): ForgeCacheFile;
  pipelines(): readonly Pipeline[] | Promise<readonly Pipeline[]>;
  tasks(): readonly BoardTask[];
  deployments(): readonly DoneDeployment[];
  reports(): readonly BridgeReportV1[];
  limits(): Readonly<Record<string, readonly LimitSample[]>>;
  pipelineRepository(pipeline: Pipeline): string | null;
  repositoryProject(repository: string): string | null;
  accountLabel(engine: string, accountId: string): string | null;
  pipelineRecord?(pipelineId: string): Pipeline | null;
}

/* On `globalThis` because Next bundles route handlers separately: a module
   singleton could become two in a standalone build. */
const throttle = globalThis as typeof globalThis & { __llvDoneProjectedAt?: Record<string, number> };

export function resetDoneProjectionThrottleForTests(): void {
  throttle.__llvDoneProjectedAt = {};
}

export interface DoneProjection {
  projected: boolean;
  inserted: number;
  updated: number;
  deleted: number;
}

export async function projectDoneItems(world: DoneWorld, options: { force?: boolean } = {}): Promise<DoneProjection> {
  const now = world.now();
  const stamps = (throttle.__llvDoneProjectedAt ??= {});
  const database = doneDatabase();
  if (!options.force && now - (stamps[database] ?? Number.NEGATIVE_INFINITY) < DONE_PROJECTION_THROTTLE_MS) {
    return { projected: false, inserted: 0, updated: 0, deleted: 0 };
  }
  stamps[database] = now;
  const activation = Date.parse(doneActivation(now));
  /* Rows the store holds keep refreshing whatever their age; a key it does
     not hold is inserted unless retention settled it (§3). */
  const floor = doneFloor(now);
  const memory = readDoneMemory();
  const { candidates, limitEpisodes } = doneCandidates({
    now,
    floor: activation,
    forge: world.forge(),
    pipelines: await world.pipelines(),
    tasks: world.tasks(),
    deployments: world.deployments(),
    reports: world.reports(),
    limits: world.limits(),
    limitEpisodes: memory.limitEpisodes,
    pipelineRepository: (pipeline) => world.pipelineRepository(pipeline),
    pipelineRecord: (pipelineId) => world.pipelineRecord?.(pipelineId) ?? null,
    repositoryProject: (repository) => world.repositoryProject(repository),
    accountLabel: (engine, accountId) => world.accountLabel(engine, accountId),
  });
  const held = new Map(readDoneRowsReadonly().map((row) => [row.key, row] as const));
  const at = new Date(now).toISOString();
  const upserts: DoneItemV1[] = [];
  const cursors = memory.progress?.cursors ?? {};
  const pass = albumPass(cursors);
  let copies = 0;
  let after: string | undefined;
  const active = new Map(candidates.map(candidate => [candidate.key, candidate]));
  // One rotation covers both migrations and current candidates. A run of
  // unfinished albums cannot reserve the next pass, even across a restart.
  const order = [...new Set([...held.keys(), ...active.keys()])].sort();
  const start = memory.progress?.after ? order.indexOf(memory.progress.after) + 1 : 0;
  for (const key of [...order.slice(start), ...order.slice(0, start)]) {
    const row = held.get(key);
    const candidate = active.get(key);
    if (row?.acknowledgedAt) continue;
    if (!row && (!candidate || memory.settled.has(key) || !(Date.parse(candidate.at) >= floor))) continue;
    let frame = row?.frame ?? null;
    let checked = row?.frameCheckedAt ?? null;
    if (frame?.unavailable) {
      checked ||= at;
    } else if (row && frame && !frame.src.startsWith("/api/image?done=") && world.preserveFrame) {
      if (copies >= DONE_FRAME_LIMIT) continue;
      copies++;
      const saved = await world.preserveFrame(key, structuredClone(frame), structuredClone(row.refs), false, now, undefined, pass);
      frame = saved.frame;
      checked = saved.settled && (checked || frame.unavailable) ? at : null;
    } else if (candidate?.subject && !checked) {
      // Never persist a fresh lane URL just because the pass spent its cap.
      if (world.preserveFrame && copies >= DONE_FRAME_LIMIT) continue;
      const answer = await lookupDoneFrame(candidate.subject, world, { pass, owner: key });
      await new Promise<void>(resolve => setImmediate(resolve));
      checked = answer.settled ? at : null;
      if (!answer.settled && frame?.src.startsWith("/api/image?done=")) {
        // The provisional copy already belongs to this owner. Wait for a
        // settled replacement without spending another copy attempt.
        checked = null;
      } else if (answer.frame && world.preserveFrame) {
        copies++;
        const replace = Boolean(frame?.src.startsWith("/api/image?done=") && answer.settled);
        const saved = await world.preserveFrame(key, structuredClone(answer.frame), candidate.refs,
          replace, now, replace ? frame?.src : undefined, pass);
        // An indexing retry must keep its place in the active search. No
        // transient candidate URL should enter the migration queue.
        if (saved.settled && (answer.settled || !saved.frame.unavailable)) frame = saved.frame;
        checked = saved.settled && answer.settled ? at : null;
      } else if (answer.frame) frame = answer.frame;
    }
    // A later deferred migration cannot move past an owner that did
    // not get a search. Resume after the first exhausted allowance.
    if (!after && (pass.used === DONE_FRAME_LIMIT || copies === DONE_FRAME_LIMIT)) after = key;
    if (candidate) upserts.push(itemOf(candidate, row, frame, checked, at));
    else if (row && (frame !== row.frame || checked !== row.frameCheckedAt))
      upserts.push({ ...row, frame, frameCheckedAt: checked });
  }
  const { removedKeys, ...counts } = writeDoneProjection({ upserts, limitEpisodes, progress: { after, cursors } }, now);
  if (removedKeys.length) await world.removeFrames?.(removedKeys);
  return { projected: true, ...counts };
}

function itemOf(candidate: DoneCandidate, row: DoneItemV1 | undefined, frame: DoneItemV1["frame"], frameCheckedAt: string | null, at: string): DoneItemV1 {
  return {
    key: candidate.key,
    kind: candidate.kind,
    look: frame && (candidate.kind === "pr" || candidate.kind === "pipeline") ? "visible" : candidate.look,
    project: candidate.project,
    at: candidate.at,
    createdAt: row?.createdAt ?? at,
    title: candidate.title,
    icon: candidate.icon,
    refs: candidate.refs,
    frame,
    frameCheckedAt,
    acknowledgedAt: null,
    acknowledgedBy: null,
  };
}
