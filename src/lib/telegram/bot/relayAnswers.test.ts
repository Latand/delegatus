import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TelegramBotStore } from "./store";
import { recentOutboundAcrossChats, recordRelayAnswerPost, relayAnswerPlaceholderId, type RelayAnswerPost } from "./relayAnswers";

const at = (minute: number) => Date.parse("2026-12-17T01:00:00Z") / 1000 + minute * 60;
let root: string;
let filename: string;
let store: TelegramBotStore;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "relay-answers-"));
  filename = path.join(root, "telegram", "bot.sqlite");
  store = new TelegramBotStore(filename);
  store.recordLookedUpChat({ id: 41, type: "private", first_name: "Owner" }, null, new Date(at(0) * 1000));
  store.recordLookedUpChat({ id: -1001234, type: "supergroup", title: "Clips" }, "member", new Date(at(0) * 1000));
});
afterEach(() => { store.close(); fs.rmSync(root, { recursive: true, force: true }); });

const sender = { relayId: "relay_a", targetId: "target_a", requestId: "request_a" };
const post = (patch: Partial<RelayAnswerPost> = {}): RelayAnswerPost => ({ chatId: "41", sender, conversationId: "conversation_answerer",
  date: at(250), topicId: null, replyToMessageId: 77, parts: [{ messageId: null, kind: "text", text: "The clips are in the group." }], ...patch });

test("a relay answer is stored as an outbound row attributed to the answerer, its conversation and its request", async () => {
  expect(await recordRelayAnswerPost(filename, post())).toBe("recorded");
  const page = store.messagesPage("41", { limit: 10, maxChars: 4000 });
  expect(page.messages).toEqual([{ messageId: null, date: new Date(at(250) * 1000).toISOString(), editedAt: null, direction: "out", from: null,
    kind: "text", text: "The clips are in the group.", truncated: false, replyToMessageId: 77, topicId: null,
    sentBy: { conversationId: "conversation_answerer", relayAnswer: { kind: "relay_answerer", relayId: "relay_a", targetId: "target_a", requestId: "request_a" } } }]);
  expect(store.chat("41")).toMatchObject({ lastPostAt: new Date(at(250) * 1000).toISOString(), lastPostConversationId: "conversation_answerer" });
});

test("repeating the same answer records nothing twice, and delivered ids replace the placeholder", async () => {
  expect(await recordRelayAnswerPost(filename, post())).toBe("recorded");
  expect(await recordRelayAnswerPost(filename, post({ date: at(260) }))).toBe("already_recorded");
  expect(store.messagesPage("41", { limit: 10, maxChars: 4000 }).messages).toHaveLength(1);
  // A late delivery sent as the clone returns Telegram's ids.
  expect(await recordRelayAnswerPost(filename, post({ parts: [{ messageId: 901, kind: "text", text: "The clips are in the group." }] }))).toBe("recorded");
  expect(await recordRelayAnswerPost(filename, post({ parts: [{ messageId: 901, kind: "text", text: "The clips are in the group." }] }))).toBe("already_recorded");
  const rows = store.messagesPage("41", { limit: 10, maxChars: 4000 }).messages;
  expect(rows.map(row => [row.messageId, row.sentBy])).toEqual([[901, { conversationId: "conversation_answerer",
    relayAnswer: { kind: "relay_answerer", relayId: "relay_a", targetId: "target_a", requestId: "request_a" } }]]);
});

test("a chat the store does not cover, a missing store and an answer without parts record nothing", async () => {
  expect(await recordRelayAnswerPost(filename, post({ chatId: "999" }))).toBe("chat_not_covered");
  expect(await recordRelayAnswerPost(path.join(root, "absent.sqlite"), post())).toBe("no_store");
  expect(await recordRelayAnswerPost(filename, post({ parts: [] }))).toBe("no_store");
  expect(store.messagesPage("41", { limit: 10, maxChars: 4000 }).messages).toEqual([]);
});

test("a placeholder id is negative, stable per request and part, and never overwrites a Telegram row", async () => {
  const id = relayAnswerPlaceholderId(sender, 0);
  expect(id).toBeLessThan(0);
  expect(relayAnswerPlaceholderId(sender, 0)).toBe(id);
  expect(relayAnswerPlaceholderId(sender, 1)).not.toBe(id);
  expect(relayAnswerPlaceholderId({ ...sender, requestId: "request_b" }, 0)).not.toBe(id);
  expect(Number.isSafeInteger(id)).toBe(true);
});

