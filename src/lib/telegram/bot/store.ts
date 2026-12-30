import { declaredIndexes } from "@/lib/state/declaredIndexes";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import fs from "node:fs";
import path from "node:path";
import { outboundState } from "./outbound";
import { agentsMayPost } from "./postingRule";

import { openCurrentDatabase } from "@/lib/state/currentDatabase";

import {
  suggestChatAlias,
  validChatAlias,
  type TelegramBotAttribution,
  type TelegramBotMemberStatus,
  type TelegramBotMessageView,
  type TelegramBotReceiving,
  type TelegramChatType,
} from "./contracts";

/**
 * The bot's local record (`docs/design/telegram-bot-account.md`, Decisions 3
 * and 4): one SQLite file, `<state>/telegram/bot.sqlite`, 0600.
 *
 * A bot has no history method, so what it received is kept here — bounded per
 * chat to the newest {@link RETAIN_MESSAGES} and nothing older than
 * {@link RETAIN_DAYS} days. Every intake write is idempotent: Telegram's
 * confirmed offset is the only cursor, so a crash between a commit and the
 * next `getUpdates` redelivers a batch that lands on the same rows.
 */

export const RETAIN_MESSAGES = 2000;
export const RETAIN_DAYS = 30;

/* ---- the slice of the Bot API's objects this store reads ---------------- */

export type TgUser = { id: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string };
export type TgChat = { id: number; type: string; title?: string; username?: string; first_name?: string; last_name?: string; is_forum?: boolean };
export type TgMessage = {
  message_id: number;
  date: number;
  edit_date?: number;
  chat: TgChat;
  from?: TgUser;
  sender_chat?: TgChat;
  text?: string;
  caption?: string;
  message_thread_id?: number;
  is_topic_message?: boolean;
  reply_to_message?: { message_id: number };
  migrate_to_chat_id?: number;
  migrate_from_chat_id?: number;
  [field: string]: unknown;
};
export type TgChatMemberUpdated = { chat: TgChat; date: number; new_chat_member: { status: string; user?: TgUser } };
export type TgUpdate = {
  update_id: number;
  message?: TgMessage;
  edited_message?: TgMessage;
  channel_post?: TgMessage;
  edited_channel_post?: TgMessage;
  my_chat_member?: TgChatMemberUpdated;
};

/* ---- rows --------------------------------------------------------------- */

export type BotRow = {
  name: string;
  username: string | null;
  canReadAllGroupMessages: boolean;
  canJoinGroups: boolean;
  /** When `can_read_all_group_messages` was last seen turning on. */
  readAllSince: string | null;
  connectedAt: string;
  receiving: TelegramBotReceiving;
  lastUpdateAt: string | null;
  lastCheckedAt: string | null;
};

export type ChatRow = {
  chatId: string;
  type: TelegramChatType;
  title: string;
  username: string | null;
  /** Null means discovery has not established whether this chat uses topics. */
  isForum: boolean | null;
  botStatus: TelegramBotMemberStatus | null;
  alias: string | null;
  /** Whether agents may post here, by the one rule in `postingRule.ts`. */
  postAllowed: boolean;
  firstSeenAt: string;
  lastMessageAt: string | null;
  lastPostAt: string | null;
  lastPostConversationId: string | null;
  lastPostUnidentified: boolean;
  storedMessages: number;
};

export type SendRow = {
  botId: string | null;
  botIdentity: { name: string; username: string | null } | null;
  cloneSenderId: string | null;
  resumePlan: string | null;
  attempts: import("./multiBot").BotAttempt[];
  state: "pending" | "sent" | "failed";
  chatId: string;
  messageIds: number[];
  parts: number;
  sentAt: string | null;
  errorCode: string | null;
  cloneDispatchStarted: boolean;
  cloneKeys: Record<string, string>;
};

/** Private durable inbound obligation. Completed rows remain as dedup tombstones. */
export interface ReportReplyRow {
  /** Source retained so a queued directive rechecks workspace chat policy. */
  chatId?: string;
  key: string;
  botId: string;
  senderId: string;
  project: string;
  seq: number;
  text: string;
  state: "pending" | "delivered" | "refused";
  refusalReason?: string;
  attempt: number;
  recipient: string | null;
  operationId: string | null;
  refused: boolean;
  revision: number;
}

export type MessagePage = {
  messages: TelegramBotMessageView[];
  nextCursor: string | null;
  hasMore: boolean;
  storedSince: string | null;
};

export type ApplyResult = {
  /** Chats a message or membership change touched, for retention. */
  touched: string[];
  /** Non-private chats first seen without a membership event: their
      visibility is unknown until the bot's own member status is asked. */
  needsMembership: string[];
  maxUpdateId: number | null;
  lastUpdateAt: string | null;
};

/** One group's opt-in and progress, in `settings` under `group_intake:<chat id>`. */
export type GroupIntakeState = {
  v?: 1;
  enabled: boolean;
  /** The newest message id stored from this group's history; the tail reads after it. */
  cursor: number | null;
  /** Epoch ms of the last tail read and of the last finished 24 h re-read. */
  polledAt: number | null;
  sweptAt: number | null;
  /** A 24 h re-read in progress: its lower bound and the relay's next page. */
  sweep: { since: string; startedAt: number; page: string | null } | null;
  /** The earliest the next read of this group may start, after a refusal. */
  notBefore: number | null;
  /** The last refusal's reason code; never content. */
  reason: string | null;
};
export const EMPTY_GROUP_INTAKE: GroupIntakeState = { enabled: false, cursor: null, polledAt: null, sweptAt: null, sweep: null, notBefore: null, reason: null };
export type GroupIntakePacing = { notBefore: number; strikes: number; sweepRequests: number[]; lastRequestAt: number };
/** One owner-history message in store units (seconds). */
export type GroupHistoryMessage = {
  messageId: number; date: number; editedAt: number | null; fromName: string | null; fromUsername: string | null;
  kind: string; text: string | null; replyToMessageId: number | null; topicId: number | null; fileName: string | null;
};
export type GroupHistoryApplied = { inserted: number; updated: number; keptSent: number; maxMessageId: number | null };
const GROUP_INTAKE_PREFIX = "group_intake:";
const GROUP_INTAKE_PACING = "group_intake_pacing";
const optionalInt = (value: unknown) => Number.isSafeInteger(value) ? value as number : null;
function parseGroupIntake(raw: string): GroupIntakeState | null {
  try {
    const value = JSON.parse(raw) as Record<string, unknown>;
    if (value?.v !== 1 || typeof value.enabled !== "boolean") return null;
    const sweep = value.sweep as Record<string, unknown> | null | undefined;
    return {
      enabled: value.enabled, cursor: optionalInt(value.cursor), polledAt: optionalInt(value.polledAt), sweptAt: optionalInt(value.sweptAt),
      sweep: sweep && typeof sweep.since === "string" && Number.isSafeInteger(sweep.startedAt) && (sweep.page === null || typeof sweep.page === "string")
        ? { since: sweep.since, startedAt: sweep.startedAt as number, page: sweep.page as string | null } : null,
      notBefore: optionalInt(value.notBefore), reason: typeof value.reason === "string" ? value.reason : null,
    };
  } catch { return null; }
}

const MEMBER_STATUSES: ReadonlySet<string> = new Set(["creator", "administrator", "member", "restricted", "left", "kicked"]);
const CHAT_TYPES: ReadonlySet<string> = new Set(["private", "group", "supergroup", "channel"]);
/** Fields naming the file a message carries. An animation also carries
    `document`, so `document` comes after it. */
const MEDIA_KINDS = ["photo", "video", "animation", "document", "audio", "voice", "video_note", "sticker"] as const;
export type TelegramMediaKind = (typeof MEDIA_KINDS)[number];
/** Fields whose presence names what a message without text is. */
const MESSAGE_KINDS = [
  ...MEDIA_KINDS, "contact", "location", "venue", "poll", "dice", "story", "new_chat_members", "left_chat_member", "new_chat_title", "new_chat_photo",
  "pinned_message", "forum_topic_created", "forum_topic_edited", "forum_topic_closed", "forum_topic_reopened",
  "migrate_to_chat_id", "migrate_from_chat_id", "group_chat_created", "supergroup_chat_created",
] as const;

