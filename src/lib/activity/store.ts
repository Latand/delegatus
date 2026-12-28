import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { Database as BunDatabase } from "bun:sqlite";

import { statePath } from "@/lib/configDir";
import { assertStateStartupMutation } from "@/lib/stateOwnership";
import { stateDatabaseBusy, StateLockDeferredError, stateLockAttempt } from "@/lib/state/lockWait";

import { EXCLUSION_REASONS, type ExclusionReason, type InputCandidate } from "./humanInput";
import type { AgentTurn, TranscriptFactsState } from "./transcriptExport";
import type { RequestKind, Surface } from "./method";
import { commitUsage, migrateUsage, type UsageBatch } from "./tokenStore";

/*
 * Delegatus's own record of human input (docs/design/activity-dashboard.md,
 * "Continuous ingest"): `<state>/activity/records.sqlite`.
 *
 * - `activity_inputs`: one row per human input, keyed per host. This host's
 *   rows are written by the ingest as transcripts are indexed (host `''`);
 *   another host's rows arrive by pull under that host's id. A row holds opaque
 *   ids, a content hash, a time, a project, a kind, a surface and an opaque
 *   conversation digest and author, the fields an export keeps. No text and no path.
 * - `activity_input_ids`: which row each id of this host already names, so a
 *   copy of an input in a second store (a shared mirror, an account store, a
 *   resumed transcript) joins its row instead of writing another.
 * - `activity_files`: the ingest's durable cursor per transcript, the byte
 *   offset read up to and what the lines before it said, committed in the same
 *   transaction as the rows those lines produced.
 * - `activity_turns`: agent turns, one row per turn of a conversation, from
 *   what started it to its last record of work, with the conversation's
 *   project, engine, role and pipeline stage. A turn still running is stored
 *   as far as it has been read and extended by the next read.
 * - `activity_hosts`: what each host was read for, when, and what was excluded.
 *
 * `version` rises on every write of a row, so a reader that remembers the
 * highest version it saw receives each new or merged row exactly once more.
 */

export const LOCAL_HOST_KEY = "";
const SCHEMA_VERSION = 3;
const ID_DOMAIN = "delegatus-activity-record-v1";

type Database = BunDatabase;

function sqliteDatabase(): typeof import("bun:sqlite").Database {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("The activity store requires the Bun runtime");
  return sqlite.Database;
}

export function activityStorePath(): string {
  return statePath("activity", "records.sqlite");
}

/** One stored input, as rows cross hosts. */
export interface StoredInput {
  key: string;
  version: number;
  at: number;
  project: string | null;
  kind: RequestKind;
  surface: Surface;
  hash: string;
  conversation: string;
  ids: string[];
  author?: string | null;
}

/** One stored agent turn, as rows cross hosts. */
export interface StoredTurn {
  key: string;
  version: number;
  conversation: string;
  project: string | null;
  engine: "claude" | "codex";
  role: string;
  pipelineId: string | null;
  stageId: string | null;
  start: number;
  end: number;
}

/** What the ingest knows about the conversation a transcript belongs to. */
export interface TurnOwner {
  /** A stable identity: the registry conversation, else the session. */
  conversation: string;
  project: string | null;
  engine: "claude" | "codex";
  role: string;
  pipelineId: string | null;
  stageId: string | null;
}

export interface FileCursor {
  offset: number;
  size: number;
  mtimeMs: number;
  facts: TranscriptFactsState;
  prompted: boolean;
  usageOffset?: number;
  usageFacts?: TranscriptFactsState;
}

