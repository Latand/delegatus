import { redactMediaText } from "@/lib/externalRelay/mediaPrivacy";
import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { observeSqlite } from "@/lib/sqliteReadAttribution";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { deflateRawSync, inflateRawSync } from "node:zlib";

import type { Database as BunDatabase } from "bun:sqlite";

import { statePath } from "@/lib/configDir";
import { spawnLeasedHelper, unrefLeasedHelper } from "@/lib/helperLease";
import { performanceSpans } from "@/lib/performanceSpans";
import { SNIPPET_MATCH_CLOSE, SNIPPET_MATCH_OPEN } from "./snippet";
import { isFunctionWord, queryUnits, widerExpression, type QueryUnit } from "./queryUnits";
import { resolveProjectScope, type ProjectScope } from "./projectScope";

export const TRANSCRIPT_SEARCH_TOKENIZER = "FTS5 unicode61, remove_diacritics=0, tokenchars=#_";
/** Library pages reserve room for titles in HTTP and decoded MCP pages. */
export const TRANSCRIPT_RELEVANCE_PAGE_BYTES = 12 * 1024;
const RELEVANCE_SNIPPET_BYTES = 512;

export class TranscriptSearchPageTooLargeError extends Error {
  constructor() {
    super("transcript search metadata exceeds the page byte budget; refine the query or project scope");
    this.name = "TranscriptSearchPageTooLargeError";
  }
}

export const TRANSCRIPT_SEARCH_FIELDS = ["message.body"] as const;

export interface TranscriptIndexSource {
  path: string;
  project: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  size: number;
  mtimeMs: number;
}

/** Who authored an indexed message. The operator's own prompts are `user`. */
export type TranscriptSpeaker = "user" | "assistant";

export interface TranscriptSearchItem {
  snippet: string;
  speaker: TranscriptSpeaker;
  /** Number of indexed occurrences collapsed into this result. */
  duplicateCount: number;
  /** Unix seconds; undated records use the file time captured when first indexed. */
  timestamp: number | null;
  transcriptPath: string;
  byteOffset: number;
  lineNumber: number;
  project: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  matched?: string[];
  missing?: string[];
  fragments?: Array<Pick<TranscriptSearchItem, "snippet" | "speaker" | "timestamp" | "byteOffset" | "lineNumber">>;
  alsoIn?: { count: number; transcriptPaths: string[] };
}

export interface TranscriptCorpusStats {
  conversationsIndexed: number;
  messagesIndexed: number;
  fieldsSearched: readonly string[];
  tokenizer: string;
}

export interface TranscriptSearchResult {
  items: TranscriptSearchItem[];
  nextCursor: string | null;
  total: number;
  stats: TranscriptCorpusStats;
  order?: "newest" | "relevance";
  interpretedAs?: { units: string[]; ignored: string[] };
  projectScope?: ProjectScope;
  /** Conversations covering at least 60% of interpreted units, before folding. */
  strongTotal?: number;
}

export interface ParsedTranscriptMessage {
  body: string;
  speaker: "user" | "assistant";
  timestamp: number | null;
  byteOffset: number;
  lineNumber: number;
}

export type TranscriptMessageReader = (
  source: TranscriptIndexSource,
) => AsyncIterable<ParsedTranscriptMessage>;

export interface TranscriptIndexOptions {
  complete?: boolean;
  readMessages?: TranscriptMessageReader;
  /** Applies the same deliberate purge to a companion store (the tool-call
      analytics store). Runs after the index committed its own deletes. */
  alsoPurge?: TranscriptPurgeApplier;
  /** Time the complete pass stamps on newly archived originals (tests). */
  now?: () => number;
}

export interface TranscriptIndexResult {
  filesRead: number;
  filesSkipped: number;
  messagesIndexed: number;
  failures: Array<{ path: string; error: string }>;
  /** Originals a complete pass found gone and kept as archived. */
  archived?: number;
  /** Transcripts deleted from the index by explicit purge requests. */
  purged?: number;
}

export class InvalidTranscriptSearchCursorError extends Error {
  constructor() {
    super("transcript search cursor is invalid or belongs to another query");
    this.name = "InvalidTranscriptSearchCursorError";
  }
}

type Database = BunDatabase;

type FileIdentityRow = {
  size: number;
  mtime_ms: number;
  project: string;
  engine: string;
  messages_count: number;
};

/** One matched message as the ranking pass reads it: `values()` tuples,
    because a common word matches a third of the corpus and the objects would
    cost more than the query. */
type HitRow = [
  id: number,
  speaker: TranscriptSpeaker,
  bodyHash: string,
  timestamp: number,
  transcriptPath: string,
];

type TranscriptFileRow = {
  project: string;
  engine: "claude" | "codex" | "copilot" | "antigravity";
  mtime_ms: number;
};

interface RankedHit {
  id: number;
  speaker: TranscriptSpeaker;
  timestamp: number;
  transcriptPath: string;
}

/** One result row: the newest occurrence of a body, and how many the index
    holds for that speaker. */
interface CollapsedHit {
  newest: RankedHit;
  duplicateCount: number;
}

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("Transcript search requires the Bun runtime");
  return sqlite.Database;
}

const TRANSCRIPT_SEARCH_SCHEMA_VERSION = 6;
const TRANSCRIPT_SEARCH_MIGRATION_BATCH_SIZE = 256;
const DEFAULT_SEARCH_MIGRATION_RETRY_BASE_MS = 1_500;
const MAX_SEARCH_MIGRATION_RETRY_MS = 30_000;
let searchMigrationRetryBaseMs = DEFAULT_SEARCH_MIGRATION_RETRY_BASE_MS;

interface SearchBuildBackoff {
  delayMs: number;
  nextAttemptAt: number;
  lastReason: string;
}

type SearchIndexBuildResult =
  | { ok: true }
  | { ok: false; reason: string; retryAfterMs: number; nextAttemptAt: number; throttled: boolean };

export type SearchSchemaReadyResult =
  | { ready: true }
  | { ready: false; reason: string; retryAfterMs: number; nextAttemptAt: number; throttled: boolean };

const scheduledSearchIndexes = new Map<string, { promise: Promise<SearchIndexBuildResult>; ref: () => void }>();
const searchBuildBackoffs = new Map<string, SearchBuildBackoff>();
const searchBuildRetryTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearSearchBuildRetryTimer(filename: string): void {
  const timer = searchBuildRetryTimers.get(filename);
  if (!timer) return;
  clearTimeout(timer);
  searchBuildRetryTimers.delete(filename);
}

function clearSearchBuildBackoff(filename: string): void {
  searchBuildBackoffs.delete(filename);
  clearSearchBuildRetryTimer(filename);
}
const readySearchDatabases = new WeakSet<Database>();
// Readiness is schema metadata. Invalidate on either replacement of the file
// or a schema change; ordinary appends keep the same readiness. Bound the cache
// because tests and offline tools can choose many independent state roots.
const searchSchemas = new Map<string, { identity: string; schema: number; version: number; hit: number; vocabulary: number; bodyHash: number }>();
const newestExpressions = new Map<string, string>();

function normalizedBodyHash(body: string): string {
  const normalized = body.trim().replace(/\s+/gu, " ");
  return crypto.createHash("sha256").update(normalized).digest("hex");
}

function schemaVersion(db: Database): number {
  return db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
}

function hasBodyHashColumn(db: Database): boolean {
  return db.query<{ name: string }, []>("PRAGMA table_info(transcript_messages)").all()
    .some((column) => column.name === "body_hash");
}

function migrateSearchSchema(db: Database): void {
  const initialVersion = schemaVersion(db);
  if (initialVersion >= TRANSCRIPT_SEARCH_SCHEMA_VERSION && hasBodyHashColumn(db)) return;
  const mayRebuildFiles = initialVersion < 6;
  if (mayRebuildFiles) {
    db.exec("PRAGMA foreign_keys = OFF");
    db.exec("PRAGMA legacy_alter_table = ON");
  }
  let inTransaction = false;
  try {
    db.exec("BEGIN IMMEDIATE");
    inTransaction = true;
    // Re-read the schema version inside the write lock so a second migrator
    // racing a completed upgrade does not rebuild again or drop fresh state.
    const lockedVersion = schemaVersion(db);
    const hadBodyHash = hasBodyHashColumn(db);
    if (lockedVersion >= TRANSCRIPT_SEARCH_SCHEMA_VERSION && hadBodyHash) {
      db.exec("COMMIT");
      inTransaction = false;
      return;
    }
    if (!hadBodyHash) db.exec("ALTER TABLE transcript_messages ADD COLUMN body_hash TEXT");
    if (!hadBodyHash || lockedVersion < 3) {
      const pendingMessages = db.query<{ id: number; body: string }, [number, number]>(`
        SELECT id, body FROM transcript_messages WHERE body_hash IS NULL AND id > ?
        ORDER BY id
        LIMIT ?
      `);
      const update = db.query("UPDATE transcript_messages SET body_hash = ? WHERE id = ?");
      let lastId = 0;
      while (true) {
        const messages = pendingMessages.all(lastId, TRANSCRIPT_SEARCH_MIGRATION_BATCH_SIZE);
        for (const message of messages) update.run(normalizedBodyHash(message.body), message.id);
        if (messages.length < TRANSCRIPT_SEARCH_MIGRATION_BATCH_SIZE) break;
        lastId = messages.at(-1)!.id;
      }
    }
    const columns = db.query<{ name: string }, []>("PRAGMA table_info(transcript_messages)").all();
    if (!columns.some((column) => column.name === "sort_timestamp")) {
      // Adding the nullable column is metadata-only. Backfilling every row
      // belongs to background work; readers use timestamp/file time meanwhile.
      db.exec("ALTER TABLE transcript_messages ADD COLUMN sort_timestamp REAL");
    }
    if (lockedVersion < 4) {
      // Table replacement invalidates its old descriptor checkpoint as well.
      db.exec("DROP TABLE IF EXISTS transcript_checkpoints");
      db.exec(`
        ALTER TABLE transcript_messages RENAME TO transcript_messages_previous;
        ALTER TABLE transcript_files RENAME TO transcript_files_previous;
        CREATE TABLE transcript_files (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          project TEXT NOT NULL,
          engine TEXT NOT NULL CHECK(engine IN ('claude', 'codex', 'copilot', 'antigravity')),
          messages_count INTEGER NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        INSERT INTO transcript_files SELECT * FROM transcript_files_previous;
        CREATE TABLE transcript_messages (
          id INTEGER PRIMARY KEY,
          transcript_path TEXT NOT NULL,
          message_index INTEGER NOT NULL,
          speaker TEXT NOT NULL CHECK(speaker IN ('user', 'assistant')),
          timestamp INTEGER,
          byte_offset INTEGER NOT NULL,
          line_number INTEGER NOT NULL,
          body TEXT NOT NULL,
          body_hash TEXT NOT NULL,
          sort_timestamp REAL,
          UNIQUE(transcript_path, message_index),
          FOREIGN KEY(transcript_path) REFERENCES transcript_files(path) ON DELETE CASCADE
        );
        INSERT INTO transcript_messages SELECT * FROM transcript_messages_previous;
        DROP TABLE transcript_messages_previous;
        DROP TABLE transcript_files_previous;
        UPDATE transcript_messages
          SET sort_timestamp = COALESCE(timestamp,
            (SELECT mtime_ms / 1000.0 FROM transcript_files WHERE path = transcript_path))
          WHERE sort_timestamp IS NULL;
      `);
    } else if (lockedVersion < 6) {
      // Only `transcript_files.engine` widens its CHECK constraint in v6.
      // With `legacy_alter_table = ON` + `foreign_keys = OFF` (SQLite 3.26+,
      // including macOS 3.39.4), renaming `transcript_files` leaves both
      // `transcript_messages` and `transcript_checkpoints` untouched with
      // their `REFERENCES transcript_files(path) ON DELETE CASCADE` intact,
      // avoiding multi-GB message copies and preserving valid checkpoints.
      db.exec(`
        ALTER TABLE transcript_files RENAME TO transcript_files_previous;
        CREATE TABLE transcript_files (
          path TEXT PRIMARY KEY,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          project TEXT NOT NULL,
          engine TEXT NOT NULL CHECK(engine IN ('claude', 'codex', 'copilot', 'antigravity')),
          messages_count INTEGER NOT NULL,
          indexed_at INTEGER NOT NULL
        );
        INSERT INTO transcript_files (path, size, mtime_ms, project, engine, messages_count, indexed_at)
        SELECT path, size, mtime_ms, project, engine, messages_count, indexed_at FROM transcript_files_previous;
        DROP TABLE transcript_files_previous;
      `);
    }
    db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_search_sequence (
        singleton INTEGER PRIMARY KEY CHECK(singleton = 1), last_id INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO transcript_search_sequence VALUES
        (1, (SELECT COALESCE(MAX(id), 0) FROM transcript_messages));
      PRAGMA user_version = ${Math.max(lockedVersion, TRANSCRIPT_SEARCH_SCHEMA_VERSION)};
      COMMIT;
    `);
    inTransaction = false;
  } catch (error) {
    if (inTransaction) {
      try { db.exec("ROLLBACK"); } catch { /* transaction did not open */ }
    }
    throw error;
  } finally {
    if (mayRebuildFiles) {
      try { db.exec("PRAGMA legacy_alter_table = OFF"); } catch { /* ignore */ }
      try { db.exec("PRAGMA foreign_keys = ON"); } catch { /* ignore */ }
    }
  }
}

const transcriptPathIndex = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS transcript_messages_path
        ON transcript_messages(transcript_path, message_index)`,
]);

const transcriptHitIndex = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS transcript_messages_search_hit
        ON transcript_messages(id, speaker, body_hash, sort_timestamp, transcript_path)`,
]);

const transcriptTimeIndex = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS transcript_messages_time
        ON transcript_messages(sort_timestamp, speaker, transcript_path, timestamp)`,
]);

