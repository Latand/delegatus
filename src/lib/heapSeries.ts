import { cacheSizes } from "./cacheTelemetry";
import { activeDrain } from "./selfUpdate/drain";
import { activeRestartGate } from "./selfUpdate/restartGate";
import { withViewerOperation } from "./viewerLoopMonitor";
import { statePath } from "./configDir";
import { initializeStateCollections, readStateCollectionRows, SqliteStateCollection } from "./state/sqliteStateStore";
import { servingHeapDiagnostics } from "./heapDiagnostics";
import { readHeapSeriesMemory } from "./heapSeriesMemory";

export const HEAP_SERIES_INTERVAL_MS = 10 * 60_000;
export const HEAP_SERIES_RETENTION_MS = 7 * 24 * 60 * 60_000;
export const HEAP_SERIES_MAX_ROWS = 1008;
export const HEAP_SERIES_MAX_ROW_BYTES = 64 * 1024;
const COLLECTION = "heap_series";
const MAINTENANCE = "heap_series_maintenance";
const COLLECTION_INTERVAL_MS = 2 * 60 * 60_000;
type CollectionAttempt = { id: string; at: number };
const TYPES = ["Subprocess", "AsyncFunctionGenerator", "Promise", "Object", "Array", "string", "Function", "Timeout"];
export interface HeapSeriesRow {
  id: string; at: number; pid: number; uptimeSeconds: number;
  censusAt: string; heapSize: number; extraMemorySize: number; rss: number;
  cached?: boolean;
  cacheOwners?: Record<string, { count: number; bytes: number; unmeasured: number }>;
  censusMs: number; gc: unknown; types: Record<string, number>; attribution: unknown;
  /** Added to new samples; older retained rows predate the breakdown. */
  heapUsed?: number | null; heapCapacity?: number | null; heapTotal?: number | null; external?: number | null; arrayBuffers?: number | null;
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
    migrationId: "heap-series-v1", loadRecords: () => [], key: (row: HeapSeriesRow) => row.id },
    { collection: MAINTENANCE, schemaVersion: 1, migrationId: "heap-series-maintenance-v1",
      loadRecords: () => [], key: (row: CollectionAttempt) => row.id }]);
  const attempts = new SqliteStateCollection<CollectionAttempt>(filename, {
    collection: MAINTENANCE, schemaVersion: 1, busyMessage: "heap collection reservation is busy",
    key: row => row.id, clone: row => ({ ...row }), decode(value) {
      const row = value as CollectionAttempt;
      if (row?.id !== "full" || !Number.isSafeInteger(row.at)) throw new Error("invalid collection reservation");
      return row;
    },
  });
  const store = new SqliteStateCollection<HeapSeriesRow>(filename, { collection: COLLECTION, schemaVersion: 1,
    busyMessage: "heap history is busy", key: row => row.id, decode, clone: row => structuredClone(row) });
  return {
    // Spend the interval before entering the collector. Keep this singleton
    // independent of sample retention and of failures writing the next row.
    reserveCollection(at: number) {
      return attempts.boundedPatchAsync(2, tx => {
        const last = tx.get("full");
        if (last && at - last.at < COLLECTION_INTERVAL_MS) return false;
        tx.put({ id: "full", at });
        return true;
      }, 50);
    },
    append(row: HeapSeriesRow) {
      if (Buffer.byteLength(JSON.stringify(row)) > HEAP_SERIES_MAX_ROW_BYTES) throw new Error("heap series row budget exhausted");
      store.patchSync(db => {
        // Keep prior heap payloads out of the census. Only expired or excess
        // keys cross into the Viewer, including rows with legacy identifiers.
        const deleteKeys = db.query<{ row_key: string }, [string, string, number, number]>(`
          SELECT row_key FROM (
            SELECT row_key, json_extract(value_json,'$.at') AS at,
              row_number() OVER (ORDER BY json_extract(value_json,'$.at') DESC, row_order DESC) AS position
            FROM state_rows WHERE collection=? AND row_key<>?
          ) WHERE at<=? OR position>=?`
        ).all(COLLECTION, row.id, row.at - HEAP_SERIES_RETENTION_MS, HEAP_SERIES_MAX_ROWS).map(entry => entry.row_key);
        return { records: [row], deleteKeys };
      });
    },
    close() { attempts.close(); store.close(); },
  };
}

const shared = process as typeof process & { __delegatusHeapSeries?: { stop(): void; failures: number; lastSuccessAt: number | null } };

