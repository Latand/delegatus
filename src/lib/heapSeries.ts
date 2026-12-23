import { join } from "node:path";
import { stat, writeFile } from "node:fs/promises";
import { activeDrain } from "./selfUpdate/drain";
import { activeRestartGate } from "./selfUpdate/restartGate";
import { withViewerOperation } from "./viewerLoopMonitor";
import { cacheSizes } from "./cacheTelemetry";
import { statePath } from "./configDir";
import { initializeStateCollections, readStateCollectionRows, SqliteStateCollection } from "./state/sqliteStateStore";
import { servingHeapDiagnostics } from "./heapDiagnostics";
import { readHeapSeriesMemory } from "./heapSeriesMemory";

export const HEAP_SERIES_INTERVAL_MS = 10 * 60_000;
export const HEAP_FULL_GC_INTERVAL_MS = 2 * 60 * 60_000;
const MAX_LAG_MS = 100;
export const HEAP_SERIES_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const HEAP_SERIES_MAX_ROWS = 1008;
export const HEAP_SERIES_MAX_ROW_BYTES = 64 * 1024;
const COLLECTION = "heap_series";
const TYPES = ["Subprocess", "AsyncFunctionGenerator", "Promise", "Object", "Array", "string", "Function", "Timeout"];
export interface HeapSeriesRow {
  id: string; at: number; pid: number; uptimeSeconds: number;
  censusAt: string; heapSize: number; extraMemorySize: number; rss: number;
  censusMs: number; gc: unknown; types: Record<string, number>; attribution: unknown;
  /** Added to new samples; older retained rows predate the breakdown. */
  heapUsed?: number; cacheOwners?: ReturnType<typeof cacheOwnerTotals>;
  heapCapacity?: number | null; heapTotal?: number | null; external?: number | null; arrayBuffers?: number | null;
  memoryBreakdown?: Awaited<ReturnType<typeof readHeapSeriesMemory>> | null;
}
const decode = (value: unknown): HeapSeriesRow | null => {
  const row = value as HeapSeriesRow;
  return row && typeof row.id === "string" && Number.isFinite(row.at) ? {
    heapCapacity: null, heapTotal: null, external: null, arrayBuffers: null, memoryBreakdown: null, ...row,
  } : null;
};

/** Initialized only after the Viewer has its state startup fence. */
export function createHeapSeriesStore(filename: string) {
  initializeStateCollections(filename, [{ collection: COLLECTION, schemaVersion: 1,
    migrationId: "heap-series-v1", loadRecords: () => [], key: (row: HeapSeriesRow) => row.id }]);
  const store = new SqliteStateCollection<HeapSeriesRow>(filename, { collection: COLLECTION, schemaVersion: 1,
    busyMessage: "heap history is busy", key: row => row.id, decode, clone: row => structuredClone(row) });
  return {
    append(row: HeapSeriesRow) {
      if (Buffer.byteLength(JSON.stringify(row)) > HEAP_SERIES_MAX_ROW_BYTES) throw new Error("heap series row budget exhausted");
      store.patchSync(db => {
        // The series writer keys every row by milliseconds and pid. Prune
        // from the covering primary key without decoding up to 63 MiB of
        // historical payloads immediately before measuring the live heap.
        const keys = db.query<{ row_key: string }, [string, string]>(
          "SELECT row_key FROM state_rows WHERE collection = ? AND row_key <> ?",
        ).all(COLLECTION, row.id);
        const rows = keys.map(({ row_key: id }) => {
          const stamp = /^(\d+)-\d+$/.exec(id);
          const at = stamp ? Number(stamp[1]) : db.query<{ at: number }, [string, string]>(
            "SELECT json_extract(value_json, '$.at') AS at FROM state_rows WHERE collection = ? AND row_key = ?",
          ).get(COLLECTION, id)?.at ?? 0;
          return { id, at };
        }).sort((a, b) => b.at - a.at);
        const deleteKeys = rows.filter((prior, index) => prior.at <= row.at - HEAP_SERIES_RETENTION_MS || index >= HEAP_SERIES_MAX_ROWS - 1).map(prior => prior.id);
        return { records: [row], deleteKeys };
      });
    },
    close: () => store.close(),
  };
}

