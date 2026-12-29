import { observeSqlite } from "@/lib/sqliteReadAttribution";
import { stateDatabaseBusy, stateLockAttempt } from "./lockWait";
import type { Database as BunDatabase } from "bun:sqlite";
import fs from "node:fs";
import path from "node:path";

import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { ATTEMPT_PROTECTION_INDEXES, TEMPORARY_DATA_INDEXES } from "@/lib/runtime/retentionSchema";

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
 *   snapshots in steps and prunes the generations to the retention tiers
 *   and a size budget, off the Viewer's thread.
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
const BACKUP_WORKER_TIMEOUT_MS = 15 * MINUTE;
const BACKUP_TICK_MS = MINUTE;
const LARGE_STORE_BACKUP_INTERVAL_MS = HOUR;
// Leave a whole worker deadline, the next timer tick and one minute of
// scheduling headroom before the last proven copy turns an hour old.
const REFRESH_AFTER = HOUR - BACKUP_WORKER_TIMEOUT_MS - 2 * BACKUP_TICK_MS;
const TIERED_NEWEST_GENERATIONS = 3;
const INCIDENT_VISIBLE_MS = 7 * DAY;
const INCIDENT_RECORD_CAP = 50;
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

export function stateDatabases(stateDirectory: string): StateDatabase[] {
  const at = (name: string) => path.join(stateDirectory, name);
  return [
    {
      name: "state.sqlite",
      filename: at("state.sqlite"),
      check: "integrity_check",
      backup: { intervalMs: LARGE_STORE_BACKUP_INTERVAL_MS, retention: { kind: "tiered" } },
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
      backup: { intervalMs: LARGE_STORE_BACKUP_INTERVAL_MS, retention: { kind: "tiered" } },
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
    | "database-schema-repaired" | "database-incompatible" | "database-recovered";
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
  epoch: number;
  displaced?: number;
  rollbackLink?: string;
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
  const linked = new Map<string, BackupFile>();
  for (const name of entries) {
    if (!name.startsWith(prefix) || !name.endsWith(".sqlite")) continue;
    const match = /^([^.]+)(?:\.([gd])([1-9]\d*))?$/.exec(name.slice(prefix.length, -".sqlite".length));
    if (!match) continue;
    const at = parseStamp(match[1]!);
    const sequence = Number(match[3] ?? 0);
    if (at === null || !Number.isSafeInteger(sequence)) continue;
    const epoch = match[2] === "g" ? sequence : 0;
    const file = path.join(backupDirectory, name);
    let stat: fs.BigIntStats;
    try { stat = fs.lstatSync(file, { bigint: true }); } catch { continue; }
    if (!stat.isFile()) continue;
    const copy: BackupFile = { name, file, at, bytes: Number(stat.size), epoch, ...(match[2] === "d" ? { displaced: sequence } : {}) };
    if (stat.nlink === BigInt(1)) {
      found.push(copy);
      continue;
    }
    // A rollback link and its displaced generation are one physical
    // snapshot. Before the displacement rename the original still wins.
    const key = `${stat.dev}:${stat.ino}`;
    const other = linked.get(key);
    if (!other) linked.set(key, copy);
    else if (copy.displaced || (!other.displaced && (copy.epoch - other.epoch || copy.at - other.at) > 0)) {
      copy.rollbackLink = other.file;
      linked.set(key, copy);
    } else other.rollbackLink = copy.file;
  }
  found.push(...linked.values());
  // Current copies come first. Preserve the order of earlier .g writers
  // until the next publication folds those files into the displaced set.
  return found.sort((left, right) => {
    if (left.displaced || right.displaced) return (right.displaced ?? Infinity) - (left.displaced ?? Infinity);
    return right.epoch - left.epoch || right.at - left.at;
  });
}

function rejectBackup(candidate: BackupFile, detail: string): void {
  // Only confirmed corruption retires a generation. Keep the original
  // outside listBackups' namespace before a restart can count it again.
  try {
    if (candidate.rollbackLink) fs.unlinkSync(candidate.rollbackLink);
    fs.renameSync(candidate.file, `${candidate.file}.rejected-${crypto.randomUUID()}`);
    fsyncPath(path.dirname(candidate.file));
  } catch (error) {
    throw new SchemaRecoveryError(`Could not set aside rejected backup ${candidate.name} (${detail}): ${errorText(error)}`, { cause: error });
  }
}

/** One replaceable verification record per large store, beside the locks.
    A missing or unreadable record costs a worker check. Never scan a large
    backup on the Viewer thread or in the activation deadline. */
function verificationFile(file: string, database: string): string {
  return `${path.dirname(file)}.${database}.verified.json`;
}

function backupIdentity(file: string): string {
  const stat = fs.lstatSync(file, { bigint: true });
  if (!stat.isFile()) throw new Error("expected a regular backup file");
  return `${path.basename(file)}:${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

function rememberVerification(file: string, database: string, identity?: string): void {
  try { writeJsonDurably(verificationFile(file, database), identity ?? backupIdentity(file), { sync: false }); }
  catch (error) { console.error(`[state durability] could not cache verification for ${database}: ${errorText(error)}`); }
}

function coversInterval(candidate: BackupFile | undefined, database: StateDatabase, now: Date, recheck: boolean): boolean {
  if (!candidate || candidate.displaced || !candidate.bytes || !database.backup) return false;
  const age = now.getTime() - candidate.at;
  if (age < 0 || age >= database.backup.intervalMs) return false;
  // A verified .g copy can be restored here, but the rollback release
  // needs a timestamp-only copy on the first pass.
  const readableOnRollback = candidate.epoch === 0;
  if (database.backup.retention.kind !== "tiered") return readableOnRollback;
  const file = candidate.file;
  let identity: string;
  try { identity = backupIdentity(file); } catch { return false; }
  const record = verificationFile(file, database.name);
  try {
    const stat = fs.lstatSync(record);
    if (stat.isFile() && stat.size <= 1024 && JSON.parse(fs.readFileSync(record, "utf8")) === identity) return readableOnRollback;
  } catch { /* Older copies and lost records need verification. */ }
  if (!recheck) return false;
  const verdict = inspect(file, "integrity_check", true);
  if (backupIdentity(file) !== identity) return false;
  if (verdict.verdict === "corrupt") rejectBackup(candidate, verdict.detail);
  if (verdict.verdict !== "ok") return false;
  rememberVerification(file, database.name, identity);
  return readableOnRollback;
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
  const incidents = [...readIncidentRecord(stateDirectory), incident].slice(-INCIDENT_RECORD_CAP);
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
      if (verdict.verdict === "corrupt" && !schemaRepair) {
        rejectBackup(candidate, verdict.detail);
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

// Only the sweep helper opens these stores in normal operation. Repair them
// in the activation worker without creating absent files or rebinding a walk
// to a guessed directory/version, which would erase its saved progress.
function repairRetentionIndexes(stateDirectory: string) {
  function repair(file: string, indexes: string) {
    try {
      const stat = fs.lstatSync(file, { throwIfNoEntry: false });
      if (!stat?.isFile() || stat.nlink !== 1) return;
      const db = observeSqlite(new (sqliteDatabase())(file, { readwrite: true }), "state-durability");
      try { db.exec(indexes); } finally { db.close(); }
    } catch (error) {
      console.error(`[state durability] ${path.basename(file)} index repair failed: ${errorText(error)}`);
    }
  }
  repair(path.join(stateDirectory, "temporary-data.sqlite"), TEMPORARY_DATA_INDEXES);
  const root = path.join(stateDirectory, "attempt-protection");
  if (!fs.lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    for (const file of ["root.sqlite", "quarantine.sqlite"]) {
      repair(path.join(root, entry.name, file), ATTEMPT_PROTECTION_INDEXES);
    }
  }
}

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
  try { repairRetentionIndexes(stateDirectory); }
  catch (error) { console.error(`[state durability] inventory discovery failed: ${errorText(error)}`); }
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

interface BackupOptions {
  backupDirectory: string;
  now?: Date;
  /** The revision of this database's last backup, when this process knows it. */
  lastRevision?: string | null;
  freeBytes?: (directory: string) => number | null;
}

/** The timer, role history and startup migrations can race. Hold an exclusive
    SQLite transaction on a separate empty file beside the backup directory,
    never on the source. A crashed worker releases it even across PID namespaces.
    Keep the lock file in place so every contender locks the same inode. */
function lockBackups(directory: string, scope: "pass" | "sync" | "publish", wait = false): BunDatabase {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const filename = fs.realpathSync(directory) + (scope === "pass" ? ".lock" : `.${scope}.lock`);
  const lock = observeSqlite(new (sqliteDatabase())(filename, { create: true }), "state-durability");
  try {
    lock.exec(wait ? "PRAGMA busy_timeout = 5000; BEGIN EXCLUSIVE" : "PRAGMA busy_timeout = 0; BEGIN EXCLUSIVE");
    return lock;
  } catch (error) {
    lock.close();
    throw error;
  }
}

type PreparedBackup = {
  state: "ready"; database: StateDatabase; source: string; partial: string; target: string;
  revision: string; displace?: { expected: string; fallback: string };
};

function prepareBackup(database: StateDatabase, options: BackupOptions): BackupOutcome | PreparedBackup {
  if (!database.backup) return { state: "disabled" };
  if (!exists(database.filename)) return { state: "absent" };
  const now = options.now ?? new Date();
  const latest = listBackups(options.backupDirectory, database.name)[0];
  if (coversInterval(latest, database, now, true)) return { state: "not-due" };
  const revision = readRevision(database);
  if (options.lastRevision && options.lastRevision === revision) return { state: "unchanged", revision };

  fs.mkdirSync(options.backupDirectory, { recursive: true, mode: 0o700 });
  // SQLite puts the WAL beside the resolved database. Open that very path
  // so the space check, WAL baseline and each step watch the same file.
  const source = fs.realpathSync(database.filename);
  const size = fs.statSync(source).size + walBytes(source);
  const free = (options.freeBytes ?? defaultFreeBytes)(options.backupDirectory);
  if (free !== null && free < 2 * size) {
    const newest = listBackups(options.backupDirectory, database.name).find(copy => copy.at <= now.getTime() && copy.bytes > 0);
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

  const destination = (date: Date) => path.join(options.backupDirectory, `${backupPrefix(database.name)}${stamp(date)}.sqlite`);
  const target = destination(now);
  // A prior .g snapshot can have been rejected by the integrity check.
  const current = latest?.epoch ? listBackups(options.backupDirectory, database.name)[0] : latest;
  const displace = current && (current.displaced ? current.rollbackLink : current.epoch || current.at > now.getTime())
    ? { expected: current.name, fallback: destination(new Date(now.getTime() - 1)) }
    : undefined;
  // Leave room for the startup copy and SQLite sidecars on long state paths.
  const partial = path.join(options.backupDirectory, `${database.name}.${crypto.randomUUID()}.partial`);
  return { state: "ready", database, source, partial, target, revision, displace };
}

const SYNC_COPY = "copy.partial";

function removeSyncPartial(directory: string): void {
  removeTrio(path.join(directory, SYNC_COPY));
  fs.rmdirSync(directory);
}

/** The two startup migrations need a synchronous copy before their next write.
    Only the scheduled worker holds a snapshot across paced steps. */
export function backupDatabase(database: StateDatabase, options: BackupOptions): BackupOutcome {
  let lock: BunDatabase | undefined;
  try {
    const plan = prepareBackup(database, options);
    if (plan.state !== "ready") return plan;
    lock = lockBackups(options.backupDirectory, "sync", true);
    // macOS SQLite rejects even an empty VACUUM INTO destination. Claim the
    // unique name as a private directory so the copy is protected until chmod.
    fs.mkdirSync(plan.partial, { mode: 0o700 });
    const partial = path.join(plan.partial, SYNC_COPY);
    try {
      const source = observeSqlite(new (sqliteDatabase())(plan.source, { readonly: true }), "state-durability");
      try {
        source.exec("PRAGMA busy_timeout = 5000");
        source.query("VACUUM INTO ?").run(partial);
      } finally { source.close(); }
      return publishBackup({ ...plan, partial });
    } finally {
      try { removeSyncPartial(plan.partial); } catch { /* The next sweep retries cleanup. */ }
    }
  } catch (error) {
    return { state: "failed", detail: errorText(error) };
  } finally { lock?.close(); }
}

/** 16 MiB leaves room below 64 MiB for SQLite's cached pages to spill at
    commit. At 96 MiB/s the two large stores (8 GiB) need about 86 seconds
    of writing, leaving most of the worker's 15 minutes for checks and I/O. */
const BACKUP_STEP_BYTES = 16 * 1024 ** 2;
const BACKUP_BYTES_PER_SECOND = 96 * 1024 ** 2;
/** Release the reader if writers consume another quarter GiB while it
    prevents WAL recycling. The next pass can retry the same revision. */
const BACKUP_WAL_GROWTH_BYTES = 256 * 1024 ** 2;

function walBytes(filename: string): number {
  return fs.statSync(`${filename}-wal`, { throwIfNoEntry: false })?.size ?? 0;
}

async function copySnapshot(filename: string, partial: string): Promise<void> {
  const { DatabaseSync, backup } = process.getBuiltinModule("node:sqlite") as typeof import("node:sqlite");
  const walLimit = walBytes(filename) + BACKUP_WAL_GROWTH_BYTES;
  const source = new DatabaseSync(filename, { readOnly: true });
  try {
    // Pin one read snapshot. Without the outer transaction each writer
    // could restart SQLite's online backup at page one between steps.
    source.exec("PRAGMA busy_timeout = 5000; BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1");
    const pageSize = Number(source.prepare("PRAGMA page_size").get()!.page_size);
    let started = performance.now();
    let copied = 0;
    function flushThrough(pages: number) {
      // Use the portable full fsync, including a writable handle on Windows.
      fsyncPath(partial);
      if (walBytes(filename) > walLimit) throw new Error("source WAL grew too far during backup");
      const duration = (pages - copied) * pageSize * 1000 / BACKUP_BYTES_PER_SECOND;
      const wait = started + duration - performance.now();
      if (wait > 0) Bun.sleepSync(Math.ceil(wait));
      // A slow flush earns no credit for a later burst.
      started = performance.now();
      copied = pages;
    }
    const total = await backup(source, partial, {
      rate: BACKUP_STEP_BYTES / pageSize,
      progress: ({ totalPages, remainingPages }) => flushThrough(totalPages - remainingPages),
    });
    // Bun omits the final progress callback. Drain the tail before changing
    // journal mode, closing the copy and reading it for integrity_check.
    flushThrough(total);
  } finally {
    // Bun can defer closing a connection with a prepared statement. End
    // the read transaction now so writers can recycle the WAL immediately.
    try { if (source.isTransaction) source.exec("ROLLBACK"); } finally { source.close(); }
  }
}

function publishBackup({ database, partial, target, revision, displace }: PreparedBackup): BackupOutcome {
  /* A backup is one self-contained file: no WAL to lose beside it. */
  const copy = observeSqlite(new (sqliteDatabase())(partial, { readwrite: true }), "state-durability");
  try { copy.exec("PRAGMA journal_mode = DELETE"); } finally { copy.close(); }
  const verdict = inspect(partial, "integrity_check", false);
  if (verdict.verdict !== "ok") throw new Error(`the copy failed its check: ${verdict.detail}`);
  fs.rmSync(`${partial}-shm`, { force: true });
  fs.chmodSync(partial, 0o600);
  fsyncPath(partial);
  const bytes = fs.statSync(partial).size;
  // Only the final name check, rename and directory sync contend with
  // retention and other publishers. Each writer still owns its partial.
  const lock = lockBackups(path.dirname(target), "publish", true);
  try {
    if (displace) installAfterClockChange(partial, target, database.name, displace.expected, displace.fallback);
    else installBackup(partial, target);
    if (database.backup?.retention.kind === "tiered") rememberVerification(target, database.name);
  } finally { lock.close(); }
  return { state: "taken", file: target, revision, bytes };
}

/** Under the publication lock, number the old timeline from oldest to
    newest. Every prefix of the moves preserves the old recovery order.
    Finish and sync the displacement before publishing the corrected copy. */
function installAfterClockChange(partial: string, target: string, database: string, expected: string, fallback: string): void {
  const directory = path.dirname(target);
  const copies = listBackups(directory, database);
  const [latest, ...older] = copies;
  if (!latest || latest.name !== expected) throw new Error("latest backup changed during clock correction");
  // A stopped writer may already have completed the displacement. If
  // the clock moved back again, keep the old release's fallback behind us.
  if (latest.displaced) {
    if (latest.rollbackLink && latest.rollbackLink >= target) {
      if (exists(fallback)) throw new Error("rollback backup name unavailable");
      fs.renameSync(latest.rollbackLink, fallback);
      fsyncPath(directory);
    }
    return installBackup(partial, target);
  }
  let sequence = copies.find(copy => copy.displaced)?.displaced ?? 0;
  const move = (copy: BackupFile) => {
    const file = path.join(directory, `${backupPrefix(database)}${stamp(new Date(copy.at))}.d${++sequence}.sqlite`);
    if (!Number.isSafeInteger(sequence) || exists(file)) throw new Error("displaced backup name unavailable");
    fs.renameSync(copy.file, file);
  };
  // The earlier release sorts only plain timestamps. Give it a fallback
  // immediately behind the new copy without copying a large database or
  // losing the actual time on the displaced name. Retire obsolete links
  // while the previous latest is still in place, including after a retry.
  for (const copy of copies) if (copy.rollbackLink) fs.unlinkSync(copy.rollbackLink);
  for (const copy of older.reverse()) if (!copy.displaced) move(copy);
  fs.linkSync(latest.file, fallback);
  try {
    fsyncPath(directory);
    move(latest);
  } catch (error) {
    fs.unlinkSync(fallback);
    throw error;
  }
  fsyncPath(directory);
  installBackup(partial, target);
}

function installBackup(partial: string, target: string): void {
  if (fs.lstatSync(target, { throwIfNoEntry: false })) throw new Error("backup already exists");
  fs.renameSync(partial, target);
  try {
    fsyncPath(path.dirname(target));
  } catch (error) {
    // Retract before the incident, scheduling or retention can count this
    // generation. A second sync error must not mask the original failure.
    fs.unlinkSync(target);
    try { fsyncPath(path.dirname(target)); } catch { /* already reporting the sync failure */ }
    throw error;
  }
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
      if (backup.rollbackLink) fs.rmSync(backup.rollbackLink, { force: true });
      fs.rmSync(backup.file, { force: true });
      removed.push(backup.name);
    } catch (error) {
      console.error(`[state durability] could not evict ${backup.name}: ${errorText(error)}`);
    }
  };
  const kept: { backup: BackupFile; evictable: boolean; order: number }[] = [];
  for (const database of databases) {
    if (!database.backup) continue;
    const backups = listBackups(backupDirectory, database.name).filter(copy => copy.at <= now);
    const keep = retained(backups, database.backup.retention, now);
    // The shared byte budget must preserve each store's generation order
    // even when an older copy carries a later wall time.
    let order = Infinity;
    backups.forEach((backup, index) => {
      order = Math.min(order - 1, backup.at);
      if (!keep.has(backup)) remove(backup);
      else kept.push({ backup, evictable: index >= PROTECTED_GENERATIONS, order });
    });
  }
  let total = kept.reduce((sum, entry) => sum + entry.backup.bytes, 0);
  const evictable = kept.filter((entry) => entry.evictable).sort((left, right) => left.order - right.order);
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

type BackupPassOptions = { now?: Date; freeBytes?: (directory: string) => number | null; budgetBytes?: number };

/** The outside job publishes a local success marker for both large
 * databases. Its mtime is the snapshot time. An absent, future, stale or
 * unreadable marker never extends the local deadline. */
function recentOutsideCopy(directory: string, now: Date, refreshAfter: number): boolean {
  try {
    const file = path.join(directory, "state-backup-settings.json");
    const settings = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!settings?.isFile() || settings.size > 4096) return false;
    const marker = JSON.parse(fs.readFileSync(file, "utf8"))?.offsiteCopyMarker;
    if (typeof marker !== "string" || !path.isAbsolute(marker)) return false;
    const stat = fs.lstatSync(marker);
    if (!stat.isFile()) return false;
    fs.accessSync(marker, fs.constants.R_OK);
    const age = now.getTime() - stat.mtimeMs;
    return age >= 0 && age < refreshAfter;
  } catch { return false; }
}

/** Only scheduled copies may use outside coverage. Startup migrations
 * still request their own immediate, checked local snapshots. */
function scheduledDatabases(directory: string, now: Date, refreshAfter = REFRESH_AFTER): StateDatabase[] {
  const databases = stateDatabases(directory);
  const intervalMs = recentOutsideCopy(directory, now, refreshAfter) ? 6 * HOUR : refreshAfter;
  for (const database of databases) {
    if (database.backup?.retention.kind === "tiered") database.backup.intervalMs = intervalMs;
  }
  return databases;
}

/** One backup pass over every database, then retention. The two large
 * stores need a fresh copy even when a revision counter repeats. */
export async function runBackupPass(
  stateDirectory: string,
  lastRevisions: Map<string, string>,
  options: BackupPassOptions = {},
): Promise<Map<string, BackupOutcome>> {
  assertStateStartupMutation(stateDirectory, "state backup pass");
  const databases = stateDatabases(stateDirectory);
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  let lock: BunDatabase;
  try {
    lock = lockBackups(backupDirectory, "pass");
  } catch (error) {
    return new Map<string, BackupOutcome>(databases.map(database => [database.name, !database.backup ? { state: "disabled" }
      : !exists(database.filename) ? { state: "absent" } : { state: "failed", detail: errorText(error) }]));
  }
  try {
    const now = options.now ?? new Date();
    // Ticks cannot dispatch a second worker while this pass is busy. Include
    // stores that could reach their refresh threshold before it releases.
    const reserve = backupsDue(stateDirectory, lastRevisions, now).length ? BACKUP_WORKER_TIMEOUT_MS : 0;
    return await takeBackups(stateDirectory, backupDirectory, scheduledDatabases(stateDirectory, now, REFRESH_AFTER - reserve), lastRevisions, options);
  } finally { lock.close(); }
}

async function takeBackups(
  stateDirectory: string, backupDirectory: string, databases: readonly StateDatabase[],
  lastRevisions: Map<string, string>, options: BackupPassOptions,
): Promise<Map<string, BackupOutcome>> {
  // Only sweep while both kinds of writer are excluded. If a migration
  // already owns a partial, leave cleanup to a later pass.
  let sweep: BunDatabase | undefined;
  try { sweep = lockBackups(backupDirectory, "sync"); }
  catch (error) { if (!stateDatabaseBusy(error)) throw error; }
  if (sweep) {
    try { sweepStalePartials(backupDirectory, (options.now ?? new Date()).getTime()); }
    finally { sweep.close(); }
  }
  const outcomes = new Map<string, BackupOutcome>();
  for (const database of databases) {
    let outcome: BackupOutcome;
    try {
      const plan = prepareBackup(database, {
        backupDirectory,
        ...(options.now ? { now: options.now } : {}),
        ...(options.freeBytes ? { freeBytes: options.freeBytes } : {}),
        lastRevision: database.backup?.retention.kind === "tiered" ? null : lastRevisions.get(database.name) ?? null,
      });
      if (plan.state === "ready") {
        const fd = fs.openSync(plan.partial, "wx", 0o600);
        try {
          fs.closeSync(fd);
          await copySnapshot(plan.source, plan.partial);
          outcome = publishBackup(plan);
        } catch (error) {
          removeTrio(plan.partial);
          throw error;
        }
      } else outcome = plan;
    } catch (error) {
      outcome = { state: "failed", detail: errorText(error) };
    }
    if (outcome.state === "taken" || outcome.state === "unchanged") lastRevisions.set(database.name, outcome.revision);
    if (outcome.state === "failed") {
      const now = options.now ?? new Date();
      const newest = listBackups(backupDirectory, database.name)[0];
      recordIncidentDaily(stateDirectory, {
        kind: "backup-failed",
        database: database.name,
        at: now.toISOString(),
        message: `The backup of ${database.name} failed: ${outcome.detail}.`
          + (newest ? ` The newest good backup is from ${new Date(newest.at).toISOString()}.` : " There is no backup yet."),
        corruptFiles: [],
        backup: newest?.name ?? null,
        backupAt: newest ? new Date(newest.at).toISOString() : null,
        backupAgeMs: newest ? now.getTime() - newest.at : null,
        detail: outcome.detail,
      }, now);
    }
    outcomes.set(database.name, outcome);
  }
  try {
    const lock = lockBackups(backupDirectory, "publish", true);
    try {
      pruneBackups(backupDirectory, databases, {
        ...(options.now ? { now: options.now } : {}),
        ...(options.budgetBytes !== undefined ? { budgetBytes: options.budgetBytes } : {}),
      });
    } finally { lock.close(); }
  } catch (error) {
    console.error(`[state durability] backup retention failed: ${errorText(error)}`);
  }
  return outcomes;
}

/** Cheap Viewer preflight. The worker repeats the schedule check with a
 * fresh observation under its pass lock, including after a restart. */
export function backupsDue(stateDirectory: string, lastRevisions: ReadonlyMap<string, string>, now = new Date()): string[] {
  const backupDirectory = path.join(stateDirectory, BACKUP_DIRECTORY);
  return scheduledDatabases(stateDirectory, now).filter((database) => {
    if (!database.backup || !exists(database.filename)) return false;
    const newest = listBackups(backupDirectory, database.name)[0];
    if (coversInterval(newest, database, now, false)) return false;
    if (database.backup.retention.kind === "tiered") return true;
    const last = lastRevisions.get(database.name);
    return !last || last !== readRevision(database);
  }).map((database) => database.name);
}

export interface BackupWorkerRequest {
  stateDirectory: string;
  lastRevisions: [string, string][];
  operation?: "activation" | "checkpoint" | "retirement-guard" | "worktree-recovery" | "waiting-form-refs";
  fence?: Pick<HotStateAuthority, "epoch" | "releaseRevision">;
  revision?: string;
  owner?: import("@/lib/processIdentity").ProcessIdentity;
}

export interface BackupWorkerResponse {
  outcomes: [string, BackupOutcome][];
  incidents?: StorageIncident[];
  recoveryFailure?: string;
  worktreeRecoveryFinished?: true;
  worktreeRecovery?: { folded: number; leftAlone: number };
  waitingFormRefsFinished?: true;
  checkpoint?: import("./hotStateAuthority").HotStateCheckpoint["revisions"];
  checkpointFailure?: string;
}

/** The worker's side: one pass over the request, answered as one JSON line. */
export async function answerBackupWorkerRequest(request: BackupWorkerRequest, onDatabaseChecked?: DatabaseCheckProgress): Promise<BackupWorkerResponse> {
  if (request.operation === "activation") {
    try {
      return { outcomes: [], incidents: checkStateDatabasesAtActivation(request.stateDirectory, { onDatabaseChecked }) };
    } catch (error) {
      if (error instanceof SchemaRecoveryError) return { outcomes: [], recoveryFailure: error.message };
      throw error;
    }
  }
  const outcomes = await runBackupPass(request.stateDirectory, new Map(request.lastRevisions));
  return { outcomes: [...outcomes] };
}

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
 * Keep the paced snapshot, integrity check and flushes off the Viewer's
 * thread. Update lastRevisions from what the worker copied.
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
    // A nonce identifies attempts made under the lock. Older releases
    // wrote bare partials without it, so retain their grace period.
    const owned = /\.sqlite\.[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}\.partial(-wal|-shm|-journal)?$/.test(name);
    if (!owned && !/\.sqlite\.partial(-wal|-shm|-journal)?$/.test(name)) continue;
    const file = path.join(backupDirectory, name);
    try {
      if (owned && name.endsWith(".partial") && fs.lstatSync(file).isDirectory()) removeSyncPartial(file);
      else if (owned || now - fs.statSync(file).mtimeMs >= TEMP_SWEEP_MIN_AGE_MS) fs.rmSync(file, { force: true });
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
  const tick = () => {
    if (!options.ownsTraffic()) {
      clearInterval(timer);
      if (store.__llvStateDurabilityTimer === timer) delete store.__llvStateDurabilityTimer;
      return;
    }
    if (running) return;
    let due: string[];
    try {
      due = backupsDue(options.stateDirectory, lastRevisions);
    } catch (error) {
      console.error(`[state durability] backup schedule failed: ${errorText(error)}`);
      return;
    }
    if (!due.length) return;
    running = true;
    void runPass(options.stateDirectory, lastRevisions)
      .catch((error: unknown) => console.error(`[state durability] backup pass failed: ${errorText(error)}`))
      .finally(() => { running = false; });
  };
  const timer = setInterval(tick, options.tickMs ?? BACKUP_TICK_MS);
  timer.unref?.();
  store.__llvStateDurabilityTimer = timer;
  if (options.ownsTraffic()) tick();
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
