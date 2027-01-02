import { declaredIndexes } from "@/lib/state/declaredIndexes";
import path from "node:path";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import fs from "node:fs";
import type { Database } from "bun:sqlite";
import { openCurrentDatabase } from "@/lib/state/currentDatabase";
import { stateLockAttempt, waitForStateLock } from "@/lib/state/lockWait";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import type { TelegramPublishReceipt } from "@/lib/externalRelay/publish";
import { agentsMayPost } from "./postingRule";

export interface PublicationTarget { relayId: string; apiBase: string; targetId: string; ownerId: string }
export interface OutboundMessage extends TelegramPublishReceipt {
  origin: "agent" | "operator" | "system" | "review" | "poll";
  conversationId: string | null;
  replyToMessageId: number | null;
  sendKey: string;
  target: PublicationTarget | null;
}
export interface OutboundRow { key: string; message: OutboundMessage; attempts: number; reserved?: true }
export const outboundKey = (m: TelegramPublishReceipt) => JSON.stringify([m.botId, m.chatId, m.messageId]);
export const samePublicationTarget = (a: PublicationTarget | null, b: PublicationTarget | null) =>
  !!a && !!b && a.relayId === b.relayId && a.apiBase === b.apiBase && a.targetId === b.targetId && a.ownerId === b.ownerId;

const outboundIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS relay_owner_contexts_retention ON relay_owner_contexts(at, key)`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_handoff_link_due ON relay_outbound_handoffs(link, due, key)`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_unrouted_due ON relay_outbound(due, key) WHERE state = 'unrouted'`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_expiry ON relay_outbound(date, key) WHERE state IN ('pending', 'unrouted', 'forwarding')`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_expiry_forwarding ON relay_outbound(date, key) WHERE state IN ('unrouted', 'forwarding')`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_retention ON relay_outbound(date, key) WHERE state <> 'pending'`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_retention_eligible ON relay_outbound(date, key) WHERE state NOT IN ('pending', 'forwarding')`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_due ON relay_outbound(due, key) WHERE state = 'pending'`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_questions ON relay_outbound(bot_id, chat_id, topic_id, date DESC, message_id DESC) WHERE is_question = 1`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_group ON relay_outbound(bot_id, chat_id, topic_id, send_key, date DESC, message_id DESC)`,
  `CREATE INDEX IF NOT EXISTS relay_outbound_scope ON relay_outbound(bot_id, chat_id, topic_id, date DESC, message_id DESC)`,
]);

/** Short connections, zero SQLite waits, and one async admission deadline.
 * This journal shares the bot database, so the confirmed receipt and the
 * publication obligation commit together. It never calls Telegram. */