function iso(seconds: number): string {
  return new Date(seconds * 1000).toISOString();
}

function chatTitle(chat: TgChat): string {
  if (chat.title) return chat.title;
  const name = [chat.first_name, chat.last_name].filter(Boolean).join(" ").trim();
  return name || (chat.username ? `@${chat.username}` : "Untitled chat");
}

function userName(user: TgUser): string {
  return [user.first_name, user.last_name].filter(Boolean).join(" ").trim() || (user.username ? `@${user.username}` : "Unknown");
}

function messageKind(message: TgMessage): string {
  if (typeof message.text === "string") return "text";
  for (const kind of MESSAGE_KINDS) if (message[kind] !== undefined) return kind;
  return "other";
}

/** What Telegram made of a file the bot sent. A receipt that carries no media
    field, as every clone receipt does, takes the kind of the method used. */
export function sentMediaKind(message: object, methodKind: TelegramMediaKind): TelegramMediaKind {
  return MEDIA_KINDS.find((kind) => {
    const media: unknown = Reflect.get(message, kind);
    return typeof media === "object" && media !== null;
  }) ?? methodKind;
}

function encodeCursor(date: number, messageId: number): string {
  return Buffer.from(JSON.stringify([date, messageId])).toString("base64url");
}

function decodeCursor(cursor: string | undefined): [number, number] | null {
  if (!cursor) return null;
  try {
    const parsed = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as unknown;
    if (Array.isArray(parsed) && parsed.length === 2 && parsed.every((value) => Number.isSafeInteger(value))) {
      return [parsed[0] as number, parsed[1] as number];
    }
  } catch { /* an unreadable cursor reads from the newest message */ }
  return null;
}

type SqlChat = {
  chat_id: string; type: string; title: string; username: string | null; is_forum: number; forum_known: number; bot_status: string | null;
  alias: string | null; post_allowed: number; first_seen_at: string; last_message_at: string | null;
  last_post_at: string | null; last_post_conversation_id: string | null; last_post_unidentified: number; stored: number;
};

type SqlMessage = {
  chat_id: string; message_id: number; direction: "in" | "out"; date: number; edited_at: number | null;
  from_name: string | null; from_username: string | null; kind: string; text: string | null;
  reply_to_message_id: number | null; topic_id: number | null; sent_by_conversation_id: string | null; sent_by_unidentified: number;
  file_name: string | null;
};

function chatFromSql(row: SqlChat): ChatRow {
  return {
    chatId: row.chat_id,
    type: (CHAT_TYPES.has(row.type) ? row.type : "group") as TelegramChatType,
    title: row.title,
    username: row.username,
    isForum: row.is_forum === 1 ? true : row.forum_known === 1 ? false : null,
    botStatus: row.bot_status && MEMBER_STATUSES.has(row.bot_status) ? row.bot_status as TelegramBotMemberStatus : null,
    alias: row.alias,
    postAllowed: agentsMayPost(row),
    firstSeenAt: row.first_seen_at,
    lastMessageAt: row.last_message_at,
    lastPostAt: row.last_post_at,
    lastPostConversationId: row.last_post_conversation_id,
    lastPostUnidentified: row.last_post_unidentified === 1,
    storedMessages: row.stored,
  };
}

const CHAT_SELECT = `
  SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.chat_id = c.chat_id) AS stored
  FROM chats c`;

const telegramIndexes = declaredIndexes([
  `CREATE INDEX IF NOT EXISTS messages_newest ON messages(chat_id, date DESC, message_id DESC)`,
  `CREATE INDEX IF NOT EXISTS report_replies_pending ON report_replies(key)
          WHERE json_extract(value_json, '$.state') = 'pending'`,
]);

/** The audit record of one operator-ordered secret delivery. */
export interface SecretDeliveryRow {
  callerKey: string;
  clientRequestId: string;
  state: "pending" | "sent" | "refused";
  orderedBy: "operator";
  orderVia: SecretOrderVia;
  orderQuote: string;
  /** `operator`, or the sending seat's conversation id. */
  sentBy: string;
  secretClass: string | null;
  chatId: string;
  messageId: number | null;
  createdAt: string;
  sentAt: string | null;
  errorCode: string | null;
}

export type SecretOrderVia = "operator" | "owner_relay";

export class TelegramBotStore {
  private readonly db: import("bun:sqlite").Database;