const transcriptBodyHashIndex = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS transcript_messages_body_hash
        ON transcript_messages(speaker, body_hash)`,
]);

function openWriterDatabase(): Database {
  const filename = statePath("transcript-search.sqlite");
  fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { create: true, strict: true }), "transcript-search");
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;");
    transcriptPathIndex.assertRepairAuthority(db, path.dirname(filename));
    transcriptHitIndex.assertRepairAuthority(db, path.dirname(filename));
    transcriptTimeIndex.assertRepairAuthority(db, path.dirname(filename));
    transcriptBodyHashIndex.assertRepairAuthority(db, path.dirname(filename));
    db.exec(`
      CREATE TABLE IF NOT EXISTS transcript_files (
        path TEXT PRIMARY KEY,
        size INTEGER NOT NULL,
        mtime_ms REAL NOT NULL,
        project TEXT NOT NULL,
        engine TEXT NOT NULL CHECK(engine IN ('claude', 'codex', 'copilot', 'antigravity')),
        messages_count INTEGER NOT NULL,
        indexed_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS transcript_messages (
        id INTEGER PRIMARY KEY,
        transcript_path TEXT NOT NULL,
        message_index INTEGER NOT NULL,
        speaker TEXT NOT NULL CHECK(speaker IN ('user', 'assistant')),
        timestamp INTEGER,
        byte_offset INTEGER NOT NULL,
        line_number INTEGER NOT NULL,
        body TEXT NOT NULL,
        body_hash TEXT NOT NULL,
        UNIQUE(transcript_path, message_index),
        FOREIGN KEY(transcript_path) REFERENCES transcript_files(path) ON DELETE CASCADE
      );
      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_messages_fts USING fts5(
        body,
        tokenize = "unicode61 remove_diacritics 0 tokenchars '#_'"
      );
    `);
    migrateSearchSchema(db);
    db.exec(`CREATE TABLE IF NOT EXISTS transcript_checkpoints (
      path TEXT PRIMARY KEY REFERENCES transcript_files(path) ON DELETE CASCADE,
      identity TEXT NOT NULL,
      size INTEGER NOT NULL,
      mtime_ms REAL NOT NULL,
      file_mtime_ms REAL NOT NULL,
      ctime_ms REAL NOT NULL,
      engine TEXT NOT NULL,
      messages_count INTEGER NOT NULL,
      cursor TEXT NOT NULL
    )`);
    /* An original that left disk keeps its rows: the complete pass records
       where it was and when it went, and the conversation view reads it back
       from here (`readArchivedTranscript`). Only an explicit purge deletes. */
    db.exec(`CREATE TABLE IF NOT EXISTS transcript_archive (
      path TEXT PRIMARY KEY REFERENCES transcript_files(path) ON DELETE CASCADE,
      original_size INTEGER NOT NULL,
      original_mtime_ms REAL NOT NULL,
      archived_at INTEGER NOT NULL
    )`);
    transcriptPathIndex.install(db, path.dirname(filename));
    if (db.query<{ found: number }, []>("SELECT 1 AS found FROM transcript_messages LIMIT 1").get() === null) {
      /* Empty fresh indexes are cheap to create before the first indexing pass. */
      db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS transcript_messages_vocab
          USING fts5vocab(transcript_messages_fts, row);
      `);
      transcriptHitIndex.install(db, path.dirname(filename));
      transcriptTimeIndex.install(db, path.dirname(filename));
    }
    secureDatabaseFiles(filename);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

