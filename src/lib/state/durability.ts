import { observeSqlite } from "@/lib/sqliteReadAttribution";
import { stateLockAttempt } from "./lockWait";
import type { Database as BunDatabase } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

import { assertStateStartupMutation, assertDeploymentStateCopy } from "@/lib/stateOwnership";

import { BACKUP_SETTINGS_FILE, OFFSITE_COPY_CLOCK_SKEW_MS, readLargeStoreBackupInterval } from "./backupInterval";
import { databaseFileIdentity, databaseSwapMarker } from "./currentDatabase";
import { legacyRollbackMirrorBudget, type RollbackMirrorStep } from "./checkpointRollbackMirrors";
import { fsyncPath, writeJsonDurably } from "./durableJson";
import { PIPELINE_REFERENCE_TRIGGERS } from "./pipelineControllerReferences";
import { describeSchemaCompileFailure, IncompatibleSchemaError, schemaCompileFailure, sqliteRuntimeVersion } from "./schemaCompatibility";
import type { HotStateAuthority } from "./hotStateAuthority";

/**
 * The state databases survive a crash (#1870 slice 10,
 * docs/design/state-sqlite-migration.md §7).
 *
 * - At activation, each database is checked before this release's stores open
 *   it. One that fails to open or to pass its check is moved aside (never
 *   deleted) and replaced by the newest backup that passes `integrity_check`,
 *   or, when none does, left absent so its store creates a fresh empty one and
 *   serves an empty store instead of errors. Other processes may hold it open;
 *   their connections are bound to the file at the name (currentDatabase.ts),
 *   and the swap holds the damaged file's write lock, so none of them commits
 *   into the files set aside.
 * - While the release owns traffic, a timer finds each database due for a copy
 *   that changed since its last one, and a worker process takes the
 *   `VACUUM INTO` backups and prunes the generations to the retention tiers
 *   and a size budget, off the Viewer's thread. The two large stores are due
 *   every six hours unless `state-backup-settings.json` says otherwise, and
 *   every hour while no recent copy outside the machine is proven
 *   (backupInterval.ts).
 * - A release switch takes a copy of both large stores first, unless one from
 *   the last hour exists (`ensureFreshCopies`), and does not happen without it.
 * - A schema statement this SQLite cannot compile is not damage
 *   (schemaCompatibility.ts): nothing is set aside for it and no backup is
 *   refused for it. Triggers the store rebuilds are dropped in place (after a
 *   copy) so the store installs its own; any other such statement is reported
 *   with the SQLite version and left alone. A database an earlier release set
 *   aside only for that reason is put back while the live one is empty.
 * - Every fallback, a failed one, a refused backup and a failing backup are recorded in
 *   `storage-incidents.json`. That record has to live outside the databases it
 *   describes; the files route reads it into `systemHealth.storage`, and the
 *   activation raises a board card for each fallback.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export const BACKUP_DIRECTORY = path.join("backups", "sqlite");
export const STORAGE_INCIDENTS_FILE = "storage-incidents.json";
export const BACKUP_BUDGET_BYTES = 2 * 1024 ** 3;
/** Backups are never evicted below this many per database, even over budget.
    Two: one generation is whole copies of every store, 9 GB on a measured
    installation, and a second copy covers a newest one that proves unreadable. */
const PROTECTED_GENERATIONS = 2;
/** The stores that change all day, so every due pass copies them whole (7.8 GB
    together on a measured installation). Their interval bounds that write
    volume and is the loss bound for media corruption (backupInterval.ts). */
export const LARGE_STORES: readonly string[] = ["state.sqlite", "agent-registry.sqlite"];
/** A copy this young counts as the one a release switch must be preceded by. */
export const FRESH_COPY_MAX_AGE_MS = HOUR;
/** The newest tier of the tiered retention: the last twelve hours at the
    default interval, more often when the interval is shorter or a release
    switch took its own copy. */
const TIERED_NEWEST_GENERATIONS = 3;
const INCIDENT_VISIBLE_MS = 7 * DAY;
const INCIDENT_RECORD_CAP = 50;
const INTERVAL_MODE_RECORD_CAP = 10;
/** A temp file younger than this is never swept: its writer may be alive in a
    PID namespace this process cannot see (MCP processes run on the host). */
const TEMP_SWEEP_MIN_AGE_MS = HOUR;
/** Linux `pid_max` ceiling; a longer digit run in a temp name is a timestamp. */
const PID_MAX = 4_194_304;

export type BackupRetention =
  /** The newest 3, then one per 4 hours for 24 hours, then one per day for 3 days. */
  | { kind: "tiered" }
  | { kind: "newest"; count: number };

export interface StateDatabase {
  name: string;
  filename: string;
  check: "integrity_check" | "quick_check";
  /** A bounded activation check may be sufficient before stores open. Full
      integrity checks still validate backups and other recovery candidates. */
  activationCheck?: "integrity_check" | "quick_check";
  backup: { intervalMs: number; retention: BackupRetention } | null;
  /** A content revision, so an unchanged database is not copied again. When it
      is null or fails, the file signature stands in. */
  revisionSql: string | ((db: BunDatabase) => string) | null;
  /** Triggers its store installs again when they are missing. Releases 1.13.0
      to 1.15.0 wrote these with SQL the SQLite macOS ships cannot compile. */
  rebuiltTriggers: readonly string[];
}

const REGISTRY_REVISION = "SELECT value AS revision FROM registry_meta WHERE key = 'revision'";

function registryBackupRevisionSql(db: BunDatabase): string {
  // Older registries have no retirement ledger. Observation alone leaves
  // the totals untouched, so only committed deletions make a backup due.
  if (!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_archive_retirement_totals'").get()) {
    return REGISTRY_REVISION;
  }
  return `SELECT value || ':' || COALESCE((SELECT SUM(retired) FROM registry_archive_retirement_totals), 0)
    AS revision FROM registry_meta WHERE key = 'revision'`;
}

/** `now` dates the outside copy the large stores' interval depends on. */
export function stateDatabases(stateDirectory: string, now = new Date()): StateDatabase[] {
  const at = (name: string) => path.join(stateDirectory, name);
  const largeStoreIntervalMs = readLargeStoreBackupInterval(stateDirectory, now).intervalMs;
  return [
    {
      name: "state.sqlite",
      filename: at("state.sqlite"),
      check: "integrity_check",
      backup: { intervalMs: largeStoreIntervalMs, retention: { kind: "tiered" } },
      revisionSql: "SELECT (SELECT COUNT(*) FROM state_collections) || ':' || (SELECT COALESCE(SUM(revision), 0) FROM state_collections) AS revision",
      rebuiltTriggers: PIPELINE_REFERENCE_TRIGGERS,
    },
    {
      name: "agent-registry.sqlite",
      filename: at("agent-registry.sqlite"),
      check: "integrity_check",
      // Verifying every index against every row is O(N log N) and made a
      // multi-gigabyte registry consume the entire 90-second deploy window.
      // quick_check validates B-tree structure and page integrity, but it does
      // not detect index-to-table or uniqueness mismatches. Those remain in
      // place at activation; the next backup pass reports and refuses a bad
      // copy, without automatically repairing the live registry. Recovery
      // candidates continue to require the full integrity_check.
      activationCheck: "quick_check",
      backup: { intervalMs: largeStoreIntervalMs, retention: { kind: "tiered" } },
      revisionSql: registryBackupRevisionSql,
      rebuiltTriggers: [],
    },
    {
      name: "mcp-receipts.sqlite",
      filename: at("mcp-receipts.sqlite"),
      check: "quick_check",
      backup: { intervalMs: DAY, retention: { kind: "newest", count: 3 } },
      revisionSql: null,
      rebuiltTriggers: [],
    },
    {
      name: "handoff-queue.sqlite",
      filename: at("handoff-queue.sqlite"),
      check: "quick_check",
      backup: null,
      revisionSql: null,
      rebuiltTriggers: [],
    },
  ];
}

export interface StorageIncident {
  kind: "database-restored" | "database-fresh" | "database-fallback-failed" | "backup-skipped-low-space" | "backup-failed"
    | "database-schema-repaired" | "database-incompatible" | "database-recovered" | "backup-interval-invalid" | "backup-interval-mode";
  database: string;
  at: string;
  message: string;
  /** The damaged files, kept beside the database (names in the state directory). */
  corruptFiles: string[];
  /** The backup the database was restored from (a name in `backups/sqlite`). */
  backup: string | null;
  backupAt: string | null;
  backupAgeMs: number | null;
  /** What the check or the open reported. */
  detail: string | null;
}

/* ---- the SQLite seam ------------------------------------------------------ */

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("state database durability requires the Bun runtime");
  return sqlite.Database;
}

type Verdict = { verdict: "ok" } | { verdict: "corrupt"; detail: string } | { verdict: "unknown"; detail: string }
  | { verdict: "incompatible"; detail: string; object: string; reason: string };

function errorText(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" && code ? `${code}: ${error.message}` : error.message;
}

/** Only damage counts as damage. A busy, locked or unreadable file is left
    alone: moving a healthy database aside would be the outage itself. */