  constructor(readonly filename: string) {
    const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
    if (!sqlite) throw new Error("the Telegram bot store requires the Bun runtime");
    fs.mkdirSync(path.dirname(filename), { recursive: true, mode: 0o700 });
    /* Created owner-only BEFORE SQLite opens it; the -wal and -shm files take
       the database file's mode. */
    fs.closeSync(fs.openSync(filename, "a", 0o600));
    fs.chmodSync(filename, 0o600);
    this.db = openCurrentDatabase(filename, () => {
      const db = observeSqlite(new sqlite.Database(filename, { create: true, strict: true }), "telegram");
      db.exec("PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
      try { telegramIndexes.assertRepairAuthority(db, path.dirname(filename)); }
      catch (error) { db.close(); throw error; }
      db.exec(`
        CREATE TABLE IF NOT EXISTS bot (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          name TEXT NOT NULL,
          username TEXT,
          can_read_all_group_messages INTEGER NOT NULL DEFAULT 0,
          can_join_groups INTEGER NOT NULL DEFAULT 0,
          read_all_since TEXT,
          connected_at TEXT NOT NULL,
          receiving TEXT NOT NULL DEFAULT 'stopped',
          last_update_at TEXT,
          last_checked_at TEXT
        );
        CREATE TABLE IF NOT EXISTS chats (
          chat_id TEXT PRIMARY KEY,
          type TEXT NOT NULL,
          title TEXT NOT NULL,
          username TEXT,
          is_forum INTEGER NOT NULL DEFAULT 0,
          bot_status TEXT,
          alias TEXT UNIQUE,
          post_allowed INTEGER NOT NULL DEFAULT 0,
          first_seen_at TEXT NOT NULL,
          last_message_at TEXT,
          last_post_at TEXT,
          last_post_conversation_id TEXT,
          last_post_unidentified INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS messages (
          chat_id TEXT NOT NULL,
          message_id INTEGER NOT NULL,
          direction TEXT NOT NULL,
          date INTEGER NOT NULL,
          edited_at INTEGER,
          from_name TEXT,
          from_username TEXT,
          kind TEXT NOT NULL,
          text TEXT,
          reply_to_message_id INTEGER,
          topic_id INTEGER,
          sent_by_conversation_id TEXT,
          sent_by_unidentified INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY (chat_id, message_id)
        );
        CREATE TABLE IF NOT EXISTS sends (
          caller_key TEXT NOT NULL,
          client_request_id TEXT NOT NULL,
          state TEXT NOT NULL,
          chat_id TEXT NOT NULL,
          message_ids TEXT NOT NULL DEFAULT '[]',
          parts INTEGER NOT NULL DEFAULT 0,
          sent_at TEXT,
          error_code TEXT,
          created_at TEXT NOT NULL,
          PRIMARY KEY (caller_key, client_request_id)
        );
        CREATE TABLE IF NOT EXISTS settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS report_replies (
          key TEXT PRIMARY KEY,
          value_json TEXT NOT NULL
        );
      `);
      telegramIndexes.install(db, path.dirname(filename));
      /* The name a posted document was shown under; stores from before
         documents gain the column empty. */
      const messageColumns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(messages)").all().map((column) => column.name));
      if (!messageColumns.has("file_name")) db.exec("ALTER TABLE messages ADD COLUMN file_name TEXT");
      db.exec("CREATE TABLE IF NOT EXISTS sending_bots (bot_id TEXT PRIMARY KEY, name TEXT NOT NULL, username TEXT, connected_at TEXT NOT NULL, token_state TEXT NOT NULL DEFAULT 'ok')");
      db.exec("CREATE TABLE IF NOT EXISTS chat_bots (chat_id TEXT NOT NULL, bot_id TEXT NOT NULL, value_json TEXT NOT NULL, PRIMARY KEY (chat_id, bot_id))");
      /* One row per operator-ordered secret delivery: who ordered it, who
         sent it, the class the scan found, the chat and the message. The
         secret itself, its path and its digest are never stored. */
      db.exec(`CREATE TABLE IF NOT EXISTS secret_deliveries (
        caller_key TEXT NOT NULL, client_request_id TEXT NOT NULL, state TEXT NOT NULL,
        ordered_by TEXT NOT NULL, order_via TEXT NOT NULL, order_quote TEXT NOT NULL, sent_by TEXT NOT NULL,
        secret_class TEXT, chat_id TEXT NOT NULL, message_id INTEGER, created_at TEXT NOT NULL,
        sent_at TEXT, error_code TEXT, PRIMARY KEY (caller_key, client_request_id))`);
      for (const [table, column, definition] of [
        ["chats", "forum_known", "INTEGER NOT NULL DEFAULT 0"],
        ["chats", "assigned_bot", "TEXT"], ["chats", "last_delivery", "TEXT"],
        ["sends", "bot_id", "TEXT"], ["sends", "bot_identity", "TEXT"], ["sends", "clone_sender_id", "TEXT"],
        ["sends", "resume_plan", "TEXT"], ["sends", "attempts", "TEXT NOT NULL DEFAULT '[]'"], ["sends", "clone_keys", "TEXT NOT NULL DEFAULT '{}'"],
        ["sends", "clone_dispatch_started", "INTEGER NOT NULL DEFAULT 0"], ["sends", "retain_forever", "INTEGER NOT NULL DEFAULT 0"],
      ]) {
        const columns = db.query<{ name: string }, []>(`PRAGMA table_info(${table})`).all();
        if (!columns.some(c => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
      }
      return db;
    });
  }

  /** Read-only snapshots for the bounded multi-bot settings surface. */
  postingState<T>(read: (db: import("bun:sqlite").Database) => T): T { return read(this.db); }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  /** The report log's ids alone cannot prove which bot/chat posted them. */
  postedReport(reportId: string, conversationId: string, chatId: string, messageId: number): boolean {
    const prefix = `bridge-report:${reportId}`;
    const rows = this.db.query<{ client_request_id: string; message_ids: string }, [string, string, string, string]>(`
      SELECT client_request_id, message_ids FROM sends
      WHERE state = 'sent' AND chat_id = ?1 AND caller_key IN (?2, ?3)
        AND substr(client_request_id, 1, length(?4)) = ?4
    `).all(chatId, `text:${conversationId}`, conversationId, prefix);
    return rows.some(row => (row.client_request_id === prefix || /^:r\d+$/.test(row.client_request_id.slice(prefix.length)))
      && (parseSqliteJson(row.message_ids, this.db) as number[]).includes(messageId));
  }

  admitReportReply(row: ReportReplyRow): void {
    this.db.query("INSERT OR IGNORE INTO report_replies(key, value_json) VALUES (?, ?)").run(row.key, JSON.stringify(row));
  }

  pendingReportReplies(): ReportReplyRow[] {
    return this.db.query<{ value_json: string }, []>("SELECT value_json FROM report_replies WHERE json_extract(value_json, '$.state') = 'pending' ORDER BY rowid")
      .all().map(row => parseSqliteJson(row.value_json, this.db) as ReportReplyRow);
  }

  /** CAS prevents a second process from replacing a dispatch's frozen binding. */
  updateReportReply(previous: ReportReplyRow, next: ReportReplyRow): boolean {
    return this.db.query("UPDATE report_replies SET value_json = ? WHERE key = ? AND value_json = ?")
      .run(JSON.stringify({ ...next, revision: previous.revision + 1 }), previous.key, JSON.stringify(previous)).changes === 1;
  }

  private transaction<T>(run: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = run();
      this.db.exec("COMMIT");
      return value;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* the failed statement may have ended it */ }
      throw error;
    }
  }

  /* ---- the bot row ------------------------------------------------------ */

  bot(): BotRow | null {
    const row = this.db.query<{
      name: string; username: string | null; can_read_all_group_messages: number; can_join_groups: number; read_all_since: string | null;
      connected_at: string; receiving: string; last_update_at: string | null; last_checked_at: string | null;
    }, []>("SELECT * FROM bot WHERE id = 1").get();
    if (!row) return null;
    return {
      name: row.name,
      username: row.username,
      canReadAllGroupMessages: row.can_read_all_group_messages === 1,
      canJoinGroups: row.can_join_groups === 1,
      readAllSince: row.read_all_since,
      connectedAt: row.connected_at,
      receiving: row.receiving as TelegramBotReceiving,
      lastUpdateAt: row.last_update_at,
      lastCheckedAt: row.last_checked_at,
    };
  }

  /** Records what `getMe` answered. A privacy flag that just turned on stamps
      `read_all_since`, which is what "re-add the bot to apply" compares with. */
  saveIdentity(identity: { name: string; username: string | null; canReadAllGroupMessages: boolean; canJoinGroups: boolean }, now: Date): void {
    const at = now.toISOString();
    const previous = this.bot();
    const readAllSince = identity.canReadAllGroupMessages
      ? (previous?.canReadAllGroupMessages ? previous.readAllSince : previous ? at : null)
      : null;
    this.db.query(`
      INSERT INTO bot (id, name, username, can_read_all_group_messages, can_join_groups, read_all_since, connected_at, receiving, last_checked_at)
      VALUES (1, ?1, ?2, ?3, ?4, ?5, ?6, 'stopped', ?6)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, username = excluded.username,
        can_read_all_group_messages = excluded.can_read_all_group_messages, can_join_groups = excluded.can_join_groups,
        read_all_since = ?5, last_checked_at = ?6
    `).run(identity.name, identity.username, identity.canReadAllGroupMessages ? 1 : 0, identity.canJoinGroups ? 1 : 0, readAllSince, at);
  }

  setReceiving(receiving: TelegramBotReceiving): void {
    this.db.query("UPDATE bot SET receiving = ?1 WHERE id = 1").run(receiving);
  }

  /* ---- operator settings ------------------------------------------------ */

  /** The operator's document roots, or null while none are set. */
  documentRoots(): string[] | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get("document_roots");
    if (!row) return null;
    try {
      const parsed = parseSqliteJson(row.value, this.db) as unknown;
      return Array.isArray(parsed) && parsed.every((entry) => typeof entry === "string") ? parsed as string[] : null;
    } catch {
      return null;
    }
  }

  setDocumentRoots(roots: readonly string[] | null): void {
    if (roots === null) this.db.query("DELETE FROM settings WHERE key = ?1").run("document_roots");
    else this.db.query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run("document_roots", JSON.stringify(roots));
  }

  /* ---- group intake through a paired clone's owner history --------------- */

  /** Every group whose opt-in row exists, on or off, in chat id order. */
  groupIntakes(): Array<{ chatId: string; state: GroupIntakeState }> {
    return this.db.query<{ key: string; value: string }, [string]>("SELECT key, value FROM settings WHERE key LIKE ?1 ORDER BY key")
      .all(`${GROUP_INTAKE_PREFIX}%`)
      .flatMap((row) => {
        const state = parseGroupIntake(row.value);
        return state ? [{ chatId: row.key.slice(GROUP_INTAKE_PREFIX.length), state }] : [];
      });
  }

  groupIntake(chatId: string): GroupIntakeState | null {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get(GROUP_INTAKE_PREFIX + chatId);
    return row ? parseGroupIntake(row.value) : null;
  }

  /** The operator's switch. Turning it off keeps the cursor, so turning it
      on again resumes after the last stored message; a pass in flight sees
      the switch inside its own write and drops its page. */
  setGroupIntakeEnabled(chatId: string, enabled: boolean): GroupIntakeState {
    return this.transaction(() => {
      const next: GroupIntakeState = { ...(this.groupIntake(chatId) ?? EMPTY_GROUP_INTAKE), enabled };
      if (!enabled) next.sweep = null;
      this.writeGroupIntake(chatId, next);
      return next;
    });
  }

  /** Progress that changes no message, such as a refusal or a finished
      empty page. Refused when the switch went off meanwhile. */
  updateGroupIntake(chatId: string, patch: Partial<Omit<GroupIntakeState, "enabled" | "v">>): boolean {
    return this.transaction(() => {
      const current = this.groupIntake(chatId);
      if (!current?.enabled) return false;
      this.writeGroupIntake(chatId, { ...current, ...patch });
      return true;
    });
  }

