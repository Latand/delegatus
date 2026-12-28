import { seatAgendaSchema } from "@/lib/monitor/seatAgendaSchema";
import { legatusDecisionSchema } from "@/lib/prototypeReview/legatusDecisionSchema";
import { operatorDecisionColumnsCurrent, operatorDecisionSchema, operatorDecisionSchemaNames, upgradeOperatorDecisionTables } from "@/lib/decisions/schema";
import { installTaskTimes, prepareTaskTimes, taskTimePendingCursor, taskTimesReady } from "./taskTimes";
import { reportScheduleReady } from "./pipelineReportSchedule";
import { capacityQueueIndex } from "./capacityQueue";
import { taskListIndex, taskListIndexCurrent, taskListIndexes } from "./taskListIndexes";
import { observeRegistryWriter } from "@/lib/agent/registryWriter";
import { assertOperationLease, awaitLeasedOperation } from "@/lib/operationLease";
import { assertStateStartupMutation, mayRunStateStartupMutation } from "@/lib/stateOwnership";
import { roleViewIndexes } from "@/lib/memory/roleViewQueries";
import { backfillRolePanel, rolePanelSchema } from "@/lib/memory/rolePanelSchema";
import { legatusTimerSchema } from "@/lib/prototypeReview/legatusTimerSchema";
import { IncompatibleSchemaError, schemaCompileFailure } from "./schemaCompatibility";
import { blockingWaitRole, type StateLockHolder } from "@/lib/blockingWaits";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { applySqliteMemoryMap } from "@/lib/sqliteMemoryMap";
import { performanceSpans } from "@/lib/performanceSpans";
import crypto from "node:crypto";
import { viewerLoopMonitor, withViewerOperation } from "@/lib/viewerLoopMonitor";
import { forEachCooperatively, mapCooperatively, yieldToRuntime } from "@/lib/cooperative";
import { StateLockDeferredError, stateLockAttempt, stateLockDeferral, stateLockProcessKind, waitForStateLock } from "./lockWait";
import { AsyncLocalStorage } from "node:async_hooks";
import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase, SQLQueryBindings } from "bun:sqlite";

import { procBackend } from "@/lib/proc";

import { rememberRecordBytes } from "./registryRecords";
import { DEFERRED_TEXT_ACCESSOR_BYTES, deferLongText } from "./deferredText";
import { cacheCounter } from "../cacheTelemetry";
import { readAttribution } from "../readAttribution";
import { backfillControllerBatch, forgeSelectionPage, forgeSuccessors, type ForgeSelection, pipelineObservationIndexes, installPipelineControllerSchedule, pipelineControllerScheduleIndexes, pipelineHandoffWaitIndex, selectPipelineHandoffWaits, selectPipelineTickWork, type PipelineTickWork } from "./pipelineControllerSchedule";
import { pipelineControllerIndexCurrent, installPipelineControllerIndex, installProvisioningSlotIndex, installProvisioningWaitIndex, provisioningIndexes, type PipelineControllerSelection } from "./pipelineControllerIndex";
import { installPipelineControllerReferences, pipelineControllerReferenceIndexesCurrent, pipelineControllerReferencesCurrent, pipelineControllerReferencesReady, type PipelineAttemptReference } from "./pipelineControllerReferences";
import { installPipelineEvidenceIndex, installPipelineTaskMembership, pipelineEvidenceIndexReady, pipelineEvidenceSchemaReady, pipelineTaskMembershipReady } from "./pipelineEvidenceIndex";
import { databaseFileIdentity, databaseSwapMarker, databaseSwapInProgress, DatabaseReplacedError, openCurrentDatabase } from "./currentDatabase";
import { collectionReadCache, rememberCollectionReadCache, type ReadCacheSlot } from "./collectionReadCache";
import { FileTransactionBusyError } from "./fileTransaction";
import { forgetStateStamps } from "./stateStamp";
import { noteWriterAdmitted } from "./admissionWitness";
import { isDiskFullError, noteStateCommit, noteStateDiskFull, StateDiskFullError, stateFreeBytes, STATE_DISK_FULL_FLOOR_BYTES } from "./diskFull";

export const STATE_LEASE_MAX_AGE_MS = 15 * 60_000;
export class StateSnapshotChangedError extends Error {
  constructor() { super("controller snapshot changed; reconcile on the next pass"); }
}
/** One projected fact set per row, valid for one database file, one decode
 * authority and one collection revision. */
export type OwnerProjection<R> = { identity: string | null; authority: string; revision: number; rows: Map<string, { order: number; value: R }> };
type OwnerRow = { row_key: string; row_order: number; value_json: string };
/** The projected facts in the collection's own order. */
export function projectedOwners<R>(projection: OwnerProjection<R>): R[] {
  return [...projection.rows].sort(([left, a], [right, b]) => a.order - b.order || (left < right ? -1 : left > right ? 1 : 0)).map(([, row]) => row.value);
}
export class StatePatchRowBudgetExceededError extends Error {
  constructor(limit: number, attempted: number, collection: string, operation: string, key?: string) {
    const row = key === undefined ? "" : ` ${JSON.stringify(key.slice(0, 80))}`;
    super(`state patch row budget exceeded (limit ${limit}, operation ${attempted}, ${collection}.${operation}${row})`);
    this.name = "StatePatchRowBudgetExceededError";
  }
}
export class StateLeaseLostError extends FileTransactionBusyError {
  constructor(message: string) {
    super(`${message}: this writer's lease expired or was taken over; nothing was written`);
    this.name = "StateLeaseLostError";
  }
}
function classifyStateError(error: unknown, detail: string): unknown {
  if (error instanceof IncompatibleSchemaError || error instanceof StatePatchRowBudgetExceededError) return error;
  const failure = schemaCompileFailure(error);
  if (failure) return new IncompatibleSchemaError("state.sqlite", failure, { cause: error });
  if (!isDiskFullError(error)) return error;
  noteStateDiskFull(detail);
  return error instanceof StateDiskFullError ? error : new StateDiskFullError(detail, error);
}

type WriteFault = { site: "release" | "commit"; collection?: string; times?: number; error: Error };
const writeFaults = new Map<WriteFault["site"], WriteFault>();
export function injectStateWriteFaultForTests(fault: WriteFault | null): void {
  if (fault === null) writeFaults.clear();
  else writeFaults.set(fault.site, { ...fault });
}
function injectWriteFault(site: WriteFault["site"], collection?: string): void {
  const fault = writeFaults.get(site);
  if (!fault || (fault.collection !== undefined && fault.collection !== collection)) return;
  if (fault.times !== undefined) {
    if (fault.times <= 0) return;
    fault.times -= 1;
  }
  throw fault.error;
}

type DurableHold = { start: number; operation: string; collection: string; timer: ReturnType<typeof setTimeout> };
const holdHost = globalThis as typeof globalThis & { __llvDurableStateHolds?: Map<string, DurableHold> };
const durableHolds = holdHost.__llvDurableStateHolds ??= new Map();
export function stateLeaseHoldsInFlight(): { collection: string; operation: string; ageMs: number }[] {
  return [...durableHolds.values()].map(held => ({ collection: held.collection, operation: held.operation, ageMs: performance.now() - held.start }));
}
function finishDurableHold(token: string, collection: string): number {
  const held = durableHolds.get(token);
  if (!held) return 0;
  durableHolds.delete(token);
  clearTimeout(held.timer);
  const heldMs = performance.now() - held.start;
  if (heldMs > 1000) console.warn("[state lease-hold]", { collection, operation: held.operation, heldMs: Math.round(heldMs) });
  return heldMs;
}

type AbandonedLease = { filename: string; collection: string; token: string; abandonedAt: number };
type AbandonedLeases = { entries: Map<string, Map<string, Map<string, AbandonedLease>>>; timer: ReturnType<typeof setTimeout> | null; deadline?: number; delay: number };
const leaseGlobal = globalThis as typeof globalThis & { __llvAbandonedStateLeases?: AbandonedLeases };
const abandoned: AbandonedLeases = leaseGlobal.__llvAbandonedStateLeases ??= { entries: new Map(), timer: null, delay: 250 };
function abandonedTokens(filename: string, collection: string) {
  return abandoned.entries.get(path.resolve(filename))?.get(collection);
}
function forgetAbandoned(lease: AbandonedLease): void {
  const filename = path.resolve(lease.filename);
  const collections = abandoned.entries.get(filename);
  const tokens = collections?.get(lease.collection);
  if (!tokens?.delete(lease.token)) return;
  if (!tokens.size) collections!.delete(lease.collection);
  if (!collections!.size) abandoned.entries.delete(filename);
  process.stderr.write(`[state lease] cleared abandoned ${lease.collection} after ${Date.now() - lease.abandonedAt} ms\n`);
}
function deleteLease(lease: AbandonedLease): void {
  // If a sandbox or retired database has disappeared, do not recreate it.
  if (!fs.existsSync(lease.filename)) { finishDurableHold(lease.token, lease.collection); return; }
  withStateWriter(lease.filename, (db) => withLeaseDurability(db, () => {
    try {
      stateLockAttempt("state.lease.release", () => db.exec("BEGIN IMMEDIATE"), lease.collection);
      injectWriteFault("release", lease.collection);
      db.query("DELETE FROM state_leases WHERE collection = ? AND owner_token = ?").run(lease.collection, lease.token);
      performanceSpans.sync("state.lease-release", () => db.exec("COMMIT"));
      finishDurableHold(lease.token, lease.collection);
    } catch (error) { rollbackQuietly(db); throw error; }
  }));
}
function scheduleAbandonedRetry(): void {
  if (!abandoned.entries.size) return;
  const deadline = Date.now() + abandoned.delay;
  // New abandoned tokens may shorten a pending retry, never postpone it.
  if (abandoned.timer) {
    if (abandoned.deadline === undefined || abandoned.deadline <= deadline) return;
    clearTimeout(abandoned.timer);
  }
  abandoned.deadline = deadline;
  abandoned.timer = setTimeout(() => {
    abandoned.timer = null;
    abandoned.deadline = undefined;
    for (const collections of abandoned.entries.values()) for (const tokens of collections.values()) for (const lease of tokens.values()) {
      try { deleteLease(lease); forgetAbandoned(lease); }
      catch (error) { classifyStateError(error, `${lease.collection} release`); }
    }
    abandoned.delay = Math.min(5_000, abandoned.delay * 2);
    scheduleAbandonedRetry();
  }, abandoned.delay);
  abandoned.timer.unref();
}
function abandonLease(lease: AbandonedLease, error: unknown): void {
  const filename = path.resolve(lease.filename);
  let collections = abandoned.entries.get(filename);
  if (!collections) abandoned.entries.set(filename, collections = new Map());
  let tokens = collections.get(lease.collection);
  if (!tokens) collections.set(lease.collection, tokens = new Map());
  if (!tokens.has(lease.token)) {
    tokens.set(lease.token, lease);
    console.warn(`[state lease] abandoned ${lease.collection}: ${String(classifyStateError(error, `${lease.collection} release`))}`);
  }
  abandoned.delay = 250;
  scheduleAbandonedRetry();
}
import {
  hotStatePreparingWriterReady,
  hotStateSqliteWriterReady,
  hotStateWriterRevision,
  readHotStateAuthority,
  readHotStateReleaseTarget,
  type HotStateAuthority,
} from "./hotStateAuthority";

const CHANGE_READ_CHUNK = 400;
const CHANGE_RETENTION_REVISIONS = 1_024;
const CHANGE_PRUNE_BATCH = 1_000;
const cutoverReadyDatabases = new Set<string>();
type StateFence = Pick<HotStateAuthority, "epoch" | "releaseRevision">;
const stateFenceCheckpoint = new AsyncLocalStorage<StateFence & { filename: string }>();
let readonlyConnectionCount = 0;
type Database = BunDatabase;

export interface StateCollectionSeed<T> {
  collection: string;
  schemaVersion: number;
  /** Explicit compatible formats; accepting one never relabels existing data. */
  compatibleSchemaVersions?: readonly number[];
  migrationId: string;
  loadRecords(): readonly T[];
  recordJson?(records: readonly T[], index: number): string | undefined;
  key(record: T): string;
  controllerActive?(record: T): boolean;
}

export interface SqliteStateCollectionOptions<T> {
  collection: string;
  schemaVersion: number;
  /** Explicit compatible formats; accepting one never relabels existing data. */
  compatibleSchemaVersions?: readonly number[];
  busyMessage: string;
  /** Open an existing compatible collection without schema upgrades. Writes
      still require release authority and the activated schema. */
  readOnlyOpen?: boolean;
  key(record: T): string;
  decode(value: unknown): T | null;
  clone(record: T): T;
  /** Controllers may cache decoded rows across turns; every mutable nested
      field in a detached controller copy must be independent of that cache. */
  cloneController?(record: T): T;
  controllerActive?(record: T): boolean;
  validate?(record: T): void;
  strictDecode?: boolean;
  /** A parsed record this release cannot interpret stays in its original row.
      JSON/decoder exceptions still indicate corruption and abort the read. */
  preserveRejectedRecords?: boolean;
  decodeError?(error: unknown): Error;
  onDecodeError?(error: unknown): void;
  onIncrementalReadSnapshot?(revision: number): void;
  /** Authority outside SQLite that affects decoding (for example project aliases). */
  decodeAuthority?(): unknown;
  /** Opt-in version for identical decoders and rejection policies across
      separately compiled copies of a store. Bump when their semantics change. */
  readCacheKey?: string;
  /** The read cache keeps each record's structure and short values; a string
      longer than this many UTF-16 units is read from its stored row on
      access, so the cache grows with the record count and stays independent
      of the stored text. Cached records of such a collection are frozen. A
      text read of a record whose row was rewritten or removed since throws
      StateSnapshotChangedError; `JSON.stringify` of such a record serializes
      the current row whole. Writes take records from `get`, a snapshot copy
      or a mutation session, all of which carry the complete text. */
  deferTextLongerThan?: number;
  /** Attach a bounded projection before deferring text. Return the additional
      UTF-16 bytes retained in this read cache only. */
  retainProjection?(record: T): number;
}

type CollectionRow = {
  row_key: string;
  value_json: string;
  row_order: number;
  row_revision: number;
  controller_active: number;
};

type CollectionMeta = {
  revision: number;
  schema_version: number;
  change_floor: number;
};

type LeaseRow = {
  owner_token: string;
  owner_pid: number;
  owner_start_identity: string | null;
  acquired_at: number;
};

/** Stored UTF-16 bytes of the complete decoded rows one collection keeps for
    deferred text. A reader that walks several records in turn, or returns to
    one, finds its row decoded; the newest row always stays. */
const DEFERRED_TEXT_ROW_BYTES = 32 * 1024 * 1024;

type CachedRecord<T> = {
  sourceBytes: number;
  value: T;
  order: number;
  rowRevision: number;
};

type TextVersion = { rowRevision: number; identity: string | null; archiveClock?: number };

export type ReadVersion = CollectionMeta & { archiveSchema?: number; archiveClock?: number };

interface CollectionCache<T> extends ReadVersion {
  records: Map<string, CachedRecord<T>>;
  orderedKeys: readonly string[];
  ordered: readonly T[];
}

type CollectionReadContext = { identity: string | null; authority: unknown; key?: string };

interface TrackedRoot<T> {
  originalKey: string;
  persistedJson: string | null;
  value: T;
}

interface MutationSession<T> {
  records: T[];
  rawRecords: T[];
  materialized: Map<number, TrackedRoot<T>>;
  structural: boolean;
  explicitOnly: boolean;
}

export interface StateMutationContext<T> {
  records: T[];
  dirtyRecords: readonly T[];
  structural: boolean;
}

export interface ChangeLogPage {
  revision: number;
  changeFloor: number;
  entries: { revision: number; key: string; operation: "upsert" | "delete"; valueJson: string | null; rowRevision: number | null }[];
}

/** Rows another collection of the same database writes in the same commit. */
export interface CompanionPatch<C> {
  records: readonly C[];
  deleteKeys?: readonly string[];
}

export interface StateBoundedTransaction<T> {
  get(key: string): T | null;
  provisioningWaitHead(resource: string): string | undefined;
  /** Read linked-task watermark through this transaction's admitted writer. */
  maxTaskProjectStamp(projects: readonly string[], prefix: string): string | null;
  /** Indexed pipeline lookup by id across the active and archive collections. */
  pipelineGet(key: string): T | null;
  /** Indexed task evidence; each project seek and returned row spends budget. */
  taskProjectRows(projects: readonly string[]): T[];
  pipelineLookup(query: { requestKey: string } | { repository: string; branch: string; active?: boolean }): T | null;
  hasUnfinishedPipeline(query: {
    repository: string;
    branch: string;
    pullRequestRepository?: string;
    prNumber?: number;
    pullRequestMatches?: (pipeline: T, repository: string, number: number) => boolean;
  }): boolean;
  put(record: T): void;
  delete(key: string): void;
}

/** Compiled statements one connection keeps, least recently used out first.
 * Bun's own limit is 20. Two collections written in turn (a synced task and
 * its link cursor) use 35, so each write compiled its statements again, and an
 * INSERT into `state_rows` compiles the whole trigger graph (29 ms measured on
 * a busy machine). */
const CACHED_STATEMENTS = 128;

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("SQLite state stores require the Bun runtime");
  (sqlite.Database as unknown as { MAX_QUERY_CACHE_SIZE: number }).MAX_QUERY_CACHE_SIZE = CACHED_STATEMENTS;
  return sqlite.Database;
}

export function markStateSqliteCutoverReady(filename: string): void {
  cutoverReadyDatabases.add(path.resolve(filename));
}

function acceptsCollectionSchema(schemaVersion: number, declaration: {
  schemaVersion: number; compatibleSchemaVersions?: readonly number[];
}): boolean {
  return schemaVersion === declaration.schemaVersion || declaration.compatibleSchemaVersions?.includes(schemaVersion) === true;
}

function collectionMarkersMatch(db: Database, seeds: readonly StateCollectionSeed<unknown>[]): boolean {
  const marker = db.query<{ schema_version: number; migration_id: string }, [string]>(
    "SELECT schema_version, migration_id FROM state_collections WHERE collection = ?",
  );
  return seeds.every((seed) => {
    const current = marker.get(seed.collection);
    return current !== null && current !== undefined && acceptsCollectionSchema(current.schema_version, seed) && current.migration_id === seed.migrationId;
  });
}

export function stateCollectionsInitialized(filename: string, seeds: readonly StateCollectionSeed<unknown>[]): boolean {
  if (!fs.existsSync(filename)) return false;
  try {
    return collectionMarkersMatch(sharedStateReadonlyDatabase(filename), seeds);
  } catch {
    return false;
  }
}

function ensureFirstSqliteCutover(filename: string, seeds: readonly StateCollectionSeed<unknown>[]): void {
  const resolved = path.resolve(filename);
  if (cutoverReadyDatabases.has(resolved) || stateCollectionsInitialized(filename, seeds)) return;
  const directory = path.dirname(filename);
  if (readHotStateReleaseTarget(directory) === null) {
    cutoverReadyDatabases.add(resolved);
    return;
  }
  if (!hotStateSqliteWriterReady(directory)) {
    throw new FileTransactionBusyError("hot state migration is waiting for release promotion");
  }
  cutoverReadyDatabases.add(resolved);
}

function assertSqliteWriteAuthority(filename: string): void {
  if (!hotStateSqliteWriterReady(path.dirname(filename))) {
    throw new FileTransactionBusyError("hot state writes are fenced during release handoff");
  }
}

/** The release check every collection write runs at admission and before
    commit, for a writer that uses `stateTransactionAsync` directly. */
export function assertStateWriteAuthority(filename: string): void {
  assertSqliteWriteAuthority(filename);
}

function assertSqliteInitializationAuthority(filename: string, allowFencedExisting = false): void {
  if (hotStateSqliteWriterReady(path.dirname(filename))) return;
  if (cutoverReadyDatabases.has(path.resolve(filename))
    && hotStatePreparingWriterReady(path.dirname(filename))) return;
  const revision = hotStateWriterRevision(path.dirname(filename));
  const authority = readHotStateAuthority(path.dirname(filename));
  if (allowFencedExisting
    && revision !== null
    && authority?.mode === "fencing"
    && authority.releaseRevision === revision) return;
  throw new FileTransactionBusyError("hot state migration is waiting for release promotion");
}

function checkpointFenceFor(filename: string) {
  const fence = stateFenceCheckpoint.getStore();
  return fence && fence.filename === path.resolve(filename) ? fence : undefined;
}

function assertCheckpointFence(filename: string): boolean {
  const fence = checkpointFenceFor(filename);
  if (!fence) return false;
  const directory = path.dirname(fence.filename);
  const current = readHotStateAuthority(directory);
  if (current?.mode !== "fencing" || current.epoch !== fence.epoch
    || current.releaseRevision !== fence.releaseRevision || fence.releaseRevision === null
    || hotStateWriterRevision(directory) !== fence.releaseRevision) {
    throw new Error("hot-state fence changed during rollback checkpoint");
  }
  return true;
}

/** A checkpoint reads the incumbent's committed schema. The appointed release
    repairs derived indexes during activation, after the fence is acknowledged. */
export async function withStateFenceCheckpoint<T>(
  directory: string, fence: StateFence, checkpoint: () => Promise<T>,
): Promise<T> {
  const filename = path.resolve(directory, "state.sqlite");
  return stateFenceCheckpoint.run({ ...fence, filename }, async () => {
    assertCheckpointFence(filename);
    const result = await checkpoint();
    assertCheckpointFence(filename);
    return result;
  });
}

/* Every connection stays bound to the file at its name: a database the
   activation fallback replaced is reopened, never written through the moved
   handle (currentDatabase.ts). */
function connectDatabase(filename: string): Database {
  try { return openCurrentDatabase(filename, () => connectRawDatabase(filename)); }
  catch (error) { throw classifyStateError(error, "state database connection"); }
}

/*
 * One writer connection per database file and process (#3890).
 *
 * Every lease, write and lease release used to open its own connection: a
 * keyed write opened three, and each paid the open, the PRAGMAs, a load of
 * the whole schema on its first statement and an empty statement cache. The
 * connection is now kept and reused. What makes a write safe is unchanged:
 * cross-process exclusion is SQLite's write lock (`BEGIN IMMEDIATE` with
 * `busy_timeout = 0`) and the lease row, both taken per write; the release
 * fence is checked per write; and `openCurrentDatabase` still compares the
 * file at the name with the one the connection opened on every statement,
 * reopening a replaced file outside a transaction and rolling back inside one.
 *
 * Three rules keep a kept connection equivalent to a fresh one:
 * - A write that starts while this process's connection is in use (a write
 *   reached from inside another write's callback) gets a connection of its
 *   own and closes it, as every write used to. Its `BEGIN IMMEDIATE` then
 *   meets the outer transaction's lock exactly as before.
 * - A connection is handed out only outside a transaction. One that is still
 *   in a transaction when its operation returns is closed.
 * - A connection whose operation failed for any reason other than contention
 *   (busy, a deferred lock, a lost lease, a moved snapshot) is closed, so a
 *   connection that met a SQLite error is never reused.
 */
type StateWriterSlot = { db: Database; depth: number };
const writerHost = globalThis as typeof globalThis & { __llvStateWriterConnections?: Map<string, StateWriterSlot> };
const stateWriters: Map<string, StateWriterSlot> = writerHost.__llvStateWriterConnections ??= new Map();
/** One database in production; a test process touches one per sandbox. */
const MAX_STATE_WRITERS = 4;
let stateWriterOpenCount = 0;

function contentionError(error: unknown): boolean {
  return error instanceof FileTransactionBusyError || error instanceof StateSnapshotChangedError;
}

function closeStateWriter(key: string, slot: StateWriterSlot): void {
  if (stateWriters.get(key) === slot) stateWriters.delete(key);
  try { slot.db.close(); } catch { /* a moved or failed connection only drops its descriptors */ }
}

function withStateWriter<T>(filename: string, operation: (db: Database) => T): T {
  const key = path.resolve(filename);
  let slot = stateWriters.get(key);
  if (slot && slot.depth > 0) {
    const db = connectDatabase(filename);
    stateWriterOpenCount += 1;
    try { return operation(db); } finally { db.close(); }
  }
  if (slot?.db.inTransaction) { closeStateWriter(key, slot); slot = undefined; }
  if (!slot) {
    slot = { db: connectDatabase(filename), depth: 0 };
    stateWriterOpenCount += 1;
    for (const [held, candidate] of stateWriters) {
      if (stateWriters.size < MAX_STATE_WRITERS) break;
      if (candidate.depth === 0) closeStateWriter(held, candidate);
    }
  } else {
    stateWriters.delete(key);
  }
  stateWriters.set(key, slot);
  slot.depth += 1;
  try {
    const result = operation(slot.db);
    if (slot.db.inTransaction) closeStateWriter(key, slot);
    return result;
  } catch (error) {
    if (slot.db.inTransaction || !contentionError(error)) closeStateWriter(key, slot);
    throw error;
  } finally {
    slot.depth -= 1;
  }
}

/**
 * A lease transaction commits without waiting for the disk (#3890).
 *
 * Each write commits three times: the lease row, the rows, the lease release.
 * With `synchronous = FULL` each commit waited for its own fsync of the WAL,
 * so a one-row write waited for the disk three times. A lease row protects
 * nothing across a power loss: every process that held one is gone, and the
 * next writer reclaims a lease whose owner is not alive. So the two lease
 * commits use `NORMAL`, which keeps the WAL consistent and leaves the sync to
 * the next `FULL` commit or checkpoint, and the rows' commit still waits for
 * the disk, carrying the lease frames before it with it. Exclusion is
 * unchanged: it is SQLite's write lock, taken by every one of these
 * transactions, and the lease row itself.
 */
function withLeaseDurability<T>(db: Database, operation: () => T): T {
  return withProcessDurability(db, operation);
}

/** Commits that survive the process but not a power loss: `NORMAL` leaves
    the WAL sync to the next `FULL` commit or checkpoint. */
function withProcessDurability<T>(db: Database, operation: () => T): T {
  db.exec("PRAGMA synchronous = NORMAL");
  try { return operation(); }
  /* A restore that fails throws past the writer, which then closes the
     connection, so the setting can never carry over into a later write. */
  finally { db.exec("PRAGMA synchronous = FULL"); }
}

/** Close this process's kept writer connections. A test calls it before it
    removes a state root; Windows refuses to remove an open database. */
export function closeStateWriterConnections(): void {
  for (const [key, slot] of [...stateWriters]) if (slot.depth === 0) closeStateWriter(key, slot);
}

/** Test seam: writer connections opened by this process so far. */
export function stateWriterConnectionOpensForTests(): number {
  return stateWriterOpenCount;
}

/** Test seam: the kept writer's `synchronous` setting (2 is FULL), or null
    when no writer is kept for the file. */
export function stateWriterSynchronousForTests(filename: string): number | null {
  const slot = stateWriters.get(path.resolve(filename));
  return slot ? slot.db.query<{ synchronous: number }, []>("PRAGMA synchronous").get()!.synchronous : null;
}

function connectRawDatabase(filename: string): Database {
  return stateLockAttempt("state.connection", () => {
    const checkpoint = checkpointFenceFor(filename);
    if (!checkpoint) fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    /* The call site is read when each write transaction begins: a kept
       connection serves many operations. */
    const db = observeRegistryWriter(
      observeSqlite(new (sqliteDatabase())(filename, { readwrite: true, create: !checkpoint, strict: true }), "state"),
      filename, () => viewerLoopMonitor.current() ?? "state database write",
    );
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA synchronous = FULL");
      db.exec("PRAGMA journal_size_limit = 67108864");
      db.exec("PRAGMA foreign_keys = ON");
      applySqliteMemoryMap(db);
      return db;
    } catch (error) { db.close(); throw error; }
  });
}

function connectReadonlyDatabase(filename: string): Database {
  readonlyConnectionCount += 1;
  return openCurrentDatabase(filename, () => connectRawReadonlyDatabase(filename));
}

function connectRawReadonlyDatabase(filename: string): Database {
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { readonly: true, strict: true }), "state");
  db.exec("PRAGMA busy_timeout = 0");
  db.exec("PRAGMA foreign_keys = ON");
  applySqliteMemoryMap(db);
  return db;
}

function openDatabase(filename: string): Database {
  try {
    if (assertCheckpointFence(filename)) return connectReadonlyDatabase(filename);
    return openCurrentDatabase(filename, () => openRawDatabase(filename));
  }
  catch (error) { throw classifyStateError(error, "state database initialization"); }
}

/** Schema creation and the read-only readiness probe share one inventory. */
const PIPELINE_INTEGRATION_FORMAT = `collection IN ('pipelines','pipelines_archive')
  AND CASE WHEN json_valid(value_json) THEN
    json_type(value_json, '$.merge.integration') IS NOT NULL
    OR json_type(value_json, '$.adoptedCreationRequest') IS NOT NULL
    OR json_type(value_json, '$.adoptedCreationRequests') IS NOT NULL
  ELSE 0 END`;

/** Invalid cut payloads occupy the NULL bucket, so a keyed absence lookup
 * also has a bounded proof that no uninterpretable source can name its target.
 * SQLite maintains this expression from the canonical row on every write.
 * Removing each supported member once must leave an empty object. Duplicate
 * or escaped member names otherwise let SQLite's first value disagree with
 * the JavaScript decoder's last value. Unknown extensions also need a reader
 * upgrade before this index can certify complete authority. */
const interruptionRecipientExpression = `CASE WHEN json_valid(value_json) THEN CASE WHEN
  json_extract(value_json,'$.version')=1 AND json_extract(value_json,'$.id')=row_key
  AND json_remove(value_json,'$.version','$.id','$.conversationId','$.engine','$.hostKey','$.path',
    '$.owner','$.claimEpoch','$.turnRef','$.boundary','$.reason','$.recordedAt','$.checkpoint','$.seat','$.stage',
    '$.state','$.operationId','$.attempts','$.resolvedAt','$.resolution')='{}'
  AND (json_type(value_json,'$.owner')='null' OR
    json_extract(json_remove(value_json,'$.owner.pid','$.owner.startIdentity','$.owner.bootEpoch'),'$.owner')='{}')
  AND json_extract(json_remove(value_json,'$.checkpoint.lastEventAt','$.checkpoint.lastEventKind',
    '$.checkpoint.backgroundTasks'),'$.checkpoint')='{}'
  AND (json_type(value_json,'$.seat')='null' OR
    json_extract(json_remove(value_json,'$.seat.project','$.seat.seatEpoch'),'$.seat')='{}')
  AND (json_type(value_json,'$.stage') IS NULL OR json_type(value_json,'$.stage')='null' OR
    json_extract(json_remove(value_json,'$.stage.pipelineId','$.stage.stageId','$.stage.attempt'),'$.stage')='{}')
  AND row_key GLOB 'interruption-continuation-*'
  AND json_type(value_json,'$.conversationId')='text'
  AND json_extract(value_json,'$.engine') IN ('codex','claude')
  AND json_extract(value_json,'$.reason') IN ('viewer-release','viewer-restart','account-guard')
  AND json_extract(value_json,'$.state') IN ('owed','submitted','delivered','discharged','failed')
  AND json_type(value_json,'$.hostKey')='text' AND json_type(value_json,'$.path')='text'
  AND json_type(value_json,'$.recordedAt')='text' AND json_type(value_json,'$.boundary')='text'
  AND (json_type(value_json,'$.claimEpoch')='null' OR
    (json_type(value_json,'$.claimEpoch')='integer' AND json_extract(value_json,'$.claimEpoch') BETWEEN 0 AND 9007199254740991))
  AND json_type(value_json,'$.turnRef') IN ('null','text')
  AND (json_type(value_json,'$.owner')='null' OR (json_type(value_json,'$.owner')='object'
    AND json_type(value_json,'$.owner.pid')='integer' AND json_extract(value_json,'$.owner.pid') BETWEEN 1 AND 9007199254740991
    AND json_type(value_json,'$.owner.startIdentity') IN ('null','text')))
  AND json_type(value_json,'$.checkpoint')='object'
  AND (json_type(value_json,'$.checkpoint.lastEventAt')='null' OR
    (json_type(value_json,'$.checkpoint.lastEventAt') IN ('integer','real')
      AND json_extract(value_json,'$.checkpoint.lastEventAt') BETWEEN -1.7976931348623157e308 AND 1.7976931348623157e308))
  AND json_type(value_json,'$.checkpoint.lastEventKind') IN ('null','text')
  AND (json_type(value_json,'$.seat')='null' OR (json_type(value_json,'$.seat')='object'
    AND json_type(value_json,'$.seat.project')='text' AND json_type(value_json,'$.seat.seatEpoch')='integer'
    AND json_extract(value_json,'$.seat.seatEpoch') BETWEEN -9007199254740991 AND 9007199254740991))
  AND json_type(value_json,'$.operationId') IN ('null','text')
  AND json_type(value_json,'$.attempts')='integer' AND json_extract(value_json,'$.attempts') BETWEEN 0 AND 9007199254740991
  AND json_type(value_json,'$.resolvedAt') IN ('null','text') AND json_type(value_json,'$.resolution') IN ('null','text')
  THEN json_extract(value_json,'$.conversationId') END END`;
const interruptionRecipientIndex = `CREATE INDEX IF NOT EXISTS state_rows_interruption_recipient_v3
  ON state_rows(collection, ${interruptionRecipientExpression}, row_key)
  WHERE collection GLOB 'interruption_obligations:*'`;