function isCorruptionError(error: unknown): boolean {
  if (schemaCompileFailure(error)) return false;
  const code = error instanceof Error ? (error as { code?: unknown }).code : undefined;
  if (typeof code === "string" && /^SQLITE_(CORRUPT|NOTADB)/.test(code)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /database disk image is malformed|file is not a database/i.test(message);
}

function inspect(filename: string, pragma: StateDatabase["check"], readonly: boolean): Verdict {
  let db: BunDatabase | null = null;
  try {
    const Database = sqliteDatabase();
    db = readonly ? observeSqlite(new Database(filename, { readonly: true }), "state-durability") : observeSqlite(new Database(filename, { readwrite: true }), "state-durability");
    db.exec("PRAGMA busy_timeout = 5000");
    const rows = db.query<Record<string, unknown>, []>(`PRAGMA ${pragma}`).all();
    const messages = rows.map((row) => String(Object.values(row)[0]));
    if (messages.length === 1 && messages[0] === "ok") return { verdict: "ok" };
    return { verdict: "corrupt", detail: `${pragma}: ${messages.slice(0, 5).join("; ") || "no result"}` };
  } catch (error) {
    const failure = schemaCompileFailure(error);
    if (failure) return { verdict: "incompatible", detail: errorText(error), ...failure };
    return isCorruptionError(error)
      ? { verdict: "corrupt", detail: errorText(error) }
      : { verdict: "unknown", detail: errorText(error) };
  } finally {
    db?.close();
  }
}

export function readRevision(database: StateDatabase): string {
  const revisionSql = database.revisionSql;
  if (revisionSql) {
    let db: BunDatabase | null = null;
    try {
      db = observeSqlite(new (sqliteDatabase())(database.filename, { readonly: true }), "state-durability");
      db.exec("PRAGMA busy_timeout = 0");
      const connection = db;
      const row = stateLockAttempt("state.durability.revision", () => {
        const sql = typeof revisionSql === "function" ? revisionSql(connection) : revisionSql;
        return connection.query<{ revision: unknown }, []>(sql).get();
      });
      if (row && row.revision !== null && row.revision !== undefined) return `rev:${String(row.revision)}`;
    } catch {
      /* A database without the table yet: the signature stands in. */
    } finally {
      db?.close();
    }
  }
  return `sig:${fileSignature(database.filename)}`;
}

function fileSignature(filename: string): string {
  const parts: string[] = [];
  for (const candidate of [filename, `${filename}-wal`]) {
    try {
      const stat = fs.statSync(candidate, { bigint: true });
      parts.push(`${stat.size}@${stat.mtimeNs}`);
    } catch {
      parts.push("missing");
    }
  }
  return parts.join("|");
}

/* ---- files ---------------------------------------------------------------- */

function removeTrio(filename: string): void {
  for (const suffix of ["", "-wal", "-shm", "-journal"]) fs.rmSync(`${filename}${suffix}`, { force: true });
}

function exists(filename: string): boolean {
  try {
    fs.lstatSync(filename);
    return true;
  } catch {
    return false;
  }
}

function stamp(now: Date): string {
  return now.toISOString().replace(/[:.]/g, "-");
}

const STAMP_PATTERN = /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z$/;

function parseStamp(value: string): number | null {
  const match = STAMP_PATTERN.exec(value);
  if (!match) return null;
  const parsed = Date.parse(`${match[1]}T${match[2]}:${match[3]}:${match[4]}.${match[5]}Z`);
  return Number.isFinite(parsed) ? parsed : null;
}

function backupPrefix(database: string): string {
  return `${database.replace(/\.sqlite$/, "")}-`;
}

interface BackupFile {
  name: string;
  file: string;
  at: number;
  bytes: number;
}

/** A database's completed backups, newest first. */
export function listBackups(backupDirectory: string, database: string): BackupFile[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(backupDirectory);
  } catch {
    return [];
  }
  const prefix = backupPrefix(database);
  const found: BackupFile[] = [];
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".sqlite")) continue;
    const at = parseStamp(name.slice(prefix.length, -".sqlite".length));
    if (at === null) continue;
    const file = path.join(backupDirectory, name);
    let bytes = 0;
    try { bytes = fs.statSync(file).size; } catch { continue; }
    found.push({ name, file, at, bytes });
  }
  return found.sort((left, right) => right.at - left.at);
}

/** How old the newest of `backups` is, or null when nothing proves an age:
    there is none, or it is stamped ahead of the clock. The clock was moved back
    then, so the stamps of the older ones prove no age either. */
function newestBackupAge(backups: readonly BackupFile[], now: Date, skewMs: number): number | null {
  const age = backups[0] ? now.getTime() - backups[0].at : -Infinity;
  return age < -skewMs ? null : Math.max(0, age);
}

/** After a copy taken at `now`: every copy stamped later was made before it, by
    a clock that has since been moved back. Restamp those just under it, in
    their order, so the retention and a restore see the new copy as the newest. */
function restampBackupsAhead(backupDirectory: string, database: string, now: Date): void {
  let at = now.getTime();
  for (const backup of listBackups(backupDirectory, database)) {
    if (backup.at <= now.getTime()) break;
    let target: string;
    do target = path.join(backupDirectory, `${backupPrefix(database)}${stamp(new Date(--at))}.sqlite`); while (exists(target));
    try {
      fs.renameSync(backup.file, target);
      console.error(`[state durability] ${backup.name} is dated ahead of the clock; kept as ${path.basename(target)}`);
    } catch (error) {
      console.error(`[state durability] could not restamp ${backup.name}: ${errorText(error)}`);
    }
  }
}

/* ---- incidents ------------------------------------------------------------ */

function incidentsFile(stateDirectory: string): string {
  return path.join(stateDirectory, STORAGE_INCIDENTS_FILE);
}

/** The record cannot be rebuilt, so a file that does not parse is kept aside
    as `.unreadable-<ts>` (the cache discard would erase the evidence). */
function readIncidentRecord(stateDirectory: string): StorageIncident[] {
  const file = incidentsFile(stateDirectory);
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    const kept = `${file}.unreadable-${stamp(new Date())}`;
    try {
      fs.renameSync(file, kept);
      console.error(`[state durability] ${STORAGE_INCIDENTS_FILE} did not parse (${errorText(error)}); kept as ${path.basename(kept)}`);
    } catch {
      /* Renamed by another reader meanwhile. */
    }
    return [];
  }
  if (!raw || typeof raw !== "object" || !Array.isArray((raw as { incidents?: unknown }).incidents)) return [];
  return ((raw as { incidents: unknown[] }).incidents).filter((incident): incident is StorageIncident =>
    Boolean(incident) && typeof incident === "object"
    && typeof (incident as StorageIncident).kind === "string"
    && typeof (incident as StorageIncident).database === "string"
    && typeof (incident as StorageIncident).at === "string");
}

function recordIncident(stateDirectory: string, incident: StorageIncident): void {
  let incidents = [...readIncidentRecord(stateDirectory), incident];
  // An outside copy that comes and goes must not push a restore off the record.
  const switches = incidents.filter((recorded) => recorded.kind === "backup-interval-mode").slice(0, -INTERVAL_MODE_RECORD_CAP);
  incidents = incidents.filter((recorded) => !switches.includes(recorded)).slice(-INCIDENT_RECORD_CAP);
  try {
    writeJsonDurably(incidentsFile(stateDirectory), { version: 1, incidents });
  } catch (error) {
    console.error(`[state durability] could not record the incident: ${errorText(error)}`);
  }
  console.error(`[state durability] ${incident.kind} ${incident.database}: ${incident.message}`);
}

/** Recovery consumers need the retained restore even after its health notice expires. */
export function lastDatabaseRestore(stateDirectory: string, database: string): StorageIncident | undefined {
  return readIncidentRecord(stateDirectory).findLast(item => item.database === database && item.kind === "database-restored");
}

/** The incidents of the last week, oldest first: `systemHealth.storage`. */
export function readStorageIncidents(stateDirectory: string, options: { now?: Date } = {}): StorageIncident[] {
  const now = (options.now ?? new Date()).getTime();
  return readIncidentRecord(stateDirectory).filter((incident) => {
    const at = Date.parse(incident.at);
    return Number.isFinite(at) && now - at <= INCIDENT_VISIBLE_MS;
  });
}

/** Record an incident unless one of its kind for its database was recorded
    in the last day: once a day is enough to say backups are not being taken. */
function recordIncidentDaily(stateDirectory: string, incident: StorageIncident, now: Date): void {
  const previous = readIncidentRecord(stateDirectory).findLast((recorded) =>
    recorded.kind === incident.kind && recorded.database === incident.database);
  if (!previous || now.getTime() - Date.parse(previous.at) >= DAY) recordIncident(stateDirectory, incident);
}

/* ---- activation: check and fall back -------------------------------------- */

export type DatabaseCheckOutcome =
  | { state: "absent" }
  | { state: "ok" }
  | { state: "unchecked"; detail: string }
  | { state: "restored" | "fresh" | "failed" | "repaired" | "incompatible"; incident: StorageIncident };

/** Test seam: runs before each step of the swap, so a test can fail one. */
export type SwapStepHook = (step: "recovery-lock" | "set-aside-main" | "set-aside-wal" | "set-aside-shm" | "restore") => void;

