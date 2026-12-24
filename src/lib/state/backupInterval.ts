import fs from "node:fs";
import path from "node:path";

/**
 * How often the two large stores (`state.sqlite`, `agent-registry.sqlite`) are
 * copied whole into `backups/sqlite`.
 *
 * `state-backup-settings.json` in the state directory:
 * `{ "largeStoreIntervalHours": 6, "offsiteCopyMarker": "/path/to/last-success" }`.
 *
 * - `largeStoreIntervalHours`: the interval, six hours by default.
 * - `offsiteCopyMarker`: a file that the job copying the state off this machine
 *   touches after each successful run. While its mtime is at most two hours
 *   old, the interval above applies. Otherwise nothing proves a recent copy
 *   outside, and the stores are copied hourly. `null` records the decision to
 *   run without an outside copy: the interval applies as it is.
 *
 * Every backup pass reads the file and the marker again, so an edit or a
 * changed age applies within a minute and needs no restart and no release. An
 * unusable interval means the default, an unusable marker means hourly, and
 * both are reported: a mistake in this file can never stop the copies.
 */
export const BACKUP_SETTINGS_FILE = "state-backup-settings.json";

const HOUR = 60 * 60_000;
const DEFAULT_LARGE_STORE_INTERVAL_HOURS = 6;
/** Fifteen minutes to one day: below, the copies overlap on a large store;
    above, a day of work would rest on one copy. */
const MIN_INTERVAL_HOURS = 0.25;
const MAX_INTERVAL_HOURS = 24;
/** The interval while no recent outside copy is proven. */
const FALLBACK_INTERVAL_MS = HOUR;
/** The oldest last success that still proves a recent outside copy. */
export const OFFSITE_COPY_MAX_AGE_MS = 2 * HOUR;
/** A marker stamped further ahead than this proves nothing about its age. */
export const OFFSITE_COPY_CLOCK_SKEW_MS = 60_000;

export interface LargeStoreBackupInterval {
  /** The interval in use now. */
  intervalMs: number;
  /** True when the outside copy is unproven and that shortened the interval. */
  fallback: boolean;
  /** What decided `fallback`, as a clause for the incident. */
  reason: string;
  /** Why a configured value is not in use; null when all are, or none is set. */
  problem: string | null;
}

/** Null when the marker proves a copy from the last two hours, else why not. */
function unprovenOffsiteCopy(marker: string, now: number): string | null {
  let stats: fs.Stats;
  try {
    stats = fs.statSync(marker);
    if (stats.isFile()) fs.accessSync(marker, fs.constants.R_OK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? "the marker of the outside copy does not exist"
      : `the marker of the outside copy could not be read (${code ?? "unknown error"})`;
  }
  if (!stats.isFile()) return "the marker of the outside copy is not a regular file";
  /* A file system can hold a time no Date can: formatting it would throw. */
  if (Number.isNaN(stats.mtime.getTime())) return "the marker of the outside copy has no usable date";
  const age = now - stats.mtimeMs;
  if (age < -OFFSITE_COPY_CLOCK_SKEW_MS) return "the marker of the outside copy is dated in the future";
  if (age <= OFFSITE_COPY_MAX_AGE_MS) return null;
  return `the last successful outside copy is from ${stats.mtime.toISOString()}, more than ${OFFSITE_COPY_MAX_AGE_MS / HOUR} hours ago`;
}

function readSettings(stateDirectory: string): { settings: Record<string, unknown>; problem: string | null } {
  const unusable = (problem: string | null) => ({ settings: {}, problem });
  let text: string;
  try {
    text = fs.readFileSync(path.join(stateDirectory, BACKUP_SETTINGS_FILE), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return unusable(code === "ENOENT" ? null : `the file could not be read (${code ?? "unknown error"})`);
  }
  let settings: unknown;
  try {
    settings = JSON.parse(text);
  } catch {
    return unusable("the file is not valid JSON");
  }
  if (!settings || typeof settings !== "object" || Array.isArray(settings)) return unusable("the file does not hold a JSON object");
  return { settings: settings as Record<string, unknown>, problem: null };
}

export function readLargeStoreBackupInterval(stateDirectory: string, now = new Date()): LargeStoreBackupInterval {
  const { settings, problem } = readSettings(stateDirectory);
  const problems = problem === null ? [] : [problem];
  const quoted = (value: unknown) => JSON.stringify(value).slice(0, 80);

  let configuredMs = DEFAULT_LARGE_STORE_INTERVAL_HOURS * HOUR;
  const hours = settings.largeStoreIntervalHours;
  if (typeof hours === "number" && hours >= MIN_INTERVAL_HOURS && hours <= MAX_INTERVAL_HOURS) configuredMs = Math.round(hours * HOUR);
  else if (hours !== undefined) {
    problems.push(`largeStoreIntervalHours is ${quoted(hours)}; it must be a number from ${MIN_INTERVAL_HOURS} to ${MAX_INTERVAL_HOURS}`);
  }

  const marker = settings.offsiteCopyMarker;
  let unproven: string | null;
  if (marker === null) unproven = null;
  else if (marker === undefined) unproven = "no marker of an outside copy is configured";
  else if (typeof marker === "string" && path.isAbsolute(marker)) unproven = unprovenOffsiteCopy(marker, now.getTime());
  else {
    unproven = "the configured marker of the outside copy is not usable";
    problems.push(`offsiteCopyMarker is ${quoted(marker)}; it must be an absolute path, or null to run without an outside copy`);
  }

  const fallback = unproven !== null && configuredMs > FALLBACK_INTERVAL_MS;
  return {
    intervalMs: fallback ? FALLBACK_INTERVAL_MS : configuredMs,
    fallback,
    reason: marker === null ? "the settings say that no outside copy is required"
      : unproven === null ? "the outside copy succeeded within the last two hours"
      : fallback ? unproven : "the configured interval is no longer than an hour",
    problem: problems.length ? problems.join("; ") : null,
  };
}
