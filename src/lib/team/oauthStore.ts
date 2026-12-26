/*
 * The observer endpoint's OAuth records (docs/design/observer-mcp-oauth.md),
 * kept in the team store beside the member sessions they hang from.
 *
 * Nothing secret is stored: an authorization code, an access token and a
 * refresh token are each kept as the sha256 of the value handed out once.
 * Times are epoch milliseconds. No index is declared: every lookup is by
 * primary key, and the per-grant scans read a table that holds a few rows per
 * connected application (`pruneOAuth` drops what expired).
 */

type Db = import("bun:sqlite").Database;

export const OAUTH_TABLES = `
  CREATE TABLE IF NOT EXISTS oauth_clients (
    client_id TEXT PRIMARY KEY,
    kind TEXT NOT NULL CHECK(kind IN ('dcr', 'cimd')),
    client_name TEXT NOT NULL,
    redirect_uris_json TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL
  );
  CREATE TABLE IF NOT EXISTS oauth_codes (
    code_hash TEXT PRIMARY KEY,
    client_id TEXT NOT NULL,
    member_id TEXT NOT NULL,
    redirect_uri TEXT NOT NULL,
    code_challenge TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    consumed_at INTEGER,
    grant_id TEXT
  );
  CREATE TABLE IF NOT EXISTS oauth_grants (
    id TEXT PRIMARY KEY,
    member_id TEXT NOT NULL,
    client_id TEXT NOT NULL,
    client_name TEXT NOT NULL,
    client_kind TEXT NOT NULL,
    scope TEXT NOT NULL,
    resource TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    last_used_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    revoked_at INTEGER,
    revoked_reason TEXT
  );
  CREATE TABLE IF NOT EXISTS oauth_tokens (
    token_hash TEXT PRIMARY KEY,
    grant_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN ('access', 'refresh')),
    created_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL,
    rotated_at INTEGER,
    revoked_at INTEGER,
    window_start INTEGER NOT NULL DEFAULT 0,
    window_calls INTEGER NOT NULL DEFAULT 0
  );
  CREATE TABLE IF NOT EXISTS oauth_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    grant_id TEXT,
    client_id TEXT,
    member_id TEXT,
    detail TEXT
  );
`;

export type OAuthClientKind = "dcr" | "cimd";

export interface OAuthClient {
  clientId: string;
  kind: OAuthClientKind;
  name: string;
  redirectUris: string[];
  createdAt: number;
  fetchedAt: number;
}

export interface OAuthCode {
  codeHash: string;
  clientId: string;
  memberId: string;
  redirectUri: string;
  codeChallenge: string;
  scope: string;
  resource: string;
  createdAt: number;
  expiresAt: number;
  consumedAt: number | null;
  grantId: string | null;
}

export interface OAuthGrant {
  id: string;
  memberId: string;
  clientId: string;
  clientName: string;
  clientKind: OAuthClientKind;
  scope: string;
  resource: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
  revokedAt: number | null;
  revokedReason: string | null;
}

export interface OAuthToken {
  tokenHash: string;
  grantId: string;
  kind: "access" | "refresh";
  createdAt: number;
  expiresAt: number;
  rotatedAt: number | null;
  revokedAt: number | null;
}

export type OAuthAuditEvent =
  | "client_registered" | "client_fetched" | "code_issued" | "consent_denied" | "token_issued" | "token_refused" | "token_refreshed"
  | "code_reused" | "refresh_reused" | "grant_revoked" | "token_revoked" | "call" | "mutation" | "rate_limited";

export interface OAuthAuditRow {
  id: number;
  at: number;
  event: OAuthAuditEvent;
  grantId: string | null;
  clientId: string | null;
  memberId: string | null;
  detail: Record<string, unknown> | null;
}

type Row = Record<string, string | number | null>;
const num = (value: unknown): number => Number(value ?? 0);
const optionalNum = (value: unknown): number | null => value === null || value === undefined ? null : Number(value);
const optionalStr = (value: unknown): string | null => typeof value === "string" ? value : null;

function clientFrom(row: Row): OAuthClient {
  let redirectUris: string[] = [];
  try {
    const parsed = JSON.parse(String(row.redirect_uris_json)) as unknown;
    if (Array.isArray(parsed)) redirectUris = parsed.filter((uri): uri is string => typeof uri === "string");
  } catch { /* an unreadable list registers no redirect */ }
  return { clientId: String(row.client_id), kind: row.kind === "cimd" ? "cimd" : "dcr", name: String(row.client_name), redirectUris,
    createdAt: num(row.created_at), fetchedAt: num(row.fetched_at) };
}