export function checkDatabaseAtActivation(
  database: StateDatabase,
  options: {
    stateDirectory: string; backupDirectory?: string; now?: Date; beforeSwapStep?: SwapStepHook;
    testHooks?: {
      inspect?: (filename: string, pragma: StateDatabase["check"], readonly: boolean) => Verdict;
      dropRebuiltTriggers?: typeof dropRebuiltTriggers;
    };
  },
): DatabaseCheckOutcome {
  /* A marker left by a swap that died would refuse every open until it aged. */
  fs.rmSync(databaseSwapMarker(database.filename), { force: true });
  if (!exists(database.filename)) return { state: "absent" };
  const now = options.now ?? new Date();
  const inspectActivation = options.testHooks?.inspect ?? inspect;
  let verdict = inspectActivation(database.filename, database.activationCheck ?? database.check, true);
  let repaired: StorageIncident | null = null;
  if (verdict.verdict === "incompatible") {
    const first = verdict;
    const incompatible = (failure: { detail: string; object: string; reason: string }, kept: string[] = []): DatabaseCheckOutcome => {
      const incident: StorageIncident = {
        kind: "database-incompatible", database: database.name, at: now.toISOString(), detail: failure.detail,
        corruptFiles: [], backup: null, backupAt: null, backupAgeMs: null,
        message: `${describeSchemaCompileFailure(database.name, failure)} Its store cannot open it until it runs on a SQLite that compiles that statement.`
          + (kept.length ? ` A copy taken before the rebuilt triggers were dropped is kept as ${kept.join(", ")}.` : ""),
      };
      recordIncident(options.stateDirectory, incident);
      return { state: "incompatible", incident };
    };
    if (!database.rebuiltTriggers.includes(first.object)) return incompatible(first);
    let kept: string[];
    try {
      kept = (options.testHooks?.dropRebuiltTriggers ?? dropRebuiltTriggers)(database.filename, database.rebuiltTriggers, `${database.filename}.schema-${stamp(now)}`);
    } catch (error) {
      console.error(`[state durability] ${database.name}: dropping the triggers its store rebuilds failed: ${errorText(error)}`);
      return incompatible(first);
    }
    verdict = inspectActivation(database.filename, database.activationCheck ?? database.check, true);
    if (verdict.verdict === "incompatible") return incompatible(verdict, kept);
    repaired = {
      kind: "database-schema-repaired", database: database.name, at: now.toISOString(), detail: first.detail,
      corruptFiles: [], backup: null, backupAt: null, backupAgeMs: null,
      message: `${describeSchemaCompileFailure(database.name, first)} Its triggers ${database.rebuiltTriggers.join(", ")} were written by an earlier `
        + `release; they were dropped and the store installs this release's. A copy taken before is kept as ${kept.join(", ")}.`,
    };
    recordIncident(options.stateDirectory, repaired);
  }
  if (verdict.verdict === "ok") return repaired ? { state: "repaired", incident: repaired } : { state: "ok" };
  if (verdict.verdict === "unknown") {
    console.error(`[state durability] ${database.name} could not be checked, left as it is: ${verdict.detail}`);
    return { state: "unchecked", detail: verdict.detail };
  }
  const backups = options.backupDirectory ?? path.join(options.stateDirectory, BACKUP_DIRECTORY);
  const base = { database: database.name, at: now.toISOString(), detail: verdict.detail };
  /* The replacement is copied and checked before the damaged files are touched. */
  let restored: BackupFile | null;
  try {
    restored = prepareNewestGoodBackup(database, backups);
  } catch (error) {
    if (!(error instanceof IncompatibleSchemaError)) throw error;
    const incident: StorageIncident = {
      ...base, kind: "database-incompatible", corruptFiles: [], backup: error.database,
      backupAt: null, backupAgeMs: null, detail: error.message,
      message: `${describeSchemaCompileFailure(error.database, error.failure)} Fallback stopped before changing ${database.name}; all files were kept.`,
    };
    recordIncident(options.stateDirectory, incident);
    return { state: "incompatible", incident };
  }
  const swap = swapDamagedDatabase(database.filename, now, restored ? restoringName(database.filename) : null, options.beforeSwapStep);
  if (swap.error !== null) {
    removeTrio(restoringName(database.filename));
    const left = exists(database.filename);
    const incident: StorageIncident = {
      ...base,
      kind: "database-fallback-failed",
      corruptFiles: swap.corruptFiles,
      backup: null,
      backupAt: null,
      backupAgeMs: null,
      message: `${database.name} was damaged (${verdict.detail}) and the fallback failed (${swap.error}). `
        + (left
          ? "The damaged database is still in place and may keep failing."
          : "It starts empty.")
        + (swap.corruptFiles.length ? ` The damaged files are kept as ${swap.corruptFiles.join(", ")}.` : ""),
    };
    recordIncident(options.stateDirectory, incident);
    return { state: "failed", incident };
  }
  const corruptFiles = swap.corruptFiles;
  if (restored) {
    const backupAt = new Date(restored.at).toISOString();
    const incident: StorageIncident = {
      ...base,
      corruptFiles,
      kind: "database-restored",
      backup: restored.name,
      backupAt,
      backupAgeMs: now.getTime() - restored.at,
      message: `${database.name} was damaged (${verdict.detail}) and was restored from the backup taken at ${backupAt}. `
        + `Changes written after ${backupAt} are lost. The damaged files are kept as ${corruptFiles.join(", ")}.`,
    };
    recordIncident(options.stateDirectory, incident);
    return { state: "restored", incident };
  }
  const incident: StorageIncident = {
    ...base,
    corruptFiles,
    kind: "database-fresh",
    backup: null,
    backupAt: null,
    backupAgeMs: null,
    message: `${database.name} was damaged (${verdict.detail}) and no backup passed its check, so it starts empty. `
      + `The damaged files are kept as ${corruptFiles.join(", ")}.`,
  };
  recordIncident(options.stateDirectory, incident);
  return { state: "fresh", incident };
}

function restoringName(filename: string): string {
  return `${filename}.restoring`;
}

/** Copy the newest backup that passes `integrity_check` to `<db>.restoring`,
    ready to be renamed over the damaged file. */
function prepareNewestGoodBackup(database: StateDatabase, backupDirectory: string): BackupFile | null {
  const restoring = restoringName(database.filename);
  for (const candidate of listBackups(backupDirectory, database.name)) {
    removeTrio(restoring);
    let schemaRepair: string | null = null;
    try {
      fs.copyFileSync(candidate.file, restoring);
      // Inspection can create WAL sidecars with the main file's mode. Make
      // the working copy writable before SQLite opens any of those files.
      try { fs.chmodSync(restoring, 0o600); }
      catch (error) {
        throw new SchemaRecoveryError(`${database.name} could not prepare backup ${candidate.name}: ${errorText(error)}. `
          + "Startup stopped before changing live state; the backup and prepared copy are kept for the next start.", { cause: error });
      }
      let verdict = inspect(restoring, "integrity_check", false);
      /* A backup written where a newer SQLite ran is not damaged for holding
         a trigger this one cannot compile; the store rebuilds those. */
      if (verdict.verdict === "incompatible" && database.rebuiltTriggers.includes(verdict.object)) {
        schemaRepair = describeSchemaCompileFailure(candidate.name, verdict);
        dropRebuiltTriggers(restoring, database.rebuiltTriggers, null);
        verdict = inspect(restoring, "integrity_check", false);
      }
      if (verdict.verdict === "incompatible") {
        throw new IncompatibleSchemaError(candidate.name, verdict);
      }
      if (verdict.verdict !== "ok" || exists(`${restoring}-wal`)) {
        throw new Error(verdict.verdict === "ok" ? "it left a WAL behind" : verdict.detail);
      }
      fs.rmSync(`${restoring}-shm`, { force: true });
      fs.chmodSync(restoring, 0o600);
      fsyncPath(restoring);
      return candidate;
    } catch (error) {
      if (error instanceof IncompatibleSchemaError) {
        removeTrio(restoring);
        throw error;
      }
      if (error instanceof SchemaRecoveryError) throw error;
      if (schemaRepair) {
        throw new SchemaRecoveryError(`${database.name} backup schema recovery failed (${schemaRepair}): ${errorText(error)}. `
          + "Startup stopped before changing live state or initializing stores; the backup and any prepared recovery files are kept for the next start.", { cause: error });
      }
      console.error(`[state durability] backup ${candidate.name} refused: ${errorText(error)}`);
    }
  }
  removeTrio(restoring);
  return null;
}

/**
 * Move the damaged database aside as `<db>.corrupt-<ts>{,-wal,-shm}` and put
 * the prepared copy (if any) under its name. Other processes may hold the
 * damaged file open, so while the files move:
 * - a marker makes every guarded open refuse (currentDatabase.ts), so nothing
 *   opens the damaged main file without its WAL and leaves a foreign WAL
 *   beside the restored one;
 * - this process holds the damaged file's write lock, so a writer that began
 *   before the marker commits before the move, and one blocked behind the lock
 *   finds the file replaced and rolls back.
 * The damaged main file is hard-linked aside and the copy renamed over its
 * name, so the name is never absent while a restore is under way.
 */
function swapDamagedDatabase(
  filename: string,
  now: Date,
  restoring: string | null,
  beforeStep: SwapStepHook | undefined,
  label: "corrupt" | "replaced" = "corrupt",
): { corruptFiles: string[]; error: string | null } {
  const target = `${filename}.${label}-${stamp(now)}`;
  const corruptFiles: string[] = [];
  const marker = databaseSwapMarker(filename);
  let lock: BunDatabase | null = null;
  let error: string | null = null;
  let mainAside = false;
  try {
    fs.writeFileSync(marker, `${process.pid}\n`, { mode: 0o600 });
    if (label === "replaced") beforeStep?.("recovery-lock");
    lock = holdWriteLock(filename);
    // Recovery is allowed only while empty, including rows committed while
    // acquiring the write lock. Refuse if the lock or the proof is unavailable.
    if (label === "replaced" && (!lock || databaseIsEmpty(filename, lock) !== true)) {
      throw new Error("schema recovery stopped: the live database is no longer provably empty under its write lock");
    }
    if (restoring) {
      beforeStep?.("set-aside-main");
      try {
        fs.linkSync(filename, target);
      } catch {
        fs.renameSync(filename, target);
      }
      mainAside = true;
      corruptFiles.push(path.basename(target));
    }
    for (const suffix of ["-wal", "-shm"] as const) {
      if (!exists(`${filename}${suffix}`)) continue;
      beforeStep?.(suffix === "-wal" ? "set-aside-wal" : "set-aside-shm");
      fs.renameSync(`${filename}${suffix}`, `${target}${suffix}`);
      corruptFiles.push(path.basename(`${target}${suffix}`));
    }
    if (restoring) {
      beforeStep?.("restore");
      fs.renameSync(restoring, filename);
    } else if (!mainAside) {
      beforeStep?.("set-aside-main");
      fs.renameSync(filename, target);
      corruptFiles.unshift(path.basename(target));
    }
  } catch (caught) {
    error = errorText(caught);
    /* Never leave the damaged main file without its WAL under the name: it
       is set aside too, so the store starts empty rather than half-read. */
    try {
      if (mainAside && exists(filename) && databaseFileIdentity(filename) === databaseFileIdentity(target)) {
        fs.unlinkSync(filename);
      } else if (exists(filename) && !exists(target) && corruptFiles.length) {
        fs.renameSync(filename, target);
        corruptFiles.unshift(path.basename(target));
      }
    } catch (cleanup) {
      error = `${error}; setting the damaged file aside also failed: ${errorText(cleanup)}`;
    }
  } finally {
    if (lock) {
      try { lock.exec("ROLLBACK"); } catch { /* no transaction */ }
      /* The file has moved, so SQLite neither checkpoints nor deletes a WAL. */
      try { lock.close(); } catch { /* already closed */ }
    }
    fs.rmSync(marker, { force: true });
    try {
      fsyncPath(path.dirname(filename));
    } catch (caught) {
      console.error(`[state durability] the state directory could not be synced after the swap: ${errorText(caught)}`);
    }
  }
  return { corruptFiles, error };
}

