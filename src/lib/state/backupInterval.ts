import fs from "node:fs";
import path from "node:path";

/**
 * How often the two large stores (`state.sqlite`, `agent-registry.sqlite`) are
 * copied whole into `backups/sqlite`.
 *
 * `state-backup-settings.json` in the state directory:
 * `{ "largeStoreIntervalHours": 1 }`. Every backup pass reads it again, so an
 * edit applies within a minute and needs no restart and no release. An absent
 * file, or one without the key, means the default. Any other value outside the
 * range keeps the default too and is reported, so a mistake in this file can
 * never stop the copies.
 */
export const BACKUP_SETTINGS_FILE = "state-backup-settings.json";

const HOUR = 60 * 60_000;
export const DEFAULT_LARGE_STORE_INTERVAL_HOURS = 6;
/** Fifteen minutes to one day: below, the copies overlap on a large store;
    above, a day of work would rest on one copy. */
const MIN_INTERVAL_HOURS = 0.25;
const MAX_INTERVAL_HOURS = 24;

export interface LargeStoreBackupInterval {
  intervalMs: number;
  /** Why the configured value is not in use; null when it is, or none is set. */
  problem: string | null;
}

export function readLargeStoreBackupInterval(stateDirectory: string): LargeStoreBackupInterval {
  const fallback = (problem: string | null) => ({ intervalMs: DEFAULT_LARGE_STORE_INTERVAL_HOURS * HOUR, problem });
  let text: string;
  try {
    text = fs.readFileSync(path.join(stateDirectory, BACKUP_SETTINGS_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return fallback(code === "ENOENT" ? null : `the file could not be read (${code ?? "unknown error"})`);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return fallback("the file is not valid JSON");
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return fallback("the file does not hold a JSON object");
  const hours = (settings as { largeStoreIntervalHours?: unknown }).largeStoreIntervalHours;
  if (hours === undefined) return fallback(null);
  if (typeof hours !== "number" || !(hours >= MIN_INTERVAL_HOURS && hours <= MAX_INTERVAL_HOURS)) {
    return fallback(`largeStoreIntervalHours is ${JSON.stringify(hours).slice(0, 80)}; it must be a number from ${MIN_INTERVAL_HOURS} to ${MAX_INTERVAL_HOURS}`);
  }
  return { intervalMs: Math.round(hours * HOUR), problem: null };
}