  /**
   * Stores one owner-history page as received messages, with its progress,
   * in one transaction: a crash leaves both or neither. A row this
   * installation already holds as sent (`out`) is never touched; a received
   * row takes the newer text and edit time. Nothing is written when the
   * group's switch went off while the page was in flight.
   */
  applyGroupHistory(chatId: string, messages: readonly GroupHistoryMessage[], patch: Partial<Omit<GroupIntakeState, "enabled" | "v">>, now: Date): GroupHistoryApplied | null {
    return this.transaction(() => {
      const current = this.groupIntake(chatId);
      if (!current?.enabled) return null;
      const counts: GroupHistoryApplied = { inserted: 0, updated: 0, keptSent: 0, maxMessageId: null };
      const existing = this.db.query<{ direction: string; edited_at: number | null; text: string | null }, [string, number]>(
        "SELECT direction, edited_at, text FROM messages WHERE chat_id = ?1 AND message_id = ?2");
      const insert = this.db.query(`
        INSERT INTO messages (chat_id, message_id, direction, date, edited_at, from_name, from_username, kind, text, reply_to_message_id, topic_id, file_name)
        VALUES (?1, ?2, 'in', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11)`);
      const update = this.db.query(`
        UPDATE messages SET edited_at = ?3, text = ?4, kind = ?5, file_name = ?6
        WHERE chat_id = ?1 AND message_id = ?2 AND direction = 'in'`);
      let newest: number | null = null;
      for (const message of messages) {
        counts.maxMessageId = Math.max(counts.maxMessageId ?? message.messageId, message.messageId);
        const held = existing.get(chatId, message.messageId);
        if (held?.direction === "out") { counts.keptSent++; continue; }
        const replyTo = message.replyToMessageId !== null && message.replyToMessageId === message.topicId ? null : message.replyToMessageId;
        if (!held) {
          insert.run(chatId, message.messageId, message.date, message.editedAt, message.fromName, message.fromUsername,
            message.kind, message.text, replyTo, message.topicId, message.fileName);
          counts.inserted++;
          newest = Math.max(newest ?? message.date, message.date);
        } else if (message.editedAt !== null && held.edited_at !== message.editedAt) {
          update.run(chatId, message.messageId, message.editedAt, message.text, message.kind, message.fileName);
          counts.updated++;
        }
      }
      if (newest !== null) {
        this.db.query(`UPDATE chats SET last_message_at = ?2 WHERE chat_id = ?1 AND (last_message_at IS NULL OR last_message_at < ?2)`)
          .run(chatId, iso(newest));
      }
      this.writeGroupIntake(chatId, { ...current, ...patch });
      if (counts.inserted) this.retainReceived(chatId, now);
      return counts;
    });
  }

  /** The received rows of one chat keep the store's bounds. Sent rows are
      left as they are: this path never removes what an agent posted. */
  private retainReceived(chatId: string, now: Date): void {
    const cutoff = Math.floor(now.getTime() / 1000) - RETAIN_DAYS * 86_400;
    this.db.query(`
      DELETE FROM messages WHERE chat_id = ?1 AND direction = 'in' AND (date < ?2 OR message_id NOT IN (
        SELECT message_id FROM messages WHERE chat_id = ?1 AND direction = 'in' ORDER BY date DESC, message_id DESC LIMIT ?3
      ))
    `).run(chatId, cutoff, RETAIN_MESSAGES);
  }

  /** Global pacing shared by every group: the persisted 429 wait and the
      sweep request times, so a restart keeps both. */
  groupIntakePacing(): GroupIntakePacing {
    const row = this.db.query<{ value: string }, [string]>("SELECT value FROM settings WHERE key = ?1").get(GROUP_INTAKE_PACING);
    try {
      const value = row ? JSON.parse(row.value) as Partial<GroupIntakePacing> : {};
      return {
        notBefore: Number.isSafeInteger(value.notBefore) ? value.notBefore! : 0,
        strikes: Number.isSafeInteger(value.strikes) ? value.strikes! : 0,
        sweepRequests: Array.isArray(value.sweepRequests) ? value.sweepRequests.filter(Number.isSafeInteger) : [],
        lastRequestAt: Number.isSafeInteger(value.lastRequestAt) ? value.lastRequestAt! : 0,
      };
    } catch { return { notBefore: 0, strikes: 0, sweepRequests: [], lastRequestAt: 0 }; }
  }

  setGroupIntakePacing(pacing: GroupIntakePacing): void {
    this.db.query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(GROUP_INTAKE_PACING, JSON.stringify(pacing));
  }