/** The damaged file's write lock, when its header still opens. A file whose
    header is gone cannot be written by anyone, so there is nothing to hold. */
function holdWriteLock(filename: string): BunDatabase | null {
  let db: BunDatabase | null = null;
  try {
    db = observeSqlite(new (sqliteDatabase())(filename, { readwrite: true }), "state-durability");
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("BEGIN IMMEDIATE");
    return db;
  } catch (error) {
    try { db?.close(); } catch { /* not open */ }
    if (!isCorruptionError(error)) console.error(`[state durability] ${path.basename(filename)} write lock not taken: ${errorText(error)}`);
    return null;
  }
}

/**
 * Delete the named triggers from `filename`'s catalogue. SQLite cannot read a
 * schema whose statement it cannot parse, so the rows go through
 * `writable_schema`, which skips that statement while the catalogue loads.
 * Triggers own no pages, so removing their rows leaves nothing behind, and the
 * schema cookie is advanced so every other connection reloads. With `keepAs`,
 * the database and its WAL are copied there first, under the write lock.
 * Returns the names of the copies kept.
 */
function dropRebuiltTriggers(filename: string, triggers: readonly string[], keepAs: string | null): string[] {
  const db = observeSqlite(new (sqliteDatabase())(filename, { readwrite: true }), "state-durability");
  const kept: string[] = [];
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    db.exec("PRAGMA writable_schema = ON");
    db.exec("BEGIN IMMEDIATE");
    try {
      if (keepAs) {
        for (const suffix of ["", "-wal"]) {
          if (!exists(`${filename}${suffix}`)) continue;
          fs.copyFileSync(`${filename}${suffix}`, `${keepAs}${suffix}`);
          fs.chmodSync(`${keepAs}${suffix}`, 0o600);
          fsyncPath(`${keepAs}${suffix}`);
          kept.push(path.basename(`${keepAs}${suffix}`));
        }
        fsyncPath(path.dirname(filename));
      }
      const cookie = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
      db.query(`DELETE FROM sqlite_master WHERE type = 'trigger' AND name IN (${triggers.map(() => "?").join(",")})`).run(...triggers);
      db.exec(`PRAGMA schema_version = ${cookie + 1}`);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* not in a transaction */ }
      throw error;
    }
  } finally {
    try { db.exec("PRAGMA writable_schema = OFF"); } catch { /* closing anyway */ }
    db.close();
  }
  return kept;
}

/** No table holds a row, or there is no database. Null when it cannot be read. */
function databaseIsEmpty(filename: string, held?: BunDatabase): boolean | null {
  if (!exists(filename)) return true;
  let db: BunDatabase | null = null;
  try {
    db = held ?? observeSqlite(new (sqliteDatabase())(filename, { readonly: true }), "state-durability");
    db.exec("PRAGMA busy_timeout = 5000");
    const tables = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all();
    return tables.every(({ name }) => !db!.query(`SELECT 1 FROM "${name.replaceAll('"', '""')}" LIMIT 1`).get());
  } catch {
    return null;
  } finally {
    if (!held) db?.close();
  }
}

/** Main files of the sets `swapDamagedDatabase` moved aside, newest first. */
function setAsideDatabases(database: StateDatabase): { name: string; file: string; at: number }[] {
  const directory = path.dirname(database.filename);
  const prefix = `${path.basename(database.filename)}.corrupt-`;
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return [];
  }
  return entries.flatMap((name) => {
    const at = name.startsWith(prefix) ? parseStamp(name.slice(prefix.length)) : null;
    return at === null ? [] : [{ name, file: path.join(directory, name), at }];
  }).sort((left, right) => right.at - left.at);
}

export class SchemaRecoveryError extends Error {
  override name = "SchemaRecoveryError";
}

/**
 * Releases 1.13.0 to 1.15.0 moved a database aside as damaged when SQLite
 * could not compile one of its triggers, and its store then started empty.
 * While the live database is still empty (or absent), the newest such set is
 * put back: copied, its rebuilt triggers dropped from the copy, the copy
 * checked with `integrity_check`, and then renamed in. The set-aside files are
 * kept, and so is the empty database it replaces. A set counts only when its
 * own check names a statement this SQLite cannot compile, or when the
 * incident recorded when it was moved aside did.
 */
export function recoverSchemaSetAside(
  database: StateDatabase,
  options: { stateDirectory: string; now?: Date; beforeSwapStep?: SwapStepHook },
): StorageIncident | null {
  const candidates = setAsideDatabases(database);
  if (!candidates.length || databaseIsEmpty(database.filename) !== true) return null;
  const now = options.now ?? new Date();
  const recorded = readIncidentRecord(options.stateDirectory);
  const restoring = restoringName(database.filename);
  for (const candidate of candidates) {
    // The incident already proves why this set was moved aside, even when
    // preparing or inspecting its copy fails before SQLite can confirm it.
    const recordedReason = recorded.flatMap((incident) => incident.database === database.name
      && incident.corruptFiles.includes(candidate.name) && incident.detail ? [schemaCompileFailure(incident.detail)] : [])
      .find((failure) => failure !== null) ?? null;
    try {
      removeTrio(restoring);
      fs.copyFileSync(candidate.file, restoring);
      if (fs.lstatSync(`${candidate.file}-wal`, { throwIfNoEntry: false })) fs.copyFileSync(`${candidate.file}-wal`, `${restoring}-wal`);
      const first = inspect(restoring, "integrity_check", false);
      const reason = first.verdict === "incompatible" ? first : recordedReason;
      // An I/O failure proves neither damage nor ineligibility. Starting a
      // store now could populate live state and prevent the next recovery.
      if (first.verdict === "unknown") throw new Error(first.detail);
      if (!reason) {
        removeTrio(restoring);
        console.error(`[state durability] ${candidate.name} not put back: it was not set aside for a statement SQLite could not compile (${first.verdict === "ok" ? "no such incident" : first.detail})`);
        continue;
      }
      if (first.verdict === "corrupt") throw new Error(first.detail);
      if (first.verdict === "incompatible") {
        if (!database.rebuiltTriggers.includes(first.object)) throw new Error(describeSchemaCompileFailure(candidate.name, first));
        dropRebuiltTriggers(restoring, database.rebuiltTriggers, null);
      }
      /* One self-contained file: what the copied WAL held moves into it. */
      const checkpoint = observeSqlite(new (sqliteDatabase())(restoring, { readwrite: true }), "state-durability");
      try { checkpoint.exec("PRAGMA wal_checkpoint(TRUNCATE)"); } finally { checkpoint.close(); }
      const verdict = inspect(restoring, "integrity_check", false);
      if (verdict.verdict !== "ok") throw new Error(verdict.detail);
      for (const suffix of ["-wal", "-shm"]) {
        if (!exists(`${restoring}${suffix}`)) continue;
        if (suffix === "-wal" && fs.statSync(`${restoring}-wal`).size > 0) throw new Error("it left a WAL behind");
        fs.rmSync(`${restoring}${suffix}`);
      }
      fs.chmodSync(restoring, 0o600);
      fsyncPath(restoring);
      let replaced: string[] = [];
      if (exists(database.filename)) {
        const swap = swapDamagedDatabase(database.filename, now, restoring, options.beforeSwapStep, "replaced");
        if (swap.error !== null) throw new Error(`putting it back failed: ${swap.error}`);
        replaced = swap.corruptFiles;
      } else {
        options.beforeSwapStep?.("recovery-lock");
        // Publish only if the name is still absent; a concurrently created
        // live database is never replaced by this recovery candidate.
        fs.linkSync(restoring, database.filename);
        fs.unlinkSync(restoring);
        fsyncPath(path.dirname(database.filename));
      }
      const kept = [candidate.name, ...["-wal", "-shm"].filter((suffix) => exists(`${candidate.file}${suffix}`)).map((suffix) => `${candidate.name}${suffix}`)];
      const incident: StorageIncident = {
        kind: "database-recovered", database: database.name, at: now.toISOString(), detail: `${reason.object}: ${reason.reason}`,
        corruptFiles: kept, backup: null, backupAt: null, backupAgeMs: null,
        message: `${database.name} was moved aside as ${candidate.name} on ${new Date(candidate.at).toISOString()} because SQLite could not compile `
          + `${reason.object} (${reason.reason}); that is not damage. It passed integrity_check under SQLite ${sqliteRuntimeVersion()} and was put back; `
          + `its store installs this release's triggers. The set-aside files are kept as ${kept.join(", ")}`
          + (replaced.length ? `, and the empty database it replaced as ${replaced.join(", ")}.` : "."),
      };
      recordIncident(options.stateDirectory, incident);
      return incident;
    } catch (error) {
      throw new SchemaRecoveryError(`${database.name} schema recovery from ${candidate.name} failed: ${errorText(error)}. `
        + "Startup stopped before initializing stores; the original and any prepared recovery files are kept for the next start.", { cause: error });
    }
  }
  return null;
}

type DatabaseCheckProgress = (done: number, total: number) => void;

/** Check every state database before any store opens one. Returns the
    fallbacks taken; each is already recorded durably. */
export function checkStateDatabasesAtActivation(
  stateDirectory: string,
  { onDatabaseChecked, ...options }: {
    now?: Date; backupDirectory?: string; beforeSwapStep?: SwapStepHook; onDatabaseChecked?: DatabaseCheckProgress;
  } = {},
): StorageIncident[] {
  /* Swapping a damaged database aside is a startup mutation: against the
     operator's own directory it belongs to the activating Viewer (#1905). */
  assertStateStartupMutation(stateDirectory, "state database activation check");
  const incidents: StorageIncident[] = [];
  const databases = stateDatabases(stateDirectory);
  for (const [index, database] of databases.entries()) {
    try {
      const outcome = checkDatabaseAtActivation(database, { stateDirectory, ...options });
      if ("incident" in outcome) incidents.push(outcome.incident);
      if (outcome.state === "absent" || outcome.state === "ok" || outcome.state === "repaired") {
        const recovered = recoverSchemaSetAside(database, { stateDirectory, ...options });
        if (recovered) incidents.push(recovered);
      }
    } catch (error) {
      if (error instanceof SchemaRecoveryError) throw error;
      console.error(`[state durability] ${database.name} check failed: ${errorText(error)}`);
    }
    onDatabaseChecked?.(index + 1, databases.length);
  }
  return incidents;
}

