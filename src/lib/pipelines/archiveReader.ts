import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { yieldToRuntime } from "@/lib/cooperative";
import { deepFreeze } from "@/lib/deepFreeze";
import { endLeasedHelper, leasedHelperInput, spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { collectionReadCache, rememberCollectionReadCache } from "@/lib/state/collectionReadCache";
import { StateSnapshotChangedError, type ReadVersion, type SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { ArchivedLane } from "./archiveList";
import type { Pipeline } from "./types";

type Row = { key: string; order: number; lane: ArchivedLane | null; bytes: number };
type Projection = { version: ReadVersion; bytes: number; records: Map<string, Row>; lanes: readonly ArchivedLane[] };
type Store = SqliteStateCollection<Pipeline>;
type Helper = ReturnType<typeof launch>;
const host = globalThis as typeof globalThis & {
  __archiveListReads?: Map<string, Promise<Projection>>;
  __idleArchiveHelper?: Helper;
};
const pending = host.__archiveListReads ??= new Map();
const root = process.cwd();

export type ArchiveRequest = { kind: "list" | "ownership" | "branch" } | { kind: "retirement"; now: number; idleMs: number };
type Budget = { signal?: AbortSignal; deadline?: number };

function launch(filename: string) {
  const source = path.join(root, "src/lib/archiveList.worker.ts");
  const bundle = path.join(root, ".next/server/archive-list-worker.js");
  const entry = fs.existsSync(source) ? source : bundle;
  const child = spawnLeasedHelper("pipelines.archive-list", {
    command: process.execPath, args: [entry], cwd: root,
    env: { ...process.env, LLV_STATE_DIR: path.dirname(filename), LLV_STATE_OWNER: "tool" },
  }, undefined, { input: true, stdout: "pipe" });
  child.stdio[3]?.on("error", () => endLeasedHelper(child));
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const closed = new Promise<void>(resolve => {
    child.once("error", () => resolve());
    child.once("close", () => resolve());
  });
  const helper = { filename, child, lines, closed, timer: undefined as ReturnType<typeof setTimeout> | undefined };
  void closed.then(() => {
    clearTimeout(helper.timer);
    if (host.__idleArchiveHelper === helper) delete host.__idleArchiveHelper;
  });
  return helper;
}

export async function closeIdleArchiveHelper() {
  const helper = host.__idleArchiveHelper;
  if (!helper) return;
  delete host.__idleArchiveHelper;
  clearTimeout(helper.timer);
  helper.child.ref();
  endLeasedHelper(helper.child);
  await helper.closed;
}

// Keep one idle interpreter for bursts of deltas. It holds no open snapshot.
// Concurrent requests never queue behind an unrelated archive read.
function acquire(filename: string) {
  const idle = host.__idleArchiveHelper;
  if (!idle) return launch(filename);
  delete host.__idleArchiveHelper;
  clearTimeout(idle.timer);
  if (idle.filename !== filename || idle.child.exitCode !== null || idle.child.signalCode !== null) {
    endLeasedHelper(idle.child);
    return launch(filename);
  }
  idle.child.ref();
  return idle;
}

async function project(filename: string, keys: Set<string> | null, request: ArchiveRequest,
  accept: (row: Row & { value?: unknown }, bytes: number) => void, budget?: Budget) {
  const helper = acquire(filename);
  const { child, lines, closed } = helper;
  let reusable = false;
  let timedOut = false;
  const stop = () => endLeasedHelper(child);
  budget?.signal?.addEventListener("abort", stop, { once: true });
  const timer = setTimeout(() => { timedOut = true; stop(); },
    Math.min(60_000, (budget?.deadline ?? Infinity) - performance.now()));
  try {
    const input = leasedHelperInput(child);
    input.write(JSON.stringify({ request, keys: keys ? [...keys] : null }) + "\n");
    let count = 0, start = performance.now();
    for (;;) {
      const { done, value: line } = await lines.next();
      budget?.signal?.throwIfAborted();
      if (timedOut) throw new Error("archive worker exceeded its deadline");
      if (done) throw new Error("archive worker failed");
      const row = JSON.parse(line) as Row | { count: number } | { error: string };
      if ("error" in row) throw new Error(row.error);
      if ("count" in row) {
        if (row.count !== count) throw new Error("incomplete archive list");
        reusable = true;
        return;
      }
      if (typeof row.key !== "string" || !Number.isSafeInteger(row.order)
        || (keys && !keys.has(row.key))) throw new Error("invalid archive row");
      accept(row, line.length * 2);
      count++;
      if (performance.now() - start >= 8) { await yieldToRuntime(); start = performance.now(); }
    }
  } finally {
    budget?.signal?.removeEventListener("abort", stop);
    clearTimeout(timer);
    if (reusable && process.env.LLV_STATE_OWNER === "viewer" && !host.__idleArchiveHelper) {
      host.__idleArchiveHelper = helper;
      unrefLeasedHelper(child);
      helper.timer = setTimeout(() => {
        if (host.__idleArchiveHelper === helper) delete host.__idleArchiveHelper;
        endLeasedHelper(child);
      }, 60_000);
      helper.timer.unref();
    } else {
      stop();
      await closed;
    }
  }
}

export function archiveEvidence<T>(filename: string, request: ArchiveRequest, budget?: Budget) {
  return async (keys: Set<string>) => {
    const values = new Map<string, T>();
    await project(filename, keys, request, row => {
      if (!("value" in row) || values.has(row.key)) throw new Error("invalid archive evidence");
      values.set(row.key, row.value as T);
    }, budget);
    if (values.size !== keys.size) throw new StateSnapshotChangedError();
    return values;
  };
}

function snapshot(store: Store) {
  const read = store.projectionSnapshot();
  const key = JSON.stringify([store.filename, read.identity, "pipelines_archive", "list-v1", read.authority]);
  const slot = collectionReadCache<Projection>(key, true);
  return { ...read, key, slot };
}

/** Synchronous admission can only verify an already prepared result. */
export function currentArchive(store: Store) {
  const read = snapshot(store);
  const cached = read.slot.value;
  if (!cached) throw new StateSnapshotChangedError();
  store.projectionSnapshot(cached.version);
  return cached;
}

export async function readArchive(store: Store, retry?: { key: string; result: Projection }): Promise<readonly ArchivedLane[]> {
  const read = snapshot(store);
  const prior = retry?.key === read.key ? retry.result : read.slot.value;
  const version = read.version;
  if (prior && prior.version.revision === version.revision && prior.version.schema_version === version.schema_version
    && prior.version.archiveClock === version.archiveClock && prior.version.archiveSchema === version.archiveSchema) return prior.lanes;
  // Active updates also move the evidence clock. Join a fill already in
  // flight and verify its original clock before handing anyone the result.
  const key = read.key;
  const fill = async (): Promise<Projection> => {
    const keys = prior ? await read.changes(prior.version) : null;
    if (prior && keys?.size === 0) return { ...prior, version };
    const records = new Map(keys ? prior?.records : undefined);
    if (keys) for (const id of keys) records.delete(id);
    await project(store.filename, keys, { kind: "list" }, (row, bytes) => {
      if (records.has(row.key) || (row.lane !== null && row.key !== row.lane?.id)) throw new Error("invalid archive list row");
      row.bytes = bytes;
      deepFreeze(row.lane);
      records.set(row.key, row);
    });
    let bytes = 0;
    for (const row of records.values()) bytes += row.bytes;
    const lanes = [...records.values()].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
      .flatMap(row => row.lane ? [row.lane] : []);
    return { version, records, bytes, lanes: Object.freeze(lanes) };
  };
  const existing = pending.get(key);
  const work = existing ?? withViewerOperation("pipelines.archive-list", fill);
  if (!existing) pending.set(key, work);
  let result: Projection;
  try { result = await work; }
  finally { if (pending.get(key) === work) pending.delete(key); }
  try {
    read.assertCurrent();
    store.projectionSnapshot(result.version);
  } catch (error) {
    // Keep an unverified fill private. Both the producer and a later joiner
    // can resume at its clock, sharing the same single repair pass.
    if (retry || !(error instanceof StateSnapshotChangedError)) throw error;
    return readArchive(store, { key, result });
  }
  rememberCollectionReadCache(collectionReadCache<Projection>(key, true), result, result.bytes);
  return result.lanes;
}