/** Upgrade a legacy index and build its read accelerators outside the request thread. */
export function prepareTranscriptSearchIndexInBackground(): void {
  const filename = statePath("transcript-search.sqlite");
  const db = openWriterDatabase();
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS transcript_messages_vocab
        USING fts5vocab(transcript_messages_fts, row);
      UPDATE transcript_messages
      SET sort_timestamp = COALESCE(timestamp,
        (SELECT mtime_ms / 1000.0 FROM transcript_files WHERE path = transcript_path))
      WHERE sort_timestamp IS NULL;
    `);
    transcriptHitIndex.install(db, path.dirname(filename));
    transcriptTimeIndex.install(db, path.dirname(filename));
    transcriptBodyHashIndex.install(db, path.dirname(filename));
    secureDatabaseFiles(filename);
  } finally {
    db.close();
  }
}

function openQueryDatabase(): Database {
  const filename = statePath("transcript-search.sqlite");
  let stat: fs.Stats;
  try { stat = fs.statSync(filename); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return openWriterDatabase();
    throw error;
  }
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { readonly: true, strict: true }), "transcript-search");
  try {
    db.exec("PRAGMA busy_timeout = 250; PRAGMA query_only = ON; PRAGMA foreign_keys = ON;");
    const identity = `${stat.dev}:${stat.ino}`;
    const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
    const cached = searchSchemas.get(filename);
    const metadata = cached?.identity === identity && cached.schema === schema ? cached : db.query<{ version: number; hit: number; vocabulary: number; bodyHash: number }, []>(`
      SELECT user_version AS version,
        EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='transcript_messages_search_hit') AS hit,
        EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_messages_vocab') AS vocabulary,
        EXISTS(SELECT 1 FROM pragma_table_info('transcript_messages') WHERE name='body_hash') AS bodyHash
      FROM pragma_user_version
    `).get()!;
    if (metadata !== cached) {
      if (searchSchemas.size >= 16) searchSchemas.delete(searchSchemas.keys().next().value!);
      searchSchemas.set(filename, { ...metadata, identity, schema });
    }
    const currentVersion = metadata.version;
    // Only pre-v2 schemas (lacking `body_hash`, which read queries select) must
    // upgrade inline before reading. v2–v5 schemas already carry `body_hash`, so
    // reads execute immediately against the legacy schema while the leased worker
    // runs the table rebuild, `sort_timestamp` backfill, and index build off-thread
    // under the shared backoff schedule.
    if (currentVersion < 2 || !metadata.bodyHash) {
      db.close();
      openWriterDatabase().close();
      return openQueryDatabase();
    }
    if (currentVersion >= 4 && metadata.hit && metadata.vocabulary) readySearchDatabases.add(db);
    if (currentVersion < TRANSCRIPT_SEARCH_SCHEMA_VERSION || !metadata.hit || !metadata.vocabulary) void scheduleSearchIndexBuild(filename);
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

function recordSearchBuildFailure(filename: string, reason: string): {
  delayMs: number;
  nextAttemptAt: number;
} {
  const prev = searchBuildBackoffs.get(filename);
  const delayMs = prev && prev.delayMs >= searchMigrationRetryBaseMs
    ? Math.min(MAX_SEARCH_MIGRATION_RETRY_MS, prev.delayMs * 2)
    : searchMigrationRetryBaseMs;
  const nextAttemptAt = Date.now() + delayMs;
  if (searchBuildBackoffs.size >= 64 && !searchBuildBackoffs.has(filename)) {
    searchBuildBackoffs.delete(searchBuildBackoffs.keys().next().value!);
  }
  searchBuildBackoffs.set(filename, { delayMs, nextAttemptAt, lastReason: reason });
  return { delayMs, nextAttemptAt };
}

function scheduleSearchIndexBuild(filename: string, keepAlive = false): Promise<SearchIndexBuildResult> {
  const existing = scheduledSearchIndexes.get(filename);
  if (existing) {
    if (keepAlive) existing.ref();
    return existing.promise;
  }
  const now = Date.now();
  const activeBackoff = searchBuildBackoffs.get(filename);
  if (activeBackoff && now < activeBackoff.nextAttemptAt) {
    const retryAfterMs = Math.max(1, activeBackoff.nextAttemptAt - now);
    if (!keepAlive && !searchBuildRetryTimers.has(filename)) {
      const timer = setTimeout(() => {
        searchBuildRetryTimers.delete(filename);
        if (!fs.existsSync(filename)) return;
        void scheduleSearchIndexBuild(filename, false);
      }, retryAfterMs);
      timer.unref?.();
      searchBuildRetryTimers.set(filename, timer);
    }
    return Promise.resolve({
      ok: false,
      reason: activeBackoff.lastReason,
      retryAfterMs,
      nextAttemptAt: activeBackoff.nextAttemptAt,
      throttled: true,
    });
  }
  clearSearchBuildRetryTimer(filename);
  let resolveBuild!: (result: SearchIndexBuildResult) => void;
  const promise = new Promise<SearchIndexBuildResult>((resolve) => { resolveBuild = resolve; });
  let ref = () => {};
  const entry = { promise, ref: () => ref() };
  scheduledSearchIndexes.set(filename, entry);
  try {
    /* Under a lease: it ends with this Viewer instead of holding the service
       cgroup after it (src/lib/helperLease.ts). */
    const proc = spawnLeasedHelper("transcript-search-index", {
      command: process.execPath,
      args: [transcriptSearchWorkerPath()],
      cwd: process.cwd(),
      env: { ...process.env, LLV_STATE_DIR: path.dirname(filename) },
    }, path.dirname(filename));
    ref = () => {
      proc.ref();
      for (const stream of proc.stdio) (stream as unknown as { ref?: () => void } | null)?.ref?.();
    };
    let settled = false;
    const settle = (failure: string | null) => {
      if (settled) return;
      settled = true;
      if (scheduledSearchIndexes.get(filename) === entry) scheduledSearchIndexes.delete(filename);
      if (failure) {
        const { delayMs, nextAttemptAt } = recordSearchBuildFailure(filename, failure);
        console.error(`[transcript-search] ${failure}; migration will retry with backoff`);
        resolveBuild({ ok: false, reason: failure, retryAfterMs: delayMs, nextAttemptAt, throttled: false });
      } else {
        clearSearchBuildBackoff(filename);
        resolveBuild({ ok: true });
      }
    };
    proc.once("error", () => settle("index worker failed"));
    proc.once("exit", (code, signal) => settle(code === 0 ? null : `index worker exited with status ${code ?? signal}`));
    if (!keepAlive) unrefLeasedHelper(proc);
  } catch (error) {
    if (scheduledSearchIndexes.get(filename) === entry) scheduledSearchIndexes.delete(filename);
    const detail = error instanceof Error ? error.message : String(error);
    const reason = `could not start index worker: ${detail}`;
    const { delayMs, nextAttemptAt } = recordSearchBuildFailure(filename, reason);
    console.error("[transcript-search] could not start index worker; migration will retry with backoff");
    resolveBuild({ ok: false, reason, retryAfterMs: delayMs, nextAttemptAt, throttled: false });
  }
  return promise;
}

type SearchReadinessProbe =
  | { exists: false }
  | { exists: true; version: number; hit: boolean; vocabulary: boolean }
  | { exists: true; error: string };

function probeTranscriptSearchReadiness(filename: string): SearchReadinessProbe {
  try {
    fs.statSync(filename);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { exists: false };
    return { exists: true, error: error instanceof Error ? error.message : String(error) };
  }
  const Database = sqliteDatabase();
  let probe: Database | null = null;
  try {
    probe = observeSqlite(new Database(filename, { readonly: true, strict: true }), "transcript-search");
    probe.exec("PRAGMA busy_timeout = 50; PRAGMA query_only = ON;");
    const row = probe.query<{ version: number; hit: number; vocabulary: number }, []>(`
      SELECT user_version AS version,
        EXISTS(SELECT 1 FROM sqlite_master WHERE type='index' AND name='transcript_messages_search_hit') AS hit,
        EXISTS(SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_messages_vocab') AS vocabulary
      FROM pragma_user_version
    `).get()!;
    return { exists: true, version: row.version, hit: Boolean(row.hit), vocabulary: Boolean(row.vocabulary) };
  } catch (error) {
    return { exists: true, error: error instanceof Error ? error.message : String(error) };
  } finally {
    try { probe?.close(); } catch { /* ignore */ }
  }
}

/** Ensures an existing legacy transcript-search DB finishes schema upgrade
    inside the leased background worker before the Viewer opens the writer
    connection, keeping DDL/copy work and SQLite lock waits off the Viewer's
    main event loop. Never falls back to inline main-thread DDL on failure,
    and shares one per-DB retry deadline across feeds and search queries
    (including when v6 committed before read accelerators finished). */
export async function ensureTranscriptSearchSchemaReadyOffThread(): Promise<SearchSchemaReadyResult> {
  const filename = statePath("transcript-search.sqlite");
  const initial = probeTranscriptSearchReadiness(filename);
  if (!initial.exists) {
    clearSearchBuildBackoff(filename);
    return { ready: true };
  }
  if ("error" in initial) {
    const active = searchBuildBackoffs.get(filename);
    const now = Date.now();
    if (active && now < active.nextAttemptAt) {
      return {
        ready: false,
        reason: active.lastReason,
        retryAfterMs: Math.max(1, active.nextAttemptAt - now),
        nextAttemptAt: active.nextAttemptAt,
        throttled: true,
      };
    }
    const reason = `schema probe failed: ${initial.error}`;
    const { delayMs, nextAttemptAt } = recordSearchBuildFailure(filename, reason);
    return { ready: false, reason, retryAfterMs: delayMs, nextAttemptAt, throttled: false };
  }
  if (initial.version >= TRANSCRIPT_SEARCH_SCHEMA_VERSION) {
    // Only clear shared backoff once the read accelerators that the same
    // background worker builds are also present; partial-v6 DBs keep the
    // existing retry deadline while still letting writers proceed on v6.
    if (initial.hit && initial.vocabulary) clearSearchBuildBackoff(filename);
    return { ready: true };
  }
  const build = await scheduleSearchIndexBuild(filename, true);
  if (!build.ok) {
    return {
      ready: false,
      reason: build.reason,
      retryAfterMs: build.retryAfterMs,
      nextAttemptAt: build.nextAttemptAt,
      throttled: build.throttled,
    };
  }
  const after = probeTranscriptSearchReadiness(filename);
  if (!after.exists) {
    clearSearchBuildBackoff(filename);
    return { ready: true };
  }
  if ("error" in after) {
    const reason = `post-migration schema probe failed: ${after.error}`;
    const { delayMs, nextAttemptAt } = recordSearchBuildFailure(filename, reason);
    return { ready: false, reason, retryAfterMs: delayMs, nextAttemptAt, throttled: false };
  }
  if (after.version < TRANSCRIPT_SEARCH_SCHEMA_VERSION) {
    const reason = `schema remained at v${after.version}`;
    const { delayMs, nextAttemptAt } = recordSearchBuildFailure(filename, reason);
    return { ready: false, reason, retryAfterMs: delayMs, nextAttemptAt, throttled: false };
  }
  if (after.hit && after.vocabulary) {
    clearSearchBuildBackoff(filename);
  } else {
    recordSearchBuildFailure(filename, "search read accelerators incomplete after migration");
  }
  return { ready: true };
}

/** Test-only seam to tune or reset per-DB off-thread migration backoff state. */
export function setTranscriptSearchMigrationRetryBackoffForTests(baseMs: number | null): void {
  for (const timer of searchBuildRetryTimers.values()) clearTimeout(timer);
  searchBuildRetryTimers.clear();
  searchBuildBackoffs.clear();
  searchMigrationRetryBaseMs = baseMs === null
    ? DEFAULT_SEARCH_MIGRATION_RETRY_BASE_MS
    : Math.max(10, Math.floor(baseMs));
}

/** Background index builds this process started that have not exited yet. */
export function pendingTranscriptSearchIndexBuilds(): number {
  return scheduledSearchIndexes.size;
}

export function transcriptSearchWorkerPath(cwd = process.cwd()): string {
  const bundled = path.join(cwd, ".next/server/transcript-search-index-worker.js");
  return fs.existsSync(bundled) ? bundled : path.join(cwd, "src/lib/transcriptSearchIndex.worker.ts");
}

function secureDatabaseFiles(filename: string): void {
  for (const candidate of [filename, `${filename}-wal`, `${filename}-shm`]) {
    try {
      fs.chmodSync(candidate, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
}

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((item): item is Record<string, unknown> => record(item) !== null)
    : [];
}

function textContent(value: unknown): string {
  if (typeof value === "string") return value.trim();
  return records(value)
    .filter((part) => part.type === "text" || part.type === "input_text" || part.type === "output_text")
    .map((part) => typeof part.text === "string" ? part.text : "")
    .filter(Boolean)
    .join("\n")
    .trim();
}

function unixTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? Math.floor(millis / 1_000) : null;
}

function messageFromRecord(
  parsed: Record<string, unknown>,
  source: Pick<TranscriptIndexSource, "engine">,
  byteOffset: number,
  lineNumber: number,
): (ParsedTranscriptMessage & { representation: "claude" | "response" | "event" | "copilot" | "antigravity" }) | null {
  let speaker: "user" | "assistant" | null = null;
  let body = "";
  let representation: "claude" | "response" | "event" | "copilot" | "antigravity" = "claude";
  if (source.engine === "claude" && (parsed.type === "user" || parsed.type === "assistant")) {
    speaker = parsed.type;
    body = textContent(record(parsed.message)?.content);
  } else if (source.engine === "codex" && parsed.type === "response_item") {
    representation = "response";
    const payload = record(parsed.payload);
    if (payload?.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      speaker = payload.role;
      body = textContent(payload.content);
    } else if (payload?.type === "agent_message") {
      speaker = "assistant";
      body = textContent(payload.content);
    }
  } else if (source.engine === "codex" && parsed.type === "event_msg") {
    representation = "event";
    const payload = record(parsed.payload);
    if (payload?.type === "user_message") {
      speaker = "user";
      body = typeof payload.message === "string" ? payload.message.trim() : "";
    } else if (payload?.type === "agent_message") {
      speaker = "assistant";
      body = typeof payload.message === "string" ? payload.message.trim() : "";
    }
  } else if ((source.engine === "copilot" || source.engine === "antigravity") && (parsed.type === "user.message" || parsed.type === "assistant.message")) {
    representation = source.engine;
    speaker = parsed.type === "user.message" ? "user" : "assistant";
    body = textContent(record(parsed.data)?.content);
  }
  if (!speaker || !body) return null;
  return {
    body: redactMediaText(body),
    speaker,
    timestamp: unixTimestamp(parsed.timestamp ?? parsed.created_at),
    byteOffset,
    lineNumber,
    representation,
  };
}

/** Recheck a projected excerpt against the exact indexed record in a pinned
 * transcript. An oversized, moved or rewritten record proves nothing. */
export function readIndexedMessageAt(descriptor: number, size: number, engine: TranscriptIndexSource["engine"], byteOffset: number) {
  if (!Number.isSafeInteger(byteOffset) || byteOffset < 0 || byteOffset >= size) return null;
  const buffer = Buffer.allocUnsafe(Math.min(size - byteOffset, 128 * 1024));
  const read = fs.readSync(descriptor, buffer, 0, buffer.length, byteOffset);
  const newline = buffer.subarray(0, read).indexOf(10);
  if (!read || newline < 0 && byteOffset + read !== size) return null;
  try {
    const parsed = record(JSON.parse(buffer.toString("utf8", 0, newline < 0 ? read : newline)));
    return parsed ? messageFromRecord(parsed, { engine }, byteOffset, 0) : null;
  } catch { return null; }
}

async function* transcriptLines(
  pathname: string, file: fs.promises.FileHandle, size: number, cursor: TranscriptCheckpoint,
): AsyncGenerator<{ bytes: Buffer; byteOffset: number; lineNumber: number; nextOffset?: number }> {
  let fragments: Buffer[] = [];
  let fragmentBytes = 0;
  let lineOffset = cursor.byteOffset;
  let lineNumber = cursor.lineNumber;
  let streamOffset = cursor.byteOffset;
  if (streamOffset >= size) return;
  for await (const chunk of fs.createReadStream(pathname, { fd: file, autoClose: false, start: streamOffset, end: size - 1 })) {
    const lines = performanceSpans.sync("transcript.index", () => {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const rows: Array<{ bytes: Buffer; byteOffset: number; lineNumber: number; nextOffset: number }> = [];
      let start = 0;
      while (true) {
        const newline = bytes.indexOf(0x0a, start);
        if (newline < 0) break;
        const tail = bytes.subarray(start, newline);
        const totalBytes = fragmentBytes + tail.length;
        const combined = fragments.length
          ? Buffer.concat(tail.length ? [...fragments, tail] : fragments, totalBytes)
          : tail;
        const line = combined.at(-1) === 0x0d ? combined.subarray(0, -1) : combined;
        rows.push({ bytes: line, byteOffset: lineOffset, lineNumber, nextOffset: streamOffset + newline + 1 });
        lineNumber += 1;
        fragments = [];
        fragmentBytes = 0;
        start = newline + 1;
        lineOffset = streamOffset + start;
      }
      if (start < bytes.length) {
        const remainder = bytes.subarray(start);
        fragments.push(remainder);
        fragmentBytes += remainder.length;
      }
      streamOffset += bytes.length;
      return rows;
    });
    for (const line of lines) yield line;
  }
  if (fragmentBytes) {
    const line = performanceSpans.sync("transcript.index", () => {
      const combined = fragments.length === 1 ? fragments[0]! : Buffer.concat(fragments, fragmentBytes);
      return combined.at(-1) === 0x0d ? combined.subarray(0, -1) : combined;
    });
    yield { bytes: line, byteOffset: lineOffset, lineNumber };
  }
}

async function* readTranscriptMessages(
  source: TranscriptIndexSource, file: fs.promises.FileHandle, cursor: TranscriptCheckpoint,
): AsyncGenerator<ParsedTranscriptMessage> {
  const recentOrder = [...cursor.recent];
  const recent = new Map(recentOrder.map(entry => [entry.key, entry.message]));
  for await (const line of transcriptLines(source.path, file, source.size, cursor)) {
    const indexed = performanceSpans.sync("transcript.index", () => {
      if (!line.bytes.length) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line.bytes.toString("utf8"));
      } catch {
        return null;
      }
      const message = messageFromRecord(record(parsed) ?? {}, source, line.byteOffset, line.lineNumber);
      if (!message) return null;
      if (message.representation !== "claude") {
        const key = crypto.createHash("sha256").update(`${message.speaker}\0${message.body}`).digest("hex");
        const previous = recent.get(key);
        const closeInTime = previous
          && (message.timestamp !== null && previous.timestamp !== null
            ? Math.abs(message.timestamp - previous.timestamp) <= 2
            : message.lineNumber - previous.lineNumber <= 2);
        if (previous && previous.representation !== message.representation && closeInTime) return null;
        const remembered = {
          representation: message.representation,
          timestamp: message.timestamp,
          lineNumber: message.lineNumber,
        };
        recent.set(key, remembered);
        recentOrder.push({ key, message: remembered });
        while (recentOrder.length > 8) {
          const expired = recentOrder.shift()!;
          if (recent.get(expired.key) === expired.message) recent.delete(expired.key);
        }
      }
      return {
        body: message.body,
        speaker: message.speaker,
        timestamp: message.timestamp,
        byteOffset: message.byteOffset,
        lineNumber: message.lineNumber,
      };
    });
    if (line.nextOffset !== undefined) {
      cursor.byteOffset = line.nextOffset;
      cursor.lineNumber = line.lineNumber + 1;
      cursor.messageIndex += indexed ? 1 : 0;
      cursor.recent = [...recentOrder];
    }
    if (indexed) yield indexed;
  }
}

type RecentMessage = { representation: "response" | "event" | "copilot" | "antigravity"; timestamp: number | null; lineNumber: number };
type TranscriptCheckpoint = {
  byteOffset: number;
  lineNumber: number;
  messageIndex: number;
  recent: Array<{ key: string; message: RecentMessage }>;
};
type CheckpointRow = {
  identity: string; size: number; mtime_ms: number; file_mtime_ms: number; ctime_ms: number;
  engine: string; messages_count: number; cursor: string;
};

function fileIdentity(stat: fs.Stats): string {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeMs}`;
}