export interface HostState {
  coveredFrom: number | null;
  coveredUntil: number | null;
  /** The last read that finished: an ingest pass, or a pull that answered. */
  readAt: number | null;
  /** The last attempt, successful or not. */
  attemptAt: number | null;
  /** Why the last attempt did not read, as a short class; null when it did. */
  error: string | null;
  /** The highest remote version a pull has received. */
  cursor: number;
  /** Which store on the remote host the cursor counts in. */
  remoteStore: string | null;
  excluded: Partial<Record<ExclusionReason, number>>;
  remoteMode: "solo" | "team" | null;
  /** This host has ever recorded team-mode input; owner revocation cannot erase it. */
  teamHistory: boolean;
  pulledMember: string | null;
  unknownAuthors: number;
}

type InputRow = {
  key: string; version: number; at: number; project: string | null; kind: string; surface: string;
  hash: string; conversation: string; ids: string; author: string | null;
};

type TurnRow = {
  key: string; version: number; conversation: string; project: string | null; engine: string; role: string;
  pipeline: string | null; stage: string | null; start: number; end: number;
};

function storedTurn(row: TurnRow): StoredTurn {
  return {
    key: row.key,
    version: row.version,
    conversation: row.conversation,
    project: row.project,
    engine: row.engine === "codex" ? "codex" : "claude",
    role: row.role,
    pipelineId: row.pipeline,
    stageId: row.stage,
    start: row.start,
    end: row.end,
  };
}

type HostRow = {
  covered_from: number | null; covered_until: number | null; read_at: number | null; attempt_at: number | null;
  error: string | null; cursor: number; excluded: string; remote_store: string | null;
  remote_mode: "solo" | "team" | null; team_history: number; pulled_member: string | null; unknown_authors: number;
};

function parseIds(value: string, db: BunDatabase): string[] {
  try {
    const ids = parseSqliteJson(value, db) as unknown;
    return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
  } catch {
    return [];
  }
}

function parseExcluded(value: string, db: BunDatabase): Partial<Record<ExclusionReason, number>> {
  const out: Partial<Record<ExclusionReason, number>> = {};
  try {
    const parsed = parseSqliteJson(value, db) as Record<string, unknown>;
    for (const reason of EXCLUSION_REASONS) {
      const count = parsed?.[reason];
      if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) out[reason] = count;
    }
  } catch {
    /* An unreadable counter reads as nothing excluded. */
  }
  return out;
}

function storedInput(row: InputRow, db: BunDatabase): StoredInput {
  return {
    key: row.key,
    version: row.version,
    at: row.at,
    project: row.project,
    kind: row.kind as RequestKind,
    surface: row.surface as Surface,
    hash: row.hash,
    conversation: row.conversation,
    ids: parseIds(row.ids, db),
    author: row.author,
  };
}

/** The opaque conversation identity a row carries: the fan-out rule needs to
    know two copies came from one conversation, never which one. */
export function conversationDigest(conversation: string): string {
  return crypto.createHash("sha256").update(`${ID_DOMAIN}\0conversation\0${conversation}`).digest("hex").slice(0, 32);
}

/** The key of a row no id names: its conversation, content and time. */
function contentKey(candidate: InputCandidate): string {
  return `k:${crypto.createHash("sha256").update(`${ID_DOMAIN}\0${candidate.conversation}\0${candidate.textHash}\0${candidate.at}`).digest("hex")}`;
}

export class ActivityStore {
  private constructor(readonly db: Database, readonly readonly: boolean) {}