test("recent outbound rows span every chat, newest first, with kinds, filenames and senders", async () => {
  store.completeSend({ callerKey: "document:conversation_seat", clientRequestId: "clip-1", chatId: "-1001234", conversationId: "conversation_seat",
    sent: [{ messageId: 4512, date: at(1), text: "Clip one", replyToMessageId: null, topicId: null, kind: "document", filename: "clip-1.mp4" }], now: new Date(at(1) * 1000) });
  store.applyUpdates([{ update_id: 1, message: { message_id: 70, date: at(240), chat: { id: 41, type: "private", first_name: "Owner" },
    from: { id: 41, first_name: "Owner" }, text: "Were the clips sent?" } }], new Date(at(240) * 1000));
  await recordRelayAnswerPost(filename, post());
  const rows = await recentOutboundAcrossChats(filename, { since: at(0), limit: 10, maxChars: 40 });
  expect(rows.map(row => [row.chatId, row.messageId, row.kind, row.filename, row.sentBy])).toEqual([
    ["41", null, "text", null, { conversationId: "conversation_answerer", relayAnswer: { kind: "relay_answerer", relayId: "relay_a", targetId: "target_a", requestId: "request_a" } }],
    ["-1001234", 4512, "document", "clip-1.mp4", { conversationId: "conversation_seat" }],
  ]);
  expect(rows[1]).toMatchObject({ chat: "-1001234", chatTitle: "Clips", chatType: "supergroup", date: new Date(at(1) * 1000).toISOString() });
  // The window and the bound hold.
  expect((await recentOutboundAcrossChats(filename, { since: at(2), limit: 10, maxChars: 40 })).map(row => row.chatId)).toEqual(["41"]);
  expect(await recentOutboundAcrossChats(filename, { since: at(0), limit: 1, maxChars: 40 })).toHaveLength(1);
  expect(await recentOutboundAcrossChats(path.join(root, "absent.sqlite"), { since: at(0), limit: 10, maxChars: 40 })).toEqual([]);
});

test("a store written before the relay column still reads, and the first relay answer adds the column", async () => {
  store.close();
  const legacy = path.join(root, "legacy.sqlite");
  const { Database } = await import("bun:sqlite");
  const db = new Database(legacy, { create: true });
  db.exec(`CREATE TABLE chats (chat_id TEXT PRIMARY KEY, type TEXT NOT NULL, title TEXT NOT NULL, username TEXT, is_forum INTEGER NOT NULL DEFAULT 0,
    bot_status TEXT, alias TEXT UNIQUE, post_allowed INTEGER NOT NULL DEFAULT 0, first_seen_at TEXT NOT NULL, last_message_at TEXT,
    last_post_at TEXT, last_post_conversation_id TEXT, last_post_unidentified INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE messages (chat_id TEXT NOT NULL, message_id INTEGER NOT NULL, direction TEXT NOT NULL, date INTEGER NOT NULL, edited_at INTEGER,
    from_name TEXT, from_username TEXT, kind TEXT NOT NULL, text TEXT, reply_to_message_id INTEGER, topic_id INTEGER,
    sent_by_conversation_id TEXT, sent_by_unidentified INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat_id, message_id));
    INSERT INTO chats (chat_id, type, title, first_seen_at) VALUES ('41', 'private', 'Owner', '2026-12-17T01:00:00Z');
    INSERT INTO messages (chat_id, message_id, direction, date, kind, text, sent_by_conversation_id) VALUES ('41', 5, 'out', ${at(3)}, 'text', 'Earlier', 'conversation_seat');`);
  db.close();
  expect((await recentOutboundAcrossChats(legacy, { since: at(0), limit: 10, maxChars: 40 })).map(row => [row.messageId, row.filename])).toEqual([[5, null]]);
  expect(await recordRelayAnswerPost(legacy, post())).toBe("recorded");
  expect((await recentOutboundAcrossChats(legacy, { since: at(0), limit: 10, maxChars: 40 })).map(row => row.messageId)).toEqual([null, 5]);
  store = new TelegramBotStore(filename);
});
