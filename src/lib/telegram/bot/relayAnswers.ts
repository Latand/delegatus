import { createHash } from "node:crypto";
import fs from "node:fs";
import type { Database } from "bun:sqlite";
import type { TelegramRelayAnswerSender } from "./contracts";
import { outboundState } from "./outbound";

/**
 * External relay answers in the bot store.
 *
 * The relay service posts a relay answer into Telegram itself, so no
 * `telegram_bot_send` path records it. This module writes that answer into the
 * same `messages` table `telegram_bot_messages` reads, attributed to the relay
 * request and the answering conversation, and reads the newest outbound rows
 * across every chat for the next relay answerer.
 *
 * A completion acknowledgement carries no Telegram message id. Such a row gets
 * a negative id derived from the request (Telegram ids are positive), which the
 * message view shows as `messageId: null`. When a delivery does return ids (a
 * late answer sent as the clone), those rows replace the placeholder.
 */

export type RelayAnswerSender = Omit<TelegramRelayAnswerSender, "kind">;
export type RelayAnswerPart = {
  /** Telegram's id, or null when the service did not return one. */
  messageId: number | null;
  kind: "text" | "photo" | "document" | "video" | "audio";
  text: string | null;
  filename?: string | null;
};
export type RelayAnswerPost = {
  chatId: string;
  sender: RelayAnswerSender;
  conversationId: string | null;
  /** Seconds since the epoch: when the delivery was accepted. */
  date: number;
  topicId: number | null;
  replyToMessageId: number | null;
  parts: readonly RelayAnswerPart[];
};
export type RelayAnswerRecordResult = "recorded" | "already_recorded" | "chat_not_covered" | "no_store";

const senderKey = (sender: RelayAnswerSender) => JSON.stringify(["relay_answerer", sender.relayId, sender.targetId, sender.requestId]);

/** A stable negative id per relay answer part, below every Telegram id. */
export function relayAnswerPlaceholderId(sender: RelayAnswerSender, index: number): number {
  const digest = createHash("sha256").update(JSON.stringify([sender.relayId, sender.targetId, sender.requestId, index])).digest("hex");
  return -(Number.parseInt(digest.slice(0, 12), 16) + 1);
}

/** The attribution a stored row carries, or null for any other row. */
export function relayAnswerSender(raw: string | null | undefined): TelegramRelayAnswerSender | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw) as unknown;
    if (Array.isArray(value) && value.length === 4 && value[0] === "relay_answerer"
      && value.slice(1).every(part => typeof part === "string" && part.length > 0))
      return { kind: "relay_answerer", relayId: value[1], targetId: value[2], requestId: value[3] };
  } catch { /* not a relay attribution */ }
  return null;
}

function ensureRelayColumn(db: Database): void {
  const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(messages)").all().map(column => column.name));
  if (!columns.has("file_name")) db.exec("ALTER TABLE messages ADD COLUMN file_name TEXT");
  if (!columns.has("sent_by_relay")) db.exec("ALTER TABLE messages ADD COLUMN sent_by_relay TEXT");
}

const hasTable = (db: Database, name: string) => !!db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);

/**
 * Records one accepted relay answer. Only a chat the store already knows is
 * covered; a placeholder never overwrites a stored Telegram row, and repeating
 * the same request is a no-op. Uses the journal's zero-wait connection.
 */
