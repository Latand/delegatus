import { legatusReservationSchema } from "@/lib/monitor/seatAgendaSchema";
import { measureRegistryRead } from "./registryReadPerformance";
import { resolveConversationAlias, MISSING_DELIVERY_TRANSCRIPT, compareDeliveryAdmission, seatViewerMcpOwner, seatViewerMcpObservation, type RegistryConversation, type SeatTickConversation } from "./registry";
import { cacheCounter, MeasuredCache } from "@/lib/cacheTelemetry";
import { beginRegistryTransaction } from "./registryTransaction";
import { observeRegistryWriter } from "./registryWriter";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { nextSqliteRows, observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { applySqliteMemoryMap } from "@/lib/sqliteMemoryMap";
import { performanceSpans } from "@/lib/performanceSpans";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import fs from "node:fs";
import crypto from "node:crypto";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import type { Database as BunDatabase, SQLQueryBindings } from "bun:sqlite";

import { yieldToRuntime } from "@/lib/cooperative";
import { deepFreeze } from "@/lib/deepFreeze";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { databaseFileIdentity, DatabaseReplacedError, openCurrentDatabase } from "@/lib/state/currentDatabase";
import { recordBlockingWait, type BlockingWaitCorrelation } from "@/lib/blockingWaits";
import { normalizeProjectOwnership, type HeldDelivery, type ViewerConversationId } from "@/lib/accounts/migration/contracts";
import type { CarrierSource } from "@/lib/accounts/projectAccountsView";
import { agentStateMetricsForStorage, type AgentProjection, type AgentStateJournal, type AgentStateMetricsRow } from "@/lib/agentState/model";

/** Build the exact indexed cwd lookup used by worktree protection snapshots. */
export function buildWorktreeProtectionLookupQuery(source: string, collection: "entries" | "conversations",
  within: readonly string[]): { sql: string; bindings: string[] } {
  const cwd = `json_extract(value_json,'${collection === "entries" ? "$.cwd" : "$.generations[#-1].launchProfile.cwd"}')`;
  const branches = within.flatMap(() => [
    `SELECT row_key,value_json,row_order FROM ${source} WHERE collection=? AND ${cwd}=?`,
    `SELECT row_key,value_json,row_order FROM ${source} WHERE collection=? AND ${cwd}>=? AND ${cwd}<?`,
  ]);
  return {
    sql: branches.length ? `${branches.join(" UNION ALL ")} ORDER BY row_order`
      : `SELECT row_key,value_json,row_order FROM ${source} WHERE 0`,
    bindings: within.flatMap(directory => [collection, directory, collection, directory + path.sep,
      directory + String.fromCharCode(path.sep.charCodeAt(0) + 1)]),
  };
}

/** Non-enumerable per-transaction accessor attached to lazy `RegistryFile` views
 * so Antigravity `AgentProjection` rows persist in `registry_antigravity_agent_states`
 * inside the exact same SQLite transaction as `agentStateJournal` and
 * `agentStateMetrics`, while remaining invisible to older releases and JSON exports. */
export const ANTIGRAVITY_AGENT_STATES_ACCESS = Symbol.for("delegatus.antigravityAgentStatesAccess");

/** Non-enumerable container attached to JSON-backed `RegistryFile` views (`off`
 * and `dual-write` modes) so Antigravity projections persist atomically inside
 * `agent-registry.json` under top-level `antigravityAgentStates` (ignored by
 * older releases' `normalizeRegistry`) rather than in-memory or a sidecar file. */
export const ANTIGRAVITY_JSON_STATES = Symbol.for("delegatus.antigravityJsonStates");

export interface AntigravityAgentStatesView {
  get(subject: string): AgentProjection | undefined;
  page(after: string, limit: number): Array<[string, AgentProjection]>;
}

export interface AntigravityAgentStatesMutable extends AntigravityAgentStatesView {
  set(subject: string, projection: AgentProjection): void;
  delete(subject: string): void;
}

/** Keyed view/mutator over an in-memory map used by JSON-backed registry modes (`off` / `dual-write`). */
export function antigravityStatesHandleForRecord(
  record: Record<string, AgentProjection>,
): AntigravityAgentStatesMutable {
  return {
    get: (subject: string) => record[subject],
    page: (after: string, limit: number) => {
      if (limit <= 0) return [];
      return Object.keys(record)
        .filter((subject) => subject > after)
        .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
        .slice(0, limit)
        .map((subject) => [subject, record[subject]!] as [string, AgentProjection]);
    },
    set: (subject: string, projection: AgentProjection) => {
      record[subject] = projection;
    },
    delete: (subject: string) => {
      delete record[subject];
    },
  };
}

/** Persists Antigravity entries with `accountId: null` and sibling `antigravityAccountId`
 * so prior releases (which index `quotaObservations[engine][accountId]` over only 3 engines)
 * never throw on rollback while candidate readers restore `accountId` losslessly. */
export function registryEntryForStorage(
  entry: AgentRegistryEntry,
): AgentRegistryEntry & { antigravityAccountId?: string } {
  if (entry.key?.engine !== "antigravity" || typeof entry.accountId !== "string" || entry.accountId.length === 0) return entry;
  return { ...entry, accountId: null, antigravityAccountId: entry.accountId };
}

/** Persists Antigravity conversation generations with `accountId: null` and sibling
 * `antigravityAccountId` so prior releases never index `quotaObservations["antigravity"]`. */
export function registryConversationForStorage(
  conversation: RegistryConversation,
): RegistryConversation {
  if (conversation.engine !== "antigravity") return conversation;
  if (!conversation.generations.some((generation) => typeof generation.accountId === "string" && generation.accountId.length > 0)) return conversation;
  return {
    ...conversation,
    generations: conversation.generations.map((generation) =>
      typeof generation.accountId === "string" && generation.accountId.length > 0
        ? ({ ...generation, accountId: null, antigravityAccountId: generation.accountId } as RegistryConversation["generations"][number])
        : generation),
  };
}

function rowForStorage(collection: RowCollection, row: unknown): unknown {
  if (collection === "entries") return registryEntryForStorage(row as AgentRegistryEntry);
  if (collection === "conversations") return registryConversationForStorage(row as RegistryConversation);
  return row;
}

import { reboundAssembledMcpGrants, rowClaimsBeyondBaselineGrant, type McpGrantPolicy } from "./mcpAllowlist";
import { identityMaterializationFence } from "./identityMaterialization";
import type { AgentRegistryEntry, ConversationAuthorityFacts, McpCallerRegistryRows, RegistryFile, SeatChildrenAnchor, SeatChildrenPage, SnapshotSpawnProjection, SnapshotTitleConversationProjection } from "./registry";
import { sessionKeyId, type SessionKey } from "./sessionKey";
import { NativeCallerArtifacts } from "./nativeCallerArtifacts";
import { drainRegistryEndingChanges, endingInstant, OWNER_ENDINGS_CURSOR, prepareRegistryEndingsBatch, registryEndingChangesPending, registryEndingsPrepared, RETIRED_ENDING_TRIGGERS } from "./registryEndings";
import { receiptAdmissionSql, receiptGrantSql, deliveryCollection, deliveryHeaderSql, deliveryVersionObjects, deliveryVersionSql, installDeliveryVersions, type DeliveryCollection } from "./registryDeliveryVersions";
import { archiveCandidates, archiveInactiveRegistryRows, boundedArchiveCandidates, installRegistryArchive, orderedRecordsSql } from "./registryArchive";
import { observeSupersededArchive, retirementApproval, retirementDue, RETIREMENT_CYCLE_BATCHES, retireSupersededArchiveBatch, type RetirementObservation } from "./registryArchiveRetirement";
import { protectionConversation, protectionDelivery, protectionEntry, type WorktreeProtection } from "./worktreeProtection";

/** Whether every named table, view, index and trigger exists; a plain read. */
function sqliteObjectsExist(db: BunDatabase, names: readonly string[]): boolean {
  const existing = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
  return names.every(name => existing.has(name));
}

const LIVENESS_PROJECTION_OBJECTS = [
  "registry_liveness_entries", "registry_liveness_receipts",
  "registry_liveness_insert", "registry_liveness_update", "registry_liveness_delete",
] as const;

/** The archive schema and the triggers installed with it, in one startup transaction. */
function installRegistryArchiveSchema(db: BunDatabase): void {
  installRegistryArchive(db);
  installDeliveryVersions(db);
  // Older normalizers omit this field. Keep active namespace authority
  // until a current writer has proved and recorded its retirement.
  db.exec(`CREATE TRIGGER IF NOT EXISTS registry_signal_domain_update BEFORE UPDATE ON registry_rows
  WHEN OLD.collection='entries'
    AND json_type(OLD.value_json,'$.structuredHost.signalDomain')='object'
    AND COALESCE(json_extract(OLD.value_json,'$.structuredHost.signalDomain.retired'),0)!=1
    AND COALESCE(json_type(NEW.value_json,'$.structuredHost.signalDomain'),'missing')!='object'
  BEGIN SELECT RAISE(ABORT,'agent signal domain metadata requires a current reader'); END`);
  db.exec(`CREATE TRIGGER IF NOT EXISTS registry_signal_domain_delete BEFORE DELETE ON registry_rows
  WHEN OLD.collection='entries'
    AND json_type(OLD.value_json,'$.structuredHost.signalDomain')='object'
    AND COALESCE(json_extract(OLD.value_json,'$.structuredHost.signalDomain.retired'),0)!=1
  BEGIN SELECT RAISE(ABORT,'agent signal domain metadata requires a current reader'); END`);
}

/* What a complete archive installation leaves in `sqlite_master`, read once
   per process from an installation into an empty in-memory database: the
   check follows the installer, whatever statements it gains, without a second
   list of them here. */
let archiveSchemaObjects: { names: string[]; recordsView: string } | undefined;

/**
 * Whether this database already holds everything {@link installRegistryArchiveSchema}
 * would install, by a plain read. The installation runs in a write
 * transaction, so a registry that is already current would otherwise take the
 * write lock on every open to create nothing. The records view is compared by
 * its text: the conserving form damage leaves behind is rechecked under the
 * lock on every open, as before.
 */
function registryArchiveSchemaInstalled(db: BunDatabase, Database: typeof import("bun:sqlite").Database): boolean {
  if (!archiveSchemaObjects) {
    const empty = new Database(":memory:");
    try {
      empty.exec(`CREATE TABLE registry_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE registry_rows (collection TEXT NOT NULL, row_key TEXT NOT NULL, value_json TEXT NOT NULL, row_order INTEGER NOT NULL, PRIMARY KEY(collection, row_key));
        CREATE TABLE registry_grant_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, row_key TEXT NOT NULL);`);
      const base = new Set(empty.query<{ name: string }, []>("SELECT name FROM sqlite_master").all().map(row => row.name));
      installRegistryArchiveSchema(empty);
      const installed = empty.query<{ name: string; sql: string | null }, []>("SELECT name, sql FROM sqlite_master").all()
        .filter(row => !base.has(row.name) && !row.name.startsWith("sqlite_"));
      archiveSchemaObjects = {
        names: installed.map(row => row.name),
        recordsView: installed.find(row => row.name === "registry_records")?.sql ?? "",
      };
    } finally { empty.close(); }
  }
  if (!sqliteObjectsExist(db, archiveSchemaObjects.names)) return false;
  /* The installation also removes what earlier builds left: one such trigger is work for it. */
  if (RETIRED_ENDING_TRIGGERS.some(name => sqliteObjectsExist(db, [name]))) return false;
  return db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE type='view' AND name='registry_records'").get()?.sql
    === archiveSchemaObjects.recordsView;
}

/** Startup owns these transactions. Explicit statements also pass through the
 * writer observer; Bun's transaction callback API bypasses Database.exec. */
function withStartupTransaction<T>(db: BunDatabase, write: () => T): T {
  beginRegistryTransaction(db, true);
  try {
    const result = write();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try { db.exec("ROLLBACK"); } catch { /* preserve the migration failure */ }
    throw error;
  }
}

/** The collections the MCP grant decision reads and writes. Touching any one of
    them requires the decision to have run over ALL of them, because an entry or
    a receipt is only decidable against the conversations and lineage edges that
    attest to it (#739). */
const GRANT_COLLECTIONS = new Set(["entries", "receipts", "conversations", "lineageEdges"]);
const SNAPSHOT_SPAWN_ALIAS_LIMIT = 64;
const SNAPSHOT_TITLE_CONVERSATION_LIMIT = 2_000;
const SNAPSHOT_TITLE_OWNED_PATH_LIMIT = 128;
const WRITER_SNAPSHOT_CACHE_ROW_LIMIT = 8_192;

const registryGenerationIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_generation_identities_entry ON registry_generation_identities(entry_key)",
  "CREATE INDEX IF NOT EXISTS registry_generation_identities_path ON registry_generation_identities(path)",
  "CREATE INDEX IF NOT EXISTS registry_generation_identities_owner ON registry_generation_identities(conversation_id)",
]);

// Compare JSON values as JSON. A missing array and an explicit null feed
// different rows to json_each. A key or collection move always needs refresh.
const changedConversationOrGenerations = `OLD.collection IS NOT NEW.collection OR OLD.row_key IS NOT NEW.row_key
    OR OLD.value_json -> '$.generations' IS NOT NEW.value_json -> '$.generations'`;
const changedContinuity = "OLD.value_json -> '$.continuityPaths' IS NOT NEW.value_json -> '$.continuityPaths'";
const changedEngine = "OLD.value_json -> '$.engine' IS NOT NEW.value_json -> '$.engine'";

const callerRole = (value: string) => `(SELECT CASE WHEN json_type(g.value,'$.launchProfile.role') IS NULL THEN 'worker'
      ELSE json_extract(g.value,'$.launchProfile.role') END
      FROM json_each(${value},'$.generations') g
      WHERE COALESCE(CASE WHEN json_type(g.value,'$.launchProfile.role') IS NULL THEN 'worker'
        ELSE json_extract(g.value,'$.launchProfile.role') END,'')!=''
      ORDER BY CAST(g.key AS INTEGER) DESC LIMIT 1)`;

// Paths form a set across both arrays. Test membership for each source
// path, since duplicates and overlaps make array lengths misleading.
const pathsUpdate = `CREATE TRIGGER registry_paths_update AFTER UPDATE ON registry_rows
  WHEN NEW.collection='conversations' AND (
    ${changedConversationOrGenerations} OR ${changedContinuity}
    OR EXISTS (SELECT 1 FROM json_each(NEW.value_json,'$.generations') g
      WHERE json_extract(g.value,'$.path') IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM registry_conversation_paths WHERE conversation_id=NEW.row_key AND path=json_extract(g.value,'$.path')))
    OR EXISTS (SELECT 1 FROM json_each(NEW.value_json,'$.continuityPaths') p WHERE NOT EXISTS (
        SELECT 1 FROM registry_conversation_paths WHERE conversation_id=NEW.row_key AND path=p.value))) BEGIN
    DELETE FROM registry_conversation_paths WHERE conversation_id = OLD.row_key;
    INSERT INTO registry_conversation_paths SELECT json_extract(value, '$.path'), NEW.row_key FROM json_each(NEW.value_json, '$.generations') WHERE json_extract(value, '$.path') IS NOT NULL ON CONFLICT(path, conversation_id) DO NOTHING;
    INSERT INTO registry_conversation_paths SELECT value, NEW.row_key FROM json_each(NEW.value_json, '$.continuityPaths') WHERE true ON CONFLICT(path, conversation_id) DO NOTHING;
  END`;

// Identity rows retain duplicates and have no ordinal. Rebuild this
// conversation's identities if any occurrence is missing.
const identitiesUpdate = `CREATE TRIGGER registry_generation_identities_update AFTER UPDATE ON registry_rows
  WHEN (NEW.collection='conversations' OR OLD.collection='conversations') AND (
    ${changedConversationOrGenerations} OR ${changedEngine}
    OR (SELECT count(*) FROM registry_generation_identities WHERE conversation_id=NEW.row_key)
      != (SELECT count(*) FROM json_each(NEW.value_json,'$.generations'))) BEGIN
    DELETE FROM registry_generation_identities WHERE conversation_id = OLD.row_key AND OLD.collection = 'conversations';
    INSERT INTO registry_generation_identities(conversation_id, entry_key, path)
      SELECT NEW.row_key, json_extract(NEW.value_json, '$.engine') || ':' || json_extract(g.value, '$.id'), json_extract(g.value, '$.path')
      FROM json_each(NEW.value_json, '$.generations') g WHERE NEW.collection = 'conversations';
  END`;

const callerRootsUpdate = `CREATE TRIGGER registry_caller_roots_update AFTER UPDATE ON registry_rows
  WHEN (NEW.collection='conversations' OR OLD.collection='conversations') AND (
    ${changedConversationOrGenerations} OR OLD.row_order IS NOT NEW.row_order
    OR OLD.value_json -> '$.updatedAt' IS NOT NEW.value_json -> '$.updatedAt'
    OR (NOT EXISTS (SELECT 1 FROM registry_caller_roots WHERE conversation_id=NEW.row_key)
        AND ${callerRole("NEW.value_json")}='root')) BEGIN
    DELETE FROM registry_caller_roots WHERE conversation_id=OLD.row_key AND OLD.collection='conversations';
    INSERT INTO registry_caller_roots SELECT NEW.row_key,json_extract(NEW.value_json,'$.updatedAt'),NEW.row_order
      WHERE NEW.collection='conversations' AND ${callerRole("NEW.value_json")}='root';
  END`;

function insertTerminationOwners(match: string): string {
  return `INSERT INTO registry_termination_owners(conversation_id,entry_key)
      SELECT p.conversation_id,e.entry_key FROM registry_termination_paths p
      JOIN registry_termination_entries e ON e.path=p.path
      WHERE ${match} AND NOT EXISTS (
        SELECT 1 FROM registry_termination_generations g WHERE g.conversation_id=p.conversation_id AND g.entry_key=e.entry_key)`;
}

function refreshTermination(source: string, key: string): string {
  return `
    DELETE FROM registry_termination_owners WHERE conversation_id=${key};
    DELETE FROM registry_termination_generations WHERE conversation_id=${key};
    DELETE FROM registry_termination_paths WHERE conversation_id=${key};
    DELETE FROM registry_termination_versions WHERE id=${key};
    INSERT INTO registry_termination_versions
      SELECT row_key,json_extract(value_json,'$.engine'),json_array_length(value_json,'$.generations'),hex(randomblob(16))
      FROM ${source} WHERE collection='conversations' AND row_key=${key};
    INSERT INTO registry_termination_generations
      SELECT r.row_key,CAST(g.key AS INTEGER),json_extract(g.value,'$.id'),json_extract(g.value,'$.path'),
        json_extract(r.value_json,'$.engine')||':'||json_extract(g.value,'$.id')
      FROM ${source} r,json_each(r.value_json,'$.generations') g WHERE r.collection='conversations' AND r.row_key=${key};
    INSERT INTO registry_termination_paths
      SELECT r.row_key,p.value FROM ${source} r,json_each(r.value_json,'$.continuityPaths') p
      WHERE r.collection='conversations' AND r.row_key=${key} ON CONFLICT(path,conversation_id) DO NOTHING;
    INSERT INTO registry_termination_paths
      SELECT conversation_id,path FROM registry_termination_generations WHERE conversation_id=${key}
      ON CONFLICT(path,conversation_id) DO NOTHING;
    ${insertTerminationOwners(`p.conversation_id=${key}`)};
  `;
}

const changedTermination = `${changedConversationOrGenerations} OR ${changedEngine} OR ${changedContinuity}`;

function terminationUpdate(source: string): string {
  return `CREATE TRIGGER registry_rows_termination_update AFTER UPDATE ON registry_rows
    WHEN NEW.collection='conversations' AND (
      ${changedTermination}
      OR NOT EXISTS (SELECT 1 FROM registry_termination_versions WHERE id=NEW.row_key))
    BEGIN ${refreshTermination(source, "NEW.row_key")} END`;
}

// Every edit invalidates in-flight pages. Fill gaps in dependency order
// before matching owners. An entry written during a generation gap can
// have become an extra owner. Remove that link once the generation is
// back, preserving the paging cursors of the remaining owners.
const terminationVersionUpdate = `CREATE TRIGGER registry_rows_termination_version_update AFTER UPDATE ON registry_rows
  WHEN NEW.collection='conversations' AND NOT (${changedTermination}) BEGIN
    UPDATE registry_termination_versions SET version=hex(randomblob(16)) WHERE id=NEW.row_key;
    INSERT INTO registry_termination_generations
      SELECT NEW.row_key,CAST(g.key AS INTEGER),json_extract(g.value,'$.id'),json_extract(g.value,'$.path'),
        json_extract(NEW.value_json,'$.engine')||':'||json_extract(g.value,'$.id')
      FROM json_each(NEW.value_json,'$.generations') g WHERE NOT EXISTS (
        SELECT 1 FROM registry_termination_generations WHERE conversation_id=NEW.row_key AND ordinal=CAST(g.key AS INTEGER));
    DELETE FROM registry_termination_owners WHERE conversation_id=NEW.row_key AND EXISTS (
      SELECT 1 FROM registry_termination_generations g
      WHERE g.conversation_id=NEW.row_key AND g.entry_key=registry_termination_owners.entry_key);
    INSERT INTO registry_termination_paths
      SELECT NEW.row_key,p.value FROM json_each(NEW.value_json,'$.continuityPaths') p WHERE NOT EXISTS (
        SELECT 1 FROM registry_termination_paths WHERE conversation_id=NEW.row_key AND path=p.value)
      ON CONFLICT(path,conversation_id) DO NOTHING;
    INSERT INTO registry_termination_paths
      SELECT NEW.row_key,g.path FROM registry_termination_generations g
      WHERE g.conversation_id=NEW.row_key AND NOT EXISTS (
        SELECT 1 FROM registry_termination_paths WHERE conversation_id=NEW.row_key AND path=g.path)
      ON CONFLICT(path,conversation_id) DO NOTHING;
    ${insertTerminationOwners(`p.conversation_id=NEW.row_key AND NOT EXISTS (
        SELECT 1 FROM registry_termination_owners o WHERE o.conversation_id=p.conversation_id AND o.entry_key=e.entry_key)`)};
  END`;

const terminationIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_termination_entry ON registry_termination_generations(entry_key)",
  "CREATE INDEX IF NOT EXISTS registry_termination_conversation_entry ON registry_termination_generations(conversation_id,entry_key)",
  "CREATE INDEX IF NOT EXISTS registry_termination_path ON registry_termination_generations(path)",
  "CREATE INDEX IF NOT EXISTS registry_termination_paths_owner ON registry_termination_paths(conversation_id)",
  "CREATE INDEX IF NOT EXISTS registry_termination_entries_path ON registry_termination_entries(path)",
  "CREATE INDEX IF NOT EXISTS registry_termination_owners_page ON registry_termination_owners(conversation_id,ordinal)",
  "CREATE INDEX IF NOT EXISTS registry_termination_owners_entry ON registry_termination_owners(entry_key)",
]);

/** Write-maintained host evidence. Readers never expand a conversation's JSON
 * generations to discover either its version or its next bounded window.
 * Triggers also cover predecessor writers and hot/archive moves. */
function installTerminationProjection(db: BunDatabase, source: string): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS registry_termination_versions (
      id TEXT PRIMARY KEY, engine TEXT NOT NULL, total INTEGER NOT NULL, version TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registry_termination_generations (
      conversation_id TEXT NOT NULL, ordinal INTEGER NOT NULL, id TEXT NOT NULL, path TEXT NOT NULL,
      entry_key TEXT NOT NULL, PRIMARY KEY(conversation_id, ordinal)
    );
    CREATE TABLE IF NOT EXISTS registry_termination_paths (
      conversation_id TEXT NOT NULL, path TEXT NOT NULL, PRIMARY KEY(path, conversation_id)
    );
    CREATE TABLE IF NOT EXISTS registry_termination_entries (
      entry_key TEXT PRIMARY KEY, path TEXT, metadata TEXT NOT NULL, survivors INTEGER NOT NULL, exits INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS registry_termination_owners (
      ordinal INTEGER PRIMARY KEY, conversation_id TEXT NOT NULL, entry_key TEXT NOT NULL,
      UNIQUE(conversation_id,entry_key)
    );
    ${terminationIndexes.statements.join(";\n")};
    CREATE TABLE IF NOT EXISTS registry_termination_identities (
      entry_key TEXT NOT NULL, source TEXT NOT NULL, ordinal INTEGER NOT NULL, identity_json TEXT,
      PRIMARY KEY(entry_key,source,ordinal)
    );
  `);
  const refreshEntry = (key: string) => `
    DELETE FROM registry_termination_owners WHERE entry_key=${key};
    DELETE FROM registry_termination_entries WHERE entry_key=${key};
    DELETE FROM registry_termination_identities WHERE entry_key=${key};
    INSERT INTO registry_termination_entries
      SELECT row_key,json_extract(value_json,'$.artifactPath'),json_object(
        'key',json_extract(value_json,'$.key'),'artifactPath',json_extract(value_json,'$.artifactPath'),
        'status',json_extract(value_json,'$.status'),'updatedAt',json_extract(value_json,'$.updatedAt'),
        'pendingAction',json_extract(value_json,'$.pendingAction'),
        'paneAgent',json_extract(value_json,'$.paneAgent'),'hostExitProcess',json_extract(value_json,'$.hostExitProcess'),
        'structuredTerminationCaptureId',json_extract(value_json,'$.structuredTerminationCaptureId'),
        'structuredHost',json_object('process',json_extract(value_json,'$.structuredHost.process'),
          'exitProcess',json_extract(value_json,'$.structuredHost.exitProcess'),
          'scope',json_extract(value_json,'$.structuredHost.scope'),'memory',json_extract(value_json,'$.structuredHost.memory'),
          'signalDomain',json_extract(value_json,'$.structuredHost.signalDomain'))),
        COALESCE(json_array_length(value_json,'$.structuredTerminationSurvivors'),0),
        COALESCE(json_array_length(value_json,'$.pendingHostExits'),0)
      FROM ${source} WHERE collection='entries' AND row_key=${key};
    INSERT INTO registry_termination_identities
      SELECT r.row_key,'survivors',CAST(p.key AS INTEGER),p.value
      FROM ${source} r,json_each(r.value_json,'$.structuredTerminationSurvivors') p
      WHERE r.collection='entries' AND r.row_key=${key};
    INSERT INTO registry_termination_identities
      SELECT r.row_key,'exits',CAST(p.key AS INTEGER),json_extract(p.value,'$.process')
      FROM ${source} r,json_each(r.value_json,'$.pendingHostExits') p
      WHERE r.collection='entries' AND r.row_key=${key};
    ${insertTerminationOwners(`e.entry_key=${key}`)};
  `;
  for (const table of ["registry_rows", "registry_cold"]) for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const row = event === "DELETE" ? "OLD" : "NEW";
    const trigger = `${table}_termination_${event.toLowerCase()}`;
    db.exec(`DROP TRIGGER IF EXISTS ${trigger}`);
    // Separate collection admission keeps a conversation write from executing
    // entry/capture maintenance with a null key, and vice versa.
    if (table === "registry_rows" && event === "UPDATE") {
      db.run(terminationUpdate(source));
      db.run("DROP TRIGGER IF EXISTS registry_rows_termination_version_update");
      db.run(terminationVersionUpdate);
    } else {
      db.run(`CREATE TRIGGER ${trigger} AFTER ${event} ON ${table}
        WHEN ${row}.collection='conversations' BEGIN ${refreshTermination(source, `${row}.row_key`)} END`);
    }
    const entryTrigger = `${trigger}_entry`;
    db.exec(`DROP TRIGGER IF EXISTS ${entryTrigger}`);
    db.exec(`CREATE TRIGGER ${entryTrigger} AFTER ${event} ON ${table}
      WHEN ${row}.collection='entries' BEGIN
      UPDATE registry_termination_versions SET version=hex(randomblob(16)) WHERE id IN (
        SELECT conversation_id FROM registry_termination_generations WHERE entry_key=${row}.row_key
        UNION SELECT p.conversation_id FROM registry_termination_paths p
          JOIN registry_termination_entries e ON e.entry_key=${row}.row_key WHERE p.path=e.path
        UNION SELECT p.conversation_id FROM registry_termination_paths p
          JOIN ${source} e ON e.collection='entries' AND e.row_key=${row}.row_key WHERE p.path=json_extract(e.value_json,'$.artifactPath')
      );
      ${refreshEntry(`${row}.row_key`)} END`);
  }
  // Installation is a one-time startup migration; ordinary reads only select
  // indexed metadata and generation ordinals.
  for (const { row_key } of db.query<{ row_key: string }, []>(`SELECT row_key FROM ${source} WHERE collection='conversations'`).all()) {
    const quoted = `'${row_key.replaceAll("'", "''")}'`;
    db.exec(refreshTermination(source, quoted));
  }
  for (const { row_key } of db.query<{ row_key: string }, []>(`SELECT row_key FROM ${source} WHERE collection='entries'`).all()) {
    db.exec(refreshEntry(`'${row_key.replaceAll("'", "''")}'`));
  }
  db.exec("INSERT OR REPLACE INTO registry_meta(key,value) VALUES ('termination_projection_version','4')");
}

// Termination can retain a retired signal domain, and a failed same-path
// resume can retain its event cursor without a domain. Neither released
// record represents custody once the process, scope and claims are cleared.
// A failed resume can still have a recorded process exit to reconcile.
const nativeCallerHostV1Index = "registry_caller_native_host_artifact";
const nativeCallerHostIndex = "registry_caller_native_host_artifact_v2";
const nativeCallerHostPath = "json_extract(value_json,'$.artifactPath')";
const nativeCallerHostCustodyFilter = `AND NOT COALESCE((
    json_extract(value_json,'$.status')='dead'
    AND json_extract(value_json,'$.structuredHost.endpoint')='stdio:released'
    AND (
      (json_extract(value_json,'$.structuredHost.signalDomain.policyVersion')=1
        AND json_type(value_json,'$.structuredHost.signalDomain.retired')='true')
      OR (json_extract(value_json,'$.structuredHost.signalDomain') IS NULL
        AND json_type(value_json,'$.structuredHost.eventCursor') IN ('integer','real')
        AND json_extract(value_json,'$.structuredHost.eventCursor')>0
        AND json_extract(value_json,'$.structuredHost.exitProcess') IS NULL
        AND json_extract(value_json,'$.hostExitProcess') IS NULL
        AND COALESCE(json_array_length(value_json,'$.pendingHostExits'),0)=0)
    )
    AND json_extract(value_json,'$.host') IS NULL
    AND json_extract(value_json,'$.structuredHost.process') IS NULL
    AND json_extract(value_json,'$.structuredHost.scope') IS NULL
    AND json_extract(value_json,'$.structuredHost.memory.unit') IS NULL
    AND json_extract(value_json,'$.claimOwner') IS NULL
    AND json_extract(value_json,'$.pendingAction') IS NULL
    AND COALESCE(json_array_length(value_json,'$.structuredTerminationSurvivors'),0)=0
  ),0)`;
// Keep the v1 partial index intact so rolling back to the previous release
// still satisfies `INDEXED BY registry_caller_native_host_artifact`.
const nativeCallerHostV1 = `collection='entries'
  AND json_extract(value_json,'$.structuredHost.kind') IN ('codex-app-server','claude-broker','copilot-acp')
  ${nativeCallerHostCustodyFilter}`;
const nativeCallerHost = `collection='entries'
  AND json_extract(value_json,'$.structuredHost.kind') IN ('codex-app-server','claude-broker','copilot-acp','antigravity-acp')
  ${nativeCallerHostCustodyFilter}`;
const NATIVE_CALLER_ARTIFACTS_V1_VERSION = "1";
const NATIVE_CALLER_ARTIFACTS_REVISION = "2";
const nativeCallerIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS ${nativeCallerHostV1Index} ON registry_rows(${nativeCallerHostPath}) WHERE ${nativeCallerHostV1}`,
  `CREATE INDEX IF NOT EXISTS ${nativeCallerHostIndex} ON registry_rows(${nativeCallerHostPath}) WHERE ${nativeCallerHost}`,
]);
const registryCallerIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_caller_roots_latest ON registry_caller_roots(updated_at DESC,row_order DESC)",
  "CREATE INDEX IF NOT EXISTS registry_caller_structured_pid ON registry_rows(collection,json_extract(value_json,'$.structuredHost.process.pid'),row_order)",
  `CREATE INDEX IF NOT EXISTS registry_caller_exit_pid ON registry_rows(json_extract(value_json,'$.structuredHost.exitProcess.pid'))
    WHERE collection='entries' AND json_extract(value_json,'$.structuredHost.exitProcess.pid') IS NOT NULL
      AND (json_extract(value_json,'$.structuredHost.scope.unit') IS NOT NULL
        OR json_extract(value_json,'$.structuredHost.memory.unit') IS NOT NULL)`,
]);

// An oversized identity cohort cannot establish the caller. Read one extra
// candidate to distinguish a complete result from a truncated one.
const MCP_CALLER_CANDIDATE_LIMIT = 256;
const NATIVE_ARTIFACT_BATCH = 64;
const NATIVE_ARTIFACT_JOURNAL_LIMIT = 32_768;

function installNativeCallerArtifacts(db: BunDatabase): void {
  const pathFrom = (row: "OLD" | "NEW") => `json_extract(${row}.value_json,'$.artifactPath')`;
  const eligible = (row: "OLD" | "NEW") => `COALESCE((${nativeCallerHost
    .replaceAll("collection", `${row}.collection`).replaceAll("value_json", `${row}.value_json`)}
    AND json_type(${row}.value_json,'$.artifactPath')='text' AND ${pathFrom(row)}<>''),0)`;
  const add = `INSERT INTO registry_native_host_paths(path)
    SELECT ${pathFrom("NEW")} WHERE ${eligible("NEW")} ON CONFLICT(path) DO NOTHING;`;
  const remove = `DELETE FROM registry_native_host_paths WHERE path=${pathFrom("OLD")} AND ${eligible("OLD")}
    AND NOT EXISTS (SELECT 1 FROM registry_rows INDEXED BY ${nativeCallerHostIndex}
      WHERE ${nativeCallerHost} AND ${nativeCallerHostPath}=${pathFrom("OLD")});`;
  const hadV1 = db.query<{ value: string }, []>(
    "SELECT value FROM registry_meta WHERE key='native_caller_artifacts_version'",
  ).get()?.value === NATIVE_CALLER_ARTIFACTS_V1_VERSION;
  const backfill = `INSERT OR IGNORE INTO registry_native_host_paths
    SELECT DISTINCT ${nativeCallerHostPath} FROM registry_rows INDEXED BY ${nativeCallerHostIndex}
    WHERE ${nativeCallerHost} AND json_type(value_json,'$.artifactPath')='text' AND ${nativeCallerHostPath}<>'';`;
  const triggers = `
    CREATE TRIGGER registry_native_host_paths_insert AFTER INSERT ON registry_rows WHEN ${eligible("NEW")} BEGIN ${add} END;
    CREATE TRIGGER registry_native_host_paths_delete AFTER DELETE ON registry_rows WHEN ${eligible("OLD")} BEGIN ${remove} END;
    CREATE TRIGGER registry_native_host_paths_update AFTER UPDATE ON registry_rows
      WHEN (${eligible("OLD")} OR ${eligible("NEW")})
        AND (${pathFrom("OLD")} IS NOT ${pathFrom("NEW")} OR ${eligible("OLD")} IS NOT ${eligible("NEW")})
      BEGIN ${remove} ${add} END;
    ${["INSERT", "DELETE"].map(event => `CREATE TRIGGER registry_native_host_path_changes_${event.toLowerCase()}
      AFTER ${event} ON registry_native_host_paths BEGIN
        INSERT INTO registry_native_host_path_changes(path) VALUES (${event === "INSERT" ? "NEW" : "OLD"}.path);
        DELETE FROM registry_native_host_path_changes WHERE seq <= last_insert_rowid()-${NATIVE_ARTIFACT_JOURNAL_LIMIT};
      END;`).join("\n")}
  `;
  // Keep native_caller_artifacts_version='1' untouched for rollback safety:
  // the previous release checks `!== '1'` and runs non-IF-NOT-EXISTS DDL.
  // Track this schema revision separately under native_caller_artifacts_revision.
  db.exec(`
    ${nativeCallerIndexes.statements.join(";\n")};
    CREATE TABLE IF NOT EXISTS registry_native_host_paths (path TEXT PRIMARY KEY) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS registry_native_host_path_changes (seq INTEGER PRIMARY KEY AUTOINCREMENT, path TEXT NOT NULL);
    DROP TRIGGER IF EXISTS registry_native_host_paths_insert;
    DROP TRIGGER IF EXISTS registry_native_host_paths_delete;
    DROP TRIGGER IF EXISTS registry_native_host_paths_update;
    DROP TRIGGER IF EXISTS registry_native_host_path_changes_insert;
    DROP TRIGGER IF EXISTS registry_native_host_path_changes_delete;
    ${hadV1 ? `${triggers}\n${backfill}` : `${backfill}\n${triggers}`}
    INSERT INTO registry_meta(key,value) VALUES ('native_caller_artifacts_version','${NATIVE_CALLER_ARTIFACTS_V1_VERSION}')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
    INSERT INTO registry_meta(key,value) VALUES ('native_caller_artifacts_revision','${NATIVE_CALLER_ARTIFACTS_REVISION}')
      ON CONFLICT(key) DO UPDATE SET value=excluded.value;
  `);
}

type NativeArtifactRead = { index: NativeCallerArtifacts; after: string | null; sequence: number };

/** State and recipient are equality seeks before the keyset bound and LIMIT. */
export function openDeliverySelection(conversationId: string, state: string, after: string, limit: number) {
  return { sql: `SELECT row_key FROM registry_rows INDEXED BY registry_open_delivery_page
    WHERE collection='heldDeliveries' AND json_extract(value_json,'$.conversationId')=?
      AND json_extract(value_json,'$.state')=? AND row_key>? ORDER BY row_key LIMIT ?`,
    values: [conversationId, state, after, limit] as (string | number)[] };
}

type Admission = Pick<HeldDelivery, "id" | "createdAt" | "admissionSeq">;

/** Separate ranges let SQLite seek past both terminal history and later
    admissions. Ties retain the JavaScript comparator's legacy locale order. */
export function deliveryPredecessorSelections(conversationId: string, delivery: HeldDelivery) {
  const prefix = `SELECT row_key, json_extract(value_json,'$.id') AS id,
    json_extract(value_json,'$.createdAt') AS createdAt,
    json_extract(value_json,'$.admissionSeq') AS admissionSeq
    FROM registry_rows INDEXED BY registry_delivery_claim
    WHERE collection='heldDeliveries' AND json_extract(value_json,'$.conversationId')=?
      AND json_extract(value_json,'$.state')='assigned' AND json_extract(value_json,'$.generationId')=?
      AND json_extract(value_json,'$.admissionSeq')`;
  const values = [conversationId, delivery.generationId!] as (string | number)[];
  return delivery.admissionSeq === undefined
    ? [{ sql: prefix + " IS NULL", values }]
    : [{ sql: prefix + " IS NULL", values },
      { sql: prefix + " < ?", values: [...values, delivery.admissionSeq] },
      { sql: prefix + " = ?", values: [...values, delivery.admissionSeq] }];
}

// Keep the turn state in the leading equality keys so SQLite can prefer this
// covering index to the general collection/row_order index.
const carrierTurn = "json_extract(value_json,'$.turn.state')";
const busyCarrierRows = `collection='conversations' AND ${carrierTurn}='busy'`;
const carrierColumns = {
  engine: "json_extract(value_json,'$.engine')",
  accountId: "json_extract(value_json,'$.generations[#-1].accountId')",
  path: "json_extract(value_json,'$.generations[#-1].path')",
  ownershipProject: "json_extract(value_json,'$.projectOwnership.project')",
  ownershipSource: "json_extract(value_json,'$.projectOwnership.source')",
  project: "json_extract(value_json,'$.generations[#-1].launchProfile.project')",
  cwd: "json_extract(value_json,'$.generations[#-1].launchProfile.cwd')",
};
const carrierSelect = Object.entries(carrierColumns).map(([name, expr]) => `${expr} AS ${name}`).join(",");
const receiptState = "json_extract(value_json,'$.state')";
const pendingOperatorLaunch = "collection='receipts' AND json_extract(value_json,'$.operatorLaunchWake.state')='pending'";
const operatorLaunchWakeOrder = "json_extract(value_json,'$.createdAt'), row_key";
const launchSetupRows = `collection='receipts' AND (
  (COALESCE(${receiptState},'') NOT IN ('completed','failed','conflicted')
    AND json_extract(value_json,'$.admissionOwner') IS NOT NULL)
  OR (${receiptState}='failed' AND json_extract(value_json,'$.hostSetup.cleanupConfirmed')=1
    AND json_extract(value_json,'$.admissionOwner') IS NOT NULL)
  OR (json_extract(value_json,'$.key') IS NULL
    AND json_extract(value_json,'$.hostSetup.cleanupConfirmed') IS NOT 1
    AND (json_extract(value_json,'$.hostSetup.phase')='executing'
      OR json_extract(value_json,'$.hostSetup.execPermitGranted')=1
      OR json_array_length(value_json,'$.hostSetup.processes')>0))
)`;
const registryLaunchSetupIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS registry_operator_launch_wakes ON registry_rows(${operatorLaunchWakeOrder}) WHERE ${pendingOperatorLaunch}`,
  `CREATE INDEX IF NOT EXISTS registry_launch_setup_by_key_v3 ON registry_rows(row_key) WHERE ${launchSetupRows}`,
]);
const registryRowIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS registry_busy_carriers ON registry_rows(collection,${carrierTurn},row_order,row_key,${Object.values(carrierColumns).join(",")}) WHERE ${busyCarrierRows}`,
  "CREATE INDEX IF NOT EXISTS registry_rows_collection_order ON registry_rows(collection, row_order)",
  "CREATE INDEX IF NOT EXISTS registry_entries_cwd ON registry_rows(collection,json_extract(value_json,'$.cwd'),row_order)",
  "CREATE INDEX IF NOT EXISTS registry_conversations_launch_cwd ON registry_rows(collection,json_extract(value_json,'$.generations[#-1].launchProfile.cwd'),row_order)",
  "CREATE INDEX IF NOT EXISTS registry_state_page ON registry_rows(collection,json_extract(value_json,'$.state'),row_key)",
  "CREATE INDEX IF NOT EXISTS registry_migration_page ON registry_rows(collection,json_extract(value_json,'$.migration.phase'),row_key)",
  "CREATE INDEX IF NOT EXISTS registry_delivery_claim ON registry_rows(json_extract(value_json,'$.conversationId'),json_extract(value_json,'$.state'),json_extract(value_json,'$.generationId'),json_extract(value_json,'$.admissionSeq'),json_extract(value_json,'$.createdAt'),json_extract(value_json,'$.id'),row_key) WHERE collection='heldDeliveries'",
  "CREATE INDEX IF NOT EXISTS registry_receipt_claim_owner ON registry_rows(collection,json_extract(value_json,'$.conversationId'),json_extract(value_json,'$.engine'),json_extract(value_json,'$.state'),row_order)",
  "CREATE INDEX IF NOT EXISTS registry_pending_delivery_owner_origin ON registry_rows(json_extract(value_json,'$.conversationId'),row_order) WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState') IS NULL",
  "CREATE INDEX IF NOT EXISTS registry_pending_delivery_owner_runtime ON registry_rows(json_extract(value_json,'$.runtimeConversationId'),row_order) WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState') IS NULL",
  "CREATE INDEX IF NOT EXISTS registry_open_delivery_page ON registry_rows(collection,json_extract(value_json,'$.conversationId'),json_extract(value_json,'$.state'),row_key)",
  "CREATE INDEX IF NOT EXISTS registry_migration_intent_phase ON registry_rows(collection,json_extract(value_json,'$.migration.intentId'),json_extract(value_json,'$.migration.phase'),row_order)",
  "CREATE INDEX IF NOT EXISTS registry_migration_intent_custody ON registry_rows(collection,json_extract(value_json,'$.migration.intentId'),CASE WHEN json_extract(value_json,'$.migration.phase') IN ('committed','rolled-back','failed-recoverable') THEN 'terminal' ELSE 'pending' END,row_order)",
  "CREATE INDEX IF NOT EXISTS registry_seat_children_order ON registry_rows(json_extract(value_json, '$.parentConversationId'), row_order) WHERE collection = 'lineageEdges' AND json_extract(value_json, '$.source') = 'viewer-spawn'",
  "CREATE INDEX IF NOT EXISTS registry_agent_state_journal_subject_order ON registry_rows(json_extract(value_json,'$.subject'),json_extract(value_json,'$.at') DESC,row_order DESC) WHERE collection='agentStateJournal'",
]);
// Archive expression indexes are created after the archive schema transaction.
// Keeping them here lets an existing database acquire each index in its own
// implicit SQLite transaction, after open has completed.
const registryArchiveCwdIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_archive_entries_cwd ON registry_archive(collection,json_extract(value_json,'$.cwd'),row_order)",
  "CREATE INDEX IF NOT EXISTS registry_archive_conversations_launch_cwd ON registry_archive(collection,json_extract(value_json,'$.generations[#-1].launchProfile.cwd'),row_order)",
]);
const registryLivenessIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_liveness_receipts_order ON registry_liveness_receipts(row_order)",
  "CREATE INDEX IF NOT EXISTS registry_liveness_receipt_session ON registry_rows((json_extract(value_json,'$.key.engine')||':'||json_extract(value_json,'$.key.sessionId'))) WHERE collection='receipts'",
]);
const registryConversationPathIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_conversation_paths_owner ON registry_conversation_paths(conversation_id)",
  "CREATE INDEX IF NOT EXISTS registry_conversation_paths_session_suffix ON registry_conversation_paths(lower(substr(path,-42,36)),conversation_id)",
]);
const registryInventoryIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_inventory_alias_children ON registry_rows(json_extract(value_json,'$'),row_key) WHERE collection='conversationAliases'",
]);
const registryEvidenceIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_lookup_evidence_launchId ON registry_rows(collection, json_extract(value_json, '$.evidence.launchId'), row_order)",
]);
const registryFailureRepairIndexes = declaredIndexes([
  "CREATE INDEX IF NOT EXISTS registry_rows_failure_repair ON registry_rows(collection, json_extract(value_json,'$.state'),json_extract(value_json,'$.failureRepairState'),row_order)",
]);

const DEFERRED_LOOKUP_INDEXES = new Set([
  "clientMessageId",
  "launchId", "requestDigest", "supersedes.conversationId", "structuredHost.kind",
  "parentConversationId", "launchProfile.parentConversationId", "pendingSpawnCapability.operationId", "runtimeConversationId",
]);
// Readers sharing a database with a pre-archive writer must not build the
// newer expression indexes before its serving owner runs the migration.
const LEGACY_LOOKUP_FIELDS = new Set(["conversationId", "artifactPath", "command.operationId", "alias"]);
function registryLookupIndexes(allowMigration: boolean): ReturnType<typeof declaredIndexes> {
  return declaredIndexes(Object.entries(LOOKUP_PATHS)
    .filter(([field]) => allowMigration || LEGACY_LOOKUP_FIELDS.has(field))
    .filter(([field]) => field !== "custodyState" && field !== "migration.custodyState" && !DEFERRED_LOOKUP_INDEXES.has(field))
    .map(([field, jsonPath]) => `CREATE INDEX IF NOT EXISTS registry_lookup_${field.replaceAll(".", "_")} ON registry_rows(collection, json_extract(value_json, '${jsonPath}'), row_order)${field === "alias" ? " WHERE collection = 'conversationAliases'" : ""}`));
}

/** Archive storage retains each current row in registry_rows for older
    readers. Selecting its keys here avoids sorting every candidate through
    the UNION view, or revisiting obsolete immutable archive versions. */
export function failedLaunchRepairQuery(legacy: boolean): string {
  return `SELECT row_key FROM registry_rows WHERE collection='receipts'
    AND json_extract(value_json,'$.state')='failed'
    AND json_extract(value_json,'$.failureRepairState') ${legacy ? "IS NULL" : "='pending'"}
    ORDER BY row_order LIMIT ?`;
}

/** One attempt's original operation and its handshake retries, by client id.
    A single predicate joining the equality and sixteen patterns with OR named
    no index, so SQLite read every receipt body for each call: 19,882 receipts
    and 158 MB on a long-lived registry, about 250 ms, once per closed lane
    copy. The equality seeks the client-id index, and the patterns walk only
    the index range of handshake retries. */
export function pipelineSpawnHistorySelection(base: string): { sql: string; values: string[] } {
  // Spawn keys are clipped at 128 characters. Account for each possible
  // safe-integer width before choosing the surviving base suffix.
  const prefix = "handshake_retry_";
  const patterns = Array.from({ length: 16 }, (_, index) => prefix + "[0-9]".repeat(index + 1)
    + `_${base}`.slice(0, 128 - prefix.length - index - 1));
  const id = "json_extract(value_json,'$.clientAttemptId')";
  // Every pattern starts with the prefix and a digit; ":" follows "9".
  return { sql: `SELECT row_key FROM registry_rows WHERE collection='receipts' AND ${id}=?
    UNION ALL SELECT row_key FROM registry_rows WHERE collection='receipts' AND ${id}>=? AND ${id}<?
      AND (${patterns.map(() => `${id} GLOB ?`).join(" OR ")})
    LIMIT 129`, values: [base, `${prefix}0`, `${prefix}:`, ...patterns] };
}

const ROW_COLLECTIONS = [
  "agentStates", "agentStateJournal", "agentStateMetrics",
  "entries",
  "receipts",
  "lineageEdges",
  "memberships",
  "conversations",
  "conversationAliases",
  "migrationIntents",
  "heldDeliveries",
  "deliveryOperationOwners",
  "deliveryEvidenceCompactions",
  "pendingSuccessorCleanups",
  "pendingSupersedence",
] as const satisfies ReadonlyArray<keyof RegistryFile>;

const META_FIELDS = [
  "_jsonStoreId",
  "importedResumePanes",
  "legacyResumePanes",
  "identityMigrations",
  "conversationRevision",
  "engineRouting",
  "autoBalance",
  "quotaObservations",
] as const satisfies ReadonlyArray<keyof RegistryFile>;

export type RowCollection = (typeof ROW_COLLECTIONS)[number];
const ROW_COLLECTION_KEYS: ReadonlySet<string> = new Set(ROW_COLLECTIONS);
/** The rows whose MCP grant lists a complete load decides from other rows. */
const READER_GRANT_COLLECTIONS: ReadonlySet<RowCollection> = new Set(["entries", "receipts", "conversations"]);
type LookupValue = string | readonly string[];
export type RegistryKeyFilter = { field: "engine" | "migration.custodyState" | "migration.phase" | "migration.intentId" | "clientMessageId" | "launchId" | "parentConversationId" | "launchProfile.parentConversationId" | "pendingSpawnCapability.operationId" | "conversationId" | "runtimeConversationId" | "artifactPath" | "command.operationId" | "deliveryId" | "alias" | "clientAttemptId" | "spawnCapabilityDigest" | "pendingSpawnCapability.digest" | "state" | "status" | "key.sessionId" | "requestDigest" | "supersedes.conversationId" | "structuredHost.kind" | "custodyState"; value: LookupValue };
type LookupField = RegistryKeyFilter["field"];
const LOOKUP_PATHS: Record<LookupField, string> = { engine: "$.engine", "migration.custodyState": "$.migration.phase", "migration.phase": "$.migration.phase", "migration.intentId": "$.migration.intentId", custodyState: "$.terminalState", clientMessageId: "$.clientMessageId", launchId: "$.launchId", parentConversationId: "$.parentConversationId", "launchProfile.parentConversationId": "$.launchProfile.parentConversationId", "pendingSpawnCapability.operationId": "$.pendingSpawnCapability.operationId", conversationId: "$.conversationId", runtimeConversationId: "$.runtimeConversationId", artifactPath: "$.artifactPath", "command.operationId": "$.command.operationId", deliveryId: "$.deliveryId", alias: "$", clientAttemptId: "$.clientAttemptId", spawnCapabilityDigest: "$.spawnCapabilityDigest", "pendingSpawnCapability.digest": "$.pendingSpawnCapability.digest", state: "$.state", status: "$.status", "key.sessionId": "$.key.sessionId", requestDigest: "$.requestDigest", "supersedes.conversationId": "$.supersedes.conversationId", "structuredHost.kind": "$.structuredHost.kind" };
function lookupSql(field: LookupField): string {
  if (field === "custodyState") return "CASE WHEN json_extract(value_json,'$.terminalState') IS NULL THEN 'pending' ELSE 'terminal' END";
  if (field === "migration.custodyState") return "CASE WHEN json_extract(value_json,'$.migration.phase') IN ('committed','rolled-back','failed-recoverable') THEN 'terminal' ELSE 'pending' END";
  return `json_extract(value_json,'${LOOKUP_PATHS[field]}')`;
}

type KeyedReader = (collection: RowCollection, field: LookupField, value: LookupValue, hotOnly?: boolean) => string[];
type BoundedKeyReader = (collection: RowCollection, filters: readonly { field: LookupField; value: LookupValue }[], limit: number) => string[];
type ProjectionReader = (collection: RowCollection, projector: RegistryRowProjector<RowCollection, unknown>) => Array<[string, unknown]>;
type RetiredHostSelection = { keys: string[]; overflow: boolean; assertCurrent?: () => void };

interface RegistryFileReaders {
  keyed: WeakMap<object, KeyedReader>;
  bounded: WeakMap<object, BoundedKeyReader>;
  deliveryPredecessor?: WeakMap<object, (identities: readonly string[], delivery: HeldDelivery) => boolean>;
  openDelivery?: WeakMap<object, (conversationId: string, states: readonly string[], after: string, limit: number) => string[]>;
  page?: WeakMap<object, (collection: RowCollection, after: string, limit: number, filter?: RegistryKeyFilter) => string[]>;
  path: WeakMap<object, (path: string) => string[]>;
  entryKey: WeakMap<RegistryFile, (entryKey: string) => string[]>;
  coldKey: WeakMap<RegistryFile, (collection: RowCollection) => Pick<ReadonlySet<string>, "size" | "has"> | undefined>;
  endedOwner: WeakMap<RegistryFile, (since: string, page?: { limit: number; after?: string }) => string[]>;
  startupSelection: WeakMap<RegistryFile, () => StartupSelectionProof | null>;
  projection: WeakMap<object, ProjectionReader>;
  liveness: WeakMap<RegistryFile, () => { entries: AgentRegistryEntry[]; receipts: RegistryFile["receipts"][string][] }>;
  retiredHosts?: WeakMap<object, (limit: number, cutBoundary?: string) => RetiredHostSelection>;
  structuredProcess?: WeakMap<object, (pids: readonly number[]) => boolean>;
  mention?: WeakMap<object, (collection: MentioningCollection, id: string) => string[]>;
  latestAgentStateJournal?: WeakMap<object, (subject: string) => AgentStateJournal | undefined>;
  jsonAgentStateJournalBySubject?: WeakMap<object, Map<string, AgentStateJournal>>;
}
/* Next standalone evaluates instrumentation and route handlers in separate
   bundle realms, each with its own copy of this module, while the process
   holds one registry and so one store, built by whichever copy loaded first.
   Kept in module-level maps, a file's indexed readers were found only by that
   copy: a route in another bundle found none and fell back to enumerating the
   collection, every archived row included, on each lookup, which held the
   production server's event loop for seconds under eight browser views
   (#2761). They live on the process object those realms share, as the
   registry itself does. */
const readerState = process as typeof process & { __llvRegistryFileReaders?: RegistryFileReaders };
const fileReaders = readerState.__llvRegistryFileReaders ??= {
  keyed: new WeakMap(), bounded: new WeakMap(), path: new WeakMap(), entryKey: new WeakMap(), coldKey: new WeakMap(), endedOwner: new WeakMap(), startupSelection: new WeakMap(), projection: new WeakMap(), liveness: new WeakMap(), retiredHosts: new WeakMap(),
};
const keyedReaders = fileReaders.keyed;
const boundedReaders = fileReaders.bounded;
const retiredHostReaders = fileReaders.retiredHosts ??= new WeakMap();
const deliveryPredecessorReaders = fileReaders.deliveryPredecessor ??= new WeakMap();
const openDeliveryReaders = fileReaders.openDelivery ??= new WeakMap();
const pageReaders = fileReaders.page ??= new WeakMap();
const pathReaders = fileReaders.path;
const entryKeyReaders = fileReaders.entryKey;
const coldKeyReaders = fileReaders.coldKey;
const endedOwnerReaders = fileReaders.endedOwner;
const startupSelectionReaders = fileReaders.startupSelection ??= new WeakMap();
const projectionReaders = fileReaders.projection;
const livenessReaders = fileReaders.liveness;
const structuredProcessReaders = fileReaders.structuredProcess ??= new WeakMap();
const mentionReaders = fileReaders.mention ??= new WeakMap();

/** Collections whose rows name a conversation in a field no index covers. */
type MentioningCollection = "lineageEdges" | "memberships" | "entries" | "conversations";
/** The keys of the rows whose stored JSON holds this conversation id, plus
    every row this transaction changed. SQLite searches the stored text, so a
    row that does not mention the id is neither returned nor parsed; the caller
    checks the field it means. Undefined for a file without this index. */
export function registryKeysMentioning(file: RegistryFile, collection: MentioningCollection, id: string): string[] | undefined {
  return mentionReaders.get(file)?.(collection,id);
}
const latestAgentStateJournalReaders = fileReaders.latestAgentStateJournal ??= new WeakMap();
const jsonAgentStateJournalIndexes = fileReaders.jsonAgentStateJournalBySubject ??= new WeakMap();

function isLaterJournalRowInWriteOrder(candidate: AgentStateJournal, current: AgentStateJournal | undefined): boolean {
  // Among equal-millisecond transitions, write order (JSON insertion position
  // / SQLite `row_order`) decides — never lexicographical `id` hash suffix.
  return !current || candidate.at >= current.at;
}

/** Attach a prebuilt per-subject latest-journal index for a JSON-loaded
 * `agentStateJournal` record so hot-path lookups never rescan the collection. */
export function attachAgentStateJournalSubjectIndex(
  journal: Record<string, AgentStateJournal>,
  index: Map<string, AgentStateJournal>,
): void {
  jsonAgentStateJournalIndexes.set(journal, index);
}

/** Maintain the JSON per-subject latest-journal index in O(1) on append.
 * No-op for SQLite proxy collections (which use the SQLite index directly). */
export function noteAgentStateJournalRow(
  journal: Record<string, AgentStateJournal>,
  row: AgentStateJournal,
): void {
  const index = jsonAgentStateJournalIndexes.get(journal);
  if (!index) return;
  if (isLaterJournalRowInWriteOrder(row, index.get(row.subject))) index.set(row.subject, row);
}

/** Maintain the JSON per-subject latest-journal index in O(1) when pruning the
 * oldest journal entry. No-op for SQLite proxy collections (avoids extra reads). */
export function removeAgentStateJournalRowFromIndex(
  journal: Record<string, AgentStateJournal>,
  key: string,
): void {
  const index = jsonAgentStateJournalIndexes.get(journal);
  if (!index) return;
  const existing = journal[key];
  if (existing && index.get(existing.subject)?.id === key) {
    // Rare case: the single oldest entry in a >16,384-row journal was also this
    // subject's latest entry; invalidate so any remaining equal-timestamp entry
    // for that subject is still discoverable on next lookup.
    jsonAgentStateJournalIndexes.delete(journal);
  }
}

/** Point lookup of the newest `agentStateJournal` row for one exact `subject`.
 * Uses `registry_agent_state_journal_subject_order` (`ORDER BY at DESC, row_order DESC LIMIT 1`)
 * in SQLite mode and a per-subject `Map` built once per collection in JSON mode. */
export function registryLatestAgentStateJournalBySubject(
  file: RegistryFile,
  subject: string,
): AgentStateJournal | undefined {
  const reader = latestAgentStateJournalReaders.get(file);
  if (reader) return reader(subject);
  let index = jsonAgentStateJournalIndexes.get(file.agentStateJournal);
  if (!index) {
    index = new Map<string, AgentStateJournal>();
    for (const row of Object.values(file.agentStateJournal)) {
      if (isLaterJournalRowInWriteOrder(row, index.get(row.subject))) index.set(row.subject, row);
    }
    jsonAgentStateJournalIndexes.set(file.agentStateJournal, index);
  }
  return index.get(subject);
}

/** An extant process slot, including scope custody on a terminal row, belongs
 * to registered host recovery. Never seize it through orphan discovery. */
export function registryHasStructuredProcess(file: RegistryFile, pids: readonly number[]): boolean {
  // A caller without a keyed view cannot prove vacancy within the sweep's
  // bound. Leave custody with the registry until an indexed read is available.
  return structuredProcessReaders.get(file)?.(pids) ?? true;
}

/**
 * A narrow, immutable reading of every row of one collection (#2761).
 *
 * Whole-history passes in a projection need a few identity fields of every
 * row, and enumerating the rows themselves parses, normalizes and freezes each
 * cold payload again on every pass. A projector names what it reads; over a
 * SQLite view its result for an archived version is computed once and kept,
 * because archived versions never change. `project` sees the normalized row
 * and must not read its MCP grant lists, which a projection does not pin.
 * `id` must be unique to the projector's code.
 */
export interface RegistryRowProjector<C extends RowCollection, T> {
  readonly id: string;
  readonly collection: C;
  project(row: RegistryFile[C][string]): T;
}

/** Bounded ordered keys. The SQLite path reads only primary-key cells. */
export function registryCollectionPage(file: RegistryFile, collection: RowCollection, after = "", limit = 32, filter?: RegistryKeyFilter): string[] {
  const bounded = Math.max(1, Math.min(256, limit));
  const reader = pageReaders.get(file);
  if (reader) return reader(collection, after, bounded, filter);
  const values = filter && (typeof filter.value === "string" ? [filter.value] : filter.value);
  return Object.keys(file[collection]).filter(key => key > after
    && (!filter || values!.includes(lookupValue(file[collection][key], filter.field) as string))).sort().slice(0, bounded);
}

/** Every row of the projector's collection, in collection order, projected. */
export function registryRowProjection<C extends RowCollection, T>(
  file: Pick<RegistryFile, C>,
  projector: RegistryRowProjector<C, T>,
): Array<[string, T]> {
  const reader = projectionReaders.get(file);
  if (reader) return reader(projector.collection, projector as RegistryRowProjector<RowCollection, unknown>) as Array<[string, T]>;
  const rows = file[projector.collection] as Record<string, RegistryFile[C][string]>;
  return Object.keys(rows).map(key => [key, projector.project(rows[key]!)]);
}

/** One immutable decided value per key. A byte estimate replaces the retained
 * serialized comparison copy. Receipts and owners can change through another
 * row, so reuse always compares the normalized result. */
type ReaderRow = { row: unknown; bytes: number };

function finishSteps<T>(steps: Generator<void, T>): T {
  let next = steps.next();
  while (!next.done) next = steps.next();
  return next.value;
}

type ReceiptHost = { session: string; order: number };
/** One archived row of a view: its key, the immutable version it holds and
 * that version's place in its collection. */
type ColdHeader = { collection: RowCollection; row_key: string; archive_id: number; row_order: number;
  deferred?: HistoryProjection; host?: ReceiptHost };
type HistoryProjection = { claimsGrant: boolean; operationId: string | null; admission?: unknown[] };
type DeliveryHeader = { admission: string | null; row_key: string; row_order: number; archive_id: number | null; value_json: string | null; servers: string | null; operation_id: string | null }
  & ({ host_session: string | null; host_order: number; legacy_unprojected: number } | { host_session?: undefined; legacy_unprojected?: undefined });
// SQLite archive ids are positive. Negative ids identify one unarchived
// version to the projection and grant caches, including across reader swaps.
let nextDeferredId = 0;
// A hot cache may reuse a decoded historical row while a consumer holds it.
// The cache never owns that payload across garbage collections.
const archivedPayloads = new WeakMap<object, WeakRef<object>>();
function readWeakRow(this: object) {
  return archivedPayloads.get(this)?.deref();
}

function weakenRow(entry: { row: unknown }) {
  if (!entry.row || typeof entry.row !== "object") return;
  archivedPayloads.set(entry, new WeakRef(entry.row));
  Object.defineProperty(entry, "row", { get: readWeakRow });
}

function skipDeliveryCache(collection: DeliveryCollection, value: unknown): boolean {
  const row = value as { state?: string };
  // Only the header join can admit a raw owner. A reservation edit
  // can settle an owner whose stored terminal state is still empty.
  if (collection === "deliveryOperationOwners") return true;
  return collection === "receipts"
    ? ["completed", "failed", "conflicted"].includes(row?.state ?? "")
    : ["delivered", "failed", "cancelled", "superseded"].includes(row?.state ?? "");
}

function admissionFields(receipt: RegistryFile["receipts"][string]): unknown[] {
  return [receipt.launchId, receipt.conversationId, receipt.state, receipt.artifactPath,
    receipt.admissionOwner, receipt.verifiedHost?.agent, receipt.pane?.panePid, receipt.hostSetup];
}

/** Admission compares all launches, including completed ones. Each immutable
 * view carries the same normalized fields as its keyed receipt accessor. */
export function registryReceiptAdmissions(file: RegistryFile): unknown[][] {
  const rows = file.receipts;
  const evidence = mergedRows.get(rows)?.archived.cut.admissions;
  return registryRowKeys(rows).map(key => evidence?.get(key) ?? admissionFields(rows[key]!));
}

function deferredHeader(collection: DeliveryCollection, row: DeliveryHeader, admission?: unknown[]): ColdHeader {
  const claimsGrant = row.servers !== null && rowClaimsBeyondBaselineGrant({
    launchProfile: { mcpServers: JSON.parse(row.servers) },
  });
  return { collection, row_key: row.row_key, row_order: row.row_order, archive_id: --nextDeferredId,
    ...(row.host_session != null ? { host: { session: row.host_session, order: row.host_order } } : {}),
    deferred: { claimsGrant, operationId: row.operation_id, admission } };
}

/** SQL NOT IN omits a missing or null state, even though normalization
 * supplies "starting". Remember hostless keys too so a held view cannot
 * promote them to open launches when a peer changes their payload. */
type LegacyReceipts = Map<string, ReceiptHost | null>;

function rememberLegacyReceipt(legacy: LegacyReceipts, row: DeliveryHeader) {
  if (row.legacy_unprojected) legacy.set(row.row_key, row.host_session == null ? null
    : { session: row.host_session, order: row.host_order });
}

/** Settled and legacy receipts share the same host selection order. */
class HostedReceipts {
  private readonly sessions = new Map<string, { key: string; order: number }[]>();
  private readonly launches = new Set<string>();

  add(key: string, host: ReceiptHost) {
    this.launches.add(key);
    if (!host.session) return;
    const rows = this.sessions.get(host.session) ?? [];
    rows.push({ key, order: host.order });
    this.sessions.set(host.session, rows);
  }

  select(keys: Set<string>, sessions: Set<string>, entryKeys: string[], operations: Set<string>, settled?: HostedReceipts) {
    if (!this.launches.size && !settled?.launches.size) return;
    // The SQL join required both a projected entry key and a matching
    // embedded identity. A mismatched stored entry must not grant ownership.
    const matches = new Set(entryKeys.filter(key => sessions.has(key) && (this.sessions.has(key) || settled?.sessions.has(key))));
    // Match the old expression index's BINARY session order, then rowid.
    for (const session of [...matches].sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
      const rows = [...(this.sessions.get(session) ?? []), ...(settled?.sessions.get(session) ?? [])];
      for (const { key } of rows.sort((a, b) => a.order - b.order)) keys.add(key);
    }
    for (const operation of operations) if (this.launches.has(operation) || settled?.launches.has(operation)) keys.add(operation);
  }
}

/** The archived rows a journal replay found changed since the last view: the
 * keys whose kept version no longer stands and the versions that stand now. */
type ColdMappingDelta = { removed: Map<RowCollection, Set<string>>; added: ColdHeader[] };

/** What a refresh read from the journal: whether any archived version moved
 * and, when some did, which; and the stored operation owners it names. A build
 * without a journal behind it names none of them and derives from the store. */
type ReplayedJournal = {
  archiveUnchanged: boolean;
  ownerKeys?: ReadonlySet<string>;
  coldDelta?: ColdMappingDelta;
  /** New private records, in the order replay just assembled them. */
  ordered?: ReadonlyMap<object, readonly string[]>;
};

/** Rows one measured header read returns. A header measured alone spent more
 * in its two measurements than in SQLite: the keys of 20,000 rows took 91 ms
 * a row at a time. */
const HEADER_BATCH_ROWS = 1024;

/** Bound each payload read by row count and by accumulated JSON text. */
function* payloadBatches<Row extends { value_json: string | null }>(rows: IterableIterator<Row>): Generator<Row[]> {
  try {
    for (;;) {
      let chars = 0;
      const batch = nextSqliteRows(rows, 16, row => (chars += row.value_json?.length ?? 0) >= 16_384);
      if (!batch.length) return;
      yield batch;
    }
  } finally { rows.return?.(); }
}

/** Every row of one open statement, a measured batch for each step. The
 * statement is finished when the read ends, is refused or is abandoned. */
function* headerRowSteps<Row>(rows: IterableIterator<Row>): Generator<void, Row[]> {
  const read: Row[] = [];
  try {
    for (;;) {
      const batch = performanceSpans.sync("registry.headers", () => nextSqliteRows(rows, HEADER_BATCH_ROWS), HEADER_BATCH_ROWS);
      for (const row of batch) read.push(row);
      yield;
      if (batch.length < HEADER_BATCH_ROWS) return read;
    }
  } finally { rows.return?.(); }
}

/** Native sorts see at most 128 headers. Merge copying also yields every 128
 * items, so neither SQL nor JavaScript sorts the entire archive in one step. */
function* orderedHeaderSteps<T>(rows: T[], compare: (a: T, b: T) => number): Generator<void, T[]> {
  for (let offset = 0; offset < rows.length; offset += 128) {
    const chunk = rows.slice(offset, offset + 128).sort(compare);
    for (let index = 0; index < chunk.length; index++) rows[offset + index] = chunk[index]!;
    yield;
  }
  let target = new Array<T>(rows.length);
  for (let width = 128; width < rows.length; width *= 2) {
    for (let base = 0; base < rows.length; base += width * 2) {
      let left = base, right = Math.min(base + width, rows.length);
      const middle = right, end = Math.min(base + width * 2, rows.length);
      for (let index = base; index < end; index++) {
        target[index] = left < middle && (right >= end || compare(rows[left]!, rows[right]!) <= 0) ? rows[left++]! : rows[right++]!;
        if ((index + 1) % 128 === 0) yield;
      }
    }
    [rows, target] = [target, rows];
  }
  return rows;
}

class RegistryReaderViews {
  private readonly rows = new Map<RowCollection, Map<string, ReaderRow>>();
  private readonly owned = new WeakSet<object>();
  private readonly charges = new Map<RowCollection, ReturnType<typeof cacheCounter>>();

  clear(): void {
    this.rows.clear();
    for (const charge of this.charges.values()) charge.set(0, 0);
  }

  *viewSteps(file: RegistryFile, ordered?: ReplayedJournal["ordered"]): Generator<void, RegistryFile> {
    if (this.owned.has(file)) return file;
    const source = file as unknown as Record<string, unknown>;
    const view = {} as Record<string, unknown>;
    for (const key of Object.keys(file)) {
      view[key] = ROW_COLLECTION_KEYS.has(key)
        ? yield* this.collectionSteps(key as RowCollection, source[key] as Record<string, unknown>, ordered?.get(source[key] as object))
        : this.value(source[key]);
    }
    const frozen = this.own(Object.freeze(view)) as unknown as RegistryFile;
    const keyed = keyedReaders.get(file);
    if (keyed) keyedReaders.set(frozen, keyed);
    const page = pageReaders.get(file);
    if (page) pageReaders.set(frozen, page);
    const bounded = boundedReaders.get(file);
    if (bounded) boundedReaders.set(frozen, bounded);
    const paths = pathReaders.get(file);
    if (paths) pathReaders.set(frozen, paths);
    const entryKeys = entryKeyReaders.get(file);
    if (entryKeys) entryKeyReaders.set(frozen, entryKeys);
    const projections = projectionReaders.get(file);
    if (projections) projectionReaders.set(frozen, projections);
    const retiredHosts = retiredHostReaders.get(file);
    if (retiredHosts) retiredHostReaders.set(frozen, retiredHosts);
    const latestJournal = latestAgentStateJournalReaders.get(file);
    if (latestJournal) latestAgentStateJournalReaders.set(frozen, latestJournal);
    return frozen;
  }

  private *collectionSteps(collection: RowCollection, rows: Record<string, unknown>,
    ordered?: readonly string[]): Generator<void, Record<string, unknown>> {
    if (this.owned.has(rows)) return rows;
    const previous = this.rows.get(collection);
    // Only the fresh record from replay can be frozen in place. A filtered
    // or caller-owned collection still needs its own copy. The memo is
    // private, so value-only changes can reuse it without changing any view.
    const record: Record<string, unknown> = ordered ? rows : {};
    const keys = ordered ?? Object.keys(rows);
    let sameKeys = previous?.size === keys.length;
    for (let i = 0; sameKeys && i < keys.length; i++) {
      if (!previous!.has(keys[i]!)) sameKeys = false;
      if (i % 64 === 63) yield;
    }
    const next = sameKeys ? previous! : new Map<string, ReaderRow>();
    let bytes = 0, reused = 0;
    for (const key of keys) {
      const row = rows[key];
      const known = previous?.get(key);
      const unchanged = known && known.row === row;
      const reader = known && (unchanged || isDeepStrictEqual(known.row, row))
        ? known : { row: this.value(row), bytes: (JSON.stringify(row)?.length ?? 0) * 2 };
      bytes += reader.bytes;
      if (!sameKeys || reader !== known) next.set(key, reader);
      if (!ordered || reader.row !== row) record[key] = reader.row;
      // Only batch identity hits. Decoding or comparing a changed row
      // can consume a slice on its own.
      if (!unchanged || ++reused % 64 === 0) yield;
    }
    /* Only the rows of this view: a row it no longer holds is not kept. */
    this.rows.set(collection, next);
    let charge = this.charges.get(collection);
    if (!charge) {
      charge = cacheCounter(this, `frozen.${collection}`, "agent/sqliteRegistryStore", "normalized-json-utf16");
      this.charges.set(collection, charge);
    }
    charge.set(next.size, bytes);
    return this.own(Object.freeze(record));
  }

  /** A private, deeply frozen copy; a copy this made already is returned as is. */
  private value(value: unknown): unknown {
    if (value === null || typeof value !== "object" || this.owned.has(value)) return value;
    return this.own(deepFreeze(structuredClone(value)));
  }

  private own<T extends object>(value: T): T {
    this.owned.add(value);
    return value;
  }
}

/** Indexed selection inside the same lazy transaction, including pending writes. */
export function registryRowsMatching<C extends RowCollection>(file: Pick<RegistryFile, C>, collection: C, field: LookupField, value: LookupValue): RegistryFile[C][string][] {
  const keys = registryKeysMatching(file, collection, field, value);
  const rows = (file[collection] ?? {}) as Record<string, RegistryFile[C][string]>;
  return keys.map(key => rows[key]!).filter(Boolean);
}

/** The owner rows liveness can still consider. SQLite applies the durable
    owner predicate before loading payloads, so archived terminal history is
    never expanded into an in-memory census. Plain registry fixtures retain
    their complete behavior. */
export function registryLivenessRows(file: RegistryFile): { entries: AgentRegistryEntry[]; receipts: RegistryFile["receipts"][string][] } {
  const read = livenessReaders.get(file);
  return read ? read() : { entries: Object.values(file.entries ?? {}), receipts: Object.values(file.receipts ?? {}) };
}

/** Bounded retired-host candidates for deploy-cut reconciliation. SQLite
 * selects keys before registry payloads are decoded, so unrelated terminal
 * history does not add work to a census. The extra row makes overflow explicit. */
export function registryRetiredHostRows(file: RegistryFile, limit: number, cutBoundary?: string): { entries: AgentRegistryEntry[]; overflow: boolean } {
  if (!Number.isInteger(limit) || limit < 1) throw new Error("retired host limit must be positive");
  const reader = retiredHostReaders.get(file);
  const selected: RetiredHostSelection = reader ? reader(limit, cutBoundary) : (() => {
    const cutoff = cutBoundary && Number.isFinite(Date.parse(cutBoundary)) ? cutBoundary : "";
    const entries = Object.entries(file.entries).filter(([, entry]) => entry.hostExitProcess != null
      && typeof entry.updatedAt === "string" && entry.updatedAt >= cutoff)
      .slice(0, limit + 1);
    return { keys: entries.map(([key]) => key), overflow: entries.length > limit };
  })();
  const entries = selected.keys.slice(0, limit).map(key => file.entries[key]!).filter(Boolean);
  selected.assertCurrent?.();
  return { entries, overflow: selected.overflow };
}

/** Whether this view can select rows without expanding the whole collection. */
export function registryHasLookupIndex(file: object): boolean {
  return keyedReaders.has(file);
}

export function registryKeysMatching<C extends RowCollection>(file: Pick<RegistryFile, C>, collection: C, field: LookupField, value: LookupValue): string[] {
  return keyedReaders.get(file)?.(collection, field, value) ?? Object.entries(file[collection] ?? {}).filter(([, row]) => (typeof value === "string" ? [value] : value).includes(lookupValue(row, field) as string)).map(([key]) => key);
}

/** Indexed selection against the hot rows of this immutable view. */
export function registryHotKeysMatching(file: RegistryFile, ...[collection, field, value]:
  | ["entries", "structuredHost.kind", LookupValue]
  | ["heldDeliveries", "state", LookupValue]
  | ["deliveryOperationOwners", "custodyState", "pending"]
): string[] {
  const cold = coldKeyReaders.get(file)?.(collection);
  const indexed = coldKeyReaders.has(file) ? keyedReaders.get(file)?.(collection, field, value, true) : undefined;
  return (indexed ?? registryKeysMatching(file, collection, field, value)).filter(key => !cold?.has(key));
}

/** A separate seek for each state keeps settled history outside the scan.
 * Each state contributes at most one page before the caller merges it. */
export function registryOpenDeliveryKeys(file: RegistryFile, conversationId: string, states: readonly string[], after: string, limit: number): string[] {
  const reader = openDeliveryReaders.get(file);
  if (reader) return reader(conversationId, states, after, limit);
  return registryKeysMatching(file, "heldDeliveries", "conversationId", conversationId)
    .filter(key => key > after && states.includes(file.heldDeliveries[key]!.state)).sort().slice(0, limit);
}

/** Claims share the writer's view, including changes made earlier in its
    transaction. No retained payload is loaded to establish admission order. */
export function registryHasDeliveryPredecessor(file: RegistryFile, identities: readonly string[], delivery: HeldDelivery): boolean {
  const reader = deliveryPredecessorReaders.get(file);
  if (reader) return reader(identities, delivery);
  return Object.values(file.heldDeliveries).some(other => other.id !== delivery.id
    && other.state === "assigned" && other.generationId === delivery.generationId
    && identities.includes(other.conversationId) && compareDeliveryAdmission(other, delivery) < 0);
}

/** Select at most `limit` row keys before creating a result array or reading
 * payloads. Indexed snapshots apply all filters and the limit in SQLite. */
export function registryKeysMatchingBounded<C extends RowCollection>(
  file: Pick<RegistryFile, C>, collection: C, filters: readonly RegistryKeyFilter[], limit: number,
): string[] {
  if (!Number.isInteger(limit) || limit < 0) throw new Error("registry key selection limit must be a non-negative integer");
  if (limit === 0) return [];
  const reader = boundedReaders.get(file);
  if (reader) return reader(collection, filters, limit);
  const values = filters.map(filter => typeof filter.value === "string" ? [filter.value] : filter.value);
  const matches = (row: unknown) => filters.every((filter, index) => values[index]!.includes(lookupValue(row, filter.field) as string));
  const rows = file[collection] as Record<string, unknown>;
  const keys: string[] = [];
  if (filters.length === 0) {
    for (const key in rows) {
      keys.push(key);
      if (keys.length >= limit) break;
    }
    return keys;
  }
  for (const key in rows) {
    if (matches(rows[key])) keys.push(key);
    if (keys.length >= limit) break;
  }
  return keys;
}

function lookupValue(row: unknown, field: LookupField): unknown {
  if (field === "alias") return row;
  if (field === "migration.custodyState") {
    const phase = (row as { migration?: { phase?: string } })?.migration?.phase;
    return phase && ["committed", "rolled-back", "failed-recoverable"].includes(phase) ? "terminal" : "pending";
  }
  if (field === "custodyState") return (row as { terminalState?: unknown } | null)?.terminalState == null ? "pending" : "terminal";
  return field.split(".").reduce<unknown>((value, part) => value && typeof value === "object" ? (value as Record<string, unknown>)[part] : undefined, row);
}

/** Whether path lookups on this file read the relational path index rather
    than enumerating every conversation, cold history included. */
export function registryHasPathIndex(file: Pick<RegistryFile, "conversations">): boolean {
  return pathReaders.has(file);
}

export function registryConversationsForPath(file: Pick<RegistryFile, "conversations">, path: string): RegistryFile["conversations"][string][] {
  const keys = pathReaders.get(file)?.(path);
  return keys ? keys.map(key => file.conversations[key]!).filter(Boolean) : Object.values(file.conversations).filter(row =>
    row.generations.some(generation => generation.path === path) || row.continuityPaths.includes(path));
}

/** The conversations that hold a generation of one entry row
    (`engine:sessionId`), in collection order. Over SQLite this reads the
    generation identity index rather than enumerating every conversation, cold
    history included; a plain file is enumerated. */
export function registryConversationsForEntryKey(file: RegistryFile, entryKey: string): RegistryFile["conversations"][string][] {
  const keys = entryKeyReaders.get(file)?.(entryKey);
  return keys ? keys.map(key => file.conversations[key]!).filter(Boolean) : Object.values(file.conversations).filter(row =>
    row.generations.some(generation => `${row.engine}:${generation.id}` === entryKey));
}

/** Physical row keys from the same generation index and transaction overlay.
    Plain files keep the existing conversation-reader fallback. */
export function registryConversationKeysForEntryKey(file: RegistryFile, entryKey: string): string[] | undefined {
  return entryKeyReaders.get(file)?.(entryKey);
}

/**
 * The rows of one collection that are not archived, in collection order. An
 * archive version is terminal by the archive's own rules (a dead entry with no
 * host or claim, a delivery that was delivered, failed, cancelled or
 * superseded, an operation owner with a terminal state), so a pass looking for
 * open work finds all of it here without reading retained history. A plain
 * file, or one this store did not assemble, yields every row.
 */
export function hotRegistryRows<C extends RowCollection>(file: RegistryFile, collection: C): Array<[string, RegistryFile[C][string]]> {
  const rows = file[collection] as Record<string, RegistryFile[C][string]>;
  const backing = mergedRows.get(rows)?.rows;
  if (backing && deliveryCollection(collection)) return Object.entries(backing) as Array<[string, RegistryFile[C][string]]>;
  const cold = coldKeyReaders.get(file)?.(collection);
  if (!cold?.size) return Object.entries(rows);
  return (mergedKeysOf(rows) ?? Object.keys(rows)).flatMap((key) => cold.has(key) ? [] : [[key, rows[key]!] as [string, RegistryFile[C][string]]]);
}

/** Iterate the pinned hot backing rows without materializing the merged
 * archive or allocating an array of key/value pairs for a background walk. */
export function* hotRegistryKeys(file: RegistryFile, collection: "entries" | "deliveryOperationOwners" | "heldDeliveries") {
  const rows = file[collection];
  const hot = mergedRows.get(rows)?.rows ?? rows;
  const cold = coldKeyReaders.get(file)?.(collection);
  for (const key in hot) if (Object.hasOwn(hot, key) && !cold?.has(key)) yield key;
}

/** An archived delivery can supply an owner without any stored owner row.
 * Neither the hot backing object nor the ending index contains that key.
 * A detached envelope has no index reader, so cover its entire pinned list. */
export function* unindexedEndingOwnerKeys(file: RegistryFile) {
  const merged = mergedRows.get(file.deliveryOperationOwners);
  if (merged && !endedOwnerReaders.has(file)) {
    yield* merged.keys;
    return;
  }
  yield* hotRegistryKeys(file, "deliveryOperationOwners");
  if (merged?.archived.synthetic) yield* merged.archived.synthetic.keys();
}

/**
 * The archived operation owners that may have ended at or after `since` (an
 * ISO instant), or undefined when this file is not a view over an archive and
 * the caller reads its rows. An archived owner is read through an accessor
 * that fetches and normalizes its version, so a sweep that enumerated the
 * collection to find the last seconds' endings read every archived owner
 * each time, a third of a second over retained history (#2761). The stored
 * instant decides here; an owner stored without one takes its delivery's, as
 * normalization does. The caller judges each named row as it reads it.
 */
export function archivedOwnersEndedSince(file: RegistryFile, since: string, page?: { limit: number; after?: string }): string[] | undefined {
  return endedOwnerReaders.get(file)?.(since, page);
}

/** Whether this view's membership selection still describes current state.
    Unrelated host progress does not change a selection. A missing or capped
    journal proves nothing, so the caller must prepare another view. */
export function registryStartupSelectionUnchanged(file: RegistryFile): boolean | undefined {
  const proof = registryStartupSelectionProof(file);
  return proof === undefined ? undefined : proof?.changes.length === 0;
}

const startupLaunchStates = ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"];
const startupSelectionCollections = ["entries", "conversations", "receipts", "memberships", "conversationAliases"] as const;
type StartupSelectionChange = { collection: typeof startupSelectionCollections[number]; key: string };
type StartupSelectionProof = {
  identity: string | null;
  revision: number;
  changes: StartupSelectionChange[];
  /** Decode only the membership payloads already read at this journal cut.
      A changed key absent from the result was deleted. */
  membershipRows?: () => RegistryFile["memberships"];
};

/** Deltas against an immutable selection, at the returned journal revision.
    Null means the change journal cannot prove the delta. */
export function registryStartupSelectionProof(file: RegistryFile): StartupSelectionProof | null | undefined {
  return startupSelectionReaders.get(file)?.();
}

function startupSelectionFacts(collection: string, row: unknown): string {
  if (row === undefined) return "absent";
  if (collection === "memberships" || collection === "conversationAliases") return JSON.stringify(row);
  const value = row as Record<string, unknown>;
  if (collection === "entries") {
    const host = value.structuredHost as { kind?: unknown } | null;
    const legacyHost = value.host as { kind?: unknown } | null;
    const key = value.key as { engine?: unknown; sessionId?: unknown } | null;
    return JSON.stringify([host?.kind, legacyHost?.kind, key?.engine, key?.sessionId, value.artifactPath]);
  }
  if (collection === "conversations") return JSON.stringify([value.id, value.engine,
    (value.generations as Array<{ id: unknown; path: unknown }> | undefined)?.map(generation => [generation.id, generation.path])]);
  const pending = startupLaunchStates.includes(String(value.state));
  return JSON.stringify(pending ? [value.conversationId] : []);
}

/** JSON snapshots are immutable and have no change journal. Compare the
    inputs shared with the SQLite proof before reusing a startup projection. */
export function registryStartupSnapshotChanges(previous: RegistryFile, current: RegistryFile): StartupSelectionChange[] {
  const changes: StartupSelectionChange[] = [];
  for (const collection of startupSelectionCollections) {
    const before = previous[collection] as Record<string, unknown>;
    const after = current[collection] as Record<string, unknown>;
    for (const key of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (before[key] !== after[key] && startupSelectionFacts(collection, before[key]) !== startupSelectionFacts(collection, after[key])) {
        changes.push({ collection, key });
      }
    }
  }
  return changes;
}

/** Whether entry-key lookups on this file read the generation identity index. */
export function registryHasEntryKeyIndex(file: RegistryFile): boolean {
  return entryKeyReaders.has(file);
}

const conversationEntryKeySql = (records: string) => `SELECT conversation_id FROM (
  SELECT i.conversation_id, (SELECT r.row_order FROM ${records} r WHERE r.collection='conversations' AND r.row_key=i.conversation_id) AS row_order
  FROM (SELECT DISTINCT conversation_id FROM registry_generation_identities WHERE entry_key=?) i) WHERE row_order IS NOT NULL ORDER BY row_order`;

/* The owners of one transcript path, in collection order. Each owner's order
   is read by its key: joining the path index to the records view made SQLite
   expand every conversation of the view per lookup, 16 ms apiece over a
   retained registry (#2761). */
const conversationPathSql = (records: string) => `SELECT conversation_id FROM (
  SELECT p.conversation_id, (SELECT r.row_order FROM ${records} r WHERE r.collection='conversations' AND r.row_key=p.conversation_id) AS row_order
  FROM registry_conversation_paths p WHERE p.path=?) WHERE row_order IS NOT NULL ORDER BY row_order`;

/** Stored bytes of archived rows a store keeps normalized between passes.
    Retained conversations, entries, receipts and deliveries of a long-running
    installation fit; operation owners, the largest payloads, stay per commit. */
const COLD_STABLE_ROW_BYTES = 48 * 1024 * 1024;
const PROCESSLESS_ARCHIVE_ENTRY_LIMIT = 2048;

/** One published reader applies the retained journal in slices. A longer
    gap, a trimmed journal or a replaced file takes the whole preparation. */
const SLICED_REPLAY_JOURNAL_ENTRIES = 65_536;

type StoredRow = { collection: string; row_key: string; value_json: string; row_order: number };
export type SpawnMarkerBackup = {
  name: string;
  revision: number;
  row(collection: RowCollection, key: string): string | null;
};

type SpawnMarkerRepair = { key: string; launchId: string; backup: SpawnMarkerBackup };
type SpawnMarkerImage = { value_json: string; row_order: number };
type SpawnMarkerJournal = {
  backup: string;
  backupRevision: number;
  revision: number;
  rows: { collection: RowCollection; key: string; before: SpawnMarkerImage | null; after: SpawnMarkerImage | null }[];
  meta: { key: (typeof META_FIELDS)[number]; before: string | null; after: string | null }[];
};
export class SpawnMarkerBackupChangedError extends Error {}
const spawnMarkerJournalKey = (launchId: string) => `spawn_marker_settlement:${launchId}`;

const recoveryIndexes = [
  ...["heldDeliveries", "deliveryOperationOwners"].flatMap(collection => [
    [`registry_lookup_clientMessageId_${collection}`, "registry_rows", "clientMessageId", collection],
    [`registry_archive_clientMessageId_${collection}`, "registry_archive", "clientMessageId", collection],
    [`registry_lookup_clientMessageId_conversationId_${collection}`, "registry_rows", "clientMessageId", collection, "conversationId"],
  ]),
  ["registry_lookup_launchId", "registry_rows", "launchId", "receipts"],
  ["registry_archive_launchId", "registry_archive", "launchId", "receipts"],
  ["registry_lookup_parentConversationId", "registry_rows", "parentConversationId", "receipts"],
  ["registry_lookup_launchProfile_parentConversationId", "registry_rows", "launchProfile.parentConversationId", "receipts"],
  ["registry_lookup_pendingSpawnCapability_operationId", "registry_rows", "pendingSpawnCapability.operationId", "receipts"],
  ["registry_archive_launchProfile_parentConversationId", "registry_archive", "launchProfile.parentConversationId", "receipts"],
  ["registry_archive_pendingSpawnCapability_operationId", "registry_archive", "pendingSpawnCapability.operationId", "receipts"],
  ["registry_archive_pendingSpawnCapability_digest", "registry_archive", "pendingSpawnCapability.digest", "receipts"],
  ["registry_lookup_requestDigest", "registry_rows", "requestDigest", "receipts"],
  ["registry_lookup_supersedes_conversationId", "registry_rows", "supersedes.conversationId", "receipts"],
  ["registry_archive_request_digest", "registry_archive", "requestDigest", "receipts"],
  ["registry_archive_supersedes", "registry_archive", "supersedes.conversationId", "receipts"],
  ["registry_lookup_structuredHost_kind", "registry_rows", "structuredHost.kind", "entries"],
  ["registry_archive_structured_host_kind", "registry_archive", "structuredHost.kind", "entries"],
] as [string, string, string, string, string?][];

const recoveryIndexNames = recoveryIndexes.map(([name]) => name);
export function registryRecoveryIndexCount(db: BunDatabase): number {
  return db.query<{ count: number }, string[]>(`SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type='index' AND name IN (${recoveryIndexNames.map(() => "?").join(",")})`).get(...recoveryIndexNames)!.count;
}

export const STARTUP_FALLBACK_WATERMARK = "startup_fallback_watermark";
export type StartupFallbackSweep = {
  registry: string | null;
  journal: string | null;
  previous: string | null;
  archiveId: number;
  keys: string[];
};

type MetaRow = { key: string; value: string };
/** `written` orders cache writes, so a whole reload knows which entries
    another reader or a commit added while it ran. */
type CachedRow = { valueJson: string; parsed: unknown; written: number };
let rowCacheWrites = 0;
/* A cached parse is shared by every snapshot and reader that reads the same
   stored JSON, so nothing may change it in place. Tests freeze each one: a
   write through any path that reaches a cached parse throws there, which is
   the proof the shared cache relies on. Production skips the walk. */
const FREEZE_CACHED_ROW_PARSES = process.env.NODE_ENV === "test";
function cachedRowParse(parsed: unknown): unknown {
  return FREEZE_CACHED_ROW_PARSES ? deepFreeze(parsed) : parsed;
}

/** The frozen view owns the census. Only recent keyed reads need a second,
 * mutable parse. Bound both bulk fills and writes, including oversized rows. */
class ParsedRows extends MeasuredCache<string, CachedRow> {
  private bytes = 0;

  constructor(collection: RowCollection) {
    super(`rows.${collection}`, "agent/sqliteRegistryStore", entry => entry.valueJson.length * 2, "source-utf16");
  }

  override set(key: string, value: CachedRow): this {
    this.delete(key);
    const bytes = value.valueJson.length * 2;
    const limit = 4 * 1024 * 1024;
    if (bytes > limit) return this;
    while (this.size >= 256 || this.bytes + bytes > limit) this.delete(this.keys().next().value!);
    this.bytes += bytes;
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const row = this.get(key);
    if (!row) return false;
    this.bytes -= row.valueJson.length * 2;
    return super.delete(key);
  }

  override clear(): void { super.clear(); this.bytes = 0; }
}

/** Per grant-bearing row, the stored JSON it was decided from and the MCP lists
    the assembled decision left on it: one for an entry or a receipt, one per
    generation for a conversation. */
type RecordedGrant = { storedJson: string | undefined; lists: readonly (readonly string[] | undefined)[] };
/** `stamp` detects commits since the last read. The row journal then removes
    decisions whose source rows changed, including changes that did not bump
    the registry revision. */
type GrantDecisions = {
  revision: number;
  stamp: string;
  changeId: number;
  rows: Map<string, RecordedGrant>;
  sourceTargets: Map<string, Set<string>>;
  entryPaths: Map<string, Set<string>>;
  receiptConversations: Map<string, Set<string>>;
  receiptKeys: Map<string, Set<string>>;
  conversationByEntryKey: Map<string, Set<string>>;
  conversationByPath: Map<string, Set<string>>;
  childGrantSources: Map<string, { parentId: string; launchId: string }>;
};
type GrantProfileRow = { launchProfile?: { mcpServers?: string[] } | null; generations?: { launchProfile?: { mcpServers?: string[] } }[] };
type ColdGrantDecision = { lists: (string[] | undefined)[]; dependencies: Set<string> };
/** A mutation's own version of the rows it rewrote: undefined for a row it has
    not touched, null for one it deleted. */
type TransactionGrantRows = {
  row: (collection: RowCollection, key: string) => { row: unknown } | null | undefined;
  dirty: (collection: RowCollection) => Iterable<string>;
};

/** Stored identity matches, corrected by the rows this transaction rewrote:
    a rewritten row is selected exactly when its current version matches. */
function transactionSelection<R>(
  transaction: TransactionGrantRows | undefined,
  collection: RowCollection,
  stored: readonly string[],
  matches: (row: R) => boolean,
): string[] {
  if (!transaction) return [...stored];
  const selected = new Set(stored);
  for (const key of transaction.dirty(collection)) {
    const local = transaction.row(collection,key);
    if (local === undefined) continue;
    if (local && matches(local.row as R)) selected.add(key);
    else selected.delete(key);
  }
  return [...selected];
}

const authorityDependency = (kind: string, key: string) => `${kind}\u0000${key}`;

const grantDecisionKey = (collection: string, key: string) => `${collection}\u0000${key}`;

function grantLists(collection: string, row: GrantProfileRow): (string[] | undefined)[] {
  return collection === "conversations"
    ? (row.generations ?? []).map((generation) => generation.launchProfile?.mcpServers)
    : [row.launchProfile?.mcpServers];
}

/** Read off a file the assembled decision has just run over. `storedJson`
    names the stored row each decision was made from. */
function recordGrantDecisions(
  file: RegistryFile,
  revision: number,
  stamp: string,
  changeId: number,
  storedJson: (collection: RowCollection, key: string) => string | undefined,
): GrantDecisions {
  const rows = new Map<string, RecordedGrant>();
  const decisions: GrantDecisions = {
    revision, stamp, changeId, rows,
    sourceTargets: new Map(), entryPaths: new Map(), receiptConversations: new Map(), receiptKeys: new Map(),
    conversationByEntryKey: new Map(), conversationByPath: new Map(), childGrantSources: new Map(),
  };
  for (const collection of ["entries", "receipts", "conversations"] as const) {
    for (const [key, row] of Object.entries(file[collection] as Record<string, GrantProfileRow>)) {
      rows.set(grantDecisionKey(collection, key), {
        storedJson: storedJson(collection, key),
        lists: grantLists(collection, row).map((list) => list && [...list]),
      });
      if (collection === "entries") addIndexedTarget(decisions.entryPaths, (row as RegistryFile["entries"][string]).artifactPath, grantDecisionKey(collection, key));
      if (collection === "receipts") indexReceipt(decisions, key, row as RegistryFile["receipts"][string]);
    }
  }
  for (const [key, row] of Object.entries(file.conversations)) indexGrantSource(decisions, "conversations", key, row);
  for (const [key, row] of Object.entries(file.lineageEdges)) indexGrantSource(decisions, "lineageEdges", key, row);
  for (const [key, row] of Object.entries(file.lineageEdges)) indexChildGrantSources(decisions, key, row);
  return decisions;
}

function addIndexedTarget(index: Map<string, Set<string>>, source: string | null | undefined, target: string): void {
  if (!source) return;
  const targets = index.get(source) ?? new Set<string>();
  targets.add(target);
  index.set(source, targets);
}

function indexReceipt(decisions: GrantDecisions, key: string, receipt: RegistryFile["receipts"][string]): void {
  const target = grantDecisionKey("receipts", key);
  addIndexedTarget(decisions.receiptConversations, receipt.conversationId, target);
  if (receipt.conversationId) {
    addIndexedTarget(decisions.sourceTargets, grantDecisionKey("conversations", receipt.conversationId), target);
    addIndexedTarget(decisions.sourceTargets, grantDecisionKey("lineageEdges", receipt.conversationId), target);
  }
  if (receipt.key) {
    const entryKey = sessionKeyId(receipt.key);
    addIndexedTarget(decisions.receiptKeys, entryKey, target);
    for (const conversationId of decisions.conversationByEntryKey.get(entryKey) ?? []) {
      addIndexedTarget(decisions.sourceTargets, grantDecisionKey("conversations", conversationId), target);
      addIndexedTarget(decisions.sourceTargets, grantDecisionKey("lineageEdges", conversationId), target);
    }
  }
}

function indexGrantSource(decisions: GrantDecisions, collection: "conversations" | "lineageEdges", key: string, row: unknown): Set<string> {
  const source = grantDecisionKey(collection, key);
  const targets = decisions.sourceTargets.get(source) ?? new Set<string>();
  if (collection === "conversations") {
    targets.add(grantDecisionKey("conversations", key));
    for (const receipt of decisions.receiptConversations.get(key) ?? []) targets.add(receipt);
    const conversation = row as RegistryFile["conversations"][string];
    for (const generation of conversation.generations) {
      const entryKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
      addIndexedTarget(decisions.conversationByEntryKey, entryKey, key);
      addIndexedTarget(decisions.conversationByPath, generation.path, key);
      targets.add(grantDecisionKey("entries", entryKey));
      for (const receipt of decisions.receiptKeys.get(entryKey) ?? []) targets.add(receipt);
      for (const entry of decisions.entryPaths.get(generation.path) ?? []) targets.add(entry);
    }
    // A later edge edit must also invalidate targets introduced by this conversation edit.
    const edgeTargets = decisions.sourceTargets.get(grantDecisionKey("lineageEdges", key));
    if (edgeTargets) for (const target of targets) edgeTargets.add(target);
  } else {
    targets.add(grantDecisionKey("conversations", key));
    for (const target of decisions.sourceTargets.get(grantDecisionKey("conversations", key)) ?? []) targets.add(target);
    const edge = row as RegistryFile["lineageEdges"][string];
    if (edge.evidence?.launchId) targets.add(grantDecisionKey("receipts", edge.evidence.launchId));
  }
  decisions.sourceTargets.set(source, targets);
  return targets;
}

/** A child's decision also reads its seat and admitting receipt. Mirror the
    child's targets onto both sources so a keyed cache cannot outlive either
    revocation, including a raw SQLite commit without a revision bump. */
function indexChildGrantSources(decisions: GrantDecisions, childId: string, edge: RegistryFile["lineageEdges"][string]): void {
  const parentId = edge.parentConversationId;
  const launchId = edge.evidence?.launchId;
  if (!parentId || !launchId || parentId === childId) {
    decisions.childGrantSources.delete(childId);
    return;
  }
  decisions.childGrantSources.set(childId, { parentId, launchId });
  syncChildGrantTargets(decisions, childId);
}

function syncChildGrantTargets(decisions: GrantDecisions, childId: string): void {
  const sources = decisions.childGrantSources.get(childId);
  if (!sources) return;
  const edgeSource = grantDecisionKey("lineageEdges", childId);
  const targets = decisions.sourceTargets.get(edgeSource) ?? new Set<string>();
  for (const target of decisions.sourceTargets.get(grantDecisionKey("conversations", childId)) ?? []) targets.add(target);
  decisions.sourceTargets.set(edgeSource, targets);
  for (const target of targets) {
    addIndexedTarget(decisions.sourceTargets, grantDecisionKey("conversations", sources.parentId), target);
    addIndexedTarget(decisions.sourceTargets, grantDecisionKey("lineageEdges", sources.parentId), target);
    addIndexedTarget(decisions.sourceTargets, grantDecisionKey("receipts", sources.launchId), target);
  }
}

/** Gives one row what the assembled decision gave it, but only when the row is
    stored exactly as it was when that decision ran: a row rewritten without a
    revision can never inherit a decision made about its predecessor. False
    when the record cannot say, so the caller decides in full. */
function applyRecordedGrantDecision(
  decisions: GrantDecisions,
  collection: string,
  key: string,
  storedJson: string | null | undefined,
  row: unknown,
  rewritten: () => void,
): boolean {
  // The decision reads lineage edges and never rewrites one.
  if (collection === "lineageEdges") return true;
  const recorded = decisions.rows.get(grantDecisionKey(collection, key));
  if (!recorded || recorded.storedJson === undefined || recorded.storedJson !== storedJson) return false;
  const target = row as GrantProfileRow;
  const profiles = collection === "conversations"
    ? (target.generations ?? []).map((generation) => generation.launchProfile)
    : [target.launchProfile];
  if (recorded.lists.length !== profiles.length) return false;
  for (const [index, profile] of profiles.entries()) {
    if ((profile?.mcpServers === undefined) !== (recorded.lists[index] === undefined)) return false;
  }
  let changed = false;
  for (const [index, profile] of profiles.entries()) {
    const list = recorded.lists[index];
    if (!profile?.mcpServers || !list) continue;
    if (profile.mcpServers.length !== list.length || profile.mcpServers.some((name, at) => name !== list[at])) changed = true;
    profile.mcpServers = [...list];
  }
  // A mutation persists what the decision rewrote, as it does after the full one.
  if (changed) rewritten();
  return true;
}

interface RegistryChanges {
  rows: Map<RowCollection, Map<string, string | null>>;
  meta: Set<(typeof META_FIELDS)[number]>;
  order: Set<RowCollection>;
  antigravityStates: Map<string, string | null>;
}

export interface SqliteRegistrySnapshot {
  file: RegistryFile;
  revision: number;
}

export interface SqliteRegistryReplacement extends SqliteRegistrySnapshot {
  replaced: boolean;
}

export interface SqliteRegistryMutation<T> {
  result: T;
  file: RegistryFile | null;
  revision: number;
}

export interface RegistryDeliveryCompactionChanges {
  changeId: number;
  full: boolean;
  deliveryIds: string[];
  ownerOperationIds: string[];
}

export class RegistryMutationRetryLimitError extends Error {
  override name = "RegistryMutationRetryLimitError";
  constructor(readonly operationName: string, readonly attempts: number) {
    super(`registry mutation ${operationName} exceeded ${attempts} attempts`);
  }
}

export interface SqliteRegistryStoreOptions {
  /** MCP readers can use an older schema until its serving owner migrates it. */
  allowArchiveMigration?: boolean;
  /** The legacy registry to import on first boot. A loader is called only
      when the store holds no import marker, so an initialised store never
      reads the JSON. */
  initialSnapshot: RegistryFile | (() => RegistryFile);
  /** Runs inside the import transaction with the source as it was decided and
      the snapshot read back from the new rows. Throwing rolls the import back,
      leaving the store unmarked. */
  verifyImport?(source: RegistryFile, imported: RegistryFile): void;
  /** Open an existing, imported store for reading only: no schema, no import,
      no file-mode changes. A preview uses it to see the registry without
      performing any of a writer's startup work. */
  readOnly?: boolean;
  /** One-shot checkout maintenance on an already initialized registry. */
  existingWriter?: boolean;
  /** The serving session route opens under async admission and prepares its
      first cold-key projection cooperatively before reading. */
  deferColdKeyInitialization?: boolean;
  /** Row mode applies structural bounds while deferring the grant decision
      until SQLite has assembled the receipt, edge and parent attestations. */
  normalize(value: unknown, mode?: { deferStoredGrantDecision: true }): RegistryFile;
  /** Grant bound for the assembled-snapshot rebound below, matching whatever
      `normalize` enforces. Production omits both; a test supplies a policy that
      HAS a grantable connector, because the shipped bound has none and an empty
      bound cannot tell an origin reset from itself (issue #739). */
  mcpGrantPolicy?: McpGrantPolicy;
  onWriterWait?(durationMs: number): void;
  /** A committed change to quota, host, conversation or delivery evidence. */
  onCreditGuardChange?(): void;
  onSnapshotLoad?(): void;
  onRowPayloadRead?(collection: RowCollection, count: number): void;
  /** Test observer for the exact SQL used by the bounded cwd protection read. */
  onWorktreeProtectionQuery?(collection: "entries" | "conversations", sql: string, bindings: readonly (string | null)[]): void;
  onRowPayloadParse?(collection: RowCollection, count: number): void;
  onRevisionQuery?(): void;
  /** False keeps no parse of hot rows between reads (see `parseRow`). A
      process that reads the registry seldom and replays the journal between
      reads gains nothing from the cache and holds every hot row's stored
      JSON and its parse for its lifetime. Default true. */
  retainRowParses?: boolean;
  /** Test seam for the hard ceiling; production uses two attempts. */
  maxMutationAttempts?: number;
  /** Test seam for the writer-acquisition deadline: the clock it is measured
      on, read once when the wait starts and once after every busy attempt.
      Production omits it and measures on `performance.now()`. */
  writerClock?(): number;
}

/**
 * A registry file no undecided MCP grant can leave (#739).
 *
 * The three row writers below take ONLY this type, and `markDecided` is the one
 * place that mints it, so a new persist path cannot be written without the
 * decision — it is a compile error, not a convention a future path has to know
 * about. That is the difference between this and enumerating today's callers:
 * enumeration notices a fourth entry point after somebody adds it, this one
 * refuses to let it be expressed.
 *
 * A file earns the brand two ways, and they are the same guarantee reached
 * differently:
 *
 *  - `decideAssembled` has run {@link reboundAssembledMcpGrants} over the whole
 *    of it, which is what a payload arriving from OUTSIDE the store needs;
 *  - it came from the lazy loader, whose row accessors run that same decision
 *    before handing out any row that claims more than the baseline, which is
 *    what a mutation reading rows one at a time needs.
 *
 * The brand is a runtime WeakSet as well as a type, so an `as` cast that skips
 * `markDecided` still throws at the write rather than silently persisting.
 */
declare const DECIDED: unique symbol;
export type DecidedRegistryFile = RegistryFile & { readonly [DECIDED]: true };

type HotSnapshot = SqliteRegistrySnapshot & { deferred: ColdHeader[]; legacy: LegacyReceipts };
type StampedSnapshot = SqliteRegistrySnapshot & { stamp: string; deferred?: ColdHeader[]; legacy?: LegacyReceipts; independentReceipts?: boolean };
/** One sliced journal replay and its outcome once its steps are exhausted. */
type SliceReplay = {
  steps: Generator<void, StampedSnapshot | null>;
  /** Set while a step runs, so a read reached from inside it cannot re-enter. */
  running: boolean;
  done: boolean;
  result: StampedSnapshot | null;
  error?: unknown;
};

/** Mutable snapshots own their changes. Accessors defer copying a row until
    the caller reads it; JSON serialization and structuredClone still read a
    complete, ordinary object. Cold rows remain pinned to the reader view that
    created the snapshot. */
function detachedWriterSnapshot(source: RegistryFile): RegistryFile {
  const detached = {} as RegistryFile;
  for (const field of Object.keys(source) as Array<keyof RegistryFile>) {
    if (!ROW_COLLECTION_KEYS.has(field)) {
      Object.defineProperty(detached, field, {
        enumerable: true, configurable: true, writable: true, value: structuredClone(source[field]),
      });
      continue;
    }
    const collection = field as RowCollection;
    const install = (value: unknown) => Object.defineProperty(detached, collection, {
      enumerable: true, configurable: true, writable: true, value,
    });
    Object.defineProperty(detached, collection, {
      enumerable: true, configurable: true,
      set: install,
      get: () => {
        const rows: Record<string, unknown> = {};
        for (const key of Object.keys(source[collection])) {
          const put = (value: unknown) => Object.defineProperty(rows, key, {
            enumerable: true, configurable: true, writable: true, value,
          });
          Object.defineProperty(rows, key, {
            enumerable: true, configurable: true, set: put,
            get: () => {
              const value = structuredClone((source[collection] as Record<string, unknown>)[key]);
              put(value);
              return value;
            },
          });
        }
        install(rows);
        return rows;
      },
    });
  }
  return detached;
}

/** Keep hot normalized rows in the writer owner. A cold property remains a
    reader-view accessor, so it is parsed only when the writer asks for it. */
function mergedWriterRows(
  hot: Record<string, unknown>,
  merged: Record<string, unknown>,
): Record<string, unknown> {
  return new Proxy(hot, {
    get: (target, property, receiver) => Object.hasOwn(target, property)
      ? Reflect.get(target, property, receiver)
      : Reflect.get(merged, property, merged),
    set: (target, property, value) => Reflect.set(target, property, value),
    deleteProperty: (target, property) => Reflect.deleteProperty(target, property),
    has: (target, property) => Reflect.has(target, property) || Reflect.has(merged, property),
    ownKeys: () => Reflect.ownKeys(merged),
    getOwnPropertyDescriptor: (target, property) => {
      const hotDescriptor = Reflect.getOwnPropertyDescriptor(target, property);
      if (hotDescriptor) return hotDescriptor;
      const coldDescriptor = Reflect.getOwnPropertyDescriptor(merged, property);
      return coldDescriptor ? { ...coldDescriptor, configurable: true } : undefined;
    },
  });
}

/** The key list of one merged collection and the frozen object that carries
    it. Views with the same keys in the same order share one, whichever store
    built them. The object gets its accessors, one per key, the first time a
    caller asks for keys or descriptors; a keyed read never needs them. A new
    list takes over the accessor functions of an earlier complete list. */
type MergedKeyShape = {
  keys: readonly string[];
  source?: MergedKeySource;
  target: Record<string, unknown>;
  /** Set once every key has its accessor and the object is closed. */
  getters: Map<string, () => unknown> | null;
  /** Until then, the accessor functions of an earlier complete list. */
  inherited: ReadonlyMap<string, () => unknown> | null;
};
type VersionIndex = Pick<ReadonlyMap<string, number>, "size" | "has" | "get"> &
  Iterable<[string, number]> & { keys(): Iterable<string> };

/** A settled delivery usually adds a key at the end of two large indexes.
    Pin their immutable prefix and copy only a bounded suffix. No generation
    references its predecessor. Removals, replacements, out-of-order inserts
    and a full suffix go through the ordinary ordered rebuild. */
class AppendedVersions implements VersionIndex {
  readonly prefix: Map<string, number>;
  readonly suffix: Map<string, number>;

  constructor(previous: Map<string, number> | AppendedVersions, added: readonly ColdHeader[]) {
    this.prefix = previous instanceof AppendedVersions ? previous.prefix : previous;
    this.suffix = new Map(previous instanceof AppendedVersions ? previous.suffix : undefined);
    for (const header of added) this.suffix.set(header.row_key, header.archive_id);
  }

  get size() { return this.prefix.size + this.suffix.size; }
  get(key: string) { return this.prefix.get(key) ?? this.suffix.get(key); }
  has(key: string) { return this.prefix.has(key) || this.suffix.has(key); }
  *keys() { yield* this.prefix.keys(); yield* this.suffix.keys(); }
  *[Symbol.iterator]() { yield* this.prefix; yield* this.suffix; }
}
type VersionIndexes = Map<RowCollection, Map<string, number> | AppendedVersions>;

/** What a key list was filtered from. The next build of the collection takes
    the list over, or appends to it, when its own inputs name the same keys;
    walking 78,000 stored owners to find that out held the loop on every
    accepted send. The references are weak: a shape outlives its readers. */
type MergedKeySource = {
  order: WeakRef<readonly string[]>;
  ids: WeakRef<VersionIndex>;
  synthetic: WeakRef<ReadonlyMap<string, string>> | null;
  hot: ReadonlySet<string>;
};
/** The stored order a longer one extends, with the keys that follow it. */
const orderAppends = new WeakMap<readonly string[], { from: WeakRef<readonly string[]>; keys: readonly string[] }>();
/** Returned by an archived-row read for a key the collection does not archive. */
const NOT_ARCHIVED: unique symbol = Symbol("not archived");
const NO_ARCHIVED_IDS: ReadonlyMap<string, number> = new Map();
/** The archived rows of one merged collection, with no function and no
    descriptor per row: each key's immutable version, the grant lists the
    decision pinned on versions that claim more than the baseline, and for
    operation owners those synthesized from archived deliveries (operation id
    to delivery id). `read` answers {@link NOT_ARCHIVED} for any other key. */
type DeliveryCut = { changeId: number; admissions?: ReadonlyMap<string, unknown[]>; hosted?: HostedReceipts;
  conversations?: RegistryFile["conversations"]; aliases?: RegistryFile["conversationAliases"] };
type ArchivedRows = {
  readonly cut: DeliveryCut;
  readonly ids: VersionIndex;
  readonly synthetic: ReadonlyMap<string, string> | null;
  readonly read: (key: string, view: object) => unknown;
};
/** What the shared accessors of a merged collection read for one view. */
type MergedRows = { archived: ArchivedRows; rows: Record<string, unknown>; keys: readonly string[] };
const mergedRows = new WeakMap<object, MergedRows>();
/** The deliveries and store stamp an operation owner of one view reads against. */
type OwnerView = { deliveries: { read: () => RegistryFile["heldDeliveries"] }; stamp: string };
type OwnerDependency = { operationId: string; deliveryId: string; version: number | null };

// An archived delivery has an immutable version. Absence is stable too
// (null), but a hot delivery (undefined) must be read in its own snapshot.
function ownerDeliveryVersion(view: OwnerView, id: string): number | null | undefined {
  const deliveries = view.deliveries.read();
  const version = mergedRows.get(deliveries)?.archived.ids.get(id);
  if (version !== undefined) return version > 0 ? version : undefined;
  return id in deliveries ? undefined : null;
}

const ownerViews = new WeakMap<object, OwnerView>();
type MergedArchiveReader = (() => Record<string, unknown>) & { primeSteps: () => Generator<void> };

function readMergedRow(view: object, key: string): unknown {
  const state = mergedRows.get(view);
  if (!state) throw new TypeError("registry row accessor read outside its collection");
  const archived = state.archived.read(key, view);
  return archived === NOT_ARCHIVED ? state.rows[key] : archived;
}

function archivedHas(archived: ArchivedRows, key: string): boolean {
  return archived.ids.has(key) || archived.synthetic?.has(key) === true;
}

/** The keys that follow an earlier key list when nothing else about it
    changed: the archived rows are the same ones, the stored order is the same
    or only grew at its end, and the hot rows differ by those appended keys at
    most. Null when the list has to be filtered from the order again. */
function* followingKeys(
  source: MergedKeySource, order: readonly string[], archived: ArchivedRows, hot: ReadonlySet<string>,
): Generator<void, string[] | null> {
  if (source.ids.deref() !== archived.ids || (source.synthetic?.deref() ?? null) !== archived.synthetic) return null;
  const from = source.order.deref();
  const append = from === order ? undefined : orderAppends.get(order);
  if (!from || (from !== order && append?.from.deref() !== from)) return null;
  const appended = new Set(append?.keys);
  let carried = 0;
  for (const key of hot) {
    if (source.hot.has(key)) carried++;
    else if (!appended.has(key)) return null;
    yield;
  }
  if (carried !== source.hot.size) return null;
  return [...appended].filter(key => archivedHas(archived,key) || hot.has(key));
}

/** The keys of a merged collection in its order, read without giving the
    collection its accessors; undefined for any other object. */
function mergedKeysOf(collection: object): readonly string[] | undefined {
  return mergedRows.get(collection)?.keys;
}

/** Traverse a complete immutable collection without constructing a payload
 * array or forcing the merged view to install every property descriptor. */
export function registryRowKeys(rows: object): readonly string[] {
  return mergedKeysOf(rows) ?? Object.keys(rows);
}

function ownerViewOf(collection: object): OwnerView {
  const view = ownerViews.get(collection);
  if (!view) throw new TypeError("registry operation owner read outside its collection");
  return view;
}

interface LazyRegistrySnapshot extends SqliteRegistrySnapshot {
  file: DecidedRegistryFile;
  changes(): RegistryChanges;
}

/**
 * A value about to enter a mutation, with every frozen object in it replaced by
 * a mutable copy. A writer that spreads a row of the shared reader view
 * (`upsert({ ...view.entries[id], status })`) carries the view's frozen nested
 * objects in: the tracking proxy cannot wrap a frozen object, and a later edit
 * in the same mutation could not change it. A frozen object cannot have been
 * changed by whoever holds it, so the copy loses no write.
 */
function writableJson<T>(value: T): T {
  if (value === null || typeof value !== "object") return value;
  if (Object.isFrozen(value)) return structuredClone(value);
  const record = value as Record<string, unknown>;
  for (const key of Object.keys(record)) {
    const child = record[key];
    const next = writableJson(child);
    if (next !== child) record[key] = next;
  }
  return value;
}

function writableDescriptor(descriptor: PropertyDescriptor): PropertyDescriptor {
  return "value" in descriptor ? { ...descriptor, value: writableJson(descriptor.value) } : descriptor;
}

function trackMutableJson<T>(
  value: T,
  markDirty: () => void,
  seen: WeakMap<object, object>,
): T {
  if (value === null || typeof value !== "object") return value;
  const object = value as object;
  const cached = seen.get(object);
  if (cached) return cached as T;
  const proxy = new Proxy(object, {
    get: (target, property, receiver) => trackMutableJson(Reflect.get(target, property, receiver), markDirty, seen),
    set: (target, property, next) => {
      markDirty();
      return Reflect.set(target, property, writableJson(next));
    },
    deleteProperty: (target, property) => {
      markDirty();
      return Reflect.deleteProperty(target, property);
    },
    defineProperty: (target, property, descriptor) => {
      markDirty();
      return Reflect.defineProperty(target, property, writableDescriptor(descriptor));
    },
  });
  seen.set(object, proxy);
  return proxy as T;
}

export interface RegistrySnapshotPreparationOptions {
  /** Restricted to the structured host census. Other callers need a complete view. */
  startup?: { kinds: readonly string[]; scope?: readonly string[]; work?: readonly string[]; conversationIds?: readonly string[] };
  recoveryIndexes?: boolean;
  onSlice?: () => void;
}

export interface NativeCallerArtifactPreparationOptions {
  waitUntilReady?: boolean;
  onSlice?: () => void;
}

export class SqliteAgentRegistryStore {
  private readonly db: BunDatabase;
  private nativeArtifactRead: NativeArtifactRead | null = null;
  /** One prepared snapshot owner, on its own read connection. The writer's
      keyed transactions remain available while it yields. */
  private preparedReader: SqliteAgentRegistryStore | null = null;
  /** The one shared preparation. Each caller waits under its own signal; the
      work itself stops only after every caller waiting on it has stopped, so
      an expired background reader cannot cancel startup's unexpired one. */
  private preparingReader: {
    run: Promise<SqliteRegistrySnapshot>;
    abort: AbortController;
    waiters: number;
    progressListeners: Set<() => void>;
    /** Set while the published reader replays the journal in slices. */
    sliced?: true;
  } | null = null;
  /** A journal replay this published reader runs in bounded slices
      (`startSliceReplay`). It holds one read transaction and changes the
      reader's bookkeeping as it goes, so every synchronous entry into the
      reader finishes it first (`finishSliceReplay`): no read ever sees a
      half-applied replay, and no second replay interleaves with it. */
  private sliceReplay: SliceReplay | null = null;
  private closed = false;
  /** Used while the wrapper retires a replaced inode, letting issued cold
      snapshots finish against their still-open reader connection. */
  private snapshotReadDatabase: BunDatabase | null = null;
  /** Weak ownership keeps issued snapshots detached without retaining callers'
      snapshots for the lifetime of the store. A close materializes only the
      snapshots callers still hold, before their lazy archive readers close. */
  private readonly issuedSnapshots = new Set<WeakRef<RegistryFile>>();
  private readonly normalize: (value: unknown, mode?: { deferStoredGrantDecision: true }) => RegistryFile;
  private readonly normalizePartial: (value: unknown) => RegistryFile;
  private readonly onCreditGuardChange: (() => void) | undefined;
  private readonly onWriterWait: ((durationMs: number) => void) | undefined;
  private readonly maxMutationAttempts: number;
  private readonly writerClock: () => number;
  /** Set while {@link withWriter} holds an open write transaction for the next {@link mutate}. */
  private writerHeld = false;
  private mutationBatch: false | "ordinary" | "inventory" = false;
  private onSnapshotLoad: (() => void) | undefined;
  private onRowPayloadRead: ((collection: RowCollection, count: number) => void) | undefined;
  private readonly onWorktreeProtectionQuery: SqliteRegistryStoreOptions["onWorktreeProtectionQuery"];
  private onRowPayloadParse: ((collection: RowCollection, count: number) => void) | undefined;
  private onRevisionQuery: (() => void) | undefined;
  /** Parsed hot rows by stored JSON. One map is shared by the writer store and
      every reader it prepares (`startReaderPreparation`): an entry is the parse
      of exactly the JSON it is keyed with, so it holds for any snapshot that
      reads that JSON, and cached parses are never changed in place (frozen
      under test, see `parseRow`). Each collection keeps only recent parses
      (`ParsedRows`); the frozen reader view owns the full hot census. */
  private rowCache = new Map<RowCollection, ParsedRows>();
  /** Set on a prepared reader that shares its writer store's `rowCache`. */
  private rowCacheBorrowed = false;
  private cwdIndexesPreparation: Promise<void> | null = null;
  private revisionCache: { signature: string; revision: number } | null = null;
  /** Stamped like the grant record: a complete snapshot is only ever handed
      out again over exactly the database it was loaded from. */
  private readOnlyCache: StampedSnapshot | null = null;
  /** One current writer source. Rows share the immutable reader's values;
      archive versions and grant/dependency tokens permit keyed refreshes.
      Callers own detached copies and cannot change this source. */
  private writerSnapshotCache: {
    source: RegistryFile; revision: number; stamp: string; view: RegistryFile; rowCount: number;
  } | null = null;
  /** Leave the first call on the existing reader path; later calls may build
      the bounded writer view even when another writer advances revision. */
  private writerSnapshotStarted = false;
  private snapshotChangeId = 0;
  private readOnlyHotFile: RegistryFile | null = null;
  private readonly archiveHeaders = cacheCounter(this, "archive-headers", "agent/sqliteRegistryStore", "count-only");
  private readonly coldReaderRows = new MeasuredCache<string, { key: string; stamp: string; row: unknown }>("cold-readers", "agent/sqliteRegistryStore");
  /** Normalized archived rows whose reading depends on nothing but their
      immutable version and the pinned grant decision or delivery version.
      They outlive commits, which the stamped cache above cannot: one
      writer committing every few dozen milliseconds left every pass over the
      history parsing all of it again (#2761). Bounded by stored bytes. */
  private coldStable = {
    limit: COLD_STABLE_ROW_BYTES,
    rows: new MeasuredCache<string, { identity: string | null; pinned: (string[] | undefined)[] | undefined; owner?: OwnerDependency; row: unknown; bytes: number }>("cold-stable", "agent/sqliteRegistryStore", entry => entry.bytes, "source-utf16"),
    bytes: 0,
  };
  /** Immutable grant/operation projections only, never archived payloads.
      Current cold versions bound this map; held views pin their own decisions. */
  private coldRowProjections = new Map<number, HistoryProjection>();
  private coldRowProjectionIdentity: string | null = null;
  /** Only effective lists and authority keys survive a refresh, never payloads.
      Reverse dependencies also track absent attestors and identity selectors. */
  private readonly coldGrantDecisions = new Map<number, ColdGrantDecision>();
  private readonly coldGrantTargets = new Map<string, Set<number>>();
  /** The cold layer of the last view: the mapping it was built from and, per
      collection, the hot rows it merged and the collection it produced. A
      refresh reuses a collection whose cold versions, hot rows and pinned
      grant decisions are all unchanged (#2761). */
  private coldViewCache: {
    signature: string;
    legacy: LegacyReceipts;
    residentHosts: HostedReceipts;
    /** Membership and version share one immutable index per collection. */
    coldIds: VersionIndexes;
    /** The headers of each collection, in archive order. */
    grouped: Map<RowCollection, ColdHeader[]>;
    forgets: number;
    /** Operation owners synthesized from archived deliveries that no stored owner names. */
    syntheticOwners: Map<string, string>;
    /** Digest of `syntheticOwners`, taken once per map. */
    synthetic: string;
    /** Immutable hot collections used to build this generation's row maps. */
    hotSources: Map<RowCollection, object>;
    /** `built` yields the merged collection, making it on first use when only
        its hot rows changed; `cold` is the reader of its archived rows,
        carried from build to build while its versions and decisions stand. */
    collections: Map<RowCollection, {
      hot: Map<string, unknown>; deliveries?: Map<string, unknown>; synthetic: string;
      built: () => Record<string, unknown>; cold?: ArchivedRows;
      /** The stored key order the collection was built with. */
      order?: readonly string[];
    }>;
  } | null = null;
  /** The key list each merged collection was last made with, for the next
      build to share. It holds no view and no database state, so the writer
      and every prepared reader share one: a new reader's first view, and the
      writer's after a preparation, take over the accessors already made. */
  private mergedShapes = new Map<RowCollection, MergedKeyShape>();
  /** Per stored owner order, that order with the owners that have none. */
  private readonly placedOwnerOrders = new WeakMap<readonly string[], readonly string[]>();
  /** Counts forgotten cold grant decisions; a change rebuilds the grant-bearing collections. */
  private coldGrantForgets = 0;
  /** Per projector and version, results normalized under each mapped key. */
  private readonly coldRowProjectionResults = new Map<string, Map<number, ReadonlyMap<string, { value: unknown } | null>>>();
  // A deferred id names exactly one row. Share one bounded projection cache
  // across projectors and versions instead of allocating a map per result.
  private readonly deferredProjections = new Map<string, unknown>();
  private coldGrantCursor: { changeId: number; stamp: string } | null = null;
  private processlessArchiveEntries = new Map<string, number>();
  private processlessArchiveSchemaVersion: number | null = null;
  private coldKeys = new Set<string>();
  private coldKeysStamp = "";
  /** The change journal position the cold key set was read at; 0 forces a full read. */
  private coldKeysChangeId = 0;
  private changesReady = false;
  private deferSettled = false;

  private deliveryVersionsAvailable(db: BunDatabase): boolean {
    // One release rollback. Older files remain readable before the startup owner upgrades them.
    if (process.env.LLV_REGISTRY_EAGER_DELIVERIES === "1") return false;
    return this.changesReady && sqliteObjectsExist(db, deliveryVersionObjects);
  }
  /** Whether this connection's file has the ending change queue; read on first use. */
  private endingQueueReady: boolean | undefined;
  /** Whether `registry_antigravity_agent_states` exists in this connection's DB. */
  private antigravityStatesTableReady: boolean | undefined;
  private recordsSource = "registry_rows";
  private readonly localRows = new MeasuredCache<string, { dataVersion: string; valueJson: string | null }>(
    "journal-replay", "agent/sqliteRegistryStore", row => (row.valueJson?.length ?? 0) * 2, "source-utf16");
  /** Reuse a frozen row only when the complete decided value agrees. */
  private readerViews = new RegistryReaderViews();
  /** What the assembled grant decision (#739) returned for every grant-bearing
      row at one stored revision. A keyed read of a row claiming more than the
      baseline otherwise assembles, clones and decides the whole file, per read:
      sixty such rows cost startup half a minute of blocked event loop. */
  private grantDecisions: GrantDecisions | null = null;
  private grantJournalReady = false;
  private pendingDeliveryOwnerOriginIndexReady = false;
  /* What each hot row's grant decision read: the rows and the identity
     lookups that attested to it, absent ones included. A refresh after another
     writer's commit decides again only the rows a journalled change can reach
     through these, where it used to decide every grant-bearing hot row after
     any conversation, receipt or lineage write (#2761). */
  private readonly hotGrantDependencies = new Map<string, Set<string>>();
  private readonly hotGrantTargets = new Map<string, Set<string>>();
  /** Every grant-claiming row of the hot view has its dependencies recorded. */
  private hotGrantsTracked = false;
  /* Each collection's keys in stored order, archived ones included, as of the
     read-only view. A refresh keeps a collection's order while every row the
     journal names still holds the position it held; reading and sorting every
     key of each changed collection was most of a refresh over retained
     history (#2761). */
  private readonly collectionOrders = new Map<RowCollection, { keys: string[]; orders: Map<string, number> }>();
  /** Whether registry_generation_identities is installed and backfilled. */
  private generationIdentitiesReady = false;

  private readonly mcpGrantPolicy: McpGrantPolicy | undefined;
  /** Runtime half of {@link DecidedRegistryFile}: the files this store has
      actually seen the decision run over, so an `as` cast cannot mint one. */
  private readonly decidedFiles = new WeakSet<object>();

  /** The sole mint. Everything that reaches a row writer passes through here. */
  private markDecided(file: RegistryFile): DecidedRegistryFile {
    this.decidedFiles.add(file);
    return file as DecidedRegistryFile;
  }

  /** For a payload arriving from outside the store, which has had no accessor
      gate applied to it: run the assembled decision over the whole file. */
  private decideAssembled(file: RegistryFile): DecidedRegistryFile {
    reboundAssembledMcpGrants(file, this.mcpGrantPolicy);
    return this.markDecided(file);
  }

  private assertDecided(file: DecidedRegistryFile): void {
    if (this.decidedFiles.has(file)) return;
    throw new Error("agent registry rows cannot be persisted before the MCP grant decision has run (#739)");
  }

  constructor(readonly filename: string, private readonly options: SqliteRegistryStoreOptions) {
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("SQLite registry modes require the Bun runtime");
    const { Database } = sqlite;
    this.normalize = options.normalize;
    this.normalizePartial = (value) => options.normalize(value, { deferStoredGrantDecision: true });
    this.onWriterWait = options.onWriterWait;
    this.onCreditGuardChange = options.onCreditGuardChange;
    this.maxMutationAttempts = options.maxMutationAttempts ?? 2;
    if (!Number.isInteger(this.maxMutationAttempts) || this.maxMutationAttempts < 1) {
      throw new RangeError("maxMutationAttempts must be a positive integer");
    }
    this.writerClock = options.writerClock ?? (() => performance.now());
    this.onSnapshotLoad = options.onSnapshotLoad;
    this.onRowPayloadRead = options.onRowPayloadRead;
    this.onWorktreeProtectionQuery = options.onWorktreeProtectionQuery;
    this.onRowPayloadParse = options.onRowPayloadParse;
    this.onRevisionQuery = options.onRevisionQuery;
    this.mcpGrantPolicy = options.mcpGrantPolicy;
    if (options.readOnly || options.existingWriter) {
      /* Bound to the file at its name like the writer below, so a preview
         held across a fallback restore reads the registry that now carries it. */
      this.db = openCurrentDatabase(filename, () => {
        const db = observeSqlite(new Database(filename, options.existingWriter
          ? { readwrite: true, create: false, strict: true }
          : { readonly: true, strict: true }), "registry");
        db.exec("PRAGMA busy_timeout = 0");
        if (options.existingWriter) {
          db.exec("PRAGMA synchronous = FULL");
          db.exec("PRAGMA foreign_keys = ON");
          return observeRegistryWriter(db, filename);
        }
        applySqliteMemoryMap(db);
        return db;
      }, { reopened: (db, previous) => this.onDatabaseReopened(db, previous) });
      try {
        const table = this.db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'registry_meta'").get();
        if (!table || !this.imported()) throw new Error(`${path.basename(filename)} holds no imported registry`);
        this.recordsSource = this.db.query("SELECT 1 FROM sqlite_master WHERE name='registry_records'").get() ? "registry_records" : "registry_rows";
        this.changesReady = Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE name='registry_changes'").get());
        this.deferSettled = this.deliveryVersionsAvailable(this.db);
        this.endingQueueReady = undefined;
        this.antigravityStatesTableReady = undefined;
        this.grantJournalReady = Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry_grant_changes'").get());
        this.pendingDeliveryOwnerOriginIndexReady = Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'registry_pending_delivery_owner_origin'").get());
        this.generationIdentitiesReady = this.generationIdentitiesInstalled(this.db);
        return;
      } catch (error) { this.db.close(); throw error; }
    }
    /* Bound to the file at its name: a registry the activation fallback
       replaced is reopened, never written through the moved handle. */
    this.db = openCurrentDatabase(filename, () => {
      const db = observeRegistryWriter(observeSqlite(new Database(filename, { create: true, strict: true }), "registry"), filename);
      try {
        db.exec(`PRAGMA busy_timeout = ${options.deferColdKeyInitialization ? 0 : 5000};`);
        /* An existing registry is opened without asking for its write lock
           (docs/design/viewer-stalls-root-cause.md, section 4.3): a process
           that started while another writer held the lock failed after the
           busy timeout before it could read one row. Setting `auto_vacuum`
           opens a write transaction, and on a database that already has
           tables it changes nothing, so only a new database is given it. */
        const existing = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_meta'").get());
        db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA journal_size_limit = 67108864; PRAGMA foreign_keys = ON;${existing ? "" : " PRAGMA auto_vacuum = INCREMENTAL;"}`);
        applySqliteMemoryMap(db);
        db.exec(`
        CREATE TABLE IF NOT EXISTS registry_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS registry_rows (
          collection TEXT NOT NULL,
          row_key TEXT NOT NULL,
          value_json TEXT NOT NULL,
          row_order INTEGER NOT NULL,
          PRIMARY KEY(collection, row_key)
        );
        `);
        if (!db.query("SELECT 1 FROM sqlite_master WHERE name = 'registry_legatus_reserve'").get()) {
          for (const sql of legatusReservationSchema) db.exec(sql);
        }
        // The current connection may reopen a database restored from a
        // predecessor that had no launch-setup index.
        if (options.allowArchiveMigration !== false) registryLaunchSetupIndexes.install(db, path.dirname(filename));
        // A restored pre-upgrade database can arrive under a held connection.
        // Install the journal on each connection, including one opened after a
        // file replacement, before any mutation can use it.
        db.exec(`
        CREATE TABLE IF NOT EXISTS registry_grant_changes (
          seq INTEGER PRIMARY KEY AUTOINCREMENT,
          collection TEXT NOT NULL,
          row_key TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS registry_grant_insert AFTER INSERT ON registry_rows
          WHEN NEW.collection IN ('entries', 'receipts', 'conversations', 'lineageEdges') BEGIN
          INSERT INTO registry_grant_changes(collection, row_key) VALUES (NEW.collection, NEW.row_key);
        END;
        CREATE TRIGGER IF NOT EXISTS registry_grant_update AFTER UPDATE ON registry_rows
          WHEN NEW.collection IN ('entries', 'receipts', 'conversations', 'lineageEdges') BEGIN
          INSERT INTO registry_grant_changes(collection, row_key) VALUES (NEW.collection, NEW.row_key);
        END;
        CREATE TRIGGER IF NOT EXISTS registry_grant_delete AFTER DELETE ON registry_rows
          WHEN OLD.collection IN ('entries', 'receipts', 'conversations', 'lineageEdges') BEGIN
          INSERT INTO registry_grant_changes(collection, row_key) VALUES (OLD.collection, OLD.row_key);
        END;
        `);
        if (options.allowArchiveMigration !== false && !registryArchiveSchemaInstalled(db, Database)) {
          assertStateStartupMutation(path.dirname(filename),"agent registry archive schema");
          withStartupTransaction(db, () => installRegistryArchiveSchema(db));
        }
        return db;
      } catch (error) {
        try { db.close(); } catch { /* preserve the initialization failure */ }
        throw error;
      }
    }, { reopened: (db, previous) => this.onDatabaseReopened(db, previous) });
    try {
    this.grantJournalReady = true;
    this.changesReady = Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE name='registry_changes'").get());
    this.deferSettled = this.deliveryVersionsAvailable(this.db);
    this.endingQueueReady = undefined;
    this.antigravityStatesTableReady = undefined;
    this.recordsSource = this.changesReady ? "registry_records" : "registry_rows";
    const columns = this.db.query<{ name: string }, []>("PRAGMA table_info(registry_rows)").all();
    if (!columns.some((column) => column.name === "row_order")) {
      this.runAtomically([
        "ALTER TABLE registry_rows ADD COLUMN row_order INTEGER NOT NULL DEFAULT 0",
        `WITH ordered AS (
          SELECT rowid, ROW_NUMBER() OVER (PARTITION BY collection ORDER BY rowid) - 1 AS position
          FROM registry_rows
        )
        UPDATE registry_rows
        SET row_order = (SELECT position FROM ordered WHERE ordered.rowid = registry_rows.rowid)`,
        `INSERT INTO registry_meta(key, value) VALUES ('schema_version', '2')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ]);
    }
    registryRowIndexes.install(this.db, path.dirname(filename));
    this.pendingDeliveryOwnerOriginIndexReady = Boolean(this.db.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'registry_pending_delivery_owner_origin'",
    ).get());
    // Recovery indexes are prepared separately with a yield between each
    // build; the remaining constructor indexes share the startup fence.
    registryLookupIndexes(options.allowArchiveMigration !== false).install(this.db, path.dirname(filename));
    /* A receipt's grant decision selects the lineage edges its launch created.
       The archive indexes that field; without the hot half each decision parsed
       every edge, about 6 ms apiece over a retained registry (#2761). */
    if (options.allowArchiveMigration !== false) registryEvidenceIndexes.install(this.db, path.dirname(filename));
    const livenessProjectionReady = this.meta("liveness_projection_version") === "2";
    /* An installed projection at the current version needs nothing, and a
       transaction that would create nothing still takes the write lock. */
    const livenessInstalled = livenessProjectionReady && sqliteObjectsExist(this.db, LIVENESS_PROJECTION_OBJECTS);
    // Replace the previous predicates and backfill under one startup lock.
    // A dead host can still own a scope after its live process is cleared.
    if (!livenessInstalled) this.runAtomically([
      `CREATE TABLE IF NOT EXISTS registry_liveness_entries (
        row_key TEXT PRIMARY KEY, row_order INTEGER NOT NULL
      )`,
      `CREATE TABLE IF NOT EXISTS registry_liveness_receipts (
        row_key TEXT PRIMARY KEY, row_order INTEGER NOT NULL
      )`,
      ...(!livenessProjectionReady ? [
        "DROP TRIGGER IF EXISTS registry_liveness_insert",
        "DROP TRIGGER IF EXISTS registry_liveness_update",
      ] : []),
      `CREATE TRIGGER IF NOT EXISTS registry_liveness_insert AFTER INSERT ON registry_rows
      WHEN NEW.collection IN ('entries','receipts') BEGIN
        DELETE FROM registry_liveness_entries WHERE NEW.collection='entries' AND row_key=NEW.row_key;
        DELETE FROM registry_liveness_receipts WHERE NEW.collection='receipts' AND row_key=NEW.row_key;
        INSERT INTO registry_liveness_entries(row_key,row_order)
          SELECT NEW.row_key,NEW.row_order WHERE NEW.collection='entries' AND (
            json_extract(NEW.value_json,'$.status')!='dead'
            OR json_extract(NEW.value_json,'$.host') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.process') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.scope.unit') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.memory.unit') IS NOT NULL
            OR json_extract(NEW.value_json,'$.claimOwner') IS NOT NULL
            OR json_extract(NEW.value_json,'$.pendingAction') IS NOT NULL
            OR COALESCE(json_array_length(NEW.value_json,'$.structuredTerminationSurvivors'),0)>0
          );
        INSERT INTO registry_liveness_receipts(row_key,row_order)
          SELECT NEW.row_key,NEW.row_order WHERE NEW.collection='receipts' AND (
            json_extract(NEW.value_json,'$.state') NOT IN ('completed','failed','conflicted')
            OR json_extract(NEW.value_json,'$.admissionOwner') IS NOT NULL
            OR json_extract(NEW.value_json,'$.queuedPinnedSpawn') IS NOT NULL
          );
      END`,
      `CREATE TRIGGER IF NOT EXISTS registry_liveness_update AFTER UPDATE ON registry_rows
      WHEN NEW.collection IN ('entries','receipts') BEGIN
        DELETE FROM registry_liveness_entries WHERE NEW.collection='entries' AND row_key=NEW.row_key;
        DELETE FROM registry_liveness_receipts WHERE NEW.collection='receipts' AND row_key=NEW.row_key;
        INSERT INTO registry_liveness_entries(row_key,row_order)
          SELECT NEW.row_key,NEW.row_order WHERE NEW.collection='entries' AND (
            json_extract(NEW.value_json,'$.status')!='dead'
            OR json_extract(NEW.value_json,'$.host') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.process') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.scope.unit') IS NOT NULL
            OR json_extract(NEW.value_json,'$.structuredHost.memory.unit') IS NOT NULL
            OR json_extract(NEW.value_json,'$.claimOwner') IS NOT NULL
            OR json_extract(NEW.value_json,'$.pendingAction') IS NOT NULL
            OR COALESCE(json_array_length(NEW.value_json,'$.structuredTerminationSurvivors'),0)>0
          );
        INSERT INTO registry_liveness_receipts(row_key,row_order)
          SELECT NEW.row_key,NEW.row_order WHERE NEW.collection='receipts' AND (
            json_extract(NEW.value_json,'$.state') NOT IN ('completed','failed','conflicted')
            OR json_extract(NEW.value_json,'$.admissionOwner') IS NOT NULL
            OR json_extract(NEW.value_json,'$.queuedPinnedSpawn') IS NOT NULL
          );
      END`,
      `CREATE TRIGGER IF NOT EXISTS registry_liveness_delete AFTER DELETE ON registry_rows BEGIN
        DELETE FROM registry_liveness_entries WHERE OLD.collection='entries' AND row_key=OLD.row_key;
        DELETE FROM registry_liveness_receipts WHERE OLD.collection='receipts' AND row_key=OLD.row_key;
      END`,
      ...(!livenessProjectionReady ? [
        `INSERT INTO registry_liveness_entries(row_key,row_order)
          SELECT row_key,row_order FROM registry_rows WHERE collection='entries' AND (
            json_extract(value_json,'$.status')!='dead' OR json_extract(value_json,'$.host') IS NOT NULL
            OR json_extract(value_json,'$.structuredHost.process') IS NOT NULL OR json_extract(value_json,'$.claimOwner') IS NOT NULL
            OR json_extract(value_json,'$.structuredHost.scope.unit') IS NOT NULL
            OR json_extract(value_json,'$.structuredHost.memory.unit') IS NOT NULL
            OR json_extract(value_json,'$.pendingAction') IS NOT NULL
            OR COALESCE(json_array_length(value_json,'$.structuredTerminationSurvivors'),0)>0
          ) ON CONFLICT(row_key) DO UPDATE SET row_order=excluded.row_order`,
        `INSERT INTO registry_liveness_receipts(row_key,row_order)
          SELECT row_key,row_order FROM registry_rows WHERE collection='receipts' AND (
            json_extract(value_json,'$.state') NOT IN ('completed','failed','conflicted')
            OR json_extract(value_json,'$.admissionOwner') IS NOT NULL OR json_extract(value_json,'$.queuedPinnedSpawn') IS NOT NULL
          ) ON CONFLICT(row_key) DO UPDATE SET row_order=excluded.row_order`,
        `INSERT INTO registry_meta(key,value) VALUES ('liveness_projection_version','2')
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
      ] : []),
    ]);
    registryLivenessIndexes.install(this.db, path.dirname(filename));
    // Array paths need a relational index. Triggers cover every writer,
    // including older releases sharing this journal during handover.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS registry_conversation_paths (
        path TEXT NOT NULL, conversation_id TEXT NOT NULL, PRIMARY KEY(path, conversation_id)
      );
    `);
    registryConversationPathIndexes.install(this.db, path.dirname(filename));
    registryInventoryIndexes.install(this.db, path.dirname(filename));
    // The outer UPSERT's conflict policy overrides a trigger's OR IGNORE.
    // Explicit UPSERT clauses keep overlapping generation/continuity paths
    // harmless, including writes from a predecessor release during handover.
    if (this.meta("conversation_paths_trigger_version") !== "2") {
      this.runAtomically([
        "DROP TRIGGER IF EXISTS registry_paths_insert",
        "DROP TRIGGER IF EXISTS registry_paths_update",
        "DROP TRIGGER IF EXISTS registry_paths_delete",
        `CREATE TRIGGER registry_paths_insert AFTER INSERT ON registry_rows WHEN NEW.collection = 'conversations' BEGIN
          INSERT INTO registry_conversation_paths SELECT json_extract(value, '$.path'), NEW.row_key FROM json_each(NEW.value_json, '$.generations') WHERE json_extract(value, '$.path') IS NOT NULL ON CONFLICT(path, conversation_id) DO NOTHING;
          INSERT INTO registry_conversation_paths SELECT value, NEW.row_key FROM json_each(NEW.value_json, '$.continuityPaths') WHERE true ON CONFLICT(path, conversation_id) DO NOTHING;
        END`,
        pathsUpdate,
        `CREATE TRIGGER registry_paths_delete AFTER DELETE ON registry_rows WHEN OLD.collection = 'conversations' BEGIN
          DELETE FROM registry_conversation_paths WHERE conversation_id = OLD.row_key;
        END`,
        `INSERT INTO registry_meta(key, value) VALUES ('conversation_paths_trigger_version', '2')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ]);
    }
    if (this.meta("conversation_paths_ready") !== "1") {
      this.runAtomically([
        "INSERT OR IGNORE INTO registry_conversation_paths SELECT json_extract(g.value, '$.path'), r.row_key FROM registry_rows r, json_each(r.value_json, '$.generations') g WHERE r.collection = 'conversations' AND json_extract(g.value, '$.path') IS NOT NULL",
        "INSERT OR IGNORE INTO registry_conversation_paths SELECT p.value, r.row_key FROM registry_rows r, json_each(r.value_json, '$.continuityPaths') p WHERE r.collection = 'conversations'",
        "INSERT OR REPLACE INTO registry_meta(key, value) VALUES ('conversation_paths_ready', '1')",
      ]);
    }
    // Each generation's entry identity and path, so a grant decision finds the
    // conversations attesting to an entry through an index. Expanding every
    // conversation's generations instead cost 34 ms per decision (#2761). Triggers keep it
    // current for every writer, including a predecessor during handover.
    if (options.allowArchiveMigration !== false && this.meta("generation_identities_version") !== "1") {
      assertStateStartupMutation(path.dirname(filename), "agent registry generation identity index");
      const identities = (row: "NEW") => `INSERT INTO registry_generation_identities(conversation_id, entry_key, path)
        SELECT ${row}.row_key, json_extract(${row}.value_json, '$.engine') || ':' || json_extract(g.value, '$.id'), json_extract(g.value, '$.path')
        FROM json_each(${row}.value_json, '$.generations') g`;
      this.runAtomically([
        `CREATE TABLE IF NOT EXISTS registry_generation_identities (
          conversation_id TEXT NOT NULL, entry_key TEXT, path TEXT
        )`,
        ...registryGenerationIndexes.statements,
        "DROP TRIGGER IF EXISTS registry_generation_identities_insert",
        "DROP TRIGGER IF EXISTS registry_generation_identities_update",
        "DROP TRIGGER IF EXISTS registry_generation_identities_delete",
        `CREATE TRIGGER registry_generation_identities_insert AFTER INSERT ON registry_rows WHEN NEW.collection = 'conversations' BEGIN
          ${identities("NEW")};
        END`,
        identitiesUpdate,
        `CREATE TRIGGER registry_generation_identities_delete AFTER DELETE ON registry_rows WHEN OLD.collection = 'conversations' BEGIN
          DELETE FROM registry_generation_identities WHERE conversation_id = OLD.row_key;
        END`,
        "DELETE FROM registry_generation_identities",
        `INSERT INTO registry_generation_identities(conversation_id, entry_key, path)
          SELECT r.row_key, json_extract(r.value_json, '$.engine') || ':' || json_extract(g.value, '$.id'), json_extract(g.value, '$.path')
          FROM registry_rows r, json_each(r.value_json, '$.generations') g WHERE r.collection = 'conversations'`,
        `INSERT INTO registry_meta(key, value) VALUES ('generation_identities_version', '1')
        ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      ]);
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_generation_identities'").get()) {
      registryGenerationIndexes.install(this.db, path.dirname(filename));
    }
    if (this.meta("termination_projection_version") === "4") {
      terminationIndexes.install(this.db, path.dirname(filename));
    } else if (options.allowArchiveMigration !== false) {
      assertStateStartupMutation(path.dirname(filename), "agent registry termination projection");
      withStartupTransaction(this.db, () => installTerminationProjection(this.db, this.recordsSource));
    }
    this.generationIdentitiesReady = this.generationIdentitiesInstalled(this.db);
    this.secureFiles();
    /* The import decides again under its own write lock; an imported
       registry never becomes unimported, so this read spares the lock. */
    if (!this.imported()) this.importFirstBoot(options.initialSnapshot, options.verifyImport);
    if (options.allowArchiveMigration !== false) this.migrateLegacyAntigravityAccountIds();
    if (options.allowArchiveMigration !== false) {
      this.prepareCallerIndexes();
      // Keep the existing backfill markers readable across rollback. Only the
      // update triggers changed, so upgrade their definitions without scanning rows.
      const definition = this.db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_master WHERE type='trigger' AND name=?");
      const replacements = Object.entries({
        registry_paths_update: pathsUpdate,
        registry_generation_identities_update: identitiesUpdate,
        registry_rows_termination_update: terminationUpdate(this.recordsSource),
        registry_rows_termination_version_update: terminationVersionUpdate,
        registry_caller_roots_update: callerRootsUpdate,
      }).flatMap(([name, sql]) => definition.get(name)?.sql === sql ? [] : [`DROP TRIGGER IF EXISTS ${name}`, sql]);
      if (replacements.length) {
        assertStateStartupMutation(path.dirname(filename), "agent registry conversation update triggers");
        this.runAtomically(replacements);
      }
      if (this.meta("native_caller_artifacts_version") !== NATIVE_CALLER_ARTIFACTS_V1_VERSION
        || this.meta("native_caller_artifacts_revision") !== NATIVE_CALLER_ARTIFACTS_REVISION) {
        assertStateStartupMutation(path.dirname(filename), "native MCP caller artifacts");
        withStartupTransaction(this.db, () => {
          if (this.meta("native_caller_artifacts_version") !== NATIVE_CALLER_ARTIFACTS_V1_VERSION
            || this.meta("native_caller_artifacts_revision") !== NATIVE_CALLER_ARTIFACTS_REVISION) {
            installNativeCallerArtifacts(this.db);
          }
        });
      }
    }
    if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_caller_roots'").get()) {
      registryCallerIndexes.install(this.db, path.dirname(filename));
    }
    if (this.meta("native_caller_artifacts_revision") === NATIVE_CALLER_ARTIFACTS_REVISION) {
      nativeCallerIndexes.install(this.db, path.dirname(filename));
    }
    registryFailureRepairIndexes.install(this.db, path.dirname(filename));
    if (this.changesReady && !options.deferColdKeyInitialization) this.refreshColdKeys();
    if (!options.readOnly && options.allowArchiveMigration !== false) {
      const hasMissingCwdIndex = registryArchiveCwdIndexes.statements.some(sql => {
        const name = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
        return !name || !this.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name);
      });
      if (hasMissingCwdIndex && this.db.query("SELECT 1 FROM registry_archive LIMIT 1 OFFSET 9999").get()) {
        // A large archive is indexed cooperatively after open; first reads stay
        // correct on the records view while the background indexes are absent.
        void this.prepareWorktreeProtectionIndexes().catch(error => {
        if (!this.closed) console.error("[agent registry] cwd index preparation deferred", error instanceof Error ? error.message : String(error));
        });
      } else registryArchiveCwdIndexes.install(this.db, path.dirname(filename));
    }
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the initialization failure */ }
      throw error;
    }
  }

  /** Build archive cwd indexes after the archive schema transaction, with a
   * cooperative yield between each index so concurrent registry writers get
   * separate admission windows. The lookup itself remains valid before these
   * optional indexes exist. */
  async prepareWorktreeProtectionIndexes(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    if (this.options.readOnly || this.options.allowArchiveMigration === false || this.closed) return;
    if (this.cwdIndexesPreparation) return this.cwdIndexesPreparation;
    const run = async () => {
      const deadline = performance.now() + 30_000;
      for (const sql of registryArchiveCwdIndexes.statements) {
        signal?.throwIfAborted();
        if (this.closed) return;
        const name = /^CREATE INDEX IF NOT EXISTS (\w+)/.exec(sql)?.[1];
        if (!name) throw new Error("cwd index declaration requires a name");
        if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name)) continue;
        await yieldToRuntime(signal);
        signal?.throwIfAborted();
        if (this.closed) return;
        if (performance.now() >= deadline) throw new Error("registry cwd index preparation deadline exceeded");
        assertStateStartupMutation(path.dirname(this.filename), "registry cwd indexes");
        const result = await this.withWriter(() => {
          signal?.throwIfAborted();
          performanceSpans.sync("registry.prepare.index", () => this.db.exec(sql));
          this.db.exec("COMMIT");
          this.writerHeld = false;
        }, { deadlineMs: Math.max(0, deadline - performance.now()) });
        if (!result.acquired) throw new Error("registry cwd index preparation could not acquire its writer");
      }
    };
    const preparation = run();
    this.cwdIndexesPreparation = preparation;
    try { await preparation; }
    finally { if (this.cwdIndexesPreparation === preparation) this.cwdIndexesPreparation = null; }
  }

  /** Only the legacy root-role fallback needs a cross-conversation ordering.
      Store its scalar result on writes, including writes by older releases. */
  private prepareCallerIndexes(): void {
    if (this.meta("caller_indexes_version") === "2") {
      registryCallerIndexes.install(this.db, path.dirname(this.filename));
      return;
    }
    assertStateStartupMutation(path.dirname(this.filename), "MCP caller indexes");
    this.runAtomically([
      `CREATE TABLE IF NOT EXISTS registry_caller_roots (conversation_id TEXT PRIMARY KEY, updated_at TEXT NOT NULL, row_order INTEGER NOT NULL)`,
      ...registryCallerIndexes.statements,
      "DROP TRIGGER IF EXISTS registry_caller_roots_insert",
      "DROP TRIGGER IF EXISTS registry_caller_roots_update",
      "DROP TRIGGER IF EXISTS registry_caller_roots_delete",
      `CREATE TRIGGER registry_caller_roots_insert AFTER INSERT ON registry_rows WHEN NEW.collection='conversations' BEGIN
        INSERT INTO registry_caller_roots SELECT NEW.row_key,json_extract(NEW.value_json,'$.updatedAt'),NEW.row_order WHERE ${callerRole("NEW.value_json")}='root'; END`,
      callerRootsUpdate,
      `CREATE TRIGGER registry_caller_roots_delete AFTER DELETE ON registry_rows WHEN OLD.collection='conversations' BEGIN
        DELETE FROM registry_caller_roots WHERE conversation_id=OLD.row_key; END`,
      "DELETE FROM registry_caller_roots",
      `INSERT INTO registry_caller_roots SELECT row_key,json_extract(value_json,'$.updatedAt'),row_order FROM registry_rows WHERE collection='conversations' AND ${callerRole("value_json")}='root'`,
      `INSERT INTO registry_meta(key,value) VALUES ('caller_indexes_version','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value`,
    ]);
    registryCallerIndexes.install(this.db, path.dirname(this.filename));
  }

  /** The capability's role, plus independent ancestry evidence by artifact.
      Both selectors read the same registry transaction. */
  mcpCallerSnapshot(conversationId: string | null, ancestry: readonly number[], configuredRootId: string | null) {
    return this.readMcpCallerSnapshot(configuredRootId, () => {
      const ids = new Set(conversationId ? [conversationId] : []);
      const ancestryEntries = new Map<string, string>();
      const selectedPaths = new Set<string>();
      let candidatesLeft = MCP_CALLER_CANDIDATE_LIMIT;
      for (const pid of new Set(ancestry)) {
        // Normalization can use exitProcess for a host with a retained scope
        // or memory unit. Treat its PID as a candidate until normalization
        // and the process identity probe confirm it.
        const entries = this.db.query<{ row_key: string; path: string | null }, [number, number, number]>(`
          SELECT row_key,json_extract(value_json,'$.artifactPath') AS path FROM registry_rows
            WHERE collection='entries' AND json_extract(value_json,'$.structuredHost.process.pid')=?
          UNION ALL
          SELECT row_key,json_extract(value_json,'$.artifactPath') AS path FROM registry_rows
            WHERE collection='entries' AND json_extract(value_json,'$.structuredHost.exitProcess.pid')=?
              AND (json_extract(value_json,'$.structuredHost.scope.unit') IS NOT NULL
                OR json_extract(value_json,'$.structuredHost.memory.unit') IS NOT NULL)
              AND COALESCE(json_type(value_json,'$.structuredHost.process.pid'),'null') NOT IN ('integer','real')
          LIMIT ?`).all(pid, pid, candidatesLeft + 1);
        if (entries.length > candidatesLeft) return null;
        candidatesLeft -= entries.length;
        for (const { row_key, path } of entries) {
          if (typeof path !== "string") continue;
          ancestryEntries.set(row_key, path);
          if (selectedPaths.has(path)) continue;
          selectedPaths.add(path);
          const owners = this.db.query<{ conversation_id: string }, [string, number]>(
            "SELECT conversation_id FROM registry_generation_identities WHERE path=? LIMIT ?").all(path, candidatesLeft + 1);
          if (owners.length > candidatesLeft) return null;
          candidatesLeft -= owners.length;
          for (const owner of owners) ids.add(owner.conversation_id);
        }
      }
      const snapshot: McpCallerRegistryRows = { conversations: {}, entries: {} };
      const generationPaths = new Set<string>();
      for (const id of ids) {
        const value = this.readMcpCallerRow("conversations", id);
        if (!value) continue;
        const conversation = this.normalizePartial({ version: 2, entries: {}, receipts: {}, conversations: { [id]: value } }).conversations[id];
        if (!conversation) continue;
        snapshot.conversations[id] = conversation;
        for (const generation of conversation.generations) generationPaths.add(generation.path);
      }
      for (const [entryKey, artifact] of ancestryEntries) {
        if (!generationPaths.has(artifact)) continue;
        const entry = this.readMcpCallerRow("entries", entryKey);
        if (!entry) continue;
        const normalized = this.normalizePartial({ version: 2, entries: { [entryKey]: entry }, receipts: {} }).entries[entryKey];
        if (normalized?.artifactPath === artifact) snapshot.entries[entryKey] = normalized;
      }
      return snapshot;
    });
  }

  private resetNativeArtifacts(): void {
    const previous = this.nativeArtifactRead;
    this.nativeArtifactRead = null;
    previous?.index.close();
  }

  // Caller of each slice pins the SQL projection and its journal together.
  private advanceNativeArtifacts(): boolean {
    const { db } = this;
    if (!this.nativeArtifactRead) {
      const sequence = db.query<{ seq: number }, []>(
        "SELECT COALESCE(MAX(seq),0) AS seq FROM registry_native_host_path_changes").get()!.seq;
      this.nativeArtifactRead = { index: new NativeCallerArtifacts(), after: "", sequence };
    }
    const state = this.nativeArtifactRead;
    if (state.after !== null) {
      const paths = db.query<{ path: string }, [string, number]>(
        "SELECT path FROM registry_native_host_paths WHERE path>? ORDER BY path LIMIT ?").all(state.after, NATIVE_ARTIFACT_BATCH);
      for (const { path } of paths) state.index.add(path);
      state.after = paths.length < NATIVE_ARTIFACT_BATCH ? null : paths.at(-1)!.path;
    }
    const first = db.query<{ seq: number }, []>(
      "SELECT COALESCE(MIN(seq),0) AS seq FROM registry_native_host_path_changes").get()!.seq;
    if (first > state.sequence + 1) throw new Error("native caller artifact journal no longer covers the lookup");
    const changes = db.query<{ seq: number; path: string; present: number }, [number, number]>(`
      SELECT c.seq,c.path,EXISTS(SELECT 1 FROM registry_native_host_paths p WHERE p.path=c.path) AS present
      FROM registry_native_host_path_changes c WHERE seq>? ORDER BY seq LIMIT ?`).all(state.sequence, NATIVE_ARTIFACT_BATCH);
    for (const { seq, path, present } of changes) {
      if (present) state.index.add(path);
      else state.index.delete(path);
      state.sequence = seq;
    }
    const current = state.index.refresh(NATIVE_ARTIFACT_BATCH) || state.index.refresh(NATIVE_ARTIFACT_BATCH);
    return state.after === null && changes.length < NATIVE_ARTIFACT_BATCH && current;
  }

  /** Preparation is shared by native calls and yields between fixed-size
      batches. The synchronous selector always checks new changes itself. */
  async prepareNativeCallerArtifacts(signal?: AbortSignal, {
    waitUntilReady = false, onSlice,
  }: NativeCallerArtifactPreparationOptions = {}): Promise<void> {
    if (process.platform !== "linux" || this.closed) return;
    const deadline = waitUntilReady ? Infinity : performance.now() + 5_000;
    let restarted = false;
    // Each slice advances the shared index synchronously. Between slices the
    // caller keeps its own deadline and can withdraw without ending other work.
    while (!this.closed && performance.now() < deadline) {
      signal?.throwIfAborted();
      let ready: boolean | undefined;
      try {
        ready = performanceSpans.sync("registry.prepare.slice", () => this.withCallerRead(() => this.advanceNativeArtifacts()));
      } catch {
        this.resetNativeArtifacts();
        if (restarted) {
          if (waitUntilReady) console.warn("[registry] native caller artifact preparation unavailable");
          return;
        }
        restarted = true;
      }
      // An unsuccessful slice may reset the index. Only completed work counts.
      if (ready !== undefined) onSlice?.();
      if (ready) return;
      await yieldToRuntime(signal);
    }
    signal?.throwIfAborted();
  }

  /** A native Claude generation is engine-qualified. Seek the recorded and
      canonical spellings, including structured reservations without a PID. */
  mcpNativeCallerSnapshot(sessionId: string, configuredRootId: string | null) {
    return this.readMcpCallerSnapshot(configuredRootId, () => {
      const claims = this.db.query<{ conversation_id: string }, [string]>(
        "SELECT conversation_id FROM registry_generation_identities WHERE entry_key=? LIMIT 2",
      ).all(sessionKeyId({ engine: "claude", sessionId }));
      const snapshot: McpCallerRegistryRows = { conversations: {}, entries: {} };
      if (claims.length > 1) snapshot.nativeGenerationAmbiguous = true;
      if (claims.length !== 1) return snapshot;
      const id = claims[0]!.conversation_id;
      const value = this.readMcpCallerRow("conversations", id);
      if (!value) return snapshot;
      snapshot.conversations = this.normalizePartial({ version: 2, entries: {}, receipts: {}, conversations: { [id]: value } }).conversations;

      const artifact = snapshot.conversations[id]?.generations.find(row => row.id === sessionId)?.path;
      if (!artifact) return snapshot;
      let canonical: string;
      try { canonical = fs.realpathSync(artifact); }
      catch {
        snapshot.nativeHostsIncomplete = true;
        return snapshot;
      }
      try {
        if (!this.advanceNativeArtifacts()) {
          snapshot.nativeHostsIncomplete = true;
          return snapshot;
        }
      } catch {
        this.resetNativeArtifacts();
        snapshot.nativeHostsIncomplete = true;
        return snapshot;
      }
      const aliases = this.nativeArtifactRead!.index.aliases(canonical);
      if (aliases && aliases.size > MCP_CALLER_CANDIDATE_LIMIT) {
        snapshot.nativeHostsLookupLimitExceeded = true;
        return snapshot;
      }
      const spellings = new Set([artifact, canonical, ...(aliases ?? [])]);
      const useV2NativeHostIndex = this.meta("native_caller_artifacts_revision") === NATIVE_CALLER_ARTIFACTS_REVISION;
      const activeIndex = useV2NativeHostIndex ? nativeCallerHostIndex : nativeCallerHostV1Index;
      const activePredicate = useV2NativeHostIndex ? nativeCallerHost : nativeCallerHostV1;
      // registry_rows retains the current version of every archived entry.
      const hosts = this.db.query<{ row_key: string; value_json: string }, [string, number]>(`
        SELECT row_key,value_json FROM json_each(?) AS alias
        CROSS JOIN registry_rows INDEXED BY ${activeIndex}
        WHERE ${activePredicate} AND ${nativeCallerHostPath}=alias.value
        LIMIT ?`).all(JSON.stringify([...spellings]), MCP_CALLER_CANDIDATE_LIMIT + 1);
      this.onRowPayloadRead?.("entries", hosts.length);
      if (hosts.length > MCP_CALLER_CANDIDATE_LIMIT) {
        snapshot.nativeHostsLookupLimitExceeded = true;
        return snapshot;
      }
      const entries = Object.fromEntries(hosts.map(row => [row.row_key, this.parseRow("entries", row.row_key, row.value_json, true)]));
      snapshot.entries = this.normalizePartial({ version: 2, receipts: {}, entries }).entries;
      snapshot.nativeArtifact = canonical;
      return snapshot;
    });
  }

  private readMcpCallerRow(collection: "conversations" | "entries", key: string) {
    const row = this.db.query<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM registry_rows WHERE collection=? AND row_key=?").get(collection, key);
    this.onRowPayloadRead?.(collection, row ? 1 : 0);
    return row ? this.parseRow(collection, key, row.value_json, true) : null;
  }

  /** Resolve the configured id or the newest launch-profile root in one
      read transaction. A legacy reader without the index needs the full view. */
  liveRootSession(configuredRootId: string | null) {
    return this.withCallerRead(() => {
      if (this.meta("caller_indexes_version") !== "2") return undefined;
      const read = (id: string) => {
        const row = this.readMcpCallerRow("conversations", id) as RegistryFile["conversations"][string] | null;
        if (row?.id !== id) return null;
        // A shared position makes both the configured row's visibility and
        // the role tie-break depend on full-view order. The derived index
        // reinserts a root on profile edits, so its rowid cannot decide this.
        const tied = this.db.query(`SELECT 1 FROM registry_rows WHERE collection='conversations'
          AND row_order=(SELECT row_order FROM registry_rows WHERE collection='conversations' AND row_key=?)
          LIMIT 1 OFFSET 1`).get(id);
        if (tied) return undefined;
        return { conversationId: id, path: row.generations.at(-1)?.path ?? null };
      };
      if (configuredRootId) {
        const configured = read(configuredRootId);
        if (configured !== null) return configured;
      }
      const id = this.latestCallerRoot();
      return id ? read(id) : null;
    });
  }

  private latestCallerRoot(): string | null {
    return this.db.query<{ conversation_id: string }, []>(
      "SELECT conversation_id FROM registry_caller_roots ORDER BY updated_at DESC,row_order DESC LIMIT 1").get()?.conversation_id ?? null;
  }

  private readMcpCallerSnapshot(configuredRootId: string | null, select: () => McpCallerRegistryRows | null): {
    snapshot: McpCallerRegistryRows | null; rootConversationId: string | null;
  } {
    return this.withCallerRead(() => {
      const snapshot = select();
      const configured = snapshot && configuredRootId
        && this.db.query("SELECT 1 FROM registry_rows WHERE collection='conversations' AND row_key=?").get(configuredRootId);
      const rootConversationId = !snapshot ? null : configured ? configuredRootId : this.latestCallerRoot();
      return { snapshot, rootConversationId };
    });
  }

  private withCallerRead<T>(read: () => T): T {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const value = read();
      if (ownsTransaction) this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  }

  /** Project inputs for busy conversations, in registry order. */
  busyAccountCarriers(): CarrierSource[] {
    // A legacy registry has only registry_rows. The archive view excludes cold
    // mappings even if their retained payload still describes a busy turn.
    const source = this.recordsSource === "registry_records" ? "registry_hot_rows" : "registry_rows";
    const rows = this.db.query<{
      engine: CarrierSource["engine"]; accountId: string; path: string;
      ownershipProject: string | null; ownershipSource: string | null; project: string | null; cwd: string | null;
    }, []>(`SELECT ${carrierSelect} FROM ${source} WHERE ${busyCarrierRows}
        AND ${carrierColumns.engine} IN ('claude','codex') AND ${carrierColumns.accountId} IS NOT NULL
      ORDER BY row_order`).all();
    return rows.filter(row => row.accountId).map(row => ({
      engine: row.engine,
      busy: true,
      path: row.path,
      accountId: row.accountId,
      ownership: normalizeProjectOwnership({ project: row.ownershipProject, source: row.ownershipSource }),
      launchProfile: { project: row.project, cwd: row.cwd },
    }));
  }

  /** Indexed keys only, including cold history. Payload reads are bounded by
      the caller's page, and a quiet pass reads no receipt payloads. */
  failedLaunchRepairKeys(limit: number, legacy: boolean): string[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 256) throw new RangeError("invalid failure repair page size");
    return measureRegistryRead("registry.keyed", () => this.db.query<{ row_key: string }, [number]>(
      failedLaunchRepairQuery(legacy)).all(limit).map(row => row.row_key));
  }

  /** Runs a read the caller's storage metrics must not count: the import's
      own read-back is not a registry read. */
  private unobserved<T>(read: () => T): T {
    const observers = [this.onSnapshotLoad, this.onRowPayloadRead, this.onRowPayloadParse, this.onRevisionQuery] as const;
    this.onSnapshotLoad = this.onRowPayloadRead = this.onRowPayloadParse = this.onRevisionQuery = undefined;
    try {
      return read();
    } finally {
      [this.onSnapshotLoad, this.onRowPayloadRead, this.onRowPayloadParse, this.onRevisionQuery] = observers;
    }
  }

  private generationIdentitiesInstalled(db: BunDatabase): boolean {
    if (!db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry_generation_identities'").get()) return false;
    return db.query<{ value: string }, []>("SELECT value FROM registry_meta WHERE key = 'generation_identities_version'").get()?.value === "1";
  }

  /** Whether the first-boot import has committed. */
  imported(): boolean {
    return this.meta("migration_complete") === "1";
  }

  close(): void {
    try {
      this.preserveIssuedSnapshots();
    } finally {
      this.closed = true;
      // A reader closed after an aborted preparation must leave the parses
      // its writer store still shares; it only drops its own reference.
      if (!this.rowCacheBorrowed) for (const rows of this.rowCache.values()) rows.clear();
      this.rowCache = new Map();
      this.localRows.clear();
      this.startupDraft?.reader.close();
      this.startupDraft = undefined;
      this.startupResult = undefined;
      this.resetNativeArtifacts();
      this.writerSnapshotCache = null;
      this.writerSnapshotStarted = false;
      this.abandonSliceReplay(new Error("registry closed during journal replay"));
      try { this.preparedReader?.close(); }
      finally { this.db.close(); }
    }
  }

  private preserveIssuedSnapshots(): void {
    for (const reference of this.issuedSnapshots) {
      const file = reference.deref();
      this.issuedSnapshots.delete(reference);
      if (!file) continue;
      // Archived properties are lazy database readers. Resolve them in the
      // dependency order while the connection is open; afterward each issued
      // mutable snapshot owns ordinary cloned row values.
      try {
        for (const collection of ROW_COLLECTIONS) {
          const rows = file[collection] as Record<string, unknown>;
          for (const key of Object.keys(rows)) void rows[key];
        }
      } catch (error) {
        // A retired version leaves this issued snapshot expired. Other
        // snapshots may still be materialized from the old connection.
        if (!(error instanceof DatabaseReplacedError)) throw error;
      }
    }
  }

  private trackIssuedSnapshot(snapshot: SqliteRegistrySnapshot): SqliteRegistrySnapshot {
    for (const reference of this.issuedSnapshots) {
      if (!reference.deref()) this.issuedSnapshots.delete(reference);
    }
    this.issuedSnapshots.add(new WeakRef(snapshot.file));
    return snapshot;
  }

  private onDatabaseReopened(db: BunDatabase, previousDb?: BunDatabase): void {
    this.snapshotReadDatabase = previousDb ?? null;
    try {
      if (previousDb) this.preserveIssuedSnapshots();
    } finally {
      this.snapshotReadDatabase = null;
      try { this.resetReopenedDatabase(db); }
      finally { this.resetNativeArtifacts(); }
    }
  }

  private resetReopenedDatabase(db: BunDatabase): void {
    this.fileIdentityRead = null;
    this.databaseReopens += 1;
    this.processlessArchiveEntries.clear();
    this.processlessArchiveSchemaVersion = null;
    // A restored file may have the same revision and counter stamp as the file
    // it replaced. No parsed row or assembled grant from the old inode holds.
    for (const rows of this.rowCache.values()) rows.clear();
    this.rowCache.clear();
    this.revisionCache = null;
    this.readOnlyCache = null;
    this.writerSnapshotCache = null;
    this.writerSnapshotStarted = false;
    this.readOnlyHotFile = null;
    this.coldReaderRows.clear();
    this.coldStable.rows.clear();
    this.coldStable.bytes = 0;
    this.coldRowProjections.clear();
    this.coldRowProjectionIdentity = null;
    this.coldGrantDecisions.clear();
    this.coldGrantTargets.clear();
    this.coldRowProjectionResults.clear();
    this.deferredProjections.clear();
    this.coldViewCache = null;
    this.archiveHeaders.set(0, 0);
    this.coldGrantCursor = null;
    this.coldKeys.clear();
    this.coldKeysStamp = "";
    this.coldKeysChangeId = 0;
    this.grantDecisions = null;
    this.resetHotGrants();
    this.collectionOrders.clear();
    this.snapshotChangeId = 0;
    this.localRows.clear();
    this.recordsSource = db.query("SELECT 1 FROM sqlite_master WHERE name='registry_records'").get() ? "registry_records" : "registry_rows";
    this.changesReady = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE name='registry_changes'").get());
    this.deferSettled = this.deliveryVersionsAvailable(db);
    this.endingQueueReady = undefined;
    this.antigravityStatesTableReady = undefined;
    this.grantJournalReady = Boolean(db.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'registry_grant_changes'",
    ).get());
    this.pendingDeliveryOwnerOriginIndexReady = Boolean(db.query(
      "SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'registry_pending_delivery_owner_origin'",
    ).get());
    this.generationIdentitiesReady = this.generationIdentitiesInstalled(db);
  }

  snapshot(): SqliteRegistrySnapshot {
    this.finishSliceReplay();
    // Preparation transfers ownership to its read connection; keep one cache.
    if (this.preparedReader && !this.writerHeld) return this.preparedReader.snapshot();
    return performanceSpans.sync("registry.writer-snapshot", () => {
      const previous = this.writerSnapshotCache;
      if (previous) {
        const { file: view, revision } = this.readOnlySnapshot();
        const stamp = this.readOnlyCache!.stamp;
        if (previous.view === view && previous.revision === revision && previous.stamp === stamp) {
          return this.trackIssuedSnapshot({ file: detachedWriterSnapshot(previous.source), revision });
        }
        this.writerSnapshotCache = null;
      }

      const { file: view, revision } = this.readOnlySnapshot();
      const stamp = this.readOnlyCache!.stamp;
      if (!this.writerSnapshotStarted) {
        this.writerSnapshotStarted = true;
        return this.trackIssuedSnapshot({ file: detachedWriterSnapshot(view), revision });
      }

      const collections = new Map<RowCollection, { rows: Record<string, unknown>; hotKeys: string[] }>();
      let rowCount = 0;
      for (const collection of ROW_COLLECTIONS) {
        const rows = view[collection] as Record<string, unknown>;
        const cold = this.coldViewCache?.coldIds.get(collection);
        const hotKeys = (mergedKeysOf(rows) ?? Object.keys(rows)).filter(key => !cold?.has(key));
        rowCount += hotKeys.length;
        collections.set(collection, { rows, hotKeys });
      }
      if (rowCount > WRITER_SNAPSHOT_CACHE_ROW_LIMIT) {
        return this.trackIssuedSnapshot({ file: detachedWriterSnapshot(view), revision });
      }

      const source = this.normalizePartial({ version: 2, entries: {}, receipts: {} });
      for (const field of META_FIELDS) {
        (source as unknown as Record<string, unknown>)[field] = view[field];
      }
      for (const collection of ROW_COLLECTIONS) {
        const { rows, hotKeys } = collections.get(collection)!;
        const hot: Record<string, unknown> = {};
        for (const key of hotKeys) hot[key] = rows[key];
        (source as unknown as Record<string, unknown>)[collection] = mergedWriterRows(hot, rows);
      }
      Object.freeze(source);
      this.writerSnapshotCache = { source, revision, stamp, view, rowCount };
      return this.trackIssuedSnapshot({ file: detachedWriterSnapshot(source), revision });
    });
  }

  private loadSnapshot(useRowCache: boolean): StampedSnapshot {
    this.onSnapshotLoad?.();
    // A full read before a mutation borrows the admitted writer transaction.
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const hot = useRowCache && (this.deferSettled || this.coldKeys.size > 0);
      const snapshot = hot ? this.loadHotInTransaction() : this.loadInTransaction(useRowCache);
      const stamp = this.storeStamp();
      // The synchronous all-hot loader normalized receipts independently.
      // Keep that answer for a route-recovered launch still awaiting its file.
      const remembered = useRowCache ? this.rememberReadOnly({
        ...snapshot, stamp, independentReceipts: !this.coldKeys.size,
      }, true, hot) : { ...snapshot, stamp };
      if (useRowCache) this.snapshotChangeId = this.changeId();
      if (ownsTransaction) this.db.exec("COMMIT");
      return remembered;
    } catch (error) {
      if (ownsTransaction) { try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ } }
      throw error;
    }
  }

  revision(): number {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const before = this.storageSignature();
      if (this.revisionCache?.signature === before) return this.revisionCache.revision;
      this.onRevisionQuery?.();
      const revision = Number(this.meta("revision") ?? 0);
      const after = this.storageSignature();
      if (before !== after) continue;
      this.revisionCache = { signature: after, revision };
      return revision;
    }
    this.onRevisionQuery?.();
    const revision = Number(this.meta("revision") ?? 0);
    this.rememberRevision(revision);
    return revision;
  }

  readOnlySnapshot(): SqliteRegistrySnapshot {
    this.finishSliceReplay();
    if (this.preparedReader && !this.writerHeld) return this.preparedReader.readOnlySnapshot();
    return measureRegistryRead("registry.snapshot", () => this.readOnlySnapshotMeasured(), true);
  }

  /** Equal stamps mean that nothing was committed between the two reads, so a
      protection snapshot taken after the first one still holds. */
  worktreeProtectionStamp(): string { return this.storeStamp(); }

  /** Filesystem retention needs current owner evidence, never historical
   * delivery bodies or the complete immutable registry graph. Normalize one
   * stored row at a time and keep only the fields its existing guard reads.
   * `within` keeps only the entries and conversations that work at or below one
   * of those directories, for a guard that asks about nothing else: decoding
   * every row of a large registry takes most of a second. */
  worktreeProtectionSnapshot(within?: readonly string[]): WorktreeProtection {
    const admitted = this.db.inTransaction;
    if (!admitted) beginRegistryTransaction(this.db);
    try {
      const result: WorktreeProtection = { entries: {}, conversations: {}, heldDeliveries: {} };
      for (const collection of ["entries", "conversations", "heldDeliveries"] as const) {
        // The directory each guard reads from these rows. The character after
        // the separator closes the range of paths below a directory.
        const scoped = collection === "heldDeliveries" ? undefined : within;
        // Separate equality and descendant ranges so SQLite can seek the cwd
        // expression index in both branches instead of scanning a collection
        // to evaluate an OR predicate.
        const cwdLookup = scoped && collection !== "heldDeliveries"
          ? buildWorktreeProtectionLookupQuery(this.recordsSource, collection, scoped) : undefined;
        // Each state gets its own index seek. Null is the legacy default
        // "held"; the normalizer still rejects corrupt idle/image commands.
        const sql = collection === "heldDeliveries"
          ? ["held", "assigned", "delivery-uncertain", null].map(() =>
            `SELECT row_key,value_json,row_order FROM ${this.recordsSource}
              WHERE collection='heldDeliveries' AND json_extract(value_json,'$.state') IS ?`).join(" UNION ALL ") + " ORDER BY row_order"
          : cwdLookup ? cwdLookup.sql
            : this.orderedRecords();
        const bindings = collection === "heldDeliveries" ? ["held", "assigned", "delivery-uncertain", null]
          : cwdLookup?.bindings ?? [collection];
        if (collection !== "heldDeliveries")
          this.onWorktreeProtectionQuery?.(collection as "entries" | "conversations", sql, bindings);
        // This read owns its statement. An interrupted iterator must not leave
        // a cached Bun statement unusable after the peer repairs the row.
        const statement = this.db.prepare<{ row_key: string; value_json: string }, (string | null)[]>(sql);
        this.onRowPayloadRead?.(collection, 0);
        try {
          const cursor = statement.iterate(...bindings);
          for (;;) {
            const next = cursor.next();
            if (next.done) break;
            const row = next.value;
            this.onRowPayloadRead?.(collection, 1);
            this.onRowPayloadParse?.(collection, 1);
            const value = parseSqliteJson(row.value_json, this.db);
            const normalized = this.normalizePartial({ version: 2, entries: {}, receipts: {}, [collection]: { [row.row_key]: value } });
            if (collection === "entries") result.entries[row.row_key] = protectionEntry(normalized.entries[row.row_key]!);
            else if (collection === "conversations") result.conversations[row.row_key] = protectionConversation(normalized.conversations[row.row_key]!);
            else {
              const delivery = protectionDelivery(normalized.heldDeliveries[row.row_key]!);
              if (delivery) result.heldDeliveries[row.row_key] = delivery;
            }
          }
        } finally { statement.finalize(); }
      }
      if (!admitted) this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { if (!admitted) this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  }

  /** Prepare an immutable view without holding the writer connection across
      a yield. One read transaction pins rows, grants and revision together;
      the complete view becomes visible only after validation. */
  prepareReadOnlySnapshot(signal?: AbortSignal, options: RegistrySnapshotPreparationOptions = {}): Promise<SqliteRegistrySnapshot> {
    return withViewerOperation("registry.prepare", async () => {
      if (options.startup && this.changesReady && this.recordsSource === "registry_records") return this.prepareStartupRows(options.startup, signal, options.onSlice);
      if (options.recoveryIndexes !== false) await this.prepareRecoveryIndexes(signal, options.onSlice);
      return this.prepareReadOnlySnapshotWork(signal, options.onSlice);
    });
  }

  /** The startup reader enumerates only hosted entries, open launches and
      reservations. It copies their conversation and membership evidence in the
      same read transaction or across journal-validated cuts. No reader or
      SQLite statement escapes in a result. */
  private *startupRows(selection: NonNullable<RegistrySnapshotPreparationOptions["startup"]>, dependenciesRead: Set<string>) {
    const source = this.loadLazyInTransaction(true, false, true, true, dependenciesRead).file;
    const file = this.normalize({ version: 2, entries: {}, receipts: {} });
    const copied = new Set<string>();
    const forEntry = new Map<string, string[]>();
    const paths = new Map<string, string[]>();
    const aliases = new Map<string, string[]>();
    const copy = <C extends RowCollection>(collection: C, key: string): RegistryFile[C][string] | undefined => {
      const row = (source[collection] as Record<string, RegistryFile[C][string]>)[key];
      if (row !== undefined) (file[collection] as Record<string, unknown>)[key] = deepFreeze(JSON.parse(JSON.stringify(row)));
      return row;
    };
    const dependOnOwner = (id: string) => dependenciesRead.add(authorityDependency("row", grantDecisionKey("conversations", id)));
    const conversation = function* (id: ViewerConversationId) {
      const canonical = resolveConversationAlias(source, id);
      if (copied.has(canonical)) return;
      copied.add(canonical);
      const pending = [canonical];
      const seen = new Set(pending);
      const include = (related: ViewerConversationId) => {
        dependOnOwner(related); // Including a missing row requested by id.
        const alias = copy("conversationAliases", related);
        if (alias) {
          const keys = aliases.get(alias) ?? [];
          keys.push(related);
          aliases.set(alias, keys);
        }
        copy("conversations", related);
        copy("memberships", related);
      };
      include(canonical);
      yield;
      while (pending.length) {
        const related = pending.pop()!;
        for (const key of registryKeysMatching(source, "conversationAliases", "alias", related) as ViewerConversationId[]) {
          if (!seen.has(key) && resolveConversationAlias(source, key) === canonical) {
            seen.add(key);
            include(key);
            pending.push(key);
          }
          yield;
        }
      }
    };
    const byField = function* (db: BunDatabase, collection: RowCollection, field: string, values: readonly (string | null)[]) {
      // SQLite appends rowid to both candidate indexes. Keep it in the
      // cursor and the merge so equal orders can span any number of pages.
      let after = -1, afterId = "0";
      const index = field === "structuredHost.kind" ? "registry_lookup_structuredHost_kind" : "registry_lookup_state";
      const indexed = db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(index);
      const extract = `json_extract(value_json,'$.${field}')`;
      // Limit physical candidates before excluding cold mappings. On an older
      // store the deferred kind index may still be under preparation.
      const page = db.query<{ row_key: string; row_order: number; id: string; value: string | null; cold: number }, (number | string | null)[]>(`
        SELECT row_key,row_order,CAST(r.rowid AS TEXT) AS id,${extract} AS value,
          EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection=r.collection AND c.row_key=r.row_key) AS cold
        FROM registry_rows r INDEXED BY ${indexed ? index : "registry_rows_collection_order"}
        WHERE collection='${collection}' AND ${indexed ? extract + " IS ? AND " : ""}
          (row_order,r.rowid)>(?,CAST(? AS INTEGER)) ORDER BY row_order,r.rowid LIMIT 16`);
      for (;;) {
        const rows = indexed ? values.flatMap(value => page.all(value, after, afterId))
          .sort((a, b) => a.row_order - b.row_order || Number(BigInt(a.id) - BigInt(b.id))).slice(0, 16)
          : page.all(after, afterId);
        // An expiry can leave the rest of this page buffered in the generator.
        // A host or launch removed before its turn invalidates the page.
        if (collection === "entries" || collection === "receipts") {
          for (const row of rows) if (!row.cold && values.includes(row.value)) {
            dependenciesRead.add(authorityDependency("row", grantDecisionKey(collection, row.row_key)));
          }
        }
        for (const row of rows) yield !row.cold && values.includes(row.value) ? row.row_key : null;
        if (rows.length < 16) return;
        after = rows.at(-1)!.row_order;
        afterId = rows.at(-1)!.id;
      }
    };
    const addHost = function* (key: string) {
      if (forEntry.has(key)) return;
      dependenciesRead.add(authorityDependency("row", grantDecisionKey("entries", key)));
      const ids = registryConversationKeysForEntryKey(source, key)
        ?? registryConversationsForEntryKey(source, key).map(row => row.id);
      // Record the lookup and all its results before yielding. An owner
      // can disappear while its id is still buffered behind another one.
      dependenciesRead.add(authorityDependency("entry", key));
      for (const id of ids) dependOnOwner(id);
      forEntry.set(key, ids);
      const entry = copy("entries", key);
      for (const id of ids) yield* conversation(id as ViewerConversationId);
      if (selection.scope && entry && !paths.has(entry.artifactPath)) {
        const owners = registryConversationsForPath(source, entry.artifactPath);
        dependenciesRead.add(authorityDependency("path", entry.artifactPath));
        for (const row of owners) dependOnOwner(row.id);
        paths.set(entry.artifactPath, owners.map(row => row.id));
        for (const row of owners) yield* conversation(row.id);
      }
      yield;
    };
    const hosts = selection.scope ?? byField(this.db, "entries", "structuredHost.kind", selection.kinds);
    for (const key of hosts) {
      if (key !== null) yield* addHost(key);
      else yield;
    }
    for (const key of selection.work ?? []) yield* addHost(key);
    for (const id of selection.conversationIds ?? []) yield* conversation(id as ViewerConversationId);
    for (const key of byField(this.db, "receipts", "state", startupLaunchStates)) {
      if (key === null) { yield; continue; }
      const receipt = copy("receipts", key);
      if (receipt) yield* conversation(receipt.conversationId);
      yield;
    }
    for (const key of byField(this.db, "heldDeliveries", "state", [null, "held", "assigned", "delivery-uncertain"])) {
      if (key === null) { yield; continue; }
      const delivery = copy("heldDeliveries", key);
      if (delivery) {
        yield* conversation(delivery.conversationId);
        const row = file.conversations[resolveConversationAlias(file, delivery.conversationId)];
        const generation = row?.generations.at(-1);
        if (!selection.scope && generation) yield* addHost(`${row!.engine}:${generation.id}`);
      }
      yield;
    }
    const cold = new Set<string>();
    for (const key of forEntry.keys()) {
      if (this.db.query("SELECT 1 FROM registry_cold WHERE collection='entries' AND row_key=?").get(key)) cold.add(key);
      yield;
    }
    coldKeyReaders.set(file, collection => collection === "entries" ? cold : undefined);
    entryKeyReaders.set(file, key => forEntry.get(key) ?? []);
    if (selection.scope) pathReaders.set(file, path => paths.get(path) ?? []);
    keyedReaders.set(file, (collection, field, value) => {
      const values = typeof value === "string" ? [value] : value;
      if (collection === "conversationAliases" && field === "alias") return values.flatMap(id => aliases.get(id) ?? []);
      return Object.entries(file[collection]).filter(([, row]) => values.includes(lookupValue(row,field) as string)).map(([key]) => key);
    });
    for (const collection of ROW_COLLECTIONS) Object.freeze(file[collection]);
    return { file: deepFreeze(file), dependencies: { copied, forEntry, paths, kinds: selection.scope ? [] : [...selection.kinds] } };
  }

  /** Check only the journal since the previous slice, inside the new read
      transaction. An omitted entry or launch matters if it now qualifies. A buffered
      or copied key matters even on deletion. Rebuild on other input changes,
      schema changes, missing evidence or a gap too large for one slice. */
  private canResumeStartup(after: number, through: number, dependenciesRead: ReadonlySet<string>,
    selection: NonNullable<RegistrySnapshotPreparationOptions["startup"]>): boolean {
    if (through === after) return true;
    if (through < after || through - after > 128) return false;
    const changes = this.db.query<{ collection: string; row_key: string }, [number]>(
      "SELECT collection,row_key FROM registry_changes WHERE seq>? ORDER BY seq LIMIT 129").all(after);
    if (changes.length !== through - after) return false;
    const kind = this.db.query<{ kind: string | null }, [string]>(`SELECT json_extract(value_json,'$.structuredHost.kind') AS kind
      FROM registry_hot_rows WHERE collection='entries' AND row_key=?`);
    const launch = this.db.query<{ state: string }, [string]>(`SELECT json_extract(value_json,'$.state') AS state
      FROM registry_hot_rows WHERE collection='receipts' AND row_key=?`);
    for (const change of changes) {
      // A completed launch can still attest a grant on a copied row.
      if (dependenciesRead.has(authorityDependency("row", grantDecisionKey(change.collection, change.row_key)))) return false;
      if (change.collection === "conversations") {
        // Old owners and grant attestors were covered by the row check.
        // A previously omitted row can now match a completed lookup,
        // including a lookup made while deciding a grant.
        const raw = this.db.query<{ value_json: string }, [string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection='conversations' AND row_key=?`).get(change.row_key);
        if (!raw) continue;
        const row = parseSqliteJson(raw.value_json, this.db) as RegistryFile["conversations"][string];
        const ownsPath = (path: string) => dependenciesRead.has(authorityDependency("path", path));
        if (row.generations.some(g => dependenciesRead.has(authorityDependency("entry", row.engine + ":" + g.id)) || ownsPath(g.path))
          || row.continuityPaths?.some(ownsPath)) return false;
        continue;
      }
      if (change.collection === "receipts") {
        const current = launch.get(change.row_key);
        if (current && startupLaunchStates.includes(current.state)) return false;
        continue;
      }
      if (change.collection !== "entries") {
        if (change.collection === "lineageEdges" || change.collection === "heldDeliveries"
          || startupSelectionCollections.some(collection => collection === change.collection)) return false;
        continue;
      }
      const current = selection.scope ? null : kind.get(change.row_key)?.kind;
      if (current != null && selection.kinds.includes(current)) return false;
    }
    return true;
  }

  private startupDraft?: {
    reader: SqliteAgentRegistryStore; steps: ReturnType<SqliteAgentRegistryStore["startupRows"]>;
    signature: string; dependenciesRead: Set<string>; changeId?: number; schema?: number;
  };
  private startupResult?: { signature: string; stamp: string; snapshot: SqliteRegistrySnapshot };

  private async prepareStartupRows(selection: NonNullable<RegistrySnapshotPreparationOptions["startup"]>,
    signal?: AbortSignal, onSlice?: () => void): Promise<SqliteRegistrySnapshot> {
    signal?.throwIfAborted();
    const identity = databaseFileIdentity(this.filename);
    const signature = JSON.stringify([identity, selection]);
    const stamp = this.storeStamp();
    if (this.startupResult?.signature === signature && this.startupResult.stamp === stamp) return this.startupResult.snapshot;
    let draft = this.startupDraft;
    this.startupDraft = undefined;
    if (draft && draft.signature !== signature) {
      draft.reader.close();
      draft = undefined;
    }
    if (!draft) {
      const reader = await waitForStateLock("registry.prepare.open", () => stateLockAttempt("registry.prepare.open", () =>
        new SqliteAgentRegistryStore(this.filename, { ...this.options, readOnly: true })), { signal });
      const dependenciesRead = new Set<string>();
      draft = { reader, steps: reader.startupRows(selection, dependenciesRead), signature, dependenciesRead };
    }
    const { reader } = draft;
    try {
      beginRegistryTransaction(reader.db);
      const changeId = reader.changeId();
      const schema = reader.db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
      if (draft.changeId !== undefined && (draft.schema !== schema
        || !reader.canResumeStartup(draft.changeId, changeId, draft.dependenciesRead, selection))) {
        draft.dependenciesRead.clear();
        draft.steps = reader.startupRows(selection, draft.dependenciesRead);
      }
      draft.changeId = changeId;
      draft.schema = schema;
      const revision = Number(reader.meta("revision"));
      for (;;) {
        signal?.throwIfAborted();
        if (this.closed) throw new Error("registry closed during startup selection");
        const begin = performance.now();
        for (let count = 0; count < 16 && (count === 0 || performance.now() - begin < 8); count++) {
          const next = draft.steps.next();
          if (next.done) {
            if (identity !== databaseFileIdentity(this.filename)) throw new DatabaseReplacedError("startup registry replaced during selection");
            const { file, dependencies } = next.value;
            this.bindStartupProof(file, changeId, identity, coldKeyReaders.get(file)?.("entries"), dependencies);
            const snapshot = { file, revision };
            this.startupResult = { signature, stamp, snapshot };
            return snapshot;
          }
        }
        onSlice?.();
        await yieldToRuntime(signal);
      }
    } finally {
      if (reader.db.inTransaction) reader.db.exec("ROLLBACK");
      if (signal?.aborted && !this.closed && !this.startupDraft) {
        // Keep detached row work and the cursor. The next attempt validates
        // intervening commits without pinning a WAL transaction while idle.
        this.startupDraft = draft;
      } else reader.close();
    }
  }

  private prepareReadOnlySnapshotWork(signal?: AbortSignal, onSlice?: () => void): Promise<SqliteRegistrySnapshot> {
    if (signal?.aborted) return Promise.reject(signal.reason);
    const reader = this.preparedReader;
    /* A sliced replay holds the published reader's read transaction: its
       stamp and view are those of a replay still running. Join it. */
    if (this.preparingReader?.sliced) return this.joinPreparation(this.preparingReader, signal, onSlice);
    if (reader?.readOnlyCache) {
      // The stamp query can reopen the database and clear the cached view.
      // A replacement can have the same counters, so take the cache afterward.
      const stamp = reader.storeStamp();
      const cached = reader.readOnlyCache;
      /* A warm archive/write invalidation must enter the cooperative reader
         preparation below. Calling readOnlySnapshot here drains its header and
         projection generators synchronously on the serving loop. */
      if (cached?.stamp === stamp) {
        return Promise.resolve(cached);
      }
      // Even one change can copy a collection and re-evaluate many grants.
      // Bound the work between yields, including for short journals.
      if (cached && !this.preparingReader) {
        const sliced = this.startSlicedReplayPreparation(reader);
        if (sliced) return this.joinPreparation(sliced, signal, onSlice);
      }
    }
    return this.joinPreparation(this.preparingReader ?? this.startReaderPreparation(), signal, onSlice);
  }

  private joinPreparation(shared: NonNullable<SqliteAgentRegistryStore["preparingReader"]>,
    signal?: AbortSignal, onSlice?: () => void): Promise<SqliteRegistrySnapshot> {
    if (!onSlice) return this.awaitReaderPreparation(shared, signal);
    // Preparation can have started for another caller. Subscribe until this
    // caller completes or aborts, without changing ownership of the reader.
    const listener = () => { if (!signal?.aborted) onSlice(); };
    shared.progressListeners.add(listener);
    return this.awaitReaderPreparation(shared, signal).finally(() => shared.progressListeners.delete(listener));
  }

  /** A whole preparation re-reads every hot row; when the published reader's
      journal still names everything since its view, replay it there in
      bounded slices instead. The shared preparation runs it to its end even
      after every caller left, because a replay stopped halfway would leave the
      reader's bookkeeping ahead of its view; the work is bounded by the
      journal. A replay that refuses (a trimmed journal, a replaced file) or
      fails hands over to the whole preparation. Null when the journal is
      longer than a replay is worth. */
  private startSlicedReplayPreparation(reader: SqliteAgentRegistryStore): NonNullable<SqliteAgentRegistryStore["preparingReader"]> | null {
    const replay = reader.startSliceReplay();
    if (!replay) return null;
    const abort = new AbortController();
    const progressListeners = new Set<() => void>();
    const shared: NonNullable<SqliteAgentRegistryStore["preparingReader"]> = {
      run: Promise.resolve(null as never), abort, waiters: 0, progressListeners, sliced: true };
    shared.run = (async (): Promise<SqliteRegistrySnapshot> => {
      // Like a whole preparation, never run a slice inside the caller's turn.
      await yieldToRuntime();
      for (;;) {
        // Every caller may have left; the replay still finishes (see above).
        performanceSpans.sync("registry.prepare.slice", () => reader.stepSliceReplay(replay, performance.now() + 8));
        for (const notify of progressListeners) notify();
        if (replay.done) break;
        await yieldToRuntime();
      }
      /* The replay is published either way; a caller that left gets its refusal. */
      abort.signal.throwIfAborted();
      if (replay.result) return replay.result;
      if (this.closed) throw new Error("registry closed during preparation");
      if (replay.error !== undefined) {
        console.error("[registry prepare] sliced journal replay failed", replay.error instanceof Error ? replay.error.name : typeof replay.error);
      }
      if (this.preparingReader === shared) this.preparingReader = null;
      const whole = this.preparingReader ?? this.startReaderPreparation();
      for (const notify of progressListeners) whole.progressListeners.add(notify);
      return this.awaitReaderPreparation(whole, abort.signal);
    })().finally(() => { if (this.preparingReader === shared) this.preparingReader = null; });
    shared.run.catch(() => {});
    this.preparingReader = shared;
    return shared;
  }

  /** Begin replaying this published reader's journal in slices, or null when
      it is not eligible: no view to replay onto, no journal, a write
      transaction held here, a replay already running, or a journal that no
      longer reaches this view or names too many entries since it. */
  private startSliceReplay(): SliceReplay | null {
    if (this.sliceReplay || !this.readOnlyCache || !this.coldViewCache || !this.changesReady || this.writerHeld || this.db.inTransaction) return null;
    const journal = this.db.query<{ first: number; last: number }, []>(`
      SELECT (SELECT COALESCE(MIN(seq),0) FROM registry_changes) AS first,
             (SELECT COALESCE(MAX(seq),0) FROM registry_changes) AS last`).get()!;
    if (journal.first === 0 || journal.first > this.snapshotChangeId + 1 || journal.last < this.snapshotChangeId) return null;
    if (journal.last - this.snapshotChangeId > SLICED_REPLAY_JOURNAL_ENTRIES) return null;
    const replay: SliceReplay = { steps: this.refreshSnapshotSteps(), running: false, done: false, result: null };
    this.sliceReplay = replay;
    return replay;
  }

  /** Run the replay's steps until `deadline` (performance.now() time) or its end. */
  private stepSliceReplay(replay: SliceReplay, deadline: number): void {
    if (replay.done || replay.running) return;
    replay.running = true;
    try {
      // A synchronous reader must still finish the pinned revision before
      // borrowing it. Preparations also cap cheap steps on fast machines.
      const limit = deadline === Infinity ? Infinity : 512;
      let next = replay.steps.next();
      for (let steps = 1; !next.done && steps < limit && performance.now() < deadline; steps++) {
        next = replay.steps.next();
      }
      if (next.done) { replay.done = true; replay.result = next.value; }
    } catch (error) {
      replay.done = true;
      replay.error = error;
    } finally { replay.running = false; }
    if (replay.done && this.sliceReplay === replay) this.sliceReplay = null;
  }

  /** A synchronous read of this reader finishes the replay in progress. */
  private finishSliceReplay(): void {
    const replay = this.sliceReplay;
    if (replay) this.stepSliceReplay(replay, Infinity);
  }

  /** Stop an unfinished replay; its transaction rolls back and its outcome is `error`. */
  private abandonSliceReplay(error: Error): void {
    const replay = this.sliceReplay;
    if (!replay || replay.running) return;
    this.sliceReplay = null;
    try { replay.steps.return(null); } catch { /* The transaction is already closed. */ }
    replay.done = true;
    replay.error = error;
  }

  /** Attach one caller to the shared preparation. A caller without a signal
      keeps it alive to its end; a signalled caller leaves at its own abort,
      and the last one to leave stops the work and waits for its bounded
      cleanup (slice boundary, lock wait, reader close) before refusing. */
  private awaitReaderPreparation(shared: NonNullable<SqliteAgentRegistryStore["preparingReader"]>,
    signal?: AbortSignal): Promise<SqliteRegistrySnapshot> {
    shared.waiters++;
    if (!signal) return shared.run;
    return new Promise<SqliteRegistrySnapshot>((resolve, reject) => {
      const leave = () => {
        if (--shared.waiters > 0) { reject(signal.reason); return; }
        // Later callers start their own preparation instead of joining one
        // that is stopping; the stopped one never publishes.
        if (this.preparingReader === shared) this.preparingReader = null;
        shared.abort.abort(signal.reason);
        shared.run.then(() => reject(signal.reason), () => reject(signal.reason));
      };
      signal.addEventListener("abort", leave, { once: true });
      shared.run.then(
        value => { signal.removeEventListener("abort", leave); resolve(value); },
        error => { signal.removeEventListener("abort", leave); reject(error); },
      );
    });
  }

  private startReaderPreparation(): NonNullable<SqliteAgentRegistryStore["preparingReader"]> {
    const abort = new AbortController();
    const signal = abort.signal;
    const progressListeners = new Set<() => void>();
    const onSlice = () => {
      for (const notify of progressListeners) notify();
    };
    const run = (async () => {
      // Let the tick after constructor/schema work run before opening and
      // materializing the read connection in the next bounded slice.
      await yieldToRuntime();
      signal?.throwIfAborted();
      const reader = await waitForStateLock("registry.prepare.open", () => stateLockAttempt("registry.prepare.open", () =>
        new SqliteAgentRegistryStore(this.filename, { ...this.options, readOnly: true })), { signal });
      // Concurrent callers can retain several prepared generations. Immutable
      // archive versions share one budget across those generations; each view
      // still pins its own grant decision and database identity.
      reader.coldStable = this.coldStable;
      reader.mergedShapes = this.mergedShapes;
      /* One parse per stored row for the writer and all its readers. A reader
         with a cache of its own kept a second parse of every hot row next to
         the writer's, and a third while the next reader prepared. */
      reader.rowCache = this.rowCache;
      reader.rowCacheBorrowed = true;
      // Reuse the bounded frozen-row cache across preparations. Stored values,
      // normalized receipt defaults and decided grants determine equality.
      const priorReader = this.preparedReader;
      if (priorReader) reader.readerViews = priorReader.readerViews;
      try {
        signal?.throwIfAborted();
        if (this.closed) throw new Error("registry closed during preparation");
        for (let attempt = 0; attempt < 3; attempt++) {
          const identity = databaseFileIdentity(this.filename);
          beginRegistryTransaction(reader.db);
          // Cache entries written after this point postdate the read.
          const cacheWrites = rowCacheWrites;
          const steps = (function* () {
            // Copy immutable projections inside the same bounded, cancellable
            // slices as the loader. Each builder prunes its own map. A peer
            // refresh may change the source while this yields; missing values
            // are loaded below, and the initial size bounds the copy's work.
            if (identity !== null && priorReader?.coldRowProjectionIdentity === identity) {
              let remaining = priorReader.coldRowProjections.size;
              for (const [id, projection] of priorReader.coldRowProjections) {
                if (remaining-- <= 0) break;
                reader.coldRowProjections.set(id, projection);
                yield;
              }
              reader.coldRowProjectionIdentity = identity;
              /* A projector's result for an archived version follows from the
                 immutable version alone, so it holds for the same file. The
                 first projection after a preparation otherwise read, parsed
                 and normalized every archived row of its collection again in
                 one synchronous call. The view built below drops the results
                 of versions that have left the archive. */
              for (const [projector, results] of priorReader.coldRowProjectionResults) {
                let left = results.size;
                const kept = new Map<number, ReadonlyMap<string, { value: unknown } | null>>();
                reader.coldRowProjectionResults.set(projector, kept);
                for (const [id, result] of results) {
                  if (left-- <= 0) break;
                  kept.set(id, result);
                  yield;
                }
              }
            }
            const hot = yield* reader.loadHotSteps(cacheWrites);
            const stamp = reader.storeStamp();
            const result = yield* reader.rememberReadOnlySteps({ ...hot, stamp }, true, true);
            reader.snapshotChangeId = reader.changeId();
            return result;
          })();
          let prepared: StampedSnapshot | null = null;
          try {
            reader.onSnapshotLoad?.();
            let next = steps.next();
            while (!next.done) {
              signal?.throwIfAborted();
              if (this.closed) throw new Error("registry closed during preparation");
              const started = performance.now();
              let stepsInSlice = 0;
              performanceSpans.sync("registry.prepare.slice", () => {
                do { next = steps.next(); stepsInSlice++; }
                while (!next.done && stepsInSlice < 128 && performance.now() - started < 8);
              });
              onSlice();
              if (!next.done) await yieldToRuntime();
            }
            prepared = next.value as StampedSnapshot;
            reader.db.exec("COMMIT");
          } catch (error) {
            // A yielded header iterator still owns a native statement. Finish
            // it before ending its read transaction or closing the connection.
            try { steps.return(undefined as never); } catch { /* Preserve the preparation refusal. */ }
            try { reader.db.exec("ROLLBACK"); } catch { /* Closed transaction. */ }
            throw error;
          }
          signal?.throwIfAborted();
          if (identity === databaseFileIdentity(this.filename)) {
            // The read transaction already proved one consistent revision.
            // Do not call readOnlySnapshot here: after a peer archive it can
            // synchronously replay the journal and rebuild every cold header
            // before this async preparation returns.
            const current = await reader.refreshSnapshotForPreparation(signal, onSlice) ?? prepared;
            signal?.throwIfAborted();
            if (identity !== databaseFileIdentity(this.filename)) {
              reader.onDatabaseReopened(reader.db);
              await yieldToRuntime();
              continue;
            }
            if (!current) throw new Error("registry preparation produced no snapshot");
            this.readOnlyCache = null;
            this.writerSnapshotCache = null;
            this.writerSnapshotStarted = false;
            this.readOnlyHotFile = null;
            this.coldViewCache = null;
            this.archiveHeaders.set(0, 0);
            this.readerViews.clear();
            this.resetHotGrants();
            this.collectionOrders.clear();
            const previousReader = this.preparedReader;
            this.preparedReader = reader;
            if (previousReader && previousReader !== reader) {
              const previousView = previousReader.readOnlyCache;
              if (previousView) {
                // A published snapshot can still contain lazy archive payloads
                // and indexed readers backed by this connection. Transfer its
                // lifetime to the view; the finalizer closes it after the last
                // caller releases that immutable view.
                previousReader.readOnlyCache = null;
                previousReader.writerSnapshotCache = null;
                // The finalizer holds this reader until the view and its
                // collections are released. Drop the reader's own references
                // to those objects, otherwise it keeps its own lease alive.
                previousReader.readOnlyHotFile = null;
                previousReader.coldViewCache = null;
                previousReader.archiveHeaders.set(0, 0);
                previousReader.readerViews = new RegistryReaderViews();
                // Published views own frozen hot rows and lazy archive
                // readers. The retired connection no longer refreshes its
                // hot parse cache; retaining it duplicates every generation.
                // The cache it shared with this store stays with the store.
                if (previousReader.rowCache === this.rowCache) previousReader.rowCache = new Map();
                else {
                  for (const rows of previousReader.rowCache.values()) rows.clear();
                  previousReader.rowCache.clear();
                }
                previousReader.coldRowProjections.clear();
                registerRetiredPreparedReader(previousView.file, previousReader);
              } else previousReader.close();
            }
            return current;
          }
          reader.onDatabaseReopened(reader.db);
          await yieldToRuntime();
        }
        throw new Error("registry database replaced during three preparation attempts");
      } catch (error) { reader.close(); throw error; }
    })().finally(() => { if (this.preparingReader === shared) this.preparingReader = null; });
    const shared = { run, abort, waiters: 0, progressListeners };
    // Every caller may have left before the work settles.
    run.catch(() => {});
    this.preparingReader = shared;
    return shared;
  }

  private recoveryIndexesSignature: string | null = null;

  async prepareRecoveryIndexes(signal?: AbortSignal, onSlice?: () => void): Promise<void> {
    signal?.throwIfAborted();
    if (this.options.readOnly || this.options.allowArchiveMigration === false) return;
    const indexSignature = () => `${databaseFileIdentity(this.filename)}:${this.db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version}`;
    const signature = indexSignature();
    let endingsReady = registryEndingsPrepared(this.db);
    // Row writes retain the index proof. A schema edit, file replacement or
    // newly unparsed ending requires preparation again.
    if (endingsReady && this.recoveryIndexesSignature === signature) return;
    const endingDeadline = performance.now() + 30_000;
    while (!endingsReady) {
      await yieldToRuntime();
      signal?.throwIfAborted();
      if (this.closed) throw new Error("registry closed during ending preparation");
      if (performance.now() >= endingDeadline) throw new Error("registry ending preparation deadline exceeded");
      const result = await this.withWriter(() => {
        signal?.throwIfAborted();
        if (performance.now() >= endingDeadline) throw new Error("registry ending preparation deadline exceeded");
        endingsReady = performanceSpans.sync("registry.prepare.endings", () => prepareRegistryEndingsBatch(this.db));
        this.db.exec("COMMIT");
        this.writerHeld = false;
      }, { deadlineMs: Math.max(0, endingDeadline - performance.now()) });
      if (!result.acquired) throw new Error("registry ending preparation could not acquire its writer");
      onSlice?.();
    }

    let indexSliceStarted = performance.now(), indexSliceRows = 0;
    for (const [name, table, field, collection, secondField] of recoveryIndexes) {
      signal?.throwIfAborted();
      if (++indexSliceRows >= 16 || performance.now() - indexSliceStarted >= 8) {
        await yieldToRuntime(); signal?.throwIfAborted();
        indexSliceStarted = performance.now(); indexSliceRows = 0;
      }
      if (this.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(name!)) continue;
      await yieldToRuntime();
      signal?.throwIfAborted();
      if (this.closed) throw new Error("registry closed during index preparation");
      assertStateStartupMutation(path.dirname(this.filename), "agent registry recovery indexes");
      const result = await this.withWriter(() => {
        signal?.throwIfAborted();
        performanceSpans.sync("registry.prepare.index", () => this.db.exec(`CREATE INDEX IF NOT EXISTS ${name}
          ON ${table}(collection,json_extract(value_json,'$.${field}')${secondField ? `,json_extract(value_json,'$.${secondField}')` : ""},row_order) WHERE collection='${collection}'`));
        this.db.exec("COMMIT");
        this.writerHeld = false;
      });
      if (!result.acquired) throw new Error("registry recovery index preparation could not acquire its writer");
      onSlice?.();
    }
    const before = indexSignature();
    const found = registryRecoveryIndexCount(this.db);
    const after = indexSignature();
    if (before !== after || found !== recoveryIndexes.length) throw new Error("registry recovery indexes changed during preparation");
    this.recoveryIndexesSignature = after;
  }

  private readOnlySnapshotMeasured(): SqliteRegistrySnapshot {
    const revision = this.revision();
    const stamp = this.storeStamp();
    /* The revision alone cannot say the rows are the ones cached: a commit that
       rewrites a row without advancing it would leave the decision over the old
       rows standing in every whole-file read. */
    if (this.readOnlyCache?.revision === revision && this.readOnlyCache.stamp === stamp) return this.readOnlyCache;
    const increment = this.refreshSnapshot();
    if (increment) return increment;
    return this.loadSnapshot(true);
  }

  private changeId(): number {
    return this.changesReady ? this.db.query<{ seq: number }, []>("SELECT COALESCE(MAX(seq),0) AS seq FROM registry_changes").get()!.seq : 0;
  }

  /** The journal position of the newest committed change to any of
      `collections` (0 when none is journalled), or null without a journal.
      One index seek per collection on `registry_changes(collection,seq)`. */
  latestChangeIn(collections: readonly RowCollection[]): number | null {
    if (!this.changesReady || !collections.length) return null;
    const statement = this.db.query<{ seq: number | null }, string[]>(`SELECT MAX(seq) AS seq FROM (${
      collections.map(() => "SELECT MAX(seq) AS seq FROM registry_changes WHERE collection=?").join(" UNION ALL ")})`);
    return statement.get(...collections)?.seq ?? 0;
  }

  /** The journal position of the newest change that is neither in `ignored`
      nor the revision row every transaction rewrites, or null without a journal.
      A reader names what it never reads, so a collection added later counts.
      Each call walks only the journal written since the one before it. */
  latestChangeOutside(ignored: readonly RowCollection[]): number | null {
    if (!this.changesReady) return null;
    const key = ignored.join(), held = this.changesOutside.get(key) ?? { through: 0, latest: 0 };
    const { first, last } = this.db.query<{ first: number; last: number }, []>(`SELECT (SELECT COALESCE(MIN(seq),0) FROM registry_changes) AS first,
      (SELECT COALESCE(MAX(seq),0) FROM registry_changes) AS last`).get()!;
    if (last === held.through) return held.latest;
    // Rows trimmed before this reader saw them could have been anything.
    const unseen = last < held.through || first > held.through + 1;
    const latest = unseen ? last : this.db.query<{ seq: number | null }, (string | number)[]>(`SELECT MAX(seq) AS seq FROM registry_changes
      WHERE seq>? AND seq<=? AND NOT (collection='meta' AND row_key='revision')${ignored.map(() => " AND collection<>?").join("")}`)
      .get(held.through, last, ...ignored)?.seq ?? held.latest;
    this.changesOutside.set(key, { through: last, latest });
    return latest;
  }
  private readonly changesOutside = new Map<string, { through: number; latest: number }>();

  /** A monotone cursor for delivery compaction; unrelated registry rows do not
      make the expensive pass run again. */
  deliveryCompactionChangeId(): number {
    return this.changesReady
      ? this.db.query<{ seq: number }, []>(`SELECT COALESCE(MAX(seq),0) AS seq FROM registry_changes
          WHERE collection IN ('heldDeliveries','deliveryOperationOwners','conversationAliases')`).get()!.seq
      : this.revision();
  }

  /** Changed delivery and owner keys since the last pass. A trimmed journal or
      alias change makes the caller reconcile the complete owner set. */
  deliveryCompactionChangesSince(since: number | null): RegistryDeliveryCompactionChanges {
    if (!this.changesReady) return { changeId: this.revision(), full: true, deliveryIds: [], ownerOperationIds: [] };
    const changeId = this.deliveryCompactionChangeId();
    const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
    if (since === null || changeId < since || (first > 0 && since < first - 1)) {
      return { changeId, full: true, deliveryIds: [], ownerOperationIds: [] };
    }
    const changes = this.db.query<{ collection: string; row_key: string }, [number]>(
      "SELECT DISTINCT collection,row_key FROM registry_changes WHERE seq>? AND collection IN ('heldDeliveries','deliveryOperationOwners','conversationAliases')",
    ).all(since);
    if (changes.some(change => change.collection === "conversationAliases")) {
      return { changeId, full: true, deliveryIds: [], ownerOperationIds: [] };
    }
    return {
      changeId,
      full: false,
      deliveryIds: changes.filter(change => change.collection === "heldDeliveries").map(change => change.row_key),
      ownerOperationIds: changes.filter(change => change.collection === "deliveryOperationOwners").map(change => change.row_key),
    };
  }

  private refreshColdKeys(): void {
    finishSteps(this.refreshColdKeySteps());
  }

  /** Cooperative iterators cannot share Bun's cached query statement with a
      nested reader while suspended. Each owns and finalizes its statement. */
  private stepStatement<Row, Bindings extends SQLQueryBindings[]>(sql: string): { iterate: (...bindings: Bindings) => IterableIterator<Row> } {
    const db = this.db;
    return { *iterate(...bindings) {
      const statement = db.prepare<Row, SQLQueryBindings[]>(sql);
      const rows = statement.iterate(...bindings);
      try { yield* rows; }
      finally { try { rows.return?.(); } finally { statement.finalize(); } }
    } };
  }

  private *refreshColdKeySteps(): Generator<void, void> {
    const stamp = this.storeStamp();
    if (stamp === this.coldKeysStamp) return;
    /* Another writer committed. Replay only the journalled identities since the
       last read; rereading the whole mapping cost every transaction a scan of
       every cold row while two writers alternated (#2761). A trimmed or empty
       journal, or one that went backwards, takes the complete read. */
    const changeId = this.changeId();
    const first = this.coldKeysChangeId
      ? this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq : 0;
    if (this.coldKeysChangeId && first > 0 && first <= this.coldKeysChangeId + 1 && changeId >= this.coldKeysChangeId) {
      const changed = this.stepStatement<{ collection: string; row_key: string; cold: number }, [number]>(
        `SELECT j.collection,j.row_key,EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection=j.collection AND c.row_key=j.row_key) AS cold
          FROM registry_changes j WHERE j.seq>? ORDER BY j.seq`).iterate(this.coldKeysChangeId);
      try {
        for (;;) {
          const next = changed.next();
          if (next.done) break;
          yield;
          const { collection,row_key: key,cold } = next.value;
          const identity = grantDecisionKey(collection,key);
          if (!cold) { this.coldKeys.delete(identity); continue; }
          this.coldKeys.add(identity);
          this.rowCache.get(collection as RowCollection)?.delete(key);
        }
      } finally { changed.return?.(); }
    } else {
      this.coldKeys = new Set();
      for (const row of yield* headerRowSteps(this.stepStatement<{ collection: string; row_key: string }, []>(
        "SELECT collection,row_key FROM registry_cold").iterate())) this.coldKeys.add(grantDecisionKey(row.collection,row.row_key));
      for (const [collection,rows] of this.rowCache) {
        for (const key of rows.keys()) {
          if (this.coldKeys.has(grantDecisionKey(collection,key))) rows.delete(key);
          yield;
        }
      }
    }
    if (this.coldKeys.size) this.grantDecisions = null;
    this.coldKeysStamp = stamp;
    this.coldKeysChangeId = changeId;
  }

  private loadHotInTransaction(): HotSnapshot {
    return finishSteps(this.loadHotSteps());
  }

  /** After a whole read of every hot row, drop the parses of rows it did not
      find. A reader behind the trimmed journal reloads through here, and
      without this the shared cache kept each generation of rows another store
      had replaced. It runs in one step once every collection is read, so a
      read interrupted earlier removes nothing. An entry written after the read
      began (a commit, another reader's newer view) is kept. Snapshots already
      handed out hold their own rows and never read the cache. */
  private pruneRowCache(read: Record<string, unknown>, started: number): void {
    for (const collection of ROW_COLLECTIONS) {
      const cache = this.rowCache.get(collection);
      if (!cache?.size) continue;
      const live = read[collection] as Record<string, unknown>;
      for (const [key, entry] of cache) {
        if (entry.written <= started && !Object.hasOwn(live, key)) cache.delete(key);
      }
    }
  }

  /** Normalize every hot row except operation owners, at most 64 rows per
      call. One call over the whole hot registry was a 372 ms slice on retained
      history. Rows normalize independently except two cross-row rules: a
      structured receipt's artifact backfill reads its conversation through the
      alias chain, so each receipt batch carries the aliases and conversations
      it reaches; and each held delivery synthesizes its operation's owner. */
  private *normalizeHotRowsSteps(input: Record<string, unknown>): Generator<void, RegistryFile> {
    const shell: Record<string, unknown> = { version: 2 };
    for (const collection of ROW_COLLECTIONS) shell[collection] = {};
    for (const field of META_FIELDS) if (Object.hasOwn(input, field)) shell[field] = input[field];
    const file = performanceSpans.sync("registry.prepare.normalize", () => this.normalizePartial(shell));
    yield;
    const aliases = (input.conversationAliases ?? {}) as Record<string, unknown>;
    const conversations = (input.conversations ?? {}) as Record<string, unknown>;
    for (const collection of ROW_COLLECTIONS) {
      if (collection === "deliveryOperationOwners") continue;
      const rows = (input[collection] ?? {}) as Record<string, unknown>;
      const keys = Object.keys(rows);
      for (let offset = 0; offset < keys.length; offset += 64) {
        const batch: Record<string, unknown> = {};
        for (const key of keys.slice(offset, offset + 64)) batch[key] = rows[key];
        const partialInput: Record<string, unknown> = { version: 2, entries: {}, receipts: {}, deliveryOperationOwners: {}, [collection]: batch };
        if (collection === "receipts") {
          const reachedAliases: Record<string, unknown> = {};
          const reachedConversations: Record<string, unknown> = {};
          for (const receipt of Object.values(batch)) {
            let current = (receipt as { conversationId?: unknown } | null)?.conversationId;
            const seen = new Set<string>();
            while (typeof current === "string" && !seen.has(current)) {
              seen.add(current);
              if (Object.hasOwn(conversations, current)) reachedConversations[current] = conversations[current];
              if (!Object.hasOwn(aliases, current)) break;
              reachedAliases[current] = aliases[current];
              current = aliases[current];
            }
          }
          partialInput.conversationAliases = reachedAliases;
          partialInput.conversations = reachedConversations;
        }
        const partial = performanceSpans.sync("registry.prepare.normalize", () => this.normalizePartial(partialInput));
        Object.assign(file[collection], partial[collection]);
        if (collection === "heldDeliveries") {
          // A held delivery names an owner even without a stored owner row.
          // The first delivery of an operation wins, as in one complete call;
          // stored owners replace these below.
          for (const [operationId, owner] of Object.entries(partial.deliveryOperationOwners)) {
            if (!Object.hasOwn(file.deliveryOperationOwners, operationId)) file.deliveryOperationOwners[operationId] = owner;
          }
        }
        yield;
      }
    }
    return file;
  }

  /** The read transaction has proved this collection has no archived rows.
      Keep the header reader's page boundaries and buffer at most sixteen
      payloads, stopping the batch as soon as one takes it over 16 Ki chars. */
  private *fullyHotPayloadSteps(collection: RowCollection): Generator<Pick<StoredRow, "row_key" | "row_order" | "value_json">> {
    const page = this.db.prepare<Pick<StoredRow, "row_key" | "row_order" | "value_json">, [string, number]>(
      "SELECT row_key,row_order,value_json FROM registry_rows WHERE collection=? AND row_order>? ORDER BY row_order LIMIT 16");
    let after = -1;
    try {
      for (;;) {
        let count = 0;
        for (const batch of payloadBatches(page.iterate(collection, after))) {
          count += batch.length;
          after = batch[batch.length - 1]!.row_order;
          yield* batch;
        }
        if (count < 16) return;
      }
    } finally { page.finalize(); }
  }

  spawnAdmissionIdentity(): string | null {
    return this.db.query(`SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='registry_spawn_admission'
      AND tbl_name='registry_rows' AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_spawn_admissions')`).get()
      ? databaseFileIdentity(this.filename) : null;
  }

  spawnAdmissionDecision(attempt: string) {
    return this.db.query<{ dispatch: string | null; launch: string | null; conversation: string | null }, [string]>(
      "SELECT dispatch,launch,conversation FROM registry_spawn_admissions WHERE attempt=?").get(attempt);
  }

  /** Called under the same registry writer as a fresh receipt. A positive
   * decision survives removal of that receipt. A negative decision prevents
   * even an older receiver from inserting it later. */
  closeSpawnAdmission(attempt: string, dispatch: string, identity: string) {
    if (!this.writerHeld || !this.db.inTransaction || this.spawnAdmissionIdentity() !== identity)
      throw new Error("spawn admission continuity unavailable");
    this.db.query(`INSERT INTO registry_spawn_admissions(attempt,dispatch) VALUES (?,?)
      ON CONFLICT(attempt) DO NOTHING`).run(attempt, dispatch);
    const decision = this.spawnAdmissionDecision(attempt);
    if (!decision || decision.dispatch !== dispatch) throw new Error("spawn admission identity changed");
    this.db.exec("COMMIT");
    this.writerHeld = false;
    return decision;
  }

  private receiptAdmission(key: string, json: string | null): unknown[] | undefined {
    if (!json) return undefined;
    const receipt = this.normalizePartial({ version: 2, entries: {}, receipts: { [key]: parseSqliteJson(json, this.db) } }).receipts[key];
    return receipt && deepFreeze(admissionFields(receipt));
  }

  /** `cacheWrites` is the parse cache's write position when the read
      transaction began; a caller that yields before this read passes it. */
  private *loadHotSteps(cacheWrites = rowCacheWrites): Generator<void, HotSnapshot> {
    const deferred: ColdHeader[] = [];
    const legacy: LegacyReceipts = new Map();
    yield* this.refreshColdKeySteps();
    const input: Record<string, unknown> = { version: 2,entries: {},receipts: {} };
    const hasCold = this.db.query("SELECT 1 FROM registry_cold WHERE collection=? LIMIT 1");
    for (const collection of ROW_COLLECTIONS) {
      const values: Record<string, unknown> = {};
      let after = -1;
      if (this.deferSettled && deliveryCollection(collection)) {
        const page = this.db.prepare<DeliveryHeader, []>(deliveryHeaderSql(collection, false));
        try {
          for (const batch of payloadBatches(page.iterate())) {
            for (const row of batch) {
              if (row.archive_id === null) {
                if (row.value_json === null) deferred.push(deferredHeader(collection, row, this.receiptAdmission(row.row_key, row.admission)));
                else {
                  rememberLegacyReceipt(legacy, row);
                  this.onRowPayloadRead?.(collection, 1);
                  values[row.row_key] = this.parseRow(collection, row.row_key, row.value_json, true, true);
                }
              }
              yield;
            }
          }
        } finally { page.finalize(); }
        input[collection] = values;
        continue;
      }
      if (!this.coldKeys.size || !hasCold.get(collection)) {
        for (const row of this.fullyHotPayloadSteps(collection)) {
          this.onRowPayloadRead?.(collection, 1);
          values[row.row_key] = this.parseRow(collection, row.row_key, row.value_json, true);
          yield;
        }
        input[collection] = values;
        continue;
      }
      const headerPage = this.db.query<Pick<StoredRow,"row_key"|"row_order">, [string, number]>(
        "SELECT row_key,row_order FROM registry_rows WHERE collection=? AND row_order>? ORDER BY row_order LIMIT 16");
      const payload = this.db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM registry_rows WHERE collection=? AND row_key=?");
      for (;;) {
        // A limit on hot results can scan thousands of cold compatibility
        // rows before finding sixteen matches. Bound candidate headers first.
        const headers = headerPage.all(collection, after);
        for (const header of headers) {
          after = header.row_order;
          if (!this.coldKeys.has(grantDecisionKey(collection, header.row_key))) {
            const row = payload.get(collection, header.row_key)!;
            this.onRowPayloadRead?.(collection,1);
            values[header.row_key] = this.parseRow(collection,header.row_key,row.value_json,true);
          }
          yield;
        }
        if (headers.length < 16) break;
      }
      input[collection] = values;
    }
    this.pruneRowCache(input, cacheWrites);
    for (const field of META_FIELDS) {
      const value = this.meta(field);
      if (value !== null) input[field] = parseSqliteJson(value, this.db);
    }
    yield;
    const storedOwners = input.deliveryOperationOwners as Record<string, { deliveryId?: string } | null>;
    const ownerIds = new Set(Object.keys(storedOwners));
    const file = yield* this.normalizeHotRowsSteps(input);
    /* Operation-owner history can be much larger than the other hot rows.
       Normalize it in bounded batches, with only each batch's referenced
       deliveries present for the cross-row defaults. */
    const ownerBatch: Record<string, unknown> = {};
    const flushOwners = () => {
      if (!Object.keys(ownerBatch).length) return;
      const deliveries: Record<string, unknown> = {};
      for (const raw of Object.values(ownerBatch)) {
        const deliveryId = (raw as { deliveryId?: string } | null)?.deliveryId;
        if (deliveryId && Object.hasOwn(input.heldDeliveries as object, deliveryId)) {
          deliveries[deliveryId] = (input.heldDeliveries as Record<string, unknown>)[deliveryId];
        }
      }
      const partial = this.normalizePartial({ version: 2, entries: {}, receipts: {}, heldDeliveries: deliveries,
        deliveryOperationOwners: { ...ownerBatch } });
      Object.assign(file.deliveryOperationOwners, partial.deliveryOperationOwners);
      for (const key of Object.keys(ownerBatch)) delete ownerBatch[key];
    };
    let ownerBatchSize = 0;
    for (const key of ownerIds) {
      let storedOwner = storedOwners[key];
      if (storedOwner?.deliveryId && !Object.hasOwn(input.heldDeliveries as object, storedOwner.deliveryId)) {
        storedOwner = this.loadOwnerInTransaction(key) ?? storedOwner;
      }
      ownerBatch[key] = storedOwner;
      ownerBatchSize++;
      if (ownerBatchSize < 64) { yield; continue; }
      performanceSpans.sync("registry.prepare.normalize", flushOwners, ownerBatchSize);
      ownerBatchSize = 0;
      yield;
    }
    if (ownerBatchSize) {
      performanceSpans.sync("registry.prepare.normalize", flushOwners, ownerBatchSize);
      for (let index = 0; index < ownerBatchSize; index++) yield;
    }
    this.resetHotGrants();
    for (const collection of READER_GRANT_COLLECTIONS) {
      for (const [key,row] of Object.entries(file[collection])) {
        if (!rowClaimsBeyondBaselineGrant(row)) continue;
        const dependencies = new Set<string>();
        (file[collection] as Record<string, unknown>)[key] = this.decideStoredRow(collection,key,row,dependencies);
        this.trackHotGrant(grantDecisionKey(collection,key),dependencies);
        yield;
      }
    }
    this.hotGrantsTracked = true;
    return { deferred,legacy,file,revision: Number(this.meta("revision") ?? 0) };
  }

  /** Every key of one collection in stored order, kept until the journal moves one. */
  private orderedKeys(collection: RowCollection): string[] {
    return finishSteps(this.orderedKeysSteps(collection));
  }

  private *orderedKeysSteps(collection: RowCollection): Generator<void, string[]> {
    let order = this.collectionOrders.get(collection);
    if (!order) {
      const rows = yield* headerRowSteps(this.stepStatement<{ row_key: string; row_order: number }, [string]>(
        "SELECT row_key,row_order FROM registry_rows WHERE collection=? ORDER BY row_order").iterate(collection));
      const keys: string[] = [], orders = new Map<string, number>();
      for (const row of rows) {
        keys.push(row.row_key);
        orders.set(row.row_key,row.row_order);
      }
      yield;
      order = { keys, orders };
      this.collectionOrders.set(collection,order);
    }
    return order.keys;
  }

  /** Sort a sparse hot subset by position. For a mostly hot collection
      (such as conversations), filtering the stored order avoids allocating
      and sorting one position record per key on each delivery admission.
      The stored order also breaks ties between equal positions. */
  private *orderedRowKeysSteps(collection: RowCollection, rows: Record<string, unknown>): Generator<void, string[]> {
    const order = yield* this.orderedKeysSteps(collection);
    const { orders } = this.collectionOrders.get(collection)!;
    const hot = Object.keys(rows);
    if (hot.length * 2 < order.length) {
      const placed: Array<{ key: string; at: number }> = [];
      const positions = new Set<number>();
      for (const key of hot) {
        const at = orders.get(key);
        if (at !== undefined) { placed.push({ key,at }); positions.add(at); }
        yield;
      }
      if (positions.size === placed.length) {
        return (yield* orderedHeaderSteps(placed,(a, b) => a.at - b.at)).map(row => row.key);
      }
    }
    const keys: string[] = [];
    for (let index = 0; index < order.length; index++) {
      const key = order[index]!;
      if (Object.hasOwn(rows,key)) keys.push(key);
      if (index % 64 === 63) yield;
    }
    return keys;
  }

  /** Bring the kept order of every collection up to the journal. A row
      appended after the last kept one, the place every new row takes, and a
      removed row are applied to a copy of the order, because views hold the
      order they were built with. A row that moved, or one added anywhere
      else, drops the order of its collection, which is then read again. */
  private *refreshCollectionOrdersSteps(changes: readonly { collection: string; row_key: string }[]): Generator<void, void> {
    const named = new Map<RowCollection, string[]>();
    for (const { collection,row_key: key } of changes) {
      yield;
      if (!this.collectionOrders.has(collection as RowCollection)) continue;
      const keys = named.get(collection as RowCollection) ?? [];
      keys.push(key);
      named.set(collection as RowCollection,keys);
    }
    for (const [collection,keys] of named) {
      const kept = this.collectionOrders.get(collection)!;
      const position = this.db.query<{ row_order: number }, [string, string]>("SELECT row_order FROM registry_rows WHERE collection=? AND row_key=?");
      const removed = new Set<string>();
      const appended: Array<{ key: string; order: number }> = [];
      let moved = false;
      for (const key of keys) {
        yield;
        const current = position.get(collection,key)?.row_order;
        const previous = kept.orders.get(key);
        if (current === previous) continue;
        if (current === undefined) removed.add(key);
        else if (previous === undefined) appended.push({ key, order: current });
        else { moved = true; break; }
      }
      if (!moved && !removed.size && !appended.length) continue;
      appended.sort((a, b) => a.order - b.order);
      /* Rows that share an order are told apart by the stored row itself, so
         only a strictly later order is known to follow every kept row. */
      let last = -Infinity;
      for (let index = kept.keys.length - 1; index >= 0; index--) {
        const key = kept.keys[index]!;
        if (!removed.has(key)) { last = kept.orders.get(key)!; break; }
      }
      for (const row of appended) {
        if (row.order <= last) { moved = true; break; }
        last = row.order;
      }
      if (moved) {
        this.collectionOrders.delete(collection);
        continue;
      }
      const ordered = removed.size ? kept.keys.filter(key => !removed.has(key)) : [...kept.keys];
      for (const row of appended) ordered.push(row.key);
      if (!removed.size) orderAppends.set(ordered,{ from: new WeakRef(kept.keys),keys: appended.map(row => row.key) });
      yield;
      // Delivery views pin only the key array. Their position index belongs
      // to this store alone (see bindReadOnlyReaders). Patch it together
      // with the new array, with no suspension between the two changes.
      const orders = collection === "heldDeliveries" || collection === "deliveryOperationOwners"
        ? kept.orders : new Map(kept.orders);
      for (const key of removed) orders.delete(key);
      for (const row of appended) orders.set(row.key,row.order);
      this.collectionOrders.set(collection,{ keys: ordered, orders });
    }
  }

  private resetHotGrants(): void {
    this.hotGrantDependencies.clear();
    this.hotGrantTargets.clear();
    this.hotGrantsTracked = false;
  }

  private forgetHotGrant(identity: string): void {
    const previous = this.hotGrantDependencies.get(identity);
    if (!previous) return;
    for (const dependency of previous) {
      const targets = this.hotGrantTargets.get(dependency)!;
      targets.delete(identity);
      if (!targets.size) this.hotGrantTargets.delete(dependency);
    }
    this.hotGrantDependencies.delete(identity);
  }

  private trackHotGrant(identity: string, dependencies: Set<string>): void {
    this.forgetHotGrant(identity);
    this.hotGrantDependencies.set(identity,dependencies);
    for (const dependency of dependencies) {
      const targets = this.hotGrantTargets.get(dependency) ?? new Set<string>();
      targets.add(identity);
      this.hotGrantTargets.set(dependency,targets);
    }
  }

  /** Owners normalize from their stored fields and the current reservation in
      the same read transaction. A missing owner is synthesized just as it is
      by the complete loader; legacy fallback fields must not come from an
      already-normalized previous view. */
  hasLegatusReservation(operationId: string): boolean {
    return !!this.db.query("SELECT 1 FROM sqlite_master WHERE name = 'registry_legatus_reservations'").get()
      && !!this.db.query("SELECT 1 FROM registry_legatus_reservations WHERE operation = ?").get(operationId);
  }

  private loadOwnerInTransaction(operationId: string): RegistryFile["deliveryOperationOwners"][string] | undefined {
    const stored = this.db.query<{ value_json: string }, [string,string]>(
      `SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`).get("deliveryOperationOwners",operationId);
    this.onRowPayloadRead?.("deliveryOperationOwners",stored ? 1 : 0);
    if (stored) this.onRowPayloadParse?.("deliveryOperationOwners",1);
    const owner = stored ? parseSqliteJson(stored.value_json, this.db) as { deliveryId?: string } : undefined;
    const delivery = owner?.deliveryId
      ? this.db.query<{ row_key: string; value_json: string }, [string]>(
        `SELECT row_key,value_json FROM ${this.recordsSource} WHERE collection='heldDeliveries' AND row_key=?`).get(owner.deliveryId)
      : this.db.query<{ row_key: string; value_json: string }, [string]>(
        `SELECT row_key,value_json FROM ${this.recordsSource} WHERE collection='heldDeliveries' AND json_extract(value_json,'$.command.operationId')=? ORDER BY row_order LIMIT 1`).get(operationId)
        // canonicalHeldDeliveryCommand falls back to the delivery id for a
        // missing, false, zero or empty legacy operation. Keep the key seek.
        ?? this.db.query<{ row_key: string; value_json: string }, [string]>(
          `SELECT row_key,value_json FROM ${this.recordsSource} WHERE collection='heldDeliveries' AND row_key=?
            AND COALESCE(json_extract(value_json,'$.command.operationId'),'') IN ('',0)`).get(operationId);
    this.onRowPayloadRead?.("heldDeliveries",delivery ? 1 : 0);
    if (delivery) this.onRowPayloadParse?.("heldDeliveries",1);
    return this.normalizePartial({ version: 2,entries: {},receipts: {},
      deliveryOperationOwners: owner ? { [operationId]: owner } : {},
      heldDeliveries: delivery ? { [delivery.row_key]: parseSqliteJson(delivery.value_json, this.db) } : {},
    }).deliveryOperationOwners[operationId];
  }

  /** Replay all intervening writers under one read transaction. A trimmed
      journal or a replaced database takes the complete, fail-closed loader. */
  private refreshSnapshot(): StampedSnapshot | null {
    return finishSteps(this.refreshSnapshotSteps());
  }

  private async refreshSnapshotForPreparation(signal?: AbortSignal, onSlice?: () => void): Promise<StampedSnapshot> {
    const refresh = this.refreshSnapshotSteps();
    let next = refresh.next();
    try {
      while (!next.done) {
        signal?.throwIfAborted();
        const started = performance.now();
        performanceSpans.sync("registry.prepare.slice", () => {
          do { next = refresh.next(); } while (!next.done && performance.now() - started < 8);
        });
        onSlice?.();
        if (!next.done) await yieldToRuntime();
      }
    } catch (error) {
      try { refresh.return(undefined as never); } catch { /* Preserve the refusal. */ }
      throw error;
    }
    if (next.value) return next.value;

    // A trimmed journal or replaced view needs a complete, validated reload.
    // Keep that recovery path cooperative too.
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    const cacheWrites = rowCacheWrites;
    const reload = (function* (store: SqliteAgentRegistryStore) {
      yield* store.refreshColdKeySteps();
      const hot = yield* store.loadHotSteps(cacheWrites);
      const result = yield* store.rememberReadOnlySteps({ ...hot, stamp: store.storeStamp() }, true, true);
      store.snapshotChangeId = store.changeId();
      return result;
    })(this);
    try {
      next = reload.next();
      while (!next.done) {
        signal?.throwIfAborted();
        const started = performance.now();
        performanceSpans.sync("registry.prepare.slice", () => {
          do { next = reload.next(); } while (!next.done && performance.now() - started < 8);
        });
        onSlice?.();
        if (!next.done) await yieldToRuntime();
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return next.value as StampedSnapshot;
    } catch (error) {
      try { reload.return(undefined as never); } catch { /* Preserve the refusal. */ }
      if (ownsTransaction) { try { this.db.exec("ROLLBACK"); } catch { /* Transaction already closed. */ } }
      throw error;
    }
  }

  /** A structured receipt's artifact materialization is derived from the
      conversation its alias chain reaches (`normalizeHotRowsSteps`), even when
      the receipt's stored JSON is unchanged. A replay re-derives, from stored
      rows, every hot receipt whose chain reaches a journalled conversation or
      alias, and every journalled receipt the rule can still materialize with
      the conversations it reaches, so the replayed view equals a whole load. Work is one walk over the held
      receipts plus reads of the receipts and conversations involved. */
  private *rederiveReceiptArtifactsSteps(
    file: RegistryFile,
    conversations: ReadonlySet<string>,
    receipts: ReadonlySet<string>,
    changedCollections: Set<RowCollection>,
    redecide: Set<string>,
  ): Generator<void> {
    if (!conversations.size && !receipts.size) return;
    const aliases = file.conversationAliases as Record<string, string>;
    const chain = (start: unknown): string[] => {
      const visited: string[] = [];
      const seen = new Set<string>();
      let current = start;
      while (typeof current === "string" && !seen.has(current)) {
        seen.add(current);
        visited.push(current);
        if (!Object.hasOwn(aliases, current)) break;
        current = aliases[current];
      }
      return visited;
    };
    const affected = new Set<string>();
    /* A journalled receipt was just replayed from its stored row; the rule
       can change it only from a pending artifact to a materialized one. */
    for (const key of receipts) {
      const receipt = Object.hasOwn(file.receipts, key) ? file.receipts[key]! : undefined;
      if (receipt?.transport === "structured" && receipt.state === "completed"
        && receipt.artifactLifecycle === "pending" && receipt.artifactPath) affected.add(key);
    }
    if (conversations.size) {
      for (const key in file.receipts) {
        yield;
        const receipt = file.receipts[key]!;
        /* Only these receipts take anything from a conversation. */
        if (receipt.transport !== "structured" || receipt.state !== "completed" || !receipt.artifactPath) continue;
        if (chain(receipt.conversationId).some(id => conversations.has(id))) affected.add(key);
      }
    }
    if (!affected.size) return;
    const hotRow = this.db.query<{ value_json: string }, [string, string]>(
      "SELECT value_json FROM registry_hot_rows WHERE collection=? AND row_key=?");
    for (const key of affected) {
      yield;
      if (this.coldKeys.has(grantDecisionKey("receipts", key))) continue;
      const stored = hotRow.get("receipts", key);
      if (!stored) continue;
      this.onRowPayloadRead?.("receipts", 1);
      const parsed = this.parseRow("receipts", key, stored.value_json, true);
      const reachedAliases: Record<string, unknown> = {};
      const reachedConversations: Record<string, unknown> = {};
      for (const id of chain((parsed as { conversationId?: unknown } | null)?.conversationId)) {
        if (Object.hasOwn(aliases, id)) reachedAliases[id] = aliases[id];
        if (!Object.hasOwn(file.conversations, id) || this.coldKeys.has(grantDecisionKey("conversations", id))) continue;
        const conversation = hotRow.get("conversations", id);
        if (!conversation) continue;
        this.onRowPayloadRead?.("conversations", 1);
        reachedConversations[id] = this.parseRow("conversations", id, conversation.value_json, true);
      }
      const derived = this.normalizePartial({ version: 2, entries: {}, receipts: { [key]: parsed },
        conversationAliases: reachedAliases, conversations: reachedConversations }).receipts[key];
      if (!derived) continue;
      if (!changedCollections.has("receipts")) {
        const copy: Record<string, unknown> = {};
        for (const oldKey in file.receipts) { copy[oldKey] = file.receipts[oldKey]; yield; }
        file.receipts = copy as RegistryFile["receipts"];
        changedCollections.add("receipts");
      }
      file.receipts[key] = derived;
      redecide.add(grantDecisionKey("receipts", key));
    }
  }

  private *refreshSnapshotSteps(): Generator<void, StampedSnapshot | null> {
    if (!this.readOnlyCache || !this.changesReady) return null;
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      // BEGIN can reopen the connection and invalidate the previous view.
      const previous = this.readOnlyCache;
      if (!previous) {
        if (ownsTransaction) this.db.exec("COMMIT");
        return null;
      }
      const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
      const last = this.changeId();
      const stamp = this.storeStamp();
      if (first > this.snapshotChangeId + 1 || last < this.snapshotChangeId
        || (first === 0 && stamp !== previous.stamp)) {
        if (ownsTransaction) this.db.exec("COMMIT");
        return null;
      }
      // Row, metadata and cold-map writers all advance the journal. The
      // retirement pass only changes its own bookkeeping and unmapped rows.
      if (last === this.snapshotChangeId && previous.stamp.split(":")[2] === stamp.split(":")[2]) {
        if (ownsTransaction) this.db.exec("COMMIT");
        if (this.coldKeysStamp === previous.stamp) this.coldKeysStamp = stamp;
        if (this.coldGrantCursor?.stamp === previous.stamp) this.coldGrantCursor.stamp = stamp;
        const writer = this.writerSnapshotCache;
        if (writer && writer.view === previous.file && writer.revision === previous.revision && writer.stamp === previous.stamp) {
          writer.stamp = stamp;
        }
        return this.readOnlyCache = { ...previous, stamp };
      }
      const changeRows = this.stepStatement<{ collection: string; row_key: string }, [number]>(
        "SELECT collection,row_key FROM registry_changes WHERE seq>? ORDER BY seq").iterate(this.snapshotChangeId);
      const changes: Array<{ collection: string; row_key: string }> = [];
      const seenChanges = new Set<string>();
      const ownerKeys = new Set<string>();
      try {
        for (;;) {
          const next = changeRows.next();
          if (next.done) break;
          if (next.value.collection === "deliveryOperationOwners") ownerKeys.add(next.value.row_key);
          const identity = grantDecisionKey(next.value.collection,next.value.row_key);
          if (!seenChanges.has(identity)) { seenChanges.add(identity); changes.push(next.value); }
          yield;
        }
      } finally { changeRows.return?.(); }
      // Routing/quota metadata cannot change row projections or their grant
      // dependencies. Keep the validated immutable collections on these
      // passes instead of walking all hot and archived headers again.
      if (this.coldViewCache && changes.length && changes.every(change => change.collection === "meta"
        && (change.row_key === "revision" || META_FIELDS.includes(change.row_key as typeof META_FIELDS[number])))) {
        const file = { ...previous.file };
        const hot = { ...this.readOnlyHotFile! };
        for (const { row_key: key } of changes) {
          if (key === "revision") continue;
          const field = key as typeof META_FIELDS[number];
          const raw = this.meta(field);
          const value = this.normalizePartial({ version: 2, entries: {}, receipts: {}, [field]: raw === null ? undefined : parseSqliteJson(raw, this.db) })[field];
          Object.assign(file, { [field]: deepFreeze(value) });
          Object.assign(hot, { [field]: file[field] });
          yield;
        }
        const snapshot = { file: Object.freeze(file), revision: Number(this.meta("revision") ?? 0), stamp: this.storeStamp() };
        const changeId = this.changeId();
        for (const entry of this.coldViewCache.collections.values()) if (entry.cold) entry.cold.cut.changeId = changeId;
        const remembered = this.bindReadOnlyReaders(file, snapshot, changeId, databaseFileIdentity(this.filename), this.coldViewCache.coldIds);
        if (ownsTransaction) this.db.exec("COMMIT");
        this.readOnlyHotFile = Object.freeze(hot);
        this.coldGrantCursor = { changeId, stamp: snapshot.stamp };
        this.snapshotChangeId = changeId;
        return remembered;
      }
      const file = { ...this.readOnlyHotFile! };
      yield* this.refreshColdKeySteps();
      yield* this.refreshCollectionOrdersSteps(changes);
      const dataVersion = stamp.split(":")[0]!;
      const changedCollections = new Set<RowCollection>();
      const affectedOwners = new Set<string>();
      const deferred = new Map<string, ColdHeader>();
      // Copy only when a legacy receipt enters or leaves this view.
      const priorLegacy = this.coldViewCache?.legacy;
      let legacy = priorLegacy ?? new Map<string, ReceiptHost | null>();
      const editLegacy = () => {
        if (legacy === priorLegacy) legacy = new Map(legacy);
        return legacy;
      };
      const defer = (kind: RowCollection, key: string) => {
        if (!this.deferSettled || !deliveryCollection(kind)) return false;
        const row = this.db.query<DeliveryHeader, [string]>(deliveryHeaderSql(kind, true)).get(key);
        if (row?.legacy_unprojected) rememberLegacyReceipt(editLegacy(), row);
        if (row?.value_json !== null || row.archive_id !== null) return false;
        deferred.set(grantDecisionKey(kind, key), deferredHeader(kind, row, this.receiptAdmission(key, row.admission)));
        return true;
      };
      /* Rows whose grant decision a journalled change can reach: the changed
         rows themselves and every row that read one of them, or looked for
         the identity one of them now carries, when it was decided. */
      const redecide = new Set<string>();
      const reaches = (dependency: string) => {
        for (const target of this.hotGrantTargets.get(dependency) ?? []) redecide.add(target);
      };
      let attestorsChanged = false;
      /* Conversations and aliases the journal names, and the receipts it
         names, for the receipt artifact rule below. */
      const reachedConversationChanges = new Set<string>();
      const journalledReceipts = new Set<string>();
      for (const { collection, row_key: key } of changes) {
        yield;
        if (collection === "conversations" || collection === "conversationAliases") reachedConversationChanges.add(key);
        else if (collection === "receipts") {
          journalledReceipts.add(key);
          if (legacy.has(key)) editLegacy().delete(key);
        }
        if (collection === "meta") {
          if (!META_FIELDS.includes(key as typeof META_FIELDS[number])) continue;
          const raw = this.meta(key);
          const normalized = this.normalize({ version: 2, entries: {}, receipts: {}, [key]: raw === null ? undefined : parseSqliteJson(raw, this.db) });
          (file as unknown as Record<string, unknown>)[key] = normalized[key as typeof META_FIELDS[number]];
          continue;
        }
        if (!ROW_COLLECTION_KEYS.has(collection)) continue;
        const kind = collection as RowCollection;
        if (!changedCollections.has(kind)) {
          const copy: Record<string, unknown> = {};
          let copied = 0;
          for (const oldKey in file[kind]) {
            copy[oldKey] = (file[kind] as Record<string, unknown>)[oldKey];
            if (++copied % 64 === 0) yield;
          }
          (file as unknown as Record<string, unknown>)[kind] = copy;
          changedCollections.add(kind);
        }
        const rows = file[kind] as Record<string, unknown>;
        if (kind === "deliveryOperationOwners") {
          affectedOwners.add(key);
          continue;
        }
        if (kind === "heldDeliveries") {
          const previousDelivery = file.heldDeliveries[key];
          if (previousDelivery) affectedOwners.add(previousDelivery.command.operationId);
          const owners = this.stepStatement<{ row_key: string }, [string]>(
            "SELECT row_key FROM registry_rows WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.deliveryId')=?").iterate(key);
          try {
            for (;;) {
              const next = owners.next();
              if (next.done) break;
              affectedOwners.add(next.value.row_key);
              yield;
            }
          } finally { owners.return?.(); }
        }
        const rowIdentity = grantDecisionKey(kind, key);
        const local = this.localRows.get(rowIdentity);
        const warm = local?.dataVersion === dataVersion;
        let stored: { value_json: string } | null = null;
        if (!this.coldKeys.has(rowIdentity) && !defer(kind, key)) {
          if (warm) stored = local.valueJson === null ? null : { value_json: local.valueJson };
          else stored = this.db.query<{ value_json: string }, [string, string]>(
            "SELECT value_json FROM registry_hot_rows WHERE collection=? AND row_key=?").get(kind, key);
        }
        if (!warm) this.onRowPayloadRead?.(kind, stored ? 1 : 0);
        let parsed: unknown;
        if (!stored) { delete rows[key]; this.rowCache.get(kind)?.delete(key); }
        else {
          parsed = this.parseRow(kind,key,stored.value_json,true);
          const input = { version: 2, entries: {}, receipts: {}, [kind]: { [key]: parsed } };
          rows[key] = this.normalizePartial(input)[kind][key];
        }
        if (kind === "heldDeliveries" && file.heldDeliveries[key]) affectedOwners.add(file.heldDeliveries[key]!.command.operationId);
        if (kind === "conversations" || kind === "lineageEdges" || kind === "receipts") {
          /* An attestor changed, appeared, was archived or is gone. The
             journal names it whether or not it is hot now. */
          attestorsChanged = true;
          reaches(authorityDependency("row",rowIdentity));
          const current = (parsed ?? (kind === "receipts" ? undefined : this.db.query<{ value_json: string }, [string, string]>(
            `SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`).get(kind,key)?.value_json)) as unknown;
          const attestor = (typeof current === "string" ? parseSqliteJson(current, this.db) : current) as
            { engine?: string; generations?: { id?: string; path?: string }[]; evidence?: { launchId?: string } } | undefined;
          if (kind === "conversations") {
            for (const generation of attestor?.generations ?? []) {
              reaches(authorityDependency("entry",`${attestor!.engine}:${generation.id}`));
              if (generation.path) reaches(authorityDependency("path",generation.path));
            }
          } else if (kind === "lineageEdges" && attestor?.evidence?.launchId) reaches(authorityDependency("launch",attestor.evidence.launchId));
        }
        if (READER_GRANT_COLLECTIONS.has(kind)) {
          if (rows[key]) redecide.add(rowIdentity);
          else this.forgetHotGrant(rowIdentity);
        }
      }
      yield* this.rederiveReceiptArtifactsSteps(file, reachedConversationChanges, journalledReceipts, changedCollections, redecide);
      const decide = function* (store: SqliteAgentRegistryStore, kind: RowCollection, key: string, changed: boolean): Generator<void> {
        yield;
        const identity = grantDecisionKey(kind,key);
        const held = (file[kind] as Record<string, unknown>)[key];
        if (held === undefined) { store.forgetHotGrant(identity); return; }
        /* A row the journal did not name is decided from what is stored, never
           from the lists an earlier decision left on it. */
        let candidate = held as object;
        if (!changed) {
          const stored = store.rowCache.get(kind)?.get(key)?.valueJson
            ?? store.db.query<{ value_json: string }, [string, string]>("SELECT value_json FROM registry_hot_rows WHERE collection=? AND row_key=?").get(kind,key)?.value_json;
          if (stored) candidate = parseSqliteJson(stored, store.db) as object;
        }
        if (!rowClaimsBeyondBaselineGrant(candidate)) { store.forgetHotGrant(identity); return; }
        const dependencies = new Set<string>();
        const decided = store.decideStoredRow(kind,key,candidate,dependencies);
        store.trackHotGrant(identity,dependencies);
        /* A decision that stands leaves the row, and with it its collection, as the view held them. */
        if (!changed && isDeepStrictEqual(grantLists(kind,decided as GrantProfileRow),grantLists(kind,held as GrantProfileRow))) return;
        if (!changedCollections.has(kind)) {
          const copy: Record<string, unknown> = {};
          for (const oldKey in file[kind]) { copy[oldKey] = (file[kind] as Record<string, unknown>)[oldKey]; yield; }
          (file as unknown as Record<string, unknown>)[kind] = copy;
          changedCollections.add(kind);
        }
        (file[kind] as Record<string, unknown>)[key] = decided;
      };
      const journalled = new Set<string>();
      for (const change of changes) { journalled.add(grantDecisionKey(change.collection,change.row_key)); yield; }
      if (attestorsChanged && !this.hotGrantsTracked) {
        /* This view was loaded whole, without dependencies: decide every
           grant-bearing hot row once and keep what each read. */
        for (const kind of READER_GRANT_COLLECTIONS) {
          for (const key in file[kind]) {
            yield* decide(this,kind,key,journalled.has(grantDecisionKey(kind,key)));
          }
        }
        this.hotGrantsTracked = true;
      } else {
        for (const identity of redecide) {
          const cut = identity.indexOf("\u0000");
          yield* decide(this,identity.slice(0,cut) as RowCollection,identity.slice(cut+1),journalled.has(identity));
        }
      }
      if (affectedOwners.size) {
        const owners: RegistryFile["deliveryOperationOwners"] = {};
        for (const key in file.deliveryOperationOwners) { owners[key] = file.deliveryOperationOwners[key]; yield; }
        file.deliveryOperationOwners = owners;
        changedCollections.add("deliveryOperationOwners");
        for (const key of affectedOwners) {
          yield;
          // Owner assembly reads the current owner and delivery directly.
          // Invalidate even when deletion leaves a synthesized owner behind.
          this.rowCache.get("deliveryOperationOwners")?.delete(key);
          this.localRows.delete(grantDecisionKey("deliveryOperationOwners", key));
          if (this.coldKeys.has(grantDecisionKey("deliveryOperationOwners",key)) || defer("deliveryOperationOwners", key)) {
            delete file.deliveryOperationOwners[key];
            continue;
          }
          const owner = this.loadOwnerInTransaction(key);
          if (owner) file.deliveryOperationOwners[key] = owner;
          else delete file.deliveryOperationOwners[key];
        }
      }
      const replayOrder = new Map<object, readonly string[]>();
      for (const kind of changedCollections) {
        const ordered: Record<string, unknown> = {};
        const keys = yield* this.orderedRowKeysSteps(kind,file[kind]);
        let copied = 0;
        for (const key of keys) {
          ordered[key] = file[kind][key];
          if (++copied % 64 === 0) yield;
        }
        if (kind === "deliveryOperationOwners" && Object.keys(ordered).length < Object.keys(file[kind]).length) {
          /* An owner with no stored row is synthesized from its delivery and
             has no stored order. A whole load lists such owners in the order
             of their deliveries, so a refresh lists them the same way. */
          for (const id of yield* this.orderedRowKeysSteps("heldDeliveries",file.heldDeliveries)) {
            const operationId = file.heldDeliveries[id]!.command?.operationId;
            if (operationId !== undefined && !Object.hasOwn(ordered,operationId) && Object.hasOwn(file.deliveryOperationOwners,operationId)) {
              ordered[operationId] = file.deliveryOperationOwners[operationId];
            }
            yield;
          }
          for (const key in file.deliveryOperationOwners) {
            const owner = file.deliveryOperationOwners[key];
            if (!Object.hasOwn(ordered,key)) ordered[key] = owner;
            yield;
          }
        }
        // Owners can have extra synthetic keys outside the stored order.
        if (kind !== "deliveryOperationOwners") replayOrder.set(ordered,keys);
        (file as unknown as Record<string, unknown>)[kind] = ordered;
      }
      const revision = Number(this.meta("revision") ?? 0);
      yield* this.refreshGrantDecisionsSteps(revision,stamp);
      /* The archive's mapping is unchanged when every row the journal names
         holds the archived version it held, or none as before. */
      const kept = this.coldViewCache;
      const version = this.db.query<{ archive_id: number }, [string, string]>("SELECT archive_id FROM registry_cold WHERE collection=? AND row_key=?");
      const versionOrder = this.db.query<{ row_order: number }, [number]>("SELECT row_order FROM registry_archive WHERE id=?");
      let archiveUnchanged = kept !== null;
      /* The journal names every row whose archived version changed, so the
         kept mapping is brought up to date from those rows alone. */
      const coldDelta: ColdMappingDelta = { removed: new Map(), added: [] };
      // Settlement can be inherited. A reservation edit alone may move
      // its owner between the resident and the deferred collections.
      const mappingChanges: { collection: string; row_key: string }[] = [...changes];
      if (this.deferSettled) for (const key of affectedOwners) {
        if (!journalled.has(grantDecisionKey("deliveryOperationOwners", key))) {
          if (deferred.has(grantDecisionKey("deliveryOperationOwners", key))
            && (kept?.coldIds.get("deliveryOperationOwners")?.get(key) ?? 0) < 0) continue;
          mappingChanges.push({ collection: "deliveryOperationOwners", row_key: key });
        }
      }
      if (kept) for (const change of mappingChanges) {
        yield;
        if (!ROW_COLLECTION_KEYS.has(change.collection)) continue;
        const collection = change.collection as RowCollection;
        const pending = deferred.get(grantDecisionKey(collection, change.row_key));
        const current = pending?.archive_id ?? version.get(collection,change.row_key)?.archive_id;
        const previous = kept.coldIds.get(collection)?.get(change.row_key);
        if (current === previous) continue;
        archiveUnchanged = false;
        if (previous !== undefined) {
          const removed = coldDelta.removed.get(collection) ?? new Set<string>();
          removed.add(change.row_key);
          coldDelta.removed.set(collection,removed);
        }
        if (current !== undefined) {
          coldDelta.added.push(pending ?? { collection, row_key: change.row_key, archive_id: current, row_order: versionOrder.get(current)!.row_order });
        }
      }
      const remembered = yield* this.rememberReadOnlySteps({ file,revision,stamp,legacy },false,false,
        { archiveUnchanged,ownerKeys,ordered: replayOrder,...(kept && !archiveUnchanged ? { coldDelta } : {}) });
      this.snapshotChangeId = this.changeId();
      if (ownsTransaction) this.db.exec("COMMIT");
      return remembered;
    } finally {
      if (ownsTransaction && this.db.inTransaction) this.db.exec("ROLLBACK");
    }
  }

  /** Assemble every possible attestor of one grant through indexed identity
      reads, including cold contradictions. A receipt cannot pick its attestor
      by editing its own conversation id or embedded session key. */
  private decideStoredRow(collection: RowCollection, key: string, row: unknown, dependencies?: Set<string>, transaction?: TransactionGrantRows): unknown {
    const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {}, conversations: {}, lineageEdges: {} };
    const records = (kind: RowCollection) => input[kind] as Record<string, unknown>;
    /* A transaction's rows can hold the tracking proxies of other rows, which
       structured cloning refuses; they persist as JSON, so they copy as JSON. */
    const copy = (value: unknown) => transaction ? parseSqliteJson(JSON.stringify(value), this.db) as unknown : structuredClone(value);
    records(collection)[key] = copy(row);
    dependencies?.add(authorityDependency("row",grantDecisionKey(collection,key)));
    const read = (kind: RowCollection, id: string) => {
      dependencies?.add(authorityDependency("row",grantDecisionKey(kind,id)));
      if (Object.hasOwn(records(kind),id)) return;
      const local = transaction?.row(kind,id);
      if (local !== undefined) {
        if (local) records(kind)[id] = copy(local.row);
        return;
      }
      const raw = this.db.query<{ value_json: string }, [string,string]>(`SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`).get(kind,id);
      this.onRowPayloadRead?.(kind,raw ? 1 : 0);
      if (raw) records(kind)[id] = parseSqliteJson(raw.value_json, this.db);
    };
    const subject = row as { artifactPath?: string; key?: { engine: string; sessionId: string }; conversationId?: string };
    const entryKey = collection === "entries" ? key : subject.key ? `${subject.key.engine}:${subject.key.sessionId}` : null;
    if (entryKey || subject.artifactPath) {
      if (entryKey) dependencies?.add(authorityDependency("entry",entryKey));
      if (subject.artifactPath) dependencies?.add(authorityDependency("path",subject.artifactPath));
      const owners = (this.generationIdentitiesReady
        ? this.db.query<{ row_key: string }, [string|null,string|null]>(`SELECT DISTINCT i.conversation_id AS row_key FROM registry_generation_identities i
          WHERE (i.entry_key=?1 OR i.path=?2) AND EXISTS (SELECT 1 FROM ${this.recordsSource} r WHERE r.collection='conversations' AND r.row_key=i.conversation_id)`)
        : this.db.query<{ row_key: string }, [string|null,string|null]>(`SELECT DISTINCT r.row_key FROM ${this.recordsSource} r,json_each(r.value_json,'$.generations') g
          WHERE r.collection='conversations' AND (json_extract(r.value_json,'$.engine')||':'||json_extract(g.value,'$.id')=? OR json_extract(g.value,'$.path')=?)`))
        .all(entryKey,subject.artifactPath ?? null).map(owner => owner.row_key);
      for (const id of transactionSelection(transaction,"conversations",owners,(candidate: { engine?: string; generations?: { id?: string; path?: string }[] }) =>
        Boolean(candidate.generations?.some(generation => (entryKey !== null && `${candidate.engine}:${generation.id}` === entryKey)
          || (Boolean(subject.artifactPath) && generation.path === subject.artifactPath))))) read("conversations",id);
    }
    if (subject.conversationId) read("conversations",subject.conversationId);
    if (collection === "receipts") {
      dependencies?.add(authorityDependency("launch",key));
      const edges = this.db.query<{ row_key: string }, [string]>(`SELECT row_key FROM ${this.recordsSource} WHERE collection='lineageEdges' AND json_extract(value_json,'$.evidence.launchId')=?`).all(key).map(edge => edge.row_key);
      for (const id of transactionSelection(transaction,"lineageEdges",edges,(edge: { evidence?: { launchId?: string } }) => edge.evidence?.launchId === key)) read("lineageEdges",id);
    }
    for (const id of Object.keys(records("conversations"))) read("lineageEdges",id);
    for (const edge of Object.values(records("lineageEdges")) as { parentConversationId?: string; evidence?: { launchId?: string } }[]) {
      if (edge.parentConversationId) { read("conversations",edge.parentConversationId); read("lineageEdges",edge.parentConversationId); }
      if (edge.evidence?.launchId) read("receipts",edge.evidence.launchId);
    }
    const file = this.normalizePartial(input);
    reboundAssembledMcpGrants(file,this.mcpGrantPolicy);
    return (file[collection] as Record<string, unknown>)[key];
  }

  private spawnMarkerRow(collection: RowCollection, key: string): SpawnMarkerImage | null {
    return this.db.query<SpawnMarkerImage, [string, string]>(
      `SELECT value_json,row_order FROM ${this.recordsSource} WHERE collection=? AND row_key=?`,
    ).get(collection, key);
  }

  spawnMarkerMatchesBackup({ key, launchId, backup }: SpawnMarkerRepair): boolean {
    const before = this.spawnMarkerRow("entries", key);
    const receipt = this.spawnMarkerRow("receipts", launchId);
    return Boolean(before && receipt && before.value_json === backup.row("entries", key)
      && receipt.value_json === backup.row("receipts", launchId));
  }

  private persistSpawnMarkerRepair(
    file: DecidedRegistryFile, changes: RegistryChanges, revision: number, repair: SpawnMarkerRepair,
  ): void {
    if (this.meta(spawnMarkerJournalKey(repair.launchId))) throw new Error("a retained spawn marker settlement already owns this launch");
    if (changes.order.size) throw new Error("spawn marker settlement cannot reorder registry collections");
    const journal: SpawnMarkerJournal = {
      backup: repair.backup.name, backupRevision: repair.backup.revision, revision: revision - 1, rows: [], meta: [],
    };
    for (const [collection, rows] of changes.rows) {
      for (const key of rows.keys()) {
        const before = this.spawnMarkerRow(collection, key);
        if ((before?.value_json ?? null) !== repair.backup.row(collection, key)) throw new SpawnMarkerBackupChangedError();
        journal.rows.push({ collection, key, before, after: null });
      }
    }
    for (const key of changes.meta) journal.meta.push({ key, before: this.meta(key), after: null });
    this.persistChanges(file, changes, revision);
    for (const row of journal.rows) row.after = this.spawnMarkerRow(row.collection, row.key);
    for (const row of journal.meta) row.after = this.meta(row.key);
    // The registry and its before-images share the SQLite commit and backup.
    // An interrupted writer cannot leave either half visible by itself.
    this.setMeta(spawnMarkerJournalKey(repair.launchId), JSON.stringify(journal));
  }

  restoreSettledSpawnMarkers(launchId: string): "restored" | "missing-journal" | "changed-since-settlement" {
    if (!this.writerHeld) throw new Error("spawn marker restore needs an admitted writer");
    const key = spawnMarkerJournalKey(launchId);
    const raw = this.meta(key);
    if (!raw) return "missing-journal";
    const journal = JSON.parse(raw) as SpawnMarkerJournal;
    if (journal.rows.some(row => !isDeepStrictEqual(this.spawnMarkerRow(row.collection, row.key), row.after))
      || journal.meta.some(row => this.meta(row.key) !== row.after)) return "changed-since-settlement";
    for (const row of journal.rows) {
      if (row.before) this.upsertRow(row.collection, row.key, row.before.value_json, row.before.row_order);
      else this.deleteRow(row.collection, row.key);
    }
    for (const row of journal.meta) {
      if (row.key === "conversationRevision" && row.before && row.after) {
        const before = JSON.parse(row.before) as Record<string, number>;
        const after = JSON.parse(row.after) as Record<string, number>;
        for (const [engine, revision] of Object.entries(after)) if (revision !== before[engine]) after[engine] = revision + 1;
        this.setMeta(row.key, JSON.stringify(after));
      } else if (row.key === "engineRouting" && row.before && row.after) {
        const before = JSON.parse(row.before) as Record<string, { revision: number }>;
        const after = JSON.parse(row.after) as Record<string, { revision: number }>;
        for (const engine of Object.keys(after)) if (after[engine]?.revision !== before[engine]?.revision) after[engine]!.revision += 1;
        this.setMeta(row.key, JSON.stringify(after));
      } else if (row.before === null) this.db.query("DELETE FROM registry_meta WHERE key=?").run(row.key);
      else this.setMeta(row.key, row.before);
    }
    this.db.query("DELETE FROM registry_meta WHERE key=?").run(key);
    const revision = Number(this.meta("revision") ?? 0) + 1;
    this.setMeta("revision", String(revision));
    this.drainEndingChanges();
    this.db.exec("COMMIT");
    this.writerHeld = false;
    this.onDatabaseReopened(this.db);
    this.rememberRevision(revision);
    this.onCreditGuardChange?.();
    return "restored";
  }

  startupFallbackSweep(journal: string | null): StartupFallbackSweep | null {
    if (!this.changesReady) return null;
    const registry = databaseFileIdentity(this.filename);
    return this.db.transaction(() => {
      const previous = this.meta(STARTUP_FALLBACK_WATERMARK);
      let after = 0;
      if (previous && journal) {
        try {
          const saved = JSON.parse(previous) as { journal?: string; archiveId?: number } | null;
          if (saved?.journal === journal && Number.isSafeInteger(saved.archiveId) && saved.archiveId! >= 0) after = saved.archiveId!;
        } catch { /* An unrecognized checkpoint requires a complete sweep. */ }
      }
      const archiveId = this.db.query<{ id: number }, []>("SELECT COALESCE(MAX(id),0) AS id FROM registry_archive").get()!.id;
      const keys = this.db.query<{ row_key: string }, [number, number]>(`
        SELECT c.row_key FROM registry_archive a CROSS JOIN registry_cold c
        WHERE a.id > ? AND a.id <= ? AND a.collection='entries'
          AND c.collection=a.collection AND c.row_key=a.row_key AND c.archive_id=a.id
          AND json_extract(a.value_json,'$.structuredHost.kind') IN ('codex-app-server','claude-broker','copilot-acp','antigravity-acp')
        ORDER BY a.id`,
      ).all(after, archiveId).map(row => row.row_key);
      return { registry, journal, previous, archiveId, keys };
    })();
  }

  finishStartupFallbackSweep(sweep: StartupFallbackSweep): boolean {
    if (!this.writerHeld) throw new Error("startup fallback watermark needs an admitted writer");
    if (!sweep.journal || databaseFileIdentity(this.filename) !== sweep.registry
      || this.meta(STARTUP_FALLBACK_WATERMARK) !== sweep.previous) return false;
    const value = JSON.stringify({ journal: sweep.journal, archiveId: sweep.archiveId });
    if (value === sweep.previous) return true;
    this.setMeta(STARTUP_FALLBACK_WATERMARK, value);
    this.db.exec("COMMIT");
    this.writerHeld = false;
    return true;
  }

  /* 250 rows per pass keeps the write lock short: a 1,000-row pass held it for
     about 160 ms on an idle machine and 0.8 s on a loaded one, and every
     writer waits that long synchronously (#2761). */
  archiveInactive(limit = 250, bounded = false): number {
    if (!this.changesReady) return 0;
    assertStateStartupMutation(path.dirname(this.filename), "agent registry archive");
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 10_000) throw new RangeError("invalid registry archive batch limit");
    const held = this.writerHeld;
    /* Found before the lock is taken and confirmed under it: the search is
       most of a pass, and a pass with nothing to move takes no lock at all. */
    const preselected = bounded ? boundedArchiveCandidates(this.db, limit) : held ? undefined : archiveCandidates(this.db,limit);
    if (preselected && !preselected.length) return 0;
    this.writerHeld = false;
    if (!held) beginRegistryTransaction(this.db, true);
    try {
      const moved = archiveInactiveRegistryRows(this.db,limit,preselected);
      if (moved) {
        this.drainEndingChanges();
        this.setMeta("revision",String(Number(this.meta("revision") ?? 0)+1));
        this.db.run("DELETE FROM registry_changes WHERE seq <= (SELECT MAX(seq)-100000 FROM registry_changes)");
        this.db.run("DELETE FROM registry_grant_changes WHERE seq <= (SELECT MAX(seq)-100000 FROM registry_grant_changes)");
      }
      this.db.exec("COMMIT");
      if (moved) {
        if (!bounded) this.refreshColdKeys();
        this.readOnlyCache = null;
        this.readOnlyHotFile = null;
        this.readerViews.clear();
      }
      return moved;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* closed */ }
      throw error;
    }
  }

  prepareArchiveRetirement(): RetirementObservation | undefined {
    if (!this.changesReady) return;
    const approval = retirementApproval(this.db);
    if (approval) return observeSupersededArchive(this.db,approval);
  }

  archiveRetirementDue(generation: string, now: number) {
    return retirementDue(this.db,generation,now);
  }

  retireSupersededArchive(observation?: RetirementObservation, now = Date.now(), batchIndex = 0,
    generation = observation?.generation, work?: { observed: number; due: number }): number {
    assertStateStartupMutation(path.dirname(this.filename), "agent registry archive retirement");
    const held = this.writerHeld;
    if (!held) this.db.exec("BEGIN IMMEDIATE");
    try {
      const approval = retirementApproval(this.db);
      if (!this.changesReady || !approval || (generation && approval.generation !== generation) || batchIndex >= RETIREMENT_CYCLE_BATCHES) {
        this.writerHeld = false;
        this.db.exec("ROLLBACK");
        return 0;
      }
      this.writerHeld = false;
      const retired = retireSupersededArchiveBatch(this.db,approval,now,observation,work);
      this.db.exec("COMMIT");
      return retired;
    } catch (error) {
      this.writerHeld = false;
      try { this.db.exec("ROLLBACK"); } catch { /* retain original failure */ }
      throw error;
    }
  }

  /** Project only grant lists for newly seen immutable versions. Refreshing
      their attestors then reuses these small claims without rereading every
      archived payload. Retired versions leave the store's projection cache. */
  private rememberColdProjections(headers: readonly Pick<ColdHeader, "collection" | "archive_id" | "deferred">[]): void {
    performanceSpans.sync("registry.claims", () => finishSteps(this.rememberColdProjectionSteps(headers)), headers.length);
  }

  private *rememberColdProjectionSteps(headers: readonly Pick<ColdHeader, "collection" | "archive_id" | "deferred">[]): Generator<void, void> {
    const identity = databaseFileIdentity(this.filename);
    if (this.coldRowProjectionIdentity !== identity) this.coldRowProjections.clear();
    this.coldRowProjectionIdentity = identity;
    const active = new Set<number>();
    for (const header of headers) {
      if (READER_GRANT_COLLECTIONS.has(header.collection) || header.collection === "heldDeliveries") {
        active.add(header.archive_id);
        if (header.deferred) this.coldRowProjections.set(header.archive_id, header.deferred);
      }
      yield;
    }
    for (const id of this.coldRowProjections.keys()) {
      if (!active.has(id)) this.coldRowProjections.delete(id);
      yield;
    }
    for (const id of this.coldGrantDecisions.keys()) {
      if (!active.has(id)) this.forgetColdGrant(id);
      yield;
    }
    const missing: number[] = [];
    for (const id of active) {
      if (!this.coldRowProjections.has(id)) missing.push(id);
      yield;
    }
    yield* this.projectColdClaimsSteps(missing);
  }

  /** The projection pass for a mapping brought up to date from the journal:
      versions that left the mapping are forgotten and the ones that entered
      it are projected, as the complete pass does over every header. */
  private *rememberColdProjectionDeltaSteps(added: readonly ColdHeader[], retired: readonly number[]): Generator<void, void> {
    for (const id of retired) {
      this.coldRowProjections.delete(id);
      // Each deferred id belongs to just one row. Retiring it already
      // replaces that collection. Attestor changes invalidate their dependents
      // separately below, including in otherwise unchanged collections.
      this.forgetColdGrant(id, id > 0);
      yield;
    }
    const missing: number[] = [];
    for (const header of added) {
      if (header.deferred) this.coldRowProjections.set(header.archive_id, header.deferred);
      else if ((READER_GRANT_COLLECTIONS.has(header.collection) || header.collection === "heldDeliveries")
        && !this.coldRowProjections.has(header.archive_id)) missing.push(header.archive_id);
      yield;
    }
    yield* this.projectColdClaimsSteps(missing);
  }

  private *projectColdClaimsSteps(missing: readonly number[]): Generator<void, void> {
    for (let offset = 0; offset < missing.length; offset += 64) {
      yield;
      const ids = missing.slice(offset,offset+64);
      const claims = this.db.query<{ id: number; claims: string; operation_id: string | null; row_key: string; admission: string | null }, number[]>(`SELECT id,row_key,
        CASE WHEN collection='receipts' THEN ${receiptAdmissionSql} END AS admission,
        json_object('launchProfile',json_object('mcpServers',json_extract(value_json,'$.launchProfile.mcpServers')),
          'generations',(SELECT json_group_array(json_object('launchProfile',json_object('mcpServers',json_extract(g.value,'$.launchProfile.mcpServers'))))
            FROM json_each(registry_archive.value_json,'$.generations') g)) AS claims,
        CASE WHEN json_type(value_json,'$.requestDigest')='text' AND json_extract(value_json,'$.requestDigest')!=''
          THEN CASE WHEN COALESCE(json_extract(value_json,'$.command.operationId'),'') IN ('',0)
            THEN json_extract(value_json,'$.id') ELSE json_extract(value_json,'$.command.operationId') END END AS operation_id
        FROM registry_archive WHERE id IN (${ids.map(() => "?").join(",")})`).all(...ids);
      // Many rows in one page carry identical projected JSON. Share its
      // decoding, while evaluating each row and recording its own operation.
      const decodedClaims = new Map<string, unknown>();
      for (const row of claims) {
        let decoded = decodedClaims.get(row.claims);
        if (decoded === undefined) {
          decoded = parseSqliteJson(row.claims, this.db);
          decodedClaims.set(row.claims, decoded);
        }
        this.coldRowProjections.set(row.id,{ claimsGrant: rowClaimsBeyondBaselineGrant(decoded), operationId: row.operation_id, admission: this.receiptAdmission(row.row_key, row.admission) });
        yield;
      }
    }
  }

  private forgetColdGrant(id: number, invalidate = true): void {
    const previous = this.coldGrantDecisions.get(id);
    if (!previous) return;
    if (invalidate) this.coldGrantForgets += 1;
    for (const dependency of previous.dependencies) {
      const targets = this.coldGrantTargets.get(dependency)!;
      targets.delete(id);
      if (!targets.size) this.coldGrantTargets.delete(dependency);
    }
    this.coldGrantDecisions.delete(id);
  }

  /** A new owner can contradict an identity lookup that previously found no
      such row. Read only its identity projection to invalidate those selectors.
      Lost journals invalidate everything, including consecutive empty trims. */
  private *refreshColdGrantDecisionSteps(stamp: string): Generator<void, number> {
    const changeId = this.changeId();
    const previous = this.coldGrantCursor;
    if (!previous || previous.stamp === stamp) return changeId;
    const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
    if (changeId < previous.changeId || first > previous.changeId + 1 || first === 0) {
      this.coldGrantDecisions.clear();
      this.coldGrantTargets.clear();
      this.coldGrantForgets += 1;
      return changeId;
    }
    const changes = this.stepStatement<{ collection: RowCollection; row_key: string }, [number]>(
      "SELECT collection,row_key FROM registry_changes WHERE seq>? ORDER BY seq").iterate(previous.changeId);
    const invalidate = function* (store: SqliteAgentRegistryStore, dependency: string): Generator<void> {
      for (const id of store.coldGrantTargets.get(dependency) ?? []) {
        store.forgetColdGrant(id);
        yield;
      }
    };
    try {
      for (;;) {
        const next = changes.next();
        if (next.done) break;
        yield;
        const { collection,row_key: key } = next.value;
        yield* invalidate(this,authorityDependency("row",grantDecisionKey(collection,key)));
        if (collection === "conversations") {
          const identities = this.stepStatement<{ entry_key: string; artifact_path: string | null }, [string]>(
            `SELECT json_extract(r.value_json,'$.engine')||':'||json_extract(g.value,'$.id') AS entry_key,
              json_extract(g.value,'$.path') AS artifact_path FROM ${this.recordsSource} r,json_each(r.value_json,'$.generations') g
              WHERE r.collection='conversations' AND r.row_key=?`).iterate(key);
          try {
            for (;;) {
              const identity = identities.next();
              if (identity.done) break;
              yield* invalidate(this,authorityDependency("entry",identity.value.entry_key));
              if (identity.value.artifact_path) yield* invalidate(this,authorityDependency("path",identity.value.artifact_path));
              yield;
            }
          } finally { identities.return?.(); }
        } else if (collection === "lineageEdges") {
          const edge = this.db.query<{ launch_id: string | null }, [string]>(
            `SELECT json_extract(value_json,'$.evidence.launchId') AS launch_id FROM ${this.recordsSource} WHERE collection='lineageEdges' AND row_key=?`).get(key);
          if (edge?.launch_id) yield* invalidate(this,authorityDependency("launch",edge.launch_id));
        }
      }
    } finally { changes.return?.(); }
    return changeId;
  }

  // Keep these factories as methods. The production minifier inlines local
  // functions into rememberReadOnly, making their closures retain its scope.
  private constantReader<T>(value: T): () => T {
    return () => value;
  }

  /** One function per row key, shared by every view that holds the key. It
      reads through the collection it is called on, so it captures no view. */
  private mergedRowGetter(key: string): () => unknown {
    return function (this: object) { return readMergedRow(this,key); };
  }

  /** Give every key of a key list its accessor and close the object. The
      functions of the earlier list are taken over, so a list that differs by a
      few keys makes a few functions. */
  private completeMergedShape(shape: MergedKeyShape): Record<string, unknown> {
    if (shape.getters) return shape.target;
    const getters = new Map<string, () => unknown>();
    for (const key of shape.keys) {
      const get = shape.inherited?.get(key) ?? this.mergedRowGetter(key);
      getters.set(key,get);
      Object.defineProperty(shape.target,key,{ enumerable: true,configurable: false,get });
    }
    Object.preventExtensions(shape.target);
    shape.getters = getters;
    shape.inherited = null;
    return shape.target;
  }

  /** A view's merged collection costs one proxy when its keys are the ones
      the last build of that collection was made with, by this store or by
      another reader of the same registry. A new key list costs the list
      itself; its object gets an accessor per key only when a caller first
      asks for keys or descriptors. Making an accessor, a function and a scope
      per row for every refresh filled the serving heap with millions of them. */
  private mergedArchiveReader(
    collection: RowCollection, archived: ArchivedRows, order: readonly string[], rows: Record<string, unknown>,
    owners?: OwnerView,
  ): MergedArchiveReader {
    let merged: Record<string, unknown> | undefined;
    const reader = (() => {
      if (!merged) finishSteps(reader.primeSteps());
      return merged!;
    }) as MergedArchiveReader;
    const shapes = this.mergedShapes;
    const completeShape = (shape: MergedKeyShape) => this.completeMergedShape(shape);
    reader.primeSteps = function* (): Generator<void> {
      if (merged) return;
      let made = shapes.get(collection);
      const hot = new Set<string>();
      for (const key in rows) { if (Object.hasOwn(rows,key)) hot.add(key); yield; }
      const source: MergedKeySource = {
        order: new WeakRef(order),ids: new WeakRef(archived.ids),
        synthetic: archived.synthetic ? new WeakRef(archived.synthetic) : null,hot,
      };
      const followed = made?.source ? yield* followingKeys(made.source,order,archived,hot) : null;
      let keys: string[] = [];
      let same = followed?.length === 0;
      if (followed) { if (!same) keys = [...made!.keys,...followed]; }
      else {
        for (let index = 0; index < order.length; index++) {
          const key = order[index]!;
          if (archivedHas(archived,key) || hot.has(key)) keys.push(key);
          if (index % 64 === 63) yield;
        }
        same = made?.keys.length === keys.length;
        for (let index = 0; same && index < keys.length; index++) {
          if (made!.keys[index] !== keys[index]) same = false;
          if (index % 64 === 63) yield;
        }
      }
      if (!same || !made) {
        /* Only the functions of a complete list are carried: an earlier list
           that never got its accessors passes on the ones it took over, so no
           list keeps the list before it. */
        made = { keys,target: {},getters: null,inherited: made ? made.getters ?? made.inherited : null };
        shapes.set(collection,made);
      }
      made.source = source;
      const shape = made;
      const held = shape.keys as string[];
      const complete = () => completeShape(shape);
      /* A keyed read must stay keyed even when the collection has thousands
         of archived rows. Enumerate only when the caller explicitly requests
         keys or descriptors; until then the target has no own property, which
         the get and has invariants allow while it stays extensible. */
      const view: Record<string, unknown> = new Proxy(shape.target, {
        get: (target, property, receiver) => {
          if (typeof property !== "string") return Reflect.get(target,property,receiver);
          const archivedRow = archived.read(property,view);
          if (archivedRow !== NOT_ARCHIVED) return archivedRow;
          return Object.hasOwn(rows,property) ? rows[property] : Reflect.get(target,property,receiver);
        },
        has: (target, property) => (typeof property === "string" && (archivedHas(archived,property) || Object.hasOwn(rows,property))) || Reflect.has(target,property),
        ownKeys: () => { complete(); return held; },
        getOwnPropertyDescriptor: (_target, property) => typeof property === "string"
          ? Reflect.getOwnPropertyDescriptor(complete(),property) : undefined,
        isExtensible: () => Object.isExtensible(complete()),
        preventExtensions: () => !Object.isExtensible(complete()),
        set: () => false,
        defineProperty: () => false,
        deleteProperty: () => false,
      });
      mergedRows.set(view,{ archived,rows,keys: held });
      if (owners) ownerViews.set(view,owners);
      merged = view;
    };
    return reader;
  }

  private fileIdentityRead: { identity: string | null } | null = null;
  /** Counts the times this store's connection moved to another file. A read
      that starts on one count and ends on another ran its statement against
      the file that replaced the one its view was built from. */
  private databaseReopens = 0;

  /** The database file's identity, read from the filesystem once for each
      synchronous run. Every access to an archived row checks that its view's
      file is still the current one; a traversal of a collection with 20,000
      archived rows made 20,000 stat calls for one answer. The answer is kept
      until the run yields, and dropped at once when this store reopens. */
  private fileIdentityThisTurn(): string | null {
    if (this.fileIdentityRead) return this.fileIdentityRead.identity;
    const read = this.fileIdentityRead = { identity: databaseFileIdentity(this.filename) };
    queueMicrotask(() => { if (this.fileIdentityRead === read) this.fileIdentityRead = null; });
    return read.identity;
  }

  /** The reader of one collection's archived rows survives many refreshes.
      It captures only the immutable versions, the pinned grant lists and the
      owners synthesized from archived deliveries; retaining a whole snapshot
      here links the next view to every older view that shares it. Operation
      owners normalize against the deliveries of the view they are read
      through. One reader serves every row: a function, a scope and a
      descriptor per archived row, made again for every collection an archive
      pass touched and for every prepared reader, was most of the serving heap. */
  private archivedRows(
    collection: RowCollection, ids: VersionIndex, pinned: ReadonlyMap<number, (string[] | undefined)[]>,
    synthetic: ReadonlyMap<string, string> | null, identity: string | null, builtStamp: string, cut: DeliveryCut,
  ): ArchivedRows {
    const owners = collection === "deliveryOperationOwners";
    // Repeated access through a detached snapshot can read the same receipt
    // several times. Reuse only the last answer while it is still alive.
    let last: { id: number; row: WeakRef<object> } | undefined;
    return {
      ids, cut,
      synthetic,
      read: (key, view) => {
        const deliveryId = synthetic?.get(key);
        if (deliveryId !== undefined) return this.readSyntheticOwner(key, deliveryId, ownerViewOf(view));
        const id = ids.get(key);
        if (id === undefined) return NOT_ARCHIVED;
        if (id < 0 && last?.id === id && identity === this.fileIdentityThisTurn()) {
          const row = last.row.deref();
          if (row) return row;
        }
        const row = this.readArchivedVersion(collection, key, id, identity, builtStamp, cut, pinned.get(id), owners ? ownerViewOf(view) : undefined);
        // WeakRef creation pins its target for the rest of the current
        // job. A synchronous history walk must not pin every receipt.
        if (id < 0 && collection === "receipts" && row && typeof row === "object" && !last?.row.deref()) {
          last = { id, row: new WeakRef(row) };
        }
        return row;
      },
    };
  }

  private readArchivedVersion(
    collection: RowCollection, key: string, id: number, identity: string | null,
    builtStamp: string, cut: DeliveryCut, pinnedGrants: (string[] | undefined)[] | undefined, view?: OwnerView,
  ): unknown {
    const stamp = view?.stamp ?? builtStamp;
    const deliveries = view?.deliveries;
    // The immutable version id pins payload truth for an already-held view.
    if (!this.snapshotReadDatabase && this.fileIdentityThisTurn() !== identity) {
      throw new DatabaseReplacedError("registry view was replaced; request a fresh snapshot");
    }
    const cacheKey = `${id}:${grantDecisionKey(collection, key)}`;
    // Keep only the delivery version, never a reference to an older view.
    const kept = id > 0 ? this.coldStable.rows.get(cacheKey) : undefined;
    if (kept && kept.row !== undefined && kept.identity === identity
      && (kept.owner ? view && kept.owner.operationId === key
        && ownerDeliveryVersion(view, kept.owner.deliveryId) === kept.owner.version : !view)
      && (kept.pinned === pinnedGrants
        || kept.pinned?.length === pinnedGrants?.length && kept.pinned?.every((list, index) => {
          const other = pinnedGrants![index];
          return list === other || list?.length === other?.length && list?.every((server, at) => server === other![at]);
        }))) {
      this.coldStable.rows.delete(cacheKey); this.coldStable.rows.set(cacheKey,kept);
      return kept.row;
    }
    const cached = id > 0 ? this.coldReaderRows.get(cacheKey) : undefined;
    if (cached?.stamp === stamp && cached.key === key && cached.row !== undefined) {
      this.coldReaderRows.delete(cacheKey); this.coldReaderRows.set(cacheKey,cached);
      return cached.row;
    }
    /* The identity above may be the answer kept for this synchronous run.
       The connection makes its own check on every statement and moves to a
       file that took the name since; the row it then returns, or fails to
       find, belongs to that other database. */
    const reopens = this.databaseReopens;
    const db = this.snapshotReadDatabase ?? this.db;
    const raw = id < 0
      ? db.query<{ value_json: string }, [string, string, number]>(deliveryVersionSql).get(collection, key, cut.changeId)
      : db.query<{ value_json: string }, [number]>("SELECT value_json FROM registry_archive WHERE id=?").get(id);
    if (!this.snapshotReadDatabase && reopens !== this.databaseReopens) {
      throw new DatabaseReplacedError("registry view was replaced; request a fresh snapshot");
    }
    if (!raw?.value_json) throw new DatabaseReplacedError("registry archive version was retired; request a fresh snapshot");
    this.onRowPayloadRead?.(collection,1);
    this.onRowPayloadParse?.(collection,1);
    const value = parseSqliteJson(raw.value_json, this.db) as { deliveryId?: string };
    const delivery = collection === "deliveryOperationOwners" && value.deliveryId ? deliveries!.read()[value.deliveryId] : undefined;
    // A completed structured launch can inherit materialization from the
    // conversation at this cut. Carry only the alias chain it reaches.
    const context: Record<string, unknown> = {};
    if (id < 0 && cut.conversations && cut.aliases) {
      const receipt = value as unknown as RegistryFile["receipts"][string];
      if (receipt.state === "completed" && receipt.artifactLifecycle !== "materialized" && receipt.artifactPath) {
        const aliases: Record<string, string> = {};
        let current = receipt.conversationId;
        while (cut.aliases[current] && !Object.hasOwn(aliases, current)) {
          aliases[current] = cut.aliases[current]!;
          current = cut.aliases[current]!;
        }
        context.conversationAliases = aliases;
        if (cut.conversations[current]) context.conversations = { [current]: cut.conversations[current] };
      }
    }
    const normalized = this.normalizePartial({ version: 2,entries: {},receipts: {}, ...context, [collection]: { [key]: value },
      ...(delivery ? { heldDeliveries: { [delivery.id]: delivery } } : {}) });
    let row = (normalized[collection] as Record<string, unknown>)[key];
    // The fallback below searches all deliveries and cannot use this key.
    let owner: OwnerDependency | undefined;
    if (view && typeof value.deliveryId === "string" && value.deliveryId && row) {
      const state = (row as RegistryFile["deliveryOperationOwners"][string]).terminalState;
      if (state === "delivered" || state === "failed") {
        const version = ownerDeliveryVersion(view, value.deliveryId);
        if (version !== undefined) owner = { operationId: key, deliveryId: value.deliveryId, version };
      }
    }
    if (row === undefined && collection === "deliveryOperationOwners" && deliveries) {
      // The complete loader also synthesizes an owner from its delivery
      // when an archived legacy owner is malformed. Keep that behavior for
      // a lazy archived read, using the delivery set pinned by this view.
      const held = deliveries.read();
      const match = registryRowKeys(held).find(id => held[id]?.command.operationId === key);
      const matching = match && held[match];
      if (matching) row = this.normalizePartial({ version: 2,entries: {},receipts: {},
        heldDeliveries: { [matching.id]: matching },
      }).deliveryOperationOwners[key];
    }
    if (pinnedGrants) {
      const candidate = row as GrantProfileRow;
      const profiles = collection === "conversations" ? (candidate.generations ?? []).map(generation => generation.launchProfile) : [candidate.launchProfile];
      for (const [index,profile] of profiles.entries()) {
        const list = pinnedGrants[index];
        if (profile && list) profile.mcpServers = [...list];
      }
    }
    row = deepFreeze(row);
    if (id < 0) return row;
    const weak = this.deferSettled && deliveryCollection(collection);
    if (!view || owner) {
      const cache = this.coldStable;
      const bytes = raw.value_json.length * 2; // Same UTF-16 charge as the cache metric.
      if (bytes > cache.limit) return row;
      const previous = cache.rows.get(cacheKey);
      if (previous) { cache.bytes -= previous.bytes; cache.rows.delete(cacheKey); }
      while (cache.bytes + bytes > cache.limit && cache.rows.size) {
        const [oldest, evicted] = cache.rows.entries().next().value!;
        cache.rows.delete(oldest);
        cache.bytes -= evicted.bytes;
      }
      const entry = { identity, pinned: pinnedGrants, owner, row, bytes };
      if (weak) weakenRow(entry);
      cache.rows.set(cacheKey, entry);
      cache.bytes += bytes;
      return row;
    }
    this.coldReaderRows.delete(cacheKey);
    const entry = { key,stamp,row };
    if (weak) weakenRow(entry);
    this.coldReaderRows.set(cacheKey,entry);
    while (this.coldReaderRows.size > 128) this.coldReaderRows.delete(this.coldReaderRows.keys().next().value!);
    return row;
  }

  private readSyntheticOwner(operationId: string, deliveryId: string, view: OwnerView): unknown {
    const delivery = view.deliveries.read()[deliveryId];
    return deepFreeze(this.normalizePartial({ version: 2, entries: {}, receipts: {},
      heldDeliveries: delivery ? { [deliveryId]: delivery } : {},
    }).deliveryOperationOwners[operationId]);
  }

  /** The owners synthesized for archived deliveries whose operation has no
      stored owner, in archive order and keyed to the first delivery of each.
      The store is asked for the owners of a page of deliveries by key; reading
      every stored owner's key to answer it walked 78,000 rows. */
  private *syntheticOwnerSteps(deliveries: readonly ColdHeader[]): Generator<void, Map<string, string>> {
    const candidates = new Map<string, string>();
    for (const header of deliveries) {
      const operationId = this.coldRowProjections.get(header.archive_id)?.operationId;
      if (operationId && !candidates.has(operationId)) candidates.set(operationId,header.row_key);
      yield;
    }
    const operations = [...candidates.keys()];
    const owned = this.db.query<{ row_key: string }, [string]>(`SELECT r.row_key FROM json_each(?) j CROSS JOIN registry_rows r
      WHERE r.collection='deliveryOperationOwners' AND r.row_key=j.value`);
    for (let offset = 0; offset < operations.length; offset += 256) {
      for (const row of owned.all(JSON.stringify(operations.slice(offset,offset + 256)))) candidates.delete(row.row_key);
      yield;
    }
    return candidates;
  }

  /** The synthesized owners after a replayed journal, asked about the reached
      operations alone. The same map comes back when none of them changed, and
      null when one entered or moved: only the archive order places it. */
  private *replaySyntheticOwnersSteps(
    previous: Map<string, string>, reached: ReadonlySet<string>, archivedDeliveries: VersionIndex | undefined,
  ): Generator<void, Map<string, string> | null> {
    const stored = this.db.query<{ present: number }, [string]>(
      "SELECT 1 AS present FROM registry_rows WHERE collection='deliveryOperationOwners' AND row_key=?");
    const named = this.db.query<{ row_key: string }, [string]>(
      "SELECT row_key FROM registry_rows WHERE collection='heldDeliveries' AND json_extract(value_json,'$.command.operationId')=?");
    const withdrawn = new Set<string>();
    for (const operationId of reached) {
      yield;
      const owned = stored.get(operationId) !== null;
      const matches = owned ? [] : named.all(operationId);
      // The header has already validated the legacy operation fallback,
      // including its digest. Probe that one delivery key on replay too.
      if (!owned && archivedDeliveries?.has(operationId) && !matches.some(row => row.row_key === operationId)) {
        matches.push({ row_key: operationId });
      }
      const candidates = matches.filter(({ row_key: key }) => {
        const id = archivedDeliveries?.get(key);
        return id !== undefined && this.coldRowProjections.get(id)?.operationId === operationId;
      });
      const held = previous.get(operationId);
      if (candidates.length > 1 || candidates.length === 1 && candidates[0]!.row_key !== held) return null;
      if (!candidates.length && held !== undefined) withdrawn.add(operationId);
    }
    if (!withdrawn.size) return previous;
    const kept = new Map(previous);
    for (const operationId of withdrawn) kept.delete(operationId);
    return kept;
  }

  /** Every snapshot the shared cache holds is the frozen reader view of it.
      `complete` says the file is a complete load through the parse cache. */
  private rememberReadOnly(
    snapshot: StampedSnapshot,
    complete: boolean,
    tracked = false,
    journal: ReplayedJournal = { archiveUnchanged: false },
  ): StampedSnapshot {
    return finishSteps(this.rememberReadOnlySteps(snapshot, complete, tracked, journal));
  }

  private *rememberReadOnlySteps(
    snapshot: StampedSnapshot,
    complete: boolean,
    tracked = false,
    journal: ReplayedJournal = { archiveUnchanged: false },
  ): Generator<void, StampedSnapshot> {
    /* A whole load that recorded no dependencies leaves none to trust, and no
       journal position the kept orders could be replayed from. */
    if (complete && !tracked) this.resetHotGrants();
    if (complete) this.collectionOrders.clear();
    const identity = databaseFileIdentity(this.filename);
    /* The snapshot's validated store stamp covers unjournalled peer changes
       too. A journal-proven unchanged archive keeps its old signature. */
    const prior = this.coldViewCache;
    const signature = prior && journal.archiveUnchanged ? prior.signature
      : this.changesReady ? snapshot.stamp : "";
    const cache = prior?.signature === signature ? prior : null;
    let headers: readonly ColdHeader[] = [];
    let grouped = cache?.grouped;
    let coldIds = cache?.coldIds;
    /* The operations whose synthesized owner this journal can add, move or
       withdraw: those whose stored owner it names, and those of the archived
       deliveries that entered or left the mapping. */
    let reachedOperations = cache && journal.ownerKeys ? new Set(journal.ownerKeys) : null;
    /* A replayed journal names the archived rows that changed. The kept
       mapping of every other collection stands as it is, and a changed
       collection is rebuilt from its kept headers and the named rows; reading
       the complete mapping again walked every archived row for one of them. */
    const delta = !cache && prior && journal.coldDelta && this.coldRowProjectionIdentity === identity ? journal.coldDelta : null;
    if (delta && prior) {
      grouped = new Map(prior.grouped);
      coldIds = new Map(prior.coldIds);
      const added = new Map<RowCollection, ColdHeader[]>();
      for (const header of delta.added) {
        const rows = added.get(header.collection) ?? [];
        rows.push(header);
        added.set(header.collection,rows);
        this.rowCache.get(header.collection)?.delete(header.row_key);
        this.localRows.delete(grantDecisionKey(header.collection,header.row_key));
        yield;
      }
      const retired: number[] = [];
      const touched = new Set<RowCollection>([...delta.removed.keys(),...added.keys()]);
      for (const collection of touched) {
        const removed = delta.removed.get(collection);
        const entered = (added.get(collection) ?? []).sort((a, b) => a.row_order - b.row_order);
        const previousIds = prior.coldIds.get(collection);
        const previousGroup = prior.grouped.get(collection) ?? [];
        const suffixSize = previousIds instanceof AppendedVersions ? previousIds.suffix.size : 0;
        if (previousIds && !removed?.size && entered.length && suffixSize + entered.length <= 512
          && entered[0]!.row_order >= previousGroup.at(-1)!.row_order) {
          grouped.set(collection, previousGroup.concat(entered));
          coldIds.set(collection, new AppendedVersions(previousIds, entered));
          yield;
          continue;
        }
        for (const key of removed ?? []) retired.push(previousIds!.get(key)!);
        const group: ColdHeader[] = [];
        const ids = new Map<string, number>();
        let next = 0;
        const hold = (header: ColdHeader) => {
          group.push(header);
          ids.set(header.row_key,header.archive_id);
        };
        // Each yield allocates an iterator result. Batch the in-memory
        // header work while keeping the replay interruptible.
        let visited = 0;
        for (const header of previousGroup) {
          if (++visited % 64 === 0) yield;
          if (removed?.has(header.row_key)) continue;
          while (next < entered.length && entered[next]!.row_order < header.row_order) {
            hold(entered[next++]!);
            if (next % 64 === 0) yield;
          }
          hold(header);
        }
        while (next < entered.length) {
          hold(entered[next++]!);
          if (next % 64 === 0) yield;
        }
        if (group.length) {
          grouped.set(collection,group);
          coldIds.set(collection,ids);
        } else {
          grouped.delete(collection);
          coldIds.delete(collection);
        }
      }
      yield;
      if (journal.ownerKeys) reachedOperations = new Set(journal.ownerKeys);
      const reachOperation = (id: number) => {
        const operationId = this.coldRowProjections.get(id)?.operationId;
        if (operationId) reachedOperations?.add(operationId);
      };
      for (const id of retired) { reachOperation(id); yield; }
      yield* this.rememberColdProjectionDeltaSteps(delta.added,retired);
      for (const header of delta.added) { reachOperation(header.archive_id); yield; }
      for (const results of this.coldRowProjectionResults.values()) {
        for (const id of retired) results.delete(id);
        yield;
      }
    } else if (!cache && this.changesReady) {
      const readHeaders = yield* headerRowSteps(this.stepStatement<ColdHeader, []>(
        "SELECT c.collection,c.row_key,c.archive_id,a.row_order FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id").iterate());
      for (const header of snapshot.deferred ?? []) { readHeaders.push(header); yield; }
      headers = yield* orderedHeaderSteps(readHeaders, (a, b) => a.row_order - b.row_order);
    }
    yield;
    if (!cache && !delta) yield* this.rememberColdProjectionSteps(headers);
    const coldGrantChangeId = yield* this.refreshColdGrantDecisionSteps(snapshot.stamp);
    yield;
    /* The archive's mapping changes rarely and commits often: what is derived
       from the mapping alone is kept with it, so a refresh after another
       writer's commit walks only the collections whose hot rows changed. */
    if (!grouped) {
      grouped = new Map();
      for (const header of headers) {
        yield;
        const group = grouped.get(header.collection);
        if (group) group.push(header);
        else grouped.set(header.collection,[header]);
      }
    }
    const syntheticOwners = (prior && reachedOperations
      ? yield* this.replaySyntheticOwnersSteps(prior.syntheticOwners,reachedOperations,coldIds?.get("heldDeliveries")) : null)
      ?? (yield* this.syntheticOwnerSteps(grouped.get("heldDeliveries") ?? []));
    // The groups already own every header. Counting them avoids a second
    // flat array of the entire archive on each mapping change.
    let headerCount = 0;
    for (const group of grouped.values()) headerCount += group.length;
    if (headerCount) this.grantDecisions = null;
    if (!coldIds) {
      const initial = new Map<RowCollection, Map<string, number>>();
      coldIds = initial;
      const currentIds = new Set<number>();
      for (const header of headers) {
        yield;
        let ids = initial.get(header.collection);
        if (!ids) initial.set(header.collection,ids = new Map());
        ids.set(header.row_key,header.archive_id);
        currentIds.add(header.archive_id);
        this.rowCache.get(header.collection)?.delete(header.row_key);
        this.localRows.delete(grantDecisionKey(header.collection,header.row_key));
      }
      for (const results of this.coldRowProjectionResults.values()) {
        for (const id of results.keys()) {
          if (!currentIds.has(id)) results.delete(id);
          yield;
        }
      }
    }
    const hot = { ...snapshot.file };
    const ownersAlreadyFiltered = prior?.syntheticOwners === syntheticOwners
      && prior.hotSources.get("deliveryOperationOwners") === hot.deliveryOperationOwners;
    if (syntheticOwners.size && !ownersAlreadyFiltered) {
      hot.deliveryOperationOwners = { ...hot.deliveryOperationOwners };
      for (const key of syntheticOwners.keys()) {
        delete hot.deliveryOperationOwners[key];
        yield;
      }
    }
    for (const [collection,keys] of coldIds) {
      // The previous generation filtered this frozen collection against these keys.
      if (prior && prior.hotSources.get(collection) === hot[collection] && prior.coldIds.get(collection) === keys) continue;
      const rows: Record<string, unknown> = {};
      for (const key in hot[collection]) {
        if (Object.hasOwn(hot[collection],key) && !keys.has(key)) rows[key] = hot[collection][key];
        yield;
      }
      (hot as unknown as Record<string, unknown>)[collection] = rows;
      yield;
    }
    this.readOnlyHotFile = yield* this.readerViews.viewSteps(hot, journal.ordered);
    const file = { ...this.readOnlyHotFile };
    /* Per collection built here, the grant lists pinned on its archived
       versions that claim more than the baseline. */
    const collections = new Map<RowCollection, Map<number, (string[] | undefined)[]>>();
    // Bound after all collection descriptors are installed. The narrow cell
    // permits lazy delivery assembly without retaining this view's root.
    const deliveries = { read: this.constantReader(file.heldDeliveries) };
    const ownerView: OwnerView = { deliveries,stamp: snapshot.stamp };
    /* Normalization also synthesizes owners for hot legacy deliveries;
       neither these nor cold synthetic owners have a stored order yet. */
    const stored = this.collectionOrders, placed = this.placedOwnerOrders;
    const mergedOrder = function* (collection: RowCollection, order: readonly string[]): Generator<void, readonly string[]> {
      if (collection !== "deliveryOperationOwners") return order;
      const { orders } = stored.get(collection)!;
      const unplaced = new Set<string>();
      for (const key in file[collection]) {
        if (!orders.has(key)) unplaced.add(key);
        yield;
      }
      for (const key of syntheticOwners.keys()) {
        if (!orders.has(key)) unplaced.add(key);
        yield;
      }
      if (!unplaced.size) return order;
      /* The same list while nothing in it changed, so the next build can tell. */
      const kept = placed.get(order);
      if (kept && kept.length === order.length + unplaced.size) {
        let index = order.length;
        let same = true;
        for (const key of unplaced) { if (kept[index++] !== key) { same = false; break; } yield; }
        if (same) return kept;
      }
      // An unarchived terminal delivery used to take its place among the
      // open deliveries here. Their implicit owners still share that order.
      if (syntheticOwners.size && unplaced.size > syntheticOwners.size) {
        const positions = stored.get("heldDeliveries")?.orders;
        if (positions) {
          const position = (key: string) => positions.get(syntheticOwners.get(key)
            ?? file.deliveryOperationOwners[key]?.deliveryId ?? "") ?? Infinity;
          const sorted = [...unplaced].sort((a, b) => position(a) - position(b));
          const merged = [...order,...sorted];
          placed.set(order,merged);
          return merged;
        }
      }
      const merged = [...order,...unplaced];
      placed.set(order,merged);
      return merged;
    };
    /* A collection is reused only when every input to its getters is the
       same: its cold versions, its hot rows (frozen view rows are shared while
       unchanged), its pinned grant decisions, and for operation owners the
       deliveries they normalize against and the owners synthesized from them. */
    const hotRows = function* (collection: RowCollection): Generator<void, Map<string, unknown>> {
      const source = file[collection] as Record<string, unknown>;
      const kept = prior?.collections.get(collection);
      if (kept && prior?.hotSources.get(collection) === source) return kept.hot;
      const rows = new Map<string, unknown>();
      for (const key in source) {
        if (Object.hasOwn(source,key)) rows.set(key,source[key]);
        yield;
      }
      return rows;
    };
    const sameRows = function* (left: Map<string, unknown> | undefined, right: Map<string, unknown>): Generator<void, boolean> {
      if (left === right) return true;
      if (!left || left.size !== right.size) return false;
      /* In the same order too: a row deleted and added again with the same
         content is the same frozen row at a new place. */
      const keys = left.keys();
      for (const [key,row] of right) {
        if (keys.next().value !== key || left.get(key) !== row) return false;
        yield;
      }
      return true;
    };
    /* The hot rows alone do not place a hot row among the archived ones, so a
       built collection is reused only under the stored order it was built with. */
    const sameOrder = function* (left: readonly string[] | undefined, right: readonly string[]): Generator<void, boolean> {
      if (left === right) return true;
      if (!left || left.length !== right.length) return false;
      for (let index = 0; index < right.length; index++) {
        if (left[index] !== right[index]) return false;
        if (index % 64 === 63) yield;
      }
      return true;
    };
    let synthetic = prior?.syntheticOwners === syntheticOwners ? prior.synthetic : undefined;
    if (synthetic === undefined) {
      const syntheticHash = crypto.createHash("sha256");
      for (const [operationId,deliveryId] of syntheticOwners) {
        syntheticHash.update(JSON.stringify([operationId,deliveryId])).update("\n");
        yield;
      }
      synthetic = syntheticHash.digest("hex");
    }
    const legacy = snapshot.legacy ?? new Map<string, ReceiptHost | null>();
    const residentHosts = prior?.legacy === legacy ? prior.residentHosts : new HostedReceipts();
    if (prior?.legacy !== legacy) {
      let visited = 0;
      for (const [key, host] of legacy) {
        if (host) residentHosts.add(key, host);
        if (++visited % 64 === 0) yield;
      }
    }
    const nextCache: NonNullable<SqliteAgentRegistryStore["coldViewCache"]> = {
      signature, legacy, residentHosts, coldIds, grouped,
      forgets: this.coldGrantForgets, syntheticOwners, synthetic, hotSources: new Map(), collections: new Map(),
    };
    const reused = new Set<RowCollection>();
    /* Collections whose archived versions and pinned decisions are the ones
       the previous build held: only their hot rows differ, so the accessors
       of the archived rows are taken over rather than made again. */
    const coldReused = new Set<RowCollection>();
    const layered = [...new Set([...coldIds.keys(),...(syntheticOwners.size ? ["deliveryOperationOwners" as const] : [])])];
    /* Read every hot side before any collection is replaced by a merged one. */
    const hotSides = new Map<RowCollection, Map<string, unknown>>();
    for (const collection of layered) {
      nextCache.hotSources.set(collection,file[collection]);
      hotSides.set(collection,yield* hotRows(collection));
    }
    const hotDeliveries = layered.includes("deliveryOperationOwners")
      ? hotSides.get("heldDeliveries") ?? (yield* hotRows("heldDeliveries")) : undefined;
    for (const collection of layered) {
      /* Another writer's archive pass changed the mapping: a collection whose
         own archived versions are the ones it held reuses its build. */
      const source = cache ?? (prior?.coldIds.get(collection) === coldIds.get(collection) ? prior : null);
      const previous = source?.collections.get(collection);
      const hot = hotSides.get(collection)!;
      const deliveries = collection === "deliveryOperationOwners" ? hotDeliveries : undefined;
      const sameHot = previous ? yield* sameRows(previous.hot,hot) : false;
      const sameDeliveries = previous && deliveries ? yield* sameRows(previous.deliveries,deliveries) : true;
      const cut = previous?.cold?.cut;
      const sameContext = collection !== "receipts" || !this.deferSettled
        || (cut?.conversations === this.readOnlyHotFile.conversations && cut.aliases === this.readOnlyHotFile.conversationAliases)
        || (cut && !cut.conversations && prior?.hotSources.get("receipts") === this.readOnlyHotFile.receipts
          && this.readOnlyCache?.file.conversations === this.readOnlyHotFile.conversations
          && this.readOnlyCache.file.conversationAliases === this.readOnlyHotFile.conversationAliases);
      if (cut && previous?.cold?.ids === coldIds.get(collection)) cut.changeId = coldGrantChangeId;
      const reusable = sameContext && previous && sameHot && previous.synthetic === synthetic && sameDeliveries
        && (collection !== "deliveryOperationOwners"
          || source?.coldIds.get("heldDeliveries") === coldIds.get("heldDeliveries"))
        && (!READER_GRANT_COLLECTIONS.has(collection) || source!.forgets === this.coldGrantForgets)
        && (yield* sameOrder(previous.order,yield* this.orderedKeysSteps(collection)));
      if (reusable) {
        Object.defineProperty(file,collection,{ enumerable: true,configurable: false,get: previous.built });
        reused.add(collection);
        nextCache.collections.set(collection,previous);
        continue;
      }
      /* An operation owner's accessor reads the deliveries of the view it
         is called through, so it is taken over like any other; the owners
         synthesized from archived deliveries are part of the same accessors. */
      const cold = previous?.cold;
      const takenOver = sameContext && cold && coldIds.has(collection)
        && (collection !== "deliveryOperationOwners" || previous.synthetic === synthetic)
        && (!READER_GRANT_COLLECTIONS.has(collection) || source!.forgets === this.coldGrantForgets);
      if (!takenOver) {
        nextCache.collections.set(collection,{ hot,...(deliveries ? { deliveries } : {}),synthetic,built: () => ({}) });
        continue;
      }
      /* The reader of the archived rows and, while no key came or went,
         the key list of the last build are taken over: the merged collection
         of this view is then one proxy over them (#2761). */
      const order = yield* this.orderedKeysSteps(collection);
      const rows = file[collection] as Record<string, unknown>;
      const built = this.mergedArchiveReader(collection, cold, yield* mergedOrder(collection,order), rows,
        collection === "deliveryOperationOwners" ? ownerView : undefined);
      yield* built.primeSteps();
      Object.defineProperty(file,collection,{ enumerable: true,configurable: false,get: built });
      coldReused.add(collection);
      nextCache.collections.set(collection,{ hot,...(deliveries ? { deliveries } : {}),synthetic,built,cold,order });
    }
    const admissions = new Map<string, unknown[]>();
    const hosted = new HostedReceipts();
    for (const collection of coldIds.keys()) {
      if (reused.has(collection) || coldReused.has(collection)) continue;
      const pinned = new Map<number, (string[] | undefined)[]>();
      collections.set(collection,pinned);
      let visited = 0;
      for (const { row_key: key,archive_id: id,host } of grouped.get(collection) ?? []) {
        if (++visited % 64 === 0) yield;
        if (host) hosted.add(key, host);
        const projection = this.coldRowProjections.get(id);
        if (projection?.admission) admissions.set(key, projection.admission);
        if (!projection?.claimsGrant) continue;
        yield;
        // Resolve authority while this snapshot's transaction is still open.
        // Only the effective lists escape; the row payload remains evictable.
        let decision = this.coldGrantDecisions.get(id);
        if (!decision) {
          const fields = collection === "receipts" ? receiptGrantSql : "value_json";
          const raw = id < 0
            ? this.db.query<{ value_json: string }, [string, string]>(`SELECT ${fields} AS value_json FROM registry_rows WHERE collection=? AND row_key=?`).get(collection, key)
            : this.db.query<{ value_json: string }, [number]>(`SELECT ${fields} AS value_json FROM registry_archive WHERE id=?`).get(id);
          if (!raw) throw new DatabaseReplacedError("registry archive version was retired; request a fresh snapshot");
          if (collection !== "receipts") {
            this.onRowPayloadRead?.(collection,1);
            this.onRowPayloadParse?.(collection,1);
          }
          const dependencies = new Set<string>();
          const decided = this.decideStoredRow(collection,key,parseSqliteJson(raw.value_json, this.db),dependencies) as GrantProfileRow;
          decision = { lists: grantLists(collection,decided).map(list => list && [...list]),dependencies };
          this.coldGrantDecisions.set(id,decision);
          for (const dependency of dependencies) {
            const targets = this.coldGrantTargets.get(dependency) ?? new Set<number>();
            targets.add(id);
            this.coldGrantTargets.set(dependency,targets);
          }
        }
        pinned.set(id,decision.lists);
      }
    }
    /* A taken-over reader already includes the owners synthesized here. */
    if (syntheticOwners.size && !reused.has("deliveryOperationOwners") && !coldReused.has("deliveryOperationOwners")
      && !collections.has("deliveryOperationOwners")) collections.set("deliveryOperationOwners",new Map());
    // Initial builds retain one reader per collection without constructing
    // each collection twice. Grant decisions above are still pinned inside
    // this transaction.
    for (const [collection,pinned] of collections) {
      const order = yield* this.orderedKeysSteps(collection);
      const archived = this.archivedRows(collection, coldIds.get(collection) ?? NO_ARCHIVED_IDS, pinned,
        collection === "deliveryOperationOwners" && syntheticOwners.size ? syntheticOwners : null, identity, snapshot.stamp,
        { changeId: coldGrantChangeId, ...(collection === "receipts" ? { admissions, hosted } : {}), ...(collection === "receipts" && this.deferSettled && !snapshot.independentReceipts
          ? { conversations: this.readOnlyHotFile.conversations, aliases: this.readOnlyHotFile.conversationAliases } : {}) });
      const built = this.mergedArchiveReader(collection, archived, yield* mergedOrder(collection,order), file[collection] as Record<string, unknown>,
        collection === "deliveryOperationOwners" ? ownerView : undefined);
      yield* built.primeSteps();
      Object.defineProperty(file,collection,{ enumerable: true,configurable: false,get: built });
      const entry = nextCache.collections.get(collection)!;
      entry.order = order;
      entry.built = built;
      entry.cold = archived;
    }
    const deliveryDescriptor = Object.getOwnPropertyDescriptor(file, "heldDeliveries")!;
    deliveries.read = deliveryDescriptor.get as (() => RegistryFile["heldDeliveries"]) | undefined
      ?? this.constantReader(deliveryDescriptor.value as RegistryFile["heldDeliveries"]);
    this.coldViewCache = nextCache;
    this.archiveHeaders.set(headerCount, 0, headerCount);
    this.coldGrantCursor = { changeId: coldGrantChangeId,stamp: snapshot.stamp };
    return this.bindReadOnlyReaders(file, snapshot, coldGrantChangeId, identity, coldIds);
  }

  private bindStartupProof(file: RegistryFile, coldGrantChangeId: number, identity: string | null,
    pinnedColdEntries?: Pick<ReadonlySet<string>, "has">,
    partial?: { kinds: readonly string[]; copied: ReadonlySet<string>; forEntry: ReadonlyMap<string, string[]>; paths: ReadonlyMap<string, string[]> }) {
    let startupSelectionChecked = coldGrantChangeId;
    if (this.changesReady) startupSelectionReaders.set(file, () => {
      if (databaseFileIdentity(this.filename) !== identity) return null;
      try {
        return this.db.transaction(() => {
          const last = this.changeId();
          const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
          if (last < startupSelectionChecked || first > startupSelectionChecked + 1) return null;
          if (last === startupSelectionChecked) return { identity, revision: last, changes: [] };
          // Progress can rewrite one host many times while a view prepares.
          // Bound the rows to revalidate after deduplicating their journal events.
          const changes = this.db.query<{ collection: StartupSelectionChange["collection"]; row_key: string }, [number, ...string[]]>(
            `SELECT DISTINCT collection,row_key FROM registry_changes WHERE seq>? AND collection IN
              (${startupSelectionCollections.map(() => "?").join(",")}) LIMIT 129`).all(startupSelectionChecked, ...startupSelectionCollections);
          if (changes.length > 128) return null;
          const read = this.db.query<{ value_json: string }, [string, string]>(`SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`);
          const hotStructuredEntry = this.db.query(`SELECT 1 FROM registry_hot_rows
            WHERE collection='entries' AND row_key=? AND json_extract(value_json,'$.structuredHost.kind')
              IN ('codex-app-server','claude-broker','copilot-acp','antigravity-acp')`);
          const changed: StartupSelectionChange[] = [];
          const memberships: Record<string, unknown> = Object.create(null);
          for (const change of changes) {
            if (change.collection === "entries" && pinnedColdEntries?.has(change.row_key)
              && hotStructuredEntry.get(change.row_key)) {
              changed.push({ collection: change.collection, key: change.row_key });
              continue;
            }
            // Only hot candidates can enter the partial census by kind or
            // launch state. Explicit work and scoped keys are dependencies
            // even when the entry was missing at selection time.
            if (partial && change.collection === "entries" && !partial.forEntry.has(change.row_key)) {
              const row = this.db.query<{ kind: string }, [string]>(`SELECT json_extract(value_json,'$.structuredHost.kind') AS kind
                FROM registry_hot_rows WHERE collection='entries' AND row_key=?`).get(change.row_key);
              if (!row || !partial.kinds.includes(row.kind)) continue;
            }
            if (partial && change.collection === "receipts" && !Object.hasOwn(file.receipts, change.row_key)) {
              const row = this.db.query<{ state: string }, [string]>(`SELECT json_extract(value_json,'$.state') AS state
                FROM registry_hot_rows WHERE collection='receipts' AND row_key=?`).get(change.row_key);
              if (!row || !startupLaunchStates.includes(row.state)) continue;
            }
            const raw = read.get(change.collection,change.row_key);
            this.onRowPayloadRead?.(change.collection,raw ? 1 : 0);
            const current = raw ? parseSqliteJson(raw.value_json,this.db) : undefined;
            const previous = (file[change.collection] as Record<string, unknown>)[change.row_key];
            // An omitted conversation has no prior payload to compare. It
            // matters only if we sought its id (including a missing owner)
            // or it can now supply one of the selected hosts or paths.
            if (partial && change.collection === "conversations" && previous === undefined
              && !partial.copied.has(change.row_key) && !file.conversationAliases[change.row_key]) {
              const row = current as RegistryFile["conversations"][string] | undefined;
              if (!row?.generations.some(g => partial.forEntry.has(row.engine + ":" + g.id) || partial.paths.has(g.path))
                && !row?.continuityPaths?.some(path => partial.paths.has(path))) continue;
            }
            if (startupSelectionFacts(change.collection,current) !== startupSelectionFacts(change.collection,previous)) {
              changed.push({ collection: change.collection, key: change.row_key });
              if (change.collection === "memberships" && current !== undefined) memberships[change.row_key] = current;
            }
          }
          if (changed.length === 0) startupSelectionChecked = last;
          return { identity, revision: last, changes: changed,
            membershipRows: () => this.normalize({ version: 2, entries: {}, receipts: {}, memberships }).memberships };
        })();
      } catch { return null; } // Unreadable evidence never validates a selection.
    });
  }

  /** Every immutable envelope carries the same indexed contracts, including
      an envelope that replaces metadata without changing any row collection. */
  private bindReadOnlyReaders(file: RegistryFile, snapshot: StampedSnapshot, coldGrantChangeId: number,
    identity: string | null, coldIds: VersionIndexes): StampedSnapshot {
    this.bindStartupProof(file, coldGrantChangeId, identity, coldIds.get("entries"));
    const pinnedReceipts = this.changesReady ? this.pinnedRowKeys(file, "receipts", coldGrantChangeId, identity, this.collectionOrders.get("receipts")?.orders) : null;
    const pinnedDeliveries = this.changesReady ? this.pinnedRowKeys(file, "heldDeliveries", coldGrantChangeId, identity) : null;
    const pinnedOwners = this.changesReady ? this.pinnedRowKeys(file, "deliveryOperationOwners", coldGrantChangeId, identity) : null;
    const pinnedEntries = this.changesReady ? this.pinnedRowKeys(file, "entries", coldGrantChangeId, identity, this.collectionOrders.get("entries")?.orders) : null;
    pageReaders.set(file, (collection, after, limit, filter) => {
      if (this.changeId() !== coldGrantChangeId || databaseFileIdentity(this.filename) !== identity)
        throw new DatabaseReplacedError("registry page needs a fresh snapshot");
      return this.rowKeyPage(collection, after, limit, filter);
    });
    latestAgentStateJournalReaders.set(file, (subject) => {
      if (this.changeId() !== coldGrantChangeId || databaseFileIdentity(this.filename) !== identity)
        throw new DatabaseReplacedError("registry journal lookup needs a fresh snapshot");
      const row = this.db.query<{ value_json: string }, [string]>(`
        SELECT value_json FROM registry_rows
        WHERE collection='agentStateJournal' AND json_extract(value_json,'$.subject')=?
        ORDER BY json_extract(value_json,'$.at') DESC, row_order DESC
        LIMIT 1
      `).get(subject);
      return row ? parseSqliteJson(row.value_json, this.db) as AgentStateJournal : undefined;
    });
    boundedReaders.set(file, (collection, filters, limit) => {
      const holds = (row: unknown) => filters.every(filter => {
        const values = typeof filter.value === "string" ? [filter.value] : filter.value;
        return values.includes(lookupValue(row, filter.field) as string);
      });
      // At most `limit` current matches can have changed since this snapshot
      // while remaining inside the journal reconciliation budget. Inspect
      // enough live keys to remove those changes before enforcing the
      // snapshot's row limit.
      const current = this.matchingRowKeysBounded(collection, filters, limit * 2 + 1);
      const last = this.changeId();
      if (last === coldGrantChangeId && databaseFileIdentity(this.filename) === identity) {
        return current.slice(0, limit);
      }
      const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
      if (last < coldGrantChangeId || first > coldGrantChangeId + 1 || databaseFileIdentity(this.filename) !== identity) {
        throw new DatabaseReplacedError("registry view changed beyond its bounded selection journal; request a fresh snapshot");
      }
      const changed = this.db.query<{ row_key: string }, [number, string, number]>(
        "SELECT DISTINCT row_key FROM registry_changes WHERE seq>? AND collection=? ORDER BY row_key LIMIT ?",
      ).all(coldGrantChangeId, collection, limit + 1);
      if (changed.length > limit) throw new DatabaseReplacedError("registry view changed beyond its bounded selection journal; request a fresh snapshot");
      const changedKeys = new Set(changed.map(row => row.row_key));
      const rows = file[collection] as Record<string, unknown>;
      const keys = current.filter(key => !changedKeys.has(key));
      for (const { row_key: key } of changed) if (rows[key] && holds(rows[key])) keys.push(key);
      return keys.slice(0, limit);
    });
    keyedReaders.set(file,(collection,field,value,hotOnly) => {
      const values = typeof value === "string" ? [value] : value;
      if (!values.length) return [];
      const indexed = () => this.matchingRowKeys(collection, field, values, false, hotOnly);
      if (collection === "entries" && (field === "structuredHost.kind" || field === "artifactPath")) {
        const holds = (entry: AgentRegistryEntry) => values.includes(field === "artifactPath" ? entry.artifactPath : entry.structuredHost?.kind ?? "");
        const cold = hotOnly ? coldIds.get("entries") : undefined;
        return pinnedEntries ? pinnedEntries(indexed, holds, cold)
          : Object.keys(file.entries).filter(key => !cold?.has(key) && holds(file.entries[key]!));
      }
      if (collection === "receipts") {
        const holds = (receipt: RegistryFile["receipts"][string]) => values.includes(lookupValue(receipt, field) as string);
        return pinnedReceipts ? pinnedReceipts(indexed, holds) : Object.keys(file.receipts).filter(key => holds(file.receipts[key]!));
      }
      if (collection === "heldDeliveries" && (field === "conversationId" || field === "clientMessageId" || field === "state")) {
        const holds = (delivery: RegistryFile["heldDeliveries"][string]) => values.includes(lookupValue(delivery, field) as string);
        const cold = hotOnly ? coldIds.get("heldDeliveries") : undefined;
        return pinnedDeliveries ? pinnedDeliveries(indexed, holds, cold) : Object.keys(file.heldDeliveries).filter(key => !cold?.has(key) && holds(file.heldDeliveries[key]!));
      }
      if (collection === "deliveryOperationOwners" && (field === "conversationId" || field === "clientMessageId" || field === "custodyState")) {
        const holds = (owner: RegistryFile["deliveryOperationOwners"][string]) => values.includes(lookupValue(owner, field) as string);
        const cold = hotOnly ? coldIds.get("deliveryOperationOwners") : undefined;
        return pinnedOwners ? pinnedOwners(indexed, holds, cold) : Object.keys(file.deliveryOperationOwners).filter(key => !cold?.has(key) && holds(file.deliveryOperationOwners[key]!));
      }
      return indexed();
    });
    const deferred = this.deferSettled;
    const hosted = this.coldViewCache?.collections.get("receipts")?.cold?.cut.hosted;
    const { legacy, residentHosts } = this.coldViewCache!;
    livenessReaders.set(file,() => {
      const projection = this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_liveness_entries'").get();
      const indexedEntryKeys = () => (projection
        ? this.db.query<{ row_key: string }, []>("SELECT row_key FROM registry_liveness_entries ORDER BY row_order").all()
        : this.db.query<{ row_key: string }, []>(`SELECT row_key FROM ${this.recordsSource} WHERE collection='entries' AND (
          json_extract(value_json,'$.status')!='dead' OR json_extract(value_json,'$.host') IS NOT NULL
          OR json_extract(value_json,'$.structuredHost.process') IS NOT NULL OR json_extract(value_json,'$.claimOwner') IS NOT NULL
          OR json_extract(value_json,'$.structuredHost.scope.unit') IS NOT NULL
          OR json_extract(value_json,'$.structuredHost.memory.unit') IS NOT NULL
          OR json_extract(value_json,'$.pendingAction') IS NOT NULL
          OR COALESCE(json_array_length(value_json,'$.structuredTerminationSurvivors'),0)>0
        ) ORDER BY row_order`).all()).map(row => row.row_key);
      const pinnedEntryKeys = pinnedEntries
        ? pinnedEntries(indexedEntryKeys, entry => entry.status !== "dead" || entry.host !== null
          || entry.structuredHost?.process != null || entry.claimOwner !== null || entry.pendingAction !== null
          || entry.structuredHost?.scope?.unit != null || entry.structuredHost?.memory?.unit != null
          || (entry.structuredTerminationSurvivors?.length ?? 0) > 0)
        : indexedEntryKeys();
      const entries = pinnedEntryKeys.map(key => file.entries[key]).filter((row): row is AgentRegistryEntry => !!row);
      const entryKeys = entries.map(row => `${row.key.engine}:${row.key.sessionId}`);
      const entryKeySet = new Set(entryKeys);
      const operationIds = new Set(entries.flatMap(entry => entry.structuredHostOperationId ? [entry.structuredHostOperationId] : []));
      const indexedReceiptKeys = () => (projection
        ? this.db.query<{ row_key: string }, []>("SELECT row_key FROM registry_liveness_receipts ORDER BY row_order").all()
        : this.db.query<{ row_key: string }, []>(`SELECT row_key FROM ${this.recordsSource} WHERE collection='receipts' AND (
          json_extract(value_json,'$.state') NOT IN ('completed','failed','conflicted')
          OR json_extract(value_json,'$.admissionOwner') IS NOT NULL OR json_extract(value_json,'$.queuedPinnedSpawn') IS NOT NULL
        ) ORDER BY row_order`).all()).map(row => row.row_key);
      const receiptHasHost = (receipt: RegistryFile["receipts"][string]) =>
        receipt.verifiedHost?.agent != null || receipt.pane?.panePid != null;
      const holdsLiveness = (receipt: RegistryFile["receipts"][string]) =>
        !["completed", "failed", "conflicted"].includes(receipt.state)
        || receipt.admissionOwner != null || receipt.queuedPinnedSpawn != null
        || (!deferred && receiptHasHost(receipt) && (entryKeySet.has(`${receipt.key?.engine}:${receipt.key?.sessionId}`)
          || operationIds.has(receipt.launchId)));
      const receiptKeys = new Set(pinnedReceipts
        ? pinnedReceipts(indexedReceiptKeys, holdsLiveness, legacy)
        : indexedReceiptKeys());
      if (deferred) {
        residentHosts.select(receiptKeys, entryKeySet, pinnedEntryKeys, operationIds, hosted);
      } else if (entryKeys.length) {
        // Eager compatibility readers have no versioned receipt headers.
        const placeholders = entryKeys.map(() => "?").join(",");
        // Bind the indexed expression directly: the join's TEXT affinity alone
        // makes SQLite scan the receipt index instead of seeking these keys.
        for (const row of this.db.query<{ row_key: string }, string[]>(`SELECT r.row_key FROM registry_rows r INDEXED BY registry_liveness_receipt_session
          JOIN registry_liveness_entries e ON e.row_key=(json_extract(r.value_json,'$.key.engine')||':'||json_extract(r.value_json,'$.key.sessionId'))
          WHERE r.collection='receipts'
            AND (json_extract(r.value_json,'$.key.engine')||':'||json_extract(r.value_json,'$.key.sessionId')) IN (${placeholders})
            AND (json_extract(r.value_json,'$.verifiedHost.agent') IS NOT NULL OR json_extract(r.value_json,'$.pane.panePid') IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection='receipts' AND c.row_key=r.row_key)`)
          .all(...entryKeys)) receiptKeys.add(row.row_key);
        for (const operationId of operationIds) {
          const row = this.db.query<{ row_key: string }, [string]>(`SELECT row_key FROM registry_rows WHERE collection='receipts' AND row_key=?
            AND (json_extract(value_json,'$.verifiedHost.agent') IS NOT NULL OR json_extract(value_json,'$.pane.panePid') IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection='receipts' AND c.row_key=registry_rows.row_key)`).get(operationId);
          if (row) receiptKeys.add(row.row_key);
        }
      }
      const receipts = [...receiptKeys].map(key => file.receipts[key]).filter((row): row is RegistryFile["receipts"][string] => !!row);
      return { entries, receipts };
    });
    retiredHostReaders.set(file, (limit, cutBoundary) => {
      // Only rows written during this cut can be its retired-host receipts.
      // The partial hot/archive indexes keep old payloads out of candidate
      // discovery before the bound is applied.
      const cutoff = cutBoundary && Number.isFinite(Date.parse(cutBoundary)) ? cutBoundary : "";
      const assertCurrent = () => {
        if (this.changeId() !== coldGrantChangeId)
          throw new DatabaseReplacedError("registry view changed during retired-host selection; request a fresh snapshot");
      };
      const standaloneMerger = (entry: string) => `EXISTS (
        SELECT 1 FROM registry_generation_identities i
          JOIN registry_records conversation ON conversation.collection='conversations' AND conversation.row_key=i.conversation_id
          WHERE i.entry_key=${entry}.row_key AND i.path=json_extract(${entry}.value_json,'$.artifactPath')
            AND (json_extract(conversation.value_json,'$.agentRole')='merger'
              OR (json_extract(conversation.value_json,'$.agentRole') IS NULL AND EXISTS (
                SELECT 1 FROM registry_records receipt
                  WHERE receipt.collection='receipts'
                    AND json_extract(receipt.value_json,'$.conversationId')=i.conversation_id
                    AND json_extract(receipt.value_json,'$.state')='completed'
                    AND json_extract(receipt.value_json,'$.agentRole')='merger'
                    AND json_extract(receipt.value_json,'$.key.engine')=json_extract(${entry}.value_json,'$.key.engine')
                    AND json_extract(receipt.value_json,'$.key.sessionId')=json_extract(${entry}.value_json,'$.key.sessionId')
                    AND json_extract(receipt.value_json,'$.artifactPath')=i.path
              )))
            AND NOT EXISTS (
              SELECT 1 FROM registry_records membership,json_each(membership.value_json) member
                WHERE membership.collection='memberships' AND membership.row_key=i.conversation_id
                  AND json_extract(member.value,'$.kind') IN ('pipeline','flow')
            )
      )`;
      assertCurrent();
      const rows = this.db.query<{ row_key: string }, [string, string, number]>(
        `SELECT row_key FROM (
          SELECT r.row_key,r.row_order FROM registry_rows r INDEXED BY registry_hot_retired_host_cut
            WHERE r.collection='entries'
              AND NOT EXISTS (SELECT 1 FROM registry_cold hot WHERE hot.collection='entries' AND hot.row_key=r.row_key)
              AND json_extract(r.value_json,'$.hostExitProcess.pid') IS NOT NULL
              AND json_extract(r.value_json,'$.updatedAt')>=?
              AND ${standaloneMerger("r")}
          UNION ALL
          SELECT c.row_key,a.row_order FROM registry_archive a INDEXED BY registry_archive_retired_host_cut
            JOIN registry_cold c ON a.id=c.archive_id AND a.collection=c.collection AND a.row_key=c.row_key
            WHERE c.collection='entries' AND a.collection='entries'
              AND json_extract(a.value_json,'$.hostExitProcess.pid') IS NOT NULL
              AND json_extract(a.value_json,'$.updatedAt')>=?
              AND ${standaloneMerger("a")}
        ) ORDER BY row_order DESC LIMIT ?`).all(cutoff, cutoff, limit + 1);
      assertCurrent();
      return { keys: rows.slice(0, limit).map(row => row.row_key), overflow: rows.length > limit, assertCurrent };
    });
    const ids = coldIds;
    coldKeyReaders.set(file,collection => ids.get(collection));
    projectionReaders.set(file,(collection,projector) => this.projectRows(file,collection,projector,ids.get(collection),identity));
    // The ending projection covers all stored owners. Once settlement alone
    // moves a row out of the resident set, it must participate before the
    // physical archive pass too.
    const allEndings = this.deferSettled;
    const endingScope = allEndings ? "" : "AND EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection='deliveryOperationOwners' AND c.row_key=e.operation_id)";
    if (this.changesReady) endedOwnerReaders.set(file,(since, page) => {
      if (page && (!Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 5000)) throw new RangeError("invalid ending page limit");
      // A queued change not yet refreshed leaves the projection behind its rows.
      const ready = this.db.query<{ value: string }, [string]>("SELECT value FROM registry_meta WHERE key=?").get(OWNER_ENDINGS_CURSOR)?.value === "complete"
        && !registryEndingChangesPending(this.db);
      if (ready) {
        const ms = Date.parse(since);
        const legacy = this.db.query<{ operation_id: string; ending_text: string }, []>(`SELECT e.operation_id,e.ending_text FROM registry_owner_endings e
          WHERE e.ending_ms IS NULL AND e.ending_text IS NOT NULL
            ${endingScope}
          LIMIT 129`).all();
        if (legacy.length > 128) throw new Error("ending projection needs cooperative timestamp preparation");
        const cursor = page?.after ? this.db.query<{ ending_ms: number | null; ending_text: string; operation_id: string }, [string]>(
          "SELECT ending_ms,ending_text,operation_id FROM registry_owner_endings WHERE operation_id=?").get(page.after) : null;
        const after = cursor ? { ms: cursor.ending_ms ?? endingInstant(cursor.ending_text), key: cursor.operation_id } : null;
        // A redundant lower time bound makes SQLite seek from `since` again
        // on every page. Once the cursor is in the window, seek by its tuple.
        const range = after && after.ms >= ms ? after : null;
        const rows = this.db.query<{ operation_id: string; ending_ms: number }, (number | string)[]>(`SELECT e.operation_id,e.ending_ms FROM registry_owner_endings e
          WHERE ${range ? "(e.ending_ms,e.operation_id)>(?,?)" : "e.ending_ms>=?"}
            ${endingScope}
          ORDER BY e.ending_ms,e.operation_id LIMIT ?`).all(...(range ? [range.ms,range.key] : [ms]), page?.limit ?? -1);
        for (const row of legacy) {
          const ending = endingInstant(row.ending_text);
          if (ending >= ms && (!after || ending > after.ms || (ending === after.ms && row.operation_id > after.key))) rows.push({ operation_id: row.operation_id, ending_ms: ending });
        }
        rows.sort((a,b) => a.ending_ms - b.ending_ms || (a.operation_id < b.operation_id ? -1 : a.operation_id > b.operation_id ? 1 : 0));
        return (page ? rows.slice(0,page.limit) : rows).map(row => row.operation_id);
      }
      // During bootstrap, bound by identity before touching any payload. The
      // caller checks each named owner's normalized ending and withholds its
      // checkpoint until the complete migration-era traversal is covered.
      if (page) return this.db.query<{ row_key: string }, [string, number]>(`SELECT row_key FROM ${allEndings ? "registry_rows" : "registry_cold"}
        WHERE collection='deliveryOperationOwners' AND row_key>? ORDER BY row_key LIMIT ?`)
        .all(page.after ?? "", page.limit).map(row => row.row_key);
      if (allEndings) {
        const owners = ids.get("deliveryOperationOwners");
        if (!owners) return [];
        const cutoff = Date.parse(since);
        return [...owners.keys()].filter(key => Date.parse(file.deliveryOperationOwners[key]?.settledAt ?? "") >= cutoff);
      }
      // Read-only legacy callers without a page retain their compatibility
      // selection until a writer prepares the normalized projection.
      const keys = this.db.query<{ row_key: string }, [string]>(
        `SELECT c.row_key FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id WHERE c.collection='deliveryOperationOwners'
          AND CASE WHEN json_type(a.value_json,'$.settledAt')='text' THEN json_extract(a.value_json,'$.settledAt')>=?1
            ELSE COALESCE(json_extract(a.value_json,'$.settledDelivery.deliveredAt')>=?1,0)
              OR EXISTS (SELECT 1 FROM ${this.recordsSource} d WHERE d.collection='heldDeliveries' AND d.row_key=json_extract(a.value_json,'$.deliveryId')
                AND json_extract(d.value_json,'$.deliveredAt')>=?1) END`).all(since).map(row => row.row_key);
      return keys;
    });
    const pinned = this.pinnedRowKeys(file,"conversations",coldGrantChangeId,identity);
    if (this.changesReady) pathReaders.set(file,path => pinned(
      () => this.db.query<{ conversation_id: string }, [string]>(conversationPathSql(this.recordsSource)).all(path).map(row => row.conversation_id),
      row => row.generations.some(generation => generation.path === path) || row.continuityPaths.includes(path)));
    if (this.changesReady && this.generationIdentitiesReady) entryKeyReaders.set(file,entryKey => pinned(
      () => this.db.query<{ conversation_id: string }, [string]>(conversationEntryKeySql(this.recordsSource)).all(entryKey).map(row => row.conversation_id),
      row => row.generations.some(generation => `${row.engine}:${generation.id}` === entryKey)));
    this.readOnlyCache = Object.freeze({ stamp: snapshot.stamp, revision: snapshot.revision, file: Object.freeze(file) });
    return this.readOnlyCache;
  }

  /** Identity lookups of one held view, answered as that view knows them.
      The path and generation indexes are the database's current ones, so a
      view held across another writer's commit asked them about rows it does
      not hold: a conversation moved to another path afterwards vanished from
      its own view, and a path taken over named an owner the view shows
      elsewhere. The rows journalled since the view was taken are the
      only ones the indexes can describe differently, so those are answered
      from the view's own rows and the rest from the index. A journal that no
      longer reaches back to the view, or a replaced database, enumerates the
      view. */
  private pinnedRowKeys<C extends RowCollection>(file: RegistryFile, collection: C, changeId: number, identity: string | null, originalOrder?: ReadonlyMap<string, number>) {
    type Row = RegistryFile[C][string];
    let seen = changeId;
    let changed: Set<string> | null = new Set();
    let order: ReadonlyMap<string, number> | undefined = originalOrder;
    return (indexed: () => string[], holds: (row: Row) => boolean, exclude?: Pick<ReadonlySet<string>, "has">): string[] => {
      /* The index is read before the journal: whatever commits between the
         two reads is in the journal, and is then answered from the view. */
      const current = indexed();
      const last = this.changeId();
      if (last !== seen || databaseFileIdentity(this.filename) !== identity) {
        const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq),0) AS seq FROM registry_changes").get()!.seq;
        changed = last < changeId || first > changeId + 1 || databaseFileIdentity(this.filename) !== identity ? null
          : new Set(this.db.query<{ row_key: string }, [number, string]>(
            "SELECT DISTINCT row_key FROM registry_changes WHERE seq>? AND collection=?").all(changeId, collection).map(row => row.row_key));
        seen = last;
      }
      const rows = file[collection] as Record<string, Row>;
      if (!changed) return (mergedKeysOf(rows) ?? Object.keys(rows)).filter(key => !exclude?.has(key) && holds(rows[key]!));
      if (!changed.size) return current;
      const owners = current.filter(key => !changed!.has(key));
      for (const key of changed) {
        if (exclude?.has(key)) continue;
        const row = rows[key];
        if (row && holds(row)) owners.push(key);
      }
      if (owners.length > 1) {
        order ??= new Map((mergedKeysOf(rows) ?? Object.keys(rows)).map((key,index) => [key,index]));
        owners.sort((left,right) => (order!.get(left) ?? 0) - (order!.get(right) ?? 0));
      }
      return owners;
    };
  }

  /** Hot rows project from the view; an archived version projects once, read
      in batches straight from the archive and normalized as its accessor
      would normalize it, and the result is kept while the version is current. */
  private projectRows(
    file: RegistryFile,
    collection: RowCollection,
    projector: RegistryRowProjector<RowCollection, unknown>,
    cold: VersionIndex | undefined,
    identity: string | null,
  ): Array<[string, unknown]> {
    if (collection === "deliveryOperationOwners") throw new Error("operation owners normalize against their deliveries; project them from the rows");
    const rows = file[collection] as Record<string, unknown>;
    /* The view's own key list: asking the collection for its keys would give
       it an accessor per row for one pass over projected values. */
    const keys = mergedKeysOf(rows) ?? Object.keys(rows);
    if (!cold?.size) return keys.map(key => [key, projector.project(rows[key] as never)]);
    if (databaseFileIdentity(this.filename) !== identity) throw new DatabaseReplacedError("registry view was replaced; request a fresh snapshot");
    let results = this.coldRowProjectionResults.get(projector.id);
    if (!results) this.coldRowProjectionResults.set(projector.id,results = new Map());
    const missing = new Map<number, string[]>();
    for (const [key,id] of cold) {
      if (id < 0 || results.get(id)?.has(key)) continue;
      const mapped = missing.get(id);
      if (mapped) mapped.push(key);
      else missing.set(id,[key]);
    }
    if (missing.size) {
      const ids = [...missing.keys()];
      const select = (count: number) => this.db.query<{ id: number; value_json: string }, number[]>(
        `SELECT id,value_json FROM registry_archive WHERE id IN (${Array.from({ length: count },() => "?").join(",")})`);
      for (let offset = 0; offset < ids.length; offset += 500) {
        const batch = ids.slice(offset,offset+500);
        const reopens = this.databaseReopens;
        const stored = select(batch.length).all(...batch);
        const storedIds = new Set(stored.map(({ id }) => id));
        if (storedIds.size !== batch.length || batch.some(id => !storedIds.has(id))) {
          throw new DatabaseReplacedError("registry archive version was retired; request a fresh snapshot");
        }
        // The statement moved this connection to a file that replaced the view's.
        if (reopens !== this.databaseReopens) throw new DatabaseReplacedError("registry view was replaced; request a fresh snapshot");
        this.onRowPayloadRead?.(collection,stored.length);
        this.onRowPayloadParse?.(collection,stored.length);
        for (const { id,value_json: json } of stored) {
          const mapped = missing.get(id)!;
          const projected = new Map(results.get(id));
          const value = parseSqliteJson(json, this.db);
          for (const [index,key] of mapped.entries()) {
            // Projectors may return a field of the normalized input, which
            // freezing would otherwise share across two mapped identities.
            const input = index === mapped.length - 1 ? value : structuredClone(value);
            const normalized = this.normalizePartial({ version: 2,entries: {},receipts: {},[collection]: { [key]: input } });
            const row = (normalized[collection] as Record<string, unknown>)[key];
            projected.set(key,row === undefined ? null : { value: deepFreeze(projector.project(row as never)) });
          }
          results.set(id,projected);
        }
      }
    }
    const projected: Array<[string, unknown]> = [];
    for (const key of keys) {
      const id = cold.get(key);
      if (id === undefined) projected.push([key,projector.project(rows[key] as never)]);
      else if (id < 0) {
        const cacheKey = `${id}:${projector.id}`;
        if (!this.deferredProjections.has(cacheKey)) {
          const row = rows[key];
          if (row === undefined) continue;
          const value = projector.project(row as never);
          if (value == null) {
            projected.push([key, value]);
            continue;
          }
          this.deferredProjections.set(cacheKey, deepFreeze(value));
          if (this.deferredProjections.size > 1024) this.deferredProjections.delete(this.deferredProjections.keys().next().value!);
        }
        projected.push([key, this.deferredProjections.get(cacheKey)]);
      } else {
        const result = results.get(id)?.get(key);
        if (result) projected.push([key,result.value]);
      }
    }
    return projected;
  }

  /** The callback must finish inside the transaction; no lazy object escapes. */
  private matchingRowKeys(collection: RowCollection, field: LookupField, values: readonly string[], exactSpawnAttempt = false, hotOnly = false): string[] {
    if (field === "custodyState" || field === "migration.custodyState") return this.matchingRowKeysBounded(collection, [{ field, value: values }], Number.MAX_SAFE_INTEGER, true);
    const distinct = [...new Set(values)];
    if (!distinct.length) return [];
    const jsonPath = LOOKUP_PATHS[field];
    const mapped = this.changesReady && (collection === "receipts" || field === "clientMessageId" || collection === "entries" && field === "structuredHost.kind")
      && this.db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_records'")
        .get()?.sql.includes("a.collection=c.collection AND a.row_key=c.row_key");
    // With multiple IN bindings plus ORDER BY, SQLite can prefer collection
    // order and inspect every retained payload. Each distinct value gets one
    // field-index seek; merge only its matches in the original collection order.
    const rows = distinct.flatMap(value => {
      // SQLite 3.39 compares JSON text keys only through their first NUL.
      // Decode the complete JSON string on the RHS so the expression index
      // still gets a scalar equality seek; filter its candidates by the
      // original JavaScript value below.
      const parameter = exactSpawnAttempt ? "json_extract(?, '$')" : "?";
      const bindings = [exactSpawnAttempt ? JSON.stringify(value) : value];
      const match = (column: string) => {
        const extracted = `json_extract(${column},'${jsonPath}')`;
        return exactSpawnAttempt ? `${extracted} = ${parameter}` : `${extracted} IN (${parameter})`;
      };
      if (hotOnly && this.changesReady) {
        // Legacy reservations without a state normalize to held. A separate
        // null seek keeps the state index usable for each branch.
        if (collection === "heldDeliveries" && field === "state" && value === "held") {
          return this.db.query<{ row_key: string; row_order: number }, []>(
            `SELECT row_key,row_order FROM registry_hot_rows WHERE collection='heldDeliveries' AND json_extract(value_json,'$.state')='held'
             UNION ALL SELECT row_key,row_order FROM registry_hot_rows WHERE collection='heldDeliveries' AND json_extract(value_json,'$.state') IS NULL
             ORDER BY row_order`,
          ).all();
        }
        return this.db.query<{ row_key: string; row_order: number }, string[]>(
          `SELECT row_key,row_order FROM registry_hot_rows WHERE collection='${collection}' AND ${match("value_json")} ORDER BY row_order`,
        ).all(...bindings);
      }
      return mapped
        ? this.db.query<{ row_key: string; row_order: number }, string[]>(`SELECT row_key,row_order FROM registry_hot_rows
            WHERE collection='${collection}' AND ${match("value_json")}
            UNION ALL SELECT a.row_key,a.row_order FROM registry_archive a CROSS JOIN registry_cold c
            WHERE a.collection='${collection}' AND ${match("a.value_json")}
              AND c.collection=a.collection AND c.row_key=a.row_key AND c.archive_id=a.id
            ORDER BY row_order`).all(...bindings, ...bindings)
        : this.db.query<{ row_key: string; row_order: number }, string[]>(`SELECT row_key,row_order FROM ${this.recordsSource}
            WHERE collection=? AND ${match("value_json")} ORDER BY row_order`).all(collection, ...bindings);
    });
    return rows.sort((a, b) => a.row_order - b.row_order).map(row => row.row_key);
  }

  /** The statement that reads every row of a collection in order. A store
      no writer has given the version index yet keeps the plain form. */
  private orderedRecords(source = this.recordsSource): string {
    const view = source === "registry_records" ? this.db.query<{ sql: string }, []>(`
      SELECT sql FROM sqlite_master WHERE type='view' AND name='registry_records'
        AND EXISTS (SELECT 1 FROM sqlite_master WHERE type='index' AND name='registry_cold_archive')`).get()?.sql : undefined;
    return orderedRecordsSql(source, view);
  }

  /** Read inside the caller's keyed transaction. The targeted liveness verdict
      asks whether any delivery still differs from delivered, including legacy
      rows whose missing state normalizes to held. One actual row witnesses it. */
  firstUndeliveredKey(conversationIds: readonly string[]): string | undefined {
    const statement = this.db.query<{ row_key: string }, [string]>(`SELECT row_key FROM ${this.recordsSource}
      WHERE collection='heldDeliveries' AND json_extract(value_json,'$.conversationId')=?
        AND json_extract(value_json,'$.state') IS NOT 'delivered' LIMIT 1`);
    for (const id of conversationIds) {
      const hit = statement.get(id);
      if (hit) return hit.row_key;
    }
    return undefined;
  }

  private inventoryAliasParent(id: string): string | undefined {
    return this.db.query<{ target: string }, [string]>(`SELECT json_extract(value_json,'$') AS target
      FROM registry_rows WHERE collection='conversationAliases' AND row_key=?`).get(id)?.target;
  }

  inventoryCanonicalId(id: string): string {
    const next = (key: string) => this.inventoryAliasParent(key);
    let slow = id;
    let fast = id;
    for (;;) {
      const step = next(slow);
      if (!step) return slow;
      slow = step;
      fast = next(next(fast) ?? "") ?? "";
      if (!fast || fast !== slow) continue;
      // Match the ordinary resolver's first repeated ID on malformed cycles.
      while (id !== slow) {
        id = next(id)!;
        slow = next(slow)!;
      }
      return id;
    }
  }

  inventoryLineageParent(id: string): string | undefined {
    return this.db.query<{ parent: string }, [string]>(`SELECT json_extract(value_json,'$.parentConversationId') AS parent
      FROM ${this.recordsSource} WHERE collection='lineageEdges' AND row_key=?`).get(id)?.parent;
  }

  /** Reverse aliases form a tree at a canonical ID. Follow its indexed
   * child, sibling and parent links with constant space, even at a wide node. */
  *inventoryIdentities(root: string): Generator<string> {
    if (this.inventoryAliasParent(root)) return;
    const childAfter = this.db.query<{ row_key: string }, [string, string]>(`SELECT row_key FROM registry_rows
      WHERE collection='conversationAliases' AND json_extract(value_json,'$')=? AND row_key>?
      ORDER BY row_key LIMIT 1`);
    let current = root;
    for (;;) {
      yield current;
      const child = childAfter.get(current, "");
      if (child) { current = child.row_key; continue; }
      while (current !== root) {
        const parent = this.inventoryAliasParent(current)!;
        const sibling = childAfter.get(parent, current);
        current = sibling?.row_key ?? parent;
        if (sibling) break;
      }
      if (current === root) return;
    }
  }

  /** Visit only canonical hot rows and the archive versions named by their
   * current mappings. The compatibility copy can legitimately be stale. */
  inventoryLastDeliveredAt(conversationId: string): number | null {
    const statement = this.db.prepare<{ delivered_at: string | null }, [string]>(`
      SELECT json_extract(value_json,'$.deliveredAt') AS delivered_at FROM ${this.recordsSource}
      WHERE collection='heldDeliveries' AND json_extract(value_json,'$.conversationId')=?
        AND json_extract(value_json,'$.state')='delivered'
    `);
    try {
      let latest: number | null = null;
      for (const id of this.inventoryIdentities(conversationId)) {
        for (const row of statement.iterate(id)) {
          const time = row.delivered_at ? Date.parse(row.delivered_at) : NaN;
          if (Number.isFinite(time) && (latest === null || time > latest)) latest = time;
        }
      }
      return latest;
    } finally { statement.finalize(); }
  }

  inventoryPathOwner(path: string): string | undefined {
    return this.db.query<{ conversation_id: string }, [string]>(
      `${conversationPathSql(this.recordsSource)} LIMIT 1`).get(path)?.conversation_id;
  }

  inventoryPathAccountId(path: string, engine: string): string | null {
    const account = this.db.query<{ account_id: string | null; row_order: number }, [string, string, string]>(`
      SELECT r.row_order, COALESCE((
        SELECT NULLIF(json_extract(g.value,'$.accountId'),'') FROM json_each(r.value_json,'$.generations') g
        WHERE json_extract(g.value,'$.path')=?1 LIMIT 1
      ), CASE WHEN EXISTS (SELECT 1 FROM json_each(r.value_json,'$.continuityPaths') WHERE value=?1)
        THEN NULLIF(json_extract(r.value_json,'$.generations[#-1].accountId'),'') END) AS account_id
      FROM ${this.recordsSource} r WHERE r.collection='conversations' AND r.row_key=?2
        AND json_extract(r.value_json,'$.engine')=?3
    `);
    const owners = this.stepStatement<{ conversation_id: string }, [string]>(
      "SELECT conversation_id FROM registry_conversation_paths WHERE path=?");
    let first: { account_id: string; row_order: number } | null = null;
    for (const { conversation_id } of owners.iterate(path)) {
      const row = account.get(path, conversation_id, engine);
      if (row?.account_id && (!first || row.row_order < first.row_order)) first = { account_id: row.account_id, row_order: row.row_order };
    }
    if (first) return first.account_id;
    return this.db.query<{ account_id: string | null }, [string, string]>(`
      SELECT json_extract(value_json,'$.accountId') AS account_id FROM ${this.recordsSource}
      WHERE collection='receipts' AND json_extract(value_json,'$.artifactPath')=?
        AND json_extract(value_json,'$.engine')=? ORDER BY row_order LIMIT 1
    `).get(path, engine)?.account_id ?? null;
  }

  inventoryPathIsAmbiguous(path: string): boolean {
    return this.db.query("SELECT 1 FROM registry_conversation_paths WHERE path=? LIMIT 1 OFFSET 1").get(path) !== null;
  }

  inventoryNativeOwnerIsAmbiguous(entryKey: string): boolean {
    return this.db.query(`SELECT DISTINCT conversation_id FROM registry_generation_identities
      WHERE entry_key=? LIMIT 1 OFFSET 1`).get(entryKey) !== null;
  }

  inventoryForkSource(threadId: string): string | undefined {
    const nativeKey = `codex:${threadId.toLowerCase()}`;
    const native = this.db.query<{ conversation_id: string }, [string]>(`
      SELECT conversation_id FROM (
        SELECT i.conversation_id, (SELECT r.row_order FROM ${this.recordsSource} r
          WHERE r.collection='conversations' AND r.row_key=i.conversation_id) AS row_order
        FROM registry_generation_identities i WHERE i.entry_key=?
      ) WHERE row_order IS NOT NULL ORDER BY row_order DESC LIMIT 1
    `).get(nativeKey);
    if (native) return native.conversation_id;
    return this.db.query<{ conversation_id: string }, [string]>(`
      SELECT conversation_id FROM (
        SELECT p.conversation_id, (SELECT r.row_order FROM ${this.recordsSource} r
          WHERE r.collection='conversations' AND r.row_key=p.conversation_id
            AND json_extract(r.value_json,'$.engine')='codex') AS row_order
        FROM registry_conversation_paths p
        WHERE lower(substr(p.path,-42,36))=? AND substr(p.path,-6)='.jsonl'
      ) WHERE row_order IS NOT NULL ORDER BY row_order LIMIT 1
    `).get(threadId.toLowerCase())?.conversation_id;
  }

  /** References changed by a provisional adoption. Each cursor advances
   * while the admitted SQLite transaction keeps the ownership proof stable. */
  *inventoryAdoptionReferencePages(id: string, target: string) {
    const conditions = {
      receipts: "json_extract(value_json,'$.conversationId')=?2 OR json_extract(value_json,'$.parentConversationId')=?2 OR json_extract(value_json,'$.launchProfile.parentConversationId')=?2",
      lineageEdges: "row_key=?2 OR json_extract(value_json,'$.parentConversationId')=?2 OR json_extract(value_json,'$.reviewsConversationId')=?2",
      memberships: "row_key=?2 OR EXISTS (SELECT 1 FROM json_each(value_json) WHERE json_extract(value,'$.parentConversationId')=?2)",
      heldDeliveries: "json_extract(value_json,'$.conversationId')=?2",
      deliveryOperationOwners: "json_extract(value_json,'$.conversationId')=?2",
      entries: "json_extract(value_json,'$.launchProfile.parentConversationId')=?2",
      conversations: "EXISTS (SELECT 1 FROM json_each(value_json,'$.generations') WHERE json_extract(value,'$.launchProfile.parentConversationId')=?2)",
      conversationAliases: "json_extract(value_json,'$')=?2",
    };
    // Merge the two identity rows together before visiting incoming edges.
    const identityRows = this.db.query<{ row_key: string }, [string, string, string]>(`
      SELECT row_key FROM ${this.recordsSource} WHERE collection=? AND row_key IN (?,?) ORDER BY row_order
    `);
    yield {
      lineageEdges: identityRows.all("lineageEdges", id, target).map(row => row.row_key),
      memberships: identityRows.all("memberships", id, target).map(row => row.row_key),
    };
    for (const collection of Object.keys(conditions) as (keyof typeof conditions)[]) {
      const skipIdentity = collection === "lineageEdges" || collection === "memberships" ? "AND row_key NOT IN (?2,?4)" : "AND ?4 IS NOT NULL";
      const select = this.db.query<{ row_key: string }, [string, string, string, string]>(`
        SELECT row_key FROM ${this.recordsSource} WHERE collection=?1 AND (${conditions[collection]})
          AND row_key>?3 ${skipIdentity} ORDER BY row_key LIMIT 32
      `);
      let after = "";
      for (;;) {
        const keys = select.all(collection, id, after, target).map(row => row.row_key);
        if (!keys.length) break;
        yield { [collection]: keys };
        after = keys.at(-1)!;
      }
    }
  }

  reaperKeys(kind: "uncertain" | "initial" | "structured" | "starting" | "open" | "intents", after: string, limit: number): string[] {
    const [collection, predicate] = {
      uncertain: ["heldDeliveries", "json_extract(value_json,'$.state')='delivery-uncertain'"],
      initial: ["heldDeliveries", `json_extract(value_json,'$.clientMessageId') GLOB 'spawn_*'
        AND EXISTS (SELECT 1 FROM ${this.recordsSource} s WHERE s.collection='receipts'
          AND s.row_key=substr(json_extract(r.value_json,'$.clientMessageId'),7)
          AND json_extract(s.value_json,'$.purpose')='launch'
          AND ((json_extract(r.value_json,'$.state')='failed'
            AND json_extract(s.value_json,'$.state') NOT IN ('completed','failed','conflicted'))
          OR (COALESCE(json_extract(r.value_json,'$.attempts'),0)=0
            AND json_extract(r.value_json,'$.state') IN ('held','assigned')
            AND json_extract(s.value_json,'$.state') IN ('failed','conflicted'))))`],
      structured: ["entries", "json_type(value_json,'$.structuredHost.process')='object'"],
      starting: ["entries", "json_extract(value_json,'$.status')='starting'"],
      open: ["receipts", "json_extract(value_json,'$.state') IN ('starting','pane-bound','host-verified','prompt-delivered','path-pending')"],
      intents: ["migrationIntents", `json_extract(value_json,'$.state') IN ('draining','stopped','complete')
        AND (json_extract(value_json,'$.state')='draining' OR json_type(value_json,'$.stopSweep')='object'
          OR EXISTS (SELECT 1 FROM registry_hot_rows c WHERE c.collection='conversations'
            AND json_extract(c.value_json,'$.migration.intentId')=+r.row_key
            AND json_extract(c.value_json,'$.migration.phase')='rolled-back'))`],
    }[kind];
    return this.db.query<{ row_key: string }, [string, string, number]>(`
      SELECT row_key FROM ${kind === "initial" ? this.recordsSource : "registry_hot_rows"} r
      WHERE collection=? AND row_key>? AND (${predicate}) ORDER BY row_key LIMIT ?
    `).all(collection!, after, limit).map(row => row.row_key);
  }

  *reaperMatchingKeys(collection: RowCollection, filter: RegistryKeyFilter, states?: readonly string[]): Generator<string> {
    let after = "";
    const values = typeof filter.value === "string" ? [filter.value] : filter.value;
    if (!values.length) return;
    const page = this.db.query<{ row_key: string }, (string | number)[]>(`
      SELECT row_key FROM ${this.recordsSource} WHERE collection=? AND row_key>?
        AND ${lookupSql(filter.field)} IN (${values.map(() => "?").join(",")})
        ${states ? `AND json_extract(value_json,'${collection === "entries" ? "$.status" : "$.state"}') IN (${states.map(() => "?").join(",")})` : ""}
      ORDER BY row_key LIMIT 32`);
    for (;;) {
      const keys = page.all(collection, after, ...values, ...(states ?? [])).map(row => row.row_key);
      if (keys.length === 0) return;
      yield* keys;
      after = keys.at(-1)!;
    }
  }

  reaperReceiptHasLiveness(launchId: string): boolean {
    return this.db.query("SELECT 1 FROM registry_liveness_receipts WHERE row_key=?").get(launchId) !== null;
  }

  reaperHasStartingReceipt(artifactPath: string, key: SessionKey): boolean {
    return this.db.query(`SELECT 1 FROM ${this.recordsSource} WHERE collection='receipts'
      AND json_extract(value_json,'$.artifactPath')=? LIMIT 1`).get(artifactPath) !== null
      || this.db.query(`SELECT 1 FROM ${this.recordsSource} WHERE collection='receipts'
        AND json_extract(value_json,'$.key.sessionId')=? AND json_extract(value_json,'$.key.engine')=? LIMIT 1`)
        .get(key.sessionId, key.engine) !== null;
  }

  inventoryHasWorkerLaunchPrompt(path: string): boolean {
    return this.db.query(`SELECT 1 FROM ${this.recordsSource} WHERE collection='receipts'
      AND json_extract(value_json,'$.artifactPath')=? AND json_extract(value_json,'$.state')='completed'
      AND COALESCE(json_extract(value_json,'$.purpose'),'launch')='launch'
      AND COALESCE(json_extract(value_json,'$.launchProfile.role'),'worker')='worker' LIMIT 1`).get(path) !== null;
  }

  /** Hygiene probes may visit several witnesses but only the selected row
   * belongs to the write set. Decode such witnesses outside the write cache. */
  reaperRow<C extends RowCollection>(collection: C, key: string): RegistryFile[C][string] | undefined {
    const row = this.db.query<Pick<StoredRow, "row_key" | "value_json">, [string, string]>(`
      SELECT row_key,value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`).get(collection, key);
    if (!row) return undefined;
    this.onRowPayloadRead?.(collection, 1);
    const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {} };
    input[collection] = { [key]: this.parseRow(collection, key, row.value_json, false) };
    return this.normalize(input)[collection][key] as RegistryFile[C][string] | undefined;
  }

  inventoryAwaitsResume(conversationId: string): boolean {
    const statement = this.db.query(`
      SELECT 1 FROM ${this.recordsSource}
      WHERE collection='receipts' AND json_extract(value_json,'$.conversationId')=?
        AND json_extract(value_json,'$.purpose')='resume-successor'
        AND json_extract(value_json,'$.state') IS NOT 'failed'
        AND (json_extract(value_json,'$.state') IS NOT 'completed'
          OR json_type(value_json,'$.resumeSourcePath') IS NOT 'text'
          OR json_extract(value_json,'$.artifactPath')=json_extract(value_json,'$.resumeSourcePath'))
      LIMIT 1
    `);
    for (const id of this.inventoryIdentities(conversationId)) {
      if (statement.get(id)) return true;
    }
    return false;
  }

  inventoryMigrationReceipt(path: string, engine: string): string | undefined {
    return this.db.query<{ row_key: string }, [string, string]>(`
      SELECT row_key FROM registry_rows WHERE collection='receipts'
        AND json_extract(value_json,'$.artifactPath')=? AND json_extract(value_json,'$.engine')=?
        AND json_extract(value_json,'$.purpose')='migration-successor'
        AND json_extract(value_json,'$.state') IS NOT 'failed'
        AND json_extract(value_json,'$.state') IS NOT 'conflicted'
      ORDER BY row_order LIMIT 1
    `).get(path, engine)?.row_key;
  }

  inventoryPendingArtifactReceipts(path: string, engine: string, limit: number): string[] {
    return this.db.query<{ row_key: string }, [string, string, number]>(`
      SELECT row_key FROM registry_rows WHERE collection='receipts'
        AND json_extract(value_json,'$.artifactPath')=? AND json_extract(value_json,'$.engine')=?
        AND json_extract(value_json,'$.transport')='structured'
        AND json_extract(value_json,'$.artifactLifecycle') IS NOT 'materialized'
      ORDER BY row_order LIMIT ?
    `).all(path, engine, limit).map(row => row.row_key);
  }

  inventoryHasActiveHost(path: string): boolean {
    const statement = this.db.prepare<Pick<StoredRow, "row_key" | "value_json">, [string]>(`
      SELECT row_key,value_json FROM registry_rows WHERE collection='entries'
        AND json_extract(value_json,'$.artifactPath')=?
        AND json_extract(value_json,'$.status') IN ('starting','live','idle','handoff')
    `);
    try {
      for (const row of statement.iterate(path)) {
        this.onRowPayloadRead?.("entries", 1);
        this.onRowPayloadParse?.("entries", 1);
        const entry = this.normalizePartial({ version: 2, receipts: {},
          entries: { [row.row_key]: parseSqliteJson(row.value_json, this.db) } }).entries[row.row_key];
        if (entry && ["starting", "live", "idle", "handoff"].includes(entry.status)
          && (entry.host !== null || entry.structuredHost !== null)) return true;
      }
      return false;
    } finally { statement.finalize(); }
  }

  *inventoryStopSweeps(engine: string): IterableIterator<RegistryFile["migrationIntents"][string]> {
    const statement = this.db.prepare<Pick<StoredRow, "value_json">, [string]>(`
      SELECT value_json FROM registry_rows WHERE collection='migrationIntents'
        AND json_extract(value_json,'$.state')='stopped'
        AND json_extract(value_json,'$.engine')=?
        AND json_type(value_json,'$.stopSweep.optOut')='true'
      ORDER BY row_order
    `);
    try {
      for (const row of statement.iterate(engine)) {
        yield parseSqliteJson(row.value_json, this.db) as RegistryFile["migrationIntents"][string];
      }
    } finally { statement.finalize(); }
  }

  inventoryHasRecentPathPending(observedAt: number, windowMs: number): boolean {
    const statement = this.db.prepare<{ started_at: string | null }, []>(`
      SELECT json_extract(value_json,'$.pathCorrelation.startedAt') AS started_at
      FROM registry_rows WHERE collection='receipts'
        AND json_extract(value_json,'$.state')='path-pending'
        AND json_extract(value_json,'$.engine')='codex'
        AND json_type(value_json,'$.artifactPath')='null'
    `);
    try {
      for (const row of statement.iterate()) {
        const startedAt = row.started_at ? Date.parse(row.started_at) : NaN;
        if (observedAt >= startedAt - 1_000 && observedAt <= startedAt + windowMs) return true;
      }
      return false;
    } finally { statement.finalize(); }
  }

  inventoryPathPendingStamp(): string {
    const statement = this.db.prepare<{ input: string }, []>(`
      SELECT json_array(row_key, json_extract(value_json,'$.accountId'),
        json_extract(value_json,'$.pathCorrelation')) AS input
      FROM registry_rows WHERE collection='receipts'
        AND json_extract(value_json,'$.state')='path-pending'
        AND json_extract(value_json,'$.engine')='codex'
        AND json_type(value_json,'$.artifactPath')='null'
      ORDER BY row_key
    `);
    const digest = crypto.createHash("sha256");
    try {
      for (const row of statement.iterate()) digest.update(row.input);
      return digest.digest("hex");
    } finally { statement.finalize(); }
  }

  /** A bounded indexed selection used where even counting retained rows must
   * stop at the caller's refusal threshold. It reads row keys only. */
  private matchingRowKeysBounded(collection: RowCollection, filters: readonly RegistryKeyFilter[], limit: number, unbounded = false): string[] {
    if (limit <= 0) return [];
    const clauses = filters.map(({ field, value }) => {
      const values = typeof value === "string" ? [value] : [...new Set(value)];
      return { field, values };
    }).filter(filter => filter.values.length);
    if (filters.length !== clauses.length) return [];
    // The partial indexes cover pending custody and return keys only.
    // Express the null predicate directly so SQLite can use the partial index.
    if (collection === "deliveryOperationOwners"
      && clauses.some(({ field, values }) => field === "custodyState" && values.length === 1 && values[0] === "pending")) {
      // Only use the conversationId-leading partial index for unbounded pending scans:
      // bounded queries need the row_order index for early stop without a temp B-tree sort.
      if (unbounded && clauses.length === 1 && this.pendingDeliveryOwnerOriginIndexReady) {
        return this.db.query<{ row_key: string }, [number]>(`SELECT row_key FROM registry_rows INDEXED BY registry_pending_delivery_owner_origin
          WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState') IS NULL
          ORDER BY row_order LIMIT ?`).all(limit).map(row => row.row_key);
      }
      if (clauses.length === 2) {
        const identity = clauses.find(({ field }) => field === "conversationId" || field === "runtimeConversationId");
        if (identity) {
          const index = identity.field === "conversationId" ? "registry_pending_delivery_owner_origin" : "registry_pending_delivery_owner_runtime";
          const placeholders = identity.values.map(() => "?").join(",");
          return this.db.query<{ row_key: string }, (string | number)[]>(`SELECT row_key FROM registry_rows INDEXED BY ${index}
            WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState') IS NULL
              AND ${lookupSql(identity.field)} IN (${placeholders})
            ORDER BY row_order LIMIT ?`).all(...identity.values, limit).map(row => row.row_key);
        }
      }
    }
    const messageAndRecipient = clauses.some(filter => filter.field === "clientMessageId")
      && clauses.some(filter => filter.field === "conversationId");
    const indexedBy = messageAndRecipient
      ? `registry_lookup_clientMessageId_conversationId_${collection}`
      : clauses.length && clauses[0]!.field !== "custodyState"
      ? `registry_lookup_${clauses[0]!.field.replaceAll(".", "_")}` + (clauses[0]!.field === "clientMessageId" ? `_${collection}` : "")
      : "registry_rows_collection_order";
    const where = [messageAndRecipient ? `collection='${collection}'` : "collection=?", ...clauses.map(filter =>
      `${lookupSql(filter.field)} IN (${filter.values.map(() => "?").join(",")})`)].join(" AND ");
    const args: (string | number)[] = [...(messageAndRecipient ? [] : [collection]), ...clauses.flatMap(filter => filter.values)];
    const claimOwner = collection === "receipts" && clauses.length === 3
      && ["conversationId", "engine", "state"].every(field => clauses.some(filter => filter.field === field && filter.values.length === 1));
    // Admission also runs before startup has prepared recovery indexes.
    const forceIndex = !clauses.length || messageAndRecipient
      && this.db.query("SELECT 1 FROM sqlite_master WHERE type='index' AND name=?").get(indexedBy);
    const tableHint = claimOwner ? " INDEXED BY registry_receipt_claim_owner" : forceIndex ? ` INDEXED BY ${indexedBy}` : "";
    return this.db.query<{ row_key: string }, (string | number)[]>(`SELECT row_key FROM registry_rows${tableHint}
      WHERE ${where} ORDER BY row_order LIMIT ?`).all(...args, limit).map(row => row.row_key);
  }

  /** Each state has a keyset index. Read the failure clock from the
   * matching owner, never from reservation creation. A missing or
   * contradictory owner cannot justify postponing the reservation. */
  terminalDeliveryHeaders(after: string, limit: number) {
    const keys = this.rowKeyPage("heldDeliveries", after, Math.max(1, Math.min(256, limit)),
      { field: "state", value: ["delivery-uncertain", "failed"] });
    if (!keys.length) return [];
    const operation = `CASE WHEN coalesce(json_extract(d.value_json,'$.command.operationId'),'') IN ('',0)
      THEN d.row_key ELSE json_extract(d.value_json,'$.command.operationId') END`;
    return this.db.query<{ id: string; operationId: string; conversationId: ViewerConversationId;
      state: HeldDelivery["state"]; settledAt: string | null; transcriptMissing: number }, string[]>(`
      SELECT d.row_key AS id, ${operation} AS operationId,
        CASE WHEN json_extract(d.value_json,'$.error')=? THEN 1 ELSE 0 END AS transcriptMissing,
        json_extract(d.value_json,'$.conversationId') AS conversationId, json_extract(d.value_json,'$.state') AS state,
        CASE WHEN json_extract(o.value_json,'$.deliveryId')=d.row_key
          AND json_extract(d.value_json,'$.state')='failed'
          AND (json_extract(o.value_json,'$.terminalState')='failed'
            OR json_extract(o.value_json,'$.requestDigest')=json_extract(d.value_json,'$.requestDigest'))
          AND coalesce(json_extract(o.value_json,'$.terminalState'),'')<>'delivered'
          AND json_type(o.value_json,'$.settledAt')='text'
          THEN json_extract(o.value_json,'$.settledAt') END AS settledAt
      FROM registry_rows d LEFT JOIN registry_rows o ON o.collection='deliveryOperationOwners' AND o.row_key=${operation}
      WHERE d.collection='heldDeliveries' AND d.row_key IN (${keys.map(() => "?").join(",")})
      ORDER BY d.row_key`).all(MISSING_DELIVERY_TRANSCRIPT, ...keys);
  }

  /** Seek the insertion tail independently of the held-state page. A long
      history of settled sends must neither hide a stuck send nor be decoded. */
  recentDeliveryKeys(limit: number): string[] {
    return this.db.query<{ row_key: string }, [number]>(
      "SELECT row_key FROM registry_rows WHERE collection='heldDeliveries' ORDER BY row_order DESC LIMIT ?",
    ).all(limit).map(row => row.row_key);
  }

  /** One seek per filter value; limit before merging, decoding or sorting.
   * registry_rows includes current archived rows, so predecessor writers and
   * hot/archive moves keep this selection complete. */
  private rowKeyPage(collection: RowCollection, after: string, limit: number, filter?: RegistryKeyFilter): string[] {
    const values = filter ? typeof filter.value === "string" ? [filter.value] : [...new Set(filter.value)] : [null];
    const keys = values.flatMap(value => this.db.query<{ row_key: string }, (string | number)[]>(
      `SELECT row_key FROM registry_rows WHERE collection=?
       ${filter ? `AND ${lookupSql(filter.field)}=?` : ""}
       AND row_key>? ORDER BY row_key LIMIT ?`,
    ).all(collection, ...(value === null ? [] : [value]), after, limit).map(row => row.row_key));
    return [...new Set(keys)].sort().slice(0, limit);
  }

  /** Explicit recovery of a legacy pipeline's lost request counter. Select
      identities from the client-id index before hydrating any receipt bodies.
      registry_rows also retains the current versions of archived receipts. */
  pipelineSpawnHistoryKeys(base: string): string[] {
    const { sql, values } = pipelineSpawnHistorySelection(base);
    return this.db.query<{ row_key: string }, string[]>(sql).all(...values).map(row => row.row_key);
  }

  /** Current hot and archived receipts share this index. Callers limit keys
      before loading bodies, and cursor seeks remain ordered by receipt key. */
  launchSetupKeys(selection: { after: string; limit: number }): string[] {
    const index = this.options.readOnly || this.options.allowArchiveMigration === false ? "" : " INDEXED BY registry_launch_setup_by_key_v3";
    return this.db.query<{ row_key: string }, (string | number)[]>(`SELECT row_key
      FROM registry_rows${index} WHERE ${launchSetupRows}
      AND row_key>? ORDER BY row_key LIMIT ?`)
      .all(selection.after, selection.limit).map(row => row.row_key);
  }

  /** Exact persisted bytes for an approval or a backup comparison. */
  resumeSetupRow(launchId: string): string | null {
    return this.db.query<{ value_json: string }, [string]>(
      `SELECT value_json FROM ${this.recordsSource} WHERE collection='receipts' AND row_key=?`,
    ).get(launchId)?.value_json ?? null;
  }

  /** Uses the same admitted writer and update triggers as the serving registry.
   *  Housekeeping and unrelated projections belong to the serving writer.
   */
  settleAttestedResumeSetup<T>(
    launchId: string,
    decide: (current: string | null, revision: number) => { result: T; replacement?: string },
  ): T {
    if (!this.options.existingWriter || this.options.readOnly || !this.changesReady)
      throw new Error("initialized maintenance writer required");
    const written = this.tryWriter(() => {
      const revision = Number(this.meta("revision"));
      if (!Number.isSafeInteger(revision) || revision < 1 || revision >= Number.MAX_SAFE_INTEGER)
        throw new Error("registry revision unavailable");
      const current = this.resumeSetupRow(launchId);
      const { result, replacement } = decide(current, revision);
      if (replacement === undefined) return result;
      const hot = this.db.query<{ value_json: string }, [string]>(
        "SELECT value_json FROM registry_rows WHERE collection='receipts' AND row_key=?",
      ).get(launchId);
      if (!hot || hot.value_json !== current) throw new Error("expected an active registry receipt");
      this.upsertRow("receipts", launchId, replacement);
      this.setMeta("revision", String(revision + 1));
      this.db.exec("COMMIT");
      this.writerHeld = false;
      return result;
    });
    if (!written.acquired) throw new Error("agent registry writer busy");
    return written.value;
  }

  /** Launch-bound and conversation-bound work must already be terminal. A
   *  resume receipt can be the durable owner of accepted input even when that
   *  input was admitted under another operation id or a historical alias. */
  resumeSetupHasActiveDelivery(launchId: string, conversationId: string): boolean {
    return !!this.db.query(`WITH RECURSIVE conversation_ids(id) AS (
        SELECT ?1
        UNION
        SELECT a.row_key FROM registry_rows AS a JOIN conversation_ids AS c
          ON json_extract(a.value_json,'$')=c.id WHERE a.collection='conversationAliases'
        UNION
        SELECT json_extract(a.value_json,'$') FROM registry_rows AS a JOIN conversation_ids AS c
          ON a.row_key=c.id WHERE a.collection='conversationAliases'
      )
      SELECT 1 FROM registry_liveness_entries AS e CROSS JOIN registry_rows AS r
        ON r.collection='entries' AND r.row_key=e.row_key
      WHERE json_extract(r.value_json,'$.structuredHostOperationId')=?2
      UNION ALL SELECT 1 FROM registry_rows WHERE collection='heldDeliveries' AND row_key=?3
        AND COALESCE(json_extract(value_json,'$.state'),'') NOT IN ('delivered','failed')
      UNION ALL SELECT 1 FROM registry_rows WHERE collection='heldDeliveries'
        AND json_extract(value_json,'$.command.operationId')=?4
        AND COALESCE(json_extract(value_json,'$.state'),'') NOT IN ('delivered','failed')
      UNION ALL SELECT 1 FROM registry_rows WHERE collection='deliveryOperationOwners' AND row_key=?4
        AND COALESCE(json_extract(value_json,'$.terminalState'),'') NOT IN ('delivered','failed')
      UNION ALL SELECT 1 FROM registry_rows AS d WHERE d.collection='heldDeliveries'
        AND (json_extract(d.value_json,'$.conversationId') IN (SELECT id FROM conversation_ids)
          OR json_extract(d.value_json,'$.runtimeConversationId') IN (SELECT id FROM conversation_ids))
        AND COALESCE(json_extract(d.value_json,'$.state'),'') NOT IN ('delivered','failed')
      UNION ALL SELECT 1 FROM registry_rows AS o WHERE o.collection='deliveryOperationOwners'
        AND (json_extract(o.value_json,'$.conversationId') IN (SELECT id FROM conversation_ids)
          OR json_extract(o.value_json,'$.runtimeConversationId') IN (SELECT id FROM conversation_ids))
        AND COALESCE(json_extract(o.value_json,'$.terminalState'),'') NOT IN ('delivered','failed')
      LIMIT 1`).get(conversationId, launchId, `spawn_${launchId}`, `spawn_message_${launchId}`);
  }

  pendingOperatorLaunchWakes(limit: number): { launchId: string; conversationId: string; project: string }[] {
    const select = (hint: string) => this.db.query<{ launchId: string; conversationId: string; project: string }, [number]>(`
      SELECT row_key AS launchId, json_extract(value_json,'$.conversationId') AS conversationId,
        json_extract(value_json,'$.operatorLaunchWake.project') AS project
      FROM registry_rows${hint} WHERE ${pendingOperatorLaunch} ORDER BY ${operatorLaunchWakeOrder} LIMIT ?
    `).all(limit);
    // SQLite can otherwise sort every receipt even for an empty outbox.
    // Let preparation check the hint, including on older read-only files.
    try {
      return select(" INDEXED BY registry_operator_launch_wakes");
    } catch (error) {
      if (!(error instanceof Error) || (error.message !== "no such index: registry_operator_launch_wakes"
        && error.message !== "no query solution")) throw error;
      return select("");
    }
  }

  /** Diagnostic attribution needs one client id, including a conserving
      owner fallback, without materializing retained receipt bodies. */
  spawnDiagnosticAttempt(launchId?: string, conversationId?: string): string | undefined {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const mapped = this.changesReady && this.db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_records'")
        .get()?.sql.includes("a.collection=c.collection AND a.row_key=c.row_key");
      const first = (predicate: (alias: string) => string, values: string[], ordered = true) => this.db.query<{ attempt: string | null }, string[]>(mapped
        ? `SELECT attempt,row_order FROM (
            SELECT json_extract(r.value_json,'$.clientAttemptId') AS attempt,r.row_order FROM registry_hot_rows r
              WHERE r.collection='receipts' AND ${predicate("r")}
            UNION ALL SELECT json_extract(a.value_json,'$.clientAttemptId') AS attempt,a.row_order
              FROM registry_archive a CROSS JOIN registry_cold c
              WHERE a.collection='receipts' AND ${predicate("a")}
                AND c.collection=a.collection AND c.row_key=a.row_key AND c.archive_id=a.id
          ) ${ordered ? "ORDER BY row_order" : ""} LIMIT 1`
        : `SELECT json_extract(r.value_json,'$.clientAttemptId') AS attempt FROM ${this.recordsSource} r
            WHERE r.collection='receipts' AND ${predicate("r")} ${ordered ? "ORDER BY r.row_order" : ""} LIMIT 1`)
        .get(...values, ...(mapped ? values : []));
      const attributed = launchId !== undefined ? first(alias => `${alias}.row_key=?`, [launchId])
        : conversationId ? first(alias => `json_extract(${alias}.value_json,'$.conversationId')=?`, [conversationId]) : undefined;
      const owner = attributed ?? first(alias => `json_extract(${alias}.value_json,'$.clientAttemptId')>=?
        AND json_extract(${alias}.value_json,'$.clientAttemptId')<?`, ["relay-owner-", "relay-owner."], false);
      if (ownsTransaction) this.db.exec("COMMIT");
      return typeof owner?.attempt === "string" && owner.attempt.startsWith("relay-owner-") ? owner.attempt : undefined;
    } catch (error) {
      if (ownsTransaction) { try { this.db.exec("ROLLBACK"); } catch { /* No open transaction. */ } }
      throw error;
    }
  }

  /** The adapter records a restart boundary without asking a wedged Viewer.
      Only this owner's host identities and existing message keys escape. */
  retirementEvidence(owner: string) {
    return this.read(file => {
      const indexed = this.db.query("SELECT 1 FROM sqlite_master WHERE name='registry_liveness_entries'").get();
      const keys = this.db.query<{ row_key: string }, [string]>(`SELECT r.row_key FROM registry_rows r
        ${indexed ? "JOIN registry_liveness_entries e ON e.row_key=r.row_key" : ""}
        WHERE r.collection='entries' AND json_extract(r.value_json,'$.claimOwner')=?`).all(owner);
      const hosts = keys.map(({ row_key: key }) => {
        const entry = file.entries[key]!;
        return { key: entry.key, claimOwner: entry.claimOwner, claimEpoch: entry.claimEpoch,
          process: entry.structuredHost?.process ?? null, turnRef: entry.structuredHost?.activeTurnRef ?? null,
          operationId: entry.structuredHostOperationId ?? null, artifactPath: entry.artifactPath };
      });
      const conversations = new Set(hosts.flatMap(host => registryConversationsForPath(file, host.artifactPath).map(row => row.id)));
      const deliveries = [...conversations].flatMap(id => registryRowsMatching(file, "heldDeliveries", "conversationId", id))
        .map(row => ({ id: row.id, conversationId: row.conversationId, operationId: row.command.operationId,
          clientMessageId: row.clientMessageId, state: row.state }));
      const launches = registryRowsMatching(file, "receipts", "state", ["starting", "path-pending", "pane-bound", "host-verified", "prompt-delivered"])
        .filter(row => conversations.has(row.conversationId))
        .map(row => ({ launchId: row.launchId, conversationId: row.conversationId, state: row.state }));
      // Lazy transaction rows contain proxies; serialize only the selected
      // scalar evidence before the transaction ends.
      return parseSqliteJson(JSON.stringify({ hosts, deliveries, launches }), this.db) as { hosts: typeof hosts; deliveries: typeof deliveries; launches: typeof launches };
    });
  }

  /** Disjoint ranges use the status index and retain unknown or absent
      statuses, which the memory planner has always counted as active. */
  memoryPlanningEntryKeys(): string[] {
    const status = "json_extract(value_json,'$.status')";
    const ranges = [`${status}<'dead'`, `${status}>'dead' AND ${status}<'unhosted'`,
      `${status}>'unhosted'`, `${status} IS ?`];
    const sql = ranges.map(predicate => `SELECT row_key FROM ${this.recordsSource}
      WHERE collection='entries' AND ${predicate}`).join(" UNION ALL ");
    // A bound null retains the archive status-index seek; a literal IS NULL
    // made SQLite walk the entire cold mapping before testing archive JSON.
    return this.db.query<{ row_key: string }, [null]>(sql).all(null).map(row => row.row_key);
  }

  /** Called inside the keyed reader's transaction. Preserve collection order
      across the session and artifact fallback without loading other rows. */
  conversationKeysForHost(entryKey: string, artifactPath: string): string[] | undefined {
    if (!this.changesReady || !this.generationIdentitiesReady) return undefined;
    return this.db.query<{ conversation_id: string }, [string, string]>(`SELECT conversation_id FROM (
      SELECT i.conversation_id, (SELECT r.row_order FROM ${this.recordsSource} r
        WHERE r.collection='conversations' AND r.row_key=i.conversation_id) AS row_order
      FROM (SELECT conversation_id FROM registry_generation_identities WHERE entry_key=?
        UNION SELECT conversation_id FROM registry_conversation_paths WHERE path=?) i)
      WHERE row_order IS NOT NULL ORDER BY row_order`).all(entryKey, artifactPath).map(row => row.conversation_id);
  }

  terminationRevision(): string {
    return `sqlite:${databaseFileIdentity(this.filename)}:${this.revision()}:${this.changeId()}`;
  }

  failedAccountMigrationIds(): string[] {
    const source = this.changesReady ? "registry_hot_rows" : "registry_rows";
    const rows = this.db.query<{ id: string }, []>(`SELECT json_extract(value_json,'$.migration.intentId') AS id
      FROM ${source} WHERE collection='conversations'
      AND json_extract(value_json,'$.migration.phase')='failed-recoverable'`).all();
    return [...new Set(rows.map(row => row.id))];
  }

  accountMigrationPhaseCounts(id: string) {
    const source = this.changesReady ? "registry_hot_rows" : "registry_rows";
    return this.db.query<{ phase: string; count: number }, [string]>(`
      SELECT json_extract(value_json,'$.migration.phase') AS phase, count(*) AS count
      FROM ${source} WHERE collection='conversations'
        AND json_extract(value_json,'$.migration.intentId')=?
      GROUP BY phase`).all(id);
  }

  /** A scalar predicate for held history; no conversation body or grants are
   * reconstructed just to discover a parked failure. */
  conversationMigrationPhase(id: string): string | null {
    return this.db.query<{ phase: string | null }, [string]>(`SELECT json_extract(value_json,'$.migration.phase') AS phase
      FROM registry_rows WHERE collection='conversations' AND row_key=?`).get(id)?.phase ?? null;
  }

  terminationIdentity(target: { conversationId?: string | null; path?: string | null }): {
    id: string; version: string; aliases: [string, string][];
  } | null {
    const aliases: [string, string][] = [];
    let id = target.conversationId;
    if (!id && target.path) {
      const matches = this.db.query<{ id: string }, [string]>(`SELECT conversation_id AS id
        FROM registry_termination_paths WHERE path=? LIMIT 2`).all(target.path);
      if (matches.length !== 1) return null;
      id = matches[0]!.id;
    }
    if (!id) return null;
    const seen = new Set<string>();
    for (let depth = 0; depth < SNAPSHOT_SPAWN_ALIAS_LIMIT; depth++) {
      if (seen.has(id)) return null;
      seen.add(id);
      const alias = this.db.query<{ value_json: string }, [string]>(`SELECT value_json FROM ${this.recordsSource}
        WHERE collection='conversationAliases' AND row_key=?`).get(id);
      if (!alias) {
        const row = this.db.query<{ version: string }, [string]>("SELECT version FROM registry_termination_versions WHERE id=?").get(id);
        return row ? { id, version: `sqlite:${databaseFileIdentity(this.filename)}:${row.version}`, aliases } : null;
      }
      const next: unknown = parseSqliteJson(alias.value_json, this.db);
      if (typeof next !== "string") return null;
      aliases.push([id, next]);
      id = next;
    }
    return null;
  }

  terminationPage(id: string, offset: number, limit: number): {
    snapshot: { entries: Record<string, AgentRegistryEntry>; conversations: Record<string, {
      id: string; engine: RegistryFile["conversations"][string]["engine"]; generations: { id: string; path: string }[];
    }> }; offset: number; totalGenerations: number; currentEvidence: unknown; nextOffset: number; complete: boolean;
  } {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const result: ReturnType<SqliteAgentRegistryStore["terminationPage"]>["snapshot"] = { entries: {}, conversations: {} };
      const metadata = this.db.query<{ engine: "codex" | "claude" | "copilot"; total: number; version: string }, [string]>(
        "SELECT engine,total,version FROM registry_termination_versions WHERE id=?").get(id);
      if (!metadata) throw new Error("termination conversation unavailable");
      const generations = this.db.query<{ id: string; path: string }, [string, number, number]>(
        `SELECT id,path FROM registry_termination_generations WHERE conversation_id=? AND ordinal>=? ORDER BY ordinal LIMIT ?`).all(id, offset, limit);
      result.conversations[id] = { id, engine: metadata.engine, generations };
      const readEntry = (row: { entry_key: string; metadata: string; survivors: number; exits: number }) => {
        const entry = parseSqliteJson(row.metadata, this.db) as AgentRegistryEntry;
        const identities = (source: string, length: number, wrap: boolean) => new Proxy([], {
          get: (_target, key) => {
            if (key === "length") return length;
            if (typeof key !== "string" || !/^(0|[1-9]\d*)$/.test(key)) return undefined;
            const identity = this.db.query<{ identity_json: string | null }, [string, string, number]>(
              "SELECT identity_json FROM registry_termination_identities WHERE entry_key=? AND source=? AND ordinal=?").get(row.entry_key, source, Number(key));
            const process = identity?.identity_json ? parseSqliteJson(identity.identity_json, this.db) : undefined;
            return wrap ? { process } : process;
          },
        });
        entry.structuredTerminationSurvivors = identities("survivors", row.survivors, false);
        entry.pendingHostExits = identities("exits", row.exits, true);
        result.entries[row.entry_key] = entry;
      };
      for (const generation of generations) {
        const row = this.db.query<{ entry_key: string; metadata: string; survivors: number; exits: number }, [string]>(
          "SELECT entry_key,metadata,survivors,exits FROM registry_termination_entries WHERE entry_key=?")
          .get(`${metadata.engine}:${generation.id}`);
        if (row) readEntry(row);
      }
      const generationEnd = Math.min(metadata.total, offset + generations.length);
      let nextOffset = generationEnd, complete = false;
      if (generationEnd === metadata.total) {
        // Extra path owners have their own indexed ordinal. The same cursor
        // traverses generations first, then these owners without OFFSET scans.
        const capacity = limit - generations.length;
        const owners = this.db.query<{ ordinal: number; entry_key: string }, [string, number, number]>(
          `SELECT ordinal,entry_key FROM registry_termination_owners
            WHERE conversation_id=? AND ordinal>? ORDER BY ordinal LIMIT ?`)
          .all(id, Math.max(0, offset - metadata.total), capacity + 1);
        for (const owner of owners.slice(0, capacity)) {
          const row = this.db.query<{ entry_key: string; metadata: string; survivors: number; exits: number }, [string]>(
            "SELECT entry_key,metadata,survivors,exits FROM registry_termination_entries WHERE entry_key=?").get(owner.entry_key);
          if (!row) throw new Error("termination owner unavailable");
          readEntry(row);
          nextOffset = metadata.total + owner.ordinal;
        }
        complete = owners.length <= capacity;
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return { snapshot: result, offset, totalGenerations: metadata.total,
        currentEvidence: `sqlite:${databaseFileIdentity(this.filename)}:${metadata.version}`, nextOffset, complete };
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* preserve the read failure */ }
      throw error;
    }
  }

  terminationPathMatches(id: string, pathname: string): boolean {
    return Boolean(this.db.query<{ present: number }, [string, string]>(
      "SELECT 1 AS present FROM registry_termination_paths WHERE conversation_id=? AND path=?").get(id, pathname));
  }

  /** A processless archive version stays processless after validation. Rows with grant
   * claims still go through admission each pass because their attestors can change. */
  readAgentStateProcessEntries(kinds: string[], copy: (entry: AgentRegistryEntry) => AgentRegistryEntry): AgentRegistryEntry[] {
    const cacheable = this.recordsSource === "registry_records" && !this.db.inTransaction;
    const reopens = this.databaseReopens;
    const next = new Map<string, number>();
    let schemaVersion: number | null = null;
    const entries = this.read(file => {
      // A migration can rewrite archive bodies while retaining their IDs. Pin the
      // schema generation to the same read transaction as the mappings and entries.
      if (cacheable) schemaVersion = this.db.query<{ schema_version: number }, []>("PRAGMA main.schema_version").get()!.schema_version;
      const previous = schemaVersion === this.processlessArchiveSchemaVersion ? this.processlessArchiveEntries : null;
      const keys = registryKeysMatching(file, "entries", "structuredHost.kind", kinds);
      const versions = new Map<string, number>();
      if (cacheable) {
        for (const row of this.db.query<{ row_key: string; archive_id: number }, []>(
          "SELECT row_key, archive_id FROM registry_cold WHERE collection='entries'").all()) {
          versions.set(row.row_key, row.archive_id);
        }
      }
      const selected: AgentRegistryEntry[] = [];
      for (const key of keys) {
        const id = versions.get(key);
        // Keep the first eligible keys in scan order. Overflow takes the ordinary row path.
        if (id !== undefined && next.size < PROCESSLESS_ARCHIVE_ENTRY_LIMIT
          && (previous?.get(key) === id || this.archivedEntryWithoutProcess(key, id))) {
          next.set(key, id);
          continue;
        }
        const entry = file.entries[key];
        if (entry?.structuredHost?.process) selected.push(entry);
      }
      return selected.map(copy);
    });
    if (cacheable && this.databaseReopens === reopens) {
      this.processlessArchiveEntries = next;
      this.processlessArchiveSchemaVersion = schemaVersion;
    }
    return entries;
  }

  private archivedEntryWithoutProcess(key: string, id: number): boolean {
    const stored = this.db.query<{ value_json: string }, [number, string]>(
      "SELECT value_json FROM registry_archive WHERE id=? AND collection='entries' AND row_key=?").get(id, key);
    if (!stored) return false;
    this.onRowPayloadRead?.("entries", 1);
    const raw = this.parseRow("entries", key, stored.value_json, false);
    if (rowClaimsBeyondBaselineGrant(raw)) return false;
    const entry = this.normalizePartial({ version: 2, entries: { [key]: raw }, receipts: {} }).entries[key];
    return !!entry && !entry.structuredHost?.process && !rowClaimsBeyondBaselineGrant(entry);
  }

  /** Pin a WAL view while selecting identities in slices. Nested read()
      calls borrow this transaction and release their lazy rows each page. */
  async withPagedReader(select: (reader: SqliteAgentRegistryStore) => Promise<void>): Promise<void> {
    const reader = new SqliteAgentRegistryStore(this.filename, { ...this.options, existingWriter: false, readOnly: true });
    try {
      beginRegistryTransaction(reader.db);
      try { await select(reader); }
      finally { reader.db.exec("ROLLBACK"); }
    } finally { reader.close(); }
  }

  read<T>(reader: (file: RegistryFile) => T, options: { skipColdKeyInitialization?: boolean } = {}): T {
    // A mutation consumes writer admission before calling its guard. Nested
    // readers borrow the open transaction; only its owner may end it.
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const skipColdKeyInitialization = options.skipColdKeyInitialization === true;
      if (this.changesReady && !skipColdKeyInitialization) this.refreshColdKeys();
      const result = reader(this.loadLazyInTransaction(true, !skipColdKeyInitialization, true, skipColdKeyInitialization).file);
      if (ownsTransaction) this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  }

  /** Retention only needs the rows named by one pending effect and its alias
      component. Keep this projection out of the generic lazy reader: an MCP
      grant on a selected row otherwise triggers its whole-registry fallback. */
  conversationRetentionSnapshot(conversationId: string): Pick<RegistryFile, "conversations" | "entries" | "receipts" | "conversationAliases"> {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const result: Pick<RegistryFile, "conversations" | "entries" | "receipts" | "conversationAliases"> = {
        conversations: {}, entries: {}, receipts: {}, conversationAliases: {},
      };
      const read = <C extends "conversations" | "entries" | "receipts" | "conversationAliases">(
        collection: C,
        key: string,
      ): RegistryFile[C][string] | undefined => {
        const stored = this.db.query<{ value_json: string }, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`,
        ).get(collection, key);
        this.onRowPayloadRead?.(collection, stored ? 1 : 0);
        if (!stored) return undefined;
        const parsed = this.parseRow(collection, key, stored.value_json, true);
        const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {}, [collection]: { [key]: parsed } };
        let row = (this.normalizePartial(input)[collection] as Record<string, unknown>)[key] as RegistryFile[C][string] | undefined;
        if (row && READER_GRANT_COLLECTIONS.has(collection) && rowClaimsBeyondBaselineGrant(row)) {
          row = this.decideStoredRow(collection, key, row) as RegistryFile[C][string];
        }
        return row;
      };
      const aliases = result.conversationAliases;
      const conversations = result.conversations;
      const entries = result.entries;
      const receipts = result.receipts;
      const seen = new Set<string>();
      let canonical = conversationId as ViewerConversationId;
      while (true) {
        const next = read("conversationAliases", canonical);
        if (typeof next !== "string") break;
        aliases[canonical] = next;
        if (seen.has(canonical)) { if (ownsTransaction) this.db.exec("COMMIT"); return result; }
        seen.add(canonical);
        canonical = next;
      }
      for (const id of new Set([conversationId, canonical])) {
        const conversation = read("conversations", id);
        if (!conversation) continue;
        conversations[id] = conversation;
        const generation = conversation.generations.at(-1);
        if (!generation) continue;
        const entryKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
        const entry = read("entries", entryKey);
        if (entry) entries[entryKey] = entry;
      }
      const identities = new Set([canonical]);
      const pending = [canonical];
      while (pending.length) {
        const target = pending.pop()!;
        for (const alias of this.matchingRowKeys("conversationAliases", "alias", [target])) {
          const aliasId = alias as ViewerConversationId;
          if (identities.has(aliasId)) continue;
          identities.add(aliasId);
          aliases[alias] = target;
          pending.push(aliasId);
        }
      }
      for (const key of this.matchingRowKeys("receipts", "conversationId", [...identities])) {
        const receipt = read("receipts", key);
        if (receipt) receipts[key] = receipt;
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* closed */ }
      throw error;
    }
  }

  /** One transaction and keyed row reads for the at-most-bounded spawn paths in
      a Viewer snapshot. No collection enumeration or whole snapshot occurs. */
  snapshotSpawns(launchIds: readonly string[]): SnapshotSpawnProjection {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const readRow = (collection: RowCollection, key: string): unknown => {
        const stored = this.db.query<Pick<StoredRow, "value_json">, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection = ? AND row_key = ?`,
        ).get(collection, key);
        this.onRowPayloadRead?.(collection, stored ? 1 : 0);
        return stored ? this.parseRow(collection, key, stored.value_json, true) : undefined;
      };
      const normalizeRow = <Collection extends "receipts" | "conversations" | "entries">(
        collection: Collection,
        key: string,
        value: unknown,
      ): RegistryFile[Collection][string] | undefined => {
        const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {} };
        input[collection] = { [key]: value };
        return this.normalize(input)[collection][key] as RegistryFile[Collection][string] | undefined;
      };
      const projection: SnapshotSpawnProjection = {};
      for (const launchId of new Set(launchIds)) {
        const rawReceipt = readRow("receipts", launchId);
        if (rawReceipt === undefined) continue;
        const receipt = normalizeRow("receipts", launchId, rawReceipt);
        if (!receipt) continue;

        const seen = new Set<string>();
        let conversationId: string = receipt.conversationId;
        let aliasLimitReached = false;
        while (!seen.has(conversationId) && seen.size < SNAPSHOT_SPAWN_ALIAS_LIMIT) {
          seen.add(conversationId);
          const alias = readRow("conversationAliases", conversationId);
          if (typeof alias !== "string" || !alias.startsWith("conversation_")) break;
          conversationId = alias;
          aliasLimitReached = seen.size === SNAPSHOT_SPAWN_ALIAS_LIMIT;
        }
        const rawConversation = aliasLimitReached ? undefined : readRow("conversations", conversationId);
        const conversation = rawConversation === undefined
          ? undefined
          : normalizeRow("conversations", conversationId, rawConversation);
        const needsLegacyTransportEvidence = receipt.state !== "completed"
          && receipt.transport === null
          && receipt.key !== null;
        const rawEntry = needsLegacyTransportEvidence && receipt.key
          ? readRow("entries", sessionKeyId(receipt.key))
          : undefined;
        const entry = receipt.key && rawEntry !== undefined
          ? normalizeRow("entries", sessionKeyId(receipt.key), rawEntry)
          : undefined;
        const identityPublished = identityMaterializationFence().allowsReceipt(receipt, { entry });
        projection[launchId] = {
          launchId: receipt.launchId,
          state: receipt.state,
          error: receipt.error,
          engine: receipt.engine,
          cwd: receipt.cwd,
          createdAt: receipt.createdAt,
          materializedPath: identityPublished
            ? conversation?.generations.at(-1)?.path ?? receipt.artifactPath
            : null,
        };
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return projection;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /**
   * One page of a seat's spawned children (#1465), in the order their lineage
   * edges were inserted, past `after`.
   *
   * Insertion order is what makes discovery keep pace with a seat that has
   * hundreds of children: the store assigns `row_order` monotonically, so a
   * child spawned after a sweep completed is exactly the next page, and no
   * sweep ever restarts from the beginning. The anchor is re-resolved by key
   * every time: an edge that was renumbered is followed at its current order,
   * and one that is gone restarts the sweep, which is idempotent for the
   * caller. `keys` reads the named edges instead, for a re-projection.
   */
  temporaryDataReceiptKeys(after: string, limit: number): string[] {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 32) throw new RangeError("invalid retention receipt page");
    // The records view includes current archived values. Seek each indexed
    // key source separately so ORDER BY never expands retained payloads.
    const hot = this.db.query<{ row_key: string }, [string, number]>(
      "SELECT row_key FROM registry_rows WHERE collection='receipts' AND row_key>? ORDER BY row_key LIMIT ?").all(after, limit);
    const cold = this.changesReady ? this.db.query<{ row_key: string }, [string, number]>(
      "SELECT row_key FROM registry_cold WHERE collection='receipts' AND row_key>? ORDER BY row_key LIMIT ?").all(after, limit) : [];
    return [...new Set([...hot, ...cold].map(row => row.row_key))].sort().slice(0, limit);
  }

  pageSeatChildren(parentId: string, after: SeatChildrenAnchor | null, limit: number, keys?: readonly string[]): SeatChildrenPage {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 60) throw new Error("invalid child page limit");
    if (keys && keys.length > limit) throw new Error("child key budget exceeded");
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const file = this.normalize({ version: 2, entries: {}, receipts: {} });
      let evidenceGap = false;
      const read = (collection: RowCollection, key: string) => {
        const row = this.db.query<{ value_json: string }, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`,
        ).get(collection, key);
        this.onRowPayloadRead?.(collection, row ? 1 : 0);
        if (row) (file[collection] as Record<string, unknown>)[key] = this.parseRow(collection, key, row.value_json, true);
      };
      let anchor: SeatChildrenAnchor | null = null;
      if (after && !keys) {
        const current = this.db.query<{ row_order: number }, [string]>(
          `SELECT row_order FROM ${this.recordsSource} WHERE collection='lineageEdges' AND row_key=?`,
        ).get(after.key);
        anchor = current ? { key: after.key, order: current.row_order } : null;
      }
      const latest = keys ? null : this.db.query<{ row_key: string; row_order: number }, [string]>(`
        SELECT row_key,row_order FROM ${this.recordsSource} WHERE collection='lineageEdges'
        AND json_extract(value_json,'$.source')='viewer-spawn'
        AND json_extract(value_json,'$.parentConversationId')=? ORDER BY row_order DESC LIMIT 1
      `).get(parentId);
      const rows = keys ? keys.flatMap((key) => {
        const row = this.db.query<{ row_key: string; value_json: string; row_order: number }, [string]>(
          `SELECT row_key,value_json,row_order FROM ${this.recordsSource} WHERE collection='lineageEdges' AND row_key=?`,
        ).get(key);
        return row ? [row] : [];
      }) : this.db.query<{ row_key: string; value_json: string; row_order: number }, [string, number, number]>(`
        SELECT row_key,value_json,row_order FROM ${this.recordsSource} WHERE collection='lineageEdges'
        AND json_extract(value_json,'$.source')='viewer-spawn'
        AND json_extract(value_json,'$.parentConversationId')=? AND row_order>?
        ORDER BY row_order LIMIT ?
      `).all(parentId, anchor?.order ?? Number.MIN_SAFE_INTEGER, limit);
      this.onRowPayloadRead?.("lineageEdges", rows.length);
      for (const row of rows) {
        const edge = this.parseRow("lineageEdges", row.row_key, row.value_json, true) as RegistryFile["lineageEdges"][string];
        file.lineageEdges[row.row_key] = edge;
        if (edge.evidence.launchId) read("receipts", edge.evidence.launchId);
        let id: string = edge.childConversationId;
        let invalidAlias = false;
        const seen = new Set<string>();
        for (let depth = 0; depth < 64; depth++) {
          if (seen.has(id)) { evidenceGap = true; invalidAlias = true; break; }
          seen.add(id);
          read("conversationAliases", id);
          const alias = file.conversationAliases[id];
          if (!alias) break;
          id = alias;
          if (depth === 63) { evidenceGap = true; invalidAlias = true; }
        }
        if (invalidAlias) { delete file.lineageEdges[row.row_key]; continue; }
        read("conversations", id);
        read("memberships", id);
        const conversation = file.conversations[id];
        const receipt = edge.evidence.launchId ? file.receipts[edge.evidence.launchId] : null;
        const generation = conversation?.generations.at(-1);
        for (const key of [edge.childSessionKey, receipt?.key, generation ? { engine: conversation!.engine, sessionId: generation.id } : null]) {
          if (key) read("entries", sessionKeyId(key));
        }
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      const last = rows.at(-1);
      return {
        file,
        keys: rows.map((row) => row.row_key),
        after: keys ? after : last ? { key: last.row_key, order: last.row_order } : anchor,
        latest: latest ? { key: latest.row_key, order: latest.row_order } : null,
        complete: rows.length < limit,
        evidenceGap,
      };
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* No open transaction. */ }
      throw error;
    }
  }

  /** Advisory worker inventory. This reads indexed live hosts and their own
      lineage only; the general lazy registry reader inventories historical keys. */
  liveWorkerChildren(): { conversationId: string; parentConversationId: string; pipeline: boolean; deputy: boolean }[] {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const rows = this.db.query<{ artifactPath: string }, []>(`
        SELECT json_extract(value_json, '$.artifactPath') AS artifactPath
        FROM ${this.recordsSource}
        WHERE collection = 'entries' AND json_extract(value_json, '$.status') IN ('starting', 'live', 'idle', 'handoff')
          AND json_type(value_json, '$.structuredHost') = 'object'
        ORDER BY row_order
      `).all();
      this.onRowPayloadRead?.("entries", rows.length);
      const children = new Map<string, { conversationId: string; parentConversationId: string; pipeline: boolean; deputy: boolean }>();
      const parents = new Map<string, string>();
      const canonicalParent = (parent: string): string => {
        const cached = parents.get(parent);
        if (cached) return cached;
        const current = this.workerConversationId(parent);
        parents.set(parent, current);
        return current;
      };
      for (const row of rows) {
        // Literal keyed lookups keep the hot/cold records view from being
        // materialized by a join across its independently ordered histories.
        const owners = this.db.query<{ conversation_id: string }, [string]>("SELECT conversation_id FROM registry_conversation_paths WHERE path = ?").all(row.artifactPath);
        const ordered = owners.flatMap(owner => {
          const record = this.db.query<{ row_order: number }, [string]>(`SELECT row_order FROM ${this.recordsSource} WHERE collection = 'conversations' AND row_key = ?`).get(owner.conversation_id);
          return record ? [{ id: owner.conversation_id, order: record.row_order }] : [];
        }).sort((left, right) => left.order - right.order);
        const conversationId = ordered[0]?.id;
        if (!conversationId || children.has(conversationId)) continue;
        const edge = this.db.query<{ parent: string; source: string }, [string]>(`SELECT json_extract(value_json, '$.parentConversationId') AS parent, json_extract(value_json, '$.source') AS source FROM ${this.recordsSource} WHERE collection = 'lineageEdges' AND row_key = ?`).get(conversationId);
        if (!edge || edge.source !== "viewer-spawn") continue;
        const stored = this.db.query<{ value_json: string }, [string]>(`SELECT value_json FROM ${this.recordsSource} WHERE collection = 'memberships' AND row_key = ?`).get(conversationId);
        const memberships = stored ? parseSqliteJson(stored.value_json, this.db) as { kind: string }[] : [];
        this.onRowPayloadRead?.("lineageEdges", 1);
        this.onRowPayloadRead?.("memberships", stored ? 1 : 0);
        children.set(conversationId, { conversationId, parentConversationId: canonicalParent(edge.parent), pipeline: memberships.some(item => item.kind === "pipeline"), deputy: memberships.some(item => item.kind === "orchestrator") });
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return [...children.values()];
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  }

  private workerConversationId(id: string): string {
    const seen = new Set<string>();
    let current = id;
    while (!seen.has(current) && seen.size < 64) {
      seen.add(current);
      const alias = this.db.query<{ value_json: string }, [string]>(`SELECT value_json FROM ${this.recordsSource} WHERE collection = 'conversationAliases' AND row_key = ?`).get(current);
      if (!alias) break;
      const next: unknown = parseSqliteJson(alias.value_json, this.db);
      if (typeof next !== "string") break;
      current = next;
    }
    return current;
  }

  /** Read scalar authority facts at one SQLite read cut. No retained command,
   * launch profile or MCP grant list is decoded by an authorization decision. */
  conversationAuthorityFacts(id: string): ConversationAuthorityFacts | null {
    const timeout = this.db.query<{ timeout: number }, []>("PRAGMA busy_timeout").get()!.timeout;
    this.db.exec("PRAGMA busy_timeout=0");
    try { return stateLockAttempt("orchestrator.authority", () => {
      const ownsTransaction = !this.db.inTransaction;
      if (ownsTransaction) beginRegistryTransaction(this.db);
      try {
        const canonical = this.workerConversationId(id);
        const row = this.db.query<{ superseded: string | null; generations: number | null; project: string | null }, [string]>(
          `SELECT json_extract(value_json,'$.supersededBy') AS superseded,
            json_array_length(value_json,'$.generations') AS generations,
            json_extract(value_json,'$.projectOwnership.project') AS project
            FROM ${this.recordsSource} WHERE collection='conversations' AND row_key=?`).get(canonical);
        const directories = row ? this.db.query<{ cwd: string | null }, [string]>(
          `SELECT json_extract(g.value,'$.launchProfile.cwd') AS cwd FROM ${this.recordsSource} r,
            json_each(r.value_json,'$.generations') g
            WHERE r.collection='conversations' AND r.row_key=? ORDER BY CAST(g.key AS INTEGER) DESC`).all(canonical)
          .flatMap(g => typeof g.cwd === "string" && g.cwd ? [g.cwd] : []) : [];
        if (ownsTransaction) this.db.exec("COMMIT");
        return row ? { id: canonical, superseded: row.superseded != null, hasGeneration: (row.generations ?? 0) > 0,
          project: row.project, directories } : null;
      } catch (error) {
        try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* No open transaction. */ }
        throw error;
      }
    }); } finally { this.db.exec(`PRAGMA busy_timeout=${timeout}`); }
  }

  workerSeatContexts(ids: readonly string[]): Map<string, { conversationId: string; directories: string[] }> {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const result = new Map<string, { conversationId: string; directories: string[] }>();
      for (const id of new Set(ids)) {
        const conversationId = this.workerConversationId(id);
        const row = this.db.query<{ generations: string }, [string]>(`SELECT json_extract(value_json, '$.generations') AS generations FROM ${this.recordsSource} WHERE collection = 'conversations' AND row_key = ?`).get(conversationId);
        this.onRowPayloadRead?.("conversations", row ? 1 : 0);
        const generations = row?.generations ? parseSqliteJson(row.generations, this.db) as { launchProfile?: { cwd?: string } }[] : [];
        result.set(id, { conversationId, directories: generations.toReversed().flatMap(generation => generation.launchProfile?.cwd ? [generation.launchProfile.cwd] : []) });
      }
      if (ownsTransaction) this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* already closed */ }
      throw error;
    }
  }

  seatTickConversation(id: string): SeatTickConversation | null {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const read = (collection: "conversationAliases" | "conversations" | "entries", key: string) => {
        const row = this.db.query<{ value_json: string }, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`,
        ).get(collection, key);
        this.onRowPayloadRead?.(collection, row ? 1 : 0);
        return row ? this.parseRow(collection, key, row.value_json, true) : undefined;
      };
      const seen = new Set<string>();
      let current = id;
      for (let depth = 0; depth < 64; depth++) {
        if (seen.has(current)) throw new Error("seat alias cycle");
        seen.add(current);
        const alias = read("conversationAliases", current);
        if (alias === undefined) {
          const raw = read("conversations", current);
          const conversation = raw === undefined ? null : this.normalize({ version: 2, entries: {}, receipts: {}, conversations: { [current]: raw } }).conversations[current];
          if (raw !== undefined && !conversation) throw new Error("invalid seat conversation");
          const generation = conversation?.generations.at(-1);
          const key = generation && conversation ? sessionKeyId({ engine: conversation.engine, sessionId: generation.id }) : null;
          const rawEntry = key ? read("entries", key) : undefined;
          const entry = key && rawEntry !== undefined ? this.normalizePartial({ version: 2, entries: { [key]: rawEntry }, receipts: {} }).entries[key] : undefined;
          const viewerMcp = conversation ? seatViewerMcpObservation(conversation, entry) : undefined;
          if (ownsTransaction) this.db.exec("COMMIT");
          return conversation ? { id: conversation.id, turn: conversation.turn, viewerMcpOwner: seatViewerMcpOwner(conversation, entry), ...(viewerMcp ? { viewerMcp } : {}) } : null;
        }
        if (typeof alias !== "string" || !alias.startsWith("conversation_")) throw new Error("invalid seat alias");
        current = alias;
      }
      throw new Error("seat alias traversal budget exhausted");
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* No open transaction. */ }
      throw error;
    }
  }

  /** One indexed receipt lookup for seat MCP liveness. Never load the registry
      or its child payloads into a five-minute monitor check. */
  seatMcpReceipt(conversationId: string): { spawnCapabilityDigest: string; createdAt: string; viewerMcpTransport: "stdio" | "http" | null } | null {
    const row = this.db.query<{ digest: string | null; created_at: string | null; mcp_transport: string | null }, [string]>(
      `SELECT json_extract(value_json, '$.spawnCapabilityDigest') AS digest, json_extract(value_json, '$.createdAt') AS created_at, json_extract(value_json, '$.viewerMcpTransport') AS mcp_transport FROM ${this.recordsSource} WHERE collection='receipts' AND json_extract(value_json, '$.conversationId')=? AND json_extract(value_json, '$.spawnCapabilityDigest') IS NOT NULL ORDER BY row_order DESC LIMIT 1`,
    ).get(conversationId);
    if (!row || typeof row.digest !== "string" || !/^[0-9a-f]{64}$/.test(row.digest) || typeof row.created_at !== "string") return null;
    return { spawnCapabilityDigest: row.digest, createdAt: row.created_at,
      viewerMcpTransport: row.mcp_transport === "http" ? "http" : row.mcp_transport === "stdio" ? "stdio" : null };
  }

  /** Retirement observation reads only the named conversation and session row.
      No receipt/catalog materialization, catalog fallback or state write. */
  retirementSubject(conversationId: string, key: string): {
    conversation: RegistryFile["conversations"][string] | null;
    entry: RegistryFile["entries"][string] | null;
  } {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      const read = (collection: "conversations" | "entries", id: string): unknown => {
        const row = this.db.query<{ value_json: string | null }, [string, string]>(
          `SELECT CASE WHEN length(CAST(value_json AS BLOB)) <= 262144 THEN value_json END AS value_json FROM ${this.recordsSource} WHERE collection=? AND row_key=?`,
        ).get(collection, id);
        this.onRowPayloadRead?.(collection, row ? 1 : 0);
        if (!row) return null;
        if (row.value_json === null) throw new Error("retirement subject exceeds the row byte budget");
        return this.parseRow(collection, id, row.value_json, true);
      };
      const rawConversation = read("conversations", conversationId);
      const rawEntry = read("entries", key);
      const normalized = this.normalize({ version: 2, receipts: {},
        conversations: rawConversation === null ? {} : { [conversationId]: rawConversation },
        entries: rawEntry === null ? {} : { [key]: rawEntry } });
      if (ownsTransaction) this.db.exec("COMMIT");
      return { conversation: normalized.conversations[conversationId] ?? null, entry: normalized.entries[key] ?? null };
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* No open transaction. */ }
      throw error;
    }
  }

  /** The receipt is a lookup key. Match either the capability digest or the
      session identity already attributed by the trusted MCP server. */
  retirementCaller(launchId: string, authentication: string | { conversationId: string }): string | null {
    const row = this.db.query<{ value_json: string | null }, [string]>(
      `SELECT CASE WHEN length(CAST(value_json AS BLOB)) <= 262144 THEN value_json END AS value_json FROM ${this.recordsSource} WHERE collection='receipts' AND row_key=?`,
    ).get(launchId);
    this.onRowPayloadRead?.("receipts", row ? 1 : 0);
    if (!row?.value_json) return null;
    const receipt = parseSqliteJson(row.value_json, this.db) as { spawnCapabilityDigest?: unknown; conversationId?: unknown };
    if (typeof authentication !== "string") {
      return receipt.conversationId === authentication.conversationId ? authentication.conversationId : null;
    }
    const digest = authentication;
    if (typeof receipt.spawnCapabilityDigest !== "string" || !/^[a-f0-9]{64}$/.test(receipt.spawnCapabilityDigest)
      || !/^[a-f0-9]{64}$/.test(digest) || typeof receipt.conversationId !== "string") return null;
    return crypto.timingSafeEqual(Buffer.from(digest, "hex"), Buffer.from(receipt.spawnCapabilityDigest, "hex"))
      ? receipt.conversationId : null;
  }

  /** Keyed title lookup for the bounded custom-title store. A request reads at
      most one alias chain and one conversation row per title record; it never
      enumerates a registry collection. */
  snapshotTitleConversations(conversationIds: readonly string[]): SnapshotTitleConversationProjection {
    const ownsTransaction = !this.db.inTransaction;
    if (ownsTransaction) beginRegistryTransaction(this.db);
    try {
      if (this.changesReady) this.refreshColdKeys();
      const readRow = (collection: "conversationAliases" | "conversations", key: string): unknown => {
        const stored = this.db.query<Pick<StoredRow, "value_json">, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection = ? AND row_key = ?`,
        ).get(collection, key);
        this.onRowPayloadRead?.(collection, stored ? 1 : 0);
        return stored ? this.parseRow(collection, key, stored.value_json, true) : undefined;
      };
      const normalizedConversation = (key: string, value: unknown): RegistryFile["conversations"][string] | undefined => {
        const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {}, conversations: { [key]: value } };
        return this.normalize(input).conversations[key];
      };
      const grouped = new Map<string, { aliases: Set<string>; conversation: RegistryFile["conversations"][string] }>();
      for (const requestedId of [...new Set(conversationIds)].slice(0, SNAPSHOT_TITLE_CONVERSATION_LIMIT)) {
        if (!requestedId.startsWith("conversation_")) continue;
        const seen = new Set<string>();
        let conversationId: string | null = requestedId;
        let aliasLimitReached = false;
        while (conversationId) {
          if (seen.has(conversationId)) {
            conversationId = null;
            break;
          }
          if (seen.size >= SNAPSHOT_SPAWN_ALIAS_LIMIT) {
            aliasLimitReached = true;
            break;
          }
          seen.add(conversationId);
          const alias = readRow("conversationAliases", conversationId);
          if (typeof alias !== "string" || !alias.startsWith("conversation_")) break;
          conversationId = alias;
        }
        if (!conversationId || aliasLimitReached) continue;
        const held = grouped.get(conversationId);
        const rawConversation = held ? undefined : readRow("conversations", conversationId);
        const conversation = held?.conversation
          ?? (rawConversation === undefined ? undefined : normalizedConversation(conversationId, rawConversation));
        if (!conversation) continue;
        const group = held ?? { aliases: new Set<string>(), conversation };
        for (const alias of seen) if (alias !== conversationId) group.aliases.add(alias);
        grouped.set(conversationId, group);
      }
      const projection = [...grouped.values()].map(({ aliases, conversation }) => ({
        conversationId: conversation.id,
        aliases: [...aliases] as RegistryFile["conversationAliases"][string][],
        ownedPaths: [...new Set([
          ...[...conversation.generations].reverse().map((generation) => generation.path),
          ...[...conversation.continuityPaths].reverse(),
        ])].slice(0, SNAPSHOT_TITLE_OWNED_PATH_LIMIT),
      }));
      if (ownsTransaction) this.db.exec("COMMIT");
      return projection;
    } catch (error) {
      try { if (ownsTransaction) this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  /** Keep one admitted writer through a synchronous group. Ordinary groups
   * preserve successful members on failure. Inventory groups roll back all
   * members together and avoid caching the slice they just persisted. */
  withMutationBatch<T>(operation: () => T, inventory = false): T {
    if (this.mutationBatch) return operation();
    if (!this.writerHeld) throw new Error("registry mutation batch needs an admitted writer");
    this.mutationBatch = inventory ? "inventory" : "ordinary";
    let completed = false;
    try {
      const result = operation();
      completed = true;
      return result;
    }
    finally {
      this.mutationBatch = false;
      try { this.db.exec(completed || !inventory ? "COMMIT" : "ROLLBACK"); }
      catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* SQLite may already have ended the transaction. */ }
        // Batch reads may have cached drafts of earlier successful members.
        this.onDatabaseReopened(this.db);
        throw error;
      } finally { this.writerHeld = false; }
      if (inventory) this.localRows.clear();
      this.rememberRevision(Number(this.meta("revision") ?? 0));
    }
  }

  private mutateBatchMember<T>(operation: (file: RegistryFile) => T, includeSnapshot: boolean): SqliteRegistryMutation<T> {
    this.db.exec("SAVEPOINT registry_admitted_mutation");
    let current: LazyRegistrySnapshot;
    let changes: RegistryChanges;
    let result: T;
    let revision: number;
    const stamps = { before: "", after: "" };
    try {
      const bounded = this.mutationBatch === "inventory";
      current = this.loadLazyInTransaction(true, !bounded, false, bounded);
      result = operation(current.file);
      changes = current.changes();
      const changed = changes.rows.size > 0 || changes.meta.size > 0 || changes.order.size > 0
        || changes.antigravityStates.size > 0;
      revision = changed ? current.revision + 1 : current.revision;
      if (changed) {
        stamps.before = this.storeStamp();
        this.persistChanges(current.file, changes, revision);
        stamps.after = this.storeStamp();
      }
      this.db.exec("RELEASE registry_admitted_mutation");
    } catch (error) {
      this.antigravityStatesTableReady = undefined;
      this.db.exec("ROLLBACK TO registry_admitted_mutation");
      this.db.exec("RELEASE registry_admitted_mutation");
      throw error;
    }
    if (stamps.after && this.mutationBatch !== "inventory") {
      this.secureFiles();
      this.updateCachesAfterCommit(changes, revision, stamps);
      this.rememberRevision(revision);
    }
    if (stamps.after && this.mutationBatch === "inventory") this.localRows.clear();
    const guardChanged = changes.meta.has("quotaObservations") || [...changes.rows.keys(), ...changes.order]
      .some(collection => ["entries", "conversations", "conversationAliases", "heldDeliveries", "deliveryOperationOwners", "memberships"].includes(collection));
    if (guardChanged) this.onCreditGuardChange?.();
    if (includeSnapshot) {
      const snapshot = this.snapshot();
      return { result, file: snapshot.file, revision: snapshot.revision };
    }
    return { result, file: null, revision };
  }

  mutate<T>(operation: (file: RegistryFile) => T, includeSnapshot = true, options: {
    operationName?: string; noWait?: boolean; skipColdKeyInitialization?: boolean; spawnMarkerRepair?: SpawnMarkerRepair;
  } = {}): SqliteRegistryMutation<T> {
    if (options.spawnMarkerRepair && (!this.writerHeld || this.mutationBatch)) {
      throw new Error("spawn marker settlement needs its own admitted writer");
    }
    if (this.mutationBatch) return this.mutateBatchMember(operation, includeSnapshot);
    let operationName = options.operationName ?? operation.name;
    /* {@link withWriter} already opened the write transaction for this call. */
    const writerHeld = this.writerHeld;
    this.writerHeld = false;
    for (let attempt = 1; attempt <= this.maxMutationAttempts; attempt += 1) {
      const pessimistic = attempt > 1 || writerHeld;
      const waitStartedAt = performance.now();
      if (writerHeld) { /* the lock is held and the transaction is open */ }
      else if (pessimistic) this.beginMutationWrite(options.noWait);
      else beginRegistryTransaction(this.db);
      let current: LazyRegistrySnapshot;
      let changes: RegistryChanges;
      let result: T;
      try {
        if (pessimistic && !writerHeld) this.noteWriterWait(performance.now() - waitStartedAt, operationName, options.noWait);
        // A keyed sweep already selected its candidates. Read each payload
        // directly from the admitted revision without refreshing the archive
        // index or filling the hot cache with historical rows.
        current = this.loadLazyInTransaction(true, !options.skipColdKeyInitialization, false, options.skipColdKeyInitialization);
        result = operation(current.file);
        changes = current.changes();
        if (!pessimistic) this.db.exec("COMMIT");
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
      const optimisticWaitStartedAt = performance.now();
      if (!pessimistic) this.beginMutationWrite(options.noWait);
      let revision: number;
      let stamps = { before: "", after: "" };
      const changed = changes.rows.size > 0 || changes.meta.size > 0 || changes.order.size > 0
        || changes.antigravityStates.size > 0;
      try {
        if (!pessimistic) this.noteWriterWait(performance.now() - optimisticWaitStartedAt, operationName, options.noWait);
        if (!pessimistic && Number(this.meta("revision") ?? 0) !== current.revision) {
          this.db.exec("ROLLBACK");
          operationName ||= new Error().stack?.split("\n")[2]?.trim() ?? "anonymous";
          /* The whole lost attempt, read and wait included: the time a lost
             revision cost the caller before its retry. */
          recordBlockingWait({
            site: "registry-revision-retry",
            durationMs: performance.now() - waitStartedAt,
            synchronous: !options.noWait,
            subject: operationName,
          });
          if (attempt >= this.maxMutationAttempts) {
            console.warn(`[registry] mutation ${operationName} reached its retry ceiling after ${attempt} lost revision`);
            throw new RegistryMutationRetryLimitError(operationName, attempt);
          }
          // The next attempt owns the write lock, so it cannot lose a second
          // revision. Surface a costly first loss before it becomes an outage.
          const elapsed = performance.now() - waitStartedAt;
          if (elapsed >= 1_000) console.warn(`[registry] mutation ${operationName} retrying after ${Math.round(elapsed)}ms`);
          continue;
        }
        revision = changed ? current.revision + 1 : current.revision;
        if (changed) {
          // Inside the write lock, so no other connection commits in between.
          const before = this.storeStamp();
          if (options.spawnMarkerRepair) this.persistSpawnMarkerRepair(current.file, changes, revision, options.spawnMarkerRepair);
          else this.persistChanges(current.file, changes, revision);
          stamps = { before, after: this.storeStamp() };
        }
        this.db.exec("COMMIT");
      } catch (error) {
        this.antigravityStatesTableReady = undefined;
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
      if (changed) {
        this.secureFiles();
        /* A delivery commit patches the cached reader view like any other
           narrow commit. Dropping it cost the next whole-registry
           reader a full reload, 0.28 to 0.40 s on a copy of the production
           registry (3,052 conversations, 3,254 deliveries) where the patch
           costs nothing measurable, and an account switch interleaves dozens
           of such commits with such readers on the Viewer's main thread
           (2026-10-07: every request stalled 3 to 6 s as a switch started). */
        this.updateCachesAfterCommit(changes, revision, stamps);
        this.rememberRevision(revision);
      }
      const guardChanged = changes.meta.has("quotaObservations") || [...changes.rows.keys(), ...changes.order]
        .some(collection => ["entries", "conversations", "conversationAliases", "heldDeliveries", "deliveryOperationOwners", "memberships"].includes(collection));
      if (guardChanged) this.onCreditGuardChange?.();
      if (includeSnapshot) {
        const committed = this.snapshot();
        return { result, file: committed.file, revision: committed.revision };
      }
      return { result, file: null, revision };
    }
    throw new RegistryMutationRetryLimitError(operationName || "anonymous", this.maxMutationAttempts);
  }

  private noteWriterWait(durationMs: number, operationName: string, noWait = false): void {
    this.onWriterWait?.(durationMs);
    // Account admission retries outside its lease. This probe has SQLite's
    // busy timeout disabled; attribute it to that asynchronous admission.
    recordBlockingWait({ site: noWait ? "registry-lock-async" : "registry-lock", durationMs, synchronous: !noWait, subject: operationName || "anonymous" });
  }

  /**
   * Runs `operation` once this connection holds the registry write lock, having
   * waited for the lock without holding the event loop. Answers
   * `{ acquired: false }` and runs nothing when the deadline passes first.
   *
   * The synchronous acquisition in {@link mutate} spins for up to five seconds
   * on the caller's thread, and on 2026-10-06 the Viewer's delivery path spent
   * up to 4.1 s there with every request behind it. Here each attempt asks for
   * the lock once with no busy wait and sleeps between attempts, so a lock
   * another process holds is waited out while the loop serves others. The
   * attempt that gets the lock keeps it: `operation` runs in the same
   * synchronous step, and the one {@link mutate} it makes reads, writes and
   * commits inside that transaction, so no writer can pass between the wait
   * and the write and the mutation cannot lose its revision.
   *
   * `operation` stays synchronous. Keyed reads before its mutation
   * share this transaction; the mutation reads the admitted revision.
   */
  async withWriter<T>(
    operation: () => T,
    options: {
      deadlineMs?: number;
      probeMs?: number;
      /** The correlation of a wait whose operation is only known once the
          write has made it (an admission mints its operation id inside). */
      correlate?: (value: T) => BlockingWaitCorrelation | null;
    } = {},
  ): Promise<{ acquired: true; value: T } | { acquired: false }> {
    const startedAt = performance.now();
    const deadline = this.writerClock() + (options.deadlineMs ?? 5_000);
    const probeMs = options.probeMs ?? 5;
    let attempts = 1;
    while (!this.tryBeginWrite()) {
      if (this.writerClock() >= deadline) {
        recordBlockingWait({ site: "registry-lock-async", durationMs: performance.now() - startedAt, synchronous: false, subject: "agent-registry" });
        return { acquired: false };
      }
      attempts += 1;
      await new Promise<void>((resolve) => setTimeout(resolve, probeMs));
    }
    const waitedMs = performance.now() - startedAt;
    const noteWait = (correlation?: BlockingWaitCorrelation | null) => {
      if (attempts > 1) recordBlockingWait({ site: "registry-lock-async", durationMs: waitedMs, synchronous: false, subject: "agent-registry", correlation });
    };
    this.writerHeld = true;
    let value: T;
    try {
      value = operation();
    } catch (error) {
      noteWait();
      throw error;
    } finally {
      /* An operation that made no mutation leaves the transaction open. */
      if (this.writerHeld) {
        this.writerHeld = false;
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      }
    }
    noteWait(options.correlate?.(value));
    return { acquired: true, value };
  }

  /**
   * {@link withWriter} for a caller that may not wait at all: the lock is asked
   * for once, without a busy wait, and `operation` runs in the same synchronous
   * step when it was granted. A refusal runs nothing and is recorded with the
   * caller's correlation. For writes made inside another synchronous lock,
   * where neither a spin nor an `await` is safe.
   */
  tryWriter<T>(operation: () => T, options: { recordRefusal?: boolean } = {}): { acquired: true; value: T } | { acquired: false } {
    const startedAt = performance.now();
    if (!this.tryBeginWrite()) {
      if (options.recordRefusal !== false) recordBlockingWait({ site: "registry-lock-async", durationMs: performance.now() - startedAt, synchronous: false, subject: "agent-registry", refused: true });
      return { acquired: false };
    }
    this.writerHeld = true;
    try {
      return { acquired: true, value: operation() };
    } finally {
      if (this.writerHeld) {
        this.writerHeld = false;
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      }
    }
  }

  /** One request for the write lock that never waits. */
  private tryBeginWrite(): boolean {
    if (this.db.inTransaction) return false;
    this.db.exec("PRAGMA busy_timeout = 0");
    try {
      beginRegistryTransaction(this.db, true);
      return true;
    } catch (error) {
      if (error instanceof Error && (error as { code?: string }).code === "SQLITE_BUSY") return false;
      throw error;
    } finally {
      this.db.exec("PRAGMA busy_timeout = 5000");
    }
  }

  private beginMutationWrite(noWait = false): void {
    if (noWait) {
      this.db.exec("PRAGMA busy_timeout = 0");
      try { beginRegistryTransaction(this.db, true); }
      finally { this.db.exec("PRAGMA busy_timeout = 5000"); }
      return;
    }
    const deadline = this.writerClock() + 5_000;
    // SQLite's default busy handler grows its sleep to 100 ms. Short registry
    // commits can repeatedly pass a sleeping lane. Retry acquisition in short
    // intervals, retaining the same total deadline and measuring the whole wait.
    this.db.exec("PRAGMA busy_timeout = 5");
    try {
      for (;;) {
        try {
          beginRegistryTransaction(this.db, true);
          return;
        } catch (error) {
          if (!(error instanceof Error)
            || (error as { code?: string }).code !== "SQLITE_BUSY"
            || this.writerClock() >= deadline) throw error;
        }
      }
    } finally {
      this.db.exec("PRAGMA busy_timeout = 5000");
    }
  }

  replace(file: RegistryFile, expectedRevision?: number, options: { noWait?: boolean } = {}): SqliteRegistryReplacement {
    /* A wholesale replacement is a mutation like any other, and its payload
       arrives from outside this store, so it is re-decided before it lands
       rather than on the way back out (#739). `persistDiff` takes only a
       DecidedRegistryFile, so this line cannot be dropped without the store
       failing to compile. */
    const decided = this.decideAssembled(file);
    if (options.noWait) this.beginMutationWrite(true);
    else beginRegistryTransaction(this.db, true);
    try {
      const current = this.loadInTransaction();
      if (expectedRevision !== undefined && current.revision !== expectedRevision) {
        this.db.exec("ROLLBACK");
        return { ...current, replaced: false };
      }
      const revision = current.revision + 1;
      this.persistDiff(current.file, decided, revision);
      this.db.exec("COMMIT");
      this.secureFiles();
      for (const rows of this.rowCache.values()) rows.clear();
      this.rowCache.clear();
      this.readOnlyCache = null;
      this.grantDecisions = null;
      this.rememberRevision(revision);
      return { file, revision, replaced: true };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private importFirstBoot(
    initialSnapshot: SqliteRegistryStoreOptions["initialSnapshot"],
    verifyImport: SqliteRegistryStoreOptions["verifyImport"],
  ): void {
    beginRegistryTransaction(this.db, true);
    try {
      const complete = this.meta("migration_complete");
      if (complete !== "1") {
        const source = this.decideAssembled(typeof initialSnapshot === "function" ? initialSnapshot() : initialSnapshot);
        this.persistAll(source, 1);
        this.setMeta("schema_version", "2");
        this.setMeta("migration_complete", "1");
        if (verifyImport) verifyImport(source, this.unobserved(() => this.loadInTransaction().file));
      }
      this.db.exec("COMMIT");
      this.secureFiles();
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
      throw error;
    }
  }

  private loadInTransaction(useRowCache = false): SqliteRegistrySnapshot {
    const snapshot = this.loadLazyInTransaction(false, useRowCache);
    /* Touching the grant-bearing collections runs the assembled re-decision
       through the same gate every other path goes through (#739); the rest are
       materialized because a snapshot is by definition complete. */
    for (const collection of ROW_COLLECTIONS) void snapshot.file[collection];
    for (const field of META_FIELDS) void snapshot.file[field];
    /* The eager loader materializes collections without per-row accessors.
       Decide only now, with the complete receipt/edge/parent evidence present. */
    reboundAssembledMcpGrants(snapshot.file, this.mcpGrantPolicy);
    return snapshot;
  }

  private loadLazyInTransaction(
    trackMutations = true,
    useRowCache = trackMutations,
    readOnly = false,
    skipColdKeyInitialization = false,
    grantDependencies?: Set<string>,
  ): LazyRegistrySnapshot {
    if (this.changesReady && !skipColdKeyInitialization) this.refreshColdKeys();
    /* Branded here because the row ACCESSORS below carry the guarantee: every
       row this file can hand out goes through `admitRow`, which runs the
       assembled decision before returning anything claiming more than the
       baseline. The brand is what lets `persistChanges` accept it. */
    const file = this.markDecided(this.normalize({ version: 2, entries: {}, receipts: {} }));
    /* The assembled origin re-decision is a PRECONDITION of observing a grant,
       not a step some paths reach later (#739). Rows are normalized one
       collection — one row, even — at a time, so a row loaded lazily has had
       only the global bound applied; the origin half needs the conversations,
       lineage edges and receipts together. `mutate` used to hand its operation
       the lazily normalized file directly, which put every store mutation —
       settlement, structured claim, upsert — underneath the gate that `snapshot`
       passed through.
       Gating the ACCESSORS rather than a call site means the ordering cannot be
       got wrong by a future path. The gate hangs off the ROW, not the
       collection: a row already at the baseline is returned byte-identical by
       the decision, so skipping it there is the gate answering trivially rather
       than a way around it, and a keyed mutation still reads exactly the one row
       it asked for. The first row that claims anything MORE runs the decision
       over the whole file before it is handed out. */
    const revision = Number(this.meta("revision") ?? 0);
    const loadedCollections = new Map<RowCollection, RegistryFile[RowCollection]>();
    const baselineCollections = new Map<RowCollection, Map<string, string | null>>();
    const dirtyRows = new Map<RowCollection, Set<string>>();
    const reorderedCollections = new Set<RowCollection>();
    /* Nothing this transaction wrote yet: the file is exactly the stored
       revision, so the decision over it is the one recorded for that revision. */
    const unchanged = () => reorderedCollections.size === 0
      && [...dirtyRows.values()].every((rows) => rows.size === 0);
    /* Read at most once: nothing this transaction does writes the database, so
       the stored state it sees cannot move under it. */
    let transactionStamp: string | undefined;
    const stamp = () => transactionStamp ??= this.storeStamp();
    const recordHolds = () => {
      this.refreshGrantDecisions(revision, stamp());
      return this.grantDecisions?.revision === revision && this.grantDecisions.stamp === stamp();
    };
    let grantsDecided = false;
    let decidingGrants = false;
    const decideGrants = () => {
      if (grantsDecided || decidingGrants) return;
      decidingGrants = true;
      try {
        const recordable = unchanged();
        reboundAssembledMcpGrants(file, this.mcpGrantPolicy);
        grantsDecided = true;
        if (recordable && this.coldKeys.size === 0) {
          this.grantDecisions = recordGrantDecisions(file, revision, stamp(), this.grantChangeId(), (collection, key) =>
            this.rowCache.get(collection)?.get(key)?.valueJson);
        }
      } finally {
        decidingGrants = false;
      }
    };
    /* Whether this transaction reads its decisions from the record. Settled
       once, at the first row that needs a decision, exactly where the whole
       decision would otherwise have run: from then on a row still at the stored
       revision gets what that decision gave it, and a row this transaction
       rewrote is not re-decided, as before. */
    let recordedDecisions: GrantDecisions | null | undefined;
    /* What this transaction itself holds for a row: undefined while it has not
       touched the row, null once it deleted it. A scoped decision reads the
       transaction's own version of every attestor it rewrote. */
    const rawRows = new Map<RowCollection, (key: string) => unknown>();
    const transactionRows: TransactionGrantRows = {
      row: (kind, id) => {
        if (!dirtyRows.get(kind)?.has(id)) return undefined;
        const row = rawRows.get(kind)?.(id);
        return row === undefined ? null : { row };
      },
      dirty: kind => dirtyRows.get(kind) ?? [],
    };
    /* Rows a scoped decision already ran over in this transaction. Like a row
       the recorded decision answered, such a row is not decided again when the
       transaction rewrites it or serializes it (#2761). */
    const scopedDecided = new Set<string>();
    /* Every row leaves a loader through here. A row at the baseline is admitted
       untouched; anything claiming more is only returned once the decision has
       run over the whole file, including the rows attesting to this one. */
    const admitRow = <T>(collection: RowCollection, key: string, storedJson: string | null | undefined, row: T): T => {
      if (!GRANT_COLLECTIONS.has(collection) || grantsDecided || decidingGrants
        || !rowClaimsBeyondBaselineGrant(row)) return row;
      // Read-only authority checks need the subject and its independent
      // attestors, including cold evidence, rather than every historical row.
      if (readOnly && (this.deferSettled || this.coldKeys.size > 0 || skipColdKeyInitialization) && unchanged()) {
        return this.decideStoredRow(collection,key,row,grantDependencies) as T;
      }
      /* A mutation over a registry with cold history decides the same way, over
         the subject, its attestors and this transaction's own rewrites of them.
         Assembling the whole file instead read every historical row for each
         grant-bearing write: 20,839 payloads and 1.2 s per write (#2761). */
      if (!readOnly && ![...reorderedCollections].some(kind => GRANT_COLLECTIONS.has(kind))) {
        const identity = grantDecisionKey(collection,key);
        if (scopedDecided.has(identity)) return row;
        scopedDecided.add(identity);
        const decided = grantLists(collection,this.decideStoredRow(collection,key,row,undefined,transactionRows) as GrantProfileRow);
        const candidate = row as GrantProfileRow;
        const profiles = collection === "conversations" ? (candidate.generations ?? []).map(generation => generation.launchProfile) : [candidate.launchProfile];
        let rewritten = false;
        for (const [index,profile] of profiles.entries()) {
          const list = decided[index];
          if (!profile || !list || isDeepStrictEqual(profile.mcpServers,list)) continue;
          profile.mcpServers = [...list];
          rewritten = true;
        }
        if (rewritten) dirtyRows.get(collection)?.add(key);
        return row;
      }
      if (recordedDecisions === undefined) {
        if (readOnly && unchanged() && !recordHolds()) {
          /* The same decision over the same revision, read in this transaction
             by the eager loader: it neither clones every row nor wraps it for
             mutation tracking, and it leaves the complete snapshot the next
             whole-file read at this revision would load again. Only a read
             takes it: it decides the shared parsed rows in place, and a
             mutation persists the rows its decision rewrites. */
          const snapshot = this.loadInTransaction(true);
          if (this.readOnlyCache?.revision !== revision || this.readOnlyCache.stamp !== stamp()) {
            this.rememberReadOnly({ file: snapshot.file, revision, stamp: stamp() }, true);
          }
        }
        recordedDecisions = unchanged() && recordHolds() ? this.grantDecisions : null;
      }
      // Evicting a parse entry cannot grant authority or force a whole
      // registry read on the next keyed check. Re-read its attestors.
      if (readOnly && recordedDecisions && unchanged() && READER_GRANT_COLLECTIONS.has(collection)
        && recordedDecisions.rows.get(grantDecisionKey(collection, key))?.storedJson === undefined) {
        return this.decideStoredRow(collection, key, row) as T;
      }
      if (recordedDecisions && (dirtyRows.get(collection)?.has(key)
        || applyRecordedGrantDecision(recordedDecisions, collection, key, storedJson, row,
          () => dirtyRows.get(collection)?.add(key)))) return row;
      decideGrants();
      return row;
    };
    pageReaders.set(file, (collection, after, limit, filter) => {
      const keys = new Set(this.rowKeyPage(collection, after, limit, filter));
      const values = filter && (typeof filter.value === "string" ? [filter.value] : filter.value);
      for (const key of dirtyRows.get(collection) ?? []) {
        const row = (file[collection] as Record<string, unknown>)[key];
        if (key > after && row && (!filter || values!.includes(lookupValue(row, filter.field) as string))) keys.add(key); else keys.delete(key);
      }
      return [...keys].sort().slice(0, limit);
    });
    latestAgentStateJournalReaders.set(file, (subject) => {
      const dirty = dirtyRows.get("agentStateJournal");
      let best: AgentStateJournal | undefined;
      for (const key of dirty ?? []) {
        const row = file.agentStateJournal[key];
        if (row && row.subject === subject && isLaterJournalRowInWriteOrder(row, best)) best = row;
      }
      if (reorderedCollections.has("agentStateJournal")) {
        for (const row of Object.values(file.agentStateJournal)) {
          if (row.subject === subject && isLaterJournalRowInWriteOrder(row, best)) best = row;
        }
        return best;
      }
      const rows = this.db.query<{ row_key: string; value_json: string }, [string, number]>(`
        SELECT row_key, value_json FROM registry_rows
        WHERE collection='agentStateJournal' AND json_extract(value_json,'$.subject')=?
        ORDER BY json_extract(value_json,'$.at') DESC, row_order DESC
        LIMIT ?
      `).all(subject, 1 + (dirty?.size ?? 0));
      for (const candidate of rows) {
        if (dirty?.has(candidate.row_key)) continue;
        const parsed = parseSqliteJson(candidate.value_json, this.db) as AgentStateJournal;
        // A dirty row written in the current transaction is newer in write order
        // than any previously persisted SQLite row with the same `at`.
        if (!best || parsed.at > best.at) best = parsed;
        break;
      }
      return best;
    });
    openDeliveryReaders.set(file, (conversationId, states, after, limit) => {
      const dirty = dirtyRows.get("heldDeliveries");
      const keys = new Set([...new Set(states)].flatMap(state => {
        // Removed/changed candidates cannot hide the next persisted match.
        const { sql, values } = openDeliverySelection(conversationId, state, after, limit + (dirty?.size ?? 0));
        return this.db.query<{ row_key: string }, (string | number)[]>(sql).all(...values).map(row => row.row_key);
      }));
      for (const key of dirty ?? []) {
        const row = file.heldDeliveries[key];
        if (key > after && row && row.conversationId === conversationId && states.includes(row.state)) keys.add(key);
        else keys.delete(key);
      }
      return [...keys].sort().slice(0, limit);
    });
    deliveryPredecessorReaders.set(file, (identities, delivery) => {
      const dirty = dirtyRows.get("heldDeliveries");
      for (const key of dirty ?? []) {
        const row = file.heldDeliveries[key];
        if (row && row.id !== delivery.id && row.state === "assigned" && row.generationId === delivery.generationId
          && identities.includes(row.conversationId) && compareDeliveryAdmission(row, delivery) < 0) return true;
      }
      for (const identity of identities) for (const { sql, values } of deliveryPredecessorSelections(identity, delivery)) {
        const statement = this.db.prepare<Admission & { row_key: string; admissionSeq: number | undefined }, (string | number)[]>(sql);
        try {
          for (const row of statement.iterate(...values)) {
            if (dirty?.has(row.row_key) || row.id === delivery.id) continue;
            if (compareDeliveryAdmission({ ...row, admissionSeq: row.admissionSeq ?? undefined }, delivery) < 0) return true;
          }
        } finally { statement.finalize(); }
      }
      return false;
    });
    mentionReaders.set(file, (collection, id) => {
      if (reorderedCollections.has(collection)) return Object.keys(file[collection]);
      // Current rows keep their place here once archived, so one table holds them all.
      const stored = this.db.query<{ row_key: string }, [string, string]>(
        "SELECT row_key FROM registry_rows WHERE collection=? AND instr(value_json,?)>0 ORDER BY row_order",
      ).all(collection,JSON.stringify(id).slice(1,-1)).map(row => row.row_key);
      return [...new Set([...stored,...(dirtyRows.get(collection) ?? [])])];
    });
    structuredProcessReaders.set(file, pids => {
      // A writer may already have installed another process in this view.
      // Refuse vacancy while entry changes have yet to reach the index.
      if (dirtyRows.get("entries")?.size || reorderedCollections.has("entries")) return true;
      const occupied = this.db.query<{ present: number }, [number, number]>(`
        SELECT 1 AS present FROM registry_rows
          WHERE collection='entries' AND json_extract(value_json,'$.structuredHost.process.pid')=?
        UNION ALL
        SELECT 1 AS present FROM registry_rows
          WHERE collection='entries' AND json_extract(value_json,'$.structuredHost.exitProcess.pid')=?
            AND (json_extract(value_json,'$.structuredHost.scope.unit') IS NOT NULL
              OR json_extract(value_json,'$.structuredHost.memory.unit') IS NOT NULL)
        LIMIT 1`);
      return pids.some(pid => occupied.get(pid, pid) !== null);
    });
    boundedReaders.set(file, (collection, filters, limit) => this.matchingRowKeysBounded(collection, filters, limit));
    keyedReaders.set(file, (collection, field, value) => {
      const values = typeof value === "string" ? [value] : value;
      if (values.length === 0) return [];
      if (reorderedCollections.has(collection)) return Object.entries(file[collection])
        .filter(([, row]) => values.includes(lookupValue(row, field) as string)).map(([key]) => key);
      const exactSpawnAttempt = trackMutations && collection === "receipts" && field === "clientAttemptId";
      const keys = new Set(this.matchingRowKeys(collection, field, values, exactSpawnAttempt));
      if (exactSpawnAttempt) {
        // The index supplies candidates. The stored receipt carries the full key.
        for (const key of keys) {
          const attempt = file.receipts[key]?.clientAttemptId;
          if (typeof attempt !== "string" || !values.includes(attempt)) keys.delete(key);
        }
      }
      for (const key of dirtyRows.get(collection) ?? []) {
        const row = (file[collection] as Record<string, unknown>)[key];
        if (values.includes(lookupValue(row, field) as string)) keys.add(key); else keys.delete(key);
      }
      return [...keys];
    });
    pathReaders.set(file, path => {
      if (reorderedCollections.has("conversations")) return Object.values(file.conversations)
        .filter(row => row.generations.some(generation => generation.path === path) || row.continuityPaths.includes(path)).map(row => row.id);
      const keys = new Set(this.db.query<{ conversation_id: string }, [string]>(
        conversationPathSql(this.recordsSource),
      ).all(path).map(row => row.conversation_id));
      for (const key of dirtyRows.get("conversations") ?? []) {
        const row = file.conversations[key];
        if (row && (row.generations.some(generation => generation.path === path) || row.continuityPaths.includes(path))) keys.add(key); else keys.delete(key);
      }
      return [...keys];
    });
    if (this.generationIdentitiesReady) entryKeyReaders.set(file, entryKey => {
      const owns = (row: RegistryFile["conversations"][string] | undefined) =>
        Boolean(row?.generations.some(generation => `${row.engine}:${generation.id}` === entryKey));
      if (reorderedCollections.has("conversations")) return Object.values(file.conversations).filter(owns).map(row => row.id);
      const keys = new Set(this.db.query<{ conversation_id: string }, [string]>(
        conversationEntryKeySql(this.recordsSource),
      ).all(entryKey).map(row => row.conversation_id));
      for (const key of dirtyRows.get("conversations") ?? []) {
        if (owns(file.conversations[key])) keys.add(key); else keys.delete(key);
      }
      return [...keys];
    });
    for (const collection of ROW_COLLECTIONS) {
      let loaded = false;
      let value = file[collection];
      let loadAllBaseline = () => {};
      const load = () => {
        if (loaded) return;
        const dirty = new Set<string>();
        const baseline = new Map<string, string | null>();
        if (!trackMutations) {
          const storedValue = {} as typeof value;
          // With no cold mappings, the collection-order index can stream the hot table directly.
          const statement = this.db.prepare<Pick<StoredRow, "row_key" | "value_json">, [string]>(
            this.orderedRecords(this.changesReady && !this.coldKeys.size ? "registry_rows" : this.recordsSource));
          const storedKeys = useRowCache ? new Set<string>() : undefined;
          try {
            for (const batch of payloadBatches(statement.iterate(collection))) {
              this.onRowPayloadRead?.(collection, batch.length);
              for (const row of batch) {
                (storedValue as Record<string, unknown>)[row.row_key] = this.parseRow(collection, row.row_key, row.value_json, useRowCache);
                storedKeys?.add(row.row_key);
              }
            }
          } finally { statement.finalize(); }
          /* Every stored row is cached by now, so a larger cache holds rows
             this complete read proved gone. Without this a deleted row's parsed
             JSON stayed in the process for its lifetime. A bounded cache can
             also keep a few stale keys; they stay within its limit, a hit needs
             the identical stored JSON, and the next whole reload prunes them. */
          const parsedRows = useRowCache ? this.rowCache.get(collection) : undefined;
          if (parsedRows && storedKeys && parsedRows.size > storedKeys.size) {
            for (const key of parsedRows.keys()) if (!storedKeys.has(key)) parsedRows.delete(key);
          }
          const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {} };
          input[collection] = storedValue;
          if (collection === "deliveryOperationOwners") input.heldDeliveries = file.heldDeliveries;
          value = this.normalizePartial(input)[collection] as typeof value;
          if (trackMutations) {
            const rowProxies = new Map<string, WeakMap<object, object>>();
            value = new Proxy(value as Record<string, unknown>, {
              get: (target, property, receiver) => {
                const row = Reflect.get(target, property, receiver);
                if (typeof property !== "string" || !Object.hasOwn(target, property)) return row;
                let seen = rowProxies.get(property);
                if (!seen) {
                  seen = new WeakMap<object, object>();
                  rowProxies.set(property, seen);
                }
                return trackMutableJson(row, () => dirty.add(property), seen);
              },
              set: (target, property, next) => {
                if (typeof property === "string") dirty.add(property);
                return Reflect.set(target, property, writableJson(next));
              },
              deleteProperty: (target, property) => {
                if (typeof property === "string") dirty.add(property);
                return Reflect.deleteProperty(target, property);
              },
              defineProperty: (target, property, descriptor) => {
                if (typeof property === "string") dirty.add(property);
                return Reflect.defineProperty(target, property, writableDescriptor(descriptor));
              },
            }) as typeof value;
          }
          loadAllBaseline = () => {};
        } else {
          const rows = {} as Record<string, unknown>;
          const deleted = new Set<string>();
          let orderedKeys: string[] | null = null;
          let storedKeySet: Set<string> | null = null;
          let allRowsLoaded = false;
          let storedPayloadRows: Pick<StoredRow, "row_key" | "value_json">[] | null = null;
          const rowProxies = new Map<string, WeakMap<object, object>>();
          rawRows.set(collection, key => deleted.has(key) || !Object.hasOwn(rows, key) ? undefined : rows[key]);
          const storedRow = this.db.query<Pick<StoredRow, "value_json">, [string, string]>(
            `SELECT value_json FROM ${this.recordsSource} WHERE collection = ? AND row_key = ?`,
          );
          const readAllStoredRows = () => {
            if (storedPayloadRows) return storedPayloadRows;
            storedPayloadRows = this.db.query<Pick<StoredRow, "row_key" | "value_json">, [string]>(
              this.orderedRecords()).all(collection);
            this.onRowPayloadRead?.(collection, storedPayloadRows.length);
            orderedKeys = storedPayloadRows.map((row) => row.row_key);
            storedKeySet = new Set(orderedKeys);
            for (const row of storedPayloadRows) baseline.set(row.row_key, row.value_json);
            return storedPayloadRows;
          };
          loadAllBaseline = () => {
            readAllStoredRows();
          };
          const readBaseline = (key: string): string | null => {
            if (baseline.has(key)) return baseline.get(key)!;
            let stored = storedRow.get(collection, key)?.value_json ?? null;
            if (stored === null && skipColdKeyInitialization && this.changesReady) {
              stored = this.db.query<{ value_json: string }, [string, string]>(
                `SELECT a.value_json FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id
                  WHERE c.collection=? AND c.row_key=?`,
              ).get(collection, key)?.value_json ?? null;
            }
            this.onRowPayloadRead?.(collection, stored === null ? 0 : 1);
            baseline.set(key, stored);
            return stored;
          };
          /* Every row this collection hands out leaves through here — the keyed
             read below, and equally the rows `loadAllRows` has already cached,
             which an enumeration reaches through `getOwnPropertyDescriptor`. So
             the gate sits on the single exit rather than on the load, and no
             route to a row can arrive before the decision it needs. */
          const readRow = (key: string): unknown => {
            if (!Object.hasOwn(rows, key)) {
              if (deleted.has(key)) return undefined;
              const stored = readBaseline(key);
              if (stored === null && collection !== "deliveryOperationOwners") return undefined;
              const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {} };
              // Uncached parses already belong to this read; cached rows must stay isolated.
              const parsed = stored === null ? undefined : this.parseRow(collection, key, stored, useRowCache);
              input[collection] = stored === null ? {} : { [key]: useRowCache ? structuredClone(parsed) : parsed };
              if (stored === null && collection === "deliveryOperationOwners") {
                const delivery = registryRowsMatching(file, "heldDeliveries", "command.operationId", key)[0] ?? file.heldDeliveries[key];
                if (delivery?.command.operationId !== key) return undefined;
                input.heldDeliveries = { [delivery.id]: delivery };
              }
              if (collection === "deliveryOperationOwners") {
                const owner = (input[collection] as Record<string, { deliveryId?: string }>)[key];
                const delivery = owner?.deliveryId ? file.heldDeliveries[owner.deliveryId] : undefined;
                if (delivery) input.heldDeliveries = { [delivery.id]: delivery };
              }
              const normalized = this.normalizePartial(input)[collection] as Record<string, unknown>;
              if (!Object.hasOwn(normalized, key)) return undefined;
              rows[key] = normalized[key];
            }
            /* The decision rewrites `rows[key]` in place where it denies, so the
               caller never holds the undecided object. */
            return admitRow(collection, key, baseline.get(key), rows[key]);
          };
          const loadAllRows = () => {
            if (allRowsLoaded) return;
            const stored = readAllStoredRows();
            const unloaded: Record<string, unknown> = {};
            for (const row of stored) {
              if (!Object.hasOwn(rows, row.row_key) && !deleted.has(row.row_key)) {
                const parsed = this.parseRow(
                  collection,
                  row.row_key,
                  row.value_json,
                  useRowCache,
                );
                unloaded[row.row_key] = useRowCache ? structuredClone(parsed) : parsed;
              }
            }
            const input: Record<string, unknown> = { version: 2, entries: {}, receipts: {} };
            input[collection] = unloaded;
            if (collection === "deliveryOperationOwners") input.heldDeliveries = file.heldDeliveries;
            const normalized = this.normalizePartial(input)[collection] as Record<string, unknown>;
            for (const [key, row] of Object.entries(normalized)) {
              // Owner normalization can synthesize rows from held deliveries.
              // Those defaults must preserve the transaction's loaded evidence
              // and must never resurrect a row deleted in this transaction.
              if (!Object.hasOwn(rows, key) && !deleted.has(key)) rows[key] = row;
            }
            allRowsLoaded = true;
          };
          const keys = (): string[] => {
            loadAllRows();
            return [
              ...orderedKeys!.filter((key) => !deleted.has(key)),
              ...Object.keys(rows).filter((key) => !storedKeySet!.has(key)),
            ];
          };
          value = new Proxy(rows, {
            get: (target, property, receiver) => {
              if (typeof property !== "string") return Reflect.get(target, property, receiver);
              const row = readRow(property);
              if (row === undefined) return undefined;
              let seen = rowProxies.get(property);
              if (!seen) {
                seen = new WeakMap<object, object>();
                rowProxies.set(property, seen);
              }
              return trackMutableJson(row, () => dirty.add(property), seen);
            },
            set: (target, property, next) => {
              if (typeof property === "string") {
                readBaseline(property);
                dirty.add(property);
                deleted.delete(property);
                rowProxies.delete(property);
              }
              return Reflect.set(target, property, writableJson(next));
            },
            deleteProperty: (target, property) => {
              if (typeof property === "string") {
                readBaseline(property);
                dirty.add(property);
                deleted.add(property);
                rowProxies.delete(property);
              }
              return Reflect.deleteProperty(target, property);
            },
            defineProperty: (target, property, descriptor) => {
              if (typeof property === "string") {
                readBaseline(property);
                dirty.add(property);
                deleted.delete(property);
                rowProxies.delete(property);
              }
              return Reflect.defineProperty(target, property, writableDescriptor(descriptor));
            },
            has: (_target, property) => typeof property === "string"
              ? readRow(property) !== undefined
              : Reflect.has(rows, property),
            ownKeys: () => keys(),
            getOwnPropertyDescriptor: (_target, property) => {
              if (typeof property !== "string") return undefined;
              const row = readRow(property);
              if (row === undefined) return undefined;
              return { configurable: true, enumerable: true, writable: true, value: row };
            },
          }) as typeof value;
        }
        loaded = true;
        loadedCollections.set(collection, value);
        baselineCollections.set(collection, baseline);
        dirtyRows.set(collection, dirty);
      };
      Object.defineProperty(file, collection, {
        configurable: true,
        enumerable: true,
        get: () => {
          load();
          /* The eager loader has materialized the whole collection by now, so
             there is no laziness left to protect and the decision runs on the
             collection. The lazy loader gates each ROW instead, on `readRow`'s
             single exit, so a keyed read stays keyed. */
          if (!trackMutations && GRANT_COLLECTIONS.has(collection)) decideGrants();
          return value;
        },
        set: (next: typeof value) => {
          load();
          loadAllBaseline();
          value = writableJson(next);
          loadedCollections.set(collection, value);
          reorderedCollections.add(collection);
        },
      });
    }
    const loadedMeta = new Map<(typeof META_FIELDS)[number], RegistryFile[(typeof META_FIELDS)[number]]>();
    const baselineMeta = new Map<(typeof META_FIELDS)[number], RegistryFile[(typeof META_FIELDS)[number]]>();
    for (const field of META_FIELDS) {
      let loaded = false;
      let value = file[field];
      const load = () => {
        if (loaded) return;
        const stored = this.meta(field);
        /* Through the registry's normalizer, as every row is: a meta value
           persisted before an engine existed has no key for it (#2045). */
        if (stored !== null) value = this.normalize({ version: 2, entries: {}, receipts: {}, [field]: parseSqliteJson(stored, this.db) })[field] as typeof value;
        loaded = true;
        loadedMeta.set(field, value);
        /* Only a mutation compares against the baseline. */
        if (trackMutations) baselineMeta.set(field, structuredClone(value));
      };
      Object.defineProperty(file, field, {
        configurable: true,
        enumerable: true,
        get: () => {
          load();
          return value;
        },
        set: (next: typeof value) => {
          load();
          value = writableJson(next);
          loadedMeta.set(field, value);
        },
      });
    }
    const antigravityLoaded = new Map<string, AgentProjection | undefined>();
    const antigravityBaseline = new Map<string, string>();
    const antigravityDirty = new Map<string, AgentProjection | null>();
    const antigravityStatesHandle: AntigravityAgentStatesMutable = {
      get: (subject: string) => {
        if (antigravityDirty.has(subject)) return antigravityDirty.get(subject) ?? undefined;
        if (antigravityLoaded.has(subject)) return antigravityLoaded.get(subject);
        const valueJson = this.readAntigravityAgentStateBySubjectInTransaction(subject);
        if (valueJson === null) {
          antigravityLoaded.set(subject, undefined);
          return undefined;
        }
        if (trackMutations) antigravityBaseline.set(subject, valueJson);
        const parsed = parseSqliteJson(valueJson, this.db) as AgentProjection;
        antigravityLoaded.set(subject, parsed);
        return parsed;
      },
      page: (after: string, limit: number) => {
        if (limit <= 0) return [];
        const combined = new Map<string, AgentProjection>();
        const storedRows = this.readAntigravityAgentStatesPageInTransaction(after, limit + antigravityDirty.size);
        for (const [subject, valueJson] of storedRows) {
          if (antigravityDirty.has(subject)) continue;
          let parsed = antigravityLoaded.get(subject);
          if (parsed === undefined && !antigravityLoaded.has(subject)) {
            if (trackMutations) antigravityBaseline.set(subject, valueJson);
            parsed = parseSqliteJson(valueJson, this.db) as AgentProjection;
            antigravityLoaded.set(subject, parsed);
          }
          if (parsed) combined.set(subject, parsed);
        }
        for (const [subject, value] of antigravityDirty) {
          if (value !== null && subject > after) combined.set(subject, value);
        }
        return [...combined.entries()]
          .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
          .slice(0, limit);
      },
      set: (subject: string, projection: AgentProjection) => {
        if (trackMutations && !antigravityBaseline.has(subject) && !antigravityLoaded.has(subject)) {
          const existingJson = this.readAntigravityAgentStateBySubjectInTransaction(subject);
          if (existingJson !== null) antigravityBaseline.set(subject, existingJson);
        }
        antigravityDirty.set(subject, projection);
      },
      delete: (subject: string) => {
        if (trackMutations && !antigravityBaseline.has(subject) && !antigravityLoaded.has(subject)) {
          const existingJson = this.readAntigravityAgentStateBySubjectInTransaction(subject);
          if (existingJson !== null) antigravityBaseline.set(subject, existingJson);
        }
        antigravityDirty.set(subject, null);
      },
    };
    Object.defineProperty(file, ANTIGRAVITY_AGENT_STATES_ACCESS, {
      configurable: true,
      enumerable: false,
      value: antigravityStatesHandle,
    });
    return {
      file,
      revision,
      changes: () => {
        const changes: RegistryChanges = { rows: new Map(), meta: new Set(), order: new Set(), antigravityStates: new Map() };
        for (const [collection, value] of loadedCollections) {
          const baseline = baselineCollections.get(collection)!;
          const current = value as Record<string, unknown>;
          const candidates = reorderedCollections.has(collection)
            ? new Set([...baseline.keys(), ...Object.keys(current)])
            : dirtyRows.get(collection)!;
          const changed = new Map<string, string | null>();
          for (const key of candidates) {
            const previous = baseline.get(key);
            if (!Object.hasOwn(current, key)) {
              if (baseline.has(key)) changed.set(key, null);
              continue;
            }
            const row = current[key];
            let json = JSON.stringify(collection === "entries" || collection === "conversations"
              ? rowForStorage(collection, row)
              : row);
            if (json === previous) continue;
            if (collection === "agentStateMetrics") {
              json = JSON.stringify(agentStateMetricsForStorage(row as AgentStateMetricsRow));
              // Keep the original payload when only the in-memory counter
              // or the representation of a zero bucket changed.
              if (json === previous || previous != null && json === JSON.stringify(agentStateMetricsForStorage(
                parseSqliteJson(previous, this.db) as AgentStateMetricsRow,
              ))) continue;
            }
            changed.set(key, json);
          }
          if (changed.size > 0) changes.rows.set(collection, changed);
          if (reorderedCollections.has(collection)) {
            changes.order.add(collection);
          }
        }
        for (const [field, value] of loadedMeta) {
          if (!isDeepStrictEqual(baselineMeta.get(field), value)) changes.meta.add(field);
        }
        for (const [subject, value] of antigravityDirty) {
          const previous = antigravityBaseline.get(subject);
          if (value === null) {
            if (previous !== undefined) changes.antigravityStates.set(subject, null);
            continue;
          }
          const json = JSON.stringify(value);
          if (json !== previous) changes.antigravityStates.set(subject, json);
        }
        return changes;
      },
    };
  }

  private parseRow(
    collection: RowCollection,
    key: string,
    valueJson: string,
    useCache: boolean,
    resident = false,
  ): unknown {
    if (!useCache || this.options.retainRowParses === false || this.coldKeys.has(grantDecisionKey(collection,key))) {
      this.onRowPayloadParse?.(collection, 1);
      return parseSqliteJson(valueJson, this.db);
    }
    let collectionCache = this.rowCache.get(collection);
    if (!collectionCache) {
      collectionCache = new ParsedRows(collection);
      this.rowCache.set(collection, collectionCache);
    }
    const cached = collectionCache.get(key);
    if (cached?.valueJson === valueJson) { collectionCache.touch(key); return cached.parsed; }
    const parsed = cachedRowParse(parseSqliteJson(valueJson, this.db));
    this.onRowPayloadParse?.(collection, 1);
    if (!resident && this.deferSettled && deliveryCollection(collection) && skipDeliveryCache(collection, parsed)) {
      collectionCache.delete(key);
      return parsed;
    }
    collectionCache.set(key, { valueJson, parsed, written: ++rowCacheWrites });
    return parsed;
  }

  private updateCachesAfterCommit(
    changes: RegistryChanges,
    revision: number,
    stamps: { before: string; after: string },
  ): void {
    // Both local and external writers use the same durable delta on the next
    // read. Never advance the snapshot cursor past an interleaved writer.
    this.refreshGrantDecisions(revision,stamps.after);
    for (const [collection, rows] of changes.rows) {
      const cache = this.rowCache.get(collection);
      for (const [key, valueJson] of rows) {
        this.localRows.delete(grantDecisionKey(collection,key));
        const delivery = this.deferSettled && deliveryCollection(collection) && valueJson !== null;
        const parsed = delivery ? parseSqliteJson(valueJson, this.db) : undefined;
        if (delivery && skipDeliveryCache(collection, parsed)) { cache?.delete(key); continue; }
        this.localRows.set(grantDecisionKey(collection,key),{ dataVersion: stamps.after.split(":")[0]!,valueJson });
        while (this.localRows.size > 128) this.localRows.delete(this.localRows.keys().next().value!);
        if (valueJson === null) { cache?.delete(key); continue; }
        cache?.set(key,{ valueJson,parsed: cachedRowParse(parsed ?? parseSqliteJson(valueJson, this.db)),written: ++rowCacheWrites });
      }
    }
  }

  private grantChangeId(): number {
    if (!this.grantJournalReady) return 0;
    return this.db.query<{ seq: number }, []>("SELECT COALESCE(MAX(seq), 0) AS seq FROM registry_grant_changes").get()!.seq;
  }

  private refreshGrantDecisions(revision: number, stamp: string): void {
    finishSteps(this.refreshGrantDecisionsSteps(revision, stamp));
  }

  private *syncChildGrantTargetsSteps(decisions: GrantDecisions, childId: string): Generator<void> {
    const sources = decisions.childGrantSources.get(childId);
    if (!sources) return;
    const edgeSource = grantDecisionKey("lineageEdges", childId);
    const targets = decisions.sourceTargets.get(edgeSource) ?? new Set<string>();
    for (const target of decisions.sourceTargets.get(grantDecisionKey("conversations", childId)) ?? []) {
      targets.add(target);
      yield;
    }
    decisions.sourceTargets.set(edgeSource, targets);
    for (const target of targets) {
      addIndexedTarget(decisions.sourceTargets, grantDecisionKey("conversations", sources.parentId), target);
      addIndexedTarget(decisions.sourceTargets, grantDecisionKey("lineageEdges", sources.parentId), target);
      addIndexedTarget(decisions.sourceTargets, grantDecisionKey("receipts", sources.launchId), target);
      yield;
    }
  }

  private *indexGrantSourceSteps(
    decisions: GrantDecisions,
    collection: "conversations" | "lineageEdges",
    key: string,
    row: unknown,
  ): Generator<void, Set<string>> {
    const source = grantDecisionKey(collection, key);
    const targets = decisions.sourceTargets.get(source) ?? new Set<string>();
    if (collection === "conversations") {
      targets.add(grantDecisionKey("conversations", key));
      for (const receipt of decisions.receiptConversations.get(key) ?? []) { targets.add(receipt); yield; }
      const conversation = row as RegistryFile["conversations"][string];
      for (const generation of conversation.generations) {
        const entryKey = sessionKeyId({ engine: conversation.engine, sessionId: generation.id });
        addIndexedTarget(decisions.conversationByEntryKey, entryKey, key);
        addIndexedTarget(decisions.conversationByPath, generation.path, key);
        targets.add(grantDecisionKey("entries", entryKey));
        for (const receipt of decisions.receiptKeys.get(entryKey) ?? []) { targets.add(receipt); yield; }
        for (const entry of decisions.entryPaths.get(generation.path) ?? []) { targets.add(entry); yield; }
        yield;
      }
      const edgeTargets = decisions.sourceTargets.get(grantDecisionKey("lineageEdges", key));
      if (edgeTargets) for (const target of targets) { edgeTargets.add(target); yield; }
    } else {
      targets.add(grantDecisionKey("conversations", key));
      for (const target of decisions.sourceTargets.get(grantDecisionKey("conversations", key)) ?? []) { targets.add(target); yield; }
      const edge = row as RegistryFile["lineageEdges"][string];
      if (edge.evidence?.launchId) targets.add(grantDecisionKey("receipts", edge.evidence.launchId));
    }
    decisions.sourceTargets.set(source, targets);
    return targets;
  }

  private *refreshGrantDecisionsSteps(revision: number, stamp: string): Generator<void> {
    const previous = this.grantDecisions;
    if (!previous || (previous.revision === revision && previous.stamp === stamp)) return;
    if (!this.grantJournalReady) { this.grantDecisions = null; return; }
    const first = this.db.query<{ seq: number }, []>("SELECT COALESCE(MIN(seq), 0) AS seq FROM registry_grant_changes").get()!.seq;
    if (first > previous.changeId + 1) { this.grantDecisions = null; return; }
    const changed = this.stepStatement<{ seq: number; collection: RowCollection; row_key: string }, [number]>(
      "SELECT seq, collection, row_key FROM registry_grant_changes WHERE seq > ? ORDER BY seq",
    ).iterate(previous.changeId);
    const rows = previous.rows;
    let changeId = previous.changeId;
    try {
      for (;;) {
        const next = changed.next();
        if (next.done) break;
        yield;
        const { seq, collection, row_key: key } = next.value;
        changeId = seq;
        const source = grantDecisionKey(collection, key);
        rows.delete(source);
        for (const target of previous.sourceTargets.get(source) ?? []) { rows.delete(target); yield; }
        const raw = this.db.query<{ value_json: string }, [string, string]>(
          `SELECT value_json FROM ${this.recordsSource} WHERE collection = ? AND row_key = ?`,
        ).get(collection, key)?.value_json;
        if (!raw) continue;
        const value = parseSqliteJson(raw, this.db) as unknown;
        if (collection === "conversations" || collection === "lineageEdges") {
          for (const target of yield* this.indexGrantSourceSteps(previous, collection, key, value)) { rows.delete(target); yield; }
          if (collection === "lineageEdges") {
            const edge = value as RegistryFile["lineageEdges"][string];
            const parentId = edge.parentConversationId;
            const launchId = edge.evidence?.launchId;
            if (!parentId || !launchId || parentId === key) previous.childGrantSources.delete(key);
            else {
              previous.childGrantSources.set(key, { parentId, launchId });
              yield* this.syncChildGrantTargetsSteps(previous, key);
            }
          } else yield* this.syncChildGrantTargetsSteps(previous, key);
        } else if (collection === "entries") {
          const entry = value as RegistryFile["entries"][string];
          addIndexedTarget(previous.entryPaths, entry.artifactPath, source);
          for (const conversationId of previous.conversationByPath.get(entry.artifactPath) ?? []) {
            addIndexedTarget(previous.sourceTargets, grantDecisionKey("conversations", conversationId), source);
            yield* this.syncChildGrantTargetsSteps(previous, conversationId);
            yield;
          }
        } else if (collection === "receipts") {
          const receipt = value as RegistryFile["receipts"][string];
          const target = grantDecisionKey("receipts", key);
          addIndexedTarget(previous.receiptConversations, receipt.conversationId, target);
          if (receipt.conversationId) {
            addIndexedTarget(previous.sourceTargets, grantDecisionKey("conversations", receipt.conversationId), target);
            addIndexedTarget(previous.sourceTargets, grantDecisionKey("lineageEdges", receipt.conversationId), target);
          }
          if (receipt.key) {
            const entryKey = sessionKeyId(receipt.key);
            addIndexedTarget(previous.receiptKeys, entryKey, target);
            for (const conversationId of previous.conversationByEntryKey.get(entryKey) ?? []) {
              addIndexedTarget(previous.sourceTargets, grantDecisionKey("conversations", conversationId), target);
              addIndexedTarget(previous.sourceTargets, grantDecisionKey("lineageEdges", conversationId), target);
              yield;
            }
          }
          if (receipt.conversationId) yield* this.syncChildGrantTargetsSteps(previous, receipt.conversationId);
        }
      }
    } finally { changed.return?.(); }
    this.grantDecisions = {
      ...previous, revision, stamp,
      changeId,
    };
  }

  private persistAll(file: DecidedRegistryFile, revision: number): void {
    this.assertDecided(file);
    this.db.exec("DELETE FROM registry_rows");
    if (this.changesReady) this.db.exec("DELETE FROM registry_cold");
    for (const collection of ROW_COLLECTIONS) {
      for (const [order, [key, value]] of Object.entries(file[collection]).entries()) {
        this.upsertRow(collection, key, JSON.stringify(rowForStorage(collection, value)), order);
      }
    }
    this.syncAntigravityJsonStatesInTransaction(
      (file as RegistryFile & { [ANTIGRAVITY_JSON_STATES]?: Record<string, AgentProjection> })[ANTIGRAVITY_JSON_STATES],
    );
    for (const field of META_FIELDS) this.setMeta(field, JSON.stringify(file[field]));
    this.setMeta("revision", String(revision));
  }

  private persistDiff(before: RegistryFile, after: DecidedRegistryFile, revision: number): void {
    this.assertDecided(after);
    for (const collection of ROW_COLLECTIONS) {
      const previous = before[collection] as Record<string, unknown>;
      const next = after[collection] as Record<string, unknown>;
      const keys = new Set([...Object.keys(previous), ...Object.keys(next)]);
      for (const key of keys) {
        if (!(key in next)) {
          this.deleteRow(collection,key);
          continue;
        }
        if (key in previous && isDeepStrictEqual(previous[key], next[key])) continue;
        this.upsertRow(collection, key, JSON.stringify(rowForStorage(collection, next[key])));
      }
      this.persistRowOrder(collection, Object.keys(next));
    }
    this.syncAntigravityJsonStatesInTransaction(
      (after as RegistryFile & { [ANTIGRAVITY_JSON_STATES]?: Record<string, AgentProjection> })[ANTIGRAVITY_JSON_STATES],
    );
    for (const field of META_FIELDS) {
      if (isDeepStrictEqual(before[field], after[field])) continue;
      this.setMeta(field, JSON.stringify(after[field]));
    }
    this.setMeta("revision", String(revision));
  }

  /** Reads all persisted Antigravity projections for JSON `dual-write` recovery
   * when an older release rewrote `agent-registry.json` without top-level
   * `antigravityAgentStates`. Not called on SQLite hot paths. */
  readAllAntigravityAgentStates(): Record<string, AgentProjection> {
    try {
      if (!this.antigravityAgentStatesTableExists()) return {};
      const rows = this.db.query<{ subject: string; value_json: string }, []>(
        "SELECT subject, value_json FROM registry_antigravity_agent_states ORDER BY subject",
      ).all();
      const out: Record<string, AgentProjection> = {};
      for (const row of rows) {
        out[row.subject] = parseSqliteJson(row.value_json, this.db) as AgentProjection;
      }
      return out;
    } catch {
      this.antigravityStatesTableReady = undefined;
      return {};
    }
  }

  /** Idempotently converts historical Antigravity `entries` and `conversations`
   * written with a string `accountId` into `{ accountId: null, antigravityAccountId }`
   * so rollback to prior 3-engine releases (which index `quotaObservations[engine][accountId]`)
   * never throws HTTP 500 even for conversations created before this change.
   * Performs zero write locks when no legacy Antigravity rows exist. */
  private migrateLegacyAntigravityAccountIds(): void {
    const tables: Array<"registry_rows" | "registry_archive"> = this.changesReady
      ? ["registry_rows", "registry_archive"]
      : ["registry_rows"];
    const findPending = (table: "registry_rows" | "registry_archive"): Array<{ collection: "entries" | "conversations"; row_key: string; nextJson: string }> => {
      const candidates = this.db.query<{ collection: "entries" | "conversations"; row_key: string; value_json: string }, []>(`
        SELECT collection, row_key, value_json FROM ${table}
        WHERE (collection = 'entries' AND row_key LIKE 'antigravity:%')
           OR (collection = 'conversations' AND value_json LIKE '%"antigravity"%')
      `).all();
      const updates: Array<{ collection: "entries" | "conversations"; row_key: string; nextJson: string }> = [];
      for (const row of candidates) {
        let parsed: unknown;
        try { parsed = parseSqliteJson(row.value_json, this.db); } catch { continue; }
        const converted = rowForStorage(row.collection, parsed);
        if (converted === parsed) continue;
        const nextJson = JSON.stringify(converted);
        if (nextJson !== row.value_json) {
          updates.push({ collection: row.collection, row_key: row.row_key, nextJson });
        }
      }
      return updates;
    };

    try {
      let anyPending = false;
      for (const table of tables) {
        if (findPending(table).length > 0) { anyPending = true; break; }
      }
      if (!anyPending) return;
      beginRegistryTransaction(this.db, true);
      try {
        let updated = 0;
        for (const table of tables) {
          const pending = findPending(table);
          if (pending.length === 0) continue;
          const stmt = this.db.query(`UPDATE ${table} SET value_json = ? WHERE collection = ? AND row_key = ?`);
          for (const item of pending) {
            stmt.run(item.nextJson, item.collection, item.row_key);
            this.rowCache.get(item.collection)?.delete(item.row_key);
            this.localRows.delete(grantDecisionKey(item.collection, item.row_key));
            updated += 1;
          }
        }
        this.db.exec("COMMIT");
        if (updated > 0) this.readOnlyCache = null;
      } catch (error) {
        try { this.db.exec("ROLLBACK"); } catch { /* transaction already closed */ }
        throw error;
      }
    } catch (error) {
      const code = (error as { code?: string } | null)?.code;
      if (code === "SQLITE_READONLY" || code === "SQLITE_READONLY_DBMOVED") return;
      throw error;
    }
  }

  private antigravityAgentStatesTableExists(): boolean {
    if (this.antigravityStatesTableReady === true) return true;
    const exists = this.db.query<{ name: string }, []>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'registry_antigravity_agent_states'",
    ).get();
    if (!exists) return false;
    this.antigravityStatesTableReady = true;
    return true;
  }

  private ensureAntigravityAgentStatesTable(): void {
    if (this.antigravityStatesTableReady) return;
    this.db.exec(`CREATE TABLE IF NOT EXISTS registry_antigravity_agent_states (
      subject TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    )`);
    this.antigravityStatesTableReady = true;
  }

  private syncAntigravityJsonStatesInTransaction(states: Record<string, AgentProjection> | undefined): void {
    // Only synchronize when the caller explicitly carries a JSON projection map;
    // `undefined` means a file read without `antigravityAgentStates` (e.g. after
    // an older release rewrote `agent-registry.json`), which must never wipe the
    // preserved SQLite projection rows.
    if (states === undefined) return;
    const entries = Object.entries(states);
    if (entries.length === 0) {
      if (this.antigravityAgentStatesTableExists()) {
        this.db.exec("DELETE FROM registry_antigravity_agent_states");
      }
      return;
    }
    this.ensureAntigravityAgentStatesTable();
    const existing = new Set(
      this.db.query<{ subject: string }, []>("SELECT subject FROM registry_antigravity_agent_states").all().map((row) => row.subject),
    );
    const keep = new Set<string>();
    for (const [subject, projection] of entries) {
      keep.add(subject);
      this.db.query(`
        INSERT INTO registry_antigravity_agent_states(subject, value_json) VALUES (?, ?)
        ON CONFLICT(subject) DO UPDATE SET value_json = excluded.value_json
      `).run(subject, JSON.stringify(projection));
    }
    for (const subject of existing) {
      if (!keep.has(subject)) {
        this.db.query("DELETE FROM registry_antigravity_agent_states WHERE subject = ?").run(subject);
      }
    }
  }

  private readAntigravityAgentStateBySubjectInTransaction(subject: string): string | null {
    try {
      if (!this.antigravityAgentStatesTableExists()) return null;
      return this.db.query<{ value_json: string }, [string]>(
        "SELECT value_json FROM registry_antigravity_agent_states WHERE subject = ? LIMIT 1",
      ).get(subject)?.value_json ?? null;
    } catch (error) {
      this.antigravityStatesTableReady = undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("no such table")) return null;
      throw error;
    }
  }

  private readAntigravityAgentStatesPageInTransaction(after: string, limit: number): Array<[string, string]> {
    try {
      if (limit <= 0 || !this.antigravityAgentStatesTableExists()) return [];
      return this.db.query<{ subject: string; value_json: string }, [string, number]>(
        "SELECT subject, value_json FROM registry_antigravity_agent_states WHERE subject > ? ORDER BY subject LIMIT ?",
      ).all(after, limit).map((row) => [row.subject, row.value_json]);
    } catch (error) {
      this.antigravityStatesTableReady = undefined;
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes("no such table")) return [];
      throw error;
    }
  }

  private persistChanges(file: DecidedRegistryFile, changes: RegistryChanges, revision: number): void {
    this.assertDecided(file);
    for (const [collection, rows] of changes.rows) {
      for (const [key, valueJson] of rows) {
        if (valueJson === null) this.deleteRow(collection, key);
        else this.upsertRow(collection, key, valueJson);
      }
    }
    if (changes.antigravityStates.size > 0) {
      this.ensureAntigravityAgentStatesTable();
      for (const [subject, valueJson] of changes.antigravityStates) {
        if (valueJson === null) {
          this.db.query("DELETE FROM registry_antigravity_agent_states WHERE subject = ?").run(subject);
        } else {
          this.db.query(`
            INSERT INTO registry_antigravity_agent_states(subject, value_json) VALUES (?, ?)
            ON CONFLICT(subject) DO UPDATE SET value_json = excluded.value_json
          `).run(subject, valueJson);
        }
      }
    }
    for (const collection of changes.order) this.persistRowOrder(collection, Object.keys(file[collection]));
    for (const field of changes.meta) this.setMeta(field, JSON.stringify(file[field]));
    this.setMeta("revision", String(revision));
    if (this.changesReady) this.db.run("DELETE FROM registry_changes WHERE seq <= (SELECT MAX(seq)-100000 FROM registry_changes)");
    this.db.exec("DELETE FROM registry_grant_changes WHERE seq <= (SELECT MAX(seq) - 100000 FROM registry_grant_changes)");
    this.drainEndingChanges();
  }

  /** Refreshes the ending projection for the owner and delivery rows queued
      in this transaction, a bounded number at a time. A change left queued
      (an older release's write, a longer backlog) keeps the projection from
      reading as ready until a later write or preparation drains it. */
  private drainEndingChanges(): void {
    this.endingQueueReady ??= Boolean(this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registry_owner_ending_changes'").get());
    if (this.endingQueueReady) drainRegistryEndingChanges(this.db, 64);
  }

  private deleteRow(collection: RowCollection,key: string): void {
    if (this.changesReady) this.db.query("DELETE FROM registry_cold WHERE collection=? AND row_key=?").run(collection,key);
    this.db.query("DELETE FROM registry_rows WHERE collection=? AND row_key=?").run(collection,key);
    if (collection === "conversations") this.db.query("DELETE FROM registry_conversation_paths WHERE conversation_id=?").run(key);
  }

  private upsertRow(collection: RowCollection, key: string, valueJson: string, order?: number): void {
    if (order !== undefined) {
      this.db.query(`
        INSERT INTO registry_rows(collection, row_key, value_json, row_order) VALUES (?, ?, ?, ?)
        ON CONFLICT(collection, row_key) DO UPDATE SET value_json = excluded.value_json, row_order = excluded.row_order
      `).run(collection, key, valueJson, order);
      return;
    }
    // Existing rows, including the compatibility copy of archived rows,
    // retain their position. Their update triggers promote cold payloads.
    // Skip the archive and ordering lookups on this common write path.
    if (this.db.query("UPDATE registry_rows SET value_json=? WHERE collection=? AND row_key=?")
      .run(valueJson, collection, key).changes) return;
    /* The next position comes from the two order indexes. Aggregating over
       registry_records expanded every cold row of the collection on each
       insert, under the writer lock (#2761). */
    const archived = this.changesReady
      ? `(SELECT MAX(row_order) FROM registry_archive WHERE collection=?6)` : "NULL";
    this.db.query(`
      INSERT INTO registry_rows(collection, row_key, value_json, row_order)
      SELECT ?1, ?2, ?3, COALESCE((SELECT row_order FROM ${this.recordsSource} WHERE collection=?4 AND row_key=?5),
        MAX(COALESCE((SELECT MAX(row_order) FROM registry_rows WHERE collection=?6),-1), COALESCE(${archived},-1)) + 1) WHERE true
      ON CONFLICT(collection, row_key) DO UPDATE SET value_json = excluded.value_json
    `).run(collection, key, valueJson, collection, key, collection);
  }

  private persistRowOrder(collection: RowCollection, keys: string[]): void {
    for (const [order, key] of keys.entries()) {
      // Replacement usually appends a row. Rewriting unchanged positions also
      // rewrites the collection and lineage indexes under the writer lock.
      this.db.query(`INSERT INTO registry_rows(collection,row_key,value_json,row_order)
        SELECT collection,row_key,value_json,? FROM ${this.recordsSource} WHERE collection=? AND row_key=? AND row_order!=?
        ON CONFLICT(collection,row_key) DO UPDATE SET row_order=excluded.row_order`)
        .run(order,collection,key,order);
    }
  }

  /** Names the stored database as this connection sees it, in O(1)
      counters: `data_version` moves on every commit by any other connection,
      in this process or another, whatever it wrote and whether or not it
      advanced the revision; `total_changes()` moves on every row this
      connection writes, including writes a rollback discarded. The schema
      version also fences the logical journal proof across schema edits. */
  private storeStamp(): string {
    const stamp = this.db.query<{ dataVersion: number; changes: number; schema: number }, []>(
      "SELECT (SELECT data_version FROM pragma_data_version) AS dataVersion, total_changes() AS changes, (SELECT schema_version FROM pragma_schema_version) AS schema",
    ).get()!;
    return `${stamp.dataVersion}:${stamp.changes}:${stamp.schema}`;
  }

  /** Runs a startup migration as one immediate transaction, one statement
      per call. A multi-statement `exec` under Bun 1.4.0 swallows a runtime
      fault and keeps running the statements after it (#1974), so a block
      written that way could commit half a migration and its marker. */
  private runAtomically(statements: readonly string[]): void {
    withStartupTransaction(this.db, () => {
      for (const statement of statements) this.db.run(statement);
    });
  }

  private meta(key: string): string | null {
    return this.db.query<MetaRow, [string]>("SELECT key, value FROM registry_meta WHERE key = ?").get(key)?.value ?? null;
  }

  private setMeta(key: string, value: string): void {
    this.db.query(`
      INSERT INTO registry_meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `).run(key, value);
  }

  private secureFiles(): void {
    for (const candidate of [this.filename, `${this.filename}-wal`, `${this.filename}-shm`]) {
      if (fs.existsSync(candidate)) fs.chmodSync(candidate, 0o600);
    }
  }

  private storageSignature(): string {
    return [this.filename, `${this.filename}-wal`].map((candidate) => {
      try {
        const stat = fs.statSync(candidate, { bigint: true });
        return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
        throw error;
      }
    }).join("|");
  }

  private rememberRevision(revision: number): void {
    this.revisionCache = { signature: this.storageSignature(), revision };
  }
}

const retiredPreparedReaderFinalizer = new FinalizationRegistry<{ reader: SqliteAgentRegistryStore; remaining: number }>((lease) => {
  lease.remaining--;
  if (lease.remaining === 0) lease.reader.close();
});

function registerRetiredPreparedReader(file: RegistryFile, reader: SqliteAgentRegistryStore): void {
  const targets = new Set<object>([file]);
  for (const key of Reflect.ownKeys(file)) {
    const value = Reflect.get(file,key);
    if (value && typeof value === "object") targets.add(value);
  }
  const lease = { reader, remaining: targets.size };
  for (const target of targets) retiredPreparedReaderFinalizer.register(target,lease);
}

/** Whether a registry store already holds a committed import, read without
    creating, migrating or importing anything. A missing file is `false`. */
export function sqliteRegistryStoreImported(filename: string): boolean {
  if (!fs.existsSync(filename)) return false;
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("SQLite registry modes require the Bun runtime");
  const db = observeSqlite(new sqlite.Database(filename, { readonly: true, strict: true }), "registry");
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const table = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'registry_meta'").get();
    if (!table) return false;
    return db.query<MetaRow, [string]>("SELECT key, value FROM registry_meta WHERE key = ?").get("migration_complete")?.value === "1";
  } finally {
    db.close();
  }
}