export function outboundState<T>(filename: string, write: boolean, work: (db: Database) => T): Promise<T> {
  return withViewerOperation("telegram.outbound-state", () => waitForStateLock("telegram.outbound-state", () =>
    outboundAttempt(filename, write, work), { waitMs: 5000 }));
}
function outboundAttempt<T>(filename: string, write: boolean, work: (db: Database) => T): T {
  return stateLockAttempt("telegram.outbound-state", () => {
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("Telegram outbound custody requires the Bun runtime");
    const db = openCurrentDatabase(filename, () => observeSqlite(new sqlite.Database(filename, { readonly: !write, strict: true }), "telegram-outbound"));
    try {
      db.exec("PRAGMA busy_timeout = 0");
      if (write) {
        outboundIndexes.assertRepairAuthority(db, path.dirname(filename));
        db.exec("BEGIN IMMEDIATE");
        db.exec(`CREATE TABLE IF NOT EXISTS relay_outbound (
          key TEXT PRIMARY KEY, bot_id TEXT NOT NULL, chat_id TEXT NOT NULL, topic_id INTEGER,
          date INTEGER NOT NULL, message_id INTEGER NOT NULL, value_json TEXT NOT NULL,
          is_question INTEGER NOT NULL, send_key TEXT NOT NULL,
          state TEXT NOT NULL, due INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0)`);
        db.exec("CREATE TABLE IF NOT EXISTS relay_owner_turns (scope TEXT PRIMARY KEY, request_id TEXT NOT NULL, at INTEGER NOT NULL, previous_at INTEGER NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS relay_owner_contexts (key TEXT PRIMARY KEY, at INTEGER NOT NULL, previous_at INTEGER NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS relay_publication_results (key TEXT PRIMARY KEY, reason TEXT NOT NULL)");
        db.exec("CREATE TABLE IF NOT EXISTS relay_outbound_handoffs (key TEXT PRIMARY KEY, link TEXT NOT NULL, destination TEXT NOT NULL, due INTEGER NOT NULL DEFAULT 0)");
        const handoffColumns = db.query<{ name: string }, []>("PRAGMA table_info(relay_outbound_handoffs)").all();
        if (!handoffColumns.some(column => column.name === "due")) {
          db.exec("ALTER TABLE relay_outbound_handoffs ADD COLUMN due INTEGER NOT NULL DEFAULT 0");
          db.exec("UPDATE relay_outbound_handoffs SET due=COALESCE((SELECT due FROM relay_outbound WHERE relay_outbound.key=relay_outbound_handoffs.key), 0)");
          db.exec("DELETE FROM relay_outbound_handoffs WHERE key IN (SELECT key FROM relay_outbound WHERE state<>'forwarding')");
        }
        db.exec("DROP INDEX IF EXISTS relay_outbound_handoff_due");
        db.exec("CREATE TABLE IF NOT EXISTS relay_publication_cooldowns (key TEXT PRIMARY KEY, until_ms INTEGER NOT NULL)");
      }
      if (write) outboundIndexes.install(db, path.dirname(filename));
      const result = work(db);
      if (write) db.exec("COMMIT");
      return result;
    } catch (error) {
      if (db.inTransaction) db.exec("ROLLBACK");
      throw error;
    } finally { db.close(); }
    });
}
function pruneOutbound(db: Database, before: number): void {
  const old = db.query<{ key: string }, [number]>("SELECT key FROM relay_outbound WHERE state NOT IN ('pending', 'forwarding') AND date < ? ORDER BY date, key LIMIT 64").all(before);
  for (const row of old) {
    db.query("DELETE FROM relay_outbound_handoffs WHERE key=?").run(row.key);
    db.query("DELETE FROM relay_publication_results WHERE key=?").run(row.key);
    db.query("DELETE FROM relay_outbound WHERE key=?").run(row.key);
  }
}
const exists = (db: Database) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relay_outbound'").get();

export const isOutboundQuestion = (message: Pick<OutboundMessage, "origin" | "text">) => ["agent", "review", "poll"].includes(message.origin)
  && (/\?/.test(message.text) || /(?:^|\n)\s*\d+[a-z]?[).]\s+\S/u.test(message.text));

type OutboundSubject = Pick<OutboundMessage, "origin" | "sendKey" | "target">;

/** Exact receipt lookup for server-side publication joins. The message text
 * stays in the outbound journal. A reference from the relay proves publication
 * even while the bot worker is still settling its pending row. */
export function outboundSubject(filename: string, botId: string, chatId: string, messageId: number,
  topicId: number | null, before: number): Promise<OutboundSubject | null> {
  if (!fs.existsSync(filename)) return Promise.resolve(null);
  return outboundState(filename, false, db => {
    if (!exists(db)) return null;
    const row = db.query<{ origin: OutboundSubject["origin"]; sendKey: string; target: string | null },
      [string, number | null, number, number]>(`SELECT json_extract(value_json, '$.origin') AS origin,
        send_key AS sendKey, json_extract(value_json, '$.target') AS target FROM relay_outbound
        WHERE key=? AND topic_id IS ? AND date<=? AND date>=? AND state IN ('pending', 'published')`)
      .get(JSON.stringify([botId, chatId, messageId]), topicId, before, before - 30 * 86400);
    return row ? { ...row, target: row.target === null ? null : parseSqliteJson(row.target, db) as PublicationTarget } : null;
  });
}

