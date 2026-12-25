"use client";

import { useMemo, useSyncExternalStore } from "react";

/*
 * What the reading of a cloud conversation knows that the pipeline record does
 * not: when its last step happened, and whether the steps on screen are only as
 * of an earlier read. The feed that reads writes it; the header over it, the
 * phone's bar and the open agents' list read it. Kept in memory, for as long as
 * the conversation is mounted.
 */

export interface CloudRead {
  /** Epoch ms of the newest step read; null while none is known. */
  lastStepAt: number | null;
  /** Reads are late or refused: nothing newer than the steps on screen is known. */
  stale: boolean;
}

const reads = new Map<string, CloudRead>();
const listeners = new Set<() => void>();
/** Changes only when the set of late conversations does, so a list does not redraw on every read. */
let staleKey = "";

const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };

export function publishCloudRead(path: string, read: CloudRead | null): void {
  const held = reads.get(path);
  if (read ? held && held.lastStepAt === read.lastStepAt && held.stale === read.stale : !held) return;
  if (read) reads.set(path, read);
  else reads.delete(path);
  staleKey = [...reads].filter(([, value]) => value.stale).map(([key]) => key).sort().join("\n");
  for (const listener of listeners) listener();
}

export function useCloudRead(path: string | null): CloudRead | null {
  const read = () => (path === null ? null : reads.get(path) ?? null);
  return useSyncExternalStore(subscribe, read, () => null);
}

/** The cloud conversations whose reads are late or refused now. */
export function useStaleCloudPaths(): ReadonlySet<string> {
  const key = useSyncExternalStore(subscribe, () => staleKey, () => "");
  return useMemo(() => new Set(key ? key.split("\n") : []), [key]);
}