const stateSchema = [
  `CREATE TABLE IF NOT EXISTS worker_cloud_upgrade (
    id INTEGER PRIMARY KEY CHECK(id=1)
  )`,
  `CREATE TABLE IF NOT EXISTS worker_grants (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, generation TEXT NOT NULL, facts TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS worker_generation ON worker_grants(owner,generation)`,
  `CREATE TABLE IF NOT EXISTS worker_active (
    owner TEXT PRIMARY KEY, generation TEXT NOT NULL, project TEXT NOT NULL, directory TEXT,
    grant_id TEXT NOT NULL UNIQUE REFERENCES worker_grants(id), kind TEXT NOT NULL,
    readonly INTEGER NOT NULL, binding TEXT UNIQUE, conversation TEXT UNIQUE,
    dispatched INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE TABLE IF NOT EXISTS worker_wait (
    owner TEXT PRIMARY KEY, generation TEXT NOT NULL, detail TEXT NOT NULL
  )`,
  `CREATE INDEX IF NOT EXISTS worker_project ON worker_active(project,kind,readonly,dispatched)`,
  // Only changes to the set of occupied project paths invalidate the
  // filesystem evidence prepared outside the admission transaction.
  `CREATE TABLE IF NOT EXISTS worker_active_clock (
    id INTEGER PRIMARY KEY CHECK(id=1), revision INTEGER NOT NULL
  )`,
  ...["INSERT", "DELETE", "UPDATE OF project,directory"].map((event, index) =>
    `CREATE TRIGGER IF NOT EXISTS worker_active_clock_${index} AFTER ${event} ON worker_active BEGIN
      INSERT INTO worker_active_clock VALUES(1,1) ON CONFLICT(id) DO UPDATE SET revision=revision+1;
    END`),
  `CREATE TABLE IF NOT EXISTS state_collections (
    collection TEXT PRIMARY KEY,
    schema_version INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    change_floor INTEGER NOT NULL DEFAULT 0,
    migration_id TEXT NOT NULL,
    imported_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS state_rows (
    collection TEXT NOT NULL,
    row_key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    row_order INTEGER NOT NULL,
    row_revision INTEGER NOT NULL,
    controller_active INTEGER NOT NULL CHECK(controller_active IN (0, 1)),
    task_due_ms INTEGER, task_hold_ms INTEGER, task_updated_ms INTEGER,
    PRIMARY KEY(collection, row_key),
    FOREIGN KEY(collection) REFERENCES state_collections(collection) ON DELETE CASCADE
  )`,
  ...legatusTimerSchema,
  ...rolePanelSchema,
  `CREATE INDEX IF NOT EXISTS role_memory_merge_target ON state_rows(json_extract(value_json,'$.mergedInto'), row_key)
    WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.state')='merged' AND json_extract(value_json,'$.versionOf') IS NULL`,
  `CREATE INDEX IF NOT EXISTS role_memory_snapshot_wording ON state_rows(json_extract(value_json,'$.versionOf'), json_extract(value_json,'$.snapshotHash'))
    WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.versionOf') IS NOT NULL`,
  // Keep the privacy clock outside the pruned change journal and surviving
  // rows. All writers, including imports and physical deletes, advance it in
  // their own transaction; request and scope bookkeeping leave it untouched.
  `CREATE TABLE IF NOT EXISTS role_memory_privacy_revision (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),
    revision INTEGER NOT NULL CHECK(typeof(revision)='integer' AND revision>0)
  )`,
  `CREATE TRIGGER IF NOT EXISTS role_memory_privacy_insert AFTER INSERT ON state_rows
    WHEN NEW.collection='role_memory' AND NEW.row_key >= 'r:' AND NEW.row_key < 'r;'
    BEGIN
      INSERT INTO role_memory_privacy_revision VALUES(1,1)
        ON CONFLICT(singleton) DO UPDATE SET revision=revision+1;
    END`,
  `CREATE TRIGGER IF NOT EXISTS role_memory_privacy_update AFTER UPDATE ON state_rows
    WHEN (OLD.collection='role_memory' AND OLD.row_key >= 'r:' AND OLD.row_key < 'r;')
      OR (NEW.collection='role_memory' AND NEW.row_key >= 'r:' AND NEW.row_key < 'r;')
    BEGIN
      INSERT INTO role_memory_privacy_revision VALUES(1,1)
        ON CONFLICT(singleton) DO UPDATE SET revision=revision+1;
    END`,
  `CREATE TRIGGER IF NOT EXISTS role_memory_privacy_delete AFTER DELETE ON state_rows
    WHEN OLD.collection='role_memory' AND OLD.row_key >= 'r:' AND OLD.row_key < 'r;'
    BEGIN
      INSERT INTO role_memory_privacy_revision VALUES(1,1)
        ON CONFLICT(singleton) DO UPDATE SET revision=revision+1;
    END`,
  `CREATE INDEX IF NOT EXISTS pipeline_integration_format
    ON state_rows(collection,row_key) WHERE ${PIPELINE_INTEGRATION_FORMAT}`,
  `CREATE TABLE IF NOT EXISTS pipeline_control_ownership (
    control_key TEXT PRIMARY KEY,
    binding_json TEXT NOT NULL CHECK(json_valid(binding_json))
  )`,
  `CREATE TABLE IF NOT EXISTS task_append_receipts (
    claim_generation TEXT PRIMARY KEY,
    answer_json TEXT NOT NULL CHECK(json_valid(answer_json))
  )`,
  `CREATE TABLE IF NOT EXISTS pipeline_request_receipts (
    collection TEXT NOT NULL,
    row_key TEXT NOT NULL,
    request_key TEXT NOT NULL,
    PRIMARY KEY(collection, row_key, request_key),
    FOREIGN KEY(collection, row_key) REFERENCES state_rows(collection, row_key) ON DELETE CASCADE
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pipeline_request_receipt_key
    ON pipeline_request_receipts(collection, request_key, row_key)`,
  `CREATE INDEX IF NOT EXISTS pipeline_adopted_creation_request
    ON state_rows(collection, json_extract(value_json, '$.adoptedCreationRequest.key'))
    WHERE collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json)
      AND json_extract(value_json, '$.adoptedCreationRequest.key') IS NOT NULL`,
  `CREATE TRIGGER IF NOT EXISTS pipeline_request_receipt_insert AFTER INSERT ON state_rows
    WHEN NEW.collection IN ('pipelines', 'pipelines_archive') AND json_valid(NEW.value_json)
    BEGIN
      INSERT INTO pipeline_request_receipts(collection, row_key, request_key)
        SELECT NEW.collection, NEW.row_key, request_key FROM (
          SELECT json_extract(NEW.value_json, '$.creationRequest.key') AS request_key
          WHERE json_type(NEW.value_json, '$.creationRequest.key') = 'text'
          UNION ALL
          SELECT json_extract(NEW.value_json, '$.adoptedCreationRequest.key')
          WHERE json_type(NEW.value_json, '$.adoptedCreationRequest.key') = 'text'
          UNION ALL
          SELECT CASE item.type WHEN 'object' THEN json_extract(item.value, '$.key') END
          FROM json_each(CASE WHEN json_type(NEW.value_json, '$.adoptedCreationRequests') = 'array'
            THEN json_extract(NEW.value_json, '$.adoptedCreationRequests') ELSE '[]' END) AS item
          WHERE CASE item.type WHEN 'object' THEN json_type(item.value, '$.key') END = 'text'
        ) GROUP BY request_key;
    END`,
  `CREATE TRIGGER IF NOT EXISTS pipeline_request_receipt_update AFTER UPDATE OF value_json ON state_rows
    WHEN NEW.collection IN ('pipelines', 'pipelines_archive') AND json_valid(NEW.value_json)
    BEGIN
      DELETE FROM pipeline_request_receipts WHERE collection = OLD.collection AND row_key = OLD.row_key;
      INSERT INTO pipeline_request_receipts(collection, row_key, request_key)
        SELECT NEW.collection, NEW.row_key, request_key FROM (
          SELECT json_extract(NEW.value_json, '$.creationRequest.key') AS request_key
          WHERE json_type(NEW.value_json, '$.creationRequest.key') = 'text'
          UNION ALL
          SELECT json_extract(NEW.value_json, '$.adoptedCreationRequest.key')
          WHERE json_type(NEW.value_json, '$.adoptedCreationRequest.key') = 'text'
          UNION ALL
          SELECT CASE item.type WHEN 'object' THEN json_extract(item.value, '$.key') END
          FROM json_each(CASE WHEN json_type(NEW.value_json, '$.adoptedCreationRequests') = 'array'
            THEN json_extract(NEW.value_json, '$.adoptedCreationRequests') ELSE '[]' END) AS item
          WHERE CASE item.type WHEN 'object' THEN json_type(item.value, '$.key') END = 'text'
        ) GROUP BY request_key;
    END`,
  `CREATE TRIGGER IF NOT EXISTS pipeline_request_receipt_delete AFTER DELETE ON state_rows
    WHEN OLD.collection IN ('pipelines', 'pipelines_archive')
    BEGIN DELETE FROM pipeline_request_receipts WHERE collection = OLD.collection AND row_key = OLD.row_key; END`,
  interruptionRecipientIndex,
  `CREATE INDEX IF NOT EXISTS state_rows_collection_order
    ON state_rows(collection, row_order)`,
  `CREATE INDEX IF NOT EXISTS state_rows_task_project
    ON state_rows(json_extract(value_json,'$.project'), row_key)
    WHERE collection='tasks' AND json_valid(value_json)`,
  ...taskListIndexes,
  capacityQueueIndex,
  `CREATE INDEX IF NOT EXISTS capacity_worker_seat ON state_rows(json_extract(value_json,'$.value.conversationId'), row_key)
    WHERE collection='orchestrator_seats' AND (row_key GLOB 'seat:*' OR row_key GLOB 'revocation:*')`,
  `CREATE INDEX IF NOT EXISTS state_rows_task_finding
    ON state_rows(json_extract(value_json,'$.project'), json_extract(value_json,'$.findingKey'), row_order, row_key)
    WHERE collection='tasks' AND json_valid(value_json)
      AND json_type(value_json,'$.findingKey')='text' AND json_type(value_json,'$.status')='text'
      AND json_extract(value_json,'$.status') <> 'done'`,
  `CREATE INDEX IF NOT EXISTS state_rows_task_due ON state_rows(
    json_extract(value_json,'$.project'),
    coalesce(json_extract(value_json,'$.machine'),''),
    CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END,
    coalesce(task_hold_ms, 0),
    task_due_ms, row_key)
    WHERE collection='tasks' AND json_valid(value_json)
      AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
      AND json_extract(value_json,'$.status') <> 'done'`,
  ...["text", "status", "look", "place", "links", "machine", "handover"].map(field => `CREATE INDEX IF NOT EXISTS state_rows_task_stamp_${field}
      ON state_rows(json_extract(value_json,'$.project'), json_extract(value_json,'$.sync.s.${field}') DESC)
      WHERE collection='tasks' AND json_valid(value_json) AND json_type(value_json,'$.sync.s.${field}')='text'`),
  `CREATE INDEX IF NOT EXISTS state_rows_task_legacy_stamp
    ON state_rows(json_extract(value_json,'$.project'), task_updated_ms DESC)
    WHERE collection='tasks' AND json_valid(value_json)
      AND (json_type(value_json,'$.sync.s.text') IS NULL OR json_type(value_json,'$.sync.s.status') IS NULL
        OR json_type(value_json,'$.sync.s.look') IS NULL OR json_type(value_json,'$.sync.s.place') IS NULL
        OR json_type(value_json,'$.sync.s.links') IS NULL OR json_type(value_json,'$.sync.s.machine') IS NULL
        OR json_type(value_json,'$.sync.s.handover') IS NULL)`,
  `CREATE INDEX IF NOT EXISTS state_rows_controller_active
    ON state_rows(collection, controller_active, row_order)`,
  `CREATE INDEX IF NOT EXISTS state_rows_controller_active_key
    ON state_rows(collection, controller_active, row_key)`,
  `CREATE INDEX IF NOT EXISTS state_rows_send_failure_sender_v3
    ON state_rows(collection, CASE WHEN json_valid(value_json) THEN json_extract(value_json,'$.senderConversationId') END, controller_active, row_key)`,
  `CREATE INDEX IF NOT EXISTS state_rows_send_failure_fallback_v3
    ON state_rows(collection, CASE WHEN json_valid(value_json) THEN json_extract(value_json,'$.fallbackConversationId') END, controller_active, row_key)`,
  `CREATE INDEX IF NOT EXISTS state_rows_send_failure_message
    ON state_rows(json_extract(value_json,'$.clientMessageId'), row_key)
    WHERE collection='send_failure_notices' AND json_valid(value_json)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pipeline_delivery_owner
    ON state_rows(json_extract(value_json, '$.delivery.target.repository'), json_extract(value_json, '$.delivery.target.branch'))
    WHERE collection = 'pipelines' AND json_valid(value_json) AND json_extract(value_json, '$.delivery.active') = 1
      AND json_extract(value_json, '$.delivery.disposition') = 'owner'`,
  `CREATE INDEX IF NOT EXISTS pipeline_delivery_history
    ON state_rows(collection, json_extract(value_json, '$.delivery.target.repository'), json_extract(value_json, '$.delivery.target.branch'), json_extract(value_json, '$.delivery.epoch') DESC)
    WHERE collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS pipeline_creation_request
    ON state_rows(collection, json_extract(value_json, '$.creationRequest.key'))
    WHERE collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json) AND json_extract(value_json, '$.creationRequest.key') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS pipeline_delivery_unclaimed ON state_rows(row_key)
    WHERE collection = 'pipelines' AND json_valid(value_json)
      AND json_extract(value_json, '$.delivery') IS NULL
      AND json_extract(value_json, '$.publication') = 'remote-branch'
      AND json_extract(value_json, '$.state') NOT IN ('completed', 'closed')`,
  `CREATE TABLE IF NOT EXISTS state_changes (
    collection TEXT NOT NULL,
    revision INTEGER NOT NULL,
    row_key TEXT NOT NULL,
    operation TEXT NOT NULL CHECK(operation IN ('upsert', 'delete')),
    PRIMARY KEY(collection, revision, row_key),
    FOREIGN KEY(collection) REFERENCES state_collections(collection) ON DELETE CASCADE
  )`,
  `CREATE INDEX IF NOT EXISTS state_changes_collection_revision
    ON state_changes(collection, revision)`,
  `CREATE TABLE IF NOT EXISTS state_leases (
    collection TEXT PRIMARY KEY,
    owner_token TEXT NOT NULL,
    owner_pid INTEGER NOT NULL,
    owner_start_identity TEXT,
    acquired_at INTEGER NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS state_imports (
    collection TEXT PRIMARY KEY REFERENCES state_collections(collection) ON DELETE CASCADE,
    source_name TEXT NOT NULL,
    source_sha256 TEXT,
    source_bytes INTEGER NOT NULL,
    row_count INTEGER NOT NULL,
    row_digest TEXT NOT NULL,
    gap TEXT,
    release TEXT,
    imported_at TEXT NOT NULL,
    mirror_sha256 TEXT,
    mirror_revision INTEGER,
    reconciled_sha256 TEXT
  )`,
];
stateSchema.push(...seatAgendaSchema);
stateSchema.push(...legatusDecisionSchema);
// docs/design/operator-decisions-table.md §3.2–§3.4. Readiness admits a
// database without these objects for processes that may not migrate it.
stateSchema.push(...operatorDecisionSchema);

const stateSchemaNames = ["task_time_pending", "task_time_insert", "task_time_update", "task_time_delete", ...stateSchema.map(sql => /^CREATE (?:UNIQUE )?(?:TABLE|INDEX|TRIGGER) IF NOT EXISTS (\w+)/.exec(sql)![1]!)]
  .filter(name => !operatorDecisionSchemaNames.includes(name));

function taskDueIndexCurrent(db: Database): boolean {
  const sql = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='index' AND name='state_rows_task_due'").get()?.sql;
  const expected = stateSchema.find(statement => statement.startsWith("CREATE INDEX IF NOT EXISTS state_rows_task_due ON"))!;
  const normalize = (statement: string) => statement.replace("IF NOT EXISTS ", "").replace(/\s+/g, " ").trim();
  return sql !== undefined && normalize(sql) === normalize(expected);
}

/** Rebuild a newly installed replay projection from authoritative rows only.
 * The caller holds the startup writer transaction; a refusal rolls it back. */
function backfillPipelineRequestReceipts(db: Database): void {
  const deadline = performance.now() + 30_000;
  const checkBudget = () => {
    if (performance.now() >= deadline) throw new Error("pipeline receipt backfill exceeded its startup budget");
  };
  // Bun 1.3.3 closes only cached query statements. Keep these startup-only
  // statements out of that bounded cache and finalize them on every exit.
  const statements: Array<{ finalize(): void }> = [];
  const prepare = <Row = unknown, Bindings extends SQLQueryBindings[] = SQLQueryBindings[]>(sql: string) => {
    const statement = db.prepare<Row, Bindings>(sql);
    statements.push(statement);
    return statement;
  };
  try {
    const insert = prepare("INSERT OR IGNORE INTO pipeline_request_receipts(collection,row_key,request_key) VALUES (?,?,?)");
    const existing = prepare<{ request_key: string }, [string, string]>(
      "SELECT request_key FROM pipeline_request_receipts WHERE collection=? AND row_key=?");
    const conflicts = prepare("SELECT 1 FROM pipeline_request_receipts INDEXED BY pipeline_request_receipt_key WHERE collection=? AND request_key=? AND row_key<>? LIMIT 1");
    const read = prepare<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM state_rows WHERE collection=? AND row_key=?");
    const page = prepare<{ row_key: string }, [string, string]>(
      "SELECT row_key FROM state_rows WHERE collection=? AND row_key>? ORDER BY row_key LIMIT 16");
    for (const collection of ["pipelines", "pipelines_archive"]) {
      let after = "";
      for (;;) {
        checkBudget();
        const rows = page.all(collection, after);
        for (const { row_key: key } of rows) {
          checkBudget();
          const value = parseSqliteJson(read.get(collection, key)!.value_json, db) as Record<string, unknown> | null;
          checkBudget();
          const keys = new Set<string>();
          const add = (receipt: unknown) => {
            checkBudget();
            if (receipt && typeof receipt === "object" && typeof (receipt as { key?: unknown }).key === "string") {
              keys.add((receipt as { key: string }).key);
            }
            checkBudget();
          };
          if (value && typeof value === "object") {
            add(value.creationRequest); add(value.adoptedCreationRequest);
            if (Array.isArray(value.adoptedCreationRequests)) value.adoptedCreationRequests.forEach(add);
          }
          if (existing.all(collection, key).some(row => { checkBudget(); return !keys.has(row.request_key); })) {
            throw new Error("pipeline receipt projection contradicts its retained row");
          }
          for (const requestKey of keys) {
            checkBudget();
            if (["pipelines", "pipelines_archive"].some(other => { checkBudget(); return conflicts.get(other, requestKey, key); })) {
              throw new Error("pipeline receipt key has conflicting retained owners");
            }
            checkBudget();
            insert.run(collection, key, requestKey);
            checkBudget();
          }
          after = key;
        }
        if (rows.length < 16) break;
      }
    }
    checkBudget();
  } finally {
    for (const statement of statements) statement.finalize();
  }
  checkBudget();
}

/** Older snapshots carry their text and owner but predate the digest index. */
function backfillRuleSnapshotHashes(db: Database): void {
  const page = db.query<{ row_key: string; wording: string }, [string]>(`SELECT row_key, json_extract(value_json,'$.rule') AS wording
    FROM state_rows WHERE collection='role_memory' AND row_key > ? AND row_key < 'r;'
      AND json_valid(value_json) AND json_extract(value_json,'$.versionOf') IS NOT NULL AND json_type(value_json,'$.rule')='text'
      AND json_extract(value_json,'$.snapshotHash') IS NULL ORDER BY row_key LIMIT 128`);
  const update = db.query("UPDATE state_rows SET value_json=json_set(value_json,'$.snapshotHash',?) WHERE collection='role_memory' AND row_key=?");
  let after = "r:";
  for (;;) {
    const rows = page.all(after);
    for (const row of rows) {
      update.run(crypto.createHash("sha256").update(row.wording).digest("hex"), row.row_key);
      after = row.row_key;
    }
    if (rows.length < 128) return;
  }
}

