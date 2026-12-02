/*
 * A pass that removed nothing and failed waits out a growing back-off
 * (passLedger.ts). The wait ends early only for a disk that got worse since that
 * pass (docs/design/background-maintenance.md).
 */
import type { DiskPressure } from "@/lib/state/diskPressure";

/** What the volumes read when a pass failed. */
export type DiskBaseline = {
  episode: string | null;
  volumes: { volume: string; critical: boolean; freeBytes: number | null }[];
};

/** Between a failed pass and the next one a worsening disk may ask for, except
 * the first time a volume turns critical. */
export const WORSENED_SPACING_MS = 15 * 60_000;
/** A critical volume is below this part of its capacity, or below the report's
 * critical mark on a large one (diskPressure.ts). */
const CRITICAL_PART = 0.02;
/** A critical volume has spent two fifths of its remaining breathing room. */
const CRITICAL_RETRY_FRACTION = 0.6;

/** The reading a pass is judged against. `measured` overrides a volume's free
 * space with a newer reading of it. */
export function diskBaseline(pressure: Pick<DiskPressure, "episode" | "volumes" | "criticalBytes">,
  measured: readonly { volume: string; freeBytes: number | null }[] = []): DiskBaseline {
  const fresh = new Map(measured.map(row => [row.volume, row.freeBytes]));
  return { episode: pressure.episode, volumes: pressure.volumes.map(row => {
    const volume = row.volume ?? `unknown:${row.roles.join("/")}`;
    const freeBytes = fresh.get(volume) ?? row.freeBytes;
    const mark = Math.min(pressure.criticalBytes, (row.totalBytes ?? Number.POSITIVE_INFINITY) * CRITICAL_PART);
    return { volume, freeBytes, critical: row.level === "critical" || freeBytes !== null && freeBytes < mark };
  }) };
}

/** Whether the disk got worse since the pass that recorded `failed`:
 * - a volume turned critical, at once;
 * - after the spacing: a new pressure episode (the disk recovered in between), or
 *   a critical volume with at least 40% less free space than the pass left. */
export function diskWorsened(failed: DiskBaseline, current: DiskBaseline, elapsedMs: number): boolean {
  const before = new Map(failed.volumes.map(row => [row.volume, row]));
  if (current.volumes.some(row => row.critical && !before.get(row.volume)?.critical)) return true;
  if (elapsedMs < WORSENED_SPACING_MS) return false;
  if (current.episode !== null && current.episode !== failed.episode) return true;
  return current.volumes.some(row => {
    const then = before.get(row.volume)?.freeBytes;
    return row.critical && row.freeBytes !== null && typeof then === "number" && then > 0
      && row.freeBytes <= then * CRITICAL_RETRY_FRACTION;
  });
}

export function validDiskBaseline(value: unknown): value is DiskBaseline {
  const baseline = value as Partial<DiskBaseline> | null;
  return !!baseline && (baseline.episode === null || typeof baseline.episode === "string") && Array.isArray(baseline.volumes)
    && baseline.volumes.every(row => !!row && typeof row.volume === "string" && typeof row.critical === "boolean"
      && (row.freeBytes === null || Number.isFinite(row.freeBytes)));
}