function codeFrom(row: Row): OAuthCode {
  return { codeHash: String(row.code_hash), clientId: String(row.client_id), memberId: String(row.member_id), redirectUri: String(row.redirect_uri),
    codeChallenge: String(row.code_challenge), scope: String(row.scope), resource: String(row.resource), createdAt: num(row.created_at),
    expiresAt: num(row.expires_at), consumedAt: optionalNum(row.consumed_at), grantId: optionalStr(row.grant_id) };
}

function grantFrom(row: Row): OAuthGrant {
  return { id: String(row.id), memberId: String(row.member_id), clientId: String(row.client_id), clientName: String(row.client_name),
    clientKind: row.client_kind === "cimd" ? "cimd" : "dcr", scope: String(row.scope), resource: String(row.resource),
    createdAt: num(row.created_at), lastUsedAt: num(row.last_used_at), expiresAt: num(row.expires_at),
    revokedAt: optionalNum(row.revoked_at), revokedReason: optionalStr(row.revoked_reason) };
}

function tokenFrom(row: Row): OAuthToken {
  return { tokenHash: String(row.token_hash), grantId: String(row.grant_id), kind: row.kind === "refresh" ? "refresh" : "access",
    createdAt: num(row.created_at), expiresAt: num(row.expires_at), rotatedAt: optionalNum(row.rotated_at), revokedAt: optionalNum(row.revoked_at) };
}

/** Audit rows kept: the newest this many, and none older than the retention. */
export const OAUTH_AUDIT_MAX_ROWS = 20_000;
export const OAUTH_AUDIT_RETENTION_MS = 90 * 24 * 3_600_000;
/** Registered clients that never received a grant are dropped after a day. */
export const OAUTH_UNBOUND_CLIENT_MS = 24 * 3_600_000;
/** At most this many unbound registrations are kept; the oldest go first. */
export const OAUTH_UNBOUND_CLIENT_LIMIT = 200;

export class OAuthRecords {
  constructor(private readonly db: Db, private readonly transaction: <R>(operation: () => R) => R) {}

  /* ---- clients ---------------------------------------------------------- */