/* ---- backups -------------------------------------------------------------- */

export type BackupOutcome =
  | { state: "disabled" | "absent" | "not-due" }
  | { state: "unchanged"; revision: string }
  | { state: "taken"; file: string; revision: string; bytes: number }
  | { state: "skipped-low-space"; incident: StorageIncident }
  | { state: "failed"; detail: string };

function defaultFreeBytes(directory: string): number | null {
  try {
    const stats = fs.statfsSync(directory);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return null;
  }
}

export function backupDatabase(
  database: StateDatabase,
  options: {
    backupDirectory: string;
    now?: Date;
    /** The revision of this database's last backup, when this process knows it. */
    lastRevision?: string | null;
    freeBytes?: (directory: string) => number | null;
  },
): BackupOutcome {
  if (!database.backup) return { state: "disabled" };
  if (!exists(database.filename)) return { state: "absent" };
  const now = options.now ?? new Date();
  const backups = listBackups(options.backupDirectory, database.name);
  const newest = backups[0];
  const age = newestBackupAge(backups, now, OFFSITE_COPY_CLOCK_SKEW_MS);
  if (age !== null && age < database.backup.intervalMs) return { state: "not-due" };
  const revision = readRevision(database);
  if (options.lastRevision && options.lastRevision === revision) return { state: "unchanged", revision };

  fs.mkdirSync(options.backupDirectory, { recursive: true, mode: 0o700 });
  let size = 0;
  for (const suffix of ["", "-wal"]) {
    try { size += fs.statSync(`${database.filename}${suffix}`).size; } catch { /* no WAL */ }
  }
  const free = (options.freeBytes ?? defaultFreeBytes)(options.backupDirectory);
  if (free !== null && free < 2 * size) {
    const incident: StorageIncident = {
      kind: "backup-skipped-low-space",
      database: database.name,
      at: now.toISOString(),
      message: `The backup of ${database.name} was skipped: ${free} bytes are free and it needs twice the database (${2 * size} bytes).`
        + (newest ? ` The newest backup is from ${new Date(newest.at).toISOString()}.` : " There is no backup yet."),
      corruptFiles: [],
      backup: newest?.name ?? null,
      backupAt: newest ? new Date(newest.at).toISOString() : null,
      backupAgeMs: newest ? now.getTime() - newest.at : null,
      detail: null,
    };
    recordIncidentDaily(path.dirname(database.filename), incident, now);
    return { state: "skipped-low-space", incident };
  }

  const name = `${backupPrefix(database.name)}${stamp(now)}.sqlite`;
  const target = path.join(options.backupDirectory, name);
  const partial = `${target}.partial`;
  removeTrio(partial);
  let source: BunDatabase | null = null;
  try {
    /* `VACUUM INTO` holds only a read transaction: writers carry on. */
    source = observeSqlite(new (sqliteDatabase())(database.filename, { readonly: true }), "state-durability");
    source.exec("PRAGMA busy_timeout = 5000");
    source.query("VACUUM INTO ?").run(partial);
  } catch (error) {
    removeTrio(partial);
    return { state: "failed", detail: errorText(error) };
  } finally {
    source?.close();
  }
  try {
    /* A backup is one self-contained file: no WAL to lose beside it. */
    const copy = observeSqlite(new (sqliteDatabase())(partial, { readwrite: true }), "state-durability");
    try { copy.exec("PRAGMA journal_mode = DELETE"); } finally { copy.close(); }
    const verdict = inspect(partial, "integrity_check", false);
    if (verdict.verdict !== "ok") throw new Error(`the copy failed its check: ${verdict.verdict === "corrupt" ? verdict.detail : verdict.detail}`);
    fs.rmSync(`${partial}-shm`, { force: true });
    fs.chmodSync(partial, 0o600);
    fsyncPath(partial);
    fs.renameSync(partial, target);
    restampBackupsAhead(options.backupDirectory, database.name, now);
    fsyncPath(options.backupDirectory);
  } catch (error) {
    removeTrio(partial);
    return { state: "failed", detail: errorText(error) };
  }
  return { state: "taken", file: target, revision, bytes: fs.statSync(target).size };
}

/** Apply each database's retention, then the shared size budget: the oldest
    generations go first and the newest two of each database never do. */
export function pruneBackups(
  backupDirectory: string,
  databases: readonly StateDatabase[],
  options: { now?: Date; budgetBytes?: number } = {},
): string[] {
  const now = (options.now ?? new Date()).getTime();
  const budget = options.budgetBytes ?? BACKUP_BUDGET_BYTES;
  const removed: string[] = [];
  const remove = (backup: BackupFile) => {
    try {
      fs.rmSync(backup.file, { force: true });
      removed.push(backup.name);
    } catch (error) {
      console.error(`[state durability] could not evict ${backup.name}: ${errorText(error)}`);
    }
  };
  const kept: { backup: BackupFile; evictable: boolean }[] = [];
  for (const database of databases) {
    if (!database.backup) continue;
    const backups = listBackups(backupDirectory, database.name);
    const keep = retained(backups, database.backup.retention, now);
    backups.forEach((backup, index) => {
      if (!keep.has(backup)) remove(backup);
      else kept.push({ backup, evictable: index >= PROTECTED_GENERATIONS });
    });
  }
  let total = kept.reduce((sum, entry) => sum + entry.backup.bytes, 0);
  const evictable = kept.filter((entry) => entry.evictable).sort((left, right) => left.backup.at - right.backup.at);
  for (const entry of evictable) {
    if (total <= budget) break;
    remove(entry.backup);
    total -= entry.backup.bytes;
  }
  return removed;
}

function retained(backups: readonly BackupFile[], retention: BackupRetention, now: number): Set<BackupFile> {
  if (retention.kind === "newest") return new Set(backups.slice(0, retention.count));
  const newest = backups.slice(0, TIERED_NEWEST_GENERATIONS);
  const keep = new Set(newest);
  /* A four-hour window the newest tier already covers needs no second copy. */
  const covered = new Set(newest.map((backup) => Math.floor(backup.at / (4 * HOUR))));
  const fourHourly = new Set<number>();
  const daily = new Set<number>();
  for (const backup of backups.slice(TIERED_NEWEST_GENERATIONS)) {
    const age = now - backup.at;
    if (age <= DAY) {
      const bucket = Math.floor(backup.at / (4 * HOUR));
      if (fourHourly.size < 6 && !fourHourly.has(bucket) && !covered.has(bucket)) {
        fourHourly.add(bucket);
        keep.add(backup);
      }
    } else if (age <= 4 * DAY) {
      const bucket = Math.floor(backup.at / DAY);
      if (daily.size < 3 && !daily.has(bucket)) {
        daily.add(bucket);
        keep.add(backup);
      }
    }
  }
  return keep;
}

/* ---- dead files ----------------------------------------------------------- */

function defaultPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The writer PID a temp file name carries (`…<name>.<pid>.<nonce>.tmp`,
    `…<name>.<pid>.tmp`, `…<name>.<pid>-<ms>.tmp`), or null. */
function tempOwnerPid(name: string): number | null {
  for (const segment of name.slice(0, -".tmp".length).split(".")) {
    const match = /^(\d{1,7})(?:-\d+)?$/.exec(segment);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid > 0 && pid <= PID_MAX) return pid;
  }
  return null;
}

/** Remove temp files left in the state directory by killed writers: the
    owner PID is dead and the file is at least an hour old. */
export function sweepStaleTempFiles(
  directory: string,
  options: { now?: number; pidAlive?: (pid: number) => boolean; minAgeMs?: number } = {},
): string[] {
  const now = options.now ?? Date.now();
  const alive = options.pidAlive ?? defaultPidAlive;
  const minAge = options.minAgeMs ?? TEMP_SWEEP_MIN_AGE_MS;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
    const pid = tempOwnerPid(entry.name);
    if (pid === null) continue;
    const file = path.join(directory, entry.name);
    try {
      if (now - fs.statSync(file).mtimeMs < minAge) continue;
      if (alive(pid)) continue;
      fs.unlinkSync(file);
      removed.push(entry.name);
    } catch {
      /* Renamed or removed by its writer meanwhile. */
    }
  }
  return removed;
}

/** Files nothing reads any more (design §2.3): `orchestrator.json`, and the
    zero-byte `pipelines.sqlite` and `registry.sqlite`. */
export function removeDeadStateFiles(directory: string): string[] {
  const removed: string[] = [];
  const dead: { name: string; onlyEmpty: boolean }[] = [
    { name: "orchestrator.json", onlyEmpty: false },
    { name: "pipelines.sqlite", onlyEmpty: true },
    { name: "registry.sqlite", onlyEmpty: true },
  ];
  for (const { name, onlyEmpty } of dead) {
    const file = path.join(directory, name);
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || (onlyEmpty && stat.size !== 0)) continue;
      fs.unlinkSync(file);
      removed.push(name);
    } catch {
      /* Absent. */
    }
  }
  return removed;
}

/* ---- the running release -------------------------------------------------- */

function recordBackupFailure(stateDirectory: string, backupDirectory: string, database: string, detail: string, now: Date): void {
  const newest = listBackups(backupDirectory, database)[0];
  recordIncidentDaily(stateDirectory, {
    kind: "backup-failed",
    database,
    at: now.toISOString(),
    message: `The backup of ${database} failed: ${detail}.`
      + (newest ? ` The newest good backup is from ${new Date(newest.at).toISOString()}.` : " There is no backup yet."),
    corruptFiles: [],
    backup: newest?.name ?? null,
    backupAt: newest ? new Date(newest.at).toISOString() : null,
    backupAgeMs: newest ? now.getTime() - newest.at : null,
    detail,
  }, now);
}

/** One backup pass over every database, then retention. `lastRevisions`
    carries what this process last copied, so an unchanged database is skipped. */
