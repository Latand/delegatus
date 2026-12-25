import type { FileDiff } from "@/components/feed/diff";
import type { ArtifactPreviewSource } from "@/components/preview/previewBus";
import type { LaneChangeSummary } from "@/lib/pipelines/laneChanges";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumItem } from "@/lib/taskAlbum/album";

/* The lane review's reads: the lane's changes, from
   src/app/api/pipelines/[id]/changes, and the two records that say what the
   work was, the lane's own and its task's pictures. */

export type FetchPort = (input: string, init?: RequestInit) => Promise<Response>;
export const browserFetch: FetchPort = (input, init) => fetch(input, init);

export type ReadFailure = { ok: false; status: number; code: string | null };
export type ReadResult<T> = { ok: true; value: T } | ReadFailure;

async function read<T>(fetchPort: FetchPort, url: string): Promise<ReadResult<T>> {
  try {
    const response = await fetchPort(url, { cache: "no-store" });
    const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) return { ok: false, status: response.status, code: typeof body.code === "string" ? body.code : null };
    return { ok: true, value: body as T };
  } catch {
    return { ok: false, status: 0, code: null };
  }
}

const changesUrl = (pipelineId: string, query?: Record<string, string>) =>
  `/api/pipelines/${encodeURIComponent(pipelineId)}/changes${query ? `?${new URLSearchParams(query).toString()}` : ""}`;

export const readLaneSummary = (fetchPort: FetchPort, pipelineId: string) =>
  read<{ summary: LaneChangeSummary }>(fetchPort, changesUrl(pipelineId));

export const readLaneFile = (fetchPort: FetchPort, pipelineId: string, base: string, head: string, path: string) =>
  read<{ file: FileDiff }>(fetchPort, changesUrl(pipelineId, { base, head, path }));

export const readLane = (fetchPort: FetchPort, pipelineId: string) =>
  read<{ pipeline: Pipeline }>(fetchPort, `/api/pipelines/${encodeURIComponent(pipelineId)}`);

/** The task's newest pictures; reading them marks nothing as seen. */
export const readTaskPictures = (fetchPort: FetchPort, taskId: string) =>
  read<{ items: AlbumItem[] }>(fetchPort, `/api/tasks/${encodeURIComponent(taskId)}/album?limit=100`);

/** Where a file the lane committed is read from. The route decides, on every
    read, whether this person may have it. */
export function laneFileSource(taskId: string, pipelineId: string, head: string, path: string): ArtifactPreviewSource {
  const contentUrl = `/api/tasks/${encodeURIComponent(taskId)}/files/content?${new URLSearchParams({ lane: pipelineId, head, file: path }).toString()}`;
  return { contentUrl, metaUrl: `${contentUrl}&mode=meta` };
}

export const shortSha = (sha: string) => sha.slice(0, 10);
