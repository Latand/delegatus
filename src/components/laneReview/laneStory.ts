import { classifyArtifact } from "@/lib/artifact/classify";
import type { LaneChangeFile, LaneChangeOp } from "@/lib/pipelines/laneChanges";
import type { Pipeline, PipelineStageAttempt } from "@/lib/pipelines/types";
import type { AlbumItem } from "@/lib/taskAlbum/album";
import { laneFileSource } from "./client";

/* What a lane did, for a person who has not read its diff: the words its
   agents reported, the pictures they made, and its files in reading order.
   Pure: everything here is computed from records already read. */

export interface LaneWords {
  headline: string | null;
  text: string | null;
  /** What the agent says is not done. */
  left: string | null;
}

const reported = (pipeline: Pick<Pipeline, "runs">): PipelineStageAttempt[] =>
  pipeline.runs.flatMap((run) => run.attempts).filter((attempt) => attempt.report)
    .sort((a, b) => (a.report!.at < b.report!.at ? 1 : a.report!.at > b.report!.at ? -1 : 0));

/** The newest words of a stage that writes, the plainest it left: its task
    summary, else its one-line result, else the opening of its report. A lane
    whose stages only read speaks through them. */
export function laneWords(pipeline: Pick<Pipeline, "runs">): LaneWords | null {
  const writes = (attempt: PipelineStageAttempt) => attempt.effectiveRole?.access !== "read-only";
  const written = pipeline.runs.some((run) => run.attempts.some(writes));
  const reports = reported(pipeline).filter((attempt) => !written || writes(attempt)).map((attempt) => attempt.report!);
  const told = reports.find((report) => report.taskSummary)?.taskSummary;
  if (told) return { headline: told.headline, text: told.text, left: told.left?.trim() || null };
  const result = reports.find((report) => report.result?.trim())?.result;
  if (result) return { headline: result.trim(), text: null, left: null };
  const opening = reports.map((report) => report.summary?.trim().split(/\n\s*\n/)[0]).find(Boolean);
  return opening ? { headline: null, text: opening, left: null } : null;
}

export interface LanePicture {
  key: string;
  name: string;
  /** The lane's own file, when the picture was committed. */
  path: string | null;
  /** Null while the task's pictures are still being read. */
  src: string | null;
  /** Width over height, guessed until the picture is loaded. */
  ratio: number;
}

const COMPUTER = 1.6;
const PHONE = 0.47;
/** Screens are named by their width, and a phone's is three digits: `board-390.png`. */
const guessed = (name: string) => (/(?:^|\D)(?:3[2-9]\d|4[0-4]\d)(?:\D|$)/.test(name) ? PHONE : COMPUTER);
const nameOf = (path: string) => path.split("/").pop() || path;
const isPicture = (file: Pick<LaneChangeFile, "path">) => classifyArtifact(file.path)?.kind === "image";

/** The screens the newest check reported, when the task still holds them. */
const framesOf = (pipeline: Pick<Pipeline, "runs">) =>
  reported(pipeline).find((attempt) => attempt.report!.verdict.frames?.length)?.report!.verdict.frames ?? [];

/** Whether the task's own pictures are worth a read: the reported screens live
    there, and so does whatever a lane without a changed picture showed. */
export const wantsTaskPictures = (pipeline: Pick<Pipeline, "runs">, files: readonly LaneChangeFile[]): boolean =>
  framesOf(pipeline).length > 0 || !files.some((file) => file.op !== "delete" && isPicture(file));

/** The lane's pictures: the reported screens, then the pictures it committed,
    else what its agents showed in their conversations. A reported screen that
    was committed is that file. `album` is null until read. */
export function lanePictures({ pipeline, taskId, head, files, album }: {
  pipeline: Pick<Pipeline, "id" | "runs">;
  taskId: string;
  head: string;
  files: readonly LaneChangeFile[];
  album: readonly AlbumItem[] | null;
}): LanePicture[] {
  const own = (album ?? []).filter((item) => item.source.stage?.pipelineId === pipeline.id);
  const committed = files.filter((file) => file.op !== "delete" && isPicture(file)).map((file): LanePicture => ({
    key: file.path, name: nameOf(file.path), path: file.path, src: laneFileSource(taskId, pipeline.id, head, file.path).contentUrl, ratio: guessed(nameOf(file.path)),
  }));
  const pictures: LanePicture[] = [];
  const add = (picture: LanePicture) => { if (!pictures.some((entry) => entry.key === picture.key || (picture.src !== null && entry.src === picture.src))) pictures.push(picture); };
  for (const frame of framesOf(pipeline)) {
    const name = nameOf(frame.path);
    const file = committed.find((picture) => picture.name === name);
    const src = [...own, ...(album ?? [])].find((item) => item.name === name)?.src ?? null;
    if (file) add(file);
    else if (src || !album) add({ key: `picture:${frame.path}`, name, path: null, src, ratio: frame.width < 640 ? PHONE : COMPUTER });
  }
  committed.forEach(add);
  if (!pictures.length) for (const item of own) add({ key: `picture:${item.id}`, name: item.name ?? item.id, path: null, src: item.src, ratio: guessed(item.name ?? "") });
  return pictures;
}

export type LaneFileKind = "document" | "code" | "picture" | "other";

export function laneFileKind(path: string): LaneFileKind {
  const kind = classifyArtifact(path)?.kind;
  if (kind === "image") return "picture";
  if (kind === "pdf" || /\.(?:md|markdown|txt|html?|csv|tsv)$/i.test(path)) return "document";
  return kind === "text" ? "code" : "other";
}

const RANK: Record<LaneFileKind, number> = { document: 0, code: 1, picture: 2, other: 3 };
const GROUP: Record<LaneChangeOp, number> = { update: 0, add: 1, delete: 2 };

/** The order a person reads a lane's files in: what changed under them first,
    then what is new, then what is gone. Within each, what is written for
    people, then code, then pictures (already shown above), then the rest, and
    within a kind the repository's own order. */
export function inReadingOrder(files: readonly LaneChangeFile[]): LaneChangeFile[] {
  const rank = (file: LaneChangeFile) => GROUP[file.op] * 10 + RANK[laneFileKind(file.path)];
  return files.map((file, at) => ({ file, at })).sort((a, b) => rank(a.file) - rank(b.file) || a.at - b.at).map(({ file }) => file);
}