  /** The writer: creates the file and its schema. */
  static open(file: string = activityStorePath()): ActivityStore {
    assertStateStartupMutation(path.dirname(file), "activity schema");
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const Database = sqliteDatabase();
    const db = observeSqlite(new Database(file, { create: true, strict: true }), "activity");
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA journal_mode = WAL");
      db.exec("PRAGMA synchronous = NORMAL");
      db.exec(`
        CREATE TABLE IF NOT EXISTS activity_inputs (
          host TEXT NOT NULL,
          key TEXT NOT NULL,
          version INTEGER NOT NULL,
          at INTEGER NOT NULL,
          project TEXT,
          kind TEXT NOT NULL,
          surface TEXT NOT NULL,
          hash TEXT NOT NULL,
          conversation TEXT NOT NULL,
          ids TEXT NOT NULL,
          author TEXT,
          PRIMARY KEY (host, key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS activity_inputs_at ON activity_inputs(host, at);
        CREATE INDEX IF NOT EXISTS activity_inputs_version ON activity_inputs(host, version);
        CREATE TABLE IF NOT EXISTS activity_input_ids (
          host TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, PRIMARY KEY (host, id)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS activity_files (
          path TEXT PRIMARY KEY,
          offset INTEGER NOT NULL,
          size INTEGER NOT NULL,
          mtime_ms REAL NOT NULL,
          facts TEXT NOT NULL,
          prompted INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS activity_turns (
          host TEXT NOT NULL,
          key TEXT NOT NULL,
          version INTEGER NOT NULL,
          conversation TEXT NOT NULL,
          project TEXT,
          engine TEXT NOT NULL,
          role TEXT NOT NULL,
          pipeline TEXT,
          stage TEXT,
          start INTEGER NOT NULL,
          "end" INTEGER NOT NULL,
          PRIMARY KEY (host, key)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS activity_turns_time ON activity_turns(host, "end", start);
        CREATE INDEX IF NOT EXISTS activity_turns_version ON activity_turns(host, version);
        CREATE TABLE IF NOT EXISTS activity_hosts (
          host TEXT PRIMARY KEY,
          covered_from INTEGER,
          covered_until INTEGER,
          read_at INTEGER,
          attempt_at INTEGER,
          error TEXT,
          cursor INTEGER NOT NULL DEFAULT 0,
          excluded TEXT NOT NULL DEFAULT '{}',
          remote_store TEXT,
          remote_mode TEXT,
          team_history INTEGER NOT NULL DEFAULT 0,
          pulled_member TEXT,
          unknown_authors INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS activity_meta (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), version INTEGER NOT NULL, store_id TEXT NOT NULL
        );
        INSERT OR IGNORE INTO activity_meta VALUES (1, 0, '${crypto.randomUUID()}');
      `);
      const columns = (table: string) => new Set(db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all().map((row) => row.name));
      if (!columns("activity_inputs").has("author")) db.exec("ALTER TABLE activity_inputs ADD COLUMN author TEXT");
      const hostColumns = columns("activity_hosts");
      if (!hostColumns.has("remote_mode")) db.exec("ALTER TABLE activity_hosts ADD COLUMN remote_mode TEXT");
      if (!hostColumns.has("team_history")) {
        db.exec("ALTER TABLE activity_hosts ADD COLUMN team_history INTEGER NOT NULL DEFAULT 0");
        db.exec(`UPDATE activity_hosts SET team_history = 1 WHERE
          remote_mode = 'team' OR EXISTS (SELECT 1 FROM activity_inputs
            WHERE activity_inputs.host = activity_hosts.host AND author IS NOT NULL AND author != 'operator')`);
      }
      if (!hostColumns.has("pulled_member")) db.exec("ALTER TABLE activity_hosts ADD COLUMN pulled_member TEXT");
      if (!hostColumns.has("unknown_authors")) db.exec("ALTER TABLE activity_hosts ADD COLUMN unknown_authors INTEGER NOT NULL DEFAULT 0");
      db.exec("BEGIN IMMEDIATE");
      try { migrateUsage(db); db.exec("COMMIT"); }
      catch (error) { db.exec("ROLLBACK"); throw error; }
      db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
      for (const candidate of [file, `${file}-wal`, `${file}-shm`]) {
        try { fs.chmodSync(candidate, 0o600); } catch { /* Not created yet. */ }
      }
      return new ActivityStore(db, false);
    } catch (error) {
      db.close();
      if (stateDatabaseBusy(error)) throw new StateLockDeferredError("activity.open");
      throw error;
    }
  }

  /** A reader, or null when nothing was ever recorded here. */
  static openReadOnly(file: string = activityStorePath()): ActivityStore | null {
    if (!fs.existsSync(file)) return null;
    const Database = sqliteDatabase();
    const db = observeSqlite(new Database(file, { readonly: true, strict: true }), "activity");
    try {
      db.exec("PRAGMA busy_timeout = 0");
      db.exec("PRAGMA query_only = ON");
      db.exec("PRAGMA temp_store = MEMORY");
      db.exec("PRAGMA cache_size = -8192");
      db.exec("PRAGMA mmap_size = 134217728");
      if ((db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0) < SCHEMA_VERSION) {
        db.close();
        return null;
      }
      return new ActivityStore(db, true);
    } catch (error) {
      db.close();
      throw error;
    }
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(work: () => T): T {
    stateLockAttempt("activity.transaction", () => this.db.exec("BEGIN IMMEDIATE"));
    try {
      const result = work();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* Never opened. */ }
      throw error;
    }
  }

  private nextVersion(): number {
    return this.db.query<{ version: number }, []>("UPDATE activity_meta SET version = version + 1 WHERE singleton = 1 RETURNING version").get()!.version;
  }

  fileCursor(file: string): FileCursor | null {
    const row = this.db.query<{ offset: number; size: number; mtime_ms: number; facts: string; prompted: number; usage_offset?: number; usage_facts?: string | null }, [string]>(
      "SELECT * FROM activity_files WHERE path = ?",
    ).get(file);
    if (!row) return null;
    let facts: TranscriptFactsState;
    try {
      facts = parseSqliteJson(row.facts, this.db) as TranscriptFactsState;
    } catch {
      return null;
    }
    let usageFacts: TranscriptFactsState | undefined;
    try { usageFacts = row.usage_facts ? parseSqliteJson(row.usage_facts, this.db) as TranscriptFactsState : undefined; }
    catch { /* A missing token cursor is replayed through durable dedupe. */ }
    return { offset: row.offset, size: row.size, mtimeMs: row.mtime_ms, facts, prompted: row.prompted === 1, usageOffset: row.usage_offset ?? 0, usageFacts };
  }

  /** Every cursor path, for the pass that forgets transcripts gone from disk. */
  cursorPaths(): string[] {
    return this.db.query<{ path: string }, []>("SELECT path FROM activity_files").all().map((row) => row.path);
  }

  forgetFile(file: string): void {
    this.db.query("DELETE FROM activity_files WHERE path = ?").run(file);
  }

  /**
   * One piece of one transcript: its operator inputs, the counts it excluded,
   * the earliest record it held, and the cursor after it — all or nothing, so
   * a restart resumes exactly where the last commit ended.
   */
  commitFile(
    file: string,
    cursor: FileCursor,
    candidates: readonly InputCandidate[],
    excluded: Partial<Record<ExclusionReason, number>>,
    earliest: number | null,
    turns: { owner: TurnOwner; turns: readonly AgentTurn[] } | null = null,
    teamHistory = false,
    usage: UsageBatch | null = null,
  ): number {
    return this.transaction(() => {
      let written = 0;
      for (const candidate of candidates) if (this.recordLocal(candidate)) written += 1;
      if (turns) for (const turn of turns.turns) this.recordTurn(turns.owner, turn);
      if (usage) commitUsage(this.db, usage);
      this.db.query(`
        INSERT INTO activity_files(path, offset, size, mtime_ms, facts, prompted) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(path) DO UPDATE SET offset = excluded.offset, size = excluded.size, mtime_ms = excluded.mtime_ms,
          facts = excluded.facts, prompted = excluded.prompted
      `).run(file, cursor.offset, cursor.size, cursor.mtimeMs, JSON.stringify(cursor.facts), cursor.prompted ? 1 : 0);
      // Callers without token state have the older writer's semantics.
      if (cursor.usageOffset !== undefined) this.db.query("UPDATE activity_files SET usage_offset=?, usage_facts=? WHERE path=?")
        .run(cursor.usageOffset, JSON.stringify(cursor.usageFacts ?? cursor.facts), file);
      const current = this.hostState(LOCAL_HOST_KEY);
      const counts = { ...(current?.excluded ?? {}) };
      for (const [reason, count] of Object.entries(excluded) as Array<[ExclusionReason, number]>) counts[reason] = (counts[reason] ?? 0) + count;
      if (!current) this.db.query("INSERT INTO activity_hosts(host) VALUES (?)").run(LOCAL_HOST_KEY);
      this.db.query("UPDATE activity_hosts SET excluded = ? WHERE host = ?").run(JSON.stringify(counts), LOCAL_HOST_KEY);
      if (teamHistory || candidates.some((candidate) => candidate.author != null && candidate.author !== "operator")) {
        this.db.query("UPDATE activity_hosts SET team_history = 1 WHERE host = ?").run(LOCAL_HOST_KEY);
      }
      if (earliest !== null) {
        this.db.query("UPDATE activity_hosts SET covered_from = MIN(COALESCE(covered_from, ?), ?) WHERE host = ?").run(earliest, earliest, LOCAL_HOST_KEY);
      }
      return written;
    });
  }

  /** Record one input of this host. A copy an id already names joins that
      row (the earliest time wins, the ids unite) and writes nothing new.
      Returns whether a new row was written. */
  private recordLocal(candidate: InputCandidate): boolean {
    const findId = this.db.query<{ key: string }, [string, string]>("SELECT key FROM activity_input_ids WHERE host = ? AND id = ?");
    let existing: string | null = null;
    for (const id of candidate.ids) {
      existing = findId.get(LOCAL_HOST_KEY, id)?.key ?? null;
      if (existing) break;
    }
    const conversation = conversationDigest(candidate.conversation);
    const addIds = (key: string) => {
      const insert = this.db.query("INSERT OR IGNORE INTO activity_input_ids(host, id, key) VALUES (?, ?, ?)");
      for (const id of candidate.ids) insert.run(LOCAL_HOST_KEY, id, key);
    };
    if (existing) {
      const row = this.db.query<InputRow, [string, string]>("SELECT * FROM activity_inputs WHERE host = ? AND key = ?").get(LOCAL_HOST_KEY, existing);
      if (!row) return false;
      const ids = [...new Set([...parseIds(row.ids, this.db), ...candidate.ids])].sort();
      const at = Math.min(row.at, candidate.at);
      const author = row.author ?? candidate.author ?? null;
      if (ids.length !== parseIds(row.ids, this.db).length || at !== row.at || author !== row.author) {
        this.db.query("UPDATE activity_inputs SET ids = ?, at = ?, author = ?, version = ? WHERE host = ? AND key = ?")
          .run(JSON.stringify(ids), at, author, this.nextVersion(), LOCAL_HOST_KEY, existing);
      }
      addIds(existing);
      return false;
    }
    const key = candidate.ids.length ? [...candidate.ids].sort()[0]! : contentKey(candidate);
    const inserted = this.db.query(`
      INSERT OR IGNORE INTO activity_inputs(host, key, version, at, project, kind, surface, hash, conversation, ids, author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(LOCAL_HOST_KEY, key, this.nextVersion(), candidate.at, candidate.project, candidate.kind, candidate.surface,
      candidate.textHash, conversation, JSON.stringify([...candidate.ids].sort()), candidate.author ?? null);
    addIds(key);
    return inserted.changes > 0;
  }

  /** Record one turn of this host. The same turn read from a second copy of
      the transcript, or read again further along, extends the one row. */
  private recordTurn(owner: TurnOwner, turn: AgentTurn): void {
    const conversation = conversationDigest(owner.conversation);
    const key = `t:${crypto.createHash("sha256").update(`${ID_DOMAIN}\0turn\0${conversation}\0${turn.start}`).digest("hex")}`;
    const current = this.db.query<{ end: number; project: string | null; role: string; pipeline: string | null; stage: string | null }, [string, string]>(
      `SELECT "end", project, role, pipeline, stage FROM activity_turns WHERE host = ? AND key = ?`,
    ).get(LOCAL_HOST_KEY, key);
    if (current && current.end >= turn.end && current.project === owner.project && current.role === owner.role
      && current.pipeline === owner.pipelineId && current.stage === owner.stageId) return;
    this.db.query(`
      INSERT INTO activity_turns(host, key, version, conversation, project, engine, role, pipeline, stage, start, "end")
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, key) DO UPDATE SET version = excluded.version, project = excluded.project, role = excluded.role,
        pipeline = excluded.pipeline, stage = excluded.stage, "end" = MAX(activity_turns."end", excluded."end")
    `).run(LOCAL_HOST_KEY, key, this.nextVersion(), conversation, owner.project, owner.engine, owner.role,
      owner.pipelineId, owner.stageId, turn.start, turn.end);
  }

  /** Turns another host sent, under that host's id, like its inputs. */
  upsertPulledTurns(host: string, turns: readonly StoredTurn[]): number {
    let changed = 0;
    const upsert = this.db.query(`
      INSERT INTO activity_turns(host, key, version, conversation, project, engine, role, pipeline, stage, start, "end")
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, key) DO UPDATE SET version = excluded.version, conversation = excluded.conversation,
        project = excluded.project, engine = excluded.engine, role = excluded.role, pipeline = excluded.pipeline,
        stage = excluded.stage, start = excluded.start, "end" = excluded."end"
      WHERE excluded.version > activity_turns.version
    `);
    for (const turn of turns) {
      changed += upsert.run(host, turn.key, turn.version, turn.conversation, turn.project, turn.engine, turn.role,
        turn.pipelineId, turn.stageId, turn.start, turn.end).changes;
    }
    return changed;
  }

  /** A host's turns that overlap [start, end], by start. Ordering them in
      SQLite carries every selected column through the sorter's temporary files. */
  turns(host: string, start: number, end: number): StoredTurn[] {
    return this.db.query<TurnRow, [string, number, number]>(
      `SELECT key, version, conversation, project, engine, role, pipeline, stage, start, "end" FROM activity_turns
       WHERE host = ? AND "end" >= ? AND start <= ?`,
    ).all(host, start, end).sort((left, right) => left.start - right.start).map(storedTurn);
  }

  /** This host's turns written after `version`, oldest write first. */
  localTurnsAfter(version: number, limit: number): StoredTurn[] {
    return this.db.query<TurnRow, [string, number, number]>(
      `SELECT key, version, conversation, project, engine, role, pipeline, stage, start, "end" FROM activity_turns
       WHERE host = ? AND version > ? ORDER BY version LIMIT ?`,
    ).all(LOCAL_HOST_KEY, version, limit).map(storedTurn);
  }

  /** Rows another host sent, under that host's id: new keys are written,
      known keys take the sender's newer version, and a replay changes nothing. */
  upsertPulled(host: string, rows: readonly StoredInput[]): number {
    let changed = 0;
    const upsert = this.db.query(`
      INSERT INTO activity_inputs(host, key, version, at, project, kind, surface, hash, conversation, ids, author)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host, key) DO UPDATE SET version = excluded.version, at = excluded.at, project = excluded.project,
        kind = excluded.kind, surface = excluded.surface, hash = excluded.hash, conversation = excluded.conversation, ids = excluded.ids, author = excluded.author
      WHERE excluded.version > activity_inputs.version
    `);
    for (const row of rows) {
      changed += upsert.run(host, row.key, row.version, row.at, row.project, row.kind, row.surface, row.hash, row.conversation,
        JSON.stringify([...row.ids].sort()), row.author ?? null).changes;
    }
    return changed;
  }

  /** A host's rows with `at` inside [start, end], as candidates for the
      dedupe rules. */
  candidates(host: string, start: number, end: number, label: string): InputCandidate[] {
    return this.db.query<InputRow, [string, number, number]>(
      "SELECT key, version, at, project, kind, surface, hash, conversation, ids, author FROM activity_inputs WHERE host = ? AND at >= ? AND at <= ? ORDER BY at",
    ).all(host, start, end).map((row) => {
      const input = storedInput(row, this.db);
      return {
        at: input.at, host: label, project: input.project, kind: input.kind, surface: input.surface,
        ids: input.ids, textHash: input.hash, conversation: input.conversation, author: input.author,
      };
    });
  }

  /** This host's rows written after `version`, oldest write first. */
  localRowsAfter(version: number, limit: number): StoredInput[] {
    return this.db.query<InputRow, [string, number, number]>(
      "SELECT key, version, at, project, kind, surface, hash, conversation, ids, author FROM activity_inputs WHERE host = ? AND version > ? ORDER BY version LIMIT ?",
    ).all(LOCAL_HOST_KEY, version, limit).map(row => storedInput(row, this.db));
  }

  /** Drop everything pulled from `host`, before it is read again whole. */
  forgetHost(host: string): void {
    if (host === LOCAL_HOST_KEY) throw new Error("this host's own records are never dropped");
    this.transaction(() => {
      this.db.query("DELETE FROM activity_inputs WHERE host = ?").run(host);
      this.db.query("DELETE FROM activity_turns WHERE host = ?").run(host);
      this.db.query("DELETE FROM activity_hosts WHERE host = ?").run(host);
    });
  }

  count(host: string): number {
    return this.db.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM activity_inputs WHERE host = ?").get(host)?.n ?? 0;
  }

  hostState(host: string): HostState | null {
    const row = this.db.query<HostRow, [string]>("SELECT * FROM activity_hosts WHERE host = ?").get(host);
    if (!row) return null;
    return {
      coveredFrom: row.covered_from,
      coveredUntil: row.covered_until,
      readAt: row.read_at,
      attemptAt: row.attempt_at,
      error: row.error,
      cursor: row.cursor,
      excluded: parseExcluded(row.excluded, this.db),
      remoteMode: row.remote_mode,
      teamHistory: row.team_history === 1,
      pulledMember: row.pulled_member,
      unknownAuthors: row.unknown_authors,
      remoteStore: row.remote_store,
    };
  }

  setHostState(host: string, patch: Partial<HostState>): void {
    const current: HostState = this.hostState(host) ?? { coveredFrom: null, coveredUntil: null, readAt: null, attemptAt: null, error: null, cursor: 0, excluded: {}, remoteStore: null, remoteMode: null, teamHistory: false, pulledMember: null, unknownAuthors: 0 };
    const next = { ...current, ...patch };
    this.db.query(`
      INSERT INTO activity_hosts(host, covered_from, covered_until, read_at, attempt_at, error, cursor, excluded, remote_store, remote_mode, team_history, pulled_member, unknown_authors)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(host) DO UPDATE SET covered_from = excluded.covered_from, covered_until = excluded.covered_until,
        read_at = excluded.read_at, attempt_at = excluded.attempt_at, error = excluded.error, cursor = excluded.cursor,
        excluded = excluded.excluded, remote_store = excluded.remote_store, remote_mode = excluded.remote_mode, team_history = excluded.team_history,
        pulled_member = excluded.pulled_member, unknown_authors = excluded.unknown_authors
    `).run(host, next.coveredFrom, next.coveredUntil, next.readAt, next.attemptAt, next.error, next.cursor, JSON.stringify(next.excluded), next.remoteStore, next.remoteMode, next.teamHistory ? 1 : 0, next.pulledMember, next.unknownAuthors);
  }
}