const shared = process as typeof process & { __delegatusHeapSeries?: { stop(): void; failures: number; lastSuccessAt: number | null } };

/** The single traffic owner spends the interval before entering Bun. A crash
 * or a failed append must not trigger another pause on the next boot. */
export async function sampleFullGc(
  prior: HeapSeriesRow, current: () => boolean,
  { directory = statePath(), diagnostics = servingHeapDiagnostics, now = Date.now, monotonic = () => performance.now() }: {
    directory?: string; diagnostics?: typeof servingHeapDiagnostics; now?: () => number; monotonic?: () => number;
  } = {},
) {
  // Bun.gc(true) is synchronous and cannot be interrupted. Limit admission
  // using the cost of the just-completed walk and the size of its heap.
  if (!(prior.censusMs <= 5000 && prior.heapSize <= 24 * 1024 ** 3)) return null;
  const marker = join(directory, "heap-series-gc-attempt");
  const started = monotonic();
  const ready = () => current() && !activeDrain(join(directory, "self-update", "auto-drain.json"), now())
    && !activeRestartGate(join(directory, "self-update", "auto-admission.json"), now())
    && monotonic() - started < MAX_LAG_MS;
  if (!ready()) return null;
  const last = await stat(marker).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (last && now() - last.mtimeMs < HEAP_FULL_GC_INTERVAL_MS) return null;
  const source = await diagnostics();
  if (!source) return null;
  // Yield a turn after the ordinary census (including its WeakRef reads).
  await new Promise(resolve => setTimeout(resolve, 10));
  if (!ready()) return null;
  await writeFile(marker, "full", { mode: 0o600, flag: last ? "w" : "wx" });
  if (!ready()) return null;
  const answer = withViewerOperation("diagnostics.heap", () => source.stats(true, false));
  if (answer.status !== 200) throw new Error("full heap census unavailable");
  return sampleHeapSeries(answer.body);
}

/** No timer reaches the runtime host; each sample reads this Viewer's heap. */
export function createHeapSeriesRecorder(deps: {
  sample(): Promise<HeapSeriesRow | null>; append(row: HeapSeriesRow): void;
  fullGc?(prior: HeapSeriesRow, current: () => boolean): Promise<HeapSeriesRow | null>;
  monotonic?(): number;
  current(): boolean; schedule(work: () => void, ms: number): { unref?(): unknown };
  cancel(timer: { unref?(): unknown }): void;
}) {
  let stopped = false, timer: ReturnType<typeof deps.schedule> | undefined;
  const state = { failures: 0, lastSuccessAt: null as number | null, stop() { stopped = true; if (timer) deps.cancel(timer); } };
  const current = () => !stopped && deps.current();
  const clock = deps.monotonic ?? (() => performance.now());
  const schedule = () => {
    const due = clock() + HEAP_SERIES_INTERVAL_MS;
    timer = deps.schedule(() => { void tick(clock() - due); }, HEAP_SERIES_INTERVAL_MS);
    timer.unref?.();
  };
  const tick = async (lagMs: number) => {
    try {
      if (current()) {
        const row = await deps.sample();
        if (row && current()) {
          deps.append(row);
          state.lastSuccessAt = row.at;
          if (deps.fullGc && lagMs < MAX_LAG_MS && current()) {
            const full = await deps.fullGc(row, current);
            if (full && current()) { deps.append(full); state.lastSuccessAt = full.at; }
          }
        }
      }
    } catch { state.failures++; }
    if (!stopped) schedule();
  };
  schedule();
  return state;
}

