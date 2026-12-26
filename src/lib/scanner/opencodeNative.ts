import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Database } from "bun:sqlite";

// OpenCode v2.4.5, packages/core/src/session/{sql,store,history}.ts and
// packages/schema/src/session-message.ts. The old v1 tables can coexist.
export const OPENCODE_ROOT = path.resolve("/", ".delegatus-opencode-v2");
const SESSION_ID = /^ses_[A-Za-z0-9_-]{1,96}$/u;
const LOCATOR = /^(ses_[A-Za-z0-9_-]{1,96})\.([a-f0-9]{32})\.jsonl$/u;
const MAX_WAL_BYTES = 64 * 1024 * 1024;
const MAX_SESSIONS = 2_000;
const MAX_MESSAGES = 256;
const MAX_PARTS = 64;
const MAX_JSON_BYTES = 64 * 1024;
const MAX_FEED_BYTES = 384 * 1024;
const MAX_PATH_BYTES = 4 * 4096;

interface OpenCodeGitProject {
  id: string;
  repository: string;
}

export interface OpenCodeSession {
  id: string;
  cwd: string;
  title: string;
  startedAt: string;
  updatedAt: number;
  gitProject?: OpenCodeGitProject;
}

interface OpenCodeInventory {
  sessions: readonly OpenCodeSession[];
  membership: string;
}

const EMPTY_INVENTORY: OpenCodeInventory = { sessions: [], membership: "" };
let sessionInventory: { filename: string; stamp: string; inventory: OpenCodeInventory } | undefined;

export function openCodeDataDirectory(): string {
  return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), ".local", "share"), "opencode");
}

export function openCodeDatabasePath(): string | null {
  const configured = process.env.OPENCODE_DB || "opencode.db";
  return configured === ":memory:" ? null : path.resolve(openCodeDataDirectory(), configured);
}

export function openCodePath(session: Pick<OpenCodeSession, "id" | "cwd">, source: string, project: string): string {
  const scope = createHash("sha256").update(JSON.stringify([source, session.cwd, project])).digest("hex").slice(0, 32);
  return path.join(OPENCODE_ROOT, `${session.id}.${scope}.jsonl`);
}

export function openCodeSessionId(pathname: string): string | null {
  if (!pathname.startsWith(OPENCODE_ROOT) || pathname !== path.join(OPENCODE_ROOT, path.basename(pathname))) return null;
  return LOCATOR.exec(path.basename(pathname))?.[1] ?? null;
}

export function isOpenCodeSourcePath(candidate: string): boolean {
  const filename = openCodeDatabasePath();
  if (!filename) return false;
  const base = path.basename(filename);
  if (![base, `${base}-wal`, `${base}-shm`, `${base}-journal`].includes(path.basename(candidate))) return false;
  try {
    return fs.realpathSync(path.dirname(candidate)) === fs.realpathSync(path.dirname(filename));
  } catch {
    return false;
  }
}

export function directoryContainsOpenCodeSource(directory: string): boolean {
  const filename = openCodeDatabasePath();
  if (!filename) return false;
  const parent = path.dirname(filename);
  const contains = (root: string, target: string) => {
    const relative = path.relative(root, target);
    return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  };
  if (contains(directory, parent)) return true;
  try {
    return contains(fs.realpathSync(directory), fs.realpathSync(parent));
  } catch {
    return false;
  }
}

