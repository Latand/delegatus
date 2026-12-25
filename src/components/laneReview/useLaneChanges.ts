"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { FileDiff } from "@/components/feed/diff";
import type { LaneChangeFile, LaneChangeSummary } from "@/lib/pipelines/laneChanges";
import type { Pipeline } from "@/lib/pipelines/types";
import type { AlbumItem } from "@/lib/taskAlbum/album";
import { readLane, readLaneFile, readLaneSummary, readTaskPictures, type FetchPort, type ReadFailure } from "./client";
import { lanePictures, laneWords, wantsTaskPictures, type LanePicture, type LaneWords } from "./laneStory";

/* The review's reads: the lane's changes, each file's lines, and the words and
   pictures that say what the work was. */

export type ChangesLoad =
  | { kind: "loading" }
  | { kind: "error"; failure: ReadFailure }
  | { kind: "ready"; summary: LaneChangeSummary };

/** The lane's changes, read on open and again whenever the window regains
    focus, so a person who comes back sees what the agent has done since. A
    re-read that fails, or finds the same commits, keeps what is on the screen. */
export function useLaneChanges(port: FetchPort, pipelineId: string) {
  const [load, setLoad] = useState<ChangesLoad>({ kind: "loading" });
  const [asked, setAsked] = useState(0);
  const retry = useCallback(() => { setLoad({ kind: "loading" }); setAsked((was) => was + 1); }, []);
  useEffect(() => {
    let live = true;
    const read = () => void readLaneSummary(port, pipelineId).then((answer) => {
      if (!live) return;
      setLoad((current) => {
        if (current.kind !== "ready") return answer.ok ? { kind: "ready", summary: answer.value.summary } : { kind: "error", failure: answer };
        if (!answer.ok) return current;
        const { base, head, uncommitted } = answer.value.summary;
        return current.summary.head === head && current.summary.base === base && current.summary.uncommitted === uncommitted ? current : { kind: "ready", summary: answer.value.summary };
      });
    });
    read();
    window.addEventListener("focus", read);
    return () => {
      live = false;
      window.removeEventListener("focus", read);
    };
  }, [port, pipelineId, asked]);
  return { load, retry };
}

export type DiffEntry = { kind: "error"; failure: ReadFailure } | { kind: "ready"; file: FileDiff };

/** Each file's lines over the pair of commits last asked for. A file is read
    once for a pair; when the pair changes, its lines stay until the new ones
    are here. A file with no entry yet is loading. */
export function useLaneDiffs(port: FetchPort, pipelineId: string) {
  const [entries, setEntries] = useState<Readonly<Record<string, DiffEntry>>>({});
  const asked = useRef(new Map<string, string>());
  const read = useCallback((base: string, head: string, path: string) => {
    const pair = `${base}..${head}`;
    if (asked.current.get(path) === pair) return;
    asked.current.set(path, pair);
    void readLaneFile(port, pipelineId, base, head, path).then((answer) => {
      if (asked.current.get(path) !== pair) return;
      setEntries((all) => ({ ...all, [path]: answer.ok ? { kind: "ready", file: answer.value.file } : { kind: "error", failure: answer } }));
    });
  }, [port, pipelineId]);
  const again = useCallback((base: string, head: string, path: string) => {
    asked.current.delete(path);
    setEntries((all) => Object.fromEntries(Object.entries(all).filter(([held]) => held !== path)));
    read(base, head, path);
  }, [read]);
  return { entries, read, again };
}

export interface LaneStory {
  /** The lane's own record has answered, whatever it said. */
  settled: boolean;
  words: LaneWords | null;
  pictures: LanePicture[];
  /** The task the lane's files are read for; without one they have no address. */
  taskId: string | null;
}

/** The lane's words and pictures. They are a help, so a failed read only
    leaves them out. Read again when the branch moves. */
export function useLaneStory(port: FetchPort, pipelineId: string, head: string | null, files: readonly LaneChangeFile[]): LaneStory {
  const [lane, setLane] = useState<{ settled: boolean; pipeline: Pipeline | null }>({ settled: false, pipeline: null });
  const [album, setAlbum] = useState<readonly AlbumItem[] | null>(null);
  useEffect(() => {
    if (!head) return;
    let live = true;
    void readLane(port, pipelineId).then((answer) => {
      if (live) setLane((was) => ({ settled: true, pipeline: answer.ok && answer.value.pipeline ? answer.value.pipeline : was.pipeline }));
    });
    return () => { live = false; };
  }, [port, pipelineId, head]);
  const pipeline = lane.pipeline;
  const taskId = pipeline?.taskIds?.[0] ?? null;
  const asks = Boolean(pipeline && taskId && wantsTaskPictures(pipeline, files));
  useEffect(() => {
    if (!asks || !taskId) return;
    let live = true;
    void readTaskPictures(port, taskId).then((answer) => { if (live) setAlbum(answer.ok && Array.isArray(answer.value.items) ? answer.value.items : []); });
    return () => { live = false; };
  }, [port, asks, taskId, pipeline]);
  return useMemo(() => ({
    settled: lane.settled,
    words: pipeline ? laneWords(pipeline) : null,
    pictures: pipeline && taskId && head ? lanePictures({ pipeline, taskId, head, files, album: asks ? album : [] }) : [],
    taskId,
  }), [lane.settled, pipeline, taskId, head, files, album, asks]);
}