function openRawDatabase(filename: string): Database {
  const db = connectRawDatabase(filename);
  try {
    stateLockAttempt("state.schema", () => {
      try {
        // Existing collections are read without acquiring SQLite's writer lock.
        // Missing schema still follows the fenced initialization path below.
        const objects = db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type IN ('table','index','trigger')").all();
        const names = new Set(objects.map(row => row.name));
        const indexDefinition = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='index' AND name=?");
        const outdatedTaskList = Object.values(taskListIndex).filter(name => !taskListIndexCurrent(name, indexDefinition.get(name)?.sql));
        if (names.has("state_collections") && !names.has("pipeline_request_receipts")
          && db.query("SELECT 1 FROM state_collections WHERE collection IN ('pipelines','pipelines_archive') AND schema_version = 6 LIMIT 1").get()) {
          throw new Error("pipeline format six receipt index is missing; repair required");
        }
        // Each expression index has its own atomic publication. If startup
        // stops between builds, the next inventory resumes at the missing one.
        const installRoleViews = () => {
          for (const [name, definition] of Object.entries(roleViewIndexes)) {
            if (names.has(name) || !mayRunStateStartupMutation(path.dirname(filename))) continue;
            assertSqliteInitializationAuthority(filename);
            assertStateStartupMutation(path.dirname(filename), name);
            db.exec("BEGIN IMMEDIATE");
            db.exec(`CREATE INDEX IF NOT EXISTS ${name} ON state_rows${definition}`);
            assertSqliteInitializationAuthority(filename);
            assertStateStartupMutation(path.dirname(filename), name);
            db.exec("COMMIT");
          }
        };
        const controllerUpgrade = !names.has("pipeline_controller_work_meta") || !pipelineControllerIndexCurrent(db);
        if ((!controllerUpgrade || !mayRunStateStartupMutation(path.dirname(filename))) && [...stateSchemaNames,
          "pipeline_controller_work", "pipeline_controller_work_order", "pipeline_controller_work_insert",
          "pipeline_controller_work_update", "pipeline_controller_work_delete", "pipeline_tick_delete", "pipeline_tick_priority_cursor"].every(name => names.has(name))
          && pipelineControllerScheduleIndexes.ready(names)
          && (pipelineObservationIndexes.ready(names) || !mayRunStateStartupMutation(path.dirname(filename)))
          && (pipelineHandoffWaitIndex.ready(names) || !mayRunStateStartupMutation(path.dirname(filename)))
          && (reportScheduleReady(names) || !mayRunStateStartupMutation(path.dirname(filename)))
          && (provisioningIndexes.ready(names) || !mayRunStateStartupMutation(path.dirname(filename)))
          && (names.has("pipeline_provision_wait_update") || !mayRunStateStartupMutation(path.dirname(filename)))
          && (names.has("pipeline_provision_slot_update") || !mayRunStateStartupMutation(path.dirname(filename)))
          && ((operatorDecisionSchemaNames.every(name => names.has(name)) && operatorDecisionColumnsCurrent(db))
            || !mayRunStateStartupMutation(path.dirname(filename)))
          && pipelineControllerReferencesReady(db, names)
          && pipelineControllerReferenceIndexesCurrent(db)
          && (pipelineControllerReferencesCurrent(db) || !mayRunStateStartupMutation(path.dirname(filename)))
          && pipelineEvidenceIndexReady(db)
          && (pipelineTaskMembershipReady(names) || !mayRunStateStartupMutation(path.dirname(filename)))
          && !outdatedTaskList.length
          && taskDueIndexCurrent(db)
          && db.query<{ journal_mode: string }, []>("PRAGMA journal_mode").get()?.journal_mode === "wal"
          && db.query<{ name: string }, []>("PRAGMA table_info(state_collections)").all().some(row => row.name === "change_floor")
          && db.query<{ name: string }, []>("PRAGMA table_info(state_imports)").all().some(row => row.name === "reconciled_sha256")) return installRoleViews();
        // The readiness check above is read-only. Any path below can mutate
        // the shared database, so an older or partial schema may only be
        // repaired by the release that currently owns SQLite writes.
        assertSqliteInitializationAuthority(filename);
        assertStateStartupMutation(path.dirname(filename), "state database schema");
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA auto_vacuum = INCREMENTAL");
        db.exec("BEGIN IMMEDIATE");
        db.exec("DROP INDEX IF EXISTS state_rows_interruption_recipient_v2");
        db.exec("DROP INDEX IF EXISTS legatus_capacity_queue");
        if (names.has("state_rows")) installTaskTimes(db);
        if (!taskDueIndexCurrent(db)) db.exec("DROP INDEX IF EXISTS state_rows_task_due");
        if (!names.has("task_time_pending")) db.exec("DROP INDEX IF EXISTS state_rows_task_legacy_stamp");
        for (const index of outdatedTaskList) db.exec(`DROP INDEX IF EXISTS ${index}`);
        // Replace the pre-episode form projection. Its old trigger would also
        // insert the stable form id when a completed task is reopened.
        db.exec("DROP TRIGGER IF EXISTS seat_agenda_form_update");
        upgradeOperatorDecisionTables(db);
        for (const sql of stateSchema) db.exec(sql);
        backfillRolePanel(db, names);
        installTaskTimes(db);
        if (!names.has("role_memory_snapshot_wording")) backfillRuleSnapshotHashes(db);
        if (!names.has("pipeline_request_receipts")) backfillPipelineRequestReceipts(db);
        const collectionColumns = db.query<{ name: string }, []>("PRAGMA table_info(state_collections)").all();
        if (!collectionColumns.some((column) => column.name === "change_floor")) {
          db.exec("ALTER TABLE state_collections ADD COLUMN change_floor INTEGER NOT NULL DEFAULT 0");
        }
        const importColumns = db.query<{ name: string }, []>("PRAGMA table_info(state_imports)").all();
        if (!importColumns.some((column) => column.name === "reconciled_sha256")) {
          db.exec("ALTER TABLE state_imports ADD COLUMN reconciled_sha256 TEXT");
        }
        // The v2 and v3 candidate sets cover ordinary controller selection.
        // Retain them and their clocks until each key has been reclassified.
        const deferred = controllerUpgrade && names.has("pipeline_controller_work_meta")
          && names.has("pipeline_tick_delete") && names.has("pipeline_controller_work_order")
          && !!db.query("SELECT 1 FROM pipeline_controller_work_meta WHERE version IN (2,3)").get();
        // The previous index cannot identify remote work. Fence new starts
        // through backfill and adoption, including a restart between them.
        if (controllerUpgrade && names.has("pipeline_controller_work_meta")) {
          db.exec("INSERT OR IGNORE INTO worker_cloud_upgrade VALUES (1)");
        }
        installPipelineControllerIndex(db, path.dirname(filename), deferred);
        const provisioningUpgrade = installProvisioningWaitIndex(db, path.dirname(filename));
        installProvisioningSlotIndex(db, path.dirname(filename));
        provisioningIndexes.install(db, path.dirname(filename));
        // Only a policy upgrade resets the scheduler. Missing indexes repair
        // in place without changing existing queue clocks or cursors, and new
        // obligations change which lanes are queued without touching clocks.
        const resetSchedule = provisioningUpgrade || !pipelineControllerReferencesCurrent(db);
        installPipelineControllerSchedule(db, path.dirname(filename), controllerUpgrade || resetSchedule, !resetSchedule, deferred);
        installPipelineControllerReferences(db, path.dirname(filename));
        installPipelineEvidenceIndex(db, path.dirname(filename));
        installPipelineTaskMembership(db, names);
        assertSqliteInitializationAuthority(filename);
        assertStateStartupMutation(path.dirname(filename), "state database schema publication");
        db.exec("COMMIT");
        secureDatabaseFiles(filename);
        installRoleViews();
      } catch (error) {
        rollbackQuietly(db);
        throw classifyStateError(error, "state schema");
      }
    });
    // Leave Bun's bounded query cache available for the caller's statements.
    // When it fills, query() creates uncached statements that can keep the
    // native connection open after close(), including during a legacy import.
    const clearQueryCache = Reflect.get(db, "clearQueryCache");
    if (typeof clearQueryCache === "function") Reflect.apply(clearQueryCache, db, []);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function secureDatabaseFiles(filename: string): void {
  for (const candidate of [filename, `${filename}-wal`, `${filename}-shm`]) {
    try { fs.chmodSync(candidate, 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function rollbackQuietly(db: Database): void {
  try { db.exec("ROLLBACK"); } catch { /* transaction never opened or already closed */ }
}

function isBusyError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /database is (?:locked|busy)|SQLITE_BUSY/i.test(message);
}

/** Runs with the state writer admitted. Commit synchronously or throw to roll back. */
export type StateCommitFence = (commit: () => void, databaseFilename: string) => void;

function withImmediateTransaction<T>(
  db: Database,
  busyMessage: string,
  operation: () => T,
  collection?: string,
  withCommit?: StateCommitFence,
): T {
  assertOperationLease();
  stateLockAttempt(`state.transaction.${collection ?? "import"}`, () => db.exec("BEGIN IMMEDIATE"), collection);
  noteWriterAdmitted();
  const holdStart = performance.now();
  try {
    const pendingBefore = taskTimePendingCursor(db);
    const before = db.query<{ changes: number }, []>("SELECT total_changes() AS changes").get()!.changes;
    const result = operation();
    if (result instanceof Promise) throw new Error("state SQL transactions must be synchronous");
    // Publish only task rows changed in this transaction. Older projection
    // backlog is prepared by readers in bounded, independently committed pages.
    const cursor = pendingBefore ?? 0;
    if (db.query<{ pending: number }, [number]>("SELECT 1 AS pending FROM task_time_pending WHERE rowid > ? LIMIT 1").get(cursor)) {
      prepareTaskTimes(db, Number.MAX_SAFE_INTEGER, cursor);
    }
    const after = db.query<{ changes: number }, []>("SELECT total_changes() AS changes").get()!.changes;
    injectWriteFault("commit", collection);
    const commit = () => {
      assertOperationLease();
      db.exec("COMMIT");
    };
    try {
      if (withCommit) withCommit(commit, db.filename);
      else commit();
    } finally { forgetStateStamps(); }
    if (after > before) noteStateCommit();
    return result;
  } catch (error) {
    rollbackQuietly(db);
    // A callback has entered. Never let admission retry replay it.
    if (stateLockDeferral(error)) throw new FileTransactionBusyError(busyMessage);
    throw classifyStateError(error, "state transaction");
  } finally {
    const heldMs = performance.now() - holdStart;
    if (heldMs >= 1000) console.warn(`[state transaction-hold] ${JSON.stringify({ collection, heldMs: Math.round(heldMs), pid: process.pid, role: blockingWaitRole() })}`);
  }
}

export async function stateTransactionAsync<T>(
  filename: string,
  collection: string,
  operation: (db: Database) => T,
  afterCommit?: (result: T) => void,
  withCommit?: StateCommitFence,
): Promise<T> {
  return waitForStateLock(`state.transaction.${collection}`, () => withStateWriter(filename, (db) => {
    const result = withImmediateTransaction(db, "state transaction is busy", () => operation(db), collection, withCommit);
    // Apply the committed baseline before yielding to queued edits. Keep
    // bookkeeping failures from replaying a transaction that already committed.
    try { afterCommit?.(result); }
    catch (error) {
      if (stateLockDeferral(error)) throw new FileTransactionBusyError("state checkpoint bookkeeping failed after commit");
      throw error;
    }
    return result;
  }), { subject: collection });
}

function processAlive(pid: number, expectedStartIdentity: string | null): boolean {
  if (!procBackend.pidAlive(pid)) return false;
  if (expectedStartIdentity === null) return true;
  const current = procBackend.processIdentity(pid);
  return current === null || current === expectedStartIdentity;
}

export function stateLeaseOwnerAlive(owner: { pid: number; startIdentity: string | null }): boolean {
  return Number.isInteger(owner.pid) && owner.pid > 0 && processAlive(owner.pid, owner.startIdentity);
}

function leaseIsStale(lease: LeaseRow, filename: string, collection: string, now: number): boolean {
  return abandonedTokens(filename, collection)?.has(lease.owner_token) === true
    || now - lease.acquired_at > STATE_LEASE_MAX_AGE_MS
    || !stateLeaseOwnerAlive({ pid: lease.owner_pid, startIdentity: lease.owner_start_identity });
}

function insertSeed<T>(db: Database, seed: StateCollectionSeed<T>): void {
  const records = seed.loadRecords();
  const revision = records.length > 0 ? 1 : 0;
  db.query(`
    INSERT INTO state_collections(collection, schema_version, revision, migration_id, imported_at)
    VALUES (?, ?, ?, ?, ?)
  `).run(seed.collection, seed.schemaVersion, revision, seed.migrationId, new Date().toISOString());
  const insert = db.query(`
    INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
    VALUES (?, ?, ?, ?, ?, ?)
  `);
  const seen = new Set<string>();
  records.forEach((record, index) => {
    const key = seed.key(record);
    if (!key || seen.has(key)) throw new Error(`duplicate or empty ${seed.collection} migration key: ${key}`);
    seen.add(key);
    insert.run(seed.collection, key, seed.recordJson?.(records, index) ?? JSON.stringify(record), index, revision, seed.controllerActive?.(record) === false ? 0 : 1);
  });
}

/** Import one or more legacy collections in one durable first-boot transaction. */
export function initializeStateCollections(
  filename: string,
  seeds: readonly StateCollectionSeed<unknown>[],
  options: {
    reimportExisting?: boolean;
    afterCollectionImport?: (collection: string) => void;
  } = {},
): void {
  if (assertCheckpointFence(filename)) {
    if (options.reimportExisting) throw new Error("cannot reimport SQLite collections during a rollback checkpoint");
    const db = sharedStateReadonlyDatabase(filename);
    for (const seed of seeds) {
      if (!collectionMarkersMatch(db, [seed])) {
        throw new Error(`missing or incompatible ${seed.collection} SQLite marker during rollback checkpoint`);
      }
    }
    return;
  }
  ensureFirstSqliteCutover(filename, seeds);
  const allowFencedExisting = !options.reimportExisting && stateCollectionsInitialized(filename, seeds);
  // Hooks and other readers may use committed collections while a newer
  // release still owes derived indexes. Only the startup owner repairs them.
  if (allowFencedExisting && !mayRunStateStartupMutation(path.dirname(filename))) {
    assertSqliteInitializationAuthority(filename, true);
    return;
  }
  const db = openDatabase(filename);
  try {
    if (!options.reimportExisting && collectionMarkersMatch(db, seeds)) {
      assertSqliteInitializationAuthority(filename, allowFencedExisting);
      return;
    }
    withImmediateTransaction(db, "state migration is busy", () => {
      assertSqliteInitializationAuthority(filename, allowFencedExisting);
      if (options.reimportExisting && !collectionMarkersMatch(db, seeds)) {
        const removeLease = db.query("DELETE FROM state_leases WHERE collection = ?");
        const removeCollection = db.query("DELETE FROM state_collections WHERE collection = ?");
        for (const seed of seeds) {
          removeLease.run(seed.collection);
          removeCollection.run(seed.collection);
        }
      }
      for (const seed of seeds) {
        const current = db.query<{ schema_version: number; migration_id: string }, [string]>(
          "SELECT schema_version, migration_id FROM state_collections WHERE collection = ?",
        ).get(seed.collection);
        if (current) {
          if (!acceptsCollectionSchema(current.schema_version, seed)) {
            throw new Error(`unsupported ${seed.collection} SQLite schema: ${current.schema_version}`);
          }
          if (current.migration_id !== seed.migrationId) {
            throw new Error(`unsupported ${seed.collection} SQLite migration: ${current.migration_id}`);
          }
          continue;
        }
        insertSeed(db, seed);
        options.afterCollectionImport?.(seed.collection);
      }
      assertSqliteInitializationAuthority(filename, allowFencedExisting);
    }, "migration");
    secureDatabaseFiles(filename);
  } finally {
    db.close();
  }
}

/** First-open and migration admission can yield before loading any seed. */
export async function initializeStateCollectionsAsync(...args: Parameters<typeof initializeStateCollections>): Promise<void> {
  await waitForStateLock("state.initialize", () => initializeStateCollections(...args));
}

/** Evidence of one legacy file's first-boot import (#1870). */
export interface StateImportRecord {
  collection: string;
  sourceName: string;
  sourceSha256: string | null;
  sourceBytes: number;
  rowCount: number;
  rowDigest: string;
  gap: string | null;
  release: string | null;
  importedAt: string;
  mirrorSha256: string | null;
  mirrorRevision: number | null;
  reconciledSha256: string | null;
}

export interface StateImportRow {
  key: string;
  value: unknown;
  controllerActive: boolean;
}

export class StateImportVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "StateImportVerificationError";
  }
}

type StateImportDbRow = {
  collection: string;
  source_name: string;
  source_sha256: string | null;
  source_bytes: number;
  row_count: number;
  row_digest: string;
  gap: string | null;
  release: string | null;
  imported_at: string;
  mirror_sha256: string | null;
  mirror_revision: number | null;
  reconciled_sha256: string | null;
};

function stateImportRecord(row: StateImportDbRow): StateImportRecord {
  return {
    collection: row.collection,
    sourceName: row.source_name,
    sourceSha256: row.source_sha256,
    sourceBytes: row.source_bytes,
    rowCount: row.row_count,
    rowDigest: row.row_digest,
    gap: row.gap,
    release: row.release,
    importedAt: row.imported_at,
    mirrorSha256: row.mirror_sha256,
    mirrorRevision: row.mirror_revision,
    reconciledSha256: row.reconciled_sha256,
  };
}

/** sha256 over each row's value_json in row order, one line per row. */
export function stateRowDigest(valueJsons: readonly string[]): string {
  const hash = crypto.createHash("sha256");
  for (const valueJson of valueJsons) hash.update(valueJson).update("\n");
  return hash.digest("hex");
}

function selectStateImport(db: Database, collection: string): StateImportRecord | null {
  const row = db.query<StateImportDbRow, [string]>("SELECT * FROM state_imports WHERE collection = ?").get(collection);
  return row ? stateImportRecord(row) : null;
}

/** The import evidence for a collection, or null before its import commits. */
export function readStateImport(filename: string, collection: string): StateImportRecord | null {
  return stateLockAttempt("state.marker", () => readStateImportAttempt(filename, collection), collection);
}

function readStateImportAttempt(filename: string, collection: string): StateImportRecord | null {
  if (!fs.existsSync(filename)) return null;
  try {
    return selectStateImport(sharedStateReadonlyDatabase(filename), collection);
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

/**
 * Import a legacy store's rows as a new collection in one `BEGIN IMMEDIATE`
 * transaction. The rows are read back inside the transaction and their count
 * and digest compared with what the caller parsed; a mismatch rolls back and
 * leaves the database unmarked. An existing import record makes this a no-op,
 * checked after the write lock is held, so concurrent importers import once.
 */
export function importStateCollection(filename: string, input: {
  collection: string;
  schemaVersion: number;
  migrationId: string;
  rows: readonly StateImportRow[];
  sourceName: string;
  sourceSha256: string | null;
  sourceBytes: number;
  gap: string | null;
  release: string | null;
  /** Test seam: runs inside the transaction after the rows are written. */
  beforeVerify?: (execute: (sql: string, ...bindings: SQLQueryBindings[]) => void) => void;
}): { imported: boolean; record: StateImportRecord } {
  const encoded = input.rows.map((row) => ({ ...row, valueJson: JSON.stringify(row.value) }));
  const seen = new Set<string>();
  for (const row of encoded) {
    if (!row.key || seen.has(row.key)) throw new Error(`duplicate or empty ${input.collection} import key: ${row.key}`);
    seen.add(row.key);
  }
  const expectedDigest = stateRowDigest(encoded.map((row) => row.valueJson));
  const db = openDatabase(filename);
  try {
    const outcome = withImmediateTransaction(db, `${input.collection} import is busy`, () => {
      assertSqliteWriteAuthority(filename);
      const held = selectStateImport(db, input.collection);
      if (held) return { imported: false, record: held };
      if (db.query("SELECT 1 FROM state_collections WHERE collection = ?").get(input.collection)) {
        throw new StateImportVerificationError(`${input.collection} collection exists without import evidence`);
      }
      const revision = encoded.length > 0 ? 1 : 0;
      const importedAt = new Date().toISOString();
      db.query(`
        INSERT INTO state_collections(collection, schema_version, revision, migration_id, imported_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(input.collection, input.schemaVersion, revision, input.migrationId, importedAt);
      const insert = db.query(`
        INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      encoded.forEach((row, index) => {
        insert.run(input.collection, row.key, row.valueJson, index, revision, row.controllerActive ? 1 : 0);
      });
      input.beforeVerify?.((sql, ...bindings) => { db.query(sql).run(...bindings); });
      const stored = db.query<{ value_json: string }, [string]>(
        "SELECT value_json FROM state_rows WHERE collection = ? ORDER BY row_order, row_key",
      ).all(input.collection).map((row) => row.value_json);
      const storedDigest = stateRowDigest(stored);
      if (stored.length !== encoded.length || storedDigest !== expectedDigest) {
        throw new StateImportVerificationError(
          `${input.collection} import verification failed: ${stored.length}/${encoded.length} rows, digest mismatch=${storedDigest !== expectedDigest}`,
        );
      }
      db.query(`
        INSERT INTO state_imports(collection, source_name, source_sha256, source_bytes, row_count, row_digest, gap, release, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(input.collection, input.sourceName, input.sourceSha256, input.sourceBytes, encoded.length,
        storedDigest, input.gap, input.release, importedAt);
      assertSqliteWriteAuthority(filename);
      return { imported: true, record: selectStateImport(db, input.collection)! };
    });
    secureDatabaseFiles(filename);
    return outcome;
  } finally {
    db.close();
  }
}

/**
 * Rebuild a collection from its legacy source, replacing the rows and the
 * import record an earlier, stale import left (#1905). Same verified,
 * single-transaction shape as {@link importStateCollection}: the rows are read
 * back and compared before the commit, so a mismatch rolls the replacement
 * back and leaves the stale rows exactly as they were.
 *
 * The collection revision moves forward rather than restarting, and the change
 * log is cleared up to it, so every reader holding an older revision — in this
 * process or another — takes a full snapshot instead of replaying changes
 * against rows that are no longer there.
 */
export function reimportStateCollection(filename: string, input: {
  collection: string;
  schemaVersion: number;
  migrationId: string;
  rows: readonly StateImportRow[];
  sourceName: string;
  sourceSha256: string | null;
  sourceBytes: number;
  gap: string | null;
  release: string | null;
  /** Test seam: runs inside the transaction after the rows are written. */
  beforeVerify?: (execute: (sql: string, ...bindings: SQLQueryBindings[]) => void) => void;
}): { record: StateImportRecord } {
  const encoded = input.rows.map((row) => ({ ...row, valueJson: JSON.stringify(row.value) }));
  const seen = new Set<string>();
  for (const row of encoded) {
    if (!row.key || seen.has(row.key)) throw new Error(`duplicate or empty ${input.collection} import key: ${row.key}`);
    seen.add(row.key);
  }
  const expectedDigest = stateRowDigest(encoded.map((row) => row.valueJson));
  const db = openDatabase(filename);
  try {
    const outcome = withImmediateTransaction(db, `${input.collection} import is busy`, () => {
      assertSqliteWriteAuthority(filename);
      const held = selectStateImport(db, input.collection);
      if (!held) throw new StateImportVerificationError(`${input.collection} has no import record to replace`);
      if (held.mirrorSha256 !== null || held.mirrorRevision !== null) {
        throw new StateImportVerificationError(`${input.collection} carries a rollback mirror and may not be re-imported`);
      }
      const previous = db.query<{ revision: number }, [string]>(
        "SELECT revision FROM state_collections WHERE collection = ?",
      ).get(input.collection)?.revision ?? 0;
      const revision = previous + 1;
      const importedAt = new Date().toISOString();
      db.query("DELETE FROM state_changes WHERE collection = ?").run(input.collection);
      db.query("DELETE FROM state_rows WHERE collection = ?").run(input.collection);
      db.query(`
        UPDATE state_collections
        SET schema_version = ?, revision = ?, change_floor = ?, migration_id = ?, imported_at = ?
        WHERE collection = ?
      `).run(input.schemaVersion, revision, revision, input.migrationId, importedAt, input.collection);
      const insert = db.query(`
        INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
        VALUES (?, ?, ?, ?, ?, ?)
      `);
      encoded.forEach((row, index) => {
        insert.run(input.collection, row.key, row.valueJson, index, revision, row.controllerActive ? 1 : 0);
      });
      input.beforeVerify?.((sql, ...bindings) => { db.query(sql).run(...bindings); });
      const stored = db.query<{ value_json: string }, [string]>(
        "SELECT value_json FROM state_rows WHERE collection = ? ORDER BY row_order, row_key",
      ).all(input.collection).map((row) => row.value_json);
      const storedDigest = stateRowDigest(stored);
      if (stored.length !== encoded.length || storedDigest !== expectedDigest) {
        throw new StateImportVerificationError(
          `${input.collection} re-import verification failed: ${stored.length}/${encoded.length} rows, digest mismatch=${storedDigest !== expectedDigest}`,
        );
      }
      db.query(`
        UPDATE state_imports
        SET source_name = ?, source_sha256 = ?, source_bytes = ?, row_count = ?, row_digest = ?,
            gap = ?, release = ?, imported_at = ?
        WHERE collection = ?
      `).run(input.sourceName, input.sourceSha256, input.sourceBytes, encoded.length, storedDigest,
        input.gap, input.release, importedAt, input.collection);
      assertSqliteWriteAuthority(filename);
      return { record: selectStateImport(db, input.collection)! };
    });
    secureDatabaseFiles(filename);
    return outcome;
  } finally {
    db.close();
  }
}

/** Record the rollback mirror last written for a collection. Evidence only, so
    it is written during a release fence, when collection writes are refused. */
export function recordStateImportMirror(filename: string, collection: string, mirrorSha256: string | null, mirrorRevision: number | null): void {
  withStateWriter(filename, (db) => withImmediateTransaction(db, `${collection} import is busy`, () => {
    assertCheckpointFence(filename);
    db.query("UPDATE state_imports SET mirror_sha256 = ?, mirror_revision = ? WHERE collection = ?")
      .run(mirrorSha256, mirrorRevision, collection);
  }));
}

/** A cheap invalidation signature that also observes uncheckpointed WAL writes. */
export function stateDatabaseSignature(filename: string): string {
  const parts = [filename];
  for (const candidate of [filename, `${filename}-wal`]) {
    let stat: fs.BigIntStats | undefined;
    try { stat = fs.statSync(candidate, { bigint: true, throwIfNoEntry: false }); } catch { /* unreadable reads as missing */ }
    parts.push(stat ? `${path.basename(candidate)}:${stat.mtimeNs}:${stat.size}` : `${path.basename(candidate)}:missing`);
  }
  return parts.join("|");
}

type EvidenceVersionReader = { identity: string; db: ReturnType<typeof connectReadonlyDatabase>; generation: number };
// Retirement witnesses are shared across compiled bundles; their version
// connection and generation must have the same owner.
const evidenceOwner = process as typeof process & { __llvStateEvidenceVersion?: { reader?: EvidenceVersionReader; generation: number } };
const evidenceVersions = evidenceOwner.__llvStateEvidenceVersion ??= { generation: 0 };
/** A dedicated read-only connection observes every committed write, including
 * writes that bypass collection revisions and change journals. Its generation
 * and inode prevent reuse after replacement or a switch of state directory. */
export function stateEvidenceVersion(filename: string): string {
  let identity: string;
  try {
    const stat = fs.statSync(filename, { bigint: true });
    identity = `${filename}:${stat.dev}:${stat.ino}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    evidenceVersions.reader?.db.close(); evidenceVersions.reader = undefined;
    return "missing";
  }
  if (evidenceVersions.reader?.identity !== identity) {
    evidenceVersions.reader?.db.close();
    evidenceVersions.reader = undefined;
    evidenceVersions.reader = { identity, db: connectReadonlyDatabase(filename), generation: ++evidenceVersions.generation };
  }
  const reader = evidenceVersions.reader;
  const version = reader.db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  const schema = reader.db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
  return `${reader.generation}:${version}:${schema}`;
}

/* Schema readiness per file and schema_version. Every schema edit moves
   schema_version, and a replaced file has another identity. */
const evidenceSchemaMemo = evidenceOwner as typeof evidenceOwner & { __llvPipelineEvidenceSchema?: { key: string; ready: boolean } };
function evidenceIndexReadyAt(db: Database, key: string): boolean {
  if (evidenceSchemaMemo.__llvPipelineEvidenceSchema?.key !== key) {
    evidenceSchemaMemo.__llvPipelineEvidenceSchema = { key, ready: pipelineEvidenceSchemaReady(db) };
  }
  return evidenceSchemaMemo.__llvPipelineEvidenceSchema.ready
    && Boolean(db.query("SELECT 1 FROM pipeline_evidence_clock e JOIN pipeline_authority_clock a ON a.id=e.id WHERE e.id=1").get());
}

/** The index's validity is checked against the actual trigger definitions.
 * Schema loss or an older store takes the complete reader path. Opening the
 * state database and checking its schema cost about 16 ms on a production
 * copy, and one startup admission asks two or three times; the persistent
 * version connection answers it, and the schema check runs once per
 * schema_version. */
export function pipelineEvidenceRevision(filename: string): string | null {
  return pipelineIndexRevision(filename, "pipeline_evidence_clock");
}

type TaskPipelineKey = { collection: string; row_key: string };

/** `ORDER BY collection, row_order, row_key`, with keys compared as SQLite compares them. */
function byCollectionOrder(a: TaskPipelineKey & { row_order: number }, b: TaskPipelineKey & { row_order: number }): number {
  return a.collection.localeCompare(b.collection) || a.row_order - b.row_order
    || Buffer.compare(Buffer.from(a.row_key), Buffer.from(b.row_key));
}

/** Batch lookup for the seat agenda worker. Select each matching row once,
 * including prerequisites that directly reference a lane by id. */
export function readPipelineRowsForTasks(filename: string, taskIds: readonly string[], laneIds: readonly string[] = []): unknown[] {
  if ((!taskIds.length && !laneIds.length) || !fs.existsSync(filename)) return [];
  const db = sharedStateReadonlyDatabase(filename);
  const names = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE name LIKE 'pipeline_task_membership%'").all().map(row => row.name));
  // A projection worker may still serve an installation before its fenced
  // schema upgrade. Read the old layout once per batch while it is current.
  const membership = pipelineTaskMembershipReady(names) ? `
    SELECT m.collection,m.row_key FROM json_each(?) requested
    CROSS JOIN pipeline_task_membership m INDEXED BY pipeline_task_membership_lookup
    WHERE m.task_id=requested.value` : `
    SELECT collection,row_key FROM state_rows r
    WHERE collection IN ('pipelines','pipelines_archive') AND EXISTS (
      SELECT 1 FROM json_each(CASE WHEN json_valid(r.value_json) THEN r.value_json ELSE '{}' END,'$.taskIds')
      WHERE typeof(key)='integer' AND type='text' AND value IN (SELECT value FROM json_each(?)))`;
  // Ordered in SQL, every matched lane's payload went through SQLite's sorter
  // and out to temporary files. The rows are ordered here by reference.
  const rows = db.query<TaskPipelineKey & { row_order: number; value_json: string }, [string, string]>(`
    WITH matches AS MATERIALIZED (
      ${membership}
      UNION SELECT r.collection,r.row_key FROM state_rows r
      WHERE r.collection IN ('pipelines','pipelines_archive') AND r.row_key IN (SELECT value FROM json_each(?))
    )
    SELECT r.collection,r.row_key,r.row_order,r.value_json FROM matches m CROSS JOIN state_rows r
    WHERE r.collection=m.collection AND r.row_key=m.row_key
  `).all(JSON.stringify(taskIds), JSON.stringify(laneIds));
  return rows.sort(byCollectionOrder).map(row => parseSqliteJson(row.value_json, db));
}

/** The facts filesystem retention reads from every active lane, cut out of
    each stored record inside SQLite so the reader never parses a whole lane.
    The `->` operator keeps each value's JSON type (`true` stays `true`), and
    a missing field reads as `null`; `json()` marks each subquery's array as
    JSON, which a subquery boundary does not carry on older SQLite. A row SQLite cannot parse as JSON throws,
    as the full load does, rather than dropping that lane's directories.
    `texts` adds the brief fields storage retention matches names in. Returns
    `null` before the pipeline collections exist. */
export function readPipelineRetentionFacts(filename: string, texts: boolean): unknown[] | null {
  const revisions = readStateCollectionRevisions(filename, ["pipelines"]);
  if (revisions.get("pipelines") == null) return null;
  const db = sharedStateReadonlyDatabase(filename);
  const statement = db.prepare<{ facts: string }, []>(`
    SELECT json_object(
      'id', value_json -> '$.id', 'state', value_json -> '$.state', 'pausedState', value_json -> '$.pausedState',
      'worktreeDir', value_json -> '$.worktreeDir', 'repoDir', value_json -> '$.repoDir',
      'closeTeardown', value_json -> '$.closeTeardown', 'closeReport', value_json -> '$.closeReport',
      'activationCloseRequested', value_json -> '$.activationCloseRequested',
      'delivery', CASE WHEN value_json -> '$.delivery' IS NULL THEN NULL ELSE json_object(
        'active', value_json -> '$.delivery.active',
        'operation', json_object('state', value_json -> '$.delivery.operation.state')) END,
      'checkoutVerified', value_json -> '$.checkoutVerified', 'lastPassedCommit', value_json -> '$.lastPassedCommit',
      'provisioningJob', CASE WHEN value_json -> '$.provisioningJob' IS NULL THEN NULL
        ELSE json_object('step', value_json -> '$.provisioningJob.step') END,
      'runs', json((SELECT json_group_array(json_object('attempts', json((SELECT json_group_array(json_object(
          'historical', a.value -> '$.historical', 'launchId', a.value -> '$.launchId',
          'retiredLaunches', a.value -> '$.retiredLaunches'))
        FROM json_each(r.value, '$.attempts') a)))) FROM json_each(value_json, '$.runs') r))
      ${texts ? `, 'task', value_json -> '$.task', 'spec', value_json -> '$.spec', 'inputContext', value_json -> '$.inputContext',
      'stages', json((SELECT json_group_array(json_object('prompt', s.value -> '$.prompt')) FROM json_each(value_json, '$.stages') s))` : ""}
    ) AS facts
    FROM state_rows WHERE collection = 'pipelines' ORDER BY row_order, row_key
  `);
  try {
    const rows: unknown[] = [];
    // One row's facts at a time: no statement result holds every lane at once.
    for (const row of statement.iterate()) rows.push(parseSqliteJson(row.facts, db));
    return rows;
  } finally { statement.finalize(); }
}

type TaskPipelineMembership = TaskPipelineKey & { row_order: number; taskIds: string[] };
/** `clock` names the evidence index the membership rows were read under: its
    file and schema, the clock revision they are complete through, and the two
    collection revisions seen with it. The index carries no generation of its
    own, so a collection revision that moved backwards is the one sign already
    in hand that the same inode now holds other content. */
let taskPipelineSelection: { filename: string; version: string; links: Map<string, TaskPipelineKey[]> | null;
  rows: Map<string, TaskPipelineMembership> | null;
  clock: { scope: string; revision: number; active: number; archive: number } | null } | undefined;
const MAX_TASK_PIPELINE_LINKS = 20_000;

function taskPipelineMembership(db: BunDatabase, row: TaskPipelineKey & { row_order: number; task_ids: string | null }): TaskPipelineMembership {
  const ids: unknown = typeof row.task_ids === "string" && row.task_ids.startsWith("[") ? parseSqliteJson(row.task_ids, db) : [];
  return { collection: row.collection, row_key: row.row_key, row_order: row.row_order,
    taskIds: Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [] };
}

/** Read an album's active and archived lanes without opening a writer or
    decoding unrelated history. One scalar membership pass serves the whole
    board summary, even when it asks for hundreds of tasks. The evidence clock
    observes raw peer writes as well as store mutations.

    The complete pass parses every stored lane, active and archived, on the
    serving loop: about a gigabyte of reads and half a second on a long-lived
    installation, and the clock moves with every lane write. After the first
    pass the evidence index names the lanes written since, so a refresh reads
    those lanes only. */
export function readPipelineRowsForTask(filename: string, taskId: string): unknown[] | null {
  const revisions = readStateCollectionRevisions(filename, ["pipelines", "pipelines_archive"]);
  if (revisions.get("pipelines") == null || revisions.get("pipelines_archive") == null) return null;
  const indexed = pipelineEvidenceRevision(filename);
  const version = indexed ?? stateEvidenceVersion(filename);
  const db = sharedStateReadonlyDatabase(filename);
  if (taskPipelineSelection?.filename !== filename || taskPipelineSelection.version !== version) {
    const split = indexed === null ? -1 : indexed.lastIndexOf(":");
    const clock = split < 0 ? null : { scope: indexed!.slice(0, split), revision: Number(indexed!.slice(split + 1)),
      active: revisions.get("pipelines")!, archive: revisions.get("pipelines_archive")! };
    const prior = taskPipelineSelection?.filename === filename ? taskPipelineSelection : undefined;
    let rows: Map<string, TaskPipelineMembership> | null = null;
    if (clock && prior?.rows && prior.clock?.scope === clock.scope && prior.clock.revision <= clock.revision
      && prior.clock.active <= clock.active && prior.clock.archive <= clock.archive) {
      // A deleted lane keeps its evidence row, so it is named here as absent.
      const changed = db.query<TaskPipelineKey & { row_order: number | null; task_ids: string | null }, [number]>(`
        SELECT e.collection, e.row_key, r.row_order,
          CASE WHEN json_valid(r.value_json) THEN json_extract(r.value_json, '$.taskIds') END AS task_ids
        FROM pipeline_evidence_rows e INDEXED BY pipeline_evidence_changed LEFT JOIN state_rows r
          ON r.collection=e.collection AND r.row_key=e.row_key
        WHERE e.revision>? AND e.collection IN ('pipelines', 'pipelines_archive')
      `).all(prior.clock.revision);
      rows = prior.rows;
      for (const row of changed) {
        const key = JSON.stringify([row.collection, row.row_key]);
        if (row.row_order === null) rows.delete(key);
        else rows.set(key, taskPipelineMembership(db, { ...row, row_order: row.row_order }));
      }
      // The complete pass keeps no rows above this bound; a refresh that grew
      // past it hands the answer to the targeted query the same way.
      if (rows.size > MAX_TASK_PIPELINE_LINKS) rows = null;
    } else {
      const scanned = db.query<TaskPipelineKey & { row_order: number; task_ids: string | null }, [number]>(`
        SELECT collection, row_key, row_order,
          CASE WHEN json_valid(value_json) THEN json_extract(value_json, '$.taskIds') END AS task_ids
        FROM state_rows WHERE collection IN ('pipelines', 'pipelines_archive')
        LIMIT ?
      `).all(MAX_TASK_PIPELINE_LINKS + 1);
      if (scanned.length <= MAX_TASK_PIPELINE_LINKS) {
        rows = new Map();
        for (const row of scanned) rows.set(JSON.stringify([row.collection, row.row_key]), taskPipelineMembership(db, row));
      }
    }
    // Ordering the large source collection made SQLite walk its history-order
    // index and fetch payloads scattered across the database. Sort the compact
    // membership projection after its read instead.
    const ordered = rows ? [...rows.values()].sort(byCollectionOrder) : [];
    let links = rows ? new Map<string, TaskPipelineKey[]>() : null;
    let count = 0;
    if (links) for (const { taskIds, collection, row_key } of ordered) {
      for (const id of taskIds) {
        const keys = links.get(id) ?? [];
        keys.push({ collection, row_key });
        links.set(id, keys);
        count++;
      }
      if (count > MAX_TASK_PIPELINE_LINKS) { links = null; rows = null; break; }
    }
    taskPipelineSelection = { filename, version, links, rows, clock: rows ? clock : null };
  }
  // An installation above the cache bound remains readable through a targeted
  // query, without retaining an unbounded membership graph.
  const keys = taskPipelineSelection.links ? taskPipelineSelection.links.get(taskId) ?? []
    : db.query<TaskPipelineKey, [string]>(`
      SELECT collection, row_key FROM state_rows
      WHERE collection IN ('pipelines', 'pipelines_archive') AND EXISTS (
        SELECT 1 FROM json_each(CASE WHEN json_valid(value_json) THEN value_json ELSE '{}' END, '$.taskIds')
        WHERE type = 'text' AND value = ?
      )
      ORDER BY collection, row_order, row_key
    `).all(taskId);
  const read = db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM state_rows WHERE collection=? AND row_key=?");
  return keys.flatMap(({ collection, row_key }) => {
    const row = read.get(collection, row_key);
    return row ? [parseSqliteJson(row.value_json, db)] : [];
  });
}

/** Only changes to branch claims invalidate an asynchronous ownership read. */
export function pipelineAuthorityRevision(filename: string): string | null {
  return pipelineIndexRevision(filename, "pipeline_authority_clock");
}

function pipelineIndexRevision(filename: string, table: "pipeline_evidence_clock" | "pipeline_authority_clock"): string | null {
  if (!fs.existsSync(filename)) return null;
  if (stateEvidenceVersion(filename) === "missing" || !evidenceVersions.reader) return null;
  const { db, identity } = evidenceVersions.reader;
  const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
  if (!evidenceIndexReadyAt(db, `${identity}:${schema}`)) return null;
  const clock = db.query<{ revision: number }, []>(`SELECT revision FROM ${table} WHERE id=1`).get();
  return clock ? `${identity.slice(filename.length + 1)}:${schema}:${clock.revision}` : null;
}

type StageAuthorityChange = { revision: number; lane_id: string; operation: string; fields: string | null };

/** One snapshot of the global clock and the newest write to any selected key.
 * Every lookup is by primary key; registry size and unrelated writes do not
 * affect the number of rows read. */
export function pipelineStageAuthority(filename: string, keys: string): {
  identity: string; revision: number; change: StageAuthorityChange | null;
} | null {
  const reader = evidenceVersions.reader;
  if (!reader || !reader.identity.startsWith(`${filename}:`)) return null;
  const { db, identity } = reader;
  const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
  if (!evidenceIndexReadyAt(db, `${identity}:${schema}`)) return null;
  const row = db.query<{ schema_version: number; clock: number; revision: number | null } & Omit<StageAuthorityChange, "revision">, [string]>(`
    SELECT schema_version,clock.revision AS clock,latest.* FROM pragma_schema_version,pipeline_authority_clock clock LEFT JOIN (
      SELECT a.revision,a.lane_id,a.operation,a.fields FROM json_each(?) keys
      CROSS JOIN pipeline_stage_authority a ON a.key=keys.value
      ORDER BY a.revision DESC,a.lane_id LIMIT 1
    ) latest ON true WHERE clock.id=1`).get(keys);
  if (!row || row.schema_version !== schema) return null;
  const { clock, revision, lane_id, operation, fields } = row;
  return { identity: `${identity.slice(filename.length + 1)}:${schema}`, revision: clock,
    change: revision === null ? null : { revision, lane_id, operation, fields } };
}

export type PipelineRecipientSelection = { ids: readonly string[]; conversationIds: readonly string[];
  agentPaths?: readonly string[]; sessionIds?: readonly string[] };

/** Freshness follows the complete selected ownership set and its row revisions.
 * An unrelated writer cannot revoke a published recipient's dispatch proof. */
export function recipientPipelineEvidenceRevision(filename: string, selection: PipelineRecipientSelection): string | null {
  if (!fs.existsSync(filename)) return null;
  const identity = databaseFileIdentity(filename);
  const db = connectReadonlyDatabase(filename);
  try {
    db.exec("BEGIN");
    const keys = recipientPipelineEvidenceKeys(db, selection);
    const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
    const revision = db.query<{ revision: number }, [string, string]>(
      "SELECT revision FROM pipeline_evidence_rows WHERE collection=? AND row_key=?");
    const rows = keys.map(({ collection, row_key }) => [collection, row_key, revision.get(collection, row_key)?.revision ?? null]);
    if (databaseFileIdentity(filename) !== identity) return null;
    const collections = db.query("SELECT collection,schema_version FROM state_collections WHERE collection IN ('pipelines','pipelines_archive') ORDER BY collection").all();
    return JSON.stringify([identity, schema, collections, rows]);
  } catch { return null; }
  finally { rollbackQuietly(db); db.close(); }
}

function recipientPipelineEvidenceKeys(db: BunDatabase, selection: PipelineRecipientSelection) {
  if (!pipelineControllerReferencesReady(db) || !pipelineControllerReferencesCurrent(db) || !pipelineControllerReferenceIndexesCurrent(db)
    || !pipelineEvidenceIndexReady(db)) throw new Error("recipient pipeline ownership index is incomplete or incompatible");
  const metadata = db.query<{ collection: string; schema_version: number }, []>(
    "SELECT collection,schema_version FROM state_collections WHERE collection IN ('pipelines','pipelines_archive')").all();
  if (metadata.length !== 2 || metadata[0]!.schema_version !== metadata[1]!.schema_version
    || metadata.some(row => ![5,6].includes(row.schema_version))) {
    throw new Error("recipient pipeline collections are incomplete or incompatible");
  }
  // Indeterminate ownership cannot prove absence for any recipient.
  if (db.query("SELECT 1 FROM pipeline_owner_refs WHERE kind IN ('unknown','archive:unknown') LIMIT 1").get()) {
    throw new Error("recipient pipeline ownership contains unknown rows");
  }
  const keys = db.query<{ collection: string; row_key: string }, [string, string, string, string]>(`
    WITH matches AS MATERIALIZED (
      SELECT collection,row_key FROM state_rows WHERE collection IN ('pipelines','pipelines_archive')
        AND row_key IN (SELECT value FROM json_each(?))
      UNION SELECT collection,row_key FROM pipeline_owner_refs INDEXED BY pipeline_owner_lookup
        WHERE kind IN ('conversationId','archive:conversationId') AND identity IN (SELECT value FROM json_each(?))
      UNION SELECT collection,row_key FROM pipeline_owner_refs INDEXED BY pipeline_owner_lookup
        WHERE kind IN ('agentPath','archive:agentPath') AND identity IN (SELECT value FROM json_each(?))
      UNION SELECT collection,row_key FROM pipeline_owner_refs INDEXED BY pipeline_owner_lookup
        WHERE kind IN ('sessionId','archive:sessionId') AND identity IN (SELECT value FROM json_each(?)) LIMIT 257)
    SELECT collection,row_key FROM matches
    UNION SELECT collection,row_key FROM state_rows WHERE collection IN ('pipelines','pipelines_archive')
      AND row_key IN (SELECT row_key FROM matches)
    ORDER BY collection,row_key LIMIT 257`).all(JSON.stringify(selection.ids), JSON.stringify(selection.conversationIds), JSON.stringify(selection.agentPaths ?? []), JSON.stringify(selection.sessionIds ?? []));
  if (keys.length > 256) throw new Error("recipient pipeline ownership exceeds its bounded read");
  return keys;
}

/** A cold reader uses only the persisted ownership index. Initialization belongs
 * to the fenced startup writer; this path never backfills retained archives. */
export function readRecipientPipelineEvidence(filename: string, selection: PipelineRecipientSelection): Array<{ collection: string; key: string; value: unknown }> {
  if (!fs.existsSync(filename)) throw new Error("recipient pipeline ownership index is unavailable");
  const identity = databaseFileIdentity(filename);
  const db = connectReadonlyDatabase(filename);
  try {
    db.exec("BEGIN");
    const keys = recipientPipelineEvidenceKeys(db, selection);
    const read = db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM state_rows WHERE collection=? AND row_key=?");
    let bytes = 0;
    const size = db.query<{ bytes: number }, [string,string]>("SELECT length(CAST(value_json AS BLOB)) AS bytes FROM state_rows WHERE collection=? AND row_key=?");
    const rows = keys.map(({ collection, row_key: key }) => {
      bytes += size.get(collection,key)?.bytes ?? 0;
      if (bytes > 16 * 1024 * 1024) throw new Error("recipient pipeline evidence exceeds its bounded byte read");
      const raw = read.get(collection, key);
      if (!raw) throw new Error("recipient pipeline ownership row is missing");
      return { collection, key, value: performanceSpans.sync("state.json", () => parseSqliteJson(raw.value_json, db), 1, Buffer.byteLength(raw.value_json)) };
    });
    if (databaseFileIdentity(filename) !== identity) throw new StateSnapshotChangedError();
    return rows;
  } finally { rollbackQuietly(db); db.close(); }
}

export type CompactEvidenceCache<T> = { identity: string; sourceRevision?: number; rows: Map<string, { revision: number; value: T }> };

/** Revalidate only changed rows, against one consistent snapshot. The caller
 * supplies a compact projection; this cache never retains historical JSON. */
export async function readCompactPipelineEvidence<T>(filename: string, prior: CompactEvidenceCache<T> | undefined,
  project: (record: unknown, collection: string) => T,
  options: { signal?: AbortSignal; deadline?: number } = {},
  archive?: (keys: Set<string>) => Promise<Map<string, T>>,
  allowUnindexed = false): Promise<CompactEvidenceCache<T> | null> {
  const assertActive = () => {
    options.signal?.throwIfAborted();
    if (options.deadline !== undefined && performance.now() >= options.deadline) {
      throw new FileTransactionBusyError("pipeline evidence preparation deadline exceeded");
    }
  };
  assertActive();
  if (!fs.existsSync(filename)) return null;
  // Bind the cache key to the file opened for this snapshot. A pathname stat
  // taken only after BEGIN can observe a replacement inode while SQLite keeps
  // reading the original one.
  const openedIdentity = databaseFileIdentity(filename);
  const db = connectReadonlyDatabase(filename);
  try {
    db.exec("BEGIN");
    const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
    const indexed = evidenceIndexReadyAt(db, `${filename}:${openedIdentity}:${schema}`);
    if (!indexed && !allowUnindexed) return null;
    if (databaseFileIdentity(filename) !== openedIdentity) throw new StateSnapshotChangedError();
    const identity = `${openedIdentity}:${schema}`;
    const collections = db.query<{ collection: string }, []>("SELECT collection FROM state_collections WHERE collection IN ('pipelines','pipelines_archive')").all();
    if (collections.length !== 2) return null;
    const sourceRevision = indexed ? db.query<{ revision: number }, []>("SELECT revision FROM pipeline_evidence_clock WHERE id=1").get()!.revision : undefined;
    if (indexed && prior?.identity === identity && prior.sourceRevision === sourceRevision) return prior;
    const rows = new Map<string, { revision: number; value: T }>();
    const incremental = sourceRevision !== undefined && prior?.identity === identity && prior.sourceRevision !== undefined && prior.sourceRevision <= sourceRevision;
    let slice = performance.now();
    const yieldIfNeeded = async () => {
      await performanceSpans.wait("pipeline.yield", () => yieldToRuntime());
      assertActive();
      slice = performance.now();
    };
    // Readers retain their old snapshot. Copy only compact references, with
    // timer opportunities; source queries below visit only changed identities.
    if (incremental) for (const [key, value] of prior.rows) { rows.set(key, value); if (performance.now() - slice >= 4) await yieldIfNeeded(); }
    const read = db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM state_rows WHERE collection=? AND row_key=?");
    const archived = new Map<string, number>();
    const headers = !indexed
      ? db.query<{ collection: string; row_key: string; revision: number; present: string }, []>(`SELECT collection,row_key,-1 AS revision,row_key AS present
          FROM state_rows WHERE collection IN ('pipelines','pipelines_archive') ORDER BY collection,row_order,row_key`).iterate()
      : incremental
      ? db.query<{ collection: string; row_key: string; revision: number; present: string | null }, [number]>(`SELECT e.collection,e.row_key,e.revision,r.row_key AS present
          FROM pipeline_evidence_rows e INDEXED BY pipeline_evidence_changed LEFT JOIN state_rows r
          ON r.collection=e.collection AND r.row_key=e.row_key
          WHERE e.revision>? AND e.collection IN ('pipelines','pipelines_archive') ORDER BY e.revision,e.collection,e.row_key`).iterate(prior.sourceRevision!)
      : db.query<{ collection: string; row_key: string; revision: number; present: string | null }, []>(`SELECT r.collection,r.row_key,COALESCE(e.revision,-1) AS revision,r.row_key AS present
          FROM state_rows r LEFT JOIN pipeline_evidence_rows e ON e.collection=r.collection AND e.row_key=r.row_key
          WHERE r.collection IN ('pipelines','pipelines_archive') ORDER BY r.collection,r.row_order,r.row_key`).iterate();
    for (const header of headers) {
      assertActive();
      const key = JSON.stringify([header.collection, header.row_key]);
      if (header.present === null) rows.delete(key);
      else if (archive && header.collection === "pipelines_archive") archived.set(header.row_key, header.revision);
      else {
        const raw = performanceSpans.sync("state.sql-next", () => read.get(header.collection, header.row_key))!.value_json;
        let value: unknown;
        try { value = performanceSpans.sync("state.json", () => parseSqliteJson(raw, db), 1, Buffer.byteLength(raw)); }
        catch (error) { throw new Error(`corrupt ${header.collection} SQLite row: ${header.row_key}`, { cause: error }); }
        rows.set(key, { revision: header.revision, value: project(value, header.collection) });
      }
      if (performance.now() - slice >= 4) await yieldIfNeeded();
    }
    if (archive && archived.size) {
      // Only keys cross into the worker. A later write is covered by the
      // caller's freshness fence and remains in the next clock delta.
      const values = await archive(new Set(archived.keys()));
      assertActive();
      if (databaseFileIdentity(filename) !== openedIdentity) throw new StateSnapshotChangedError();
      for (const [id, revision] of archived) {
        rows.set(JSON.stringify(["pipelines_archive", id]), { revision, value: values.get(id)! });
        if (performance.now() - slice >= 4) await yieldIfNeeded();
      }
    }
    return { identity, rows, sourceRevision };
  } finally { rollbackQuietly(db); db.close(); }
}

/** The partial index answers format authority without decoding the stored lane. */
export function pipelineHasIntegrationMetadata(filename: string, key: string): boolean {
  if (!fs.existsSync(filename)) return false;
  return sharedStateReadonlyDatabase(filename).query(`SELECT 1 FROM state_rows INDEXED BY pipeline_integration_format
    WHERE ${PIPELINE_INTEGRATION_FORMAT} AND row_key = ? LIMIT 1`).get(key) !== null;
}

/** Read raw authoritative rows for compatibility projections, with JSON fallback before migration. */
export function readStateCollectionRows(filename: string, collection: string): unknown[] | null {
  return readStateCollectionsRows(filename, [collection]).get(collection) ?? null;
}

/** One SQL value per selected row of a collection, as of `revision`. `rows`
 * is null when the selection holds more than {@link MAX_STATE_ROW_PROJECTION}
 * rows. Project lookups retain just the distinct names in that case. */
export type StateRowProjection = {
  identity: string;
  revision: number;
  rows: ReadonlyMap<string, string | number> | null;
  overflowProjects?: ReadonlySet<string>;
};

export type StateRowProjectionRequest = {
  collection: string;
  /** An SQL expression over one `state_rows` row. A row is selected when it is
   * not NULL, and its value is retained. */
  expression: string;
  /** Restrict the selection to row keys starting with one of these prefixes. */
  prefixes?: readonly string[];
  prior?: StateRowProjection | null;
  /** Row bound; {@link MAX_STATE_ROW_PROJECTION} unless a test lowers it. */
  maxRows?: number;
};

/** Bound on the rows one projection retains. */
export const MAX_STATE_ROW_PROJECTION = 200_000;

function prefixRange(prefix: string): [string, string] { return [prefix, `${prefix}\uffff`]; }

/**
 * Carry row projections forward through the collection change log, in one
 * read snapshot. A whole pass evaluates the expression over every stored
 * row; on a long-lived installation that parses 50 MB of tasks, 65 MB of
 * lanes or 37 MB of rules, and those revisions move every few seconds. After
 * the first pass a moved revision evaluates only the rows `state_changes`
 * names between the two revisions. A projection whose log no longer reaches
 * the prior revision (an import or pruning raised `change_floor`), whose
 * revision went backwards, or that moved with no logged row is read whole,
 * as the collection read cache does. An unchanged revision returns the prior
 * projection itself; an absent collection answers null.
 */
export function readStateRowProjections(filename: string, requests: readonly StateRowProjectionRequest[]): (StateRowProjection | null)[] {
  try {
    return projectStateRows(filename, requests);
  } catch (error) {
    // A restore after BEGIN rolls the guarded transaction back at COMMIT.
    // Retry once against the replacement, discarding the entire snapshot.
    if (!(error instanceof DatabaseReplacedError)) throw error;
    return projectStateRows(filename, requests);
  }
}

function projectStateRows(filename: string, requests: readonly StateRowProjectionRequest[]): (StateRowProjection | null)[] {
  const result: (StateRowProjection | null)[] = requests.map(() => null);
  if (requests.length === 0 || !fs.existsSync(filename)) return result;
  const db = sharedStateReadonlyDatabase(filename);
  let begun = false;
  try {
    db.exec("BEGIN");
    begun = true;
    // The guarded connection may reopen on BEGIN. Its COMMIT verifies
    // this file is still current before any projections escape.
    const identity = databaseFileIdentity(filename);
    if (!identity) throw new DatabaseReplacedError("state database disappeared during projection");
    const metaOf = db.query<{ revision: number; change_floor: number }, [string]>(
      "SELECT revision, change_floor FROM state_collections WHERE collection = ?");
    requests.forEach((request, index) => {
      const meta = metaOf.get(request.collection);
      if (!meta) return;
      const held = request.prior?.identity === identity ? request.prior : null;
      const maxRows = request.maxRows ?? MAX_STATE_ROW_PROJECTION;
      if (held?.revision === meta.revision) { result[index] = held; return; }
      // The same key ranges a prefix scan uses: above the prefix, below prefix + U+FFFF.
      const ranges = request.prefixes?.flatMap(prefixRange) ?? [];
      const inRanges = request.prefixes ? `(${request.prefixes.map(() => "(row_key > ? AND row_key < ?)").join(" OR ")})` : "1";
      // One bounded statement: a row past the bound ends the read, and no
      // statement stays open across the COMMIT to pin this read snapshot. The
      // inner LIMIT -1 keeps SQLite from flattening the subquery, which would
      // evaluate the expression, and parse each stored row, twice.
      const full = (): StateRowProjection => {
        const selected = db.query<{ row_key: string; value: string | number }, SQLQueryBindings[]>(`
          SELECT row_key, value FROM (SELECT row_key, ${request.expression} AS value FROM state_rows
            WHERE collection = ? AND ${inRanges} LIMIT -1) WHERE value IS NOT NULL LIMIT ?
        `).all(request.collection, ...ranges, maxRows + 1);
        if (selected.length <= maxRows) {
          return { identity, revision: meta.revision, rows: new Map(selected.map((row) => [row.row_key, row.value])) };
        }
        // A lane can move between hot and archive in one peer commit.
        // Keep even the overflow query inside this same read transaction.
        const overflowProjects = request.expression === ROW_PROJECT_SQL
          ? new Set(db.query<{ project: string | null }, SQLQueryBindings[]>(`
              SELECT DISTINCT ${ROW_PROJECT_SQL} AS project FROM state_rows WHERE collection = ? AND ${inRanges}
            `).all(request.collection, ...ranges).flatMap(row => row.project === null ? [] : [row.project]))
          : undefined;
        return { identity, revision: meta.revision, rows: null, overflowProjects };
      };
      if (!held?.rows || held.revision > meta.revision || held.revision < meta.change_floor) { result[index] = full(); return; }
      const changed = db.query<{ row_key: string }, [string, number, number]>(`
        SELECT DISTINCT row_key FROM state_changes WHERE collection = ? AND revision > ? AND revision <= ?
      `).all(request.collection, held.revision, meta.revision).map((change) => change.row_key);
      if (changed.length === 0) { result[index] = full(); return; }
      const rows = new Map(held.rows);
      for (const key of changed) rows.delete(key);
      for (let start = 0; start < changed.length; start += CHANGE_READ_CHUNK) {
        const chunk = changed.slice(start, start + CHANGE_READ_CHUNK);
        for (const row of db.query<{ row_key: string; value: string | number | null }, SQLQueryBindings[]>(`
          SELECT row_key, ${request.expression} AS value FROM state_rows
          WHERE collection = ? AND row_key IN (${chunk.map(() => "?").join(", ")}) AND ${inRanges}
        `).all(request.collection, ...chunk, ...ranges)) if (row.value !== null) rows.set(row.row_key, row.value);
      }
      result[index] = rows.size > maxRows ? full() : { identity, revision: meta.revision, rows };
    });
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (begun) rollbackQuietly(db);
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return requests.map(() => null);
    throw error;
  }
}

// CASE, unlike AND, guarantees json_type never sees a row json_valid refused.
export const ROW_PROJECT_SQL = `CASE WHEN json_valid(value_json) THEN CASE WHEN json_type(value_json, '$.project') = 'text'
  THEN json_extract(value_json, '$.project') END END`;

/** Read several authoritative collections through one snapshot connection. */
export function readStateCollectionsRows(
  filename: string,
  collections: readonly string[],
): Map<string, unknown[] | null> {
  const result = new Map<string, unknown[] | null>(collections.map((collection) => [collection, null]));
  if (!fs.existsSync(filename) || collections.length === 0) return result;
  const db = sharedStateReadonlyDatabase(filename);
  try {
    const placeholders = collections.map(() => "?").join(", ");
    const rows = db.query<{
      collection: string;
      row_key: string | null;
      value_json: string | null;
    }, SQLQueryBindings[]>(`
      SELECT collections.collection, rows.row_key, rows.value_json
      FROM state_collections AS collections
      LEFT JOIN state_rows AS rows ON rows.collection = collections.collection
      WHERE collections.collection IN (${placeholders})
      ORDER BY collections.collection, rows.row_order, rows.row_key
    `).all(...collections as SQLQueryBindings[]);
    for (const row of rows) {
      const records = result.get(row.collection) ?? [];
      result.set(row.collection, records);
      if (row.row_key === null || row.value_json === null) continue;
      try { records.push(parseSqliteJson(row.value_json, db) as unknown); }
      catch (error) {
        throw new Error(`corrupt ${row.collection} SQLite row: ${row.row_key}`, { cause: error });
      }
    }
    return result;
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return result;
    throw error;
  }
}

/** A complete read-only snapshot, decoded one row at a time with actual
    timer opportunities. No writer lease is held across the read. */
export async function visitStateCollectionsRows(
  filename: string,
  collections: readonly string[],
  visit: (record: unknown, collection: string) => void,
  options: { signal?: AbortSignal; deadline?: number } = {},
): Promise<Map<string, number | null>> {
  const assertActive = () => {
    options.signal?.throwIfAborted();
    if (options.deadline !== undefined && performance.now() >= options.deadline) {
      throw new FileTransactionBusyError("state evidence preparation deadline exceeded");
    }
  };
  assertActive();
  const revisions = new Map<string, number | null>(collections.map(collection => [collection, null]));
  if (!fs.existsSync(filename) || !collections.length) return revisions;
  const db = connectReadonlyDatabase(filename);
  let slice = performance.now();
  let readingRows = false;
  try {
    db.exec("BEGIN");
    const placeholders = collections.map(() => "?").join(", ");
    for (const row of db.query<{ collection: string; revision: number }, SQLQueryBindings[]>(
      `SELECT collection, revision FROM state_collections WHERE collection IN (${placeholders})`,
    ).all(...collections as SQLQueryBindings[])) revisions.set(row.collection, row.revision);
    readingRows = true;
    const rows = db.query<{ collection: string; row_key: string; value_json: string }, SQLQueryBindings[]>(
      `SELECT collection, row_key, value_json FROM state_rows WHERE collection IN (${placeholders}) ORDER BY collection, row_order, row_key`,
    ).iterate(...collections as SQLQueryBindings[]);
    const iterator = rows[Symbol.iterator]();
    for (;;) {
      assertActive();
      const next = performanceSpans.sync("state.sql-next", () => iterator.next());
      if (next.done) break;
      const row = next.value;
      let value: unknown;
      try { value = performanceSpans.sync("state.json", () => parseSqliteJson(row.value_json, db), 1, Buffer.byteLength(row.value_json)); }
      catch (error) { throw new Error(`corrupt ${row.collection} SQLite row: ${row.row_key}`, { cause: error }); }
      visit(value, row.collection);
      if (performance.now() - slice >= 4) {
        await performanceSpans.wait("pipeline.yield", () => yieldToRuntime());
        assertActive();
        slice = performance.now();
      }
    }
    db.exec("COMMIT");
    return revisions;
  } catch (error) {
    if (!readingRows && /no such table/i.test(error instanceof Error ? error.message : String(error))) return revisions;
    throw error;
  } finally { db.close(); }
}

/** Authoritative revision for cache keys, or null until this collection migrates. */
export function readStateCollectionRevision(filename: string, collection: string): number | null {
  return readStateCollectionRevisions(filename, [collection]).get(collection) ?? null;
}

/** Read several collection revisions through one read-only connection. */
export function readStateCollectionRevisions(
  filename: string,
  collections: readonly string[],
): Map<string, number | null> {
  const revisions = new Map<string, number | null>(collections.map((collection) => [collection, null]));
  if (collections.length === 0 || !fs.existsSync(filename)) return revisions;
  const db = sharedStateReadonlyDatabase(filename);
  try {
    const placeholders = collections.map(() => "?").join(", ");
    const rows = db.query<{ collection: string; revision: number }, SQLQueryBindings[]>(`
      SELECT collection, revision FROM state_collections
      WHERE collection IN (${placeholders})
    `).all(...collections as SQLQueryBindings[]);
    for (const row of rows) revisions.set(row.collection, row.revision);
    return revisions;
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return revisions;
    throw error;
  }
}

/** The revision of every collection but the `ignored` ones, as one signature.
    A reader names what it never reads, so a collection added later counts.
    Revision 0 is left out: the first read of an absent collection imports it
    there, and both sides of that import show the same rows. */
export function stateRevisionsOutside(filename: string, ignored: readonly string[]): string {
  if (!fs.existsSync(filename)) return "";
  try {
    return sharedStateReadonlyDatabase(filename).query<{ collection: string; revision: number }, SQLQueryBindings[]>(`
      SELECT collection, revision FROM state_collections
      WHERE revision>0 AND collection NOT IN (${ignored.map(() => "?").join(", ")}) ORDER BY collection
    `).all(...ignored).map(row => `${row.collection}:${row.revision}`).join();
  } catch (error) {
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return "";
    throw error;
  }
}

/** Rows of one collection as one read snapshot answered them. */
export interface StateCollectionSelection {
  revision: number;
  /** The gap the collection's legacy import recorded, or null. */
  importGap: string | null;
  /** Selected rows: each prefix's rows in collection order, then the named keys. */
  rows: { key: string; valueJson: string; rowRevision: number }[];
  /** Keys under each `keysOnly` prefix, in key order, with no value read. */
  keys: string[];
}

function prefixUpperBound(prefix: string): string {
  if (!prefix) throw new Error("a state key prefix must not be empty");
  return prefix.slice(0, -1) + String.fromCharCode(prefix.charCodeAt(prefix.length - 1) + 1);
}

/**
 * Rows read in key order, put into collection order. SQLite answers a key range
 * from the primary key; asked for `row_order` it sorts the range with every
 * payload in the sorter and writes a large collection to two temporary files.
 * Sorting the numbers here moves references only. The sort is stable, so rows
 * that share a position stay in key order, as `ORDER BY row_order, row_key`.
 */
export function inRowOrder<T extends { row_order: number }>(rows: T[]): T[] {
  return rows.sort((left, right) => left.row_order - right.row_order);
}

/**
 * Selected rows of one collection in one read snapshot of the shared
 * read-only connection: every row whose key starts with one of `prefixes`,
 * every row named in `keys`, and the bare keys under each `keysOnly` prefix.
 * A reader that needs a few keyed parts of a collection reads only those
 * parts, and the revision names exactly the snapshot it read. Values stay
 * JSON text for the caller to decode. Null until the collection exists.
 */
export function readStateCollectionSelection(filename: string, collection: string, selection: {
  prefixes?: readonly string[];
  keys?: readonly string[];
  keysOnly?: readonly string[];
}): StateCollectionSelection | null {
  if (!fs.existsSync(filename)) return null;
  const db = sharedStateReadonlyDatabase(filename);
  let begun = false;
  try {
    db.exec("BEGIN");
    begun = true;
    const meta = db.query<{ revision: number }, [string]>("SELECT revision FROM state_collections WHERE collection = ?").get(collection);
    if (!meta) {
      db.exec("COMMIT");
      return null;
    }
    let importGap: string | null = null;
    try {
      importGap = db.query<{ gap: string | null }, [string]>("SELECT gap FROM state_imports WHERE collection = ?").get(collection)?.gap ?? null;
    } catch (error) {
      // A database no import ever ran in has no evidence table, and no gap.
      if (!/no such table/i.test(error instanceof Error ? error.message : String(error))) throw error;
    }
    const rows: StateCollectionSelection["rows"] = [];
    const range = db.query<{ row_key: string; value_json: string; row_revision: number; row_order: number }, [string, string, string]>(`
      SELECT row_key, value_json, row_revision, row_order FROM state_rows
      WHERE collection = ? AND row_key >= ? AND row_key < ? ORDER BY row_key
    `);
    for (const prefix of selection.prefixes ?? []) {
      for (const row of inRowOrder(range.all(collection, prefix, prefixUpperBound(prefix)))) rows.push({ key: row.row_key, valueJson: row.value_json, rowRevision: row.row_revision });
    }
    const named = [...new Set(selection.keys ?? [])];
    for (let start = 0; start < named.length; start += CHANGE_READ_CHUNK) {
      const chunk = named.slice(start, start + CHANGE_READ_CHUNK);
      for (const row of db.query<{ row_key: string; value_json: string; row_revision: number }, SQLQueryBindings[]>(`
        SELECT row_key, value_json, row_revision FROM state_rows WHERE collection = ? AND row_key IN (${chunk.map(() => "?").join(", ")})
        ORDER BY row_key
      `).all(collection, ...chunk)) rows.push({ key: row.row_key, valueJson: row.value_json, rowRevision: row.row_revision });
    }
    const keys: string[] = [];
    const keyRange = db.query<{ row_key: string }, [string, string, string]>(`
      SELECT row_key FROM state_rows WHERE collection = ? AND row_key >= ? AND row_key < ? ORDER BY row_key
    `);
    for (const prefix of selection.keysOnly ?? []) {
      for (const row of keyRange.all(collection, prefix, prefixUpperBound(prefix))) keys.push(row.row_key);
    }
    db.exec("COMMIT");
    return { revision: meta.revision, importGap, rows, keys };
  } catch (error) {
    if (begun) rollbackQuietly(db);
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

/** One bounded page of a collection's rows, as one read snapshot answered it. */
export interface StateRowsPage {
  revision: number;
  /** Selected rows in the requested order. `valueJson` is null for a keys-only
      page; `companionJson` is the companion row's text, or null when absent. */
  rows: { key: string; valueJson: string | null; companionJson?: string | null }[];
}

/**
 * One bounded page of the rows under a key prefix, ordered by key or by row
 * order, oldest or newest first, from one read snapshot of the shared
 * read-only connection: an append journal reads its newest entries without
 * reading the rest. `companion` swaps the selected key's prefix for another
 * and reads that row in the same snapshot (an entry's detail stored beside
 * it). Values stay JSON text for the caller to decode. Null until the
 * collection exists.
 */
export function readStateRowsPage(filename: string, collection: string, page: {
  prefix: string;
  by?: "key" | "order";
  descending?: boolean;
  offset?: number;
  limit: number;
  keysOnly?: boolean;
  companion?: { from: string; to: string };
}): StateRowsPage | null {
  if (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 4096) throw new Error("invalid state page limit");
  const offset = page.offset ?? 0;
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("invalid state page offset");
  if (page.companion && !page.prefix.startsWith(page.companion.from)) throw new Error("a companion prefix must cover the page prefix");
  if (!fs.existsSync(filename)) return null;
  const db = sharedStateReadonlyDatabase(filename);
  let begun = false;
  try {
    db.exec("BEGIN");
    begun = true;
    const meta = db.query<{ revision: number }, [string]>("SELECT revision FROM state_collections WHERE collection = ?").get(collection);
    if (!meta) {
      db.exec("COMMIT");
      return null;
    }
    const direction = page.descending ? "DESC" : "ASC";
    /* By row order the collection's order index answers the page from its
       end; left to itself the planner takes the key range and sorts it. */
    const order = page.by === "order" ? `r.row_order ${direction}` : `r.row_key ${direction}`;
    const rowsIndex = page.by === "order" ? "INDEXED BY state_rows_collection_order" : "";
    const value = page.keysOnly ? "NULL" : "r.value_json";
    const bounds = [collection, page.prefix, prefixUpperBound(page.prefix), page.limit, offset] as const;
    const rows: StateRowsPage["rows"] = page.companion
      ? db.query<{ row_key: string; value_json: string | null; companion_json: string | null }, [string, number, string, string, string, number, number]>(`
          SELECT r.row_key, ${value} AS value_json, c.value_json AS companion_json FROM state_rows AS r ${rowsIndex}
          LEFT JOIN state_rows AS c ON c.collection = r.collection AND c.row_key = ? || substr(r.row_key, ?)
          WHERE r.collection = ? AND r.row_key >= ? AND r.row_key < ? ORDER BY ${order} LIMIT ? OFFSET ?
        `).all(page.companion.to, page.companion.from.length + 1, ...bounds)
        .map((row) => ({ key: row.row_key, valueJson: row.value_json, companionJson: row.companion_json }))
      : db.query<{ row_key: string; value_json: string | null }, [string, string, string, number, number]>(`
          SELECT r.row_key, ${value} AS value_json FROM state_rows AS r ${rowsIndex}
          WHERE r.collection = ? AND r.row_key >= ? AND r.row_key < ? ORDER BY ${order} LIMIT ? OFFSET ?
        `).all(...bounds).map((row) => ({ key: row.row_key, valueJson: row.value_json }));
    db.exec("COMMIT");
    return { revision: meta.revision, rows };
  } catch (error) {
    if (begun) rollbackQuietly(db);
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

/**
 * A few JSON fields of every row under one key prefix, in collection order,
 * extracted by SQLite in one snapshot of the shared read-only connection: a
 * reader that needs two fields of twenty thousand rows decodes none of them.
 * `fields` are JSON paths (`$.value.cwd`); a field that is absent, or a row
 * whose JSON does not parse, reads as null. Null until the collection exists.
 */
export function readStateCollectionFields(filename: string, collection: string, prefix: string, fields: readonly string[]): {
  revision: number;
  rows: { key: string; values: (string | number | null)[] }[];
} | null {
  if (!fs.existsSync(filename) || fields.length === 0) return null;
  const db = sharedStateReadonlyDatabase(filename);
  let begun = false;
  try {
    db.exec("BEGIN");
    begun = true;
    const meta = db.query<{ revision: number }, [string]>("SELECT revision FROM state_collections WHERE collection = ?").get(collection);
    if (!meta) {
      db.exec("COMMIT");
      return null;
    }
    const columns = fields.map((_, index) => `CASE WHEN json_valid(value_json) THEN json_extract(value_json, ?${index + 4}) END AS f${index}`).join(", ");
    const rows = inRowOrder(db.query<Record<string, string | number | null> & { row_order: number }, SQLQueryBindings[]>(`
      SELECT row_key, row_order, ${columns} FROM state_rows
      WHERE collection = ?1 AND row_key >= ?2 AND row_key < ?3 ORDER BY row_key
    `).all(collection, prefix, prefixUpperBound(prefix), ...fields))
      .map((row) => ({ key: String(row.row_key), values: fields.map((_, index) => row[`f${index}`] ?? null) }));
    db.exec("COMMIT");
    return { revision: meta.revision, rows };
  } catch (error) {
    if (begun) rollbackQuietly(db);
    if (/no such table/i.test(error instanceof Error ? error.message : String(error))) return null;
    throw error;
  }
}

export function resetStateReadonlyConnectionCountForTests(): void {
  readonlyConnectionCount = 0;
}

export function stateReadonlyConnectionCountForTests(): number {
  return readonlyConnectionCount;
}

type StateReadonlyReader = { filename: string; db: Database };
const stateReadonlyReaderOwner = globalThis as typeof globalThis & { __llvStateReadonlyReader?: StateReadonlyReader };

/** Release the test process's shared reader and kept writers before removing
    its state root. */
export function resetStateReadonlyReaderForTests(): void {
  stateReadonlyReaderOwner.__llvStateReadonlyReader?.db.close();
  stateReadonlyReaderOwner.__llvStateReadonlyReader = undefined;
  closeStateWriterConnections();
}

/** Shared metadata and controller statements finish synchronously. No transaction or iterator is
 * held over a yield, so all compiled consumers can share this one connection.
 * Switching directories closes the previous handle; replacement is guarded by
 * openCurrentDatabase. Row versions remain the authority across awaits. */
/** The stored text of every row of these collections that contains one of
    the needles. SQLite does the matching; no row is decoded here. A result
    over the byte bound throws, so a caller never works from a partial read. */
export function stateRowsContaining(filename: string, collections: readonly string[], needles: readonly string[], maxBytes = 64 * 1024 * 1024): string[] {
  if (!collections.length || !needles.length || !fs.existsSync(filename)) return [];
  const rows: string[] = [];
  let bytes = 0;
  for (const row of sharedStateReadonlyDatabase(filename).query<{ value_json: string }, SQLQueryBindings[]>(
    `SELECT value_json FROM state_rows WHERE collection IN (${collections.map(() => "?").join(", ")})
      AND (${needles.map(() => "instr(value_json, ?) > 0").join(" OR ")})`,
  ).iterate(...collections, ...needles)) {
    bytes += row.value_json.length;
    if (bytes > maxBytes) throw new Error("state rows matching the search exceed the read bound");
    rows.push(row.value_json);
  }
  return rows;
}

export function sharedStateReadonlyDatabase(filename: string): Database {
  const current = stateReadonlyReaderOwner.__llvStateReadonlyReader;
  if (current?.filename === filename) return current.db;
  current?.db.close();
  stateReadonlyReaderOwner.__llvStateReadonlyReader = undefined;
  const db = connectReadonlyDatabase(filename);
  stateReadonlyReaderOwner.__llvStateReadonlyReader = { filename, db };
  return db;
}

/** One resumable upgrade slice. A rollback may have replaced the triggers
 * and version between slices. Never publish against another release's schema. */
export async function advancePipelineControllerUpgrade(filename: string): Promise<boolean> {
  const operation = "pipelines.controller-backfill";
  const pending = await waitForStateLock(operation, () => stateLockAttempt(operation, () => {
    const db = sharedStateReadonlyDatabase(filename);
    return db.query("SELECT 1 FROM sqlite_master WHERE name='pipeline_controller_backfill'").get()
      && db.query("SELECT 1 FROM pipeline_controller_backfill WHERE id=1").get();
  }));
  if (!pending) return false;
  // Only derived rows and their cursor change together here. A power loss
  // can replay a batch, so avoid a blocking disk sync on every slice.
  return waitForStateLock(`state.transaction.${operation}`, () => withStateWriter(filename, db =>
    withProcessDurability(db, () => withImmediateTransaction(db, "controller upgrade is busy", () => {
      assertStateStartupMutation(path.dirname(filename), operation);
      assertSqliteInitializationAuthority(filename);
      if (!pipelineControllerIndexCurrent(db)) return false;
      const more = backfillControllerBatch(db);
      assertSqliteInitializationAuthority(filename);
      return more;
    }, operation))), { subject: operation });
}

/** The runtime host can wake a report without loading or initializing the
 * pipeline registry. A session outside a reported lane takes no writer lock. */
export async function wakePipelineReport(filename: string, conversation: string): Promise<void> {
  const waiting = await waitForStateLock("pipelines.controller-schedule", () => stateLockAttempt("pipelines.controller-schedule",
    () => sharedStateReadonlyDatabase(filename).query("SELECT 1 FROM pipeline_report_wait WHERE conversation=? LIMIT 1").get(conversation)),
  { waitMs: 0 });
  if (!waiting) return;
  await stateTransactionAsync(filename, "pipelines.controller-schedule", db => {
    db.query("UPDATE pipeline_report_wait SET due_at=-1 WHERE conversation=?").run(conversation);
  });
}

export type OverdueTaskCursor = readonly [priority: number, dueAt: number, rowKey: string];
type OverdueTaskRow = { row_key: string; priority: number; eligible_at: number; advance: number | null };

/** Seek each eligible hold partition, then merge bounded pages in due-date
 * order. Future holds and foreign machines are excluded by index prefixes;
 * the fixed head retains daily repeats, discovery excludes known dates, and
 * the sweep excludes recent deliveries before its page limit. */
export const OVERDUE_TASK_KEYS_SQL = `
  WITH RECURSIVE owners AS (
    SELECT DISTINCT p.value AS project, m.value AS machine, q.value AS priority
    FROM json_each(?1) p, json_each(?2) m, json_each('[0,1,2]') q
  ), scopes(project, machine, priority, held_until) AS (
    SELECT project, machine, priority, -9007199254740991 FROM owners
    UNION ALL
    SELECT project, machine, priority, (
      SELECT coalesce(task_hold_ms, 0) FROM state_rows INDEXED BY state_rows_task_due
      WHERE collection='tasks' AND json_valid(value_json)
          AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
          AND json_extract(value_json,'$.status') <> 'done'
          AND json_extract(value_json,'$.project')=scopes.project
          AND coalesce(json_extract(value_json,'$.machine'),'')=scopes.machine
          AND CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END=scopes.priority
        AND coalesce(task_hold_ms, 0)>scopes.held_until AND coalesce(task_hold_ms, 0)<=?3
      ORDER BY coalesce(task_hold_ms, 0) LIMIT 1
    ) FROM scopes WHERE held_until IS NOT NULL
  ), pages AS MATERIALIZED (
    SELECT priority, (
      SELECT json_group_array(json_object('key', row_key, 'due', due)) FROM (
        SELECT row_key, task_due_ms AS due
        FROM state_rows INDEXED BY state_rows_task_due
        WHERE collection='tasks' AND json_valid(value_json)
          AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
          AND json_extract(value_json,'$.status') <> 'done'
          AND json_extract(value_json,'$.project')=scopes.project
          AND coalesce(json_extract(value_json,'$.machine'),'')=scopes.machine
          AND CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END=scopes.priority
          AND coalesce(task_hold_ms, 0)=scopes.held_until
          AND task_due_ms <= ?3
        ORDER BY task_due_ms, row_key LIMIT 25
      )
    ) AS repeat_rows, (
      SELECT json_group_array(json_object('key', row_key, 'due', due)) FROM (
        SELECT row_key, task_due_ms AS due
        FROM state_rows INDEXED BY state_rows_task_due
        WHERE collection='tasks' AND json_valid(value_json)
          AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
          AND json_extract(value_json,'$.status') <> 'done'
          AND json_extract(value_json,'$.project')=scopes.project
          AND coalesce(json_extract(value_json,'$.machine'),'')=scopes.machine
          AND CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END=scopes.priority
          AND coalesce(task_hold_ms, 0)=scopes.held_until
          AND task_due_ms <= ?3
          AND row_key || ':' || CAST(task_due_ms AS INTEGER) NOT IN (SELECT value FROM json_each(?7))
        ORDER BY task_due_ms, row_key LIMIT 51
      )
    ) AS head_rows, (
      SELECT json_group_array(json_object('key', row_key, 'due', due)) FROM (
        SELECT row_key, task_due_ms AS due
        FROM state_rows INDEXED BY state_rows_task_due
        WHERE collection='tasks' AND json_valid(value_json)
          AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
          AND json_extract(value_json,'$.status') <> 'done'
          AND json_extract(value_json,'$.project')=scopes.project
          AND coalesce(json_extract(value_json,'$.machine'),'')=scopes.machine
          AND CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END=scopes.priority
          AND coalesce(task_hold_ms, 0)=scopes.held_until
          AND task_due_ms <= ?3
          AND scopes.priority=json_extract(?6,'$[0]') AND task_due_ms=json_extract(?6,'$[1]') AND row_key>json_extract(?6,'$[2]')
          AND row_key || ':' || CAST(task_due_ms AS INTEGER) NOT IN (SELECT value FROM json_each(?4))
        ORDER BY task_due_ms, row_key LIMIT 51
      )
    ) AS same_rows, (
      SELECT json_group_array(json_object('key', row_key, 'due', due)) FROM (
        SELECT row_key, task_due_ms AS due
        FROM state_rows INDEXED BY state_rows_task_due
        WHERE collection='tasks' AND json_valid(value_json)
          AND json_type(value_json,'$.dueAt')='text' AND json_type(value_json,'$.status')='text'
          AND json_extract(value_json,'$.status') <> 'done'
          AND json_extract(value_json,'$.project')=scopes.project
          AND coalesce(json_extract(value_json,'$.machine'),'')=scopes.machine
          AND CASE json_extract(value_json,'$.priority') WHEN 'high' THEN 0 WHEN 'low' THEN 2 ELSE 1 END=scopes.priority
          AND coalesce(task_hold_ms, 0)=scopes.held_until
          AND task_due_ms <= ?3
          AND scopes.priority >= coalesce(json_extract(?6,'$[0]'), -1) AND task_due_ms>CASE WHEN scopes.priority=json_extract(?6,'$[0]') THEN json_extract(?6,'$[1]') ELSE -9007199254740991 END
          AND row_key || ':' || CAST(task_due_ms AS INTEGER) NOT IN (SELECT value FROM json_each(?4))
        ORDER BY task_due_ms, row_key LIMIT 51
      )
    ) AS later_rows FROM scopes WHERE held_until IS NOT NULL
  ), expanded AS MATERIALIZED (
    SELECT priority, CASE WHEN batch.key < 2 THEN batch.key ELSE 2 END AS pass,
      json_extract(item.value,'$.key') AS row_key, json_extract(item.value,'$.due') AS due
    FROM pages, json_each(json_array(repeat_rows, head_rows, same_rows, later_rows)) batch, json_each(batch.value) item
  ), head AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=0 ORDER BY priority, due, row_key LIMIT 25
  ), discovery AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=1 ORDER BY priority, due, row_key LIMIT 25
  ), sweep AS MATERIALIZED (
    SELECT row_key, priority, due FROM expanded WHERE pass=2 ORDER BY priority, due, row_key LIMIT 51
  ), combined AS (
    SELECT * FROM head UNION SELECT * FROM discovery UNION SELECT * FROM sweep
  )
  SELECT row_key, priority, due AS eligible_at,
    row_key=(SELECT row_key FROM sweep ORDER BY priority, due, row_key LIMIT 1) AS advance
  FROM combined ORDER BY priority, due, row_key LIMIT ?5
`;

export class SqliteStateCollection<T> {
  private readonly readDb: Database;
  private localCache: CollectionCache<T> | null = null;
  private cacheSlot?: ReadCacheSlot<CollectionCache<T>>;
  private cacheIdentity: string | null = null;
  private cacheAuthority: unknown;
  private get cache(): CollectionCache<T> | null { return this.cacheSlot ? this.cacheSlot.value : this.localCache; }

  private refreshReadCache(): CollectionReadContext {
    const identity = databaseFileIdentity(this.filename);
    const authority = this.options.decodeAuthority?.();
    if (identity !== this.cacheIdentity || authority !== this.cacheAuthority) {
      this.localCache = null;
      this.revisionCache = null;
      this.cacheIdentity = identity;
      this.cacheAuthority = authority;
    }
    const key = this.options.readCacheKey ? JSON.stringify([path.resolve(this.filename), identity,
      this.options.collection, this.options.schemaVersion, this.options.compatibleSchemaVersions ?? [], this.options.readCacheKey, authority,
      this.options.deferTextLongerThan ?? null]) : undefined;
    if (key) this.cacheSlot = collectionReadCache(key, this.options.collection === "pipelines_archive");
    return { identity, authority, key };
  }

  private assertReadContext(context: CollectionReadContext): void {
    if (databaseFileIdentity(this.filename) !== context.identity || this.options.decodeAuthority?.() !== context.authority) {
      throw new StateSnapshotChangedError();
    }
  }

  /** Publish only after a successful read, under the context that decoded it.
      Reacquire its verified key in case other readers evicted the slot. */
  private publishCache(value: CollectionCache<T>, context: CollectionReadContext): readonly T[] {
    this.assertReadContext(context);
    if (context.key) {
      this.cacheSlot = collectionReadCache(context.key, this.options.collection === "pipelines_archive");
      let bytes = 0;
      for (const row of value.records.values()) bytes += row.sourceBytes;
      rememberCollectionReadCache(this.cacheSlot, value, bytes);
    } else this.localCache = value;
    this.revisionCache = null;
    return value.ordered;
  }

  private commitReadCache(value: CollectionCache<T>, context: CollectionReadContext): readonly T[] {
    this.readDb.exec("COMMIT");
    return this.publishCache(value, context);
  }
  private revisionCache: { signature: string; revision: number } | null = null;
  private readonly textSources = new Map<string, { version: TextVersion; value: T; bytes: number }>();
  private textSourceBytes = 0;
  private readonly textSourceTelemetry = cacheCounter(this, "deferred-text-rows", "state/sqliteStateStore", "source-utf16");
  private readonly controllerCacheIdentity = crypto.randomUUID();

  constructor(readonly filename: string, private readonly options: SqliteStateCollectionOptions<T>) {
    const readOnly = options.readOnlyOpen || !mayRunStateStartupMutation(path.dirname(filename));
    this.readDb = readOnly ? connectReadonlyDatabase(filename) : openDatabase(filename);
    try {
      const meta = this.collectionMeta();
      if (!meta) throw new Error(`SQLite state collection is not initialized: ${options.collection}`);
      if (!acceptsCollectionSchema(meta.schema_version, options)) {
        throw new Error(`unsupported ${options.collection} SQLite schema: ${meta.schema_version}`);
      }
    } catch (error) {
      this.readDb.close();
      throw error;
    }
  }

  revision(): number {
    this.refreshReadCache();
    const signature = stateDatabaseSignature(this.filename);
    if (this.revisionCache?.signature === signature) return this.revisionCache.revision;
    const revision = this.collectionMeta()?.revision ?? 0;
    const after = stateDatabaseSignature(this.filename);
    if (after === signature) this.revisionCache = { signature: after, revision };
    return revision;
  }

  signature(): string {
    return `${this.filename}:${this.options.collection}:${this.revision()}`;
  }

  snapshot(): T[] {
    const records = this.loadReadonly();
    // A whole-collection copy is synchronous work on the caller's thread: name it.
    return performanceSpans.sync("state.copy", () => records.map((record) => this.options.clone(record)), records.length);
  }

  async snapshotAsync(): Promise<T[]> {
    return mapCooperatively(await this.loadReadonlyAsync(), record => this.options.clone(record), { batchSize: 4, timeBudgetMs: 16 });
  }

  /** The archive has a trigger-maintained index of changed keys, including
      tombstones. It survives pruning of the collection journal and observes
      writers that leave the collection revision alone. */
  private readVersion(): ReadVersion {
    const meta = this.collectionMeta();
    if (!meta) throw new Error(`SQLite state collection disappeared: ${this.options.collection}`);
    if (!acceptsCollectionSchema(meta.schema_version, this.options)) {
      throw new Error(`unsupported ${this.options.collection} SQLite schema: ${meta.schema_version}`);
    }
    if (this.options.collection !== "pipelines_archive") return meta;
    const schema = this.readDb.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
    if (!evidenceIndexReadyAt(this.readDb, `${this.filename}:${this.cacheIdentity}:${schema}`)) return meta;
    const clock = this.readDb.query<{ revision: number }, []>("SELECT revision FROM pipeline_evidence_clock WHERE id=1").get()!;
    return { ...meta, archiveSchema: schema, archiveClock: clock.revision };
  }

  private reusableCache(version: ReadVersion): CollectionCache<T> | null {
    const cache = this.cache;
    return cache && this.canResume(cache, version) ? cache : null;
  }

  private canResume(cache: ReadVersion, version: ReadVersion): boolean {
    if (cache.schema_version !== version.schema_version || cache.revision > version.revision
      || cache.archiveSchema !== version.archiveSchema) return false;
    if (version.archiveClock !== undefined) {
      return cache.archiveClock !== undefined && cache.archiveClock <= version.archiveClock;
    }
    return cache.revision >= version.change_floor;
  }

  /** A separate reader can project payloads off process. Only this connection
   * decides which keys changed and whether the result may still be published. */
  projectionSnapshot(start?: ReadVersion) {
    const context = this.refreshReadCache();
    const version = this.checkedVersion(start);
    return {
      identity: context.identity, authority: context.authority, version,
      changes: (prior: ReadVersion) => this.canResume(prior, version) ? this.changedKeys(prior, version) : null,
      assertCurrent: () => { this.checkedVersion(version); this.assertReadContext(context); },
    };
  }

  private archiveChanges(after: number, through: number, limit: number, key = "") {
    return this.readDb.query<{ revision: number; row_key: string }, [number, number, string, number, number]>(`
      SELECT revision, row_key FROM pipeline_evidence_rows INDEXED BY pipeline_evidence_changed
      WHERE collection='pipelines_archive' AND revision >= ? AND (revision > ? OR row_key > ?)
        AND revision <= ? ORDER BY revision, collection, row_key LIMIT ?
    `).all(key ? after : after + 1, after, key, through, limit);
  }

  /** Select keys before fetching payloads. A missing journal revision cannot
      certify a delta, even when a later revision still has entries. */
  private async changedKeys(cache: ReadVersion, version: ReadVersion): Promise<Set<string> | null> {
    const keys = new Set<string>();
    const limit = 256;
    if (version.archiveClock !== undefined && cache.archiveClock !== undefined) {
      let revision = cache.archiveClock, key = "";
      for (;;) {
        const rows = this.archiveChanges(revision, version.archiveClock, limit, key);
        for (const row of rows) {
          keys.add(row.row_key);
          revision = row.revision;
          key = row.row_key;
        }
        if (rows.length < limit) return keys;
        await yieldToRuntime();
      }
    }
    let revision = cache.revision, key = "";
    for (;;) {
      const page = this.changesAfter(revision, key, limit, false);
      if (page.revision !== version.revision) throw new StateSnapshotChangedError();
      for (const entry of page.entries) {
        if (entry.revision > revision + 1) return null;
        keys.add(entry.key);
        revision = entry.revision;
        key = entry.key;
      }
      if (page.entries.length < limit) return revision === version.revision ? keys : null;
      await yieldToRuntime();
    }
  }

  /** The index keeps only the last change per key. A second write between
      reading the clock and looking up the changed keys could otherwise move
      a key past the upper bound and hide both writes. */
  private checkedVersion(start?: ReadVersion): ReadVersion {
    const archive = this.options.collection === "pipelines_archive";
    if (archive) this.readDb.exec("BEGIN");
    try {
      const current = this.readVersion();
      if (start) {
        if (current.revision !== start.revision || current.schema_version !== start.schema_version
          || current.archiveSchema !== start.archiveSchema) throw new StateSnapshotChangedError();
        // Active lanes share the clock. Only archive writes invalidate this read.
        if (start.archiveClock !== undefined && current.archiveClock !== undefined && current.archiveClock !== start.archiveClock
          && (current.archiveClock < start.archiveClock || this.archiveChanges(start.archiveClock, current.archiveClock, 1).length)) {
          throw new StateSnapshotChangedError();
        }
      }
      if (archive) this.readDb.exec("COMMIT");
      return current;
    } catch (error) {
      if (archive) rollbackQuietly(this.readDb);
      throw error;
    }
  }

  /** No read transaction spans a yield. Recheck the database, decoder and
      stored revision before publishing any part of the prepared snapshot. */
  async loadReadonlyAsync(): Promise<readonly T[]> {
    const context = this.refreshReadCache();
    const version = this.checkedVersion();
    const cache = this.reusableCache(version);
    if (cache?.revision === version.revision && cache.archiveClock === version.archiveClock) {
      this.assertReadContext(context);
      return cache.ordered;
    }
    const keys = cache ? await this.changedKeys(cache, version) : null;
    let next: CollectionCache<T>;
    if (keys && cache) {
      if (!keys.size) {
        // The evidence clock also moves for active lanes.
        next = { ...cache, ...version };
      } else {
        this.options.onIncrementalReadSnapshot?.(version.revision);
        const records = new Map(cache.records);
        await forEachCooperatively([...keys], key => {
          const row = withViewerOperation("pipelines.controller-read", () => this.readDb.query<CollectionRow, [string, string]>(`
            SELECT row_key, value_json, row_order, row_revision, controller_active
            FROM state_rows WHERE collection = ? AND row_key = ?
          `).get(this.options.collection, key));
          const value = row && withViewerOperation("pipelines.controller-decode", () => this.decodeRow(row.value_json));
          if (!row || value === null) records.delete(key);
          else records.set(key, this.cachedRecord(row, value, version.archiveClock));
        }, { batchSize: 4, timeBudgetMs: 16 });
        next = this.createCache(version, records);
      }
    } else {
      const records = new Map<string, CachedRecord<T>>();
      let key: string | null = null;
      for (;;) {
        // The primary key bounds each page even when every row has the same
        // display order. createCache restores that order after decoding.
        const rows: CollectionRow[] = withViewerOperation("pipelines.controller-read", () => this.readDb.query<CollectionRow, [string, string]>(`
          SELECT row_key, value_json, row_order, row_revision, controller_active FROM state_rows
          WHERE collection = ? AND row_key ${key === null ? ">=" : ">"} ? ORDER BY row_key LIMIT 16
        `).all(this.options.collection, key ?? ""));
        await forEachCooperatively(rows, row => {
          const value = withViewerOperation("pipelines.controller-decode", () => this.decodeRow(row.value_json));
          if (value !== null) records.set(row.row_key, this.cachedRecord(row, value, version.archiveClock));
          key = row.row_key;
        }, { batchSize: 4, timeBudgetMs: 16 });
        if (rows.length < 16) break;
        await yieldToRuntime();
      }
      next = this.createCache(version, records);
    }
    this.checkedVersion(version);
    return this.publishCache(next, context);
  }

  /** The indexed maximum records this pass's provisioning boundary without
      reading payloads or constructing a collection census. */
  pipelineControllerRowOrder(): number {
    if (this.options.collection !== "pipelines") throw new Error("pipeline selection requires the pipeline collection");
    return sharedStateReadonlyDatabase(this.filename).query<{ last: number }, []>(
      "SELECT COALESCE(MAX(row_order), -1) AS last FROM state_rows WHERE collection = 'pipelines'",
    ).get()!.last;
  }

  pipelineControllerVersion(key: string): string {
    const row = sharedStateReadonlyDatabase(this.filename).query<{ row_revision: number; generation: number | null }, [string]>(`
      SELECT r.row_revision,w.generation FROM state_rows r LEFT JOIN pipeline_tick_work w ON w.row_key=r.row_key
      WHERE r.collection='pipelines' AND r.row_key=?`).get(key);
    return `${databaseFileIdentity(this.filename)}:${row?.row_revision ?? "missing"}:${row?.generation ?? "missing"}`;
  }

  private pendingCpuStageRevision(db: Database, key: string, stage: string, attempt: number): string | null {
    const row = db.query<{ row_revision: number; generation: number }, [string, string, string, number]>(`
      SELECT r.row_revision,t.generation FROM pipeline_controller_work w
      JOIN state_rows r ON r.collection='pipelines' AND r.row_key=w.row_key
      JOIN pipeline_tick_work t ON t.row_key=w.row_key
      WHERE w.kind='pending-stage' AND w.row_key=? AND json_extract(r.value_json, '$.cursor.stageId')=?
      AND (SELECT n FROM pipeline_attempt_refs WHERE row_key=w.row_key AND stageId=? AND historical=0
        ORDER BY position DESC LIMIT 1)=?`).get(key, stage, stage, attempt);
    // The scheduling generation also changes for raw writers that leave the
    // row revision intact. Include both in the evidence bound to a probe.
    return row ? `${databaseFileIdentity(this.filename)}:${row.row_revision}:${row.generation}` : null;
  }

  pipelinePendingCpuStageRevision(key: string, stage: string, attempt: number): string | null {
    return this.pendingCpuStageRevision(sharedStateReadonlyDatabase(this.filename), key, stage, attempt);
  }

  async wakePipelineCpuStage(key: string, stage: string, attempt: number, revision: string, expiresAt: number): Promise<string | null> {
    return stateTransactionAsync(this.filename, "pipelines.controller-cpu-wake", db => {
      if (Date.now() > expiresAt || this.pendingCpuStageRevision(db, key, stage, attempt) !== revision) return null;
      // Acknowledge-on-generation protects this wake from a pass already in
      // flight. Return the exact generation we advanced for the same stage.
      db.exec("UPDATE pipeline_tick_clock SET revision=revision+1 WHERE id=1");
      db.query(`UPDATE pipeline_tick_work SET dirty=1,due_at=0,
        generation=(SELECT revision FROM pipeline_tick_clock WHERE id=1) WHERE row_key=?`).run(key);
      return this.pendingCpuStageRevision(db, key, stage, attempt);
    });
  }

  pipelineControllerCandidate(key: string): T | null {
    const row = sharedStateReadonlyDatabase(this.filename).query<{ row_revision: number }, [string, string]>(
      "SELECT row_revision FROM state_rows WHERE collection=? AND row_key=?").get(this.options.collection, key);
    return row ? this.controllerRow(key, row.row_revision) : null;
  }

  /** Header-only fair page for the independent terminal-turn observer. */
  pipelineRecoveryWindow(after: { row_order: number; row_key: string }, limit: number): Array<{ row_order: number; row_key: string }> {
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new Error("invalid recovery lane budget");
    const db = sharedStateReadonlyDatabase(this.filename);
    const page = (order: number, key: string, count: number) => db.query<{ row_order: number; row_key: string }, [number, number, string, number]>(`
      SELECT row_order,row_key FROM pipeline_controller_work WHERE kind='running'
      AND row_order>=? AND (row_order>? OR row_key>?) ORDER BY row_order,row_key LIMIT ?`).all(order, order, key, count);
    const rows = page(after.row_order, after.row_key, limit);
    if (!rows.length) return page(-1, "", limit);
    return rows;
  }

  pipelineReportDue(now: number): boolean {
    return !!sharedStateReadonlyDatabase(this.filename).query("SELECT 1 FROM pipeline_report_wait WHERE due_at<=? LIMIT 1").get(now);
  }

  pipelineTickWork(now: number, excluded: readonly string[], limit = 4, preferred: readonly string[] = []): PipelineTickWork[] {
    return selectPipelineTickWork(sharedStateReadonlyDatabase(this.filename), now, excluded, limit, preferred);
  }

  pipelineHandoffWaits(prefix: string, excluded: readonly string[], limit: number) {
    return selectPipelineHandoffWaits(sharedStateReadonlyDatabase(this.filename), prefix, excluded, limit);
  }

  dueExcludedProvisioning(now: number, excluded: readonly string[]): PipelineTickWork | null {
    if (!excluded.length) return null;
    return sharedStateReadonlyDatabase(this.filename).query<PipelineTickWork, [number, string]>(`
      SELECT w.* FROM pipeline_provision_slot s
      JOIN pipeline_tick_work w USING(row_key)
      WHERE s.due_at<=? AND s.row_key IN (SELECT value FROM json_each(?))
      ORDER BY s.due_at,s.row_key LIMIT 1
    `).get(now, JSON.stringify(excluded));
  }

  async acknowledgeExcludedProvisioning(work: PipelineTickWork, retryAt: number): Promise<void> {
    await stateTransactionAsync(this.filename, "pipelines.controller-schedule", db => {
      db.query(`UPDATE pipeline_provision_slot SET due_at=MAX(due_at,?)
        WHERE row_key=? AND EXISTS (SELECT 1 FROM pipeline_tick_work WHERE row_key=? AND generation=?)`)
        .run(retryAt, work.row_key, work.row_key, work.generation);
    });
  }

  provisioningCacheOwnerKeys(identity: string): string[] {
    return sharedStateReadonlyDatabase(this.filename).query<{ row_key: string }, [string]>(`
      SELECT row_key FROM pipeline_provision_slot WHERE cache_identity=? ORDER BY row_key LIMIT 2
    `).all(identity).map(row => row.row_key);
  }

  pipelineAttemptWindow(key: string, after: number, limit: number): PipelineAttemptReference[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 16) throw new Error("invalid controller attempt budget");
    const tail = sharedStateReadonlyDatabase(this.filename).query<PipelineAttemptReference, [string, number, number]>(`SELECT * FROM pipeline_attempt_refs
      WHERE row_key=? AND position>? ORDER BY position LIMIT ?`).all(key, after, limit);
    if (tail.length < limit) tail.push(...sharedStateReadonlyDatabase(this.filename).query<PipelineAttemptReference, [string, number, number]>(`SELECT * FROM pipeline_attempt_refs
      WHERE row_key=? AND position<=? ORDER BY position LIMIT ?`).all(key, after, limit-tail.length));
    return tail;
  }

  pipelineAttemptCount(key: string): number {
    return sharedStateReadonlyDatabase(this.filename).query<{ total: number }, [string]>(
      "SELECT COUNT(*) AS total FROM pipeline_attempt_refs WHERE row_key=?").get(key)!.total;
  }

  pipelineOtherTerminalHosts(key: string, selected: readonly number[]): boolean {
    return Boolean(sharedStateReadonlyDatabase(this.filename).query(`SELECT 1 FROM pipeline_attempt_refs WHERE row_key=? AND terminal=1 AND firstHost=1
      AND position NOT IN (SELECT value FROM json_each(?)) LIMIT 1`).get(key,JSON.stringify(selected)));
  }

  pipelineCurrentReferences(key: string, stage: string): PipelineAttemptReference[] {
    return sharedStateReadonlyDatabase(this.filename).query<PipelineAttemptReference, [string, string]>(`SELECT * FROM pipeline_attempt_refs
      WHERE row_key=? AND stageId=? AND historical=0 ORDER BY position DESC LIMIT 1`).all(key,stage);
  }

  pipelineLaunchOwner(launchId: string): string | null {
    const rows = sharedStateReadonlyDatabase(this.filename).query<{ row_key: string }, [string]>(
      "SELECT row_key FROM pipeline_owner_refs WHERE kind IN ('launchId','archive:launchId') AND identity=? LIMIT 2",
    ).all(launchId);
    return rows.length === 1 ? rows[0]!.row_key : null;
  }

  pipelineOwnerExists(identities: readonly [string, string][], live: boolean): boolean {
    return identities.some(([kind, identity]) => {
      const source = live ? kind === "srcConversationId" ? "conversationId" : kind === "srcPath" ? "agentPath" : null : null;
      // Source publication (2) retains custody. A released operational attempt
      // (-1) ends an idle creator's obligation to stay beside its successor.
      const released = source ? `AND live=CASE WHEN EXISTS (SELECT 1 FROM pipeline_owner_refs
        WHERE kind=? AND identity=? AND live=-1) THEN 2 ELSE 1 END` : "";
      return Boolean(sharedStateReadonlyDatabase(this.filename).query(`SELECT 1 FROM pipeline_owner_refs
        WHERE kind=? AND identity=? ${live ? "AND live>0" : ""} ${released} LIMIT 1`)
        .get(kind, identity, ...(source ? [source, identity] : [])));
    });
  }

  pipelineTickReady(now: number, excluded: readonly string[]): boolean {
    return Boolean(sharedStateReadonlyDatabase(this.filename).query(`SELECT 1 FROM pipeline_tick_work
      WHERE (dirty=1 OR due_at<=?) AND row_key NOT IN (SELECT value FROM json_each(?)) LIMIT 1`)
      .get(now, JSON.stringify(excluded)));
  }

  pipelineControlOwnership(key: string): string | null {
    return sharedStateReadonlyDatabase(this.filename).query<{ binding_json: string }, [string]>(
      "SELECT binding_json FROM pipeline_control_ownership WHERE control_key=?",
    ).get(key)?.binding_json ?? null;
  }

  async claimPipelineControlOwnership(key: string, binding: string, ownerKey = key, replaces?: string,
    settledKey?: string): Promise<{ acquired: boolean; binding: string }> {
    return stateTransactionAsync(this.filename, "pipelines.control-ownership", db => {
      const read = db.query<{ binding_json: string }, [string]>(
        "SELECT binding_json FROM pipeline_control_ownership WHERE control_key=?",
      );
      const previous = read.get(key);
      if (previous && (previous.binding_json !== replaces || settledKey && read.get(settledKey))) {
        return { acquired: false, binding: previous.binding_json };
      }
      const insert = db.query("INSERT OR IGNORE INTO pipeline_control_ownership VALUES(?,?)");
      const { changes } = insert.run(ownerKey, binding);
      const owner = read.get(ownerKey);
      if (!owner) throw new Error("pipeline control ownership was not recorded");
      if (previous) db.query("UPDATE pipeline_control_ownership SET binding_json=? WHERE control_key=?").run(owner.binding_json, key);
      else if (ownerKey !== key) insert.run(key, owner.binding_json);
      return { acquired: changes === 1, binding: owner.binding_json };
    });
  }

  async consumePipelineControlOwnership(key: string, binding: string): Promise<boolean> {
    return stateTransactionAsync(this.filename, "pipelines.control-ownership", db =>
      db.query("DELETE FROM pipeline_control_ownership WHERE control_key=? AND binding_json=?").run(key, binding).changes === 1);
  }

  async settlePipelineControlOwnership(key: string, binding: string, markerKey: string, marker: string): Promise<boolean> {
    return stateTransactionAsync(this.filename, "pipelines.control-ownership", db => {
      const owned = db.query("SELECT 1 FROM pipeline_control_ownership WHERE control_key=? AND binding_json=?").get(key, binding);
      if (!owned) return false;
      db.query("INSERT OR IGNORE INTO pipeline_control_ownership VALUES(?,?)").run(markerKey, marker);
      return true;
    });
  }

  async recordPipelineTickSelection(work: PipelineTickWork, now: number): Promise<void> {
    // A priority pick was taken outside the walks; their positions stand.
    if (work.priority === "report") {
      // Rotate before lane I/O, even on timeout. A newer signal wins over
      // an older selection. Known background waits use a slower backstop.
      // A turn end or cleared ledger immediately restores priority.
      await stateTransactionAsync(this.filename, "pipelines.controller-schedule", db => {
        db.query(`UPDATE pipeline_report_wait SET due_at=? + CASE WHEN blocked=1 THEN 25000 ELSE 2000 END WHERE row_key=? AND due_at=?
          AND EXISTS (SELECT 1 FROM pipeline_tick_work WHERE row_key=? AND generation=?)`)
          .run(now, work.row_key, work.reportDue!, work.row_key, work.generation);
      });
    }
    if (work.priority) return;
    await stateTransactionAsync(this.filename, "pipelines.controller-schedule", db => {
      db.query("UPDATE pipeline_tick_cursor SET row_order=?,row_key=? WHERE id=1").run(work.row_order, work.row_key);
      if (work.dirty === 1 || work.due_at <= now) {
        db.query("UPDATE pipeline_tick_priority_cursor SET due_at=?,row_order=?,row_key=? WHERE kind=?")
          .run(work.due_at, work.row_order, work.row_key, work.dirty === 1 ? "dirty" : "due");
      }
    });
  }

  async acknowledgePipelineTick(work: PipelineTickWork, cursor: number, dueAt: number, parked = false): Promise<void> {
    await stateTransactionAsync(this.filename, "pipelines.controller-schedule", db => {
      db.query("UPDATE pipeline_tick_work SET attempt_cursor=? WHERE row_key=?").run(cursor, work.row_key);
      db.query("UPDATE pipeline_tick_work SET dirty=0,due_at=?,parked=? WHERE row_key=? AND generation=?")
        .run(dueAt, Number(parked), work.row_key, work.generation);
      db.query(`DELETE FROM pipeline_tick_work WHERE row_key=? AND generation=? AND NOT EXISTS
        (SELECT 1 FROM state_rows WHERE collection='pipelines' AND row_key=? AND controller_active=1)
        AND NOT EXISTS (SELECT 1 FROM pipeline_controller_work WHERE row_key=?)
        AND NOT EXISTS (SELECT 1 FROM worker_active WHERE owner='lane:' || ?)`)
        .run(work.row_key, work.generation, work.row_key, work.row_key, work.row_key);
    });
  }

  async deferPipelineTick(work: PipelineTickWork): Promise<void> {
    await stateTransactionAsync(this.filename, "pipelines.controller-schedule", db => {
      db.query("UPDATE pipeline_tick_work SET dirty=1,due_at=0 WHERE row_key=? AND generation=?")
        .run(work.row_key, work.generation);
    });
  }

  /** Shared with selectors and detached reconciliation, keyed by the SQLite
      row revision, file identity and decoder authority. Pipeline LRU: 64 rows;
      other collections: 512 rows. Each slot retains at most 16 MiB. */
  private controllerRow(key: string, revision: number, db = sharedStateReadonlyDatabase(this.filename), identity = databaseFileIdentity(this.filename), authority = this.options.decodeAuthority?.(), evidence?: number): T | null {
    const cacheKey = JSON.stringify([this.filename, this.options.collection, "controller-v1", this.options.readCacheKey ?? this.controllerCacheIdentity,
      identity, authority]);
    const slot = collectionReadCache<Map<string, { revision: number; evidence?: number; value: T | null; bytes: number }>>(cacheKey);
    const cache = slot.value ?? new Map<string, { revision: number; evidence?: number; value: T | null; bytes: number }>();
    let held = cache.get(key);
    if (held?.revision !== revision || held.evidence !== evidence) {
      const row = db.query<{ value_json: string; row_revision: number }, [string, string]>(
        "SELECT value_json,row_revision FROM state_rows WHERE collection=? AND row_key=?").get(this.options.collection, key);
      if (!row || row.row_revision !== revision) throw new StateSnapshotChangedError();
      const value = withViewerOperation("pipelines.controller-decode", () => this.decodeRow(row.value_json, db));
      const freeze = (item: unknown): void => {
        if (!item || typeof item !== "object" || Object.isFrozen(item)) return;
        Object.freeze(item);
        for (const child of Object.values(item)) freeze(child);
      };
      performanceSpans.sync("pipeline.shared", () => freeze(value));
      held = { revision, evidence, value, bytes: row.value_json.length * 2 };
    }
    cache.delete(key); cache.set(key, held);
    let bytes = 0;
    for (const row of cache.values()) bytes += row.bytes;
    const entries = this.options.collection === "pipelines" ? 64 : 512;
    while (cache.size > entries || bytes > 16 * 1024 * 1024) {
      const oldest = cache.keys().next().value!;
      bytes -= cache.get(oldest)!.bytes; cache.delete(oldest);
    }
    rememberCollectionReadCache(slot, cache, bytes);
    return held.value;
  }

  /** Load only the candidates of this phase. Close the snapshot before
   * returning to the forge, even on a failed decode or a generation change. */
  async forgeSelection(kind: ForgeSelection, deliveryOf: (row: T) => Parameters<typeof forgeSuccessors>[1] | undefined): Promise<T[]> {
    if (this.options.collection !== "pipelines") throw new Error("forge selection requires pipelines");
    // Empty phases need a single indexed seek on the existing connection.
    if (!forgeSelectionPage(sharedStateReadonlyDatabase(this.filename), kind, Number.MIN_SAFE_INTEGER, "").length) return [];
    const identity = databaseFileIdentity(this.filename), authority = this.options.decodeAuthority?.();
    const db = connectReadonlyDatabase(this.filename);
    try {
      db.exec("BEGIN");
      const records: T[] = [];
      // Legacy writers can replace a payload without advancing row_revision.
      const evidence = db.query<{ revision: number }, [string]>(
        "SELECT revision FROM pipeline_evidence_rows WHERE collection='pipelines' AND row_key=?");
      const seen = new Set<string>();
      const owners = new Map<string, ReturnType<typeof forgeSelectionPage>[number]>();
      const read = (row: ReturnType<typeof forgeSelectionPage>[number]) => {
        if (seen.has(row.row_key)) return;
        seen.add(row.row_key);
        const value = this.controllerRow(row.row_key, row.row_revision, db, identity, authority, evidence.get(row.row_key)?.revision ?? 0);
        if (value) records.push(value);
        return value;
      };
      const collect = async (selection: ForgeSelection) => {
        let order = Number.MIN_SAFE_INTEGER, key = "";
        for (;;) {
          const headers = forgeSelectionPage(db, selection, order, key);
          await forEachCooperatively(headers, row => {
            const value = read(row);
            const delivery = selection === "admission" && value ? deliveryOf(value) : undefined;
            if (delivery) for (const owner of forgeSuccessors(db, delivery)) owners.set(owner.row_key, owner);
            order = row.row_order;
            key = row.row_key;
          }, { batchSize: 4, timeBudgetMs: 8 });
          if (headers.length < 16) break;
          await yieldToRuntime();
        }
      };
      await collect(kind);
      // A predecessor may have neither an active claim nor a queue entry.
      // Read its hold in this same snapshot, without scanning retired lanes.
      if (kind === "admission" || kind === "queue") await collect("holds");
      // Append only otherwise ineligible owners. Leave admission order intact.
      await forEachCooperatively([...owners.values()], row => { read(row); }, { batchSize: 4, timeBudgetMs: 8 });
      db.exec("COMMIT");
      if (databaseFileIdentity(this.filename) !== identity || this.options.decodeAuthority?.() !== authority) throw new StateSnapshotChangedError();
      return records;
    } catch (error) { rollbackQuietly(db); throw error; }
    finally { db.close(); }
  }

  /** A candidate projection reads only indexed work, preserving collection
      order. A private read transaction pins flags and payloads together while
      peer writers commit; decoding yields between batches. Observation-only
      hosts/running selectors share immutable candidates; other selectors keep
      detached copies, limited to the controller's attempt window when scoped.
      Actuation still belongs to the caller's existing admission fences. */
  async pipelineControllerSelection(kind: PipelineControllerSelection, throughOrder = Number.MAX_SAFE_INTEGER, keys?: readonly string[],
    due?: { now: number; limit: number }): Promise<T[]> {
    if (this.options.collection !== "pipelines") throw new Error("pipeline selection requires the pipeline collection");
    const identity = databaseFileIdentity(this.filename), authority = this.options.decodeAuthority?.();
    const db = keys ? sharedStateReadonlyDatabase(this.filename) : connectReadonlyDatabase(this.filename);
    try {
      if (!keys) db.exec("BEGIN");
      const records: T[] = [];
      if (due) {
        const cursor = db.query<{ row_order: number; row_key: string }, []>("SELECT row_order,row_key FROM pipeline_tick_cursor WHERE id=1").get();
        for (const wrap of [false, true]) {
          if (records.length === due.limit) break;
          const rows = db.query<Pick<CollectionRow, "row_key" | "row_revision">, SQLQueryBindings[]>(`
            SELECT w.row_key,r.row_revision FROM pipeline_controller_work w
            JOIN state_rows r ON r.collection='pipelines' AND r.row_key=w.row_key
            WHERE w.kind=? AND w.row_order<=?
            AND (w.row_order,w.row_key) ${wrap ? "<=" : ">"} (?,?)
            ${keys ? "AND w.row_key IN (SELECT value FROM json_each(?))" : ""}
            AND COALESCE(json_extract(r.value_json,'$.provisioningJob.retryAt'),
              CASE WHEN json_extract(r.value_json,'$.provisioningJob.admittedAdd') IS NULL
              THEN (julianday(json_extract(r.value_json,'$.provisioningWait.retryAfter')) - 2440587.5) * 86400000 END, 0) <= ?
            ORDER BY w.row_order,w.row_key LIMIT ?
          `).all(kind, throughOrder, cursor?.row_order ?? -1, cursor?.row_key ?? "", ...(keys ? [JSON.stringify(keys)] : []),
            due.now, due.limit - records.length);
          for (const row of rows) {
            const decoded = this.controllerRow(row.row_key, row.row_revision, db, identity, authority);
            if (decoded) records.push((this.options.cloneController ?? this.options.clone)(decoded));
          }
        }
        if (!keys) db.exec("COMMIT");
        if (databaseFileIdentity(this.filename) !== identity || this.options.decodeAuthority?.() !== authority) throw new StateSnapshotChangedError();
        return records;
      }
      let order = -1, key = "";
      for (;;) {
        const rows = withViewerOperation("pipelines.controller-select", () => (keys ? sharedStateReadonlyDatabase(this.filename) : db).query<
          Pick<CollectionRow, "row_key" | "row_order" | "row_revision">, SQLQueryBindings[]>(`
          SELECT w.row_key, w.row_order, r.row_revision FROM pipeline_controller_work w
          ${keys ? "INDEXED BY sqlite_autoindex_pipeline_controller_work_1" : ""}
          JOIN state_rows r ON r.collection = 'pipelines' AND r.row_key = w.row_key
          WHERE w.kind = ? AND w.row_order >= ? AND (w.row_order > ? OR w.row_key > ?) AND w.row_order <= ?
          ${keys ? "AND w.row_key IN (SELECT value FROM json_each(?))" : ""}
          ORDER BY w.row_order, w.row_key LIMIT ?
        `).all(kind, order, order, key, throughOrder, ...(keys ? [JSON.stringify(keys)] : []), 16));
        await mapCooperatively(rows, row => {
          const decoded = this.controllerRow(row.row_key, row.row_revision, keys ? sharedStateReadonlyDatabase(this.filename) : db, identity, authority);
          if (decoded) records.push(kind === "hosts" || kind === "running" ? decoded
            : performanceSpans.sync("pipeline.copy", () => (this.options.cloneController ?? this.options.clone)(decoded)));
          order = row.row_order; key = row.row_key;
        }, { batchSize: 4, timeBudgetMs: 16 });
        if (rows.length < 16) break;
        await yieldToRuntime();
      }
      if (!keys) db.exec("COMMIT");
      if (databaseFileIdentity(this.filename) !== identity || this.options.decodeAuthority?.() !== authority) throw new StateSnapshotChangedError();
      return records;
    } catch (error) { if (!keys) rollbackQuietly(db); throw error; }
    finally { if (!keys) db.close(); }
  }

  snapshotForController(): T[] {
    return this.loadControllerReadonly().map((record) => this.options.clone(record));
  }

  /** Seek the supplied keys before sorting their metadata. No payload is read
      or decoded here; callers retain collection order for a bounded selection. */
  keysInOrder(rowKeys: readonly string[], limit: number): string[] {
    if (!rowKeys.length || limit <= 0) return [];
    return this.readDb.query<{ row_key: string }, [string, string, number]>(`
      SELECT DISTINCT r.row_key, r.row_order FROM json_each(?) AS wanted CROSS JOIN state_rows AS r
      WHERE r.collection = ? AND r.row_key = wanted.value
      ORDER BY r.row_order, r.row_key LIMIT ?
    `).all(JSON.stringify(rowKeys), this.options.collection, limit).map(row => row.row_key);
  }

  /** Seek named rows' order and conservative retained sizes without decoding payloads. */
  keyMetadata(rowKeys: readonly string[]): Map<string, { order: number; bytes: number }> {
    if (!rowKeys.length) return new Map();
    return new Map(this.readDb.query<{ row_key: string; row_order: number; bytes: number }, [string, string]>(`
      SELECT r.row_key, r.row_order, length(CAST(r.value_json AS BLOB)) * 2 AS bytes FROM json_each(?) AS wanted CROSS JOIN state_rows AS r
      WHERE r.collection = ? AND r.row_key = wanted.value
    `).all(JSON.stringify(rowKeys), this.options.collection).map(row => [row.row_key, { order: row.row_order, bytes: row.bytes }]));
  }

  /** Open finding rows for one project/key pair, using the task finding index
      to avoid decoding unrelated collection history. */
  findingTaskKeys(project: string, findingKey: string): string[] {
    return this.readDb.query<{ row_key: string }, [string, string]>(`
      SELECT row_key FROM state_rows INDEXED BY state_rows_task_finding
      WHERE collection='tasks' AND json_valid(value_json)
        AND json_type(value_json,'$.findingKey')='text' AND json_type(value_json,'$.status')='text'
        AND json_extract(value_json,'$.status') <> 'done'
        AND json_extract(value_json,'$.project')=? AND json_extract(value_json,'$.findingKey')=?
      ORDER BY row_order, row_key
    `).all(project, findingKey).map(row => row.row_key);
  }

  /** Task command evidence for one project. The project index bounds the
   * reader independently of retained history in other projects. */
  taskProjectKeys(projects: readonly string[]): string[] {
    if (this.options.collection !== "tasks") throw new Error("task selection requires tasks");
    return projects.flatMap(project => this.readDb.query<{ row_key: string }, [string]>(`
      SELECT row_key FROM state_rows INDEXED BY state_rows_task_project
      WHERE collection='tasks' AND json_valid(value_json) AND json_extract(value_json,'$.project')=?
      ORDER BY row_order,row_key
    `).all(project).map(row => row.row_key));
  }

  private prepareTaskTimeRead(): void {
    if (taskTimesReady(this.readDb)) return;
    const ready = withStateWriter(this.filename, db => {
      assertSqliteWriteAuthority(this.filename);
      stateLockAttempt("state.task-times", () => db.exec("BEGIN IMMEDIATE"), "tasks");
      try {
        const ready = prepareTaskTimes(db);
        assertSqliteWriteAuthority(this.filename);
        assertOperationLease();
        db.exec("COMMIT");
        return ready;
      } catch (error) { rollbackQuietly(db); throw error; }
    });
    if (!ready) throw new FileTransactionBusyError("task time projection is preparing");
  }

  /** Finish compatibility-trigger work before a caller opens its own writer.
      Each page is committed separately, so an old large backlog never turns
      into one unbounded transaction. */
  prepareTaskTimesBeforeWrite(): void {
    for (let batch = 0; batch < 64; batch++) {
      if (taskTimesReady(this.readDb)) return;
      const ready = withStateWriter(this.filename, db => {
        assertSqliteWriteAuthority(this.filename);
        stateLockAttempt("state.task-times", () => db.exec("BEGIN IMMEDIATE"), "tasks");
        try {
          const ready = prepareTaskTimes(db);
          assertSqliteWriteAuthority(this.filename);
          assertOperationLease();
          db.exec("COMMIT");
          return ready;
        } catch (error) { rollbackQuietly(db); throw error; }
      });
      if (ready) return;
    }
    throw new FileTransactionBusyError("task time projection is preparing");
  }

  private withTaskTimes<R>(read: () => R): R {
    this.prepareTaskTimeRead();
    this.readDb.exec("BEGIN");
    try {
      // A compatibility writer may have committed after preparation. Never
      // expose stale numbers: the readiness check and query share a snapshot.
      if (!taskTimesReady(this.readDb)) throw new FileTransactionBusyError("task time projection changed");
      return read();
    } finally { this.readDb.exec("ROLLBACK"); }
  }

  /** One indexed read; rejected holds and remote rows never reach the decoder. */
  overdueTaskKeys(projects: readonly string[], nowMs: number, limit = 51, machine: string | null = null, shown: readonly string[] = [], cursor: OverdueTaskCursor | null = null, known: readonly string[] = shown): string[] {
    return this.overdueTaskRows(projects, nowMs, limit, machine, shown, cursor, known).map(row => row.row_key);
  }

  overdueTaskRows(projects: readonly string[], nowMs: number, limit = 51, machine: string | null = null, shown: readonly string[] = [], cursor: OverdueTaskCursor | null = null, known: readonly string[] = shown): OverdueTaskRow[] {
    if (!projects.length) return [];
    if (!Number.isFinite(nowMs) || !Number.isSafeInteger(limit) || limit < 1 || limit > 51) throw new Error("invalid overdue task selection");
    const machines = machine ? ["", machine] : [""];
    return this.withTaskTimes(() => this.readDb.query<OverdueTaskRow, [string, string, number, string, number, string, string]>(OVERDUE_TASK_KEYS_SQL)
      .all(JSON.stringify([...new Set(projects)]), JSON.stringify(machines), nowMs, JSON.stringify(shown), limit, JSON.stringify(cursor), JSON.stringify(known)));
  }

  /** Release an evicted document owner's connection. */
  close(): void {
    this.readDb.close();
    this.localCache = null;
    this.revisionCache = null;
    this.textSources.clear();
    this.textSourceBytes = 0;
    this.textSourceTelemetry.set(0, 0);
  }

  /** Keyset page over a collection's primary key; no unrelated payload reads. */
  keyPage(after: string, limit: number): T[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new Error("invalid state page limit");
    return this.readDb.query<{ value_json: string }, [string, string, number]>(`
      SELECT value_json FROM state_rows
      WHERE collection = ? AND row_key > ? ORDER BY row_key LIMIT ?
    `).all(this.options.collection, after, limit).map(row => this.decodeRow(row.value_json)).filter((row): row is T => row !== null).map(row => this.options.clone(row));
  }

  get(rowKey: string): T | null {
    const row = this.readDb.query<Pick<CollectionRow, "value_json">, [string, string]>(
      "SELECT value_json FROM state_rows WHERE collection = ? AND row_key = ?",
    ).get(this.options.collection, rowKey);
    if (!row) return null;
    const decoded = this.decodeRow(row.value_json);
    return decoded === null ? null : this.options.clone(decoded);
  }

  /** undefined means the caller's row revision still matches. Check the
   * database identity before supplying a revision obtained on an earlier read. */
  readRowIfChanged(rowKey: string, knownRevision?: number): { revision: number; value: T | null; bytes: number } | null | undefined {
    const row = this.readDb.query<{ row_revision: number; value_json: string | null }, [number | null, string, string]>(`
      SELECT row_revision, CASE WHEN row_revision IS ? THEN NULL ELSE value_json END AS value_json
      FROM state_rows WHERE collection = ? AND row_key = ?
    `).get(knownRevision ?? null, this.options.collection, rowKey);
    if (!row) return null;
    if (row.value_json === null) return undefined;
    // The decoded value belongs to the caller, which can retain it immutably.
    return { revision: row.row_revision, value: this.decodeRow(row.value_json), bytes: Buffer.byteLength(row.value_json) };
  }

  /** A synchronous guard needs a fresh snapshot but only a few facts from each
   * row. One read transaction pins the rows, so a commit made meanwhile shows at
   * the next read and never fails this one. With `prior`, only the rows changed
   * since it are decoded. An opaque row may still own a checkout, so reject the
   * entire projection. */
  projectOwners<R>(project: (record: T) => R, prior?: OwnerProjection<R>): OwnerProjection<R> {
    const context = this.refreshReadCache();
    const authority = JSON.stringify(context.authority ?? null);
    this.readDb.exec("BEGIN");
    try {
      const next = this.resumeProjection(this.readDb, context, authority, prior, project, true);
      if (!next.complete) for (const row of this.readDb.query<OwnerRow, [string]>(
        "SELECT row_key, row_order, value_json FROM state_rows WHERE collection=? ORDER BY row_order, row_key",
      ).iterate(this.options.collection)) this.projectOwner(next.projection, row, project, true);
      this.readDb.exec("COMMIT");
      this.assertReadContext(context);
      return next.projection;
    } catch (error) { rollbackQuietly(this.readDb); throw error; }
  }

  /** `projectOwners` for a cold history of gigabytes: a first read is paged and
   * yields between pages, and an unreadable archived row is skipped as every
   * other archive reader skips it. The caller names what its facts depend on,
   * so a persisted projection survives changes that cannot alter them. */
  async projectOwnersPaged<R>(project: (record: T) => R, prior?: OwnerProjection<R>, authority = ""): Promise<OwnerProjection<R>> {
    const db = connectReadonlyDatabase(this.filename);
    const context = this.refreshReadCache();
    try {
      db.exec("BEGIN");
      const next = this.resumeProjection(db, context, authority, prior, project, false);
      let order = -1, key = "";
      while (!next.complete) {
        const rows = db.query<OwnerRow, [string, number, number, string]>(`
          SELECT row_key, row_order, value_json FROM state_rows
          WHERE collection = ? AND row_order >= ? AND (row_order > ? OR row_key > ?)
          ORDER BY row_order, row_key LIMIT 16
        `).all(this.options.collection, order, order, key);
        for (const row of rows) {
          order = row.row_order; key = row.row_key;
          this.projectOwner(next.projection, row, project, false, db);
        }
        if (!rows.length) break;
        await yieldToRuntime();
      }
      db.exec("COMMIT");
      if (databaseFileIdentity(this.filename) !== context.identity) throw new StateSnapshotChangedError();
      return next.projection;
    } catch (error) { rollbackQuietly(db); throw error; }
    finally { db.close(); }
  }

  private projectOwner<R>(projection: OwnerProjection<R>, row: OwnerRow, project: (record: T) => R, strict: boolean, db?: Database): void {
    const record = this.decodeRow(row.value_json, db);
    if (record === null) {
      if (strict) throw new Error("cannot verify ownership of an unreadable state row");
      projection.rows.delete(row.row_key);
    } else projection.rows.set(row.row_key, { order: row.row_order, value: project(record) });
  }

  /** The prior projection brought up to this transaction's revision, or an
   * empty one to fill when its database, authority or change history no longer
   * covers it. */
  private resumeProjection<R>(db: Database, context: CollectionReadContext, authority: string, prior: OwnerProjection<R> | undefined,
    project: (record: T) => R, strict: boolean): { projection: OwnerProjection<R>; complete: boolean } {
    const meta = db.query<{ revision: number; change_floor: number }, [string]>(
      "SELECT revision, change_floor FROM state_collections WHERE collection = ?").get(this.options.collection);
    if (!meta) throw new Error(`SQLite state collection disappeared: ${this.options.collection}`);
    const base = { identity: context.identity, authority, revision: meta.revision };
    if (!prior || context.identity === null || prior.identity !== context.identity || prior.authority !== authority
      || prior.revision > meta.revision || prior.revision < meta.change_floor) return { projection: { ...base, rows: new Map() }, complete: false };
    if (prior.revision === meta.revision) return { projection: prior, complete: true };
    const projection: OwnerProjection<R> = { ...base, rows: new Map(prior.rows) };
    let changed = 0;
    for (const row of db.query<{ row_key: string; row_order: number | null; value_json: string | null }, [string, number, number]>(`
      SELECT c.row_key, r.row_order, r.value_json
      FROM (SELECT DISTINCT row_key FROM state_changes WHERE collection = ?1 AND revision > ?2 AND revision <= ?3) c
      LEFT JOIN state_rows r ON r.collection = ?1 AND r.row_key = c.row_key`)
      .iterate(this.options.collection, prior.revision, meta.revision)) {
      changed++;
      if (row.value_json === null || row.row_order === null) projection.rows.delete(row.row_key);
      else this.projectOwner(projection, { row_key: row.row_key, row_order: row.row_order, value_json: row.value_json }, project, strict, db);
    }
    // A revision without its change rows says nothing about what changed.
    if (!changed) return { projection: { ...base, rows: new Map() }, complete: false };
    return { projection, complete: true };
  }

  /** The rows under one key prefix whose top-level `field` is not `excluded`,
   * streamed and decoded one at a time without warming the list cache. A row
   * without the field, or with another value, is returned for the caller's
   * own decoder to judge. */
  rowsWithFieldNot(keyPrefix: string, field: string, excluded: string): T[] {
    if (!/^[A-Za-z0-9_]+$/.test(field)) throw new Error(`invalid state row field: ${field}`);
    const context = this.refreshReadCache();
    // Read in key order and ordered afterwards, so SQLite sorts no payload.
    const rows: { row_order: number; record: T }[] = [];
    // The key range keeps the primary-key seek: every key starting with the
    // prefix sorts below the prefix with its last character advanced.
    const upper = keyPrefix.slice(0, -1) + String.fromCharCode(keyPrefix.charCodeAt(keyPrefix.length - 1) + 1);
    for (const row of this.readDb.query<{ value_json: string; row_order: number }, [string, string, string, string]>(
      `SELECT value_json, row_order FROM state_rows WHERE collection=? AND row_key>=? AND row_key<?
        AND (value_json ->> '$.${field}') IS NOT ? ORDER BY row_key`,
    ).iterate(this.options.collection, keyPrefix, upper, excluded)) {
      const record = this.decodeRow(row.value_json);
      if (record !== null) rows.push({ row_order: row.row_order, record });
    }
    this.assertReadContext(context);
    return inRowOrder(rows).map(row => row.record);
  }

  /** Cold history never warms the full collection cache. Pages are pinned by
      one read transaction; a callback may select a bounded subset. */
  async selectReadonlyAsync(select: (record: T) => boolean, limit: number): Promise<T[]> {
    const db = connectReadonlyDatabase(this.filename);
    const authority = this.options.decodeAuthority?.();
    try {
      db.exec("BEGIN");
      const selected: T[] = [];
      let order = -1, key = "";
      while (selected.length < limit) {
        const rows = db.query<CollectionRow, [string, number, number, string, number]>(`
          SELECT row_key, value_json, row_order, row_revision FROM state_rows
          WHERE collection = ? AND row_order >= ? AND (row_order > ? OR row_key > ?)
          ORDER BY row_order, row_key LIMIT ?
        `).all(this.options.collection, order, order, key, Math.min(16, limit - selected.length));
        for (const row of rows) {
          order = row.row_order; key = row.row_key;
          const decoded = this.decodeRow(row.value_json, db);
          if (decoded !== null && select(decoded)) selected.push(this.options.clone(decoded));
        }
        if (!rows.length) break;
        await yieldToRuntime();
      }
      if (this.options.decodeAuthority?.() !== authority) throw new StateSnapshotChangedError();
      db.exec("COMMIT");
      return selected;
    } catch (error) { rollbackQuietly(db); throw error; }
    finally { db.close(); }
  }

  /** One read transaction over the change log strictly after `(revision,
      key)`, in `(revision, row_key)` order, joined to each row's current
      value (null once deleted, or skipped by a caller that only needs the
      identities). An empty `key` means the whole of `revision`
      is behind the caller. Reads nothing when the collection revision equals
      `revision` and no key is given. */
  changesAfter(revision: number, key: string, limit: number, includeValues = true): ChangeLogPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new Error("invalid state page limit");
    this.readDb.exec("BEGIN");
    try {
      const meta = this.readDb.query<{ revision: number; change_floor: number }, [string]>(
        "SELECT revision, change_floor FROM state_collections WHERE collection = ?",
      ).get(this.options.collection);
      if (!meta) throw new Error(`SQLite state collection disappeared: ${this.options.collection}`);
      const entries = meta.revision === revision && !key ? [] : this.readDb.query<{ revision: number; row_key: string; operation: "upsert" | "delete"; value_json: string | null; row_revision: number | null }, [string, number, number, string, number, number]>(`
        SELECT c.revision, c.row_key, c.operation,
          ${includeValues ? "r.value_json, r.row_revision" : "NULL AS value_json, NULL AS row_revision"}
        FROM state_changes c
        ${includeValues ? "LEFT JOIN state_rows r ON r.collection = c.collection AND r.row_key = c.row_key" : ""}
        WHERE c.collection = ? AND (c.revision > ? OR (c.revision = ? AND c.row_key > ?)) AND c.revision <= ?
        ORDER BY c.revision, c.row_key LIMIT ?
      `).all(this.options.collection, revision, key ? revision : -1, key, meta.revision, limit).map((row) => ({
        revision: row.revision, key: row.row_key, operation: row.operation, valueJson: row.value_json, rowRevision: row.row_revision,
      }));
      this.readDb.exec("COMMIT");
      return { revision: meta.revision, changeFloor: meta.change_floor, entries };
    } catch (error) {
      rollbackQuietly(this.readDb);
      throw error;
    }
  }

  /** Indexed keyset page. The caller owns the upper bound and continuation. */
  keyRange(after: string, through: string, limit: number): T[] {
    return this.keyRangeEntries(after, through, limit).flatMap(({ value }) => {
      if (value === null && !this.options.preserveRejectedRecords) throw new Error("invalid bounded state row");
      return value === null ? [] : [value];
    });
  }

  /** Indexed keyset page over rows retained by the controller. */
  keyRangeForController(after: string, through: string, limit: number): T[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new Error("invalid state page limit");
    return this.readDb.query<Pick<CollectionRow, "row_key" | "value_json">, [string, string, string, number]>(`
      SELECT row_key, value_json FROM state_rows INDEXED BY state_rows_controller_active_key
      WHERE collection = ? AND controller_active = 1 AND row_key > ? AND row_key <= ? ORDER BY row_key LIMIT ?
    `).all(this.options.collection, after, through, limit).flatMap((row) => {
      const decoded = this.decodeRow(row.value_json);
      if (decoded === null && !this.options.preserveRejectedRecords) throw new Error("invalid bounded state row");
      return decoded === null ? [] : [this.options.clone(decoded)];
    });
  }

  /** Indexed raw-key page for collections whose read contract skips rejected
      rows. The cursor advances over every key, while decoding stays bounded. */
  keyRangeEntries(after: string, through: string, limit: number): Array<{ key: string; value: T | null }> {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 512) throw new Error("invalid state page limit");
    return this.readDb.query<Pick<CollectionRow, "row_key" | "value_json">, [string, string, string, number]>(`
      SELECT row_key, value_json FROM state_rows
      WHERE collection = ? AND row_key > ? AND row_key <= ? ORDER BY row_key LIMIT ?
    `).all(this.options.collection, after, through, limit).map((row) => {
      const decoded = this.decodeRow(row.value_json);
      return { key: row.row_key, value: decoded === null ? null : this.options.clone(decoded) };
    });
  }

  /** A complete bounded cut view, including records with no immediate work.
   * No payload outside the selected recipients (or the one invalidity witness)
   * is decoded. A replaced/missing index cannot certify absence. */
  interruptionRecipients(recipients: readonly string[], limit: number, observeRevision?: (revision: number) => void): T[] {
    if (!this.options.collection.startsWith("interruption_obligations:")
      || !Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new Error("invalid interruption recipient lookup");
    const context = this.refreshReadCache();
    this.readDb.exec("BEGIN");
    try {
      const index = this.readDb.query<{ sql: string }, []>(
        "SELECT sql FROM sqlite_master WHERE type='index' AND name='state_rows_interruption_recipient_v3'").get();
      const meta = this.readDb.query<{ revision: number; schema_version: number; migration_id: string }, [string]>(
        "SELECT revision,schema_version,migration_id FROM state_collections WHERE collection=?").get(this.options.collection);
      if (index?.sql !== interruptionRecipientIndex.replace("IF NOT EXISTS ", "")
        || !meta || meta.schema_version !== this.options.schemaVersion
        || !Number.isSafeInteger(meta.revision) || meta.revision < 0 || meta.migration_id !== "interruption-source-v2") throw new Error("interruption source index is incomplete or incompatible");
      const invalid = this.readDb.query(`SELECT row_key FROM state_rows INDEXED BY state_rows_interruption_recipient_v3
        WHERE collection=? AND collection GLOB 'interruption_obligations:*'
          AND ${interruptionRecipientExpression} IS NULL LIMIT 1`).get(this.options.collection);
      if (invalid) throw new Error("interruption source contains unknown authority");
      const records: T[] = [];
      for (const recipient of new Set(recipients)) {
        const rows = this.readDb.query<{ value_json: string }, [string, string, number]>(`
          SELECT value_json FROM state_rows INDEXED BY state_rows_interruption_recipient_v3
          WHERE collection=? AND collection GLOB 'interruption_obligations:*'
            AND ${interruptionRecipientExpression}=? ORDER BY row_key LIMIT ?
        `).all(this.options.collection, recipient, limit + 1 - records.length);
        if (rows.length + records.length > limit) throw new Error("interruption recipient evidence exceeds its bound");
        for (const row of rows) {
          const record = this.decodeRow(row.value_json);
          if (!record) throw new Error("invalid interruption source record");
          records.push(this.options.clone(record));
        }
      }
      this.assertReadContext(context);
      this.readDb.exec("COMMIT");
      observeRevision?.(meta.revision);
      return records;
    } catch (error) { rollbackQuietly(this.readDb); throw error; }
  }

  /** Exact warning identity, including alarms retired before queue recovery. */
  sendFailureKeyForMessage(clientMessageId: string): string | null {
    return this.readDb.query<{ row_key: string }, [string]>(`
      SELECT row_key FROM state_rows INDEXED BY state_rows_send_failure_message
      WHERE collection='send_failure_notices' AND json_valid(value_json)
        AND json_extract(value_json,'$.clientMessageId')=? ORDER BY row_key LIMIT 1
    `).get(clientMessageId)?.row_key ?? null;
  }

  /** Indexed recipient lookup for the bounded send-failure alarm reader. */
  jsonTextKeysByRecipient(field: "senderConversationId" | "fallbackConversationId", recipient: string, after: string, limit: number): string[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 128) throw new Error("invalid recipient page limit");
    if (field !== "senderConversationId" && field !== "fallbackConversationId") throw new Error("unsupported recipient field");
    if (field === "fallbackConversationId") return this.readDb.query<{ row_key: string }, [string, string, number]>(`
      SELECT row_key FROM state_rows INDEXED BY state_rows_send_failure_fallback_v3
      WHERE collection='send_failure_notices' AND CASE WHEN json_valid(value_json) THEN json_extract(value_json,'$.fallbackConversationId') END=? AND row_key>? AND controller_active=1
      ORDER BY row_key LIMIT ?
    `).all(recipient, after, limit).map(row => row.row_key);
    return this.readDb.query<{ row_key: string }, [string, string, number]>(`
      SELECT row_key FROM state_rows INDEXED BY state_rows_send_failure_sender_v3
      WHERE collection='send_failure_notices' AND CASE WHEN json_valid(value_json) THEN json_extract(value_json,'$.senderConversationId') END=? AND row_key>? AND controller_active=1
      ORDER BY row_key LIMIT ?
    `).all(recipient, after, limit).map(row => row.row_key);
  }

  /** Project-scoped replica watermark from indexed group maxima, without
      materializing or aggregating task rows. */
  maxTaskProjectStamp(projects: readonly string[], prefix: string, admittedDb?: Database): string | null {
    const fields = ["text", "status", "look", "place", "links", "machine", "handover"] as const;
    if (!projects.length) return null;
    const read = (db: Database): string | null => {
      if (!taskTimesReady(db)) throw new FileTransactionBusyError("task time projection is preparing");
      let newest: string | null = null;
      for (const project of new Set(projects)) {
        for (const field of fields) {
          const stamp = db.query<{ stamp: string }, [string]>(`
            SELECT json_extract(value_json,'$.sync.s.${field}') AS stamp FROM state_rows
            INDEXED BY state_rows_task_stamp_${field}
            WHERE collection='tasks' AND json_valid(value_json) AND json_extract(value_json,'$.project')=?
              AND json_type(value_json,'$.sync.s.${field}')='text'
            ORDER BY json_extract(value_json,'$.sync.s.${field}') DESC LIMIT 1
          `).get(project)?.stamp;
          if (stamp && (!newest || stamp > newest)) newest = stamp;
        }
        const ms = db.query<{ ms: number }, [string]>(`
          SELECT task_updated_ms AS ms FROM state_rows
          INDEXED BY state_rows_task_legacy_stamp
          WHERE collection='tasks' AND json_valid(value_json) AND json_extract(value_json,'$.project')=?
            AND (json_type(value_json,'$.sync.s.text') IS NULL OR json_type(value_json,'$.sync.s.status') IS NULL
              OR json_type(value_json,'$.sync.s.look') IS NULL OR json_type(value_json,'$.sync.s.place') IS NULL
              OR json_type(value_json,'$.sync.s.links') IS NULL OR json_type(value_json,'$.sync.s.machine') IS NULL
              OR json_type(value_json,'$.sync.s.handover') IS NULL)
          ORDER BY task_updated_ms DESC LIMIT 1
        `).get(project)?.ms;
        if (ms !== undefined && Number.isFinite(ms)) {
          const bounded = Math.max(0, Math.min(9_999_999_999_999, ms));
          const fallback = `${String(bounded).padStart(13, "0")}.000.${prefix}`;
          if (!newest || fallback > newest) newest = fallback;
        }
      }
      return newest;
    };
    return admittedDb ? read(admittedDb) : this.withTaskTimes(() => read(this.readDb));
  }

  /** A bounded read/modify/write transaction. No collection materialization.
      Every read and mutation consumes the caller's finite row budget. */
  boundedPatch<R, C = never>(limit: number, operation: (tx: StateBoundedTransaction<T>) => R, heldLease?: string,
    companion?: { collection: SqliteStateCollection<C>; prepare: () => CompanionPatch<C> }): R {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 4096) throw new Error("invalid state patch limit");
    const peer = companion?.collection;
    if (peer && (heldLease || peer === (this as unknown) || peer.filename !== this.filename)) {
      throw new Error("a bounded companion write needs another collection of the same database and owns both leases");
    }
    assertSqliteWriteAuthority(this.filename);
    // The same ordering as patchSync; failed second acquisition releases the first.
    const peerFirst = peer && peer.options.collection < this.options.collection;
    let peerLease: string | null = null;
    let lease: string | null = heldLease ?? null;
    try {
      if (peerFirst) peerLease = peer!.acquireLeaseSync();
      lease ??= this.acquireLeaseSync();
      if (peer && !peerFirst) peerLease = peer.acquireLeaseSync();
      return withStateWriter(this.filename, (db) => {
        const result = withImmediateTransaction(db, this.options.busyMessage, () => {
          assertSqliteWriteAuthority(this.filename);
          this.assertLease(db, lease!);
          const revision = this.collectionMeta(db)!.revision + 1;
          let remaining = limit;
          const consume = (operation: string, key?: string, collection = this.options.collection) => {
            if (--remaining < 0) throw new StatePatchRowBudgetExceededError(limit, limit - remaining, collection, operation, key);
          };
          const changed = new Map<string, "upsert" | "delete">();
          const result = operation({
            provisioningWaitHead: resource => {
              if (this.options.collection !== "pipelines") throw new Error("provisioning waits require pipelines");
              consume("provisioningWaitHead", resource);
              return db.query<{ row_key: string }, [string]>(`
                SELECT row_key FROM pipeline_provision_wait WHERE resource=?
                ORDER BY sequence,row_order,row_key LIMIT 1`).get(resource)?.row_key;
            },
            maxTaskProjectStamp: (projects, prefix) => {
              if (this.options.collection !== "tasks") throw new Error("task watermark lookup requires tasks");
              return this.maxTaskProjectStamp(projects, prefix, db);
            },
            taskProjectRows: (projects) => {
              if (this.options.collection !== "tasks") throw new Error("task project lookup requires the task collection");
              const records: T[] = [];
              for (const project of new Set(projects)) {
                consume("taskProjectRows", project);
                const rows = db.query<{ row_key: string; value_json: string }, [string, number]>(`
                  SELECT row_key, value_json FROM state_rows INDEXED BY state_rows_task_project
                  WHERE collection='tasks' AND json_valid(value_json)
                    AND json_extract(value_json,'$.project')=?
                  ORDER BY row_key LIMIT ?
                `).all(project, remaining + 1);
                for (const row of rows) {
                  consume("taskProjectRows", row.row_key);
                  const value = this.decodeRow(row.value_json, db);
                  if (value === null) throw new Error("invalid bounded task row");
                  records.push(this.options.clone(value));
                }
              }
              return records;
            },
            pipelineLookup: (query) => {
              consume("pipelineLookup");
              return this.lookupPipeline(db, query);
            },
            hasUnfinishedPipeline: (query) => {
              consume("hasUnfinishedPipeline");
              if (this.options.collection !== "pipelines") throw new Error("unfinished pipeline lookup requires the pipeline collection");
              const scanLimit = remaining;
              const rows = db.query<{ row_key: string; value_json: string }, [number]>(`
                SELECT row_key, value_json FROM state_rows
                WHERE collection = 'pipelines' AND json_valid(value_json)
                  AND json_extract(value_json, '$.state') NOT IN ('completed', 'closed')
                ORDER BY row_key LIMIT ?
              `).all(scanLimit + 1);
              for (const row of rows) {
                consume("hasUnfinishedPipeline", row.row_key);
                const pipeline = this.decodeRow(row.value_json, db);
                if (!pipeline) throw new Error("invalid bounded state row");
                if ((pipeline as { hiddenAt?: string | null }).hiddenAt) continue;
                const value = pipeline as { delivery?: { target?: { repository?: string; branch?: string; pr?: number } } };
                if (value.delivery?.target?.repository === query.repository && value.delivery.target.branch === query.branch) return true;
                if (query.prNumber && value.delivery?.target?.repository === query.repository && value.delivery.target.pr === query.prNumber) return true;
                if (query.prNumber && query.pullRequestRepository && query.pullRequestMatches
                  && query.pullRequestMatches(pipeline, query.pullRequestRepository, query.prNumber)) return true;
              }
              return false;
            },
            get: (key) => {
              consume("get", key);
              const row = db.query<{ value_json: string }, [string, string]>(
                "SELECT value_json FROM state_rows WHERE collection = ? AND row_key = ?",
              ).get(this.options.collection, key);
              if (!row) return null;
              const value = this.decodeRow(row.value_json, db);
              if (value === null) {
                if (!this.options.preserveRejectedRecords) throw new Error("invalid bounded state row");
                return null;
              }
              return this.options.clone(value);
            },
            pipelineGet: (key) => {
              consume("pipelineGet", key);
              if (this.options.collection !== "pipelines") throw new Error("pipeline id lookup requires the pipeline collection");
              const row = db.query<{ value_json: string }, [string]>(
                "SELECT value_json FROM state_rows WHERE collection IN ('pipelines', 'pipelines_archive') AND row_key = ? ORDER BY collection LIMIT 1",
              ).get(key);
              if (!row) return null;
              const value = this.decodeRow(row.value_json, db);
              if (value === null) throw new Error("invalid bounded pipeline row");
              return this.options.clone(value);
            },
            put: (record) => {
              consume("put", remaining <= 0 ? this.options.key(record) : undefined);
              this.validate(record);
              const key = this.options.key(record);
              this.assertRowWritable(db, key);
              // Keep the indexed order lookup outside the INSERT program:
              // SQLite's scalar-subquery form repeatedly initializes the
              // reference trigger graph even for unrelated collections.
              const order = db.query<{ value: number }, [string]>(
                "SELECT COALESCE(MAX(row_order)+1,0) AS value FROM state_rows WHERE collection=?",
              ).get(this.options.collection)!.value;
              db.query(`INSERT INTO state_rows(collection,row_key,value_json,row_order,row_revision,controller_active)
                VALUES (?,?,?,?,?,?) ON CONFLICT(collection,row_key) DO UPDATE SET
                value_json=excluded.value_json,row_revision=excluded.row_revision,controller_active=excluded.controller_active`)
                .run(this.options.collection, key, JSON.stringify(record), order, revision, this.options.controllerActive?.(record) === false ? 0 : 1);
              changed.set(key, "upsert");
            },
            delete: (key) => {
              consume("delete", key);
              this.assertRowWritable(db, key);
              db.query("DELETE FROM state_rows WHERE collection = ? AND row_key = ?").run(this.options.collection, key);
              changed.set(key, "delete");
            },
          });
          if (result instanceof Promise) throw new Error("bounded state patches must be synchronous");
          if (companion) {
            const patch = companion.prepare();
            const { collection } = companion;
            const deleteKeys = patch.deleteKeys ?? [];
            for (const record of patch.records) consume("put", remaining <= 0 ? collection.options.key(record) : undefined, collection.options.collection);
            for (const key of deleteKeys) consume("delete", key, collection.options.collection);
            collection.mergeRows(db, peerLease!, patch.records, deleteKeys);
          }
          // The callback and authority are checked inside the same commit boundary.
          assertSqliteWriteAuthority(this.filename);
          if (changed.size) {
            for (const [key, kind] of changed) db.query(
              "INSERT INTO state_changes(collection,revision,row_key,operation) VALUES (?,?,?,?)",
            ).run(this.options.collection, revision, key, kind);
            db.query("UPDATE state_collections SET revision = ? WHERE collection = ?").run(revision, this.options.collection);
            this.pruneChanges(db, revision);
          }
          return result;
        }, this.options.collection);
        secureDatabaseFiles(this.filename);
        this.invalidateAfterCommit();
        peer?.invalidateAfterCommit();
        return result;
      });
    } finally {
      if (peerLease && !peerFirst) peer!.releaseLeaseSync(peerLease);
      if (!heldLease && lease) this.releaseLeaseSync(lease);
      if (peerLease && peerFirst) peer!.releaseLeaseSync(peerLease);
    }
  }

  /** Admission without materializing the collection. Prepared evidence is
      revalidated by the caller under this same durable writer lease. */
  private admissionTail: Promise<unknown> = Promise.resolve();
  private waitingAdmissions = 0;
  async admit<R>(operation: () => Promise<R> | R, lockWaitMs?: number, observeHold?: (heldMs: number) => void): Promise<R> {
    if (lockWaitMs === 0 && this.waitingAdmissions > 0) throw new FileTransactionBusyError(this.options.busyMessage);
    this.waitingAdmissions++;
    const deadline = lockWaitMs === undefined ? null : Date.now() + lockWaitMs;
    const turn = this.admissionTail.catch(() => undefined).then(async () => {
      // A burst of ready timer callbacks otherwise drains all admissions and
      // their microtasks before the overdue loop probe or HTTP callback runs.
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (deadline !== null && lockWaitMs !== 0 && Date.now() > deadline) throw new FileTransactionBusyError(this.options.busyMessage);
      assertSqliteWriteAuthority(this.filename);
      const lease = await this.acquireLease(deadline === null ? undefined : Math.max(0, deadline - Date.now()));
      const acquiredAt = durableHolds.get(lease)!.start;
      try { assertSqliteWriteAuthority(this.filename); return await operation(); }
      finally { await this.releaseLease(lease); observeHold?.(performance.now() - acquiredAt); }
    });
    this.admissionTail = turn.then(() => undefined, () => undefined);
    return turn.finally(() => { this.waitingAdmissions--; });
  }

  async boundedPatchAsync<R>(limit: number, operation: (tx: StateBoundedTransaction<T>) => R, lockWaitMs?: number): Promise<R> {
    return waitForStateLock("state.boundedPatch", () => this.boundedPatch(limit, operation), { waitMs: lockWaitMs, subject: this.options.collection });
  }

  private lookupPipeline(db: Database, query: { requestKey: string } | { repository: string; branch: string; active?: boolean }): T | null {
    if (this.options.collection !== "pipelines") throw new Error("pipeline lookup requires the pipeline collection");
    if (!("requestKey" in query) && query.active) {
      const row = db.query<{ value_json: string }, [string, string]>(`SELECT value_json FROM state_rows INDEXED BY pipeline_delivery_owner
        WHERE collection = 'pipelines' AND json_valid(value_json) AND json_extract(value_json, '$.delivery.active') = 1
        AND json_extract(value_json, '$.delivery.disposition') = 'owner'
        AND json_extract(value_json, '$.delivery.target.repository') = ? AND json_extract(value_json, '$.delivery.target.branch') = ? LIMIT 1`).get(query.repository, query.branch);
      if (!row) return null;
      const decoded = this.decodeRow(row.value_json, db);
      if (!decoded) throw new Error("invalid indexed owner row");
      return this.options.clone(decoded);
    }
    const rows = ["pipelines", "pipelines_archive"].flatMap((collection) => {
      if (!("requestKey" in query) && query.active && collection !== "pipelines") return [];
      const row = "requestKey" in query
        ? db.query<{ value_json: string }, [string, string]>(`SELECT value_json FROM state_rows INDEXED BY pipeline_creation_request
            WHERE collection = ? AND collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json)
              AND json_extract(value_json, '$.creationRequest.key') = ? LIMIT 1`).get(collection, query.requestKey)
          ?? db.query<{ value_json: string }, [string, string]>(`SELECT row.value_json FROM pipeline_request_receipts AS receipt INDEXED BY pipeline_request_receipt_key
            JOIN state_rows AS row ON row.collection = receipt.collection AND row.row_key = receipt.row_key
            WHERE receipt.collection = ? AND receipt.request_key = ? LIMIT 1`).get(collection, query.requestKey)
          ?? db.query<{ value_json: string }, [string, string]>(`SELECT value_json FROM state_rows INDEXED BY pipeline_adopted_creation_request
            WHERE collection = ? AND collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json)
              AND json_extract(value_json, '$.adoptedCreationRequest.key') = ? LIMIT 1`).get(collection, query.requestKey)
        : db.query<{ value_json: string }, [string, string, string]>(`SELECT value_json FROM state_rows
            WHERE collection = ? AND collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json) AND json_extract(value_json, '$.delivery.target.repository') = ?
            AND json_extract(value_json, '$.delivery.target.branch') = ?
            AND json_extract(value_json, '$.delivery.disposition') = 'owner'
            ${query.active ? "AND json_extract(value_json, '$.delivery.active') = 1 AND json_extract(value_json, '$.delivery.disposition') = 'owner'" : ""}
            ORDER BY json_extract(value_json, '$.delivery.epoch') DESC LIMIT 1`).get(collection, query.repository, query.branch);
      if (!row) return [];
      const decoded = this.decodeRow(row.value_json, db);
      if (!decoded) throw new Error("invalid indexed pipeline row");
      return [this.options.clone(decoded)];
    });
    if (!("requestKey" in query)) rows.sort((a, b) =>
      Number((b as { delivery?: { epoch: number } }).delivery?.epoch ?? 0) - Number((a as { delivery?: { epoch: number } }).delivery?.epoch ?? 0));
    return rows[0] ?? null;
  }

  pipelineLookup(query: { requestKey: string } | { repository: string; branch: string; active?: boolean }): T | null {
    return this.lookupPipeline(this.readDb, query);
  }

  hasLaterArchivedDeliveryOwner(repository: string, branch: string, epoch: number, matches: (row: T) => boolean): boolean {
    if (this.options.collection !== "pipelines") throw new Error("delivery history requires the pipeline collection");
    const db = this.readDb;
    const rows = db.query<{ value_json: string }, [string, string, number]>(`
      SELECT value_json FROM state_rows INDEXED BY pipeline_delivery_history
      WHERE collection = 'pipelines_archive' AND collection IN ('pipelines', 'pipelines_archive') AND json_valid(value_json)
        AND json_extract(value_json, '$.delivery.target.repository') = ?
        AND json_extract(value_json, '$.delivery.target.branch') = ?
        AND json_extract(value_json, '$.delivery.epoch') > ?
        AND json_extract(value_json, '$.delivery.disposition') = 'owner'
    `).all(repository, branch, epoch);
    return rows.some(row => {
      const decoded = this.decodeRow(row.value_json, db);
      if (!decoded) throw new Error("invalid indexed pipeline owner");
      return matches(decoded);
    });
  }

  unclaimedPipelinePublications(): T[] {
    if (this.options.collection !== "pipelines") throw new Error("pipeline admission requires the pipeline collection");
    const accepted: T[] = [];
    let after = "";
    // Advance by raw keys even when an entire page is opaque. Otherwise sixteen
    // future records at the front starve every healthy publication behind them.
    while (accepted.length < 16) {
      const limit = 16 - accepted.length;
      const rows = this.readDb.query<{ row_key: string; value_json: string }, [string, number]>(`SELECT row_key, value_json FROM state_rows INDEXED BY pipeline_delivery_unclaimed
        WHERE collection = 'pipelines' AND json_valid(value_json) AND json_extract(value_json, '$.delivery') IS NULL
        AND json_extract(value_json, '$.publication') = 'remote-branch'
        AND json_extract(value_json, '$.state') NOT IN ('completed', 'closed')
        AND row_key > ? ORDER BY row_key LIMIT ?`).all(after, limit);
      for (const row of rows) {
        after = row.row_key;
        const decoded = this.decodeRow(row.value_json);
        if (!decoded && !this.options.preserveRejectedRecords) throw new Error("invalid legacy pipeline row");
        if (decoded) accepted.push(this.options.clone(decoded));
      }
      if (rows.length < limit) break;
    }
    return accepted;
  }

  loadReadonly(): readonly T[] {
    const context = this.refreshReadCache();
    this.readDb.exec("BEGIN");
    try {
      const meta = this.readVersion();
      const revision = meta.revision;
      const cache = this.reusableCache(meta);
      if (!cache) return this.commitReadCache(this.loadFull(meta), context);
      if (cache.revision === revision && cache.archiveClock === meta.archiveClock) {
        this.readDb.exec("COMMIT");
        this.assertReadContext(context);
        return cache.ordered;
      }

      const indexed = meta.archiveClock !== undefined && cache.archiveClock !== undefined
        ? this.archiveChanges(cache.archiveClock, meta.archiveClock, -1) : null;
      const changes = indexed ?? this.readDb.query<{ revision: number; row_key: string }, [string, number, number]>(`
        SELECT revision, row_key FROM state_changes
        WHERE collection = ? AND revision > ? AND revision <= ?
        ORDER BY revision, row_key
      `).all(this.options.collection, cache.revision, revision);
      if (!indexed) {
        // Both readers publish to the same slot. Never stamp a partial
        // journal with the current revision, even if its tail is intact.
        let through = cache.revision;
        for (const change of changes) {
          if (change.revision > through + 1) break;
          through = change.revision;
        }
        if (through !== revision) return this.commitReadCache(this.loadFull(meta), context);
      }
      if (!changes.length) return this.commitReadCache({ ...cache, ...meta }, context);
      this.options.onIncrementalReadSnapshot?.(revision);

      const changedKeys = [...new Set(changes.map((change) => change.row_key))];
      const rows = new Map<string, CollectionRow>();
      for (let start = 0; start < changedKeys.length; start += CHANGE_READ_CHUNK) {
        const chunk = changedKeys.slice(start, start + CHANGE_READ_CHUNK);
        const placeholders = chunk.map(() => "?").join(", ");
        const bindings = [this.options.collection, ...chunk] as SQLQueryBindings[];
        for (const row of this.readDb.query<CollectionRow, SQLQueryBindings[]>(`
          SELECT row_key, value_json, row_order, row_revision, controller_active
          FROM state_rows WHERE collection = ? AND row_key IN (${placeholders})
        `).all(...bindings)) rows.set(row.row_key, row);
      }
      const next = new Map(cache.records);
      let orderChanged = false;
      for (const key of changedKeys) {
        const row = rows.get(key);
        if (!row) {
          if (next.has(key)) orderChanged = true;
          next.delete(key);
          continue;
        }
        const held = next.get(key);
        if (!held || held.order !== row.row_order) orderChanged = true;
        if (!indexed && held?.rowRevision === row.row_revision) {
          next.set(key, { ...held, order: row.row_order, rowRevision: row.row_revision });
          continue;
        }
        const decoded = this.decodeRow(row.value_json);
        if (decoded === null) next.delete(key);
        else next.set(key, this.cachedRecord(row, decoded, meta.archiveClock));
      }
      const ordered = orderChanged
        ? this.createCache(meta, next)
        : this.createCacheWithOrder(meta, next, cache.orderedKeys);
      return this.commitReadCache(ordered, context);
    } catch (error) {
      rollbackQuietly(this.readDb);
      throw error;
    }
  }

  /** Move selected rows in bounded pages, each in one SQLite commit. Lease
      contention must yield: startup can hold the source lease while awaiting
      an RPC on this same event loop. A synchronous wait starves its release. */
  async moveMatchingTo(
    target: SqliteStateCollection<T>,
    predicate: (record: T) => boolean,
    options: { beforeCommit?: () => void } = {},
  ): Promise<number> {
    if (target === this || target.filename !== this.filename) {
      throw new Error("atomic state moves require two collections in one database");
    }
    assertSqliteWriteAuthority(this.filename);
    const throughOrder = this.readDb.query<{ last: number }, [string]>(
      "SELECT COALESCE(MAX(row_order),-1) AS last FROM state_rows WHERE collection=?").get(this.options.collection)!.last;
    let movedTotal = 0, afterOrder = -1, afterKey = "";
    for (;;) {
      let page: CollectionRow[] = [];
      const ordered = [this, target].sort((left, right) => left.options.collection.localeCompare(right.options.collection));
      const leases = new Map<SqliteStateCollection<T>, string>();
      try {
        for (const collection of ordered) leases.set(collection, await collection.acquireLease());
        const moved = await withViewerOperation("pipelines.controller-checkpoint", () => stateTransactionAsync(this.filename, this.options.collection, db => {
          assertSqliteWriteAuthority(this.filename);
          this.assertLease(db, leases.get(this)!);
          target.assertLease(db, leases.get(target)!);
          const sourceRows = db.query<CollectionRow, [string, number, number, string, number]>(`
            SELECT row_key, value_json, row_order, row_revision, controller_active
            FROM state_rows WHERE collection = ? AND row_order >= ? AND (row_order > ? OR row_key > ?) AND row_order <= ?
            ORDER BY row_order, row_key LIMIT 16
          `).all(this.options.collection, afterOrder, afterOrder, afterKey, throughOrder);
          page = sourceRows;
          const selected = sourceRows.flatMap((row) => {
            const decoded = this.decodeRow(row.value_json, db);
            return decoded !== null && predicate(decoded) ? [{ row, record: decoded }] : [];
          });
          if (selected.length === 0) return 0;
          for (const entry of selected) target.validate(entry.record);

          const sourceRevision = this.collectionMeta(db)!.revision + 1;
          const targetMeta = target.collectionMeta(db)!;
          const targetRows = new Map(selected.flatMap(({ record }) => {
            const held = db.query<CollectionRow, [string, string]>(`SELECT row_key,value_json,row_order,row_revision,controller_active
              FROM state_rows WHERE collection=? AND row_key=?`).get(target.options.collection,target.options.key(record));
            return held ? [[held.row_key,held] as const] : [];
          }));
          let targetOrder = db.query<{ last: number }, [string]>(
            "SELECT COALESCE(MAX(row_order),-1) AS last FROM state_rows WHERE collection=?").get(target.options.collection)!.last + 1;
          const targetPrepared = selected.map(({ record }) => {
            const key = target.options.key(record);
            const valueJson = JSON.stringify(record);
            const controllerActive = target.options.controllerActive?.(record) === false ? 0 : 1;
            target.assertRowWritable(db, key);
            const held = targetRows.get(key);
            return { key, valueJson, controllerActive, held, order: held?.row_order ?? targetOrder++ };
          });
          const targetChanged = targetPrepared.filter((entry) => (
            entry.held?.value_json !== entry.valueJson
            || entry.held.controller_active !== entry.controllerActive
          ));
          const targetRevision = targetChanged.length > 0 ? targetMeta.revision + 1 : targetMeta.revision;
          const upsert = db.query(`
            INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(collection, row_key) DO UPDATE SET
              value_json = excluded.value_json,
              row_revision = excluded.row_revision,
              controller_active = excluded.controller_active
          `);
          const change = db.query(`
            INSERT INTO state_changes(collection, revision, row_key, operation)
            VALUES (?, ?, ?, ?)
          `);
          for (const entry of targetChanged) {
            upsert.run(target.options.collection, entry.key, entry.valueJson, entry.order, targetRevision, entry.controllerActive);
            change.run(target.options.collection, targetRevision, entry.key, "upsert");
          }
          const remove = db.query("DELETE FROM state_rows WHERE collection = ? AND row_key = ?");
          for (const { row } of selected) {
            remove.run(this.options.collection, row.row_key);
            change.run(this.options.collection, sourceRevision, row.row_key, "delete");
          }
          db.query("UPDATE state_collections SET revision = ? WHERE collection = ?")
            .run(sourceRevision, this.options.collection);
          if (targetChanged.length > 0) {
            db.query("UPDATE state_collections SET revision = ? WHERE collection = ?")
              .run(targetRevision, target.options.collection);
          }
          this.pruneChanges(db, sourceRevision);
          if (targetChanged.length > 0) target.pruneChanges(db, targetRevision);
          options.beforeCommit?.();
          return selected.length;
        }));
        if (moved > 0) {
          secureDatabaseFiles(this.filename);
          this.invalidateAfterCommit();
          target.invalidateAfterCommit();
        }
        movedTotal += moved;
      } finally {
        for (const collection of [...ordered].reverse()) {
          const lease = leases.get(collection);
          if (lease) await collection.releaseLease(lease);
        }
      }
      const last = page.at(-1);
      if (!last || page.length < 16) return movedTotal;
      afterOrder = last.row_order; afterKey = last.row_key;
      await yieldToRuntime();
    }
  }

  replaceSync(records: readonly T[], options: {
    mergeOmitted?: boolean;
    deleteKeys?: readonly string[];
    beforePersist?: (records: readonly T[]) => void;
  } = {}): void {
    assertSqliteWriteAuthority(this.filename);
    const lease = this.acquireLeaseSync();
    try {
      withStateWriter(this.filename, (db) => withImmediateTransaction(db, this.options.busyMessage, () => {
        options.beforePersist?.(records);
        this.persistReplacement(lease, records, options.mergeOmitted === true, options.deleteKeys ?? [], undefined, undefined, undefined, db);
      }, this.options.collection));
    } finally {
      this.releaseLeaseSync(lease);
    }
  }

  /** `fenceOwner` also admits the release that owns an active rollback fence,
      for the legacy reconcile its own demotion checkpoint runs (#1870).
      `appendKeys` names changed rows that move to the end of the collection
      order instead of keeping their held position. */
  patchSync<C = never>(
    prepare: (db: Database) => { records: readonly T[]; deleteKeys?: readonly string[]; appendKeys?: readonly string[]; companion?: CompanionPatch<C> },
    options: {
      fenceOwner?: boolean;
      companion?: SqliteStateCollection<C>;
      afterPersist?: (db: Database) => void;
      /** `process`: the commit survives the process ending but not a power
          loss, and does not wait for the disk. For a store whose legacy file
          was appended or renamed into place without an fsync, it keeps that
          store's durability and keeps the disk off the caller's thread. Any
          later commit that waits for the disk carries it there too. */
      durability?: "disk" | "process";
    } = {},
  ): void {
    const authorize = options.fenceOwner
      ? () => {
        if (!assertCheckpointFence(this.filename)) assertSqliteInitializationAuthority(this.filename, true);
      }
      : () => assertSqliteWriteAuthority(this.filename);
    authorize();
    const companion = options.companion;
    if (companion && (companion === (this as unknown) || companion.filename !== this.filename)) {
      throw new Error("a companion write needs another collection of the same database");
    }
    /* Both leases, taken in collection-name order like `moveMatchingTo`, so
       the prepare step reads both collections as committed. */
    const first = companion && companion.options.collection < this.options.collection ? companion : null;
    const companionLease = first ? first.acquireLeaseSync() : null;
    let ownLease: string | null = null;
    let laterLease: string | null = null;
    try {
      ownLease = this.acquireLeaseSync();
      if (companion && !first) laterLease = companion.acquireLeaseSync();
      const commitDurability = options.durability === "process"
        ? withProcessDurability
        : <R>(_db: Database, operation: () => R) => operation();
      withStateWriter(this.filename, (db) => commitDurability(db, () => withImmediateTransaction(db, this.options.busyMessage, () => {
        const patch = prepare(db);
        const companionWrite = companion && patch.companion
          ? { collection: companion, lease: (companionLease ?? laterLease)!, ...patch.companion }
          : undefined;
        this.persistReplacement(ownLease!, patch.records, true, patch.deleteKeys ?? [], authorize, new Set(patch.appendKeys ?? []),
          companionWrite as (CompanionPatch<unknown> & { collection: SqliteStateCollection<unknown>; lease: string }) | undefined, db);
        options.afterPersist?.(db);
      }, this.options.collection)));
    } finally {
      if (laterLease) companion!.releaseLeaseSync(laterLease);
      if (ownLease) this.releaseLeaseSync(ownLease);
      if (companionLease) first!.releaseLeaseSync(companionLease);
    }
  }

  async replace(records: readonly T[], options: Parameters<SqliteStateCollection<T>["replaceSync"]>[1] = {}): Promise<void> {
    await waitForStateLock("state.replace", () => this.replaceSync(records, options), { subject: this.options.collection });
  }

  async patch<C = never>(prepare: () => { records: readonly T[]; deleteKeys?: readonly string[]; appendKeys?: readonly string[]; companion?: CompanionPatch<C> }, options: { fenceOwner?: boolean; companion?: SqliteStateCollection<C> } = {}): Promise<void> {
    await waitForStateLock("state.patch", () => this.patchSync(prepare, options), { subject: this.options.collection });
  }

  /** Upserts across any number of collections of one database in a single
      SQLite transaction: the companion write generalised. Leases are taken in
      collection-name order, like `patchSync`, so two such writers cannot
      deadlock. `beforeCommit` runs inside the transaction after every merge;
      a throw there rolls every collection back. */
  static commitPatchesSync(
    patches: readonly { collection: SqliteStateCollection<unknown>; records: readonly unknown[]; deleteKeys?: readonly string[] }[],
    options: {
      /** Runs first inside the transaction, with the committed revision and row
          count of any collection; a throw rolls back before anything is written. */
      beforeMerge?: (read: { revision(collection: string): number | null; rows(collection: string): number }) => void;
      beforeCommit?: () => void;
      busyMessage?: string;
    } = {},
  ): void {
    if (!patches.length) return;
    const filename = patches[0]!.collection.filename;
    const names = new Set<string>();
    for (const patch of patches) {
      if (patch.collection.filename !== filename) throw new Error("a combined state write needs collections of one database");
      if (names.has(patch.collection.options.collection)) throw new Error(`duplicate collection in a combined state write: ${patch.collection.options.collection}`);
      names.add(patch.collection.options.collection);
    }
    assertSqliteWriteAuthority(filename);
    const ordered = [...patches].sort((a, b) => a.collection.options.collection.localeCompare(b.collection.options.collection));
    const leases: { collection: SqliteStateCollection<unknown>; token: string }[] = [];
    try {
      for (const patch of ordered) leases.push({ collection: patch.collection, token: patch.collection.acquireLeaseSync() });
      let changed = false;
      withStateWriter(filename, (db) => {
        withImmediateTransaction(db, options.busyMessage ?? "state is busy", () => {
          assertSqliteWriteAuthority(filename);
          options.beforeMerge?.({
            revision: collection => db.query<{ revision: number }, [string]>("SELECT revision FROM state_collections WHERE collection = ?").get(collection)?.revision ?? null,
            rows: collection => db.query<{ count: number }, [string]>("SELECT COUNT(*) AS count FROM state_rows WHERE collection = ?").get(collection)?.count ?? 0,
          });
          for (const [index, patch] of ordered.entries()) {
            if (patch.collection.mergeRows(db, leases[index]!.token, patch.records, patch.deleteKeys ?? [])) changed = true;
          }
          options.beforeCommit?.();
        });
      });
      if (changed) {
        secureDatabaseFiles(filename);
        for (const patch of ordered) patch.collection.invalidateAfterCommit();
      }
    } finally {
      for (const lease of leases.reverse()) lease.collection.releaseLeaseSync(lease.token);
    }
  }

  /** One prepared, indexed revision reader per in-flight pipeline operation.
      Check the file fence before reusing its statement, as openCurrentDatabase
      does before preparing one. A swap rebinds it to the replacement inode. */
  pipelineRecordVersionReader(rowKey: string, authority: () => unknown = () => this.options.decodeAuthority?.()): () => string {
    const marker = databaseSwapMarker(this.filename);
    let boundIdentity: string | null | undefined;
    let read: (() => { hot: number | null; archive: number | null; recovery: number | null } | null) | undefined;
    let previous: { identity: string | null; hot: number | null; archive: number | null; recovery: number | null; authority: unknown } | undefined;
    let token = "";
    return () => {
      const identity = databaseFileIdentity(this.filename);
      if (fs.existsSync(marker) && databaseSwapInProgress(this.filename)) throw new DatabaseReplacedError("pipeline state is being restored; try again");
      if (!read || boundIdentity !== identity) {
        const statement = this.readDb.query<{ hot: number | null; archive: number | null; recovery: number | null }, [string, string]>(`
          SELECT (SELECT row_revision FROM state_rows WHERE collection = 'pipelines' AND row_key = ?) AS hot,
                 (SELECT row_revision FROM state_rows WHERE collection = 'pipelines_archive' AND row_key = ?) AS archive,
                 (SELECT revision FROM state_collections WHERE collection = 'worktree_recovery') AS recovery`);
        read = () => statement.get(rowKey, rowKey);
        boundIdentity = identity;
      }
      const row = read(), currentAuthority = authority();
      if (!previous || previous.identity !== identity || previous.hot !== row?.hot
        || previous.archive !== row?.archive || previous.recovery !== row?.recovery || previous.authority !== currentAuthority) {
        previous = { identity, hot: row?.hot ?? null, archive: row?.archive ?? null, recovery: row?.recovery ?? null, authority: currentAuthority };
        token = JSON.stringify(previous);
      }
      return token;
    };
  }

  /** Each row's last-written collection revision, by row key. */
  rowRevisions(): Map<string, number> {
    return new Map(this.readDb.query<Pick<CollectionRow, "row_key" | "row_revision">, [string]>(
      "SELECT row_key, row_revision FROM state_rows WHERE collection = ?",
    ).all(this.options.collection).map((row) => [row.row_key, row.row_revision] as const));
  }

  withSnapshotSync<R>(read: (records: readonly T[]) => R): R {
    const lease = this.acquireLeaseSync();
    try {
      return read(this.snapshot());
    } finally {
      this.releaseLeaseSync(lease);
    }
  }

  async mutate<R>(
    operation: (records: T[], persist: (records?: readonly T[], withCommit?: StateCommitFence) => Promise<void>) => Promise<R> | R,
    beforePersist?: (context: StateMutationContext<T>) => void,
    controllerOnly = false,
    lockWaitMs?: number,
    observeHold?: (heldMs: number) => void,
    keys?: readonly string[],
  ): Promise<R> {
    assertSqliteWriteAuthority(this.filename);
    const lease = await this.acquireLease(lockWaitMs);
    const acquiredAt = durableHolds.get(lease)!.start;
    try {
      const source = keys ? keys.flatMap(key => { const row = this.get(key); return row ? [row] : []; })
        : controllerOnly ? this.loadControllerReadonly() : this.loadReadonly();
      const session = this.track(source);
      return await awaitLeasedOperation("state.mutation-callback", () => operation(session.records, async (records, withCommit) => {
        await stateTransactionAsync(this.filename, this.options.collection,
          db => this.persistSession(lease, session, beforePersist, records, db), apply => apply(), withCommit);
      }));
    } finally {
      await this.releaseLease(lease);
      observeHold?.(performance.now() - acquiredAt);
    }
  }

  /** Controller I/O runs on a detached snapshot. Each checkpoint takes only
      the write lease and verifies the rows it will replace. Reservations still
      become durable at persist(), before their existing actuation paths run.
      Explicit-only callers omit comparison baselines and must name every row
      they checkpoint. Ordinary callers retain implicit dirty-row checkpoints. */
  async reconcileSnapshot<R>(
    operation: (records: T[], persist: (records?: readonly T[]) => Promise<void>, assertCurrent: (record: T) => void) => Promise<R> | R,
    observeHold?: (heldMs: number) => void,
    explicitOnly = false,
    keys?: readonly string[],
  ): Promise<R> {
    assertSqliteWriteAuthority(this.filename);
    const authority = this.options.decodeAuthority?.();
    const identity = databaseFileIdentity(this.filename);
    const expected = new Map<string, number>();
    const session = this.track(await this.prepareControllerSnapshot(expected, keys), explicitOnly, true);
    // A synchronous callback may filter all selected rows before its first
    // await. Finish their independent copies in bounded slices beforehand.
    await forEachCooperatively(session.records, () => undefined, { batchSize: 4, timeBudgetMs: 16 });
    if (this.options.decodeAuthority?.() !== authority) throw new StateSnapshotChangedError();
    if (databaseFileIdentity(this.filename) !== identity) throw new StateSnapshotChangedError();
    const rowRevision = (key: string) => sharedStateReadonlyDatabase(this.filename).query<{ row_revision: number }, [string, string]>(
      "SELECT row_revision FROM state_rows WHERE collection = ? AND row_key = ?",
    ).get(this.options.collection, key)?.row_revision;
    const assertCurrent = (record: T) => {
      assertOperationLease();
      const key = this.options.key(record);
      if (!expected.has(key) || (keys !== undefined && this.options.decodeAuthority?.() !== authority) || databaseFileIdentity(this.filename) !== identity
        || rowRevision(key) !== expected.get(key)) throw new StateSnapshotChangedError();
    };
    for (const record of session.records) assertCurrent(record);
    return operation(session.records, async records => {
      // Defer a controller pass behind an admitted logical writer. Once its
      // lease is held, SQLite admission yields and rechecks every dirty row.
      let lease: string;
      try { lease = await this.acquireLease(0); }
      catch (error) {
        if (error instanceof FileTransactionBusyError) throw new StateSnapshotChangedError();
        throw error;
      }
      const acquiredAt = durableHolds.get(lease)!.start;
      const committed: string[] = [];
      try {
        await withViewerOperation("pipelines.controller-checkpoint", () => stateTransactionAsync(this.filename, this.options.collection, db => performanceSpans.sync("state.checkpoint", () => this.persistSession(lease, session, context => {
          if (context.structural) throw new Error("controller snapshots cannot replace the collection");
          for (const record of context.dirtyRecords) {
            assertCurrent(record);
            committed.push(this.options.key(record));
          }
        }, records, db)), apply => apply()));
        for (const key of committed) {
          const current = rowRevision(key);
          if (current !== undefined) expected.set(key, current);
        }
      } finally {
        await this.releaseLease(lease);
        observeHold?.(performance.now() - acquiredAt);
      }
    }, assertCurrent);
  }

  checkpointMirror(write: (records: readonly T[], revision: number, schemaVersion: number) => void): void {
    const lease = this.acquireLeaseSync();
    try {
      assertCheckpointFence(this.filename);
      const records = this.mirrorSnapshot();
      write(records, this.revision(), this.collectionMeta()!.schema_version);
    } finally {
      this.releaseLeaseSync(lease);
    }
  }

  checkpointMirrorForDemotion(write: (records: readonly T[], revision: number, schemaVersion: number) => void, maxAttempts = 2): number {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      let checkpointRevision = -1;
      let checkpointSchema = -1;
      this.checkpointMirror((records, revision, schemaVersion) => {
        checkpointRevision = revision; checkpointSchema = schemaVersion;
        write(records, revision, schemaVersion);
      });
      if (this.revision() === checkpointRevision && this.collectionMeta()!.schema_version === checkpointSchema) return checkpointRevision;
    }
    throw new Error(`${this.options.collection} rollback checkpoint did not converge`);
  }

  async checkpointMirrorForDemotionAsync(write: (records: readonly T[], revision: number, schemaVersion: number) => void, maxAttempts = 2): Promise<number> {
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const lease = await this.acquireLease();
      let revision: number, schemaVersion: number;
      try {
        assertCheckpointFence(this.filename);
        const records = this.mirrorSnapshot();
        revision = this.revision(); schemaVersion = this.collectionMeta()!.schema_version;
        write(records, revision, schemaVersion);
      } finally {
        await this.releaseLease(lease);
      }
      if (this.revision() === revision && this.collectionMeta()!.schema_version === schemaVersion) return revision;
    }
    throw new Error(`${this.options.collection} rollback checkpoint did not converge`);
  }

  /** Rollback mirrors include opaque records; controller snapshots exclude them. */
  private mirrorSnapshot(): readonly T[] {
    if (!this.options.preserveRejectedRecords) return this.snapshot();
    const rows = this.readDb.query<{ value_json: string }, [string]>(
      "SELECT value_json FROM state_rows WHERE collection = ? ORDER BY row_order, row_key",
    ).all(this.options.collection);
    const records = rows.map((row) => {
      this.decodeRow(row.value_json); // strict parse before publication
      return parseSqliteJson(row.value_json, this.readDb) as T;
    });
    return rememberRecordBytes(records, rows.map((row) => row.value_json), (record) => this.options.decode(record) !== null);
  }

  private collectionMeta(db = this.readDb): CollectionMeta | null {
    return db.query<CollectionMeta, [string]>(
      "SELECT revision, schema_version, change_floor FROM state_collections WHERE collection = ?",
    ).get(this.options.collection) ?? null;
  }

  private decodeRow(valueJson: string, db = this.readDb): T | null {
    try {
      const decoded = this.options.decode(parseSqliteJson(valueJson, db) as unknown);
      if (decoded === null && this.options.strictDecode && !this.options.preserveRejectedRecords) {
        throw new Error(`${this.options.collection} SQLite row is malformed`);
      }
      return decoded;
    } catch (error) {
      if (this.options.strictDecode || this.options.preserveRejectedRecords) {
        throw this.options.decodeError?.(error) ?? error;
      }
      this.options.onDecodeError?.(error);
      return null;
    }
  }

  private loadControllerReadonly(): readonly T[] {
    return this.readDb.query<Pick<CollectionRow, "value_json">, [string]>(`
      SELECT value_json FROM state_rows
      WHERE collection = ? AND controller_active = 1
      ORDER BY row_order, row_key
    `).all(this.options.collection).flatMap((row) => {
      const decoded = this.decodeRow(row.value_json);
      return decoded === null ? [] : [decoded];
    });
  }

  /** Indexed pages contain only selected headers. Unchanged history keeps its
      decoded value; payload reads and decoding yield without holding a lease
      or a read transaction. The outer revision check refuses a mixed snapshot. */
  private async prepareControllerSnapshot(expected: Map<string, number>, keys?: readonly string[]): Promise<readonly T[]> {
    const identity = databaseFileIdentity(this.filename);
    const authority = this.options.decodeAuthority?.();
    const records: T[] = [];
    let order = -1, key = "";
    for (;;) {
      // The pipeline scheduler already selected these exact keys from its
      // durable obligation index. Older writers could mark a settled close
      // inactive while it still held unconfirmed hosts. Do not let that stale
      // optimization veto its bounded recovery window. Unscoped reads retain
      // the active-row index; row revisions still fence every checkpoint.
      const rows = withViewerOperation("pipelines.controller-read", () => sharedStateReadonlyDatabase(this.filename).query<
        Pick<CollectionRow, "row_key" | "row_order" | "row_revision">, SQLQueryBindings[]>(`
        SELECT row_key, row_order, row_revision FROM state_rows
        ${keys ? "INDEXED BY sqlite_autoindex_state_rows_1" : ""}
        WHERE collection = ? ${keys && this.options.collection === "pipelines" ? "" : "AND controller_active = 1"} AND row_order >= ?
          AND (row_order > ? OR row_key > ?)
          ${keys ? "AND row_key IN (SELECT value FROM json_each(?))" : ""}
        ORDER BY row_order, row_key LIMIT ?
      `).all(this.options.collection, order, order, key, ...(keys ? [JSON.stringify(keys)] : []), 16));
      if (!rows.length) break;
      let sliceStarted = performance.now();
      for (let index = 0; index < rows.length; index++) {
        const row = rows[index]!;
        const value = this.controllerRow(row.row_key, row.row_revision);
        if (value !== null) { records.push(value); expected.set(row.row_key, row.row_revision); }
        order = row.row_order; key = row.row_key;
        if (index + 1 < rows.length && performance.now() - sliceStarted >= 16) {
          await yieldToRuntime(); sliceStarted = performance.now();
        }
      }
      if (rows.length < 16) break;
      await yieldToRuntime();
    }
    // Drop rows that left the controller set; never retain inactive history.
    if (databaseFileIdentity(this.filename) !== identity || this.options.decodeAuthority?.() !== authority) {
      throw new StateSnapshotChangedError();
    }
    return records;
  }

  private loadFull(version: ReadVersion): CollectionCache<T> {
    const records = new Map<string, CachedRecord<T>>();
    for (const row of this.readDb.query<CollectionRow, [string]>(`
      SELECT row_key, value_json, row_order, row_revision
      FROM state_rows WHERE collection = ? ORDER BY row_order, row_key
    `).iterate(this.options.collection)) {
      const decoded = this.decodeRow(row.value_json);
      if (decoded === null) continue;
      records.set(row.row_key, this.cachedRecord(row, decoded, version.archiveClock));
    }
    return this.createCache(version, records);
  }

  /** What the read cache keeps for one decoded row. */
  private cachedRecord(row: Pick<CollectionRow, "row_key" | "value_json" | "row_order" | "row_revision">, value: T, archiveClock?: number): CachedRecord<T> {
    let sourceBytes = row.value_json.length * 2;
    const bound = this.options.deferTextLongerThan;
    if (bound !== undefined) {
      // The accessors keep the key, revision and database identity, never the
      // row's JSON text.
      const key = row.row_key;
      const version = { rowRevision: row.row_revision, identity: this.cacheIdentity, archiveClock };
      sourceBytes += this.options.retainProjection?.(value) ?? 0;
      const { released, deferred } = deferLongText(value, bound, {
        built: () => this.textSource(key, version),
        current: () => this.textSource(key, null),
        moved: error => error instanceof StateSnapshotChangedError,
      });
      sourceBytes += deferred * DEFERRED_TEXT_ACCESSOR_BYTES - released;
    }
    return { sourceBytes, value, order: row.row_order, rowRevision: row.row_revision };
  }

  /** The complete decoded row a deferred text belongs to: one keyed read,
      named `state.deferred-text` in read attribution. Rows stay decoded up to
      a byte budget, so the texts of one record share one read and a walk over
      several records returns to decoded rows. A cached record names the row
      revision and the database file it was built from; a row written since,
      or the same key in a replaced database, does not answer for it. A null
      revision asks for the row as stored now. */
  private textSource(rowKey: string, version: TextVersion | null): T {
    const held = this.textSources.get(rowKey);
    if (version && databaseFileIdentity(this.filename) !== version.identity) throw new StateSnapshotChangedError();
    // A raw rewrite or delete/reinsert can reuse row_revision. Check the
    // trigger's key revision even for a memo hit. On a miss read it in the
    // same statement as the payload so a racing rewrite cannot substitute it.
    const clock = version?.archiveClock;
    if (version && held?.version === version) {
      if (clock !== undefined && this.readDb.query(
        "SELECT 1 FROM pipeline_evidence_rows WHERE collection=? AND row_key=? AND revision>?",
      ).get(this.options.collection, rowKey, clock)) throw new StateSnapshotChangedError();
      this.textSources.delete(rowKey);
      this.textSources.set(rowKey, held);
      return held.value;
    }
    const row = readAttribution.sync("state.deferred-text", () => this.readDb.query<
      { value_json: string; row_revision: number; generation: number | null }, [string, string]>(`
        SELECT r.value_json, r.row_revision, ${clock === undefined ? "NULL" : "e.revision"} AS generation
        FROM state_rows r ${clock === undefined ? "" : "LEFT JOIN pipeline_evidence_rows e USING(collection, row_key)"}
        WHERE r.collection = ? AND r.row_key = ?
      `).get(this.options.collection, rowKey));
    if (!row || (version && row.row_revision !== version.rowRevision)
      || (clock !== undefined && row.generation !== null && row.generation > clock)) throw new StateSnapshotChangedError();
    const value = this.decodeRow(row.value_json);
    if (value === null) throw new StateSnapshotChangedError();
    if (!version) return value;
    if (held) { this.textSourceBytes -= held.bytes; this.textSources.delete(rowKey); }
    const bytes = row.value_json.length * 2;
    this.textSources.set(rowKey, { version, value, bytes });
    this.textSourceBytes += bytes;
    while (this.textSourceBytes > DEFERRED_TEXT_ROW_BYTES && this.textSources.size > 1) {
      const [oldest, evicted] = this.textSources.entries().next().value!;
      this.textSources.delete(oldest);
      this.textSourceBytes -= evicted.bytes;
    }
    this.textSourceTelemetry.set(this.textSources.size, this.textSourceBytes);
    return value;
  }

  private createCache(version: ReadVersion, records: Map<string, CachedRecord<T>>): CollectionCache<T> {
    const entries = [...records.entries()]
      .sort((left, right) => left[1].order - right[1].order || left[0].localeCompare(right[0]));
    const orderedKeys = entries.map((entry) => entry[0]);
    const ordered = entries.map((entry) => entry[1].value);
    return { ...version, records, orderedKeys, ordered };
  }

  private createCacheWithOrder(
    version: ReadVersion,
    records: Map<string, CachedRecord<T>>,
    orderedKeys: readonly string[],
  ): CollectionCache<T> {
    const ordered = orderedKeys.flatMap((key) => {
      const held = records.get(key);
      return held ? [held.value] : [];
    });
    return { ...version, records, orderedKeys, ordered };
  }

  private invalidateAfterCommit(): void {
    this.revisionCache = null;
  }

  private track(records: readonly T[], explicitOnly = false, controller = false): MutationSession<T> {
    const materialized = new Map<number, TrackedRoot<T>>();
    const tracked = [...records];
    const session: MutationSession<T> = { records: [], rawRecords: tracked, materialized, structural: false, explicitOnly };
    const indexOf = (property: string | symbol): number | null => {
      if (typeof property !== "string" || !/^(?:0|[1-9][0-9]*)$/.test(property)) return null;
      const index = Number(property);
      return Number.isSafeInteger(index) ? index : null;
    };
    session.records = new Proxy(tracked, {
      get: (target, property, receiver) => {
        const index = indexOf(property);
        if (index === null || index >= target.length) return Reflect.get(target, property, receiver);
        if (!materialized.has(index)) {
          const materialize = () => {
            const clone = controller ? this.options.cloneController ?? this.options.clone : this.options.clone;
            const cloned = clone(target[index]!);
            target[index] = cloned;
            materialized.set(index, {
              originalKey: this.options.key(cloned),
              persistedJson: explicitOnly ? null : JSON.stringify(cloned),
              value: cloned,
            });
          };
          if (controller) withViewerOperation("pipelines.controller-materialize", materialize);
          else materialize();
        }
        return target[index];
      },
      set: (target, property, value) => {
        session.structural = true;
        const index = indexOf(property);
        if (index !== null) materialized.delete(index);
        return Reflect.set(target, property, value);
      },
      deleteProperty: (target, property) => {
        session.structural = true;
        const index = indexOf(property);
        if (index !== null) materialized.delete(index);
        return Reflect.deleteProperty(target, property);
      },
      defineProperty: (target, property, descriptor) => {
        session.structural = true;
        const index = indexOf(property);
        if (index !== null) materialized.delete(index);
        return Reflect.defineProperty(target, property, descriptor);
      },
    });
    return session;
  }

  private persistSession(
    ownerToken: string,
    session: MutationSession<T>,
    beforePersist: ((context: StateMutationContext<T>) => void) | undefined,
    explicitRecords: readonly T[] | undefined,
    db: Database,
  ): () => void {
    assertOperationLease();
    if (session.explicitOnly && !explicitRecords) throw new Error("explicit controller checkpoints require records");
    if (explicitRecords) {
      if (explicitRecords.length === 0) return () => {};
      beforePersist?.({ records: session.records, dirtyRecords: explicitRecords, structural: false });
      this.persistChangedRows(ownerToken, explicitRecords, db);
      return () => {
        const explicitKeys = new Set(explicitRecords.map((record) => this.options.key(record)));
        for (const tracked of session.materialized.values()) {
          const currentKey = this.options.key(tracked.value);
          if (explicitKeys.has(currentKey)) {
            tracked.originalKey = currentKey;
            tracked.persistedJson = session.explicitOnly ? null : JSON.stringify(tracked.value);
          }
        }
      };
    }
    const changed: T[] = [];
    if (session.structural) {
      for (const record of session.records) changed.push(record);
      beforePersist?.({ records: session.records, dirtyRecords: changed, structural: true });
      this.persistReplacement(ownerToken, changed, false, [], undefined, undefined, undefined, db);
      return () => {
        session.structural = false;
        session.materialized.clear();
        session.rawRecords.forEach((record, index) => session.materialized.set(index, {
          originalKey: this.options.key(record),
          persistedJson: JSON.stringify(record),
          value: record,
        }));
      };
    }
    for (const tracked of session.materialized.values()) {
      const currentKey = this.options.key(tracked.value);
      if (currentKey !== tracked.originalKey) {
        session.structural = true;
        return this.persistSession(ownerToken, session, beforePersist, undefined, db);
      }
      if (JSON.stringify(tracked.value) !== tracked.persistedJson) changed.push(tracked.value);
    }
    if (changed.length === 0) return () => {};
    beforePersist?.({ records: session.records, dirtyRecords: changed, structural: false });
    this.persistChangedRows(ownerToken, changed, db);
    return () => {
      for (const tracked of session.materialized.values()) {
        tracked.originalKey = this.options.key(tracked.value);
        tracked.persistedJson = JSON.stringify(tracked.value);
      }
    };
  }

  private validate(record: T): void {
    const key = this.options.key(record);
    if (!key) throw new Error(`refusing to persist an empty ${this.options.collection} row key`);
    this.options.validate?.(record);
  }

  private protectedRow(row: { value_json: string } | null | undefined, db: Database): boolean {
    return Boolean(row && this.options.preserveRejectedRecords && this.decodeRow(row.value_json, db) === null);
  }

  private assertRowWritable(db: Database, key: string): void {
    if (!this.options.preserveRejectedRecords) return;
    const row = db.query<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM state_rows WHERE collection = ? AND row_key = ?",
    ).get(this.options.collection, key);
    if (this.protectedRow(row, db)) throw new Error(`refusing to overwrite preserved ${this.options.collection} record: ${key}`);
  }

  private persistChangedRows(ownerToken: string, records: readonly T[], admittedDb?: Database): void {
    for (const record of records) this.validate(record);
    const persist = (db: Database) => {
      const write = () => {
        assertSqliteWriteAuthority(this.filename);
        this.assertLease(db, ownerToken);
        const meta = this.collectionMeta(db)!;
        const current = db.query<CollectionRow, [string, string]>(`
          SELECT row_key, value_json, row_order, row_revision, controller_active
          FROM state_rows WHERE collection = ? AND row_key = ?
        `);
        const prepared = records.map((record) => {
          const key = this.options.key(record);
          const valueJson = JSON.stringify(record);
          const controllerActive = this.options.controllerActive?.(record) === false ? 0 : 1;
          this.assertRowWritable(db, key);
          return { key, valueJson, controllerActive, row: current.get(this.options.collection, key) };
        });
        const actual = prepared.filter((entry) => (
          entry.row?.value_json !== entry.valueJson
          || entry.row.controller_active !== entry.controllerActive
        ));
        if (actual.length === 0) return null;
        const nextRevision = meta.revision + 1;
        const maxOrder = db.query<{ value: number }, [string]>(
          "SELECT COALESCE(MAX(row_order), -1) AS value FROM state_rows WHERE collection = ?",
        ).get(this.options.collection)?.value ?? -1;
        let appendOrder = maxOrder + 1;
        const upsert = db.query(`
          INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(collection, row_key) DO UPDATE SET
            value_json = excluded.value_json,
            row_revision = excluded.row_revision,
            controller_active = excluded.controller_active
        `);
        const change = db.query(`
          INSERT INTO state_changes(collection, revision, row_key, operation)
          VALUES (?, ?, ?, 'upsert')
        `);
        for (const entry of actual) {
          const order = entry.row?.row_order ?? appendOrder++;
          upsert.run(this.options.collection, entry.key, entry.valueJson, order, nextRevision, entry.controllerActive);
          change.run(this.options.collection, nextRevision, entry.key);
        }
        db.query("UPDATE state_collections SET revision = ? WHERE collection = ?")
          .run(nextRevision, this.options.collection);
        this.pruneChanges(db, nextRevision);
        return nextRevision;
      };
      const revision = admittedDb ? write() : withImmediateTransaction(db, this.options.busyMessage, write, this.options.collection);
      if (revision !== null) {
        secureDatabaseFiles(this.filename);
        this.invalidateAfterCommit();
      }
    };
    if (admittedDb) persist(admittedDb); else withStateWriter(this.filename, persist);
  }

  private persistReplacement(
    ownerToken: string,
    records: readonly T[],
    mergeOmitted: boolean,
    deleteKeys: readonly string[] = [],
    authorize: () => void = () => assertSqliteWriteAuthority(this.filename),
    appendKeys: ReadonlySet<string> = new Set(),
    companion?: CompanionPatch<unknown> & { collection: SqliteStateCollection<unknown>; lease: string },
    admittedDb?: Database,
  ): void {
    for (const record of records) this.validate(record);
    const seen = new Set<string>();
    for (const record of records) {
      const key = this.options.key(record);
      if (seen.has(key)) throw new Error(`duplicate ${this.options.collection} row key: ${key}`);
      seen.add(key);
    }
    const requestedDeletes = new Set(deleteKeys);
    if (requestedDeletes.size !== deleteKeys.length || [...requestedDeletes].some((key) => !key || seen.has(key))) {
      throw new Error(`invalid ${this.options.collection} row deletion`);
    }
    const persist = (db: Database) => {
      const write = () => {
        authorize();
        this.assertLease(db, ownerToken);
        const meta = this.collectionMeta(db)!;
        /* A patch compares only the rows it names. Reading the collection
           here made one changed task read every stored task inside the write
           transaction, and one rule read every rule (#3809). A replacement
           still needs the whole collection to find what it omits. */
        const current = new Map<string, CollectionRow>();
        if (mergeOmitted) {
          const touched = [...seen, ...requestedDeletes];
          for (let start = 0; start < touched.length; start += CHANGE_READ_CHUNK) {
            const chunk = touched.slice(start, start + CHANGE_READ_CHUNK);
            for (const row of db.query<CollectionRow, SQLQueryBindings[]>(`
              SELECT row_key, value_json, row_order, row_revision, controller_active
              FROM state_rows WHERE collection = ? AND row_key IN (${chunk.map(() => "?").join(", ")})
            `).all(this.options.collection, ...chunk)) current.set(row.row_key, row);
          }
        } else {
          for (const row of db.query<CollectionRow, [string]>(`
            SELECT row_key, value_json, row_order, row_revision, controller_active
            FROM state_rows WHERE collection = ?
          `).all(this.options.collection)) current.set(row.row_key, row);
        }
        for (const key of [...seen, ...requestedDeletes]) this.assertRowWritable(db, key);
        const protectedKeys = mergeOmitted ? new Set<string>()
          : new Set([...current].filter(([, row]) => this.protectedRow(row, db)).map(([key]) => key));
        const encoded = records.map((record, index) => ({
          key: this.options.key(record),
          valueJson: JSON.stringify(record),
          order: index,
          controllerActive: this.options.controllerActive?.(record) === false ? 0 : 1,
        }));
        const changed = encoded.filter((entry) => {
          const held = current.get(entry.key);
          return !held
            || held.value_json !== entry.valueJson
            || held.controller_active !== entry.controllerActive
            || (!mergeOmitted && held.row_order !== entry.order);
        });
        const deleted = mergeOmitted
          ? [...requestedDeletes].filter((key) => current.has(key))
          : [...current.keys()].filter((key) => !seen.has(key) && !protectedKeys.has(key));
        const companionChanged = companion ? companion.collection.mergeRows(db, companion.lease, companion.records, companion.deleteKeys ?? []) : false;
        if (changed.length === 0 && deleted.length === 0) return companionChanged ? meta.revision : null;
        const nextRevision = meta.revision + 1;
        const nextOrder = mergeOmitted
          ? db.query<{ last: number }, [string]>(
            "SELECT COALESCE(MAX(row_order), -1) AS last FROM state_rows WHERE collection = ?").get(this.options.collection)!.last + 1
          : 0;
        let appended = nextOrder;
        const upsert = db.query(`
          INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
          VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT(collection, row_key) DO UPDATE SET
            value_json = excluded.value_json,
            row_order = excluded.row_order,
            row_revision = excluded.row_revision,
            controller_active = excluded.controller_active
        `);
        const change = db.query(`
          INSERT INTO state_changes(collection, revision, row_key, operation)
          VALUES (?, ?, ?, ?)
        `);
        for (const entry of changed) {
          const held = current.get(entry.key);
          const order = mergeOmitted ? (appendKeys.has(entry.key) ? undefined : held?.row_order) ?? appended++ : entry.order;
          upsert.run(this.options.collection, entry.key, entry.valueJson, order, nextRevision, entry.controllerActive);
          change.run(this.options.collection, nextRevision, entry.key, "upsert");
        }
        const remove = db.query("DELETE FROM state_rows WHERE collection = ? AND row_key = ?");
        for (const key of deleted) {
          remove.run(this.options.collection, key);
          change.run(this.options.collection, nextRevision, key, "delete");
        }
        db.query("UPDATE state_collections SET revision = ? WHERE collection = ?")
          .run(nextRevision, this.options.collection);
        this.pruneChanges(db, nextRevision);
        return nextRevision;
      };
      const revision = admittedDb ? write() : withImmediateTransaction(db, this.options.busyMessage, write, this.options.collection);
      if (revision !== null) {
        secureDatabaseFiles(this.filename);
        this.invalidateAfterCommit();
        companion?.collection.invalidateAfterCommit();
      }
    };
    if (admittedDb) persist(admittedDb); else withStateWriter(this.filename, persist);
  }

  /** Upsert and delete rows of this collection inside a transaction another
      collection opened, under this collection's lease. Returns whether
      anything changed. */
  private mergeRows(db: Database, ownerToken: string, records: readonly T[], deleteKeys: readonly string[]): boolean {
    this.assertLease(db, ownerToken);
    for (const record of records) this.validate(record);
    const current = db.query<Pick<CollectionRow, "value_json" | "row_order" | "controller_active">, [string, string]>(
      "SELECT value_json, row_order, controller_active FROM state_rows WHERE collection = ? AND row_key = ?",
    );
    const upserts = records.flatMap((record) => {
      const key = this.options.key(record);
      const valueJson = JSON.stringify(record);
      this.assertRowWritable(db, key);
      const held = current.get(this.options.collection, key);
      return held?.value_json === valueJson ? [] : [{ key, valueJson, held, controllerActive: this.options.controllerActive?.(record) === false ? 0 : 1 }];
    });
    for (const key of deleteKeys) this.assertRowWritable(db, key);
    const deletes = deleteKeys.filter((key) => current.get(this.options.collection, key));
    if (!upserts.length && !deletes.length) return false;
    const revision = this.collectionMeta(db)!.revision + 1;
    let order = (db.query<{ value: number }, [string]>("SELECT COALESCE(MAX(row_order), -1) AS value FROM state_rows WHERE collection = ?")
      .get(this.options.collection)?.value ?? -1) + 1;
    const change = db.query("INSERT INTO state_changes(collection, revision, row_key, operation) VALUES (?, ?, ?, ?)");
    const upsert = db.query(`INSERT INTO state_rows(collection, row_key, value_json, row_order, row_revision, controller_active)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(collection, row_key) DO UPDATE SET
      value_json = excluded.value_json, row_revision = excluded.row_revision, controller_active = excluded.controller_active`);
    for (const entry of upserts) {
      upsert.run(this.options.collection, entry.key, entry.valueJson, entry.held?.row_order ?? order++, revision, entry.controllerActive);
      change.run(this.options.collection, revision, entry.key, "upsert");
    }
    const remove = db.query("DELETE FROM state_rows WHERE collection = ? AND row_key = ?");
    for (const key of deletes) {
      remove.run(this.options.collection, key);
      change.run(this.options.collection, revision, key, "delete");
    }
    db.query("UPDATE state_collections SET revision = ? WHERE collection = ?").run(revision, this.options.collection);
    this.pruneChanges(db, revision);
    return true;
  }

  private assertLease(db: Database, ownerToken: string): void {
    const lease = db.query<Pick<LeaseRow, "owner_token">, [string]>(
      "SELECT owner_token FROM state_leases WHERE collection = ?",
    ).get(this.options.collection);
    if (lease?.owner_token !== ownerToken) throw new StateLeaseLostError(this.options.busyMessage);
  }

  private pruneChanges(db: Database, revision: number): void {
    const cutoff = revision - CHANGE_RETENTION_REVISIONS;
    if (cutoff <= 0) return;
    db.query(`
      DELETE FROM state_changes WHERE rowid IN (
        SELECT rowid FROM state_changes
        WHERE collection = ? AND revision <= ?
        ORDER BY revision, row_key LIMIT ?
      )
    `).run(this.options.collection, cutoff, CHANGE_PRUNE_BATCH);
    db.query(`
      UPDATE state_collections SET change_floor = MAX(change_floor, ?)
      WHERE collection = ?
    `).run(cutoff, this.options.collection);
  }

  private tryAcquireLease(db: Database, ownerToken: string): true | StateLockHolder {
    assertOperationLease();
    try {
      db.exec("BEGIN IMMEDIATE");
      const held = db.query<LeaseRow, [string]>(`
        SELECT owner_token, owner_pid, owner_start_identity, acquired_at
        FROM state_leases WHERE collection = ?
      `).get(this.options.collection);
      const now = Date.now();
      if (held && !leaseIsStale(held, this.filename, this.options.collection, now)) {
        db.exec("ROLLBACK");
        return { kind: held.owner_pid === process.pid ? stateLockProcessKind() : "other-process",
          ageMs: Math.max(0, now - held.acquired_at) };
      }
      if (held) db.query("DELETE FROM state_leases WHERE collection = ?").run(this.options.collection);
      db.query(`
        INSERT INTO state_leases(collection, owner_token, owner_pid, owner_start_identity, acquired_at)
        VALUES (?, ?, ?, ?, ?)
      `).run(this.options.collection, ownerToken, process.pid, procBackend.processIdentity(process.pid), Date.now());
      performanceSpans.sync("state.lease-commit", () => db.exec("COMMIT"));
      noteWriterAdmitted();
      const start = performance.now();
      const operation = viewerLoopMonitor.current() ?? `${this.options.collection}.mutation`;
      const timer = setTimeout(() => {
        if (durableHolds.has(ownerToken)) console.warn("[state lease-hold]", {
          collection: this.options.collection, operation, heldMs: Math.round(performance.now() - start), inFlight: true,
        });
      }, 1001);
      timer.unref();
      durableHolds.set(ownerToken, { start, operation, collection: this.options.collection, timer });
      if (held) {
        finishDurableHold(held.owner_token, this.options.collection);
        if (now - held.acquired_at > STATE_LEASE_MAX_AGE_MS) console.warn(`[state lease] taking over ${this.options.collection} from pid ${held.owner_pid}, age ${now - held.acquired_at} ms`);
        const old = abandonedTokens(this.filename, this.options.collection)?.get(held.owner_token);
        if (old) forgetAbandoned(old);
      }
      return true;
    } catch (error) {
      rollbackQuietly(db);
      if (isBusyError(error)) throw new StateLockDeferredError("state.lease.sqlite");
      throw classifyStateError(error, `${this.options.collection} acquisition`);
    }
  }

  private acquireLeaseSync(_waitMs?: number): string {
    assertCheckpointFence(this.filename);
    return stateLockAttempt("state.lease", () => withStateWriter(this.filename, (db) => {
      const ownerToken = crypto.randomUUID();
      const acquired = withLeaseDurability(db, () => this.tryAcquireLease(db, ownerToken));
      if (acquired === true) return ownerToken;
      this.assertDiskHasSpace();
      throw new StateLockDeferredError("state.lease", "lease", acquired);
    }), this.options.collection);
  }

  private async acquireLease(waitMs?: number): Promise<string> {
    return waitForStateLock("state.lease", () => this.acquireLeaseSync(), { waitMs, subject: this.options.collection });
  }

  private assertDiskHasSpace(): void {
    const free = stateFreeBytes(path.dirname(this.filename));
    if (free !== null && free < STATE_DISK_FULL_FLOOR_BYTES) {
      const detail = `${this.options.collection} is held by a writer that cannot release it`;
      noteStateDiskFull(detail);
      throw new StateDiskFullError(detail);
    }
  }

  private releaseLeaseSync(ownerToken: string): void {
    const lease = { filename: this.filename, collection: this.options.collection, token: ownerToken, abandonedAt: Date.now() };
    try { deleteLease(lease); }
    catch (error) { abandonLease(lease, error); }
  }

  private async releaseLease(ownerToken: string): Promise<void> {
    this.releaseLeaseSync(ownerToken);
  }
}
