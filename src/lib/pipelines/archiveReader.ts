import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { yieldToRuntime } from "@/lib/cooperative";
import { deepFreeze } from "@/lib/deepFreeze";
import { endLeasedHelper, leasedHelperInput, spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { collectionReadCache, rememberCollectionReadCache } from "@/lib/state/collectionReadCache";
import { StateSnapshotChangedError, type ReadVersion, type SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { redactBounded } from "@/lib/monitor/redact";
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
  __archiveWorkerFailure?: ArchiveWorkerFailure;
};
const pending = host.__archiveListReads ??= new Map();
const root = process.cwd();
const STDERR_TAIL = 2_000;
const WORKER_LIMIT_MS = 60_000;

export type ArchiveWorkerFailure = { since: string; detail: string };

/** The worker process failed to answer. The archive rows are unread, which
 * says nothing about whether they are sound. */
export class ArchiveWorkerError extends Error {
  constructor(detail: string) {
    super(`archive worker failed: ${detail}`);
    this.name = "ArchiveWorkerError";
  }
}

/** The failure that still stands: the next complete answer clears it. */
export function archiveWorkerFailure(): ArchiveWorkerFailure | null {
  return host.__archiveWorkerFailure ?? null;
}

function workerFailed(detail: string): ArchiveWorkerError {
  const error = new ArchiveWorkerError(detail);
  // Pollers repeat the same refusal; log each distinct one once.
  if (host.__archiveWorkerFailure?.detail !== detail) {
    console.error(`[pipelines archive] ${error.message}`);
    host.__archiveWorkerFailure = { since: new Date().toISOString(), detail };
  }
  return error;
}

/** The build output traces a copy of the worker's source without the modules
 * it imports, so the bundle wins wherever a build exists. */
export function archiveWorkerEntry(cwd = root): string {
  const bundle = path.join(cwd, ".next/server/archive-list-worker.js");
  return fs.existsSync(bundle) ? bundle : path.join(cwd, "src/lib/archiveList.worker.ts");
}

export type ArchiveRequest = { kind: "list" | "ownership" | "branch" } | { kind: "retirement"; now: number; idleMs: number };
type Budget = { signal?: AbortSignal; deadline?: number };

function launch(filename: string) {
  const child = spawnLeasedHelper("pipelines.archive-list", {
    command: process.execPath, args: [archiveWorkerEntry()], cwd: root,
    env: { ...process.env, LLV_STATE_DIR: path.dirname(filename), LLV_STATE_OWNER: "tool" },
  }, undefined, { input: true, stdout: "pipe", stderr: "pipe" });
  // The exit reports a broken input pipe with the worker's own status.
  child.stdio[3]?.on("error", () => {});
  const lines = createInterface({ input: child.stdout!, crlfDelay: Infinity })[Symbol.asyncIterator]();
  const helper = { filename, child, lines, closed: Promise.resolve(), stderr: "", timer: undefined as ReturnType<typeof setTimeout> | undefined };
  child.stderr!.setEncoding("utf8").on("data", (chunk: string) => { helper.stderr = (helper.stderr + chunk).slice(-STDERR_TAIL); });
  helper.closed = new Promise<void>(resolve => {
    child.once("error", error => { helper.stderr += error.message; resolve(); });
    child.once("close", () => resolve());
  });
  void helper.closed.then(() => {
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
  helper.stderr = "";
  const stop = () => endLeasedHelper(child);
  budget?.signal?.addEventListener("abort", stop, { once: true });
  const limit = Math.min(WORKER_LIMIT_MS, (budget?.deadline ?? Infinity) - performance.now());
  const timer = setTimeout(() => { timedOut = true; stop(); }, limit);
  try {
    const input = leasedHelperInput(child);
    input.write(JSON.stringify({ request, keys: keys ? [...keys] : null }) + "\n");
    let count = 0, start = performance.now();
    for (;;) {
      const { done, value: line } = await lines.next();
      if (done) await closed;
      budget?.signal?.throwIfAborted();
      if (timedOut) {
        // A caller's own shorter deadline says nothing about the worker.
        if (limit < WORKER_LIMIT_MS) throw new ArchiveWorkerError("caller deadline reached");
        throw workerFailed(`no complete answer in ${WORKER_LIMIT_MS / 1000} s`);
      }
      if (done) {
        const stderr = redactBounded(helper.stderr, STDERR_TAIL);
        throw workerFailed(`exited with ${child.signalCode ?? child.exitCode ?? "no status"}${stderr ? `: ${stderr}` : ""}`);
      }
      const row = JSON.parse(line) as Row | { count: number } | { error: string };
      if ("error" in row) throw new Error(row.error);
      if ("count" in row) {
        if (row.count !== count) throw new Error("incomplete archive list");
        reusable = true;
        delete host.__archiveWorkerFailure;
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