function fileStamp(filename: string, maxBytes: number): string {
  try {
    const st = fs.lstatSync(filename, { bigint: true });
    if (!st.isFile() || st.size > maxBytes) throw new Error("unsupported OpenCode source file");
    return `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "-";
    throw error;
  }
}

type Source = { stamp: string; wal: boolean };

function inspectSource(filename: string): Source | "missing" | null {
  try {
    const db = fileStamp(filename, Number.MAX_SAFE_INTEGER);
    const wal = fileStamp(`${filename}-wal`, MAX_WAL_BYTES);
    if (fileStamp(`${filename}-journal`, 0) !== "-") return null;
    if (db === "-") return wal === "-" ? "missing" : null;
    // SQLite needs an existing SHM file to open a live WAL without creating
    // sidecars. Its read marks do not participate in the content revision.
    if (wal !== "-" && fileStamp(`${filename}-shm`, Number.MAX_SAFE_INTEGER) === "-") return null;
    return { stamp: `${db}/${wal}`, wal: wal !== "-" };
  } catch {
    return null;
  }
}

export function openCodeSourceStamp(filename: string): string | null {
  const source = inspectSource(filename);
  return source && source !== "missing" ? source.stamp : null;
}

function readDatabase<T>(
  filename: string,
  source: Source,
  read: (db: Database) => T,
  legacy: T,
): { value: T; stamp: string } | null {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) return null;
  try {
    // The OpenCode writer is in a different process. Read its WAL using
    // SQLite's shared locks with a read-only SHM mapping. A checkpointed
    // database with no WAL can use immutable mode without creating sidecars.
    const uri = pathToFileURL(filename);
    uri.search = source.wal ? "mode=ro&readonly_shm=1" : "mode=ro&immutable=1";
    const flags = sqlite.constants.SQLITE_OPEN_READONLY | sqlite.constants.SQLITE_OPEN_URI | sqlite.constants.SQLITE_OPEN_NOFOLLOW;
    let value: T;
    {
      using db = new sqlite.Database(uri.href, flags);
      db.run("PRAGMA trusted_schema = OFF");
      db.run("PRAGMA temp_store = MEMORY");
      db.run("BEGIN");
      const schema = db.query<{ name: string }, []>(`
        SELECT name FROM sqlite_schema WHERE type = 'table'
          AND name IN ('session', 'session_v2', 'session_message', 'session_part')
      `).all();
      const native = schema.filter(row => row.name !== "session").length;
      if (native === 3) {
        // SQLite 3.43 added a byte-length check that reads column metadata.
        // Older SQLite cannot safely measure unrestricted TEXT payloads.
        const boundedLength = db.query("SELECT 1 FROM pragma_function_list WHERE name = 'octet_length' AND builtin = 1").get();
        if (!boundedLength) return null;
        value = read(db);
      } else if (native === 0 && schema.length === 1) value = legacy;
      else return null;
    }
    // Catch replacement and checkpoint races, including sidecar changes
    // while an immutable connection was open.
    return openCodeSourceStamp(filename) === source.stamp ? { value, stamp: source.stamp } : null;
  } catch {
    return null;
  }
}

interface SessionRow {
  id: string | null;
  directory: string | null;
  title: string | null;
  time_created: number | null;
  time_updated: number | null;
  project_id: string | null;
  is_git: 0 | 1;
  repository: string | null;
}

// Column lengths come from the record header. Check both fields before
// loading later columns: even a timestamp can sit beyond megabytes of text.
const SESSION_METADATA_FITS = `octet_length(s.directory) <= ${MAX_PATH_BYTES}
  AND coalesce(octet_length(s.title), 0) <= 2048`;
// Check for a second ID in the prefix's index range. A six-character
// directory cannot identify either project when that prefix collides.
const PROJECT_PREFIX = "substr(project.id, 1, 6)";
const SESSION_COLUMNS = `
  CASE WHEN octet_length(s.id) <= 100 THEN s.id END AS id,
  CASE WHEN ${SESSION_METADATA_FITS} THEN s.directory END AS directory,
  CASE WHEN ${SESSION_METADATA_FITS} THEN substr(s.title, 1, 512) END AS title,
  CASE WHEN ${SESSION_METADATA_FITS} THEN s.time_created END AS time_created,
  CASE WHEN ${SESSION_METADATA_FITS} THEN s.time_updated END AS time_updated,
  CASE WHEN octet_length(project.id) BETWEEN 6 AND 64 THEN project.id END AS project_id,
  CASE WHEN octet_length(project.vcs) = 3 THEN project.vcs = 'git' ELSE 0 END AS is_git,
  CASE WHEN octet_length(project.worktree) <= ${MAX_PATH_BYTES}
    AND octet_length(project.vcs) = 3 AND project.vcs = 'git'
    AND octet_length(project.id) BETWEEN 6 AND 64
    AND NOT EXISTS (
      SELECT 1 FROM project AS candidate
      WHERE candidate.id >= ${PROJECT_PREFIX}
        AND candidate.id < substr(project.id, 1, 5) || char(unicode(substr(project.id, 6, 1)) + 1)
      LIMIT 1 OFFSET 1
    ) THEN project.worktree END AS repository
`;
const SESSION_FROM = `session_v2 AS s INDEXED BY sqlite_autoindex_session_v2_1
  LEFT JOIN project ON project.id = CASE WHEN octet_length(s.project_id) BETWEEN 6 AND 64 THEN s.project_id END`;

function absoluteDirectory(value: unknown): value is string {
  return typeof value === "string" && value.length <= 4096 && !value.includes("\0") && path.isAbsolute(value);
}

function timestamp(value: number | null): string | null {
  return value !== null && Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
    ? new Date(value).toISOString() : null;
}

function sessionFromRow(row: SessionRow): OpenCodeSession | null {
  const startedAt = timestamp(row.time_created);
  if (typeof row.id !== "string" || !SESSION_ID.test(row.id) || !absoluteDirectory(row.directory)
    || !startedAt || row.time_updated === null || !timestamp(row.time_updated)) return null;
  const gitProject = row.project_id && /^[a-f0-9]{6,64}$/.test(row.project_id) && absoluteDirectory(row.repository)
    ? { id: row.project_id, repository: path.normalize(row.repository) }
    : undefined;
  // Incomplete Git evidence, including a prefix collision, cannot authorize
  // falling back to whichever project now occupies the recorded directory.
  if (row.is_git === 1 && !gitProject) return null;
  return {
    id: row.id,
    cwd: path.normalize(row.directory),
    title: typeof row.title === "string" ? row.title : "",
    startedAt,
    updatedAt: row.time_updated,
    gitProject,
  };
}

/** An empty inventory confirms absence. Null leaves completed scan data valid. */
export function readOpenCodeInventory(filename = openCodeDatabasePath()): OpenCodeInventory | null {
  if (!filename) return EMPTY_INVENTORY;
  const source = inspectSource(filename);
  if (source === "missing") {
    sessionInventory = { filename, stamp: "-", inventory: EMPTY_INVENTORY };
    return EMPTY_INVENTORY;
  }
  if (!source) return null;
  if (sessionInventory?.filename === filename && sessionInventory.stamp === source.stamp) return sessionInventory.inventory;
  const read = readDatabase(filename, source, db => {
    const sessions = db.query<SessionRow, [number]>(`
      SELECT ${SESSION_COLUMNS}
      FROM ${SESSION_FROM}
      ORDER BY s.id ASC LIMIT ?
    `).all(MAX_SESSIONS).flatMap(row => {
      const session = sessionFromRow(row);
      return session ? [session] : [];
    });
    if (sessions.length === 0) return EMPTY_INVENTORY;
    const hash = createHash("sha256").update(JSON.stringify(filename));
    for (const { id, cwd, gitProject } of sessions) hash.update(JSON.stringify([id, cwd, gitProject]));
    return { sessions, membership: hash.digest("hex") };
  }, EMPTY_INVENTORY);
  if (!read) return null;
  sessionInventory = { filename, stamp: read.stamp, inventory: read.value };
  return read.value;
}

export function lastOpenCodeSessions(filename: string): readonly OpenCodeSession[] | undefined {
  return sessionInventory?.filename === filename ? sessionInventory.inventory.sessions : undefined;
}

interface MessageRow {
  id: string;
  type: string;
  data: string | null;
  time_created: number;
}

function objectJson(source: string | null): Record<string, unknown> | null {
  if (typeof source !== "string") return null;
  try {
    const value: unknown = JSON.parse(source);
    return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

function visiblePart(value: unknown): string[] {
  if (!value || typeof value !== "object") return [];
  const part = value as Record<string, unknown>;
  return part.type === "text" && typeof part.text === "string" && part.text.trim() ? [part.text] : [];
}

function readMessages(db: Database, sessionId: string): Buffer {
  const messages = db.query<MessageRow, [string, number]>(`
    SELECT substr(id, 1, 129) AS id, substr(type, 1, 16) AS type, time_created,
      CASE WHEN type IN ('user', 'assistant') AND octet_length(data) <= ${MAX_JSON_BYTES} THEN data END AS data
    FROM session_message INDEXED BY session_message_session_seq_idx
    WHERE session_id = ? ORDER BY seq DESC LIMIT ?
  `).iterate(sessionId, MAX_MESSAGES);
  const parts = db.query<{ type: string; data: string | null }, [string, string, number]>(`
    SELECT substr(type, 1, 16) AS type,
      CASE WHEN type = 'text' AND octet_length(data) <= ${MAX_JSON_BYTES} THEN data END AS data
    FROM session_part INDEXED BY session_part_session_message_idx
    WHERE session_id = ? AND message_id = ? ORDER BY ordinal LIMIT ?
  `);
  const lines: Buffer[] = [];
  let bytes = 0;
  for (const row of messages) {
    if (row.type !== "user" && row.type !== "assistant") continue;
    const id = row.id;
    const ts = timestamp(row.time_created);
    if (typeof id !== "string" || id.length > 128 || !id.startsWith("msg_") || !ts) continue;
    const data = objectJson(row.data);
    const text: string[] = [];
    if (row.type === "user") {
      if (typeof data?.text === "string" && data.text.trim()) text.push(data.text);
    } else {
      let chars = 0;
      for (const part of parts.iterate(sessionId, id, MAX_PARTS)) {
        if (part.type !== "text") continue;
        const [value] = visiblePart(objectJson(part.data));
        if (!value) continue;
        text.push(value);
        chars += value.length;
        if (chars >= MAX_JSON_BYTES) break;
      }
      if (Array.isArray(data?.content)) text.push(...data.content.slice(0, MAX_PARTS).flatMap(visiblePart));
    }
    if (!text.length) continue;
    // Text-only projection for the existing JSONL feed and message normalizer.
    const line = Buffer.from(JSON.stringify({
      id, role: row.type, timestamp: ts, text: text.join("\n").slice(0, MAX_JSON_BYTES),
    }) + "\n");
    if (bytes + line.length > MAX_FEED_BYTES) break;
    lines.push(line);
    bytes += line.length;
  }
  return Buffer.concat(lines.reverse(), bytes);
}

function sessionMetadata(db: Database, sessionId: string): OpenCodeSession | null {
  const row = db.query<SessionRow, [string]>(`
    SELECT ${SESSION_COLUMNS} FROM ${SESSION_FROM} WHERE s.id = ?
  `).get(sessionId);
  return row ? sessionFromRow(row) : null;
}

export function readOpenCodeNativeMetadata(filename: string, sessionId: string) {
  const source = inspectSource(filename);
  if (!source || source === "missing") return null;
  return readDatabase(filename, source, db => sessionMetadata(db, sessionId), null);
}

export function readOpenCodeNativeSession(
  filename: string,
  sessionId: string,
  admits: (session: OpenCodeSession) => boolean,
  admittedStamp?: string,
): { value: Buffer | null; stamp: string } | null {
  const source = inspectSource(filename);
  if (!source || source === "missing" || (admittedStamp !== undefined && source.stamp !== admittedStamp)) return null;
  return readDatabase(filename, source, db => {
    const session = sessionMetadata(db, sessionId);
    return session && admits(session) ? readMessages(db, session.id) : null;
  }, null);
}
