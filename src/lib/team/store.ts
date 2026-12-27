import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import fs from "node:fs";
import path from "node:path";

import { statePath } from "@/lib/configDir";
import { openCurrentDatabase } from "@/lib/state/currentDatabase";

import { OAUTH_TABLES, OAuthRecords } from "./oauthStore";
import {
  isMemberColor,
  SIGN_IN_METHODS,
  TEAM_EVENT_ACTIONS,
  type Member,
  type MemberSession,
  type SessionBrowser,
  type SessionSurface,
  type SignInMethod,
  type TeamActor,
  type TeamEvent,
  type TeamEventAction,
  type TeamEventDetail,
  type TeamEventSubject,
} from "./contract";

/*
 * The team's own record (docs/design/sign-in-and-team.md §3.5, as built):
 * one SQLite file, `<state>/team/team.sqlite`, 0600, beside the Telegram bot's
 * `telegram/bot.sqlite` and opened the same way.
 *
 * Nothing secret is stored. A session row is keyed by the sha256 of its cookie
 * value; a link code by the sha256 of the code; a passkey holds its public key.
 *
 * The file's absence IS solo mode: a request on an install that never set up a
 * team costs one `stat` and creates nothing (#1905: a build, a test or a route
 * import must not create state). The file is created by the first write that
 * needs it, which is claiming the install.
 */

/* Stays 1 when a table is added (workspaces.md §13.1.3): the release before
   refuses a newer schema number, and it reads an unknown table as nothing.
   The OAuth tables (`oauth_*`, docs/design/observer-mcp-oauth.md) follow the
   same rule: a rollback to a release without them keeps signing people in. */
const SCHEMA_VERSION = 1;
/** Recorded for a sender whose authority cannot be read. No member has this
 * id, so every reader answers it the way it answers a removed member. */
export const UNREADABLE_SENDER = "unreadable-sender";
/* A request nobody signed in opened, nobody has answered, and no Telegram
   account has pressed Start on: the ones a flood can push out. The partial
   index `challenges_keyless_evictable` covers exactly these rows. */
const KEYLESS_WAITING = "member_id IS NULL AND created_by IS NULL AND result_json IS NULL AND consumed_at IS NULL AND start_holder IS NULL";
export const SESSION_IDLE_MS = 30 * 24 * 3_600_000;
export const SESSION_ABSOLUTE_MS = 180 * 24 * 3_600_000;
export const EVENT_RETENTION_MS = 90 * 24 * 3_600_000;
export const EVENT_MAX_ROWS = 20_000;
const PRUNE_SESSIONS_AFTER_MS = 30 * 24 * 3_600_000;
const PRUNE_CHALLENGES_AFTER_MS = 24 * 3_600_000;
const MESSAGE_AUTHOR_RETENTION_MS = 365 * 24 * 3_600_000;

export type ChallengeKind = "invite" | "approval" | "telegram" | "handoff" | "passkey" | "recovery";

export type ChallengeResult =
  | { kind: "telegram"; telegramUserId: string; firstName: string | null; username: string | null; memberId: string | null }
  | { kind: "approved"; memberId: string }
  | { kind: "denied" };

export interface ChallengeRequester {
  surface: SessionSurface;
  browser: SessionBrowser;
}

export interface Challenge {
  id: string;
  kind: ChallengeKind;
  secretHash: string;
  userCode: string | null;
  memberId: string | null;
  createdBy: string | null;
  createdAt: string;
  expiresAt: string;
  consumedAt: string | null;
  attempts: number;
  invitedName: string | null;
  result: ChallengeResult | null;
  requester: ChallengeRequester | null;
  /** Kind-specific extras: the WebAuthn challenge and its purpose; a
      Telegram request's purpose, host, the account that pressed Start and
      the hash of the code the bot sent it. Never a secret in the clear. */
  payload: Record<string, string> | null;
}

export interface StoredPasskey {
  id: string;
  memberId: string;
  rpId: string;
  publicKey: string;
  counter: number;
  transports: string[];
  deviceType: string;
  backedUp: boolean;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
}

export interface StoredWorkspace {
  id: string;
  name: string;
  nameKey: string;
  color: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
}

/** A placed project under the key `canonicalProject` answered when it was
    written; an alias recorded since may join it to another row (§13.2). */
export interface StoredWorkspaceProject {
  project: string;
  workspaceId: string;
  addedAt: string;
  addedBy: string;
}

export interface MessageAuthorRow {
  clientMessageId: string;
  conversationId: string | null;
  memberId: string;
  at: string;
  textDigest: string | null;
}

type Db = import("bun:sqlite").Database;
type Row = Record<string, string | number | null>;

export interface MemberRevocation {
  id: string;
  memberId: string;
  at: string;
  planned: boolean;
  complete: boolean;
  attempts: number;
  retryAt: number;
  error: string | null;
}

export type MemberRevocationTarget = {
  id: string;
  revocationId: string;
  kind: "host" | "launch";
  conversationId: `conversation_${string}`;
  key: import("@/lib/agent/sessionKey").SessionKey | null;
  turnId: string | null;
  process: import("@/lib/processIdentity").ProcessIdentity | null;
  launchId?: string | null;
  stopAttempt?: number;
  state: "pending" | "stopped" | "gone" | "held";
};

function revocationTarget(body: string, id: string, db: Db): MemberRevocationTarget {
  const row = parseSqliteJson(body, db) as MemberRevocationTarget;
  if (!row || row.revocationId !== id || typeof row.id !== "string" || !row.id
    || !["host", "launch"].includes(row.kind) || typeof row.conversationId !== "string" || !row.conversationId.startsWith("conversation_")
    || !["pending", "stopped", "gone", "held"].includes(row.state)
    || row.launchId != null && typeof row.launchId !== "string"
    || row.stopAttempt != null && (!Number.isSafeInteger(row.stopAttempt) || row.stopAttempt < 0)
    || row.turnId !== null && typeof row.turnId !== "string"
    || row.kind === "host" && (!row.key || !["claude", "codex", "copilot"].includes(row.key.engine) || typeof row.key.sessionId !== "string")
    || row.kind === "launch" && row.key !== null
    || row.process !== null && (!Number.isSafeInteger(row.process?.pid) || row.process.pid <= 0
      || row.process.startIdentity !== null && typeof row.process.startIdentity !== "string"
      || row.process.bootEpoch != null && typeof row.process.bootEpoch !== "string")) throw new Error("member revocation target is invalid");
  return row;
}