export function runBackupPass(
  stateDirectory: string,
  lastRevisions: Map<string, string>,
  options: { now?: Date; freeBytes?: (directory: string) => number | null; budgetBytes?: number } = {},
): Map<string, BackupOutcome> {
  assertStateStartupMutation(stateDirectory, "state backup pass");
  const databases = stateDatabases(stateDirectory, options.now);
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  const outcomes = new Map<string, BackupOutcome>();
  for (const database of databases) {
    let outcome: BackupOutcome;
    try {
      outcome = backupDatabase(database, {
        backupDirectory,
        ...(options.now ? { now: options.now } : {}),
        ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
        lastRevision: lastRevisions.get(database.name) ?? null,
      });
    } catch (error) {
      outcome = { state: "failed", detail: errorText(error) };
    }
    if (outcome.state === "taken" || outcome.state === "unchanged") lastRevisions.set(database.name, outcome.revision);
    if (outcome.state === "failed") recordBackupFailure(stateDirectory, backupDirectory, database.name, outcome.detail, options.now ?? new Date());
    outcomes.set(database.name, outcome);
  }
  applyRetention(backupDirectory, databases, options.now ?? new Date(), options.budgetBytes);
  return outcomes;
}

function applyRetention(backupDirectory: string, databases: readonly StateDatabase[], now: Date, budgetBytes?: number): void {
  try {
    pruneBackups(backupDirectory, databases, { now, ...(budgetBytes !== undefined ? { budgetBytes } : {}) });
    sweepStalePartials(backupDirectory, now.getTime());
  } catch (error) {
    console.error(`[state durability] backup retention failed: ${errorText(error)}`);
  }
}

/** The databases due for a copy that changed since this process last copied
    them. This is the cheap part of a pass (a directory listing and one
    revision query each), so the Viewer runs it on its own thread and starts
    the backup worker only when something needs copying. */
export function backupsDue(stateDirectory: string, lastRevisions: ReadonlyMap<string, string>, now = new Date()): string[] {
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  return stateDatabases(stateDirectory, now).filter((database) => {
    if (!database.backup || !exists(database.filename)) return false;
    const age = newestBackupAge(listBackups(backupDirectory, database.name), now, OFFSITE_COPY_CLOCK_SKEW_MS);
    if (age !== null && age < database.backup.intervalMs) return false;
    const last = lastRevisions.get(database.name);
    return !last || last !== readRevision(database);
  }).map((database) => database.name);
}

/* ---- a fresh copy on demand ----------------------------------------------- */

/** The databases among `names` that exist and have no copy from the last
    `FRESH_COPY_MAX_AGE_MS`. A listing only: cheap enough for a request. */
export function databasesWithoutFreshCopy(stateDirectory: string, names: readonly string[] = LARGE_STORES, now = new Date()): StateDatabase[] {
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  return stateDatabases(stateDirectory, now).filter((database) => {
    if (!names.includes(database.name) || !exists(database.filename)) return false;
    const age = newestBackupAge(listBackups(backupDirectory, database.name).filter((copy) => copy.bytes > 0), now, 0);
    return age === null || age > FRESH_COPY_MAX_AGE_MS;
  });
}

const COPY_NOT_KEPT = "no copy from the last hour was left when the pass ended";

/** Copy each of `names` that has no fresh copy, whatever the interval says.
    Retention runs before each copy, so what the last one superseded makes room
    for the next, and again when the pass ends, also after a failure. The first
    copy that cannot be made ends the pass: its outcome is the last one in the
    answer, and the caller stops. Success is answered for what is on disk after
    the last retention, never for a copy that was only taken. */
export function ensureFreshCopies(
  stateDirectory: string,
  names: readonly string[] = LARGE_STORES,
  options: { now?: Date; freeBytes?: (directory: string) => number | null; budgetBytes?: number } = {},
): Map<string, BackupOutcome> {
  assertDeploymentStateCopy(stateDirectory);
  const now = options.now ?? new Date();
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  const outcomes = new Map<string, BackupOutcome>();
  const missing = databasesWithoutFreshCopy(stateDirectory, names, now);
  if (!missing.length) return outcomes;
  const retain = () => applyRetention(backupDirectory, stateDatabases(stateDirectory, now), now, options.budgetBytes);
  for (const database of missing) {
    retain();
    let outcome: BackupOutcome;
    try {
      outcome = backupDatabase({ ...database, backup: { ...database.backup!, intervalMs: 0 } }, {
        backupDirectory, now, ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
      });
    } catch (error) {
      outcome = { state: "failed", detail: errorText(error) };
    }
    if (outcome.state === "failed") recordBackupFailure(stateDirectory, backupDirectory, database.name, outcome.detail, now);
    outcomes.set(database.name, outcome);
    if (outcome.state !== "taken") break;
  }
  retain();
  if (freshCopyFailure(outcomes) === null) {
    const ended = options.now ?? new Date();
    for (const { name } of databasesWithoutFreshCopy(stateDirectory, names, ended)) {
      outcomes.set(name, { state: "failed", detail: COPY_NOT_KEPT });
      recordBackupFailure(stateDirectory, backupDirectory, name, COPY_NOT_KEPT, ended);
    }
  }
  return outcomes;
}

/** A release switch that has no fresh copy to go back to. */
export class DeploymentCopyRefusal extends Error {
  constructor(reason: string) {
    super(`No fresh local copy of the state databases could be made, so the release was not switched: ${reason}`);
    this.name = "DeploymentCopyRefusal";
  }
}

/** Why the copies `ensureFreshCopies` answered are not all there, or null. */
export function freshCopyFailure(outcomes: ReadonlyMap<string, BackupOutcome>): string | null {
  for (const [name, outcome] of outcomes) {
    if (outcome.state === "taken") continue;
    if (outcome.state === "skipped-low-space") return outcome.incident.message;
    return `the copy of ${name} failed: ${outcome.state === "failed" ? outcome.detail : outcome.state}`;
  }
  return null;
}

/** The copy every release switch waits for, off the caller's thread, while
    the current release still serves. Answers at once when both stores have a
    fresh one; throws {@link DeploymentCopyRefusal} when one cannot be made. */
export async function ensureDeploymentCopiesInWorker(
  stateDirectory: string,
  options: { launch?: { executable: string; workerPath: string } } = {},
): Promise<void> {
  if (!databasesWithoutFreshCopy(stateDirectory).length) return;
  let failure: string | null;
  try {
    failure = freshCopyFailure(await ensureFreshCopiesInWorker(stateDirectory, LARGE_STORES, options));
    const missing = databasesWithoutFreshCopy(stateDirectory)[0];
    if (failure === null && missing) failure = `the copy of ${missing.name} failed: ${COPY_NOT_KEPT}`;
  } catch (error) {
    failure = errorText(error);
  }
  if (failure !== null) throw new DeploymentCopyRefusal(failure);
}

export async function ensureFreshCopiesInWorker(
  stateDirectory: string,
  databases: readonly string[],
  options: { launch?: { executable: string; workerPath: string } } = {},
): Promise<Map<string, BackupOutcome>> {
  const response = await runDurabilityWorker({ stateDirectory, lastRevisions: [], operation: "fresh-copies", databases: [...databases] }, options);
  return new Map(response.outcomes);
}

export interface BackupWorkerRequest {
  stateDirectory: string;
  lastRevisions: [string, string][];
  /** `fresh-copies`: the databases that must have a copy from the last hour. */
  databases?: string[];
  operation?: "fresh-copies" | "activation" | "checkpoint" | "retirement-guard" | "worktree-recovery" | "waiting-form-refs";
  fence?: Pick<HotStateAuthority, "epoch" | "releaseRevision">;
  revision?: string;
  owner?: import("@/lib/processIdentity").ProcessIdentity;
}

export interface BackupWorkerResponse {
  outcomes: [string, BackupOutcome][];
  incidents?: StorageIncident[];
  recoveryFailure?: string;
  /** `fresh-copies`: why the copies are not all there. The launcher's terminal
      command reads it, having no rules of its own for the outcomes. */
  copyFailure?: string;
  worktreeRecoveryFinished?: true;
  worktreeRecovery?: { folded: number; leftAlone: number };
  waitingFormRefsFinished?: true;
  checkpoint?: import("./hotStateAuthority").HotStateCheckpoint["revisions"];
  checkpointFailure?: string;
}

/** The worker's side: one pass over the request, answered as one JSON line. */
export function answerBackupWorkerRequest(request: BackupWorkerRequest, onDatabaseChecked?: DatabaseCheckProgress): BackupWorkerResponse {
  if (request.operation === "activation") {
    try {
      return { outcomes: [], incidents: checkStateDatabasesAtActivation(request.stateDirectory, { onDatabaseChecked }) };
    } catch (error) {
      if (error instanceof SchemaRecoveryError) return { outcomes: [], recoveryFailure: error.message };
      throw error;
    }
  }
  if (request.operation === "fresh-copies") {
    const outcomes = ensureFreshCopies(request.stateDirectory, request.databases);
    const copyFailure = freshCopyFailure(outcomes);
    return { outcomes: [...outcomes], ...(copyFailure === null ? {} : { copyFailure }) };
  }
  return { outcomes: [...runBackupPass(request.stateDirectory, new Map(request.lastRevisions))] };
}

const BACKUP_WORKER_TIMEOUT_MS = 15 * MINUTE;

class DurabilityWorkerTimeoutError extends Error {}

type CheckpointStep = RollbackMirrorStep | "worker-start" | "worker-exit";
type MirrorSizes = Partial<Record<RollbackMirrorStep, number>>;

/** Keep only an allowlisted step and its observed start. Arbitrary stderr
    never enters the deployment record, even if a line spans several chunks. */
function checkpointTiming(sizes: MirrorSizes) {
  let step: CheckpointStep = "worker-start";
  let started = performance.now();
  let line = "";
  let oversized = false;
  return {
    read(chunk: string) {
      let startedLegacy = false;
      const parts = chunk.split("\n");
      for (const [index, part] of parts.entries()) {
        if (line.length + part.length > 64) oversized = true;
        if (!oversized) line += part;
        if (index === parts.length - 1) break;
        const match = /^\[checkpoint-step\] (flows|pipelines|pipelines_archive|workflows|legacy-mirrors|worker-exit)$/.exec(line);
        if (!oversized && match) {
          step = match[1] as CheckpointStep;
          started = performance.now();
          startedLegacy ||= step === "legacy-mirrors";
        }
        line = "";
        oversized = false;
      }
      return startedLegacy;
    },
    summary(outcome: "timeout" | "failed", origin: "adapter-fallback" | "viewer") {
      const bytes = sizes[step as RollbackMirrorStep] ?? "unknown";
      return `checkpoint timing origin=${origin} collection=${step} elapsed=${Math.round(performance.now() - started)}ms prior-bytes=${bytes} outcome=${outcome}`;
    },
  };
}