  private writeGroupIntake(chatId: string, state: GroupIntakeState): void {
    this.db.query("INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(GROUP_INTAKE_PREFIX + chatId, JSON.stringify({ ...state, v: 1 }));
  }

  /* ---- intake ----------------------------------------------------------- */

  /**
   * Applies one `getUpdates` batch in one transaction. Redelivering the same
   * batch changes nothing.
   */
  applyUpdates(updates: readonly TgUpdate[], now: Date): ApplyResult {
    const touched = new Set<string>();
    const needsMembership = new Set<string>();
    let maxUpdateId: number | null = null;
    let lastUpdateAt: string | null = null;
    this.transaction(() => {
      for (const update of updates) {
        if (typeof update?.update_id === "number") maxUpdateId = Math.max(maxUpdateId ?? update.update_id, update.update_id);
        const fresh = update.message ?? update.channel_post;
        const edited = update.edited_message ?? update.edited_channel_post;
        if (fresh && fresh.chat) {
          this.upsertChat(fresh.chat, now, iso(fresh.date));
          if (fresh.chat.type === "private") this.setMemberStatus(String(fresh.chat.id), "member", true);
          this.insertIncoming(fresh);
          touched.add(String(fresh.chat.id));
          if (typeof fresh.migrate_to_chat_id === "number") {
            const target = String(fresh.migrate_to_chat_id);
            this.migrateChatRows(String(fresh.chat.id), target, "supergroup");
            touched.delete(String(fresh.chat.id));
            touched.add(target);
          }
          lastUpdateAt = now.toISOString();
        } else if (edited && edited.chat) {
          this.upsertChat(edited.chat, now, null);
          this.db.query(`
            UPDATE messages SET text = ?3, edited_at = ?4 WHERE chat_id = ?1 AND message_id = ?2
          `).run(String(edited.chat.id), edited.message_id, edited.text ?? edited.caption ?? null, edited.edit_date ?? edited.date);
          touched.add(String(edited.chat.id));
          lastUpdateAt = now.toISOString();
        } else if (update.my_chat_member?.chat) {
          const change = update.my_chat_member;
          this.upsertChat(change.chat, now, null);
          const status = change.new_chat_member?.status;
          if (typeof status === "string" && MEMBER_STATUSES.has(status)) {
            this.setMemberStatus(String(change.chat.id), status as TelegramBotMemberStatus, false);
          }
          touched.add(String(change.chat.id));
          lastUpdateAt = now.toISOString();
        }
      }
      if (lastUpdateAt) this.db.query("UPDATE bot SET last_update_at = ?1 WHERE id = 1").run(lastUpdateAt);
      for (const chatId of touched) {
        const row = this.db.query<{ type: string; bot_status: string | null }, [string]>("SELECT type, bot_status FROM chats WHERE chat_id = ?1").get(chatId);
        if (row && row.type !== "private" && row.bot_status === null) needsMembership.add(chatId);
      }
    });
    return { touched: [...touched], needsMembership: [...needsMembership], maxUpdateId, lastUpdateAt };
  }

  /** Inserts the chat or refreshes its facts. */
  private upsertChat(chat: TgChat, now: Date, messageAt: string | null): void {
    const chatId = String(chat.id);
    const type = CHAT_TYPES.has(chat.type) ? chat.type : "group";
    this.db.query(`
      INSERT INTO chats (chat_id, type, title, username, is_forum, first_seen_at, last_message_at, forum_known)
      VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
      ON CONFLICT(chat_id) DO UPDATE SET type = excluded.type, title = excluded.title, username = excluded.username,
        is_forum = CASE WHEN excluded.forum_known = 1 THEN excluded.is_forum ELSE chats.is_forum END,
        forum_known = CASE WHEN excluded.forum_known = 1 THEN 1 ELSE chats.forum_known END,
        last_message_at = CASE
          WHEN excluded.last_message_at IS NULL THEN chats.last_message_at
          WHEN chats.last_message_at IS NULL OR excluded.last_message_at > chats.last_message_at THEN excluded.last_message_at
          ELSE chats.last_message_at END
    `).run(chatId, type, chatTitle(chat), chat.username ?? null, chat.is_forum ? 1 : 0, now.toISOString(), messageAt, typeof chat.is_forum === "boolean" ? 1 : 0);
  }

  /**
   * A chat the operator added by its id or @username, from Telegram's own
   * `getChat` answer and the bot's member status in it, without any update
   * having named it. A chat already known keeps its messages and settings; its
   * facts and the bot's status are refreshed.
   */
  recordLookedUpChat(chat: TgChat, botStatus: TelegramBotMemberStatus | null, now: Date): void {
    this.transaction(() => {
      this.upsertChat(chat, now, null);
      if (botStatus !== null) this.setMemberStatus(String(chat.id), botStatus, false);
    });
  }

  /** `onlyIfUnknown` keeps a private chat a user blocked the bot in `kicked`
      when an older message is redelivered. */
  setMemberStatus(chatId: string, status: TelegramBotMemberStatus, onlyIfUnknown: boolean): void {
    this.db.query(`UPDATE chats SET bot_status = ?2 WHERE chat_id = ?1${onlyIfUnknown ? " AND bot_status IS NULL" : ""}`).run(chatId, status);
  }

  private insertIncoming(message: TgMessage): void {
    const from = message.from
      ? { name: userName(message.from), username: message.from.username ?? null }
      : message.sender_chat && message.chat.type !== "channel"
        ? { name: chatTitle(message.sender_chat), username: message.sender_chat.username ?? null }
        : null;
    const topicId = message.is_topic_message && typeof message.message_thread_id === "number" ? message.message_thread_id : null;
    const replyTo = message.reply_to_message?.message_id ?? null;
    this.db.query(`
      INSERT OR IGNORE INTO messages (chat_id, message_id, direction, date, edited_at, from_name, from_username, kind, text, reply_to_message_id, topic_id)
      VALUES (?1, ?2, 'in', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
    `).run(
      String(message.chat.id), message.message_id, message.date, message.edit_date ?? null,
      from?.name ?? null, from?.username ?? null, messageKind(message), message.text ?? message.caption ?? null,
      /* A topic message's reply points at the topic's opening message; that is
         the topic, not a reply. */
      replyTo !== null && replyTo === topicId ? null : replyTo,
      topicId,
    );
  }

  /** A group upgraded to a supergroup gets a new id; its alias, allowlist
      flag, messages and send history move with it. */
  migrateChat(fromChatId: string, toChatId: string): void {
    this.transaction(() => this.migrateChatRows(fromChatId, toChatId, "supergroup"));
  }

  private migrateChatRows(fromChatId: string, toChatId: string, type: TelegramChatType): void {
    if (fromChatId === toChatId) return;
    const source = this.db.query<SqlChat & { assigned_bot: string | null; last_delivery: string | null }, [string]>(`${CHAT_SELECT} WHERE c.chat_id = ?1`).get(fromChatId);
    if (!source) return;
    const target = this.db.query<SqlChat, [string]>(`${CHAT_SELECT} WHERE c.chat_id = ?1`).get(toChatId);
    if (!target) {
      this.db.query("UPDATE chats SET chat_id = ?2, type = ?3 WHERE chat_id = ?1").run(fromChatId, toChatId, type);
    } else {
      this.db.query("UPDATE chats SET alias = NULL WHERE chat_id = ?1").run(fromChatId);
      this.db.query(`
        UPDATE chats SET
          alias = COALESCE(alias, ?2),
          post_allowed = CASE WHEN alias IS NULL THEN ?3 ELSE post_allowed END,
          last_post_at = COALESCE(last_post_at, ?4),
          last_post_conversation_id = COALESCE(last_post_conversation_id, ?5),
          bot_status = COALESCE(bot_status, ?6),
          first_seen_at = MIN(first_seen_at, ?7),
          assigned_bot = COALESCE(assigned_bot, ?8), last_delivery = COALESCE(last_delivery, ?9)
        WHERE chat_id = ?1
      `).run(toChatId, source.alias, source.post_allowed, source.last_post_at, source.last_post_conversation_id, source.bot_status, source.first_seen_at, source.assigned_bot, source.last_delivery);
      this.db.query("DELETE FROM chats WHERE chat_id = ?1").run(fromChatId);
    }
    this.db.query("UPDATE OR IGNORE messages SET chat_id = ?2 WHERE chat_id = ?1").run(fromChatId, toChatId);
    this.db.query("DELETE FROM messages WHERE chat_id = ?1").run(fromChatId);
    this.db.query("UPDATE sends SET chat_id = ?2 WHERE chat_id = ?1").run(fromChatId, toChatId);
    this.db.query("INSERT OR IGNORE INTO chat_bots(chat_id, bot_id, value_json) SELECT ?2, bot_id, value_json FROM chat_bots WHERE chat_id=?1").run(fromChatId, toChatId);
    this.db.query("DELETE FROM chat_bots WHERE chat_id=?").run(fromChatId);
    /* The opt-in follows the group; message ids restart, so its progress does not. */
    const intake = this.groupIntake(fromChatId);
    if (intake) {
      this.db.query("DELETE FROM settings WHERE key = ?1").run(GROUP_INTAKE_PREFIX + fromChatId);
      if (!this.groupIntake(toChatId)) this.writeGroupIntake(toChatId, { ...EMPTY_GROUP_INTAKE, enabled: intake.enabled });
    }
  }

  /** Keeps the newest {@link RETAIN_MESSAGES} of each chat and nothing older
      than {@link RETAIN_DAYS} days; send rows age out on the same horizon. */
  retain(chatIds: readonly string[], now: Date, bounds: { messages: number; days: number } = { messages: RETAIN_MESSAGES, days: RETAIN_DAYS }): void {
    const cutoff = Math.floor(now.getTime() / 1000) - bounds.days * 86_400;
    this.transaction(() => {
      const prune = this.db.query(`
        DELETE FROM messages WHERE chat_id = ?1 AND (date < ?2 OR message_id NOT IN (
          SELECT message_id FROM messages WHERE chat_id = ?1 ORDER BY date DESC, message_id DESC LIMIT ?3
        ))
      `);
      for (const chatId of chatIds) prune.run(chatId, cutoff, bounds.messages);
      this.db.query("DELETE FROM sends WHERE created_at < ?1 AND retain_forever = 0").run(new Date(cutoff * 1000).toISOString());
    });
  }

  /* ---- chats ------------------------------------------------------------ */

  chats(): ChatRow[] {
    return this.db.query<SqlChat, []>(`${CHAT_SELECT} ORDER BY COALESCE(c.last_message_at, c.last_post_at, c.first_seen_at) DESC, c.chat_id`).all().map(chatFromSql);
  }

  assignedBot(chatId: string): string | null {
    return this.db.query<{ assigned_bot: string | null }, [string]>("SELECT assigned_bot FROM chats WHERE chat_id=?").get(chatId)?.assigned_bot ?? null;
  }

  chat(chatId: string): ChatRow | null {
    const row = this.db.query<SqlChat, [string]>(`${CHAT_SELECT} WHERE c.chat_id = ?1`).get(chatId);
    return row ? chatFromSql(row) : null;
  }

  /** Resolves what an agent named: an alias (case-insensitive) or a chat id. */
  resolveChat(reference: string): ChatRow | null {
    const trimmed = reference.trim();
    if (!trimmed) return null;
    const byAlias = this.db.query<SqlChat, [string]>(`${CHAT_SELECT} WHERE c.alias = ?1`).get(trimmed.toLowerCase());
    if (byAlias) return chatFromSql(byAlias);
    return this.chat(trimmed);
  }

  /** The operator's allowlist edit. An empty alias with posting on gets an
      automatic one (the title's slug, numbered while taken), so the switch
      works on its own; an empty alias with posting off clears it. A private
      chat turned off keeps or gets an alias, because the alias is what marks
      the block (`postingRule.ts`). */
  setChatSettings(chatId: string, settings: { alias: string | null; postAllowed: boolean }): "ok" | "chat_unknown" | "alias_invalid" | "alias_taken" {
    let alias = settings.alias === null || settings.alias.trim() === "" ? null : settings.alias.trim().toLowerCase();
    if (alias !== null && !validChatAlias(alias)) return "alias_invalid";
    return this.transaction(() => {
      const current = this.chat(chatId);
      if (!current) return "chat_unknown";
      if (alias === null && !settings.postAllowed && current.type === "private") alias = current.alias;
      if (alias === null && (settings.postAllowed || current.type === "private")) alias = this.freeChatAlias(chatId, current.title);
      if (alias !== null) {
        const holder = this.db.query<{ chat_id: string }, [string]>("SELECT chat_id FROM chats WHERE alias = ?1").get(alias);
        if (holder && holder.chat_id !== chatId) return "alias_taken";
      }
      this.db.query("UPDATE chats SET alias = ?2, post_allowed = ?3 WHERE chat_id = ?1").run(chatId, alias, settings.postAllowed ? 1 : 0);
      return "ok";
    });
  }

  /** An alias nobody holds: the title's slug, else `chat-<id tail>`, with a
      number after it while another chat has it. */
  private freeChatAlias(chatId: string, title: string): string {
    const tail = `chat-${chatId.replace(/^-/, "").slice(-6)}`;
    const base = suggestChatAlias(title) || tail;
    const taken = this.db.query<{ chat_id: string }, [string]>("SELECT chat_id FROM chats WHERE alias = ?1");
    for (let index = 1; index < 100; index += 1) {
      const candidate = index === 1 ? base : `${base.slice(0, 28)}-${index}`;
      const holder = taken.get(candidate);
      if (!holder || holder.chat_id === chatId) return candidate;
    }
    return tail;
  }

  /* ---- messages --------------------------------------------------------- */

  messagesPage(chatId: string, options: { limit: number; cursor?: string; since?: number | null; maxChars: number }): MessagePage {
    const after = decodeCursor(options.cursor);
    const since = options.since ?? null;
    const rows = this.db.query<SqlMessage, [string, number, number, number, number]>(`
      SELECT * FROM messages
      WHERE chat_id = ?1
        AND (?2 = 0 OR date < ?3 OR (date = ?3 AND message_id < ?4))
        AND date >= ?5
      ORDER BY date DESC, message_id DESC
      LIMIT ${Math.max(1, Math.trunc(options.limit)) + 1}
    `).all(chatId, after ? 1 : 0, after?.[0] ?? 0, after?.[1] ?? 0, since ?? -1);
    const hasMore = rows.length > options.limit;
    const page = rows.slice(0, options.limit);
    const oldest = this.db.query<{ date: number | null }, [string]>("SELECT MIN(date) AS date FROM messages WHERE chat_id = ?1").get(chatId);
    const last = page.at(-1);
    return {
      messages: page.map((row) => {
        const text = row.text === null ? null : row.text.length > options.maxChars ? row.text.slice(0, options.maxChars) : row.text;
        const sentBy: TelegramBotAttribution | null = row.direction !== "out"
          ? null
          : row.sent_by_conversation_id ? { conversationId: row.sent_by_conversation_id } : { unidentified: true };
        return {
          messageId: row.message_id,
          date: iso(row.date),
          editedAt: row.edited_at === null ? null : iso(row.edited_at),
          direction: row.direction,
          from: row.direction === "out" || row.from_name === null ? null : { name: row.from_name, username: row.from_username },
          kind: row.kind,
          text,
          truncated: row.text !== null && text !== null && text.length < row.text.length,
          replyToMessageId: row.reply_to_message_id,
          topicId: row.topic_id,
          sentBy,
          ...(row.file_name !== null ? { filename: row.file_name } : {}),
        };
      }),
      nextCursor: hasMore && last ? encodeCursor(last.date, last.message_id) : null,
      hasMore,
      storedSince: oldest?.date == null ? null : iso(oldest.date),
    };
  }

  /* ---- sends ------------------------------------------------------------ */

  /** Retired approvals recorded the original key but dispatched under a separate one.
      Only the current caller and destination may recover the confirmed receipt. */
  retiredDocumentReceipt(conversationId: string | null, clientRequestId: string, chatId: string): SendRow | "uncertain" | null {
    if (!this.db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='file_send_confirmations'").get()) return null;
    const approvals = this.db.query<{ id: string; chat_id: string }, [string | null, string]>(`
      SELECT id, json_extract(value_json, '$.chatId') AS chat_id FROM file_send_confirmations
      WHERE json_extract(value_json, '$.kind') = 'document'
        AND json_extract(value_json, '$.options.conversationId') IS ?1
        AND json_extract(value_json, '$.options.clientRequestId') = ?2
        AND json_extract(value_json, '$.state') IN ('approved', 'sent', 'uncertain')
      LIMIT 2
    `).all(conversationId, clientRequestId);
    if (approvals.length === 0) return null;
    const caller = conversationId ?? "unidentified";
    const original = this.sendRow(`document:${caller}`, clientRequestId);
    if (original?.state === "sent" && original.chatId === chatId) return original;
    const [approval] = approvals;
    if (!approval || approvals.length !== 1 || approval.chat_id !== chatId) return "uncertain";
    const receipt = this.sendRow(`confirmed-document:${caller}`, `file-confirmation:${approval.id}`);
    if (receipt?.state !== "sent" || receipt.chatId !== chatId || !receipt.sentAt
      || receipt.parts !== 1 || receipt.messageIds.length !== 1 || (receipt.messageIds[0] ?? 0) <= 0) return "uncertain";
    return receipt;
  }

  /** Claims a send key. A new key, or one whose earlier attempt failed with
      nothing posted, comes back `claimed`; anything else answers what that
      earlier attempt left, so a partly posted send is never posted again. */
  claimSend(callerKey: string, clientRequestId: string, chatId: string, now: Date, resumePlan?: string,
    options: { retryUnsentPending?: boolean; retainForever?: boolean; preservePlan?: boolean; resumeClonePending?: boolean } = {}): { claimed: true; resume?: SendRow } | { claimed: false; row: SendRow } {
    return this.transaction(() => {
      const existing = this.sendRow(callerKey, clientRequestId);
      // A pending send through a paired clone can be asked again: Celestia
      // deduplicates by the recorded key. The row is handed back unchanged so
      // its keys, sender and plan stay the ones the first attempt used.
      if (options.resumeClonePending === true && existing?.state === "pending" && existing.chatId === chatId
        && existing.botId?.startsWith("clone:") && existing.cloneSenderId?.startsWith("clone:")
        && (resumePlan === undefined || existing.resumePlan === resumePlan))
        return { claimed: true as const, resume: existing };
      const resumeUnsent = options.retryUnsentPending === true && existing?.state === "pending"
        && !existing.cloneDispatchStarted && existing.botId !== null && existing.cloneSenderId !== null && existing.chatId === chatId
        && (resumePlan === undefined || existing.resumePlan === resumePlan);
      const restartUnselected = options.retryUnsentPending === true && existing?.state === "pending"
        && !existing.cloneDispatchStarted && existing.botId === null && existing.cloneSenderId === null && existing.chatId === chatId
        && (resumePlan === undefined || existing.resumePlan === resumePlan);
      const resume = existing?.state === "failed" && existing.errorCode === "rate_limited"
        && (existing.messageIds.length > 0 || existing.botId !== null) ? existing : undefined;
      // Another writer may have picked a plan and recorded a refusal while
      // this caller was rendering. A retry of that key keeps the first plan.
      if (options.preservePlan && existing?.state === "failed" && existing.resumePlan !== null
        && (existing.chatId !== chatId || existing.resumePlan !== resumePlan))
        return { claimed: false as const, row: existing };
      if (resume && (resume.chatId !== chatId || (resumePlan !== undefined && resume.resumePlan !== resumePlan)))
        return { claimed: false as const, row: existing! };
      if (existing && !resume && !resumeUnsent && !restartUnselected && (existing.state !== "failed" || existing.messageIds.length > 0)) return { claimed: false as const, row: existing };
      if (resumeUnsent) {
        this.db.query("UPDATE sends SET retain_forever = MAX(retain_forever, ?3) WHERE caller_key=?1 AND client_request_id=?2")
          .run(callerKey, clientRequestId, options.retainForever ? 1 : 0);
        return { claimed: true as const, resume: existing! };
      }
      this.db.query(`
        INSERT INTO sends (caller_key, client_request_id, state, chat_id, created_at, resume_plan, retain_forever) VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6)
        ON CONFLICT(caller_key, client_request_id) DO UPDATE SET state = 'pending', chat_id = ?3, error_code = NULL,
          message_ids = CASE WHEN sends.error_code = 'rate_limited' THEN sends.message_ids ELSE '[]' END,
          parts = CASE WHEN sends.error_code = 'rate_limited' THEN sends.parts ELSE 0 END,
          bot_id = CASE WHEN sends.error_code = 'rate_limited' THEN sends.bot_id ELSE NULL END,
          bot_identity = CASE WHEN sends.error_code = 'rate_limited' THEN sends.bot_identity ELSE NULL END,
          clone_sender_id = CASE WHEN sends.error_code = 'rate_limited' THEN sends.clone_sender_id ELSE NULL END,
          attempts = CASE WHEN sends.error_code = 'rate_limited' THEN sends.attempts ELSE '[]' END,
          clone_keys = CASE WHEN sends.error_code = 'rate_limited' THEN sends.clone_keys ELSE '{}' END,
          resume_plan = CASE WHEN sends.error_code = 'rate_limited' THEN sends.resume_plan ELSE excluded.resume_plan END,
          clone_dispatch_started = 0, retain_forever = MAX(sends.retain_forever, excluded.retain_forever)
      `).run(callerKey, clientRequestId, chatId, now.toISOString(), resumePlan ?? null, options.retainForever ? 1 : 0);
      return { claimed: true as const, ...(resume ? { resume } : {}) };
    });
  }

  /** Poll-loop claims use the zero-wait outbound connection and its bounded
   * asynchronous lock retry, never this store's five-second SQLite wait. */
  async claimSendAsync(callerKey: string, clientRequestId: string, chatId: string, now: Date): Promise<boolean> {
    const deadline = Date.now() + 1000;
    for (;;) {
      try {
        return await outboundState(this.filename, true, db => {
          const row = db.query<{ state: string; message_ids: string }, [string, string]>(
            "SELECT state, message_ids FROM sends WHERE caller_key=? AND client_request_id=?").get(callerKey, clientRequestId);
          let hasMessages = false;
          try { hasMessages = row ? (parseSqliteJson(row.message_ids, db) as unknown[]).length > 0 : false; } catch { hasMessages = true; }
          if (row && (row.state !== "failed" || hasMessages)) return false;
          db.query(`INSERT INTO sends (caller_key, client_request_id, state, chat_id, created_at)
            VALUES (?1, ?2, 'pending', ?3, ?4)
            ON CONFLICT(caller_key, client_request_id) DO UPDATE SET state='pending', chat_id=?3, error_code=NULL,
              message_ids='[]', parts=0, bot_id=NULL, bot_identity=NULL, clone_sender_id=NULL, resume_plan=NULL, attempts='[]', clone_keys='{}'`)
            .run(callerKey, clientRequestId, chatId, now.toISOString());
          return true;
        });
      } catch (error) {
        const busy = /SQLITE_BUSY|database is locked|database table is locked/i.test(String((error as Error)?.message ?? error));
        if (!busy || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(20, deadline - Date.now())));
      }
    }
  }

  /** How many send rows one caller key opened after `since`, and the earliest
      of them: the alert route's rate bound, which a restart cannot reset. */
  sendsSince(callerKey: string, since: Date): { count: number; earliest: string | null } {
    const row = this.db.query<{ count: number; earliest: string | null }, [string, string]>(
      "SELECT COUNT(*) AS count, MIN(created_at) AS earliest FROM sends WHERE caller_key = ?1 AND created_at > ?2",
    ).get(callerKey, since.toISOString());
    return { count: row?.count ?? 0, earliest: row?.earliest ?? null };
  }

  sendRow(callerKey: string, clientRequestId: string): SendRow | null {
    const row = this.db.query<{ state: string; chat_id: string; message_ids: string; parts: number; sent_at: string | null; error_code: string | null; bot_id: string | null; bot_identity: string | null; clone_sender_id: string | null; resume_plan: string | null; attempts: string; clone_dispatch_started: number; clone_keys: string }, [string, string]>(
      "SELECT state, chat_id, message_ids, parts, sent_at, error_code, bot_id, bot_identity, clone_sender_id, resume_plan, attempts, clone_dispatch_started, clone_keys FROM sends WHERE caller_key = ?1 AND client_request_id = ?2",
    ).get(callerKey, clientRequestId);
    if (!row) return null;
    let messageIds: number[] = [];
    try { messageIds = (parseSqliteJson(row.message_ids, this.db) as unknown[]).filter((value): value is number => Number.isSafeInteger(value)); } catch { /* none */ }
    return { botId: row.bot_id, botIdentity: row.bot_identity ? parseSqliteJson(row.bot_identity, this.db) as SendRow["botIdentity"] : null,
      cloneSenderId: row.clone_sender_id, resumePlan: row.resume_plan, attempts: parseSqliteJson(row.attempts, this.db) as SendRow["attempts"],
      state: row.state as SendRow["state"], chatId: row.chat_id, messageIds, parts: row.parts, sentAt: row.sent_at, errorCode: row.error_code,
      cloneDispatchStarted: row.clone_dispatch_started !== 0, cloneKeys: parseSqliteJson(row.clone_keys, this.db) as Record<string, string> };
  }

  retainSendForever(callerKey: string, clientRequestId: string): void {
    this.db.query("UPDATE sends SET retain_forever=1 WHERE caller_key=?1 AND client_request_id=?2").run(callerKey, clientRequestId);
  }

  /** Identifies settled legacy receipts so callers can preserve them while
      moving text and media sends into separate key namespaces. Whatever
      Telegram made of a sent photo, its receipt is a media receipt. */
  sendKind(callerKey: string, clientRequestId: string): "text" | "media" | null {
    const row = this.sendRow(callerKey, clientRequestId);
    if (!row?.messageIds.length) return null;
    const query = this.db.query<{ kind: string }, [string, number]>(
      "SELECT kind FROM messages WHERE chat_id = ?1 AND message_id = ?2",
    );
    for (const id of row.messageIds) {
      const kind = query.get(row.chatId, id)?.kind;
      if (kind === "text") return "text";
      if (MEDIA_KINDS.some(media => media === kind)) return "media";
    }
    return null;
  }

  sentMessages(chatId: string, ids: readonly number[]): Array<{ messageId: number; date: number; text: string | null; replyToMessageId: number | null; topicId: number | null }> {
    const query = this.db.query<{ message_id: number; date: number; text: string | null; reply_to_message_id: number | null; topic_id: number | null }, [string, number]>(
      "SELECT message_id, date, text, reply_to_message_id, topic_id FROM messages WHERE chat_id=? AND message_id=? AND direction='out'");
    return ids.flatMap(id => {
      const row = query.get(chatId, id);
      return row ? [{ messageId: row.message_id, date: row.date, text: row.text, replyToMessageId: row.reply_to_message_id, topicId: row.topic_id }] : [];
    });
  }

  /** Opens the audit row of an operator-ordered secret delivery before the
      file leaves; a retry of the same key starts it again. */
  beginSecretDelivery(row: Omit<SecretDeliveryRow, "state" | "messageId" | "sentAt" | "errorCode">): void {
    this.db.query(`INSERT INTO secret_deliveries (caller_key, client_request_id, state, ordered_by, order_via, order_quote,
        sent_by, secret_class, chat_id, created_at) VALUES (?1, ?2, 'pending', ?3, ?4, ?5, ?6, ?7, ?8, ?9)
      ON CONFLICT(caller_key, client_request_id) DO UPDATE SET state='pending', ordered_by=?3, order_via=?4, order_quote=?5,
        sent_by=?6, secret_class=?7, chat_id=?8, created_at=?9, message_id=NULL, sent_at=NULL, error_code=NULL`)
      .run(row.callerKey, row.clientRequestId, row.orderedBy, row.orderVia, row.orderQuote, row.sentBy, row.secretClass, row.chatId, row.createdAt);
  }

  /** A definite refusal: nothing was posted. An unconfirmed send stays pending. */
  refuseSecretDelivery(callerKey: string, clientRequestId: string, errorCode: string): void {
    this.db.query("UPDATE secret_deliveries SET state='refused', error_code=?3 WHERE caller_key=?1 AND client_request_id=?2 AND state='pending'")
      .run(callerKey, clientRequestId, errorCode);
  }

  /** Every audit row, newest first. */
  secretDeliveries(): SecretDeliveryRow[] {
    return this.db.query<{ caller_key: string; client_request_id: string; state: string; ordered_by: string; order_via: string;
      order_quote: string; sent_by: string; secret_class: string | null; chat_id: string; message_id: number | null;
      created_at: string; sent_at: string | null; error_code: string | null }, []>(
      "SELECT * FROM secret_deliveries ORDER BY created_at DESC, client_request_id").all().map(row => ({
      callerKey: row.caller_key, clientRequestId: row.client_request_id, state: row.state as SecretDeliveryRow["state"],
      orderedBy: row.ordered_by as SecretDeliveryRow["orderedBy"], orderVia: row.order_via as SecretDeliveryRow["orderVia"],
      orderQuote: row.order_quote, sentBy: row.sent_by, secretClass: row.secret_class, chatId: row.chat_id,
      messageId: row.message_id, createdAt: row.created_at, sentAt: row.sent_at, errorCode: row.error_code,
    }));
  }

  failSend(callerKey: string, clientRequestId: string, errorCode: string, sentMessageIds: readonly number[], parts?: number): void {
    this.db.query("UPDATE sends SET state='failed', error_code=?3, message_ids=?4, parts=COALESCE(?5, parts) WHERE caller_key=?1 AND client_request_id=?2")
      .run(callerKey, clientRequestId, errorCode, JSON.stringify(sentMessageIds), parts ?? null);
  }

  /** Poll-loop settlement retries SQLite contention asynchronously. */
  async failSendAsync(callerKey: string, clientRequestId: string, errorCode: string, sentMessageIds: readonly number[], parts?: number): Promise<void> {
    const deadline = Date.now() + 1000;
    for (;;) {
      try {
        await outboundState(this.filename, true, db => {
          db.query("UPDATE sends SET state='failed', error_code=?3, message_ids=?4, parts=COALESCE(?5, parts) WHERE caller_key=?1 AND client_request_id=?2")
            .run(callerKey, clientRequestId, errorCode, JSON.stringify(sentMessageIds), parts ?? null);
        });
        return;
      } catch (error) {
        const busy = /SQLITE_BUSY|database is locked|database table is locked/i.test(String((error as Error)?.message ?? error));
        if (!busy || Date.now() >= deadline) throw error;
        await new Promise(resolve => setTimeout(resolve, Math.min(20, deadline - Date.now())));
      }
    }
  }

  /** Retains confirmed album items in reply history while the overall claim stays unresolved. */
  recordConfirmedPrefix(input: { callerKey: string; clientRequestId: string; chatId: string; conversationId: string | null;
    sent: Array<{ messageId: number; date: number; text: string | null; replyToMessageId: number | null; topicId: number | null; kind?: "text" | TelegramMediaKind; filename?: string }> }): void {
    this.transaction(() => {
      const insert = this.db.query(`INSERT OR REPLACE INTO messages
        (chat_id, message_id, direction, date, kind, text, reply_to_message_id, topic_id, sent_by_conversation_id, sent_by_unidentified, file_name)
        VALUES (?1, ?2, 'out', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`);
      for (const message of input.sent) insert.run(input.chatId, message.messageId, message.date, message.kind ?? "text", message.text,
        message.replyToMessageId, message.topicId, input.conversationId, input.conversationId ? 0 : 1, message.filename ?? null);
      const existing = this.sendRow(input.callerKey, input.clientRequestId)?.messageIds ?? [];
      const ids = [...new Set([...existing, ...input.sent.map(message => message.messageId)])];
      this.db.query("UPDATE sends SET chat_id=?, message_ids=?, parts=? WHERE caller_key=? AND client_request_id=?")
        .run(input.chatId, JSON.stringify(ids), ids.length, input.callerKey, input.clientRequestId);
    });
  }

  /** Commits a confirmed prefix and its resumable refusal as one state change. */
  completePartialSend(input: Parameters<TelegramBotStore["completeSend"]>[0] & { errorCode: string }): void {
    const at = input.now.toISOString();
    this.transaction(() => {
      const insert = this.db.query(`INSERT OR REPLACE INTO messages
        (chat_id, message_id, direction, date, kind, text, reply_to_message_id, topic_id, sent_by_conversation_id, sent_by_unidentified, file_name)
        VALUES (?1, ?2, 'out', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)`);
      for (const message of input.sent) insert.run(input.chatId, message.messageId, message.date, message.kind ?? "text", message.text,
        message.replyToMessageId, message.topicId, input.conversationId, input.conversationId ? 0 : 1, message.filename ?? null);
      this.db.query("UPDATE chats SET last_post_at=?2, last_post_conversation_id=?3, last_post_unidentified=?4 WHERE chat_id=?1")
        .run(input.chatId, at, input.conversationId, input.conversationId ? 0 : 1);
      this.db.query(`UPDATE sends SET state='failed', error_code=?, chat_id=?, message_ids=?, parts=?, sent_at=NULL
        WHERE caller_key=? AND client_request_id=?`).run(input.errorCode, input.chatId,
        JSON.stringify(input.sent.map(message => message.messageId)), input.sent.length, input.callerKey, input.clientRequestId);
    });
  }

  /**
   * Settles a send and stores what went out, attributed. One transaction, so
   * the send row, the outgoing messages and the chat's last post agree.
   */
  completeSend(input: {
    callerKey: string;
    clientRequestId: string;
    chatId: string;
    conversationId: string | null;
    sent: Array<{ messageId: number; date: number; text: string | null; replyToMessageId: number | null; topicId: number | null; kind?: "text" | TelegramMediaKind; filename?: string }>;
    now: Date;
    /** Settles the send's secret-delivery audit row in the same transaction. */
    secretDelivery?: boolean;
  }): void {
    const at = input.now.toISOString();
    this.transaction(() => {
      if (input.secretDelivery) {
        const settled = this.db.query(`UPDATE secret_deliveries SET state='sent', chat_id=?3, message_id=?4, sent_at=?5
          WHERE caller_key=?1 AND client_request_id=?2 AND state='pending'`)
          .run(input.callerKey, input.clientRequestId, input.chatId, input.sent[0]?.messageId ?? null, at);
        if (settled.changes !== 1) throw new Error("the secret delivery audit row is missing");
      }
      const insert = this.db.query(`
        INSERT OR REPLACE INTO messages (chat_id, message_id, direction, date, kind, text, reply_to_message_id, topic_id, sent_by_conversation_id, sent_by_unidentified, file_name)
        VALUES (?1, ?2, 'out', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10)
      `);
      for (const message of input.sent) {
        insert.run(input.chatId, message.messageId, message.date, message.kind ?? "text", message.text, message.replyToMessageId, message.topicId, input.conversationId, input.conversationId ? 0 : 1, message.filename ?? null);
      }
      this.db.query(`
        UPDATE chats SET last_post_at = ?2, last_post_conversation_id = ?3, last_post_unidentified = ?4 WHERE chat_id = ?1
      `).run(input.chatId, at, input.conversationId, input.conversationId ? 0 : 1);
      this.db.query(`
        UPDATE sends SET state = 'sent', chat_id = ?3, message_ids = ?4, parts = ?5, sent_at = ?6 WHERE caller_key = ?1 AND client_request_id = ?2
      `).run(input.callerKey, input.clientRequestId, input.chatId, JSON.stringify(input.sent.map((message) => message.messageId)), input.sent.length, at);
    });
  }
}