function readCheckpoint(row: CheckpointRow | null, current: FileIdentityRow | null): TranscriptCheckpoint | null {
  if (!row || !current || row.size !== current.size || row.mtime_ms !== current.mtime_ms
    || row.engine !== current.engine || row.messages_count !== current.messages_count) return null;
  try {
    const cursor: TranscriptCheckpoint = JSON.parse(row.cursor);
    if (!Number.isSafeInteger(cursor.byteOffset) || cursor.byteOffset < 0 || cursor.byteOffset > row.size
      || !Number.isSafeInteger(cursor.lineNumber) || cursor.lineNumber < 1
      || !Number.isSafeInteger(cursor.messageIndex) || cursor.messageIndex < 0 || cursor.messageIndex > current.messages_count
      || !Array.isArray(cursor.recent) || cursor.recent.length > 8) return null;
    for (const entry of cursor.recent) {
      if (!entry || typeof entry.key !== "string" || !/^[a-f0-9]{64}$/.test(entry.key)
        || !entry.message || !["response", "event", "copilot", "antigravity"].includes(entry.message.representation)
        || !(entry.message.timestamp === null || Number.isFinite(entry.message.timestamp))
        || !Number.isSafeInteger(entry.message.lineNumber) || entry.message.lineNumber < 1
        || entry.message.lineNumber >= cursor.lineNumber) return null;
    }
    return cursor;
  } catch { return null; }
}

function removeTranscript(db: Database, pathname: string): void {
  db.query("DELETE FROM transcript_messages_fts WHERE rowid IN (SELECT id FROM transcript_messages WHERE transcript_path = ?)")
    .run(pathname);
  db.query("DELETE FROM transcript_messages WHERE transcript_path = ?").run(pathname);
  db.query("DELETE FROM transcript_files WHERE path = ?").run(pathname);
}

/** Where deliberate deletions wait for the next indexing pass. The request
    is an append to a small file, so a delete route never waits on the index's
    write lock; the pass that applies it owns that lock anyway. */
export function transcriptPurgeRequestPath(): string {
  return statePath("transcript-search-purge.jsonl");
}

/**
 * Asks the next indexing pass to delete these transcripts from the search
 * index and the tool-call analytics store. This is the deliberate path (the
 * operator deleted the conversation); an original that merely left disk is
 * archived and kept.
 */
export async function requestTranscriptIndexPurge(paths: readonly string[]): Promise<void> {
  const lines = paths.filter((pathname) => typeof pathname === "string" && pathname.length > 0)
    .map((pathname) => JSON.stringify({ path: pathname, requestedAt: Date.now() }) + "\n").join("");
  if (!lines) return;
  const filename = transcriptPurgeRequestPath();
  await fs.promises.mkdir(path.dirname(filename), { recursive: true, mode: 0o700 });
  await fs.promises.appendFile(filename, lines, { mode: 0o600 });
}

/** Claims the pending purge requests: an earlier claim that was not finished
    first, else the current request file, renamed so later appends start a
    new one. Returns the claimed file and the paths it names. */
function claimPurgeRequests(): { claimed: string; paths: string[] } | null {
  const filename = transcriptPurgeRequestPath();
  const claimed = `${filename}.applying`;
  if (!fs.existsSync(claimed)) {
    try { fs.renameSync(filename, claimed); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }
  const paths = new Set<string>();
  for (const line of fs.readFileSync(claimed, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line) as { path?: unknown };
      if (typeof parsed.path === "string" && parsed.path) paths.add(parsed.path);
    } catch { /* a torn final line names nothing */ }
  }
  return { claimed, paths: [...paths] };
}

export type TranscriptPurgeApplier = (paths: readonly string[]) => void | Promise<void>;

async function applyPurgeRequests(db: Database, alsoPurge?: TranscriptPurgeApplier): Promise<number> {
  const request = claimPurgeRequests();
  if (!request) return 0;
  if (request.paths.length) {
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const pathname of request.paths) removeTranscript(db, pathname);
      db.exec("COMMIT");
    } catch (error) {
      try { db.exec("ROLLBACK"); } catch { /* transaction did not open */ }
      throw error;
    }
    // The claim stays until every store applied it; both deletes are idempotent.
    await alsoPurge?.(request.paths);
  }
  fs.rmSync(request.claimed, { force: true });
  return request.paths.length;
}

export interface ArchivedTranscriptMessage {
  speaker: TranscriptSpeaker;
  body: string;
  timestamp: number | null;
  lineNumber: number;
}

export interface ArchivedTranscript {
  path: string;
  project: string;
  engine: TranscriptIndexSource["engine"];
  /** When the indexing pass found the original gone, in milliseconds; null
      while no complete pass has recorded it yet. */
  archivedAtMs: number | null;
  originalSize: number;
  originalMtimeMs: number;
  /** The index's version of this conversation; changes when rows change. */
  revision: string;
  messages: ArchivedTranscriptMessage[];
}

/** Most message bytes one archived conversation is read back with. Older
    messages beyond it are left out, newest kept, and the result says so. */
export const ARCHIVED_TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;

export interface ArchivedTranscriptIdentity {
  path: string;
  project: string;
  engine: TranscriptIndexSource["engine"];
  archivedAtMs: number | null;
  originalSize: number;
  originalMtimeMs: number;
  /** The first indexed user message, for a title. */
  firstUserMessage: string | null;
}

/** Catalog identity of indexed transcripts, keyed by path: what a conversation
    card needs before its messages are read. Read-only; unknown paths are absent. */
export function readArchivedTranscriptIdentities(paths: readonly string[]): Map<string, ArchivedTranscriptIdentity> {
  const found = new Map<string, ArchivedTranscriptIdentity>();
  const filename = statePath("transcript-search.sqlite");
  if (!paths.length || !fs.existsSync(filename)) return found;
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { readonly: true, strict: true }), "transcript-search");
  try {
    db.exec("PRAGMA busy_timeout = 250; PRAGMA query_only = ON;");
    const hasArchive = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_archive'").get());
    const file = db.query<{ project: string; engine: TranscriptIndexSource["engine"]; size: number; mtime_ms: number }, [string]>(
      "SELECT project, engine, size, mtime_ms FROM transcript_files WHERE path = ?",
    );
    const archive = hasArchive ? db.query<{ original_size: number; original_mtime_ms: number; archived_at: number }, [string]>(
      "SELECT original_size, original_mtime_ms, archived_at FROM transcript_archive WHERE path = ?",
    ) : null;
    const first = db.query<{ body: string }, [string]>(
      "SELECT body FROM transcript_messages WHERE transcript_path = ? AND speaker = 'user' ORDER BY message_index LIMIT 1",
    );
    for (const pathname of new Set(paths)) {
      const row = file.get(pathname);
      if (!row) continue;
      const kept = archive?.get(pathname) ?? null;
      found.set(pathname, {
        path: pathname,
        project: row.project,
        engine: row.engine,
        archivedAtMs: kept ? kept.archived_at * 1_000 : null,
        originalSize: kept?.original_size ?? row.size,
        originalMtimeMs: kept?.original_mtime_ms ?? row.mtime_ms,
        firstUserMessage: first.get(pathname)?.body ?? null,
      });
    }
    return found;
  } finally {
    db.close();
  }
}

/**
 * The indexed user and assistant messages of a transcript, in transcript
 * order, for a conversation whose original is no longer on disk. Read-only:
 * an absent index or an unknown path answers null and never creates either.
 */
export function readArchivedTranscript(pathname: string): (ArchivedTranscript & { truncated: boolean }) | null {
  const filename = statePath("transcript-search.sqlite");
  if (!fs.existsSync(filename)) return null;
  const Database = sqliteDatabase();
  const db = observeSqlite(new Database(filename, { readonly: true, strict: true }), "transcript-search");
  try {
    db.exec("PRAGMA busy_timeout = 250; PRAGMA query_only = ON;");
    db.exec("BEGIN");
    try {
      const file = db.query<{ project: string; engine: TranscriptIndexSource["engine"]; size: number; mtime_ms: number; messages_count: number; indexed_at: number }, [string]>(
        "SELECT project, engine, size, mtime_ms, messages_count, indexed_at FROM transcript_files WHERE path = ?",
      ).get(pathname);
      if (!file) return null;
      const hasArchive = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_archive'").get());
      const archive = hasArchive ? db.query<{ original_size: number; original_mtime_ms: number; archived_at: number }, [string]>(
        "SELECT original_size, original_mtime_ms, archived_at FROM transcript_archive WHERE path = ?",
      ).get(pathname) : null;
      const rows = db.query(
        "SELECT speaker, body, timestamp, line_number FROM transcript_messages WHERE transcript_path = ? ORDER BY message_index DESC",
      ).values(pathname) as Array<[TranscriptSpeaker, string, number | null, number]>;
      const messages: ArchivedTranscriptMessage[] = [];
      let bytes = 0;
      let truncated = false;
      for (const [speaker, body, timestamp, lineNumber] of rows) {
        bytes += Buffer.byteLength(body);
        if (bytes > ARCHIVED_TRANSCRIPT_MAX_BYTES && messages.length) { truncated = true; break; }
        messages.push({ speaker, body, timestamp, lineNumber });
      }
      messages.reverse();
      return {
        path: pathname,
        project: file.project,
        engine: file.engine,
        archivedAtMs: archive ? archive.archived_at * 1_000 : null,
        originalSize: archive?.original_size ?? file.size,
        originalMtimeMs: archive?.original_mtime_ms ?? file.mtime_ms,
        revision: `${file.indexed_at}:${file.messages_count}:${file.size}`,
        messages,
        truncated,
      };
    } finally {
      db.exec("COMMIT");
    }
  } finally {
    db.close();
  }
}