export function stateBackupWorkerLaunch(cwd = process.cwd()): { executable: string; workerPath: string } {
  const source = path.join(cwd, "src/lib/stateBackup.worker.ts");
  const bundled = path.join(cwd, ".next/server/state-backup-worker.js");
  const bunContainer = "/usr/local/bin/bun-container";
  if (fs.existsSync(source) && fs.existsSync(bunContainer)) return { executable: bunContainer, workerPath: source };
  if (fs.existsSync(bundled)) {
    return { executable: process.versions.bun ? process.execPath : (process.env.LLV_BUN_EXECUTABLE || "bun"), workerPath: bundled };
  }
  return { executable: process.execPath, workerPath: source };
}

/**
 * One backup pass in a process of its own. `VACUUM INTO`, the copy's
 * `integrity_check` and the fsync are synchronous SQLite and file calls that
 * take most of a second on the live databases; on the Viewer's thread they
 * would stall every request that long. Updates `lastRevisions` from what the
 * worker copied.
 */
export async function runBackupPassInWorker(
  stateDirectory: string,
  lastRevisions: Map<string, string>,
  options: { launch?: { executable: string; workerPath: string } } = {},
): Promise<Map<string, BackupOutcome>> {
  const response = await runDurabilityWorker({ stateDirectory, lastRevisions: [...lastRevisions] }, options);
  const outcomes = new Map(response.outcomes);
  for (const [name, outcome] of outcomes) {
    if (outcome.state === "taken" || outcome.state === "unchanged") lastRevisions.set(name, outcome.revision);
  }
  return outcomes;
}

/** Activation awaits the same recovery decisions, with SQLite work off-thread. */
export async function checkStateDatabasesInWorker(stateDirectory: string, onDatabaseChecked?: DatabaseCheckProgress): Promise<StorageIncident[]> {
  assertStateStartupMutation(stateDirectory, "state database activation check");
  const response = await runDurabilityWorker({ stateDirectory, lastRevisions: [], operation: "activation" }, { onDatabaseChecked }).catch(error => {
    // A missing verdict can follow a partial recovery. Even a launch refusal
    // leaves any eligible set-aside state unchecked, so stores must not open.
    throw new SchemaRecoveryError(`The activation worker returned no recovery verdict: ${errorText(error)}. Startup stopped before initializing stores.`, { cause: error });
  });
  if (response.recoveryFailure) throw new SchemaRecoveryError(response.recoveryFailure);
  if (!Array.isArray(response.incidents)) throw new SchemaRecoveryError("the activation worker returned no incidents result; startup stopped before initializing stores");
  return response.incidents;
}

/** Rollback mirrors can contain retained history. Their encoding and fsync
    run in the leased worker while the Viewer remains able to acknowledge. */
export async function checkpointHotStateRollbackMirrorsInWorker(
  stateDirectory: string,
  { epoch, releaseRevision }: Pick<HotStateAuthority, "epoch" | "releaseRevision">,
  fallback?: {
    timeoutMs: number;
    workerDeadline: number;
    mirrorSizes: MirrorSizes;
    legacy?: Awaited<ReturnType<typeof legacyRollbackMirrorBudget>>;
    launch?: { executable: string; workerPath: string };
  },
) {
  const legacy = fallback?.legacy ?? await legacyRollbackMirrorBudget(stateDirectory);
  const timing = checkpointTiming({ ...fallback?.mirrorSizes, "legacy-mirrors": legacy.priorBytes });
  try {
    const response = await runDurabilityWorker({
      stateDirectory, lastRevisions: [], operation: "checkpoint", fence: { epoch, releaseRevision },
    }, {
      timeoutMs: fallback?.timeoutMs ?? 10_000,
      deadline: fallback?.workerDeadline,
      launch: fallback?.launch,
      checkpoint: { read: timing.read, legacyTimeoutMs: legacy.timeoutMs },
    });
    if (response.checkpointFailure) throw new Error(response.checkpointFailure);
    if (!response.checkpoint) throw new Error("the checkpoint worker returned no revisions");
    return response.checkpoint;
  } catch (error) {
    const outcome = error instanceof DurabilityWorkerTimeoutError ? "timeout" : "failed";
    throw new Error(`${errorText(error).slice(0, 240)}; ${timing.summary(outcome, fallback ? "adapter-fallback" : "viewer")}`, { cause: error });
  }
}

/** The catalog and transcript evidence are read synchronously. Run recovery
    and its follow-up scan on the leased worker, outside the HTTP thread. */
export async function recoverWorktreesInWorker(stateDirectory: string, signal: AbortSignal): Promise<{ folded: number; leftAlone: number }> {
  assertStateStartupMutation(stateDirectory, "worktree project recovery");
  const response = await runDurabilityWorker({ stateDirectory, lastRevisions: [], operation: "worktree-recovery" }, { signal });
  const recovery = response.worktreeRecovery;
  if (response.worktreeRecoveryFinished !== true || !recovery
    || !Number.isSafeInteger(recovery.folded) || recovery.folded < 0
    || !Number.isSafeInteger(recovery.leftAlone) || recovery.leftAlone < 0) {
    throw new Error("the worktree recovery worker returned no commit or verified no-op result");
  }
  return recovery;
}

export async function migrateWaitingFormRefsInWorker(stateDirectory: string, signal: AbortSignal): Promise<void> {
  assertStateStartupMutation(stateDirectory, "Waiting form reference migration");
  const response = await runDurabilityWorker({ stateDirectory, lastRevisions: [], operation: "waiting-form-refs" }, { signal });
  if (response.waitingFormRefsFinished !== true) throw new Error("the Waiting form reference migration worker returned no verdict");
}

async function runDurabilityWorker(
  request: BackupWorkerRequest,
  options: {
    launch?: { executable: string; workerPath: string };
    timeoutMs?: number;
    deadline?: number;
    signal?: AbortSignal;
    onDatabaseChecked?: DatabaseCheckProgress;
    checkpoint?: { read: (chunk: string) => boolean; legacyTimeoutMs: number };
  } = {},
): Promise<BackupWorkerResponse> {
  const { stateDirectory } = request;
  const launch = options.launch ?? stateBackupWorkerLaunch();
  const { endLeasedHelper, leasedHelperInput, spawnLeasedHelper } = await import("@/lib/helperLease");
  options.signal?.throwIfAborted();
  // Readiness waits for the activation verdict, so that worker inherits the
  // Viewer's scheduling priority. Background backups can yield CPU.
  const useNice = request.operation !== "activation" && request.operation !== "waiting-form-refs" && fs.existsSync("/usr/bin/nice");
  const started = performance.now();
  const absoluteDeadline = options.deadline ?? Infinity;
  const timeoutMs = Math.min(options.timeoutMs ?? BACKUP_WORKER_TIMEOUT_MS, Math.floor(absoluteDeadline - started));
  if (timeoutMs <= 0) throw new DurabilityWorkerTimeoutError("hot-state checkpoint exhausted its quiescence deadline before launch");
  /* Under a lease: a pass that outlives its Viewer would keep the service's
     cgroup populated after it (src/lib/helperLease.ts). */
  const child = spawnLeasedHelper("state-backup", {
    command: useNice ? "/usr/bin/nice" : launch.executable,
    args: [...(useNice ? ["-n", "10", launch.executable] : []), launch.workerPath],
    cwd: process.cwd(),
    env: { ...process.env, LLV_STATE_DIR: stateDirectory, LLV_CHECKPOINT_TIMING: options.checkpoint ? "1" : undefined },
  }, stateDirectory, { input: true, stdout: "pipe", stderr: options.checkpoint ? "pipe" : "inherit", followRelease: false });
  const input = leasedHelperInput(child);
  const response = await new Promise<BackupWorkerResponse>((resolve, reject) => {
    let output = "";
    let timedOut = false;
    const expire = () => {
      timedOut = true;
      endLeasedHelper(child);
      // Activation may open stores next; wait for the guardian to reap the
      // worker before reporting its timeout, so recovery cannot race imports.
    };
    let phaseBudget = timeoutMs;
    let phaseDeadline = started + timeoutMs;
    const checkpoint = options.checkpoint;
    const initialDelay = checkpoint ? Math.max(0, Math.ceil(phaseDeadline - performance.now())) : timeoutMs;
    let timeout = setTimeout(expire, initialDelay);
    timeout.unref?.();
    if (checkpoint) {
      let legacyStarted = false;
      child.stderr!.setEncoding("utf8").on("data", (chunk: string) => {
        if (!checkpoint.read(chunk) || timedOut || legacyStarted) return;
        const now = performance.now();
        if (now >= phaseDeadline) return;
        legacyStarted = true;
        clearTimeout(timeout);
        phaseBudget = Math.min(checkpoint.legacyTimeoutMs, absoluteDeadline - now);
        phaseDeadline = now + phaseBudget;
        timeout = setTimeout(expire, phaseBudget);
        timeout.unref?.();
      });
    }
    const abort = () => endLeasedHelper(child);
    options.signal?.addEventListener("abort", abort, { once: true });
    const cleanup = () => {
      clearTimeout(timeout);
      options.signal?.removeEventListener("abort", abort);
    };
    child.stdout!.setEncoding("utf8");
    let nextLine = 0;
    let checked = 0;
    const databaseCount = options.onDatabaseChecked ? stateDatabases(stateDirectory).length : 0;
    child.stdout!.on("data", (chunk: string) => {
      output += chunk;
      if (!options.onDatabaseChecked) return;
      for (let end = output.indexOf("\n", nextLine); end !== -1; end = output.indexOf("\n", nextLine)) {
        const match = /^\{"activationProgress":\[(\d+),(\d+)\]\}$/.exec(output.slice(nextLine, end));
        nextLine = end + 1;
        if (!match) continue;
        const done = Number(match[1]), total = Number(match[2]);
        if (done !== checked + 1 || done > total || total !== databaseCount) continue;
        checked = done;
        options.onDatabaseChecked(done, total);
      }
    });
    input.on("error", () => { /* the exit below reports it */ });
    child.once("error", (error) => {
      cleanup();
      reject(error);
    });
    child.once("close", (code, signal) => {
      cleanup();
      try {
        options.signal?.throwIfAborted();
        if (timedOut || (checkpoint && performance.now() > phaseDeadline)) {
          throw new DurabilityWorkerTimeoutError(`the backup worker ran past ${Math.floor(phaseBudget)} ms${timedOut ? " and was stopped" : ""}`);
        }
        if (code !== 0) throw new Error(`the backup worker exited with ${code ?? signal}`);
        resolve(JSON.parse(output.trim().split("\n").at(-1) ?? "") as BackupWorkerResponse);
      } catch (error) {
        reject(error);
      }
    });
    if (options.signal?.aborted) abort();
    input.end(JSON.stringify(request));
  });
  return response;
}