export async function recordOutbound(filename: string, message: OutboundMessage): Promise<void> {
  await outboundState(filename, true, db => {
    expireForwardingOutbound(db, message.date * 1000);
    const key = outboundKey(message);
    const old = db.query<{ value_json: string }, [string]>("SELECT value_json FROM relay_outbound WHERE key=?").get(key);
    if (old && old.value_json !== JSON.stringify(message)) throw new Error("Telegram outbound receipt conflict");
    db.query(`INSERT OR IGNORE INTO relay_outbound
      (key, bot_id, chat_id, topic_id, date, message_id, value_json, state, is_question, send_key) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(key, message.botId, message.chatId, message.topicId, message.date, message.messageId,
        JSON.stringify(message), message.botId.startsWith("clone:") ? "published" : message.target ? "pending" : "unrouted", isOutboundQuestion(message) ? 1 : 0, message.sendKey);
    pruneOutbound(db, message.date - 30 * 86400);
    if (message.origin === "operator" || message.origin === "system") return;
    db.query(`INSERT OR REPLACE INTO messages
      (chat_id, message_id, direction, date, kind, text, reply_to_message_id, topic_id, sent_by_conversation_id, sent_by_unidentified)
      VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?)`)
      .run(message.chatId, message.messageId, message.date, message.origin === "poll" ? "poll" : "text", message.text,
        message.replyToMessageId, message.topicId, message.conversationId, message.conversationId ? 0 : 1);
  });
}

/** Only a pre-transport failure may release a pending send with no receipts.
 * Use the journal's zero-wait connection and async admission for this write. */
export async function releaseUnsentClaim(filename: string, callerKey: string, clientRequestId: string): Promise<void> {
  await outboundState(filename, true, db => {
    db.query("UPDATE sends SET state='failed', error_code='publication_unavailable' WHERE caller_key=? AND client_request_id=? AND state='pending' AND message_ids='[]'")
      .run(callerKey, clientRequestId);
  });
}

export async function pendingOutbound(filename: string, now: number): Promise<OutboundRow[]> {
  if (!fs.existsSync(filename)) return [];
  return outboundState(filename, false, db => exists(db) ? db.query<{ key: string; value_json: string; attempts: number }, [number]>(
    "SELECT key, value_json, attempts FROM relay_outbound WHERE state='pending' AND due<=? ORDER BY due, key LIMIT 16")
    .all(now).map(r => ({ key: r.key, message: parseSqliteJson(r.value_json, db), attempts: r.attempts })) : []);
}
export async function settleOutbound(filename: string, row: OutboundRow, published: boolean, now: number, delayMs?: number, terminalReason?: string, reason = "retry"): Promise<void> {
  await outboundState(filename, true, db => {
    pruneOutbound(db, Math.floor(now / 1000) - 30 * 86400);
    db.query("UPDATE relay_outbound SET state=?, due=?, attempts=attempts+? WHERE key=? AND state='pending' AND attempts=?")
      .run(published ? "published" : terminalReason ? "terminal" : "pending",
        now + (delayMs ?? Math.min(300000, 1000 * 2 ** Math.min(Math.max(0, row.attempts - (row.reserved ? 1 : 0)), 9))),
        row.reserved ? 0 : 1, row.key, row.attempts);
    if (db.query<{ n: number }, []>("SELECT changes() AS n").get()?.n)
      db.query("INSERT INTO relay_publication_results VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET reason=excluded.reason")
        .run(row.key, published ? "published" : terminalReason ?? reason);
  });
}

/** Reserve before HTTP, so a process death cannot reset the attempt budget. */
export async function reserveOutboundAttempt(filename: string, row: OutboundRow, now: number): Promise<OutboundRow | null> {
  return outboundState(filename, true, db => {
    const result = db.query("UPDATE relay_outbound SET attempts=attempts+1, due=? WHERE key=? AND state='pending' AND attempts=?")
      .run(now + Math.min(300000, 1000 * 2 ** Math.min(row.attempts, 9)), row.key, row.attempts);
    return result.changes ? { ...row, attempts: row.attempts + 1, reserved: true } : null;
  });
}

/** Indexed, finite housekeeping, including rows that never found a route. */
function expireOutboundStates(db: Database, now: number, includePending: boolean): void {
  const states = includePending ? "('pending', 'unrouted', 'forwarding')" : "('unrouted', 'forwarding')";
  const expired = db.query<{ key: string }, [number]>(`SELECT key FROM relay_outbound
    WHERE state IN ${states} AND date<=? ORDER BY date, key LIMIT 16`)
    .all(Math.floor(now / 1000) - 86400);
  for (const row of expired) {
    db.query("DELETE FROM relay_outbound_handoffs WHERE key=?").run(row.key);
    db.query("UPDATE relay_outbound SET state='terminal' WHERE key=?").run(row.key);
    db.query("INSERT INTO relay_publication_results VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET reason=excluded.reason").run(row.key, "expired");
  }
}
export function expireOutbound(db: Database, now: number): void { expireOutboundStates(db, now, true); }
export function expireForwardingOutbound(db: Database, now: number): void { expireOutboundStates(db, now, false); }

/** Only a confirmed publication reference may supply the scope. An exact
 * parent reserves its send group. At most 32 receipts and 64 KiB of text
 * leave this read, regardless of retained history. */
export async function scopedOutbound(filename: string, botId: string, chatId: string, topicId: number | null,
  before: number, messageId?: number): Promise<OutboundMessage[]> {
  if (!fs.existsSync(filename)) return [];
  return outboundState(filename, false, db => {
    if (!exists(db)) return [];
    const value = "CASE WHEN length(CAST(value_json AS BLOB)) <= 131072 THEN value_json ELSE NULL END AS value_json";
    const rows = messageId === undefined
      ? db.query<{ value_json: string | null; send_key: string }, [string, string, number | null, number, number]>(`SELECT ${value}, send_key FROM relay_outbound
        WHERE bot_id=? AND chat_id=? AND topic_id IS ? AND date<=? AND date>=?
        ORDER BY date DESC, message_id DESC LIMIT 32`).all(botId, chatId, topicId, before, before - 30 * 86400)
      : db.query<{ value_json: string | null; send_key: string }, [string, number | null, number, number]>(`SELECT ${value}, send_key FROM relay_outbound
        WHERE key=? AND topic_id IS ? AND date<=? AND date>=?`).all(JSON.stringify([botId, chatId, messageId]), topicId, before, before - 30 * 86400);
    // Reserve the latest question's send group before filling the rest from
    // recent history. Report traffic cannot evict its numbered options.
    const questions = messageId === undefined ? db.query<{ send_key: string }, [string, string, number | null, number, number]>(`SELECT send_key FROM relay_outbound
      WHERE bot_id=? AND chat_id=? AND topic_id IS ? AND is_question=1 AND date<=? AND date>=?
      ORDER BY date DESC, message_id DESC LIMIT 32`).all(botId, chatId, topicId, before, before - 30 * 86400) : rows;
    const groups = [...new Set(questions.map(row => row.send_key))].slice(0, 2).map(sendKey =>
      db.query<{ value_json: string | null }, [string, string, number | null, string, number, number]>(`SELECT ${value} FROM relay_outbound
        WHERE bot_id=? AND chat_id=? AND topic_id IS ? AND send_key=? AND date<=? AND date>=?
        ORDER BY date DESC, message_id DESC LIMIT 32`).all(botId, chatId, topicId, sendKey, before, before - 30 * 86400));
    // One receipt from each group preserves ambiguity if their combined text
    // cannot fit; remaining rows favour the newest complete question.
    const group = [...groups.flatMap(rows => rows.slice(0, 1)), ...groups.flatMap(rows => rows.slice(1))];
    let bytes = 0;
    const seen = new Set<number>();
    const result: OutboundMessage[] = [];
    for (const row of messageId === undefined ? [...group, ...rows] : [...rows, ...group]) {
      if (row.value_json === null) continue;
      const message = parseSqliteJson(row.value_json, db) as OutboundMessage;
      if (seen.has(message.messageId)) continue;
      seen.add(message.messageId);
      const size = Buffer.byteLength(message.text);
      if (bytes + size > 65536) continue;
      bytes += size;
      result.push(message);
      if (result.length === 32) break;
    }
    return result.sort((a, b) => a.date - b.date || a.messageId - b.messageId);
  });
}

const targetKey = (m: OutboundMessage) => JSON.stringify(m.target);
export async function publicationCooldown(filename: string, message: OutboundMessage): Promise<number> {
  return outboundState(filename, false, db => db.query<{ until_ms: number }, [string, string]>(
    "SELECT max(until_ms) AS until_ms FROM relay_publication_cooldowns WHERE key IN (?, ?)")
    .get(targetKey(message), `${targetKey(message)}:${message.chatId}`)?.until_ms ?? 0);
}
export async function holdPublications(filename: string, message: OutboundMessage, until: number, chatOnly = false): Promise<void> {
  await outboundState(filename, true, db => {
    const key = targetKey(message) + (chatOnly ? `:${message.chatId}` : "");
    db.query("INSERT INTO relay_publication_cooldowns VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET until_ms=max(until_ms, excluded.until_ms)").run(key, until);
  });
}

/** Replays of one owner request use the same cutoff. An older request cannot
 * reopen questions already followed by a newer owner's turn. */
export async function ownerQuestionCutoff(filename: string, scope: string, requestId: string, at: number): Promise<number> {
  return outboundState(filename, true, db => {
    const key = JSON.stringify([scope, requestId]);
    const saved = db.query<{ previous_at: number }, [string]>("SELECT previous_at FROM relay_owner_contexts WHERE key=?").get(key);
    if (saved) return saved.previous_at;
    const old = db.query<{ request_id: string; at: number; previous_at: number }, [string]>("SELECT * FROM relay_owner_turns WHERE scope=?").get(scope);
    const cutoff = old?.request_id === requestId ? old.previous_at : old?.at ?? 0;
    db.query("INSERT INTO relay_owner_contexts VALUES (?, ?, ?)").run(key, at, cutoff);
    db.query("DELETE FROM relay_owner_contexts WHERE key IN (SELECT key FROM relay_owner_contexts WHERE at < ? ORDER BY at, key LIMIT 64)").run(at - 30 * 86400);
    if (!old || at > old.at) db.query("INSERT INTO relay_owner_turns VALUES (?, ?, ?, ?) ON CONFLICT(scope) DO UPDATE SET request_id=excluded.request_id, at=excluded.at, previous_at=excluded.previous_at")
      .run(scope, requestId, at, cutoff);
    return cutoff;
  });
}

/** Final emission guard: a zero-wait read may refuse, never sleep on the
 * Viewer loop. The durable worker retries that refusal asynchronously. */
export function outboundPostingAllowed(filename: string, message: OutboundMessage): boolean {
  return outboundAttempt(filename, false, db => {
    const row = db.query<{ type: string; alias: string | null; post_allowed: number; bot_status: string | null }, [string]>(
      "SELECT type, alias, post_allowed, bot_status FROM chats WHERE chat_id=?").get(message.chatId);
    if (!row) return false;
    if (row.type === "private" && message.chatId === message.target?.ownerId) return true;
    return agentsMayPost(row) && (row.type === "private"
      || (row.bot_status !== "left" && row.bot_status !== "kicked"));
  });
}