export async function recordRelayAnswerPost(filename: string, post: RelayAnswerPost): Promise<RelayAnswerRecordResult> {
  if (!fs.existsSync(filename) || !post.parts.length) return "no_store";
  return outboundState(filename, true, db => {
    if (!hasTable(db, "messages") || !hasTable(db, "chats")) return "no_store";
    if (!db.query("SELECT 1 FROM chats WHERE chat_id=?").get(post.chatId)) return "chat_not_covered";
    ensureRelayColumn(db);
    const key = senderKey(post.sender);
    const real = post.parts.filter(part => part.messageId !== null && Number.isSafeInteger(part.messageId) && part.messageId > 0);
    const held = db.query<{ message_id: number }, [string, string]>("SELECT message_id FROM messages WHERE chat_id=? AND sent_by_relay=?")
      .all(post.chatId, key);
    if (!real.length && held.length) return "already_recorded";
    if (real.length && real.every(part => held.some(row => row.message_id === part.messageId))) return "already_recorded";
    // Delivered ids supersede the placeholder of the same answer.
    if (real.length) db.query("DELETE FROM messages WHERE chat_id=? AND sent_by_relay=? AND message_id<0").run(post.chatId, key);
    const insert = db.query(`INSERT OR REPLACE INTO messages
      (chat_id, message_id, direction, date, kind, text, reply_to_message_id, topic_id, sent_by_conversation_id, sent_by_unidentified, file_name, sent_by_relay)
      VALUES (?, ?, 'out', ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    const parts = real.length ? real : post.parts;
    parts.forEach((part, index) => insert.run(post.chatId, real.length ? part.messageId! : relayAnswerPlaceholderId(post.sender, index), post.date,
      part.kind, part.text, post.replyToMessageId, post.topicId, post.conversationId, post.conversationId ? 0 : 1, part.filename ?? null, key));
    const at = new Date(post.date * 1000).toISOString();
    db.query(`UPDATE chats SET last_post_at=?2, last_post_conversation_id=?3, last_post_unidentified=?4
      WHERE chat_id=?1 AND (last_post_at IS NULL OR last_post_at <= ?2)`).run(post.chatId, at, post.conversationId, post.conversationId ? 0 : 1);
    return "recorded";
  });
}

export type RecentOutboundRow = {
  chat: string;
  chatId: string;
  chatTitle: string;
  chatType: string;
  /** Null for a relay answer posted without a returned Telegram id. */
  messageId: number | null;
  date: string;
  kind: string;
  filename: string | null;
  text: string | null;
  truncated: boolean;
  replyToMessageId: number | null;
  sentBy: { conversationId: string | null; relayAnswer?: TelegramRelayAnswerSender };
};

/**
 * The newest outbound rows across every chat, newest first. One indexed,
 * bounded read per chat (`messages_newest`); never the whole table.
 */
export async function recentOutboundAcrossChats(filename: string, options: { since: number; limit: number; maxChars: number; maxChats?: number }): Promise<RecentOutboundRow[]> {
  if (!fs.existsSync(filename)) return [];
  return outboundState(filename, false, db => {
    if (!hasTable(db, "messages") || !hasTable(db, "chats")) return [];
    const columns = new Set(db.query<{ name: string }, []>("PRAGMA table_info(messages)").all().map(column => column.name));
    const relayColumn = columns.has("sent_by_relay");
    const fileColumn = columns.has("file_name");
    const chats = db.query<{ chat_id: string; alias: string | null; title: string; type: string }, [number]>(
      "SELECT chat_id, alias, title, type FROM chats ORDER BY COALESCE(last_post_at, '') DESC, chat_id LIMIT ?").all(options.maxChats ?? 64);
    const read = db.query<{ message_id: number; date: number; kind: string; text: string | null; reply_to_message_id: number | null;
      sent_by_conversation_id: string | null; file_name: string | null; sent_by_relay: string | null }, [string, number, number]>(`
      SELECT message_id, date, kind, text, reply_to_message_id, sent_by_conversation_id,
        ${fileColumn ? "file_name" : "NULL AS file_name"}, ${relayColumn ? "sent_by_relay" : "NULL AS sent_by_relay"}
      FROM messages WHERE chat_id = ? AND direction = 'out' AND date >= ?
      ORDER BY date DESC, message_id DESC LIMIT ?`);
    const rows: Array<RecentOutboundRow & { at: number }> = [];
    for (const chat of chats) for (const row of read.all(chat.chat_id, options.since, options.limit)) {
      const relayAnswer = relayAnswerSender(row.sent_by_relay);
      const text = row.text === null ? null : row.text.length > options.maxChars ? row.text.slice(0, options.maxChars) : row.text;
      rows.push({ at: row.date, chat: chat.alias ?? chat.chat_id, chatId: chat.chat_id, chatTitle: chat.title, chatType: chat.type,
        messageId: relayAnswer && row.message_id < 0 ? null : row.message_id, date: new Date(row.date * 1000).toISOString(),
        kind: row.kind, filename: row.file_name, text, truncated: text !== null && row.text !== null && text.length < row.text.length,
        replyToMessageId: row.reply_to_message_id,
        sentBy: { conversationId: row.sent_by_conversation_id, ...(relayAnswer ? { relayAnswer } : {}) } });
    }
    return rows.sort((a, b) => b.at - a.at || (b.messageId ?? 0) - (a.messageId ?? 0) || a.chatId.localeCompare(b.chatId))
      .slice(0, options.limit).map(({ at: _at, ...row }) => row);
  });
}