/** A `.partial` backup whose writer died mid-copy. */
function sweepStalePartials(backupDirectory: string, now: number): void {
  let entries: string[];
  try {
    entries = fs.readdirSync(backupDirectory);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!/\.sqlite\.partial(-wal|-shm|-journal)?$/.test(name)) continue;
    const file = path.join(backupDirectory, name);
    try {
      if (now - fs.statSync(file).mtimeMs >= TEMP_SWEEP_MIN_AGE_MS) fs.rmSync(file, { force: true });
    } catch {
      /* Gone meanwhile. */
    }
  }
}

/** The board card for a fallback: the operator sees it where they look. */
export function storageIncidentTaskText(incident: StorageIncident): string {
  const title = incident.kind === "database-restored"
    ? `State database ${incident.database} was restored from a backup`
    : incident.kind === "database-fallback-failed"
      ? `State database ${incident.database} was damaged and could not be restored`
      : incident.kind === "database-schema-repaired"
        ? `State database ${incident.database} had triggers this SQLite cannot compile; they were rebuilt`
        : incident.kind === "database-incompatible"
          ? `State database ${incident.database} holds a statement this SQLite cannot compile`
          : incident.kind === "database-recovered"
            ? `State database ${incident.database} was put back after an earlier release set it aside`
            : `State database ${incident.database} was damaged and started empty`;
  return `${title}\n\n${incident.message}`;
}

export function storageIncidentClientRequestId(incident: StorageIncident): string {
  return `storage-incident:${incident.database}:${incident.at}`;
}

interface DurabilityTimerStore {
  __llvStateDurabilityTimer?: ReturnType<typeof setInterval>;
}

const BACKUP_TICK_MS = MINUTE;

function hoursText(intervalMs: number): string {
  const hours = Number((intervalMs / HOUR).toFixed(2));
  return hours === 1 ? "hour" : `${hours} hours`;
}

function intervalIncident(kind: "backup-interval-invalid" | "backup-interval-mode", now: Date, message: string, detail: string): StorageIncident {
  return { kind, database: LARGE_STORES.join(", "), at: now.toISOString(), message, corruptFiles: [], backup: null, backupAt: null, backupAgeMs: null, detail };
}

/** Says once that a configured value is not in use. The record keeps a
    restarted Viewer from repeating the same problem within a day. */
export function reportBackupIntervalProblem(stateDirectory: string, reported: string | null, now = new Date()): string | null {
  const { problem, intervalMs } = readLargeStoreBackupInterval(stateDirectory, now);
  if (!problem || problem === reported) return problem;
  const previous = readIncidentRecord(stateDirectory).findLast((incident) => incident.kind === "backup-interval-invalid");
  if (previous?.detail === problem && now.getTime() - Date.parse(previous.at) < DAY) return problem;
  recordIncident(stateDirectory, intervalIncident("backup-interval-invalid", now,
    `A setting in ${BACKUP_SETTINGS_FILE} is not used: ${problem}. The large databases are copied every ${hoursText(intervalMs)}.`, problem));
  return problem;
}

export type BackupIntervalMode = "configured" | "hourly-fallback";

/** Records each change between the configured interval and the hourly fallback
    once. `reported` is the mode this process last saw; a started Viewer takes
    it from the record, whose `detail` holds it. Without a record the mode was
    the configured one, so an installation that starts in the fallback says so. */
export function reportBackupIntervalMode(stateDirectory: string, reported: BackupIntervalMode | null, now = new Date()): BackupIntervalMode {
  const { fallback, intervalMs, reason } = readLargeStoreBackupInterval(stateDirectory, now);
  const mode: BackupIntervalMode = fallback ? "hourly-fallback" : "configured";
  const previous = reported ?? readIncidentRecord(stateDirectory).findLast((incident) => incident.kind === "backup-interval-mode")?.detail ?? "configured";
  if (mode === previous) return mode;
  recordIncident(stateDirectory, intervalIncident("backup-interval-mode", now, fallback
    ? `The large databases are now copied every ${hoursText(intervalMs)}, because ${reason}. The configured interval returns with a recent outside copy (${BACKUP_SETTINGS_FILE}).`
    : `The large databases are copied at the configured interval again, every ${hoursText(intervalMs)}: ${reason}.`, mode));
  return mode;
}

/**
 * After activation: sweep dead files, raise the board card for each fallback,
 * and arm the backup timer. The timer belongs to the release that owns
 * traffic; each tick asks, and a demoted release stops its own clock.
 */
export function startStateDurability(options: {
  stateDirectory: string;
  incidents: readonly StorageIncident[];
  ownsTraffic: () => boolean;
  raiseBoardCard?: (incident: StorageIncident) => Promise<void>;
  tickMs?: number;
  now?: () => Date;
  /** Test seam; the Viewer runs each pass in the backup worker. */
  runPass?: (stateDirectory: string, lastRevisions: Map<string, string>) => Promise<unknown>;
}): { stop(): void } {
  assertStateStartupMutation(options.stateDirectory, "state durability sweep");
  const store = globalThis as DurabilityTimerStore;
  if (store.__llvStateDurabilityTimer) clearInterval(store.__llvStateDurabilityTimer);
  try {
    sweepStaleTempFiles(options.stateDirectory);
    removeDeadStateFiles(options.stateDirectory);
  } catch (error) {
    console.error(`[state durability] cleanup failed: ${errorText(error)}`);
  }
  const raise = options.raiseBoardCard ?? ((incident) => raiseStorageIncidentCard(options.stateDirectory, incident));
  for (const incident of options.incidents) {
    void raise(incident).catch((error) => console.error(`[state durability] board card for ${incident.database} failed: ${errorText(error)}`));
  }
  const lastRevisions = new Map<string, string>();
  const runPass = options.runPass ?? runBackupPassInWorker;
  let running = false;
  let intervalProblem: string | null = null;
  let intervalMode: BackupIntervalMode | null = null;
  const timer = setInterval(() => {
    if (!options.ownsTraffic()) {
      clearInterval(timer);
      if (store.__llvStateDurabilityTimer === timer) delete store.__llvStateDurabilityTimer;
      return;
    }
    if (running) return;
    let due: string[];
    try {
      const now = options.now?.() ?? new Date();
      intervalProblem = reportBackupIntervalProblem(options.stateDirectory, intervalProblem, now);
      intervalMode = reportBackupIntervalMode(options.stateDirectory, intervalMode, now);
      due = backupsDue(options.stateDirectory, lastRevisions, now);
    } catch (error) {
      console.error(`[state durability] backup schedule failed: ${errorText(error)}`);
      return;
    }
    if (!due.length) return;
    running = true;
    void runPass(options.stateDirectory, lastRevisions)
      .catch((error: unknown) => console.error(`[state durability] backup pass failed: ${errorText(error)}`))
      .finally(() => { running = false; });
  }, options.tickMs ?? BACKUP_TICK_MS);
  timer.unref?.();
  store.__llvStateDurabilityTimer = timer;
  return {
    stop() {
      clearInterval(timer);
      if (store.__llvStateDurabilityTimer === timer) delete store.__llvStateDurabilityTimer;
    },
  };
}

/** The Viewer's own project, the one its board incident cards belong to. While
    the repository's two GitHub names are still two keys, the card goes to the
    one a checkout on this machine resolved, so it lands on the board the
    operator sees rather than on a project nothing else is under. */
async function viewerProject(): Promise<string | null> {
  const [{ default: manifest }, { viewerRepositoryProjects }, { recordedProjectRemote }, { canonicalOrchestratorProject }] = await Promise.all([
    import("../../../package.json"),
    import("@/lib/projects/viewerRepository"),
    import("@/lib/projects/aliases"),
    import("@/lib/orchestrator/seats"),
  ]);
  const remote = process.env.LLV_VIEWER_CANONICAL_REMOTE?.trim() || manifest.repository.url.trim();
  const projects = viewerRepositoryProjects(remote, process.cwd());
  const project = projects.find((candidate) => recordedProjectRemote(candidate) !== null) ?? projects[0];
  return project ? canonicalOrchestratorProject(project) : null;
}

export async function raiseStorageIncidentCard(
  stateDirectory: string,
  incident: StorageIncident,
  project?: string | null,
): Promise<void> {
  const owner = project === undefined ? await viewerProject() : project;
  if (!owner) {
    console.error(`[state durability] no Viewer project to put the ${incident.database} incident card on`);
    return;
  }
  const [{ mutateTasksFile }, { createTask }] = await Promise.all([
    import("@/lib/tasks/store"),
    import("@/lib/tasks/commands"),
  ]);
  mutateTasksFile((state) => {
    const created = createTask(state.tasks, {
      project: owner,
      text: storageIncidentTaskText(incident),
      placement: "unplaced",
      clientRequestId: storageIncidentClientRequestId(incident),
    }, state.recentCreates);
    if (!created.ok || created.replay) return { state: undefined, result: undefined };
    return { state: { ...state, tasks: created.tasks, recentCreates: created.recentCreates }, result: undefined };
  }, path.join(stateDirectory, "tasks.json"));
}
