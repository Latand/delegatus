import { MeasuredCache } from "../cacheTelemetry";

/**
 * Module-level caches must survive Next.js dev hot-reload, so they hang off
 * `globalThis`. Every scanner module gets its named Map through this helper.
 *
 * Invalidation conventions (same as the Python prototype):
 *  - size-keyed: value stored as [size, payload]; recompute when size differs;
 *  - mtime-keyed: for small JSON sidecar files;
 *  - append-only: needle scans remember how many bytes of each file were
 *    already searched and only scan the appended suffix.
 */
const store = globalThis as unknown as {
  __llvCaches?: Record<string, Map<string, unknown>>;
};

let suspended = false;

/** A scanner cache that can stand aside for one synchronous derivation. */
class ScannerCache<V> extends MeasuredCache<string, V> {
  override get(key: string): V | undefined { return suspended ? undefined : super.get(key); }
  override set(key: string, value: V): this { return suspended ? this : super.set(key, value); }
}

/** Runs one synchronous derivation that neither reads nor fills these caches. */
export function suspendScannerCaches<T>(work: () => T): T {
  const previous = suspended;
  suspended = true;
  try { return work(); } finally { suspended = previous; }
}

/** Drops every reading held for one file and its sidecar, whatever cache it is in. */
export function evictScannerFile(pathname: string): void {
  for (const cache of Object.values(store.__llvCaches ?? {})) {
    for (const key of [pathname, `activity:${pathname}`, `authoritative:${pathname}`, `${pathname.slice(0, -".jsonl".length)}.meta.json`]) cache.delete(key);
  }
}

/** The first owner may supply an incremental or O(1) estimator for its named cache. */
export function globalCache<V>(name: string, measure?: (value: V, key: string) => number, basis?: string): Map<string, V> {
  store.__llvCaches ??= {};
  store.__llvCaches[name] ??= new ScannerCache(name, "scanner/caches", measure, basis);
  return store.__llvCaches[name] as Map<string, V>;
}