export async function indexTranscriptSources(
  sources: readonly TranscriptIndexSource[],
  options: TranscriptIndexOptions = {},
): Promise<TranscriptIndexResult> {
  const db = performanceSpans.sync("transcript.index", openWriterDatabase);
  let filesRead = 0;
  let filesSkipped = 0;
  let messagesIndexed = 0;
  let archived = 0;
  const failures: TranscriptIndexResult["failures"] = [];
  try {
    const purged = await applyPurgeRequests(db, options.alsoPurge);
    /* Archived originals that come back (a restored file, a root that was
       briefly unreadable) are live again once a pass reads them. */
    const archivedPaths = performanceSpans.sync("transcript.index", () =>
      new Set(db.query<{ path: string }, []>("SELECT path FROM transcript_archive").all().map((row) => row.path)));
    const unarchive = db.query("DELETE FROM transcript_archive WHERE path = ?");
    const identity = performanceSpans.sync("transcript.index", () => db.query<FileIdentityRow, [string]>(
      "SELECT size, mtime_ms, project, engine, messages_count FROM transcript_files WHERE path = ?",
    ));
    const updateMetadata = performanceSpans.sync("transcript.index", () => db.query(
      "UPDATE transcript_files SET project = ?, engine = ? WHERE path = ?",
    ));
    for (const listedSource of sources) {
      let file: fs.promises.FileHandle | undefined;
      try {
        // Open and stat the descriptor we will read, rather than trusting a
        // scanner inventory that may precede rotation or another append.
        file = options.readMessages ? undefined : await fs.promises.open(listedSource.path, "r");
        const stat = await file?.stat();
        // Preserve the feed's captured file time for undated-message ordering;
        // descriptor times independently fence the checkpoint and rewrite check.
        const source = stat ? { ...listedSource, size: stat.size } : listedSource;
        const current = performanceSpans.sync("transcript.index", () => identity.get(source.path));
        const saved = performanceSpans.sync("transcript.index", () => db.query<CheckpointRow, [string]>(
          "SELECT identity, size, mtime_ms, file_mtime_ms, ctime_ms, engine, messages_count, cursor FROM transcript_checkpoints WHERE path = ?",
        ).get(source.path));
        const checkpoint = stat && stat.ino !== 0 && saved?.identity === fileIdentity(stat)
          ? readCheckpoint(saved, current) : null;
        if (current?.size === source.size && current.mtime_ms === source.mtimeMs && current.engine === source.engine
          && (!stat || (checkpoint && saved?.file_mtime_ms === stat.mtimeMs && saved.ctime_ms === stat.ctimeMs))) {
          if (current.project !== source.project) {
            performanceSpans.sync("transcript.index", () => updateMetadata.run(source.project, source.engine, source.path));
          }
          if (archivedPaths.delete(source.path)) performanceSpans.sync("transcript.index", () => unarchive.run(source.path));
          filesSkipped += 1;
          continue;
        }
        // Same-file growth assumes the already-written prefix is unchanged:
        // agent transcripts are append-only. Combined rewrite plus growth
        // between scans is excluded from this guarantee. Truncation, rotation,
        // engine changes and same-size rewrites rebuild from byte zero.
        const incremental = !!(checkpoint && current && source.size > current.size && current.engine === source.engine);
        const cursor: TranscriptCheckpoint = incremental ? checkpoint! : { byteOffset: 0, lineNumber: 1, messageIndex: 0, recent: [] };
        const startMessageIndex = cursor.messageIndex;
        const readMessages = options.readMessages ?? ((input: TranscriptIndexSource) => readTranscriptMessages(input, file!, cursor));
        performanceSpans.sync("transcript.index", () => {
          filesRead += 1;
          db.exec("BEGIN IMMEDIATE");
        });
        // Retain unchanged rows when a transcript grows: their IDs and undated
        // fallback times belong to existing paging snapshots. New IDs never reuse
        // deleted IDs, including after a complete prune of the index.
        performanceSpans.sync("transcript.index", () => db.query(`
          INSERT INTO transcript_files(path, size, mtime_ms, project, engine, messages_count, indexed_at)
          VALUES (?, ?, ?, ?, ?, 0, ?)
          ON CONFLICT(path) DO UPDATE SET size = excluded.size, mtime_ms = excluded.mtime_ms,
            project = excluded.project, engine = excluded.engine, indexed_at = excluded.indexed_at
        `).run(source.path, source.size, source.mtimeMs, source.project, source.engine, Math.floor(Date.now() / 1_000)));
        let lastId = performanceSpans.sync("transcript.index", () => db.query<{ last_id: number }, []>("SELECT last_id FROM transcript_search_sequence WHERE singleton = 1").get()!.last_id);
        const existing = performanceSpans.sync("transcript.index", () => db.query<{ id: number; speaker: string; timestamp: number | null; byte_offset: number; line_number: number; body: string }, [string, number]>(
          "SELECT id, speaker, timestamp, byte_offset, line_number, body FROM transcript_messages WHERE transcript_path = ? AND message_index = ?",
        ));
        const insert = performanceSpans.sync("transcript.index", () => db.query(`
          INSERT INTO transcript_messages(id, transcript_path, message_index, speaker, timestamp, byte_offset, line_number, body, body_hash, sort_timestamp)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `));
        let messageIndex = startMessageIndex;
        for await (const message of readMessages(source)) {
          performanceSpans.sync("transcript.index", () => {
            const prior = existing.get(source.path, messageIndex);
            if (prior && prior.body === message.body && prior.speaker === message.speaker
              && prior.timestamp === message.timestamp && prior.byte_offset === message.byteOffset
              && prior.line_number === message.lineNumber) {
              messageIndex += 1;
              return;
            }
            if (prior) {
              db.query("DELETE FROM transcript_messages_fts WHERE rowid = ?").run(prior.id);
              db.query("DELETE FROM transcript_messages WHERE id = ?").run(prior.id);
            }
            const id = ++lastId;
            insert.run(id, source.path, messageIndex, message.speaker, message.timestamp,
              message.byteOffset, message.lineNumber, message.body, normalizedBodyHash(message.body),
              message.timestamp ?? source.mtimeMs / 1000);
            db.query("INSERT INTO transcript_messages_fts(rowid, body) VALUES (?, ?)").run(id, message.body);
            messageIndex += 1;
          });
        }
        if (file && stat) {
          const after = await file.stat();
          const named = await fs.promises.stat(source.path);
          if ([after, named].some(current => fileIdentity(current) !== fileIdentity(stat)
            || current.size < stat.size || (current.size === stat.size
              && (current.mtimeMs !== stat.mtimeMs || current.ctimeMs !== stat.ctimeMs)))) {
            throw new Error("Transcript changed while indexing; the next scan will retry");
          }
          // A concurrent append is beyond the bounded descriptor read; commit
          // this snapshot's size so the next pass consumes those later bytes.
          performanceSpans.sync("transcript.index", () => db.query(`
            INSERT INTO transcript_checkpoints(path, identity, size, mtime_ms, file_mtime_ms, ctime_ms, engine, messages_count, cursor)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(path) DO UPDATE SET identity = excluded.identity, size = excluded.size,
              mtime_ms = excluded.mtime_ms, file_mtime_ms = excluded.file_mtime_ms,
              ctime_ms = excluded.ctime_ms, engine = excluded.engine,
              messages_count = excluded.messages_count, cursor = excluded.cursor
          `).run(source.path, fileIdentity(stat), stat.size, source.mtimeMs, stat.mtimeMs, stat.ctimeMs, source.engine, messageIndex, JSON.stringify(cursor)));
        } else {
          db.query("DELETE FROM transcript_checkpoints WHERE path = ?").run(source.path);
        }
        performanceSpans.sync("transcript.index", () => db.query(`DELETE FROM transcript_messages_fts WHERE rowid IN (
          SELECT id FROM transcript_messages WHERE transcript_path = ? AND message_index >= ?
        )`).run(source.path, messageIndex));
        performanceSpans.sync("transcript.index", () => {
          db.query("DELETE FROM transcript_messages WHERE transcript_path = ? AND message_index >= ?").run(source.path, messageIndex);
          db.query("UPDATE transcript_search_sequence SET last_id = ? WHERE singleton = 1").run(lastId);
          db.query("UPDATE transcript_files SET messages_count = ? WHERE path = ?").run(messageIndex, source.path);
          if (archivedPaths.has(source.path)) unarchive.run(source.path);
          db.exec("COMMIT");
          archivedPaths.delete(source.path);
          messagesIndexed += messageIndex - startMessageIndex;
        });
      } catch (error) {
        performanceSpans.sync("transcript.index", () => { try { db.exec("ROLLBACK"); } catch { /* transaction did not open */ } });
        failures.push({
          path: listedSource.path,
          error: error instanceof Error ? error.message : String(error),
        });
      } finally {
        await file?.close();
      }
    }
    if (options.complete) {
      const { currentPaths, indexed } = performanceSpans.sync("transcript.index", () => ({
        currentPaths: new Set(sources.map((source) => source.path)),
        indexed: db.query<{ path: string }, []>("SELECT path FROM transcript_files").all(),
      }));
      /* A transcript the inventory no longer lists keeps its rows. It is
         marked archived only once the original is really gone from disk; one
         that still exists outside the scan (a backfilled Codex archive) stays
         as it is. Stats run before the write lock is taken. */
      const gone: string[] = [];
      for (const row of indexed) {
        if (currentPaths.has(row.path) || archivedPaths.has(row.path)) continue;
        try {
          await fs.promises.stat(row.path);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOENT" || code === "ENOTDIR") gone.push(row.path);
        }
      }
      performanceSpans.sync("transcript.index", () => db.exec("BEGIN IMMEDIATE"));
      try {
        performanceSpans.sync("transcript.index", () => {
          const archivedAt = Math.floor((options.now?.() ?? Date.now()) / 1_000);
          const mark = db.query(`
            INSERT OR IGNORE INTO transcript_archive(path, original_size, original_mtime_ms, archived_at)
            SELECT path, size, mtime_ms, ? FROM transcript_files WHERE path = ?
          `);
          for (const pathname of gone) archived += mark.run(archivedAt, pathname).changes;
          db.exec("COMMIT");
        });
      } catch (error) {
        performanceSpans.sync("transcript.index", () => { try { db.exec("ROLLBACK"); } catch { /* transaction did not open */ } });
        throw error;
      }
      // Release the write lock and yield between bounded FTS merge steps.
      if (!failures.length) {
        while (true) {
          const { before, after } = performanceSpans.sync("transcript.index", () => {
            const before = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
            db.query("INSERT INTO transcript_messages_fts(transcript_messages_fts, rank) VALUES('merge', 256)").run();
            const after = db.query<{ n: number }, []>("SELECT total_changes() AS n").get()!.n;
            return { before, after };
          });
          if (after - before <= 1) break;
          await new Promise<void>((resolve) => setImmediate(resolve));
        }
      }
    }
    return { filesRead, filesSkipped, messagesIndexed, failures, archived, purged };
  } finally {
    performanceSpans.sync("transcript.index", () => db.close());
  }
}

/* Cursors bind the query and filters, a high-water message ID, and the last
   (effective timestamp, ID) sort key. Indexing later arrivals cannot change the
   duplicate representatives or insert backfilled messages into this traversal. */
function cursorScope(query: string, project: string | undefined, speaker: TranscriptSpeaker | undefined): string {
  return crypto.createHash("sha256")
    .update(query)
    .update("\0")
    .update(project ?? "")
    .update("\0")
    .update(speaker ?? "")
    .digest("base64url")
    .slice(0, 16);
}

interface SearchCursor {
  version: 2;
  scope: string;
  throughId: number;
  timestamp: number;
  id: number;
}

function encodeCursor(hit: RankedHit, throughId: number, scope: string): string {
  return Buffer.from(JSON.stringify({ version: 2, throughId, timestamp: hit.timestamp, id: hit.id, scope })).toString("base64url");
}

function decodeCursor(value: string | null | undefined, scope: string): SearchCursor | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as SearchCursor;
    if (parsed.version !== 2 || parsed.scope !== scope
      || !Number.isSafeInteger(parsed.throughId) || parsed.throughId < 1
      || !Number.isSafeInteger(parsed.id) || parsed.id < 1 || parsed.id > parsed.throughId
      || typeof parsed.timestamp !== "number" || !Number.isFinite(parsed.timestamp)) {
      throw new InvalidTranscriptSearchCursorError();
    }
    return parsed;
  } catch {
    throw new InvalidTranscriptSearchCursorError();
  }
}

function corpusStats(db: Database): TranscriptCorpusStats {
  /* Every transcript's `messages_count` is committed with its rows, so one
     pass over the files table answers exactly what `COUNT(*)` over the message
     table did — minus the ~12 ms that walk cost every search, one-hit searches
     included. */
  const row = db.query<{ conversations: number; messages: number | null }, []>(
    "SELECT COUNT(*) AS conversations, SUM(messages_count) AS messages FROM transcript_files",
  ).get();
  return {
    conversationsIndexed: row?.conversations ?? 0,
    messagesIndexed: row?.messages ?? 0,
    fieldsSearched: TRANSCRIPT_SEARCH_FIELDS,
    tokenizer: TRANSCRIPT_SEARCH_TOKENIZER,
  };
}

/* Past this many distinct transcripts, reading the whole files table once
   (thousands of short rows) is cheaper than one keyed lookup per path. */