  client(clientId: string): OAuthClient | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM oauth_clients WHERE client_id = ?").get(clientId);
    return row ? clientFrom(row) : null;
  }

  saveClient(client: OAuthClient): void {
    this.db.query(`INSERT INTO oauth_clients(client_id, kind, client_name, redirect_uris_json, created_at, fetched_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(client_id) DO UPDATE SET client_name = excluded.client_name, redirect_uris_json = excluded.redirect_uris_json, fetched_at = excluded.fetched_at`)
      .run(client.clientId, client.kind, client.name, JSON.stringify(client.redirectUris), client.createdAt, client.fetchedAt);
  }

  /** Drop registrations nobody finished connecting, oldest first, so an open
      registration endpoint cannot grow the store without bound. */
  pruneUnboundClients(nowMs: number): void {
    const unbound = "NOT EXISTS (SELECT 1 FROM oauth_grants WHERE oauth_grants.client_id = oauth_clients.client_id)";
    this.db.query(`DELETE FROM oauth_clients WHERE ${unbound} AND created_at < ?`).run(nowMs - OAUTH_UNBOUND_CLIENT_MS);
    this.db.query(`DELETE FROM oauth_clients WHERE client_id IN (SELECT client_id FROM oauth_clients WHERE ${unbound}
      ORDER BY created_at DESC, client_id DESC LIMIT -1 OFFSET ?)`).run(OAUTH_UNBOUND_CLIENT_LIMIT);
  }

  /* ---- authorization codes ---------------------------------------------- */

  insertCode(code: OAuthCode): void {
    this.db.query(`INSERT INTO oauth_codes(code_hash, client_id, member_id, redirect_uri, code_challenge, scope, resource, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(code.codeHash, code.clientId, code.memberId, code.redirectUri, code.codeChallenge,
      code.scope, code.resource, code.createdAt, code.expiresAt);
  }

  /**
   * Exchange a code once. The first exchange marks it consumed and records the
   * grant it produced, in the same transaction as the grant and its tokens. A
   * second exchange answers `reused`, and the grant the first one produced is
   * revoked (RFC 9700 §4.5: a replayed code means it leaked).
   */
  exchangeCode(codeHash: string, nowMs: number, issue: (code: OAuthCode) => { grant: OAuthGrant; tokens: OAuthToken[] } | { refused: string }):
    { outcome: "issued"; grant: OAuthGrant } | { outcome: "unknown" } | { outcome: "reused"; code: OAuthCode } | { outcome: "refused"; reason: string; code: OAuthCode } {
    return this.transaction(() => {
      const row = this.db.query<Row, [string]>("SELECT * FROM oauth_codes WHERE code_hash = ?").get(codeHash);
      if (!row) return { outcome: "unknown" as const };
      const code = codeFrom(row);
      if (code.consumedAt !== null) {
        if (code.grantId) this.revokeGrantInTransaction(code.grantId, nowMs, "code_reused");
        return { outcome: "reused" as const, code };
      }
      const result = issue(code);
      if ("refused" in result) {
        // A refused exchange spends the code too: a guessed verifier gets one try.
        this.db.query("UPDATE oauth_codes SET consumed_at = ? WHERE code_hash = ?").run(nowMs, codeHash);
        return { outcome: "refused" as const, reason: result.refused, code };
      }
      this.insertGrantInTransaction(result.grant, result.tokens);
      this.db.query("UPDATE oauth_codes SET consumed_at = ?, grant_id = ? WHERE code_hash = ?").run(nowMs, result.grant.id, codeHash);
      return { outcome: "issued" as const, grant: result.grant };
    });
  }

  /* ---- grants and tokens ------------------------------------------------ */

  private insertGrantInTransaction(grant: OAuthGrant, tokens: OAuthToken[]): void {
    /* One connection per person and application: connecting again replaces
       the earlier grant, whose tokens the application no longer holds. */
    for (const prior of this.db.query<{ id: string }, [string, string]>(
      "SELECT id FROM oauth_grants WHERE member_id = ? AND client_id = ? AND revoked_at IS NULL").all(grant.memberId, grant.clientId)) {
      this.revokeGrantInTransaction(prior.id, grant.createdAt, "replaced");
    }
    this.db.query(`INSERT INTO oauth_grants(id, member_id, client_id, client_name, client_kind, scope, resource, created_at, last_used_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(grant.id, grant.memberId, grant.clientId, grant.clientName, grant.clientKind,
      grant.scope, grant.resource, grant.createdAt, grant.lastUsedAt, grant.expiresAt);
    for (const token of tokens) this.insertTokenInTransaction(token);
  }

  private insertTokenInTransaction(token: OAuthToken): void {
    this.db.query("INSERT INTO oauth_tokens(token_hash, grant_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)")
      .run(token.tokenHash, token.grantId, token.kind, token.createdAt, token.expiresAt);
  }

  grant(id: string): OAuthGrant | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM oauth_grants WHERE id = ?").get(id);
    return row ? grantFrom(row) : null;
  }

  token(tokenHash: string): OAuthToken | null {
    const row = this.db.query<Row, [string]>("SELECT * FROM oauth_tokens WHERE token_hash = ?").get(tokenHash);
    return row ? tokenFrom(row) : null;
  }

  /**
   * Rotate a refresh token: the presented one is spent and the new pair is
   * stored, atomically. A refresh token that was already spent is a replay:
   * the whole grant is revoked and the answer is `reused`.
   */
  rotateRefresh(tokenHash: string, nowMs: number, issue: (token: OAuthToken, grant: OAuthGrant) => { tokens: OAuthToken[]; scope: string } | { refused: string }):
    { outcome: "rotated"; grant: OAuthGrant } | { outcome: "unknown" } | { outcome: "reused"; grant: OAuthGrant | null } | { outcome: "refused"; reason: string; grant: OAuthGrant | null } {
    return this.transaction(() => {
      const row = this.db.query<Row, [string]>("SELECT * FROM oauth_tokens WHERE token_hash = ? AND kind = 'refresh'").get(tokenHash);
      if (!row) return { outcome: "unknown" as const };
      const token = tokenFrom(row);
      const grant = this.grant(token.grantId);
      if (token.rotatedAt !== null) {
        this.revokeGrantInTransaction(token.grantId, nowMs, "refresh_reused");
        return { outcome: "reused" as const, grant };
      }
      if (!grant) return { outcome: "refused" as const, reason: "grant_missing", grant: null };
      const issued = issue(token, grant);
      if ("refused" in issued) return { outcome: "refused" as const, reason: issued.refused, grant };
      this.db.query("UPDATE oauth_tokens SET rotated_at = ? WHERE token_hash = ?").run(nowMs, tokenHash);
      for (const next of issued.tokens) this.insertTokenInTransaction(next);
      // The grant owns scope for every bearer, including older access tokens.
      this.db.query("UPDATE oauth_grants SET last_used_at = ?, scope = ? WHERE id = ?").run(nowMs, issued.scope, grant.id);
      return { outcome: "rotated" as const, grant: { ...grant, scope: issued.scope } };
    });
  }

  private revokeGrantInTransaction(id: string, nowMs: number, reason: string): void {
    this.db.query("UPDATE oauth_grants SET revoked_at = ?, revoked_reason = ? WHERE id = ? AND revoked_at IS NULL").run(nowMs, reason, id);
    this.db.query("UPDATE oauth_tokens SET revoked_at = ? WHERE grant_id = ? AND revoked_at IS NULL").run(nowMs, id);
  }

  /** Revoke a grant and every token it holds. Answers whether it was live. */
  revokeGrant(id: string, nowMs: number, reason: string): boolean {
    return this.transaction(() => {
      const live = this.db.query("SELECT 1 FROM oauth_grants WHERE id = ? AND revoked_at IS NULL").get(id);
      this.revokeGrantInTransaction(id, nowMs, reason);
      return Boolean(live);
    });
  }

  revokeToken(tokenHash: string, nowMs: number): void {
    this.db.query("UPDATE oauth_tokens SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL").run(nowMs, tokenHash);
  }

  /** Live grants of one member, or of everyone for `null`, newest first. */
  grantsFor(memberId: string | null, nowMs: number): OAuthGrant[] {
    const rows = memberId === null
      ? this.db.query<Row, [number]>("SELECT * FROM oauth_grants WHERE revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id").all(nowMs)
      : this.db.query<Row, [string, number]>("SELECT * FROM oauth_grants WHERE member_id = ? AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC, id").all(memberId, nowMs);
    return rows.map(grantFrom);
  }

  /** Whether a grant still holds a refresh token that can be spent. */
  grantRefreshable(id: string, nowMs: number): boolean {
    return Boolean(this.db.query("SELECT 1 FROM oauth_tokens WHERE grant_id = ? AND kind = 'refresh' AND rotated_at IS NULL AND revoked_at IS NULL AND expires_at > ? LIMIT 1").get(id, nowMs));
  }

  /**
   * Count one call against an access token's one-minute window and answer the
   * count, including this call. Stored, so a restart or a second Viewer
   * process shares the same budget.
   */
  countCall(tokenHash: string, nowMs: number, windowMs = 60_000, weight = 1): number {
    const row = this.db.query<{ window_calls: number }, [number, number, number, number, number, string]>(`UPDATE oauth_tokens SET
      window_calls = CASE WHEN window_start <= ? THEN ? ELSE window_calls + ? END,
      window_start = CASE WHEN window_start <= ? THEN ? ELSE window_start END
      WHERE token_hash = ? RETURNING window_calls`).get(nowMs - windowMs, weight, weight, nowMs - windowMs, nowMs, tokenHash);
    return row ? Number(row.window_calls) : Number.POSITIVE_INFINITY;
  }

  touchGrant(id: string, nowMs: number, everyMs = 60_000): void {
    this.db.query("UPDATE oauth_grants SET last_used_at = ? WHERE id = ? AND last_used_at <= ?").run(nowMs, id, nowMs - everyMs);
  }

  /* ---- audit ------------------------------------------------------------ */

  audit(event: OAuthAuditEvent, nowMs: number, fields: { grantId?: string | null; clientId?: string | null; memberId?: string | null; detail?: Record<string, unknown> } = {}): void {
    const inserted = this.db.query<{ id: number }, [number, string, string | null, string | null, string | null, string | null]>(
      "INSERT INTO oauth_audit(at, event, grant_id, client_id, member_id, detail) VALUES (?, ?, ?, ?, ?, ?) RETURNING id")
      .get(nowMs, event, fields.grantId ?? null, fields.clientId ?? null, fields.memberId ?? null, fields.detail ? JSON.stringify(fields.detail) : null);
    if (inserted && inserted.id % 500 === 0) this.pruneAudit(nowMs);
  }

  auditRows(limit = 100): OAuthAuditRow[] {
    return this.db.query<Row, [number]>("SELECT * FROM oauth_audit ORDER BY id DESC LIMIT ?").all(limit).map((row) => {
      let detail: Record<string, unknown> | null = null;
      try { detail = row.detail ? JSON.parse(String(row.detail)) as Record<string, unknown> : null; } catch { detail = null; }
      return { id: num(row.id), at: num(row.at), event: String(row.event) as OAuthAuditEvent, grantId: optionalStr(row.grant_id),
        clientId: optionalStr(row.client_id), memberId: optionalStr(row.member_id), detail };
    });
  }

  pruneAudit(nowMs: number): void {
    this.db.query("DELETE FROM oauth_audit WHERE at < ?").run(nowMs - OAUTH_AUDIT_RETENTION_MS);
    this.db.query("DELETE FROM oauth_audit WHERE id <= (SELECT id FROM oauth_audit ORDER BY id DESC LIMIT 1 OFFSET ?)").run(OAUTH_AUDIT_MAX_ROWS);
  }

  /** Forget codes and tokens a day after they could last be used. */
  pruneExpired(nowMs: number): void {
    const day = 24 * 3_600_000;
    this.db.query("DELETE FROM oauth_codes WHERE expires_at < ?").run(nowMs - day);
    this.db.query("DELETE FROM oauth_tokens WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)").run(nowMs - day, nowMs - day);
  }
}