function str(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function parseJson<T>(value: unknown, db: Db): T | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return parseSqliteJson(value, db) as T;
  } catch {
    return null;
  }
}

function storedWorkspaceProject(row: Row): StoredWorkspaceProject {
  return {
    project: String(row.project),
    workspaceId: String(row.workspace_id),
    addedAt: String(row.added_at),
    addedBy: String(row.added_by),
  };
}

function memberFrom(row: Row): Member {
  const color = isMemberColor(row.color) ? row.color : "slate";
  const telegramUserId = str(row.telegram_user_id);
  return {
    id: String(row.id),
    name: String(row.name),
    role: row.role === "owner" ? "owner" : "member",
    status: row.status === "revoked" ? "revoked" : "active",
    color,
    telegram: telegramUserId ? {
      userId: telegramUserId,
      username: str(row.telegram_username),
      firstName: str(row.telegram_first_name),
      linkedAt: str(row.telegram_linked_at) ?? String(row.created_at),
    } : null,
    createdAt: String(row.created_at),
    createdBy: String(row.created_by),
    revokedAt: str(row.revoked_at),
  };
}

function sessionFrom(row: Row): MemberSession {
  const method = SIGN_IN_METHODS.includes(row.method as SignInMethod) ? row.method as SignInMethod : "invite";
  return {
    id: String(row.id),
    memberId: String(row.member_id),
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
    expiresAt: String(row.expires_at),
    surface: (["desktop", "phone", "tablet", "other"].includes(String(row.surface)) ? row.surface : "other") as SessionSurface,
    browser: (["chrome", "safari", "firefox", "edge", "other"].includes(String(row.browser)) ? row.browser : "other") as SessionBrowser,
    method,
    revokedAt: str(row.revoked_at),
  };
}

function challengeFrom(row: Row, db: Db): Challenge {
  return {
    id: String(row.id),
    kind: row.kind as ChallengeKind,
    secretHash: String(row.secret_hash),
    userCode: str(row.user_code),
    memberId: str(row.member_id),
    createdBy: str(row.created_by),
    createdAt: String(row.created_at),
    expiresAt: String(row.expires_at),
    consumedAt: str(row.consumed_at),
    attempts: Number(row.attempts ?? 0),
    invitedName: str(row.invited_name),
    result: parseJson<ChallengeResult>(row.result_json, db),
    requester: parseJson<ChallengeRequester>(row.requester_json, db),
    payload: parseJson<Record<string, string>>(row.payload_json, db),
  };
}

/** The Telegram account that pressed Start on a request, which the payload
    records; kept in its own column so eviction can pass such a request by. */
function startHolder(challenge: Challenge): string | null {
  return challenge.kind === "telegram" ? challenge.payload?.telegramUserId ?? null : null;
}

function passkeyFrom(row: Row, db: Db): StoredPasskey {
  return {
    id: String(row.id),
    memberId: String(row.member_id),
    rpId: String(row.rp_id),
    publicKey: String(row.public_key),
    counter: Number(row.counter ?? 0),
    transports: parseJson<string[]>(row.transports_json, db) ?? [],
    deviceType: String(row.device_type ?? "singleDevice"),
    backedUp: Number(row.backed_up ?? 0) === 1,
    label: String(row.label ?? ""),
    createdAt: String(row.created_at),
    lastUsedAt: str(row.last_used_at),
  };
}

function eventFrom(row: Row, db: Db): TeamEvent | null {
  const actor = parseJson<TeamActor>(row.actor_json, db);
  const action = row.action as TeamEventAction;
  if (!actor || !(TEAM_EVENT_ACTIONS as readonly string[]).includes(action)) return null;
  const subjectKind = str(row.subject_kind);
  const subject: TeamEventSubject | null = subjectKind && row.subject_id !== null
    ? { kind: subjectKind as TeamEventSubject["kind"], id: String(row.subject_id), title: str(row.subject_title) }
    : null;
  return {
    id: String(row.id),
    at: String(row.at),
    actor,
    action,
    project: str(row.project),
    subject,
    detail: parseJson<TeamEventDetail>(row.detail_json, db),
  };
}

export interface EventQuery {
  before?: string | null;
  memberId?: string | null;
  project?: string | null;
  subjectId?: string | null;
  visibleProjects?: readonly string[];
  ownUnscopedMember?: string;
  actions?: readonly TeamEventAction[] | null;
  limit: number;
}

const teamIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS member_revocation_targets_pending ON member_revocation_targets(revocation_id, state, retry_at, id)`,
  `CREATE INDEX IF NOT EXISTS member_revocations_pending ON member_revocations(complete, retry_at, id)`,
  `CREATE INDEX IF NOT EXISTS member_revocations_member_order ON member_revocations(member_id)`,
  `CREATE INDEX IF NOT EXISTS workspace_members_member ON workspace_members(member_id, workspace_id)`,
  `CREATE INDEX IF NOT EXISTS sessions_member ON sessions(member_id)`,
  `CREATE INDEX IF NOT EXISTS passkeys_member ON passkeys(member_id)`,
  `CREATE INDEX IF NOT EXISTS events_member ON events(actor_member_id, id)`,
  `CREATE INDEX IF NOT EXISTS events_subject ON events(subject_id, id)`,
  `CREATE INDEX IF NOT EXISTS events_project ON events(project, id)`,
  `CREATE INDEX IF NOT EXISTS message_authors_conversation ON message_authors(conversation_id, at)`,
  `CREATE INDEX IF NOT EXISTS challenges_user_code ON challenges(user_code)`,
  `CREATE INDEX IF NOT EXISTS challenges_kind_expiry ON challenges(kind, expires_at)`,
  `CREATE INDEX IF NOT EXISTS challenges_keyless_evictable ON challenges(kind, polled_at, created_at) WHERE ${KEYLESS_WAITING}`,
]);

export class TeamStore {
  private readonly db: Db;

  constructor(readonly filename: string) {
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("the team store requires the Bun runtime");
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    /* Created owner-only BEFORE SQLite opens it; the -wal and -shm files take
       the database file's mode. */
    fs.closeSync(fs.openSync(filename, "a", 0o600));
    fs.chmodSync(filename, 0o600);
    this.db = openCurrentDatabase(filename, () => {
      const db = observeSqlite(new sqlite.Database(filename, { create: true, strict: true }), "team");
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      try { teamIndexes.assertRepairAuthority(db, path.dirname(filename)); }
      catch (error) { db.close(); throw error; }
      db.exec(`
        CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS members (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          role TEXT NOT NULL,
          status TEXT NOT NULL,
          color TEXT NOT NULL,
          telegram_user_id TEXT UNIQUE,
          telegram_username TEXT,
          telegram_first_name TEXT,
          telegram_linked_at TEXT,
          created_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          member_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_seen_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          surface TEXT NOT NULL,
          browser TEXT NOT NULL,
          method TEXT NOT NULL,
          revoked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS challenges (
          id TEXT PRIMARY KEY,
          kind TEXT NOT NULL,
          secret_hash TEXT NOT NULL UNIQUE,
          user_code TEXT,
          member_id TEXT,
          created_by TEXT,
          created_at TEXT NOT NULL,
          expires_at TEXT NOT NULL,
          consumed_at TEXT,
          attempts INTEGER NOT NULL DEFAULT 0,
          invited_name TEXT,
          result_json TEXT,
          requester_json TEXT,
          payload_json TEXT,
          polled_at TEXT,
          start_holder TEXT
        );
        CREATE TABLE IF NOT EXISTS passkeys (
          id TEXT PRIMARY KEY,
          member_id TEXT NOT NULL,
          rp_id TEXT NOT NULL,
          public_key TEXT NOT NULL,
          counter INTEGER NOT NULL DEFAULT 0,
          transports_json TEXT NOT NULL DEFAULT '[]',
          device_type TEXT NOT NULL,
          backed_up INTEGER NOT NULL DEFAULT 0,
          label TEXT NOT NULL,
          created_at TEXT NOT NULL,
          last_used_at TEXT
        );
        CREATE TABLE IF NOT EXISTS events (
          id TEXT PRIMARY KEY,
          at TEXT NOT NULL,
          actor_json TEXT NOT NULL,
          actor_member_id TEXT,
          action TEXT NOT NULL,
          project TEXT,
          subject_kind TEXT,
          subject_id TEXT,
          subject_title TEXT,
          detail_json TEXT
        );
        CREATE TABLE IF NOT EXISTS message_authors (
          client_message_id TEXT PRIMARY KEY,
          conversation_id TEXT,
          member_id TEXT NOT NULL,
          at TEXT NOT NULL,
          text_digest TEXT
        );
        CREATE TABLE IF NOT EXISTS conversation_member_authority (
          conversation_id TEXT PRIMARY KEY,
          member_id TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS conversation_turn_input (
          conversation_id TEXT PRIMARY KEY,
          member_id TEXT NOT NULL,
          teammate INTEGER NOT NULL,
          cut_id TEXT,
          cut_teammate INTEGER
        );
        CREATE TABLE IF NOT EXISTS workspaces (
          id TEXT PRIMARY KEY,
          name TEXT NOT NULL,
          name_key TEXT NOT NULL UNIQUE,
          color TEXT NOT NULL,
          created_at TEXT NOT NULL,
          created_by TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspace_members (
          workspace_id TEXT NOT NULL,
          member_id TEXT NOT NULL,
          role TEXT NOT NULL CHECK(role IN ('manager', 'member')),
          added_at TEXT NOT NULL,
          added_by TEXT NOT NULL,
          PRIMARY KEY(workspace_id, member_id)
        );
        CREATE TABLE IF NOT EXISTS workspace_defaults (
          workspace_id TEXT PRIMARY KEY,
          body TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS workspace_projects (
          project TEXT PRIMARY KEY,
          workspace_id TEXT NOT NULL,
          added_at TEXT NOT NULL,
          added_by TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS member_revocations (
          id TEXT PRIMARY KEY, member_id TEXT NOT NULL, at TEXT NOT NULL,
          planned INTEGER NOT NULL DEFAULT 0, complete INTEGER NOT NULL DEFAULT 0,
          attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0, error TEXT
        );
        CREATE TABLE IF NOT EXISTS member_revocation_targets (
          revocation_id TEXT NOT NULL, id TEXT NOT NULL, body TEXT NOT NULL, state TEXT NOT NULL, retry_at INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(revocation_id, id)
        );
        ${OAUTH_TABLES}
      `);
      // Rotate with the authorization write, including workspace cascades
      // and writes from a peer Viewer.
      db.exec("INSERT OR IGNORE INTO meta(key, value) VALUES ('workspace_access_revision', lower(hex(randomblob(16))))");
      for (const [table, events] of [
        ["workspace_members", ["INSERT", "UPDATE OF role", "DELETE"]],
        ["workspace_projects", ["INSERT", "DELETE"]],
        ["members", ["UPDATE OF role, status"]],
      ] as const) {
        for (const event of events) {
          const action = event.split(" ")[0]!.toLowerCase();
          const condition = action === "update" ? `WHEN old.role != new.role${table === "members" ? " OR old.status != new.status" : ""}` : "";
          db.exec(`CREATE TRIGGER IF NOT EXISTS workspace_access_${table}_${action} AFTER ${event} ON ${table} ${condition}
            BEGIN UPDATE meta SET value = lower(hex(randomblob(16))) WHERE key = 'workspace_access_revision'; END`);
        }
      }
      /* A store from before the eviction order knew polls and Start holders
         gains both columns; the index they order by replaces the old one. */
      const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(challenges)").all().map((column) => column.name));
      for (const column of ["polled_at", "start_holder"]) {
        if (!columns.has(column)) db.exec(`ALTER TABLE challenges ADD COLUMN ${column} TEXT`);
      }
      db.exec(`
        DROP INDEX IF EXISTS challenges_keyless_waiting;
      `);
      teamIndexes.install(db, path.dirname(filename));
      const version = db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'schema'").get();
      if (!version) db.query("INSERT INTO meta(key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
      else if (Number(version.value) > SCHEMA_VERSION) {
        db.close();
        throw new Error(`the team store was written by a newer release (schema ${version.value})`);
      }
      return db;
    });
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** The OAuth clients, grants and tokens of the observer endpoint. */
  oauth(): OAuthRecords {
    return new OAuthRecords(this.db, (operation) => this.transaction(operation));
  }

  transaction<R>(operation: () => R): R {
    return this.db.transaction(operation).immediate();
  }

  /* ---- members ---------------------------------------------------------- */

  enqueueMemberRevocation(event: TeamEvent, memberId: string): void {
    this.db.query("INSERT INTO member_revocations(id, member_id, at) VALUES (?, ?, ?)").run(event.id, memberId, event.at);
  }

  latestMemberRevocation(memberId: string): string | null {
    return this.db.query<{ id: string }, [string]>("SELECT id FROM member_revocations WHERE member_id = ? ORDER BY rowid DESC LIMIT 1").get(memberId)?.id ?? null;
  }

  pendingMemberRevocations(now = Date.now()): MemberRevocation[] {
    return this.db.query<Row, [number]>("SELECT * FROM member_revocations WHERE complete = 0 AND retry_at <= ? ORDER BY retry_at, id LIMIT 16").all(now).map(row => ({
      id: String(row.id), memberId: String(row.member_id), at: String(row.at), planned: Boolean(row.planned), complete: Boolean(row.complete),
      attempts: Number(row.attempts), retryAt: Number(row.retry_at), error: str(row.error),
    }));
  }

  memberRevocationPending(memberId?: string): boolean {
    return Boolean(memberId
      ? this.db.query("SELECT 1 FROM member_revocations WHERE complete = 0 AND member_id = ? LIMIT 1").get(memberId)
      : this.db.query("SELECT 1 FROM member_revocations WHERE complete = 0 LIMIT 1").get());
  }

  revocationTargets(id: string, dueAt?: number): MemberRevocationTarget[] {
    const rows = dueAt === undefined
      ? this.db.query<{ body: string }, [string]>("SELECT body FROM member_revocation_targets WHERE revocation_id = ? ORDER BY id").all(id)
      : this.db.query<{ body: string }, [string, number]>("SELECT body FROM member_revocation_targets WHERE revocation_id = ? AND state = 'pending' AND retry_at <= ? ORDER BY retry_at, id LIMIT 16").all(id, dueAt);
    return rows.map(row => revocationTarget(row.body, id, this.db));
  }

  saveRevocationTarget(target: MemberRevocationTarget): void {
    this.transaction(() => {
      const previous = this.db.query<{ body: string }, [string, string]>("SELECT body FROM member_revocation_targets WHERE revocation_id = ? AND id = ?")
        .get(target.revocationId, target.id);
      const saved = previous ? revocationTarget(previous.body, target.revocationId, this.db) : null;
      if (saved && saved.state !== "pending") return;
      const next = { ...target, process: saved?.process ?? target.process,
        stopAttempt: Math.max(saved?.stopAttempt ?? 0, target.stopAttempt ?? 0) };
      const body = JSON.stringify(next);
      revocationTarget(body, target.revocationId, this.db);
      this.db.query("INSERT INTO member_revocation_targets(revocation_id, id, body, state) VALUES (?, ?, ?, ?) ON CONFLICT(revocation_id, id) DO UPDATE SET body = excluded.body, state = excluded.state")
        .run(next.revocationId, next.id, body, next.state);
    });
  }

  deferRevocationTarget(revocationId: string, id: string, retryAt: number): void {
    this.db.query("UPDATE member_revocation_targets SET retry_at = ? WHERE revocation_id = ? AND id = ?").run(retryAt, revocationId, id);
  }

  revocationTargetsPending(id: string): boolean {
    return Boolean(this.db.query("SELECT 1 FROM member_revocation_targets WHERE revocation_id = ? AND state = 'pending' LIMIT 1").get(id));
  }

  markRevocationPlanned(id: string): void {
    this.db.query("UPDATE member_revocations SET planned = 1 WHERE id = ?").run(id);
  }

  settleRevocationProgress(id: string, complete: boolean, error: string | null, now: number): void {
    this.transaction(() => {
      const counts = this.db.query<{ state: string; n: number }, [string]>("SELECT state, COUNT(*) AS n FROM member_revocation_targets WHERE revocation_id = ? GROUP BY state").all(id);
      const stoppedHosts = counts.find(row => row.state === "stopped")?.n ?? 0;
      const heldLaunches = counts.find(row => row.state === "held")?.n ?? 0;
      this.db.query("UPDATE member_revocations SET complete = ?, attempts = attempts + 1, retry_at = ?, error = ? WHERE id = ?")
        .run(Number(complete), now + 1_000, error, id);
      this.db.query(`UPDATE events SET detail_json = json_set(COALESCE(detail_json, '{}'), '$.stoppedHosts', ?, '$.heldLaunches', ?, '$.pending', json(?), '$.revocationError', ?) WHERE id = ?`)
        .run(stoppedHosts, heldLaunches, JSON.stringify(!complete), error, id);
    });
  }

  hasActiveOwner(): boolean {
    return this.db.query<{ one: number }, []>("SELECT 1 AS one FROM members WHERE role = 'owner' AND status = 'active' LIMIT 1").get() !== null;
  }

  owner(): Member | null {
    const row = this.db.query<Row, []>("SELECT * FROM members WHERE role = 'owner' ORDER BY created_at LIMIT 1").get();
    return row ? memberFrom(row) : null;
  }

  member(id: string): Member | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM members WHERE id = ?").get(id);
    return row ? memberFrom(row) : null;
  }

  memberByTelegram(userId: string): Member | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM members WHERE telegram_user_id = ?").get(userId);
    return row ? memberFrom(row) : null;
  }

  members(): Member[] {
    return this.db.query<Row, []>("SELECT * FROM members ORDER BY created_at, id").all().map(memberFrom);
  }

  insertMember(member: Member): void {
    this.db.query(`INSERT INTO members(id, name, role, status, color, telegram_user_id, telegram_username, telegram_first_name,
      telegram_linked_at, created_at, created_by, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      member.id, member.name, member.role, member.status, member.color,
      member.telegram?.userId ?? null, member.telegram?.username ?? null, member.telegram?.firstName ?? null, member.telegram?.linkedAt ?? null,
      member.createdAt, member.createdBy, member.revokedAt,
    );
  }

  updateMember(member: Member): void {
    this.db.query(`UPDATE members SET name = ?, role = ?, status = ?, color = ?, telegram_user_id = ?, telegram_username = ?,
      telegram_first_name = ?, telegram_linked_at = ?, revoked_at = ? WHERE id = ?`).run(
      member.name, member.role, member.status, member.color,
      member.telegram?.userId ?? null, member.telegram?.username ?? null, member.telegram?.firstName ?? null, member.telegram?.linkedAt ?? null,
      member.revokedAt, member.id,
    );
  }

  /* ---- sessions --------------------------------------------------------- */

  insertSession(session: MemberSession): void {
    this.db.query(`INSERT INTO sessions(id, member_id, created_at, last_seen_at, expires_at, surface, browser, method, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      session.id, session.memberId, session.createdAt, session.lastSeenAt, session.expiresAt,
      session.surface, session.browser, session.method, session.revokedAt,
    );
  }

  session(id: string): MemberSession | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM sessions WHERE id = ?").get(id);
    return row ? sessionFrom(row) : null;
  }

  sessionsFor(memberId: string | null): MemberSession[] {
    const rows = memberId
      ? this.db.query<Row, [string]>("SELECT * FROM sessions WHERE member_id = ? ORDER BY last_seen_at DESC").all(memberId)
      : this.db.query<Row, []>("SELECT * FROM sessions ORDER BY last_seen_at DESC").all();
    return rows.map(sessionFrom);
  }

  touchSession(id: string, at: string): void {
    this.db.query("UPDATE sessions SET last_seen_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, id);
  }

  revokeSession(id: string, at: string): boolean {
    return this.db.query("UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(at, id).changes > 0;
  }

  revokeSessionsOf(memberId: string, at: string, exceptId: string | null = null): string[] {
    const ids = this.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM sessions WHERE member_id = ? AND revoked_at IS NULL AND id != ?",
    ).all(memberId, exceptId ?? "").map((row) => row.id);
    for (const id of ids) this.revokeSession(id, at);
    return ids;
  }

  revokeAllSessions(at: string): number {
    return this.db.query("UPDATE sessions SET revoked_at = ? WHERE revoked_at IS NULL").run(at).changes;
  }

  pruneSessions(nowMs: number): void {
    const cutoff = new Date(nowMs - PRUNE_SESSIONS_AFTER_MS).toISOString();
    this.db.query("DELETE FROM sessions WHERE (revoked_at IS NOT NULL AND revoked_at < ?) OR expires_at < ? OR last_seen_at < ?")
      .run(cutoff, cutoff, new Date(nowMs - SESSION_IDLE_MS - PRUNE_SESSIONS_AFTER_MS).toISOString());
  }

  /* ---- challenges ------------------------------------------------------- */

  insertChallenge(challenge: Challenge): void {
    this.db.query(`INSERT INTO challenges(id, kind, secret_hash, user_code, member_id, created_by, created_at, expires_at, consumed_at,
      attempts, invited_name, result_json, requester_json, payload_json, start_holder) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      challenge.id, challenge.kind, challenge.secretHash, challenge.userCode, challenge.memberId, challenge.createdBy,
      challenge.createdAt, challenge.expiresAt, challenge.consumedAt, challenge.attempts, challenge.invitedName,
      challenge.result ? JSON.stringify(challenge.result) : null,
      challenge.requester ? JSON.stringify(challenge.requester) : null,
      challenge.payload ? JSON.stringify(challenge.payload) : null,
      startHolder(challenge),
    );
  }

  challenge(id: string): Challenge | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM challenges WHERE id = ?").get(id);
    return row ? challengeFrom(row, this.db) : null;
  }

  challengeBySecret(secretHash: string): Challenge | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM challenges WHERE secret_hash = ?").get(secretHash);
    return row ? challengeFrom(row, this.db) : null;
  }

  challengeByUserCode(code: string): Challenge | null {
    const row = this.db.query<Row, [string]>(
      "SELECT * FROM challenges WHERE user_code = ? AND kind = 'approval' AND consumed_at IS NULL ORDER BY created_at DESC LIMIT 1",
    ).get(code);
    return row ? challengeFrom(row, this.db) : null;
  }

  /** A Telegram request by the hash of the code its deep link carries, kept
      in `user_code` so the link and the requester's proof stay two secrets. */
  telegramChallengeByLink(linkHash: string): Challenge | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM challenges WHERE user_code = ? AND kind = 'telegram'").get(linkHash);
    return row ? challengeFrom(row, this.db) : null;
  }

  openChallenges(kind: ChallengeKind, nowIso: string): Challenge[] {
    return this.db.query<Row, [string, string]>(
      "SELECT * FROM challenges WHERE kind = ? AND consumed_at IS NULL AND expires_at > ? ORDER BY created_at DESC",
    ).all(kind, nowIso).map(row => challengeFrom(row, this.db));
  }

  /** Open requests of one kind that name no member and no issuer and that
      nobody has answered yet: the ones a caller with no session opened and
      is still waiting on. */
  countOpenKeylessChallenges(kind: ChallengeKind, nowIso: string): number {
    return this.db.query<{ n: number }, [string, string]>(
      `SELECT COUNT(*) AS n FROM challenges WHERE kind = ? AND ${KEYLESS_WAITING} AND expires_at > ?`,
    ).get(kind, nowIso)?.n ?? 0;
  }

  /** Deletes all but `keep` of those requests, and says how many went. The
      ones kept are those their device polled most recently; a request never
      polled goes before any polled one, the oldest of them first, and an
      expired one goes the same way. A person waiting on a code polls every
      few seconds, so pushing theirs out takes thousands of requests between
      two of their polls. Both statements walk the partial index in eviction
      order, so a full bound costs a count and the rows it removes. */
  evictKeylessChallenges(kind: ChallengeKind, keep: number): number {
    const waiting = this.db.query<{ n: number }, [string]>(
      `SELECT COUNT(*) AS n FROM challenges WHERE kind = ? AND ${KEYLESS_WAITING}`,
    ).get(kind)?.n ?? 0;
    if (waiting <= keep) return 0;
    return this.db.query(`DELETE FROM challenges WHERE id IN (SELECT id FROM challenges WHERE kind = ? AND ${KEYLESS_WAITING}
      ORDER BY polled_at, created_at, rowid LIMIT ?)`).run(kind, waiting - keep).changes;
  }

  /** Records that the requester presented its proof just now. */
  touchChallenge(id: string, at: string): void {
    this.db.query("UPDATE challenges SET polled_at = ? WHERE id = ?").run(at, id);
  }

  updateChallenge(challenge: Challenge): void {
    this.db.query(`UPDATE challenges SET member_id = ?, expires_at = ?, consumed_at = ?, attempts = ?, result_json = ?,
      requester_json = ?, payload_json = ?, start_holder = ? WHERE id = ?`).run(
      challenge.memberId, challenge.expiresAt, challenge.consumedAt, challenge.attempts,
      challenge.result ? JSON.stringify(challenge.result) : null,
      challenge.requester ? JSON.stringify(challenge.requester) : null,
      challenge.payload ? JSON.stringify(challenge.payload) : null,
      startHolder(challenge),
      challenge.id,
    );
  }

  /** Marks a challenge consumed only if nobody did first: the single-use
      guarantee, one conditional UPDATE inside the caller's transaction. */
  consumeChallenge(id: string, at: string): boolean {
    return this.db.query("UPDATE challenges SET consumed_at = ? WHERE id = ? AND consumed_at IS NULL").run(at, id).changes === 1;
  }

  /** Consumes every open challenge that would sign someone in as this
      member: the hand-offs and Telegram links issued to them, and the device
      approvals and Telegram sign-ins that already name them. */
  consumeChallengesOf(memberId: string, at: string): number {
    /* Only rows that name someone can name this member, so a flood of
       unanswered keyless requests is never read here. */
    const open = this.db.query<Row, [string]>(
      "SELECT * FROM challenges WHERE consumed_at IS NULL AND (member_id = ? OR result_json IS NOT NULL)",
    ).all(memberId).map(row => challengeFrom(row, this.db));
    let consumed = 0;
    for (const challenge of open) {
      const result = challenge.result;
      const names = challenge.memberId === memberId || (result !== null && result.kind !== "denied" && result.memberId === memberId);
      if (names && this.consumeChallenge(challenge.id, at)) consumed += 1;
    }
    return consumed;
  }

  pruneChallenges(nowMs: number): void {
    this.db.query("DELETE FROM challenges WHERE expires_at < ?").run(new Date(nowMs - PRUNE_CHALLENGES_AFTER_MS).toISOString());
  }

  /* ---- passkeys --------------------------------------------------------- */

  insertPasskey(passkey: StoredPasskey): void {
    this.db.query(`INSERT INTO passkeys(id, member_id, rp_id, public_key, counter, transports_json, device_type, backed_up, label,
      created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      passkey.id, passkey.memberId, passkey.rpId, passkey.publicKey, passkey.counter, JSON.stringify(passkey.transports),
      passkey.deviceType, passkey.backedUp ? 1 : 0, passkey.label, passkey.createdAt, passkey.lastUsedAt,
    );
  }

  passkey(id: string): StoredPasskey | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM passkeys WHERE id = ?").get(id);
    return row ? passkeyFrom(row, this.db) : null;
  }

  passkeysFor(memberId: string): StoredPasskey[] {
    return this.db.query<Row, [string]>("SELECT * FROM passkeys WHERE member_id = ? ORDER BY created_at").all(memberId).map(row => passkeyFrom(row, this.db));
  }

  passkeyCounts(): Map<string, number> {
    return new Map(this.db.query<{ member_id: string; n: number }, []>("SELECT member_id, COUNT(*) AS n FROM passkeys GROUP BY member_id").all()
      .map((row) => [row.member_id, row.n] as const));
  }

  usePasskey(id: string, counter: number, at: string): void {
    this.db.query("UPDATE passkeys SET counter = ?, last_used_at = ? WHERE id = ?").run(counter, at, id);
  }

  deletePasskey(id: string): boolean {
    return this.db.query("DELETE FROM passkeys WHERE id = ?").run(id).changes > 0;
  }

  /* ---- events ----------------------------------------------------------- */

  insertEvent(event: TeamEvent): void {
    this.db.query(`INSERT OR IGNORE INTO events(id, at, actor_json, actor_member_id, action, project, subject_kind, subject_id,
      subject_title, detail_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
      event.id, event.at, JSON.stringify(event.actor), event.actor.kind === "member" ? event.actor.memberId : null,
      event.action, event.project, event.subject?.kind ?? null, event.subject?.id ?? null, event.subject?.title ?? null,
      event.detail ? JSON.stringify(event.detail) : null,
    );
  }

  events(query: EventQuery): TeamEvent[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (query.before) { where.push("id < ?"); params.push(query.before); }
    if (query.memberId) { where.push("actor_member_id = ?"); params.push(query.memberId); }
    if (query.project) { where.push("project = ?"); params.push(query.project); }
    if (query.visibleProjects) {
      where.push(`(project IN (SELECT value FROM json_each(?)) OR (project IS NULL AND actor_member_id = ?))`);
      params.push(JSON.stringify(query.visibleProjects), query.ownUnscopedMember ?? "");
    }
    if (query.subjectId) { where.push("subject_id = ?"); params.push(query.subjectId); }
    if (query.actions?.length) {
      where.push(`action IN (${query.actions.map(() => "?").join(", ")})`);
      params.push(...query.actions);
    }
    params.push(query.limit);
    const sql = `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`;
    return this.db.query<Row, Array<string | number>>(sql).all(...params).flatMap((row) => {
      const event = eventFrom(row, this.db);
      return event ? [event] : [];
    });
  }

  eventProjects(): string[] {
    return this.db.query<{ project: string }, []>("SELECT DISTINCT project FROM events WHERE project IS NOT NULL ORDER BY project")
      .all().map((row) => row.project);
  }

  pruneEvents(nowMs: number): void {
    const settled = "id NOT IN (SELECT id FROM member_revocations WHERE complete = 0)";
    this.db.query(`DELETE FROM events WHERE at < ? AND ${settled}`).run(new Date(nowMs - EVENT_RETENTION_MS).toISOString());
    this.db.query(`DELETE FROM events WHERE id IN (SELECT id FROM events WHERE ${settled} ORDER BY id DESC LIMIT -1 OFFSET ?)`).run(EVENT_MAX_ROWS);
    // The last attribution is also a legacy conversation's workspace authority.
    // Keep one row per conversation after history expires so pruning cannot
    // turn a member-directed session into an installation-owned one.
    this.db.query(`DELETE FROM message_authors WHERE at < ? AND (conversation_id IS NULL OR rowid <> (
      SELECT newest.rowid FROM message_authors newest
      WHERE newest.conversation_id = message_authors.conversation_id
      ORDER BY newest.at DESC, newest.rowid DESC LIMIT 1
    ))`).run(new Date(nowMs - MESSAGE_AUTHOR_RETENTION_MS).toISOString());
  }

  /* ---- workspaces ------------------------------------------------------- */

  workspaceDefaults(id: string): unknown {
    const row = this.db.query<{ body: string }, [string]>("SELECT body FROM workspace_defaults WHERE workspace_id = ?").get(id);
    return row ? JSON.parse(row.body) : undefined;
  }

  putWorkspaceDefaults(id: string, value: unknown): void {
    this.db.query("INSERT INTO workspace_defaults(workspace_id, body) VALUES (?, ?) ON CONFLICT(workspace_id) DO UPDATE SET body = excluded.body")
      .run(id, JSON.stringify(value));
  }

  workspaceAccessRevision(): string {
    return this.db.query<{ value: string }, []>("SELECT value FROM meta WHERE key = 'workspace_access_revision'").get()!.value;
  }

  workspaceMemberships(memberId: string): { workspaceId: string; role: "manager" | "member" }[] {
    return this.db.query<{ workspaceId: string; role: "manager" | "member" }, [string]>(
      "SELECT workspace_id AS workspaceId, role FROM workspace_members WHERE member_id = ? ORDER BY workspace_id",
    ).all(memberId);
  }

  putWorkspaceMember(workspaceId: string, memberId: string, role: "manager" | "member", addedBy: string, at: string): void {
    this.db.query(`INSERT INTO workspace_members(workspace_id, member_id, role, added_at, added_by)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(workspace_id, member_id) DO UPDATE SET role = excluded.role`)
      .run(workspaceId, memberId, role, at, addedBy);
  }

  removeWorkspaceMember(workspaceId: string, memberId: string): void {
    this.db.query("DELETE FROM workspace_members WHERE workspace_id = ? AND member_id = ?").run(workspaceId, memberId);
  }

  workspaceRows(): StoredWorkspace[] {
    return this.db.query<Row, []>("SELECT * FROM workspaces ORDER BY created_at, id").all().map((row) => ({
      id: String(row.id),
      name: String(row.name),
      nameKey: String(row.name_key),
      color: String(row.color),
      createdAt: String(row.created_at),
      createdBy: String(row.created_by),
      updatedAt: String(row.updated_at),
    }));
  }

  hasWorkspaces(): boolean {
    return this.db.query<{ present: number }, []>("SELECT 1 AS present FROM workspaces LIMIT 1").get() !== null;
  }

  workspaceExists(id: string): boolean {
    return this.db.query<{ present: number }, [string]>("SELECT 1 AS present FROM workspaces WHERE id = ?").get(id) !== null;
  }

  workspaceProjectRows(): StoredWorkspaceProject[] {
    return this.db.query<Row, []>("SELECT * FROM workspace_projects ORDER BY added_at, project").all().map(storedWorkspaceProject);
  }

  /** The placements stored under exactly these raw keys. */
  workspaceProjectRowsFor(rawKeys: readonly string[]): StoredWorkspaceProject[] {
    const placement = this.db.query<Row, [string]>("SELECT * FROM workspace_projects WHERE project = ?");
    return [...new Set(rawKeys)].flatMap((key) => {
      const row = placement.get(key);
      return row ? [storedWorkspaceProject(row)] : [];
    });
  }

  insertWorkspace(row: StoredWorkspace): void {
    this.db.query(`INSERT INTO workspaces(id, name, name_key, color, created_at, created_by, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`).run(row.id, row.name, row.nameKey, row.color, row.createdAt, row.createdBy, row.updatedAt);
  }

  updateWorkspace(row: StoredWorkspace): void {
    this.db.query("UPDATE workspaces SET name = ?, name_key = ?, color = ?, updated_at = ? WHERE id = ?")
      .run(row.name, row.nameKey, row.color, row.updatedAt, row.id);
  }

  /** Also drops rows that still name it after an alias gave their project to
      another workspace's row, so a deleted workspace leaves nothing behind. */
  deleteWorkspace(id: string): boolean {
    this.db.query("DELETE FROM workspace_defaults WHERE workspace_id = ?").run(id);
    this.db.query("DELETE FROM workspace_members WHERE workspace_id = ?").run(id);
    this.db.query("DELETE FROM workspace_projects WHERE workspace_id = ?").run(id);
    return this.db.query("DELETE FROM workspaces WHERE id = ?").run(id).changes > 0;
  }

  deleteWorkspaceProjects(rawKeys: readonly string[]): void {
    for (let offset = 0; offset < rawKeys.length; offset += 400) {
      const batch = rawKeys.slice(offset, offset + 400);
      if (batch.length) this.db.query(`DELETE FROM workspace_projects WHERE project IN (${batch.map(() => "?").join(", ")})`).run(...batch);
    }
  }

  insertWorkspaceProject(row: StoredWorkspaceProject): void {
    this.db.query("INSERT INTO workspace_projects(project, workspace_id, added_at, added_by) VALUES (?, ?, ?, ?)")
      .run(row.project, row.workspaceId, row.addedAt, row.addedBy);
  }

  /* ---- message authors -------------------------------------------------- */

  recordMessageAuthor(row: MessageAuthorRow): void {
    /* A retried send reuses its client message id; the first author stands. */
    this.db.query(`INSERT OR IGNORE INTO message_authors(client_message_id, conversation_id, member_id, at, text_digest)
      VALUES (?, ?, ?, ?, ?)`).run(row.clientMessageId, row.conversationId, row.memberId, row.at, row.textDigest);
  }

  messageAuthors(clientMessageIds: readonly string[]): Map<string, { memberId: string; conversationId: string | null }> {
    const result = new Map<string, { memberId: string; conversationId: string | null }>();
    for (let offset = 0; offset < clientMessageIds.length; offset += 400) {
      const batch = clientMessageIds.slice(offset, offset + 400);
      if (!batch.length) continue;
      const rows = this.db.query<{ client_message_id: string; member_id: string; conversation_id: string | null }, string[]>(
        `SELECT client_message_id, member_id, conversation_id FROM message_authors WHERE client_message_id IN (${batch.map(() => "?").join(", ")})`,
      ).all(...batch);
      for (const row of rows) result.set(row.client_message_id, { memberId: row.member_id, conversationId: str(row.conversation_id) });
    }
    return result;
  }

  messageAuthorsForConversation(conversationId: string): MessageAuthorRow[] {
    return this.db.query<Row, [string]>(
      "SELECT * FROM message_authors WHERE conversation_id = ? ORDER BY at",
    ).all(conversationId).map((row) => ({
      clientMessageId: String(row.client_message_id),
      conversationId: str(row.conversation_id),
      memberId: String(row.member_id),
      at: String(row.at),
      textDigest: str(row.text_digest),
    }));
  }

  latestConversationMember(conversationId: string): string | null {
    const admitted = this.db.query<{ member_id: string }, [string]>("SELECT member_id FROM conversation_member_authority WHERE conversation_id = ?").get(conversationId);
    if (admitted) return admitted.member_id;
    return this.db.query<{ member_id: string }, [string]>("SELECT member_id FROM message_authors WHERE conversation_id = ? ORDER BY at DESC, rowid DESC LIMIT 1")
      .get(conversationId)?.member_id ?? null;
  }

  /** Authorization is independent of the browser's optional, reusable feed id. */
  admitConversationMember(conversationId: string, memberId: string): void {
    this.transaction(() => this.writeConversationMember(conversationId, memberId));
  }

  private writeConversationMember(conversationId: string, memberId: string): void {
    this.db.query(`INSERT INTO conversation_member_authority(conversation_id, member_id) VALUES (?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET member_id = excluded.member_id`).run(conversationId, memberId);
    if (!this.activeOwner(memberId)) this.writeTurnInput(conversationId, memberId, true);
  }

  private activeOwner(memberId: string): boolean {
    const member = this.member(memberId);
    return member?.role === "owner" && member.status === "active";
  }

  private writeTurnInput(conversationId: string, memberId: string, teammate: boolean): void {
    this.db.query(`INSERT INTO conversation_turn_input(conversation_id, member_id, teammate) VALUES (?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET member_id = excluded.member_id, teammate = excluded.teammate`)
      .run(conversationId, memberId, teammate ? 1 : 0);
  }

  /** The teammate whose input the conversation's newest turn may carry, whoever
   * has written since. A conversation with no record yet answers with any
   * teammate who ever wrote in it. */
  turnTeammate(conversationId: string): string | null {
    const row = this.db.query<{ member_id: string; teammate: number }, [string]>(
      "SELECT member_id, teammate FROM conversation_turn_input WHERE conversation_id = ?").get(conversationId);
    if (row) return row.teammate && !this.activeOwner(row.member_id) ? row.member_id : null;
    const latest = this.latestConversationMember(conversationId);
    if (latest && !this.activeOwner(latest)) return latest;
    return this.db.query<{ member_id: string }, [string]>(`SELECT a.member_id FROM message_authors a LEFT JOIN members m ON m.id = a.member_id
      WHERE a.conversation_id = ? AND (m.id IS NULL OR m.role <> 'owner' OR m.status <> 'active') ORDER BY a.at DESC LIMIT 1`)
      .get(conversationId)?.member_id ?? null;
  }

  /** Recorded as an input is written to the engine: a teammate's joins the
   * turn; any other one clears the record when it opens a turn of its own. */
  recordTurnInput(conversationId: string, teammate: boolean): void {
    const current = this.turnTeammate(conversationId);
    if (teammate === (current !== null)) return;
    const known = this.db.query<{ member_id: string }, [string]>("SELECT member_id FROM conversation_turn_input WHERE conversation_id = ?")
      .get(conversationId)?.member_id;
    this.writeTurnInput(conversationId, current ?? known ?? UNREADABLE_SENDER, teammate);
  }

  /** Whether the turn a cut ended carried a teammate's input. The first ask for
   * a cut makes that teammate the latest author again and keeps the answer
   * under the cut's id, so asking again never overrides a later message. */
  carryCutTurn(conversationId: string, cutId: string | null): boolean {
    return this.transaction(() => {
      const kept = this.db.query<{ cut_id: string | null; cut_teammate: number }, [string]>(
        "SELECT cut_id, cut_teammate FROM conversation_turn_input WHERE conversation_id = ?").get(conversationId);
      if (cutId && kept?.cut_id === cutId) return Boolean(kept.cut_teammate);
      const memberId = this.turnTeammate(conversationId);
      if (memberId) this.writeConversationMember(conversationId, memberId);
      if (cutId) this.db.query(`INSERT INTO conversation_turn_input(conversation_id, member_id, teammate, cut_id, cut_teammate) VALUES (?, ?, 0, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET cut_id = excluded.cut_id, cut_teammate = excluded.cut_teammate`)
        .run(conversationId, UNREADABLE_SENDER, cutId, memberId ? 1 : 0);
      return memberId !== null;
    });
  }

  /** Activity's launch-chain fallback needs one author, without decoding messages. */
  majorityMessageAuthor(conversationId: string): string | null {
    return this.db.query<{ member_id: string }, [string]>(`SELECT member_id FROM message_authors
      WHERE conversation_id = ? GROUP BY member_id ORDER BY COUNT(*) DESC, member_id LIMIT 1`).get(conversationId)?.member_id ?? null;
  }
}

/* ---- the process's handle ------------------------------------------------- */

const host = globalThis as typeof globalThis & { __llvTeamStore?: { filename: string; store: TeamStore } };

export function teamStoreFile(): string {
  return statePath("team", "team.sqlite");
}

/** The store if this install has one, else null — solo mode. Never creates
    the file. */
export function existingTeamStore(): TeamStore | null {
  const filename = teamStoreFile();
  const cached = host.__llvTeamStore;
  if (cached && cached.filename === filename) {
    if (fs.existsSync(filename)) return cached.store;
    cached.store.close();
    delete host.__llvTeamStore;
    return null;
  }
  if (!fs.existsSync(filename)) return null;
  const store = new TeamStore(filename);
  host.__llvTeamStore = { filename, store };
  return store;
}

/** The store, created on first use. Only a write that sets up a team calls it. */
export function teamStore(): TeamStore {
  const existing = existingTeamStore();
  if (existing) return existing;
  const filename = teamStoreFile();
  const store = new TeamStore(filename);
  host.__llvTeamStore = { filename, store };
  return store;
}

/** Tests only: forget the cached handle so a new state directory is read. */
export function resetTeamStoreForTests(): void {
  host.__llvTeamStore?.store.close();
  delete host.__llvTeamStore;
}