const TRANSCRIPT_FILE_LOOKUP_CAP = 512;

function transcriptFiles(db: Database, paths: ReadonlySet<string>): Map<string, TranscriptFileRow> {
  const files = new Map<string, TranscriptFileRow>();
  if (!paths.size) return files;
  if (paths.size <= TRANSCRIPT_FILE_LOOKUP_CAP) {
    const lookup = db.query<TranscriptFileRow, [string]>(
      "SELECT project, engine, mtime_ms FROM transcript_files WHERE path = ?",
    );
    for (const pathname of paths) {
      const file = lookup.get(pathname);
      if (file) files.set(pathname, file);
    }
    return files;
  }
  const rows = db.query("SELECT path, project, engine, mtime_ms FROM transcript_files").values() as Array<
    [string, string, "claude" | "codex" | "copilot" | "antigravity", number]
  >;
  for (const [pathname, project, engine, mtime_ms] of rows) {
    if (paths.has(pathname)) files.set(pathname, { project, engine, mtime_ms });
  }
  return files;
}

/** Effective message time descending, then the persistent row ID descending. */
function newerFirst(a: Pick<RankedHit, "timestamp" | "id">, b: Pick<RankedHit, "timestamp" | "id">): number {
  return b.timestamp - a.timestamp || b.id - a.id;
}

/** A worst-first heap retains only limit + 1 groups. Common terms still need a
    linear match scan for exact collapse/counts, but never a full result sort. */
function newestPage(groups: Iterable<CollapsedHit>, cursor: SearchCursor | null, limit: number): CollapsedHit[] {
  const heap: CollapsedHit[] = [];
  const compare = (a: CollapsedHit, b: CollapsedHit) => newerFirst(a.newest, b.newest);
  for (const group of groups) {
    if (cursor && newerFirst(group.newest, cursor) <= 0) continue;
    if (heap.length < limit) {
      heap.push(group);
      let child = heap.length - 1;
      while (child > 0) {
        const parent = (child - 1) >>> 1;
        if (compare(heap[parent], heap[child]) >= 0) break;
        [heap[parent], heap[child]] = [heap[child], heap[parent]];
        child = parent;
      }
    } else if (compare(group, heap[0]) < 0) {
      heap[0] = group;
      let parent = 0;
      while (parent * 2 + 1 < heap.length) {
        let child = parent * 2 + 1;
        if (child + 1 < heap.length && compare(heap[child + 1], heap[child]) > 0) child += 1;
        if (compare(heap[parent], heap[child]) >= 0) break;
        [heap[parent], heap[child]] = [heap[child], heap[parent]];
        parent = child;
      }
    }
  }
  return heap.sort(compare);
}

function* pageItems(
  db: Database,
  query: string,
  page: readonly CollapsedHit[],
  files: ReadonlyMap<string, TranscriptFileRow>,
  tokens = 24,
  redactText?: (text: string) => string,
): Generator<string, TranscriptSearchItem[], string> {
  if (!page.length) return [];
  const ids = page.map((group) => group.newest.id);
  /* `+rowid` keeps FTS5 from turning the id list into one doclist seek per row,
     which on a common term costs ~14 ms EACH; an ordinary match scan filtered
     in place is a fraction of that, and `snippet` runs only for the rows that
     pass the filter. */
  const snippets = new Map<number, string>();
  const snippetRows = db.query(`
    SELECT rowid, ${redactText
      ? `highlight(transcript_messages_fts, 0, '${SNIPPET_MATCH_OPEN}', '${SNIPPET_MATCH_CLOSE}')`
      : `snippet(transcript_messages_fts, 0, '${SNIPPET_MATCH_OPEN}', '${SNIPPET_MATCH_CLOSE}', '…', ${tokens})`}
    FROM transcript_messages_fts
    WHERE transcript_messages_fts MATCH ? AND +rowid IN (${ids.map(() => "?").join(", ")})
  `).values(query, ...ids) as Array<[number, string]>;
  for (const [id, snippet] of snippetRows) {
    // A trusted projection sees the complete highlighted source, including a
    // credential spanning match markers, before either end of the excerpt cuts it.
    const safe = redactText ? (yield snippet) : snippet;
    if (!redactText) { snippets.set(id, safe); continue; }
    const scalars = Array.from(safe);
    const match = scalars.indexOf(SNIPPET_MATCH_OPEN);
    const start = Math.max(0, (match < 0 ? 0 : match) - 80);
    const end = Math.min(scalars.length, start + 320);
    snippets.set(id, `${start ? "…" : ""}${scalars.slice(start,end).join("")}${end < scalars.length ? "…" : ""}`);
  }
  const location = db.query<{ byte_offset: number; line_number: number }, [number]>(
    "SELECT byte_offset, line_number FROM transcript_messages WHERE id = ?",
  );
  return page.map(({ newest, duplicateCount }) => {
    const where = location.get(newest.id);
    const file = files.get(newest.transcriptPath);
    if (!where || !file) throw new Error("transcript search page row vanished within its read snapshot");
    return {
      snippet: snippets.get(newest.id) ?? "",
      speaker: newest.speaker,
      duplicateCount,
      timestamp: newest.timestamp,
      transcriptPath: newest.transcriptPath,
      byteOffset: where.byte_offset,
      lineNumber: where.line_number,
      project: file.project,
      engine: file.engine,
    };
  });
}

export interface TranscriptActivityRow {
  transcriptPath: string;
  speaker: TranscriptSpeaker;
  atMs: number;
  /** Row order among messages that share a second. */
  seq: number;
}

export interface TranscriptActivityRead {
  /** False when no index exists yet: nothing has been scanned. */
  available: boolean;
  rows: TranscriptActivityRow[];
  files: Map<string, { project: string; engine: "claude" | "codex" | "copilot" | "antigravity" }>;
  /** When the newest transcript was indexed, in milliseconds. */
  indexedAtMs: number | null;
}

/**
 * Dated message rows with `fromSec <= timestamp <= toSec`, for the activity
 * dashboard: path, speaker and time only. The body is never selected. An
 * absent index is reported as unavailable, and this read never creates one.
 */
export function readTranscriptActivity(fromSec: number, toSec: number): TranscriptActivityRead {
  if (!fs.existsSync(statePath("transcript-search.sqlite"))) {
    return { available: false, rows: [], files: new Map(), indexedAtMs: null };
  }
  const db = openQueryDatabase();
  try {
    db.exec("BEGIN");
    try {
      const ready = readySearchDatabases.has(db);
      const hasSortTimestamp = ready || db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info('transcript_messages') WHERE name = ?").get("sort_timestamp");
      const activityTime = ready ? "m.sort_timestamp" : hasSortTimestamp ? "COALESCE(m.sort_timestamp, m.timestamp, f.mtime_ms / 1000.0)" : "COALESCE(m.timestamp, f.mtime_ms / 1000.0)";
      const values = db.query(`
        SELECT m.id, m.speaker, m.transcript_path, m.timestamp FROM transcript_messages AS m
        ${ready ? "" : "JOIN transcript_files AS f ON f.path = m.transcript_path"}
        WHERE ${activityTime} BETWEEN ? AND ? AND m.timestamp IS NOT NULL
      `).values(fromSec, toSec) as Array<[number, TranscriptSpeaker, string, number]>;
      const rows: TranscriptActivityRow[] = [];
      const paths = new Set<string>();
      for (const [id, speaker, transcriptPath, timestamp] of values) {
        rows.push({ transcriptPath, speaker, atMs: timestamp * 1_000, seq: id });
        paths.add(transcriptPath);
      }
      const files = new Map<string, { project: string; engine: "claude" | "codex" | "copilot" | "antigravity" }>();
      for (const [pathname, file] of transcriptFiles(db, paths)) files.set(pathname, { project: file.project, engine: file.engine });
      const newest = db.query<{ newest: number | null }, []>("SELECT MAX(indexed_at) AS newest FROM transcript_files").get()?.newest ?? null;
      return { available: true, rows, files, indexedAtMs: newest === null ? null : newest * 1_000 };
    } finally {
      db.exec("COMMIT");
    }
  } finally {
    db.close();
  }
}

/**
 * Scan the FTS match set once, collapse by speaker/body in memory, and select
 * at most limit + 1 groups with a heap. Cost: O(M + G log L), with O(M + G)
 * match/group storage and O(L) ranking storage (L <= 101); only page rows get
 * snippets. No corpus-wide join or full group sort. The file lookup and read
 * transaction preserve the bounded hydration introduced in #1429.
 *
 * A cursor fences later indexed rows before collapse. Unchanged rows survive
 * append/reindex, so new occurrences cannot move an existing group across the
 * cursor. Edited messages leave the result set. A transcript whose original
 * left disk keeps its rows (see `transcript_archive`) until a deliberate purge.
 */
export interface TranscriptSearchOptions {
  query: string;
  /** Trusted in-process projection of complete source text, before excerpts. */
  redactText?: (text: string) => string;
  project?: string;
  /** Restrict to one side of the conversation; omitted searches both. */
  speaker?: TranscriptSpeaker;
  limit?: number;
  cursor?: string | null;
  order?: "newest" | "relevance";
  /** Offline replay only: the HTTP/MCP surfaces never accept this fence. */
  fence?: { timestamp: number; excludeTranscript: string };
}

interface RelevanceCursor {
  version: 6;
  scope: string;
  throughId: number;
  seen: string;
  now: number;
  units: QueryUnit[];
  weights: number[];
  ignored: string[];
  /** During migration only a bounded subset is retrieved; coverage keeps all units. */
  retrieve?: number[];
}

/** Delta varints keep a large traversal compact without retaining server state. */
function encodeSeenFiles(ids: ReadonlySet<number>): string {
  const bytes: number[] = [];
  let previous = 0;
  for (const id of [...ids].sort((a, b) => a - b)) {
    let delta = id - previous;
    previous = id;
    do {
      const byte = delta % 128;
      delta = Math.floor(delta / 128);
      bytes.push(byte + (delta ? 128 : 0));
    } while (delta);
  }
  return deflateRawSync(Buffer.from(bytes)).toString("base64url");
}

function decodeSeenFiles(encoded: string): Set<number> {
  const bytes = inflateRawSync(Buffer.from(encoded, "base64url"), { maxOutputLength: 128 * 1024 });
  const seen = new Set<number>();
  let previous = 0, delta = 0, scale = 1;
  for (const byte of bytes) {
    delta += (byte % 128) * scale;
    if (byte < 128) {
      const id = previous + delta;
      if (!Number.isSafeInteger(id) || id <= previous) throw new InvalidTranscriptSearchCursorError();
      seen.add(id); previous = id; delta = 0; scale = 1;
    } else {
      scale *= 128;
      if (scale > Number.MAX_SAFE_INTEGER) throw new InvalidTranscriptSearchCursorError();
    }
  }
  if (scale !== 1) throw new InvalidTranscriptSearchCursorError();
  return seen;
}

function unitFrequency(db: Database): (term: string, prefix: boolean) => number {
  const cache = new Map<string, number>();
  const exact = db.query<{ n: number | null }, [string]>("SELECT doc AS n FROM transcript_messages_vocab WHERE term = ?");
  const range = db.query<{ n: number | null }, [string, string]>("SELECT SUM(doc) AS n FROM transcript_messages_vocab WHERE term >= ? AND term < ?");
  const tokenized = db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM transcript_messages_fts WHERE transcript_messages_fts MATCH ?");
  return (term, prefix) => {
    const key = term + (prefix ? "*" : "");
    if (!cache.has(key)) {
      let frequency = (prefix ? range.get(term, term + "\uffff") : exact.get(term))?.n ?? 0;
      // unicode61 has case folds that JavaScript lowercasing does not share.
      // Let FTS tokenize an absent vocabulary key before excluding the unit.
      if (!frequency) frequency = tokenized.get(`"${term.replaceAll('"', '""')}"${prefix ? "*" : ""}`)?.n ?? 0;
      cache.set(key, frequency);
    }
    return cache.get(key)!;
  };
}