/** No timer reaches the runtime host; each sample reads this Viewer's heap. */
export function createHeapSeriesRecorder(deps: {
  now?(): number;
  maintenance?: {
    held(): boolean;
    reserve(at: number): Promise<boolean>;
    collect(current: () => boolean): Promise<HeapSeriesRow | null>;
  };
  sample(): Promise<HeapSeriesRow | null>; append(row: HeapSeriesRow): void;
  current(): boolean; schedule(work: () => void, ms: number): { unref?(): unknown };
  cancel(timer: { unref?(): unknown }): void;
}) {
  let stopped = false, timer: ReturnType<typeof deps.schedule> | undefined;
  const state = { failures: 0, lastSuccessAt: null as number | null, stop() { stopped = true; if (timer) deps.cancel(timer); } };
  const now = deps.now ?? Date.now;
  const owner = () => !stopped && deps.current();
  function schedule() {
    const due = now() + HEAP_SERIES_INTERVAL_MS;
    timer = deps.schedule(() => { void tick(due); }, HEAP_SERIES_INTERVAL_MS);
    timer.unref?.();
  }
  async function tick(due: number) {
    try {
      if (!owner()) return;
      const late = now() - due >= 100;
      const row = await deps.sample();
      if (!row || !owner()) return;
      deps.append(row);
      state.lastSuccessAt = row.at;
      const maintenance = deps.maintenance;
      if (late || !maintenance || !(row.censusMs <= 5000 && row.heapSize <= 24 * 1024 ** 3)) return;
      const deadline = now() + 100;
      const ready = () => owner() && now() >= due && now() < deadline && !maintenance.held();
      if (!ready() || !await maintenance.reserve(now()) || !ready()) return;
      const collected = await maintenance.collect(ready);
      if (collected && owner()) {
        deps.append(collected);
        state.lastSuccessAt = collected.at;
      }
    } catch { state.failures++; }
    finally { if (!stopped) schedule(); }
  }
  schedule();
  return state;
}

export function startServingHeapSeries(current: () => boolean) {
  if (shared.__delegatusHeapSeries) return;
  // Open lazily at the first tick. Diagnostics can never refuse readiness.
  let store: ReturnType<typeof createHeapSeriesStore> | undefined;
  const history = () => store ??= createHeapSeriesStore(statePath("state.sqlite"));
  shared.__delegatusHeapSeries = createHeapSeriesRecorder({
    current,
    maintenance: {
      held: () => !!activeDrain() || !!activeRestartGate(statePath("self-update", "auto-admission.json")),
      reserve: at => history().reserveCollection(at),
      async collect(ready) {
        const diagnostics = await servingHeapDiagnostics();
        if (!diagnostics || !ready()) return null;
        const answer = withViewerOperation("diagnostics.heap", () => diagnostics.stats(true, false));
        if (answer.status !== 200) throw new Error("heap collection unavailable");
        const sample = await sampleHeapSeries(answer.body);
        sample.id += "-full";
        return sample;
      },
    },
    schedule: (work, ms) => setTimeout(work, ms), cancel: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
    sample: async () => {
      const diagnostics = await servingHeapDiagnostics();
      if (!diagnostics) return null;
      const body = diagnostics.stats(false, false).body;
      return sampleHeapSeries(body);
    },
    append: row => history().append(row),
  });
}

/** Each source can be absent independently without discarding the census. */
export async function sampleHeapSeries(body: Record<string, unknown>): Promise<HeapSeriesRow> {
  const at = Date.now();
  const heap = body.heap as { heapSize: number; extraMemorySize: number; heapCapacity?: number };
  const memory = body.memoryUsage as Partial<NodeJS.MemoryUsage> & { rss: number };
  const counts = body.objectTypeCounts as Record<string, number>;
  const cached = body.cached === true;
  const full = !cached && (body.gc as { mode?: string } | undefined)?.mode === "full";
  const cacheOwners: NonNullable<HeapSeriesRow["cacheOwners"]> = Object.create(null);
  if (full) {
    // The telemetry registry bounds this list independently of the 64 detail rows.
    for (const row of cacheSizes().caches) {
      const total = cacheOwners[row.owner] ??= { count: 0, bytes: 0, unmeasured: 0 };
      total.count += row.count;
      total.bytes += row.bytes;
      total.unmeasured += row.unmeasured;
    }
  }
  return { id: `${at}-${process.pid}`, at, pid: process.pid, uptimeSeconds: process.uptime(), censusAt: body.at as string,
    heapSize: heap.heapSize, extraMemorySize: heap.extraMemorySize, rss: memory.rss,
    heapUsed: memory.heapUsed ?? null, heapCapacity: heap.heapCapacity ?? null, heapTotal: memory.heapTotal ?? null,
    external: memory.external ?? null, arrayBuffers: memory.arrayBuffers ?? null,
    memoryBreakdown: await readHeapSeriesMemory(),
    cached, censusMs: body.blockedMs as number, gc: cached ? { mode: "none", durationMs: 0 } : body.gc,
    ...(full ? { cacheOwners } : {}),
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
