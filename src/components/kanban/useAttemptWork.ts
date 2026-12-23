"use client";

import { useEffect, useRef, useState } from "react";

import type { TranscriptWork } from "@/lib/board/attemptWork";

/** An attempt that has not settled is read again after this long on the board's clock. */
export const WORK_REFRESH_MS = 30_000;
/** Identities, and task ids, one request carries; the route refuses more. */
export const WORK_BATCH = 32;

export interface WantedWork {
  /** The conversation id or transcript path the attempt recorded. */
  identity: string;
  /** The attempt is over, so its transcript will not gain turns that belong to it. */
  settled: boolean;
}

/** `null`: the server has no readable transcript for the identity, or the read failed. */
export type WorkRead = { at: number; work: TranscriptWork | null };

export interface WorkBatchRequest { identities: string[]; taskIds: string[] }
export interface WorkBatchAnswer {
  work: Record<string, TranscriptWork | null>;
  /** Per task: its durable first start; `null` for a task the caller may not read or that does not exist. */
  tasks: Record<string, { firstStartedAtMs: number | null } | null>;
}
export type WorkLoader = (request: WorkBatchRequest, signal: AbortSignal) => Promise<WorkBatchAnswer>;

export const loadChartWork: WorkLoader = async ({ identities, taskIds }, signal) => {
  const query = new URLSearchParams();
  for (const identity of identities) query.append("conversationId", identity);
  for (const taskId of taskIds) query.append("taskId", taskId);
  const response = await fetch(`/api/board/work-time?${query}`, { signal });
  if (!response.ok) throw new Error(`work-time ${response.status}`);
  const body = await response.json() as Partial<WorkBatchAnswer>;
  return { work: body.work ?? {}, tasks: body.tasks ?? {} };
};

export interface ChartWork {
  reads: ReadonlyMap<string, WorkRead>;
  /** A task's first start in ms, or null when the server answered and no start is recorded. Absent until the first answer. */
  starts: ReadonlyMap<string, number | null>;
}

function chunks<T>(items: readonly T[]): T[][] {
  const out: T[][] = [];
  for (let index = 0; index < items.length; index += WORK_BATCH) out.push(items.slice(index, index + WORK_BATCH));
  return out;
}

/**
 * The turn windows of the transcripts behind the chart, and each shown task's
 * first start. A settled attempt is read once; a running one again every 30 s of
 * the board's clock. The attempts and tasks due in a step go to the server in
 * requests of at most 32 each, one after another, so a chart of any size costs a
 * handful of requests and never runs two reads at once. A failed or unread answer
 * keeps what was known and is retried on the same schedule, so a refusing server
 * is asked twice a minute, not on every render. `reads` has no entry for an
 * identity until its first answer arrives; a task's start is durable, so a number
 * is never asked again.
 */
export function useAttemptWork(wanted: readonly WantedWork[], wantedTasks: readonly string[], nowMs: number, load: WorkLoader = loadChartWork): ChartWork {
  const [reads, setReads] = useState<ReadonlyMap<string, WorkRead>>(() => new Map());
  const [starts, setStarts] = useState<ReadonlyMap<string, number | null>>(() => new Map());
  const asked = useRef(new Map<string, number>());
  const askedTasks = useRef(new Map<string, { at: number; settled: boolean }>());
  const lifetime = useRef<AbortController | null>(null);
  useEffect(() => {
    lifetime.current = new AbortController();
    const questions = asked.current, tasks = askedTasks.current;
    return () => { lifetime.current?.abort(); questions.clear(); tasks.clear(); };
  }, []);
  // The schedule runs on the board's clock in 30 s steps, so a tick inside a step asks nothing.
  const step = Math.floor(nowMs / WORK_REFRESH_MS);
  const key = JSON.stringify([[...new Map(wanted.map(item => [item.identity, item.settled])).entries()].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0), [...new Set(wantedTasks)].sort()]);
  useEffect(() => {
    const signal = lifetime.current?.signal;
    if (!signal) return;
    const at = step * WORK_REFRESH_MS;
    const [identityEntries, taskEntries] = JSON.parse(key) as [Array<[string, boolean]>, string[]];
    const due: string[] = [], dueTasks: string[] = [];
    for (const [identity, settled] of identityEntries) {
      const askedAt = asked.current.get(identity);
      if (askedAt !== undefined && (settled || at - askedAt < WORK_REFRESH_MS)) continue;
      asked.current.set(identity, at);
      due.push(identity);
    }
    for (const taskId of taskEntries) {
      const previous = askedTasks.current.get(taskId);
      if (previous && (previous.settled || at - previous.at < WORK_REFRESH_MS)) continue;
      askedTasks.current.set(taskId, { at, settled: false });
      dueTasks.push(taskId);
    }
    if (!due.length && !dueTasks.length) return;
    const identityBatches = chunks(due), taskBatches = chunks(dueTasks);
    const requests = Math.max(identityBatches.length, taskBatches.length);
    void (async () => {
      for (let index = 0; index < requests; index++) {
        const request: WorkBatchRequest = { identities: identityBatches[index] ?? [], taskIds: taskBatches[index] ?? [] };
        let answer: WorkBatchAnswer | null = null;
        try { answer = await load(request, signal); } catch { answer = null; }
        if (signal.aborted) return;
        if (!answer) {
          // A failed request keeps what was known and asks again at the next step, settled or not.
          for (const identity of request.identities) asked.current.delete(identity);
          for (const taskId of request.taskIds) askedTasks.current.delete(taskId);
          setReads(current => {
            const next = new Map(current);
            for (const identity of request.identities) next.set(identity, { at, work: current.get(identity)?.work ?? null });
            return next;
          });
          continue;
        }
        const reply = answer;
        // An unread answer (the file moved, was too large or could not be read through) is no evidence: it never replaces a value
        // that was known, and the identity is asked again at the next step even when its attempt has settled.
        for (const identity of request.identities) {
          const work = reply.work[identity] ?? null;
          if (work && !work.complete) asked.current.delete(identity);
        }
        setReads(current => {
          const next = new Map(current);
          for (const identity of request.identities) {
            const work = reply.work[identity] ?? null;
            const known = current.get(identity)?.work;
            next.set(identity, { at, work: !!work && !work.complete && known?.complete ? known : work });
          }
          return next;
        });
        // A task that exists with no recorded start is asked again at the next step; a refused or absent one, and a number, are final.
        for (const taskId of request.taskIds) {
          const start = reply.tasks[taskId]?.firstStartedAtMs ?? null;
          askedTasks.current.set(taskId, { at, settled: !reply.tasks[taskId] || start !== null });
        }
        setStarts(current => {
          const next = new Map(current);
          for (const taskId of request.taskIds) {
            const start = reply.tasks[taskId]?.firstStartedAtMs ?? null;
            // A start already known is durable: a later answer never replaces it with unknown.
            if (typeof current.get(taskId) === "number" && start === null) continue;
            next.set(taskId, start);
          }
          return next;
        });
      }
    })();
  }, [key, step, load]);
  return { reads, starts };
}