/** Count JSON escapes too, and keep Unicode scalar values intact. */
function boundedRelevanceSnippet(snippet: string): string {
  if (Buffer.byteLength(JSON.stringify(snippet)) <= RELEVANCE_SNIPPET_BYTES) return snippet;
  const scalars = Array.from(snippet);
  let low = 0, high = Math.min(scalars.length, RELEVANCE_SNIPPET_BYTES);
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (Buffer.byteLength(JSON.stringify(scalars.slice(0, mid).join("") + "…")) <= RELEVANCE_SNIPPET_BYTES) low = mid;
    else high = mid - 1;
  }
  let text = scalars.slice(0, low).join("");
  // Do not leave an unmatched highlight sentinel at the truncation boundary.
  if (text.lastIndexOf(SNIPPET_MATCH_OPEN) > text.lastIndexOf(SNIPPET_MATCH_CLOSE)) {
    text = text.slice(0, text.lastIndexOf(SNIPPET_MATCH_OPEN));
  }
  return text + "…";
}

/** Cursor JSON is caller input; only expressions built from literal units execute. */
function validCursorUnit(unit: QueryUnit): boolean {
  if (!unit || typeof unit.label !== "string" || typeof unit.phrase !== "boolean"
    || !Array.isArray(unit.terms) || !unit.terms.length
    || !unit.terms.every((term) => term && typeof term.term === "string"
      && /^[\p{L}\p{N}\p{M}\p{Co}_#]+$/u.test(term.term) && typeof term.prefix === "boolean")) return false;
  const quote = (term: string) => `"${term.replaceAll('"', '""')}"`;
  if (unit.phrase && !unit.terms.every((term) => !term.prefix)) return false;
  const terms = unit.terms.map((term) => quote(term.term) + (term.prefix ? "*" : "")).join(" OR ");
  const literal = unit.phrase ? quote(unit.terms.map((term) => term.term).join(" "))
    : unit.terms.length > 1 ? `(${terms})` : terms;
  // A widened unit is rebuilt from its literal terms; no other wide expression runs.
  if (unit.wide !== undefined) return unit.wide === true && unit.quoted === undefined
    && unit.expression === widerExpression({ ...unit, expression: literal });
  return unit.expression === literal;
}

function* relevanceSearch(
  db: Database,
  options: TranscriptSearchOptions,
  stats: TranscriptCorpusStats,
  projectScope?: ProjectScope,
  /** Second pass: widen the units that have a wider form; null when none has. */
  widen = false,
): Generator<string, TranscriptSearchResult | null, string> {
  const scope = cursorScope(options.query.trim() + "\0relevance", options.project, options.speaker);
  let cursor: RelevanceCursor | undefined;
  let seen = new Set<number>();
  if (options.cursor) {
    try {
      cursor = JSON.parse(Buffer.from(options.cursor, "base64url").toString("utf8"));
      if (!cursor || cursor.version !== 6 || cursor.scope !== scope
        || !Number.isSafeInteger(cursor.throughId) || cursor.throughId < 0
        || typeof cursor.seen !== "string" || cursor.seen.length > 64 * 1024
        || !Number.isFinite(cursor.now) || !Array.isArray(cursor.units) || !Array.isArray(cursor.weights)
        || cursor.units.length !== cursor.weights.length || !cursor.weights.every((n) => Number.isFinite(n) && n > 0)
        || !Array.isArray(cursor.ignored) || !cursor.ignored.every((s) => typeof s === "string")
        || !cursor.units.every(validCursorUnit)
        || (cursor.retrieve !== undefined && (!Array.isArray(cursor.retrieve)
          || !cursor.retrieve.every((i) => Number.isSafeInteger(i) && i >= 0 && i < cursor!.units.length)))) {
        throw new InvalidTranscriptSearchCursorError();
      }
      seen = decodeSeenFiles(cursor.seen);
    } catch { throw new InvalidTranscriptSearchCursorError(); }
  }
  const hasSequence = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_search_sequence'").get());
  const throughId = cursor?.throughId ?? (hasSequence
    ? db.query<{ last_id: number }, []>("SELECT last_id FROM transcript_search_sequence WHERE singleton = 1").get()!.last_id
    : db.query<{ last_id: number }, []>("SELECT COALESCE(MAX(id), 0) AS last_id FROM transcript_messages").get()!.last_id);
  const now = cursor?.now ?? options.fence?.timestamp ?? Date.now() / 1000;
  const hasVocabulary = Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'transcript_messages_vocab'").get());
  if (widen && !hasVocabulary) return null;
  const frequency = hasVocabulary ? unitFrequency(db) : () => 0;
  const raw = cursor?.units ?? queryUnits(options.query, hasVocabulary ? frequency : undefined, stats.messagesIndexed);
  const ignored: string[] = cursor?.ignored ?? [];
  let units = raw;
  let weights = cursor?.weights ?? [];
  let retrieve = cursor?.retrieve;
  if (!cursor) {
    const candidates = raw.filter((u) => !isFunctionWord(u));
    if (!hasVocabulary) {
      // Until the vocabulary builder finishes, use one likely-specific term
      // so an ordinary first request does not scan the entire corpus for each
      // word in a long prompt.
      units = candidates;
      const selected = candidates.slice().sort((a, b) => {
        const aLength = a.terms.reduce((length, term) => Math.max(length, term.term.length), 0);
        const bLength = b.terms.reduce((length, term) => Math.max(length, term.term.length), 0);
        return bLength - aLength;
      })[0];
      retrieve = selected ? [units.indexOf(selected)] : [];
      weights = units.map(() => 1);
      ignored.push(...raw.filter((u) => !units.includes(u)).map((u) => u.label));
    } else {
      // A phrase's words may each be common while the atomic phrase is rare.
      const phraseFrequency = db.query<{ n: number }, [string]>(
        "SELECT COUNT(*) AS n FROM transcript_messages_fts WHERE transcript_messages_fts MATCH ?",
      );
      const counts = candidates.map((u) => Math.min(stats.messagesIndexed,
        u.phrase ? phraseFrequency.get(u.expression)!.n
          : u.terms.reduce((n, t) => n + frequency(t.term, t.prefix), 0)));
      const indexed = candidates.map((_, i) => i).filter((i) => counts[i] > 0);
      let kept = indexed.filter((i) => counts[i] <= stats.messagesIndexed * 0.05);
      if (!kept.length && indexed.length) {
        kept = [indexed.reduce((best, i) => counts[i] < counts[best] ? i : best)];
      }
      if (widen) {
        // Kept and absent units may gain a wider form. Common units stay
        // ignored, no unit is dropped, and the denominator can only grow.
        const limit = stats.messagesIndexed * 0.05;
        const replaced = new Map<QueryUnit, QueryUnit>();
        for (const [i, unit] of candidates.entries()) {
          if (counts[i] > 0 && !kept.includes(i)) continue;
          const expression = widerExpression(unit);
          if (!expression) continue;
          const n = Math.min(stats.messagesIndexed, phraseFrequency.get(expression)!.n);
          if (!n || n > limit || n <= phraseFrequency.get(unit.expression)!.n) continue;
          if (!counts[i]) kept.push(i);
          counts[i] = n;
          candidates[i] = { ...unit, expression, label: `${unit.label}~`, wide: true };
          replaced.set(unit, candidates[i]);
        }
        if (!replaced.size) return null;
        kept.sort((a, b) => a - b);
        for (const [i, unit] of raw.entries()) raw[i] = replaced.get(unit) ?? unit;
      }
      units = kept.map((i) => candidates[i]);
      if (!units.length && !candidates.length && raw.length) units = [raw[0]];
      ignored.push(...raw.filter((u) => !units.includes(u)).map((u) => u.label));
      weights = units.map((u) => {
        const i = candidates.indexOf(u);
        const df = i >= 0 ? counts[i] : stats.messagesIndexed;
        return Math.log(1 + (stats.messagesIndexed - df + 0.5) / (df + 0.5));
      });
    }
  }
  const interpretedAs = { units: units.map((u) => u.label), ignored };
  if (!units.length) return { items: [], total: 0, strongTotal: 0, nextCursor: null, stats, order: "relevance", interpretedAs, ...(projectScope ? { projectScope } : {}) };
  interface Message extends RankedHit { bodyHash: string; units: Set<number>; weight: number }
  interface Conversation { path: string; messages: Map<number, Message>; units: Set<number>; newest: number; score: number; fragments: Message[] }
  const conversations = new Map<string, Conversation>();
  const hasSortTimestamp = Boolean(db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info('transcript_messages') WHERE name = ?").get("sort_timestamp"));
  const timestampExpr = hasSortTimestamp
    ? "COALESCE(m.sort_timestamp, m.timestamp, f.mtime_ms / 1000.0)"
    : "COALESCE(m.timestamp, f.mtime_ms / 1000.0)";
  const filters = `${options.speaker ? " AND m.speaker = ?" : ""}${options.project ? " AND f.project = ?" : ""}${options.fence ? ` AND ${timestampExpr} <= ? AND m.transcript_path != ?` : ""}`;
  const rows = db.query(`
    SELECT m.id, m.speaker, m.body_hash, ${timestampExpr}, m.transcript_path
    FROM transcript_messages_fts JOIN transcript_messages m ON m.id = transcript_messages_fts.rowid
    JOIN transcript_files f ON f.path = m.transcript_path
    WHERE transcript_messages_fts MATCH ? AND m.id <= ?${filters}
  `);
  for (const [i, unit] of units.entries()) {
    if (retrieve && !retrieve.includes(i)) continue;
    const args: Array<string | number> = [unit.expression, throughId];
    if (options.speaker) args.push(options.speaker);
    if (options.project) args.push(options.project);
    if (options.fence) args.push(options.fence.timestamp, options.fence.excludeTranscript);
    for (const [id, speaker, bodyHash, timestamp, transcriptPath] of rows.values(...args) as HitRow[]) {
      let conversation = conversations.get(transcriptPath);
      if (!conversation) {
        conversation = { path: transcriptPath, messages: new Map(), units: new Set(), newest: timestamp, score: 0, fragments: [] };
        conversations.set(transcriptPath, conversation);
      }
      conversation.units.add(i);
      conversation.newest = Math.max(conversation.newest, timestamp);
      let message = conversation.messages.get(id);
      if (!message) {
        message = { id, speaker, bodyHash, timestamp, transcriptPath, units: new Set(), weight: 0 };
        conversation.messages.set(id, message);
      }
      message.units.add(i);
      message.weight += weights[i];
    }
  }
  const files = transcriptFiles(db, new Set(conversations.keys()));
  const sizeRows = cursor
    ? db.query<{ path: string; messages_count: number }, [number]>(`
      SELECT f.path, (SELECT COUNT(*) FROM transcript_messages m
        WHERE m.transcript_path = f.path AND m.id <= ?) AS messages_count FROM transcript_files f
    `).all(throughId)
    : db.query<{ path: string; messages_count: number }, []>("SELECT path, messages_count FROM transcript_files").all();
  const sizes = new Map(sizeRows.map((r) => [r.path, r.messages_count]));
  const fileIds = new Map(db.query<{ path: string; id: number }, []>("SELECT path, rowid AS id FROM transcript_files").all().map((row) => [row.path, row.id]));
  const weight = (found: Iterable<number>) => [...found].reduce((sum, i) => sum + weights[i], 0);
  const sum = weight(units.keys());
  for (const conversation of conversations.values()) {
    const messages = [...conversation.messages.values()];
    const best = messages.reduce((best, m) => Math.max(best, m.weight), 0);
    const damp = 1 / (1 + 0.15 * Math.log10(Math.max(1, sizes.get(conversation.path) ?? 1)));
    conversation.score = (weight(conversation.units) * damp + best) / (2 * sum)
      * (1 + 0.6 * Math.exp(-Math.max(0, now - conversation.newest) / 86400 / 14));
    const covered = new Set<number>();
    for (let pick = 0; pick < 3; pick++) {
      let selected: Message | undefined;
      let gain = 0;
      for (const message of messages) {
        const added = weight([...message.units].filter((u) => !covered.has(u)));
        if (added > gain || (added > 0 && added === gain && selected && newerFirst(message, selected) < 0)) {
          selected = message; gain = added;
        }
      }
      if (!selected) break;
      conversation.fragments.push(selected);
      for (const u of selected.units) covered.add(u);
    }
  }
  const compare = (a: { score: number; newest: number; path: string }, b: { score: number; newest: number; path: string }) =>
    b.score - a.score || b.newest - a.newest || a.path.localeCompare(b.path);
  const ranked = [...conversations.values()].sort(compare);
  const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 6)));
  const expression = units.map((u) => u.expression).join(" OR ");
  // Exact body copies need just one snippet signature. A single FTS scan
  // computes the signatures of the remaining leads before grouping, so copies
  // with different text outside the snippet fold across page boundaries too.
  const leads = new Map<string, Message>();
  for (const conversation of ranked) {
    const lead = conversation.fragments[0]!;
    leads.set(`${lead.speaker}\0${lead.bodyHash}`, lead);
  }
  const signatures = new Map<number, string>();
  if (leads.size) {
    const rows = db.query(`SELECT rowid,
      snippet(transcript_messages_fts, 0, '${SNIPPET_MATCH_OPEN}', '${SNIPPET_MATCH_CLOSE}', '…', 16)
      FROM transcript_messages_fts WHERE transcript_messages_fts MATCH ?
      AND +rowid IN (SELECT value FROM json_each(?))
    `).values(expression, JSON.stringify([...leads.values()].map((lead) => lead.id))) as Array<[number, string]>;
    for (const [id, snippet] of rows) signatures.set(id, snippet);
  }
  const groups = new Map<string, Conversation[]>();
  for (const conversation of ranked) {
    const lead = conversation.fragments[0]!;
    const representative = leads.get(`${lead.speaker}\0${lead.bodyHash}`)!;
    const key = `${lead.speaker}\0${signatures.get(representative.id)}`;
    const group = groups.get(key);
    if (group) group.push(conversation);
    else groups.set(key, [conversation]);
  }
  // A file keeps its rowid through indexing upserts. Traversing by consumed
  // identities survives score changes when unrelated messages are pruned.
  const groupRows = [...groups.values()].map((group) => {
    const unvisited = group.filter((conversation) => !seen.has(fileIds.get(conversation.path)!));
    return unvisited.length ? [...unvisited, ...group.filter((conversation) => seen.has(fileIds.get(conversation.path)!))] : [];
  }).filter((group) => group.length);
  const pageGroups = groupRows.slice(0, limit);
  // Snippet work stays bounded by this page and its at-most-three fragments.
  const messages = pageGroups.flatMap((group) => group[0]!.fragments);
  const snippets = yield* pageItems(db, expression, messages.map((m) => ({ newest: m, duplicateCount: 1 })), files, 16, options.redactText);
  const byId = new Map(messages.map((m, i) => [m.id, snippets[i]]));
  const items: TranscriptSearchItem[] = [];
  for (const group of pageGroups) {
    const conversation = group[0]!;
    const lead = byId.get(conversation.fragments[0].id)!;
    const item: TranscriptSearchItem = {
      ...lead,
      snippet: boundedRelevanceSnippet(lead.snippet),
      duplicateCount: group.length,
      matched: [...conversation.units].sort((a, b) => a - b).map((i) => units[i].label),
      missing: units.filter((_, i) => !conversation.units.has(i)).map((u) => u.label),
      fragments: conversation.fragments.slice(1).map((m) => {
        const { snippet, speaker, timestamp, byteOffset, lineNumber } = byId.get(m.id)!;
        return { snippet: boundedRelevanceSnippet(snippet), speaker, timestamp, byteOffset, lineNumber };
      }),
      alsoIn: { count: group.length - 1, transcriptPaths: group.slice(1, 4).map((copy) => copy.path) },
    };
    items.push(item);
  }
  const strongTotal = ranked.filter((c) => c.units.size >= Math.ceil(units.length * 0.6)).length;
  const page: TranscriptSearchResult = {
    items, total: conversations.size, strongTotal, stats, order: "relevance", interpretedAs,
    ...(projectScope ? { projectScope } : {}), nextCursor: null,
  };
  const nextCursor = () => {
    if (!items.length || items.length === groupRows.length) return null;
    const visited = new Set(seen);
    for (const group of pageGroups.slice(0, items.length)) {
      for (const conversation of group) visited.add(fileIds.get(conversation.path)!);
    }
    return Buffer.from(JSON.stringify({ version: 6, scope, throughId, seen: encodeSeenFiles(visited),
      // A continuation never widens, so the quotation mark is not carried.
      now, units: units.map((u) => u.quoted ? { ...u, quoted: undefined } : u), weights, ignored, retrieve,
    } satisfies RelevanceCursor)).toString("base64url");
  };
  page.nextCursor = nextCursor();
  // Reserve 610 bytes per item for the route's title (100 UTF-16 units, each
  // at most six JSON bytes). Page by bytes as well as conversation count.
  // The cursor moves
  // only over returned groups, so trimming the tail never loses a result.
  while (Buffer.byteLength(JSON.stringify(page)) + items.length * 610 > TRANSCRIPT_RELEVANCE_PAGE_BYTES) {
    if (items.length <= 1) throw new TranscriptSearchPageTooLargeError();
    items.pop();
    page.nextCursor = nextCursor();
  }
  return page;
}

/** The query and its read snapshot stay with the iterator. A worker can await
    a trusted caller's redactor on complete highlighted text before excerpts
    or page budgets are applied; offline callers drive the same steps inline. */
export function* transcriptSearchSteps(options: TranscriptSearchOptions): Generator<string, TranscriptSearchResult, string> {
  const db = openQueryDatabase();
  try {
    db.exec("BEGIN");
    try {
      const stats = corpusStats(db);
      let projectScope: ProjectScope | undefined;
      if (options.project) {
        projectScope = resolveProjectScope(options.project, new Set(db.query<{ project: string }, []>("SELECT DISTINCT project FROM transcript_files").all().map((r) => r.project)));
        if (projectScope.code === "ambiguous_project") {
          return { items: [], nextCursor: null, total: 0, stats, order: options.order ?? "relevance", projectScope, strongTotal: 0 };
        }
        options = { ...options, project: projectScope.resolved ?? undefined };
      }
      if (options.order === "relevance") {
        let page = (yield* relevanceSearch(db, options, stats, projectScope))!;
        if (!options.cursor && !page.strongTotal) {
          // No strong match: compound terms and identifiers get one wider pass.
          // Its page replaces the literal one only when it holds a strong match.
          try {
            const wider = yield* relevanceSearch(db, options, stats, projectScope, true);
            if (wider?.strongTotal) page = wider;
          } catch (error) {
            // A wider page that cannot fit never costs the literal answer.
            if (!(error instanceof TranscriptSearchPageTooLargeError)) throw error;
          }
        }
        if (Buffer.byteLength(JSON.stringify(page)) > TRANSCRIPT_RELEVANCE_PAGE_BYTES) throw new TranscriptSearchPageTooLargeError();
        return page;
      }
      const units = queryUnits(options.query);
      const originalQuery = units.map((u) => u.expression).join(" AND ");
      if (!originalQuery) return { items: [], nextCursor: null, total: 0, stats, order: "newest", ...(projectScope ? { projectScope } : {}) };
      const limit = Math.max(1, Math.min(100, Math.floor(options.limit ?? 20)));
      const scope = cursorScope(originalQuery, options.project, options.speaker);
      const cursor = decodeCursor(options.cursor, scope);
      const ready = readySearchDatabases.has(db);
      const hasSequence = ready || Boolean(db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='transcript_search_sequence'").get());
      const throughId = cursor?.throughId ?? (hasSequence
        ? db.query<{ last_id: number }, []>("SELECT last_id FROM transcript_search_sequence WHERE singleton = 1").get()!.last_id
        : db.query<{ last_id: number }, []>("SELECT COALESCE(MAX(id), 0) AS last_id FROM transcript_messages").get()!.last_id);
      // FTS5 constructs a prefix doclist even when just one dictionary word
      // matches. Small exact unions preserve prefix semantics at lower cost.
      // Scope stays bound to the original units as the vocabulary grows.
      // The high-water ID changes whenever indexing adds vocabulary. Deletes
      // can leave harmless extra exact terms in the union, but cannot add a
      // missing term. Bound retained expressions across query/state roots.
      const metadata = searchSchemas.get(db.filename);
      const expressionKey = ready && originalQuery.length <= 4096
        ? JSON.stringify([db.filename, metadata?.identity, metadata?.schema, throughId, originalQuery]) : undefined;
      const cachedExpression = expressionKey ? newestExpressions.get(expressionKey) : undefined;
      const expansion = ready && !cachedExpression ? db.query<{ term: string }, [string, string]>(
        "SELECT term FROM transcript_messages_vocab WHERE term >= ? AND term < ? LIMIT 17",
      ) : undefined;
      const query = cachedExpression ?? (expansion ? units.map((unit) => {
        if (unit.phrase) return unit.expression;
        const terms = unit.terms.flatMap((term) => {
          if (!term.prefix) return [`"${term.term.replaceAll('"', '""')}"`];
          const words = expansion.all(term.term, term.term + "\uffff");
          if (!words.length || words.length > 16) return [`"${term.term.replaceAll('"', '""')}"*`];
          return words.map(({ term }) => `"${term.replaceAll('"', '""')}"`);
        });
        return `(${terms.join(" OR ")})`;
      }).join(" AND ") : originalQuery);
      if (expressionKey && !cachedExpression && query.length <= 8192) {
        if (newestExpressions.size >= 128) newestExpressions.delete(newestExpressions.keys().next().value!);
        newestExpressions.set(expressionKey, query);
      }
      const hasSortTimestamp = ready || Boolean(db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info('transcript_messages') WHERE name = ?").get("sort_timestamp"));
      const timestampExpr = ready ? "m.sort_timestamp" : hasSortTimestamp
        ? "COALESCE(m.sort_timestamp, m.timestamp, f.mtime_ms / 1000.0)"
        : "COALESCE(m.timestamp, f.mtime_ms / 1000.0)";
      const hits = db.query(`
        SELECT transcript_messages_fts.rowid, m.speaker, m.body_hash,
          ${timestampExpr}, m.transcript_path
        FROM transcript_messages_fts
        JOIN transcript_messages AS m ON m.id = transcript_messages_fts.rowid
        ${ready ? "" : "JOIN transcript_files AS f ON f.path = m.transcript_path"}
        WHERE transcript_messages_fts MATCH ? AND m.id <= ?${options.speaker ? " AND m.speaker = ?" : ""}
      `).values(...(options.speaker ? [query, throughId, options.speaker] : [query, throughId])) as HitRow[];
      const paths = new Set<string>();
      for (const hit of hits) paths.add(hit[4]);
      const files = transcriptFiles(db, paths);
      const groups = new Map<string, CollapsedHit>();
      for (const [id, speaker, bodyHash, timestamp, transcriptPath] of hits) {
        const file = files.get(transcriptPath);
        /* A message whose transcript row is gone, or outside the requested
           project, is not a result — the inner join used to drop it. */
        if (!file || (options.project && file.project !== options.project)) continue;
        const hit: RankedHit = { id, speaker, timestamp, transcriptPath };
        const key = `${speaker}\0${bodyHash}`;
        const group = groups.get(key);
        if (!group) {
          groups.set(key, { newest: hit, duplicateCount: 1 });
          continue;
        }
        group.duplicateCount += 1;
        if (newerFirst(hit, group.newest) < 0) group.newest = hit;
      }
      const ranked = newestPage(groups.values(), cursor, limit + 1);
      const total = groups.size;
      const page = ranked.slice(0, limit);
      const items = yield* pageItems(db, query, page, files, 24, options.redactText);
      return {
        items,
        nextCursor: ranked.length > limit ? encodeCursor(page.at(-1)!.newest, throughId, scope) : null,
        total,
        stats,
        order: "newest",
        ...(projectScope ? { projectScope } : {}),
      };
    } finally {
      db.exec("COMMIT");
    }
  } finally {
    db.close();
  }
}

export function searchTranscripts(options: TranscriptSearchOptions): TranscriptSearchResult {
  const steps = transcriptSearchSteps(options);
  try {
    let step = steps.next();
    while (!step.done) step = steps.next(options.redactText!(step.value));
    return step.value;
  } finally {
    steps.return(undefined as never);
  }
}
