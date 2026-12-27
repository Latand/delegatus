import fs from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";
import { yieldToRuntime } from "@/lib/cooperative";
import { deepFreeze } from "@/lib/deepFreeze";
import { endLeasedHelper, leasedHelperInput, spawnLeasedHelper } from "@/lib/helperLease";
import { collectionReadCache, rememberCollectionReadCache } from "@/lib/state/collectionReadCache";
import { StateSnapshotChangedError, type ReadVersion, type SqliteStateCollection } from "@/lib/state/sqliteStateStore";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { ArchivedLane } from "./archiveList";
import type { Pipeline } from "./types";

type Row = { key: string; order: number; lane: ArchivedLane | null; bytes: number };
type Projection = { version: ReadVersion; bytes: number; records: Map<string, Row>; lanes: readonly ArchivedLane[] };
type Store = SqliteStateCollection<Pipeline>;
const host = globalThis as typeof globalThis & { __archiveListReads?: Map<string, Promise<Projection>> };
const pending = host.__archiveListReads ??= new Map();
const root = process.cwd();

async function project(filename: string, keys: Set<string> | null, records: Map<string, Row>) {
  const source = path.join(root, "src/lib/archiveList.worker.ts");
  const bundle = path.join(root, ".next/server/archive-list-worker.js");
  const entry = fs.existsSync(source) ? source : bundle;
  const child = spawnLeasedHelper("pipelines.archive-list", {
    command: process.execPath, args: [entry], cwd: root,
    env: { ...process.env, LLV_STATE_DIR: path.dirname(filename), LLV_STATE_OWNER: "tool" },
  }, undefined, { input: true, stdout: "pipe" });
  const closed = new Promise(resolve => {
    child.once("error", () => resolve(null));
    child.once("close", resolve);
  });
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; endLeasedHelper(child); }, 60_000);
  try {
    const input = leasedHelperInput(child);
    input.on("error", () => endLeasedHelper(child));
    input.end(JSON.stringify(keys ? [...keys] : null));
    let count = 0, complete = false, start = performance.now();
    for await (const line of createInterface({ input: child.stdout!, crlfDelay: Infinity })) {
      if (complete) throw new Error("unexpected archive list data");
      const row = JSON.parse(line) as Row | { count: number };
      if ("count" in row) {
        if (row.count !== count) throw new Error("incomplete archive list");
        complete = true;
        continue;
      }
      if (typeof row.key !== "string" || !Number.isSafeInteger(row.order) || records.has(row.key)
        || (keys && !keys.has(row.key)) || (row.lane !== null && row.key !== row.lane?.id)) throw new Error("invalid archive list row");
      row.bytes = line.length * 2;
      deepFreeze(row.lane);
      records.set(row.key, row);
      count++;
      if (performance.now() - start >= 8) { await yieldToRuntime(); start = performance.now(); }
    }
    const code = await closed;
    if (timedOut) throw new Error("archive list worker exceeded its deadline");
    if (code !== 0 || !complete) throw new Error("archive list worker failed");
  } finally {
    clearTimeout(timer);
    endLeasedHelper(child);
    await closed;
  }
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

export async function readArchive(store: Store) {
  const read = snapshot(store);
  const prior = read.slot.value;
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
    await project(store.filename, keys, records);
    let bytes = 0;
    for (const row of records.values()) bytes += row.bytes;
    const lanes = [...records.values()].sort((a, b) => a.order - b.order || a.key.localeCompare(b.key))
      .flatMap(row => row.lane ? [row.lane] : []);
    return { version, records, bytes, lanes: Object.freeze(lanes) };
  };
  const existing = pending.get(key);
  const work = existing ?? withViewerOperation("pipelines.archive-list", async () => {
    const result = await fill();
    read.assertCurrent();
    rememberCollectionReadCache(collectionReadCache<Projection>(read.key, true), result, result.bytes);
    return result;
  });
  if (!existing) pending.set(key, work);
  try {
    const result = await work;
    read.assertCurrent();
    if (existing) store.projectionSnapshot(result.version);
    return result.lanes;
  } finally { if (!existing) pending.delete(key); }
}