export function startServingHeapSeries(current: () => boolean) {
  if (shared.__delegatusHeapSeries) return;
  // Open lazily at the first tick. Diagnostics can never refuse readiness.
  let store: ReturnType<typeof createHeapSeriesStore> | undefined;
  shared.__delegatusHeapSeries = createHeapSeriesRecorder({
    current, fullGc: sampleFullGc,
    schedule: (work, ms) => setTimeout(work, ms), cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    sample: async () => {
      const diagnostics = await servingHeapDiagnostics();
      if (!diagnostics) return null;
      const body = diagnostics.stats(false, false).body;
      return sampleHeapSeries(body);
    },
    append: row => { store ??= createHeapSeriesStore(statePath("state.sqlite")); store.append(row); },
  });
}

// The detailed series list stops at 64 cache names. Include every registered
// owner in the post-GC totals, even when its individual caches are omitted.
function cacheOwnerTotals() {
  const { caches, omitted } = cacheSizes();
  const owners = new Map<string, { count: number; bytes: number; unmeasured: number }>();
  for (const cache of caches) {
    const row = owners.get(cache.owner) ?? { count: 0, bytes: 0, unmeasured: 0 };
    row.count += cache.count;
    row.bytes += cache.bytes;
    row.unmeasured += cache.unmeasured;
    owners.set(cache.owner, row);
  }
  return { owners: Object.fromEntries(owners), omitted };
}

/** Each source can be absent independently without discarding the census. */
export async function sampleHeapSeries(body: Record<string, unknown>): Promise<HeapSeriesRow> {
  const at = Date.now();
  const heap = body.heap as { heapSize: number; extraMemorySize: number; heapCapacity?: number };
  const memory = body.memoryUsage as Partial<NodeJS.MemoryUsage> & { rss: number };
  const counts = body.objectTypeCounts as Record<string, number>;
  // An ordinary read can reuse a full census for 30 seconds. Only a
  // fresh collection has a contemporaneous heapUsed and owner breakdown.
  const full = body.cached === false && (body.gc as { mode?: string })?.mode === "full";
  return { ...(full ? { heapUsed: memory.heapUsed, cacheOwners: cacheOwnerTotals() } : {}),
    id: `${at}-${process.pid}`, at, pid: process.pid, uptimeSeconds: process.uptime(), censusAt: body.at as string,
    heapSize: heap.heapSize, extraMemorySize: heap.extraMemorySize, rss: memory.rss,
    heapCapacity: heap.heapCapacity ?? null, heapTotal: memory.heapTotal ?? null,
    external: memory.external ?? null, arrayBuffers: memory.arrayBuffers ?? null,
    memoryBreakdown: await readHeapSeriesMemory(),
    censusMs: body.blockedMs as number, gc: body.gc,
    types: Object.fromEntries(TYPES.map(type => [type, counts[type] ?? 0])), attribution: body.attribution };
}

/** Reading never initializes a collection or writes a sample. */
export function readHeapSeries(filename = statePath("state.sqlite"), now = Date.now()) {
  const samples = (readStateCollectionRows(filename, COLLECTION) ?? []).map(decode)
    .filter((row): row is HeapSeriesRow => row !== null && row.at > now - HEAP_SERIES_RETENTION_MS)
    .sort((a, b) => a.at - b.at).slice(-HEAP_SERIES_MAX_ROWS);
  const recorder = shared.__delegatusHeapSeries;
  return { mode: "series", intervalMs: HEAP_SERIES_INTERVAL_MS, retentionMs: HEAP_SERIES_RETENTION_MS,
    maxRows: HEAP_SERIES_MAX_ROWS, maxRowBytes: HEAP_SERIES_MAX_ROW_BYTES,
    recorder: { started: !!recorder, failures: recorder?.failures ?? 0, lastSuccessAt: recorder?.lastSuccessAt ?? null }, samples };
}
