import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Database } from "bun:sqlite";

import { TelegramBotStore, type TgMessage, type TgUpdate } from "./store";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-bot-store-"));
const NOW = new Date("2026-09-24T12:00:00Z");
const T0 = Math.floor(NOW.getTime() / 1000) - 3600;

let store: TelegramBotStore;
let filename: string;
let nextUpdate = 1;

beforeEach(() => {
  filename = path.join(SANDBOX, `bot-${crypto.randomUUID()}.sqlite`);
  store = new TelegramBotStore(filename);
  nextUpdate = 1;
});
afterEach(() => store.close());
afterAll(() => fs.rmSync(SANDBOX, { recursive: true, force: true }));

/* Invented chats and people; none of these ids exists. */
const TEAM = { id: -1000000000101, type: "supergroup", title: "Team Reports", is_forum: false };
const OLD_GROUP = { id: -500000202, type: "group", title: "Old Group" };
const PRIVATE = { id: 700000303, type: "private", first_name: "Person", last_name: "A", username: "person_a" };
const CHANNEL = { id: -1000000000404, type: "channel", title: "Announcements" };
const PERSON_B = { id: 700000505, first_name: "Person", last_name: "B", username: "person_b" };

function message(chat: object, messageId: number, date: number, extra: Partial<TgMessage> = {}): TgMessage {
  return { message_id: messageId, date, chat: chat as TgMessage["chat"], from: PERSON_B, text: `message ${messageId}`, ...extra };
}

function update(fields: Omit<TgUpdate, "update_id">): TgUpdate {
  return { update_id: nextUpdate++, ...fields };
}

test("the store file is owner-only before SQLite writes to it", () => {
  expect(fs.statSync(filename).mode & 0o777).toBe(0o600);
});

test("poll-loop send claim retries a held SQLite writer asynchronously without blocking its heartbeat", async () => {
  const writer = new Database(filename, { strict: true });
  writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  let beats = 0;
  const heartbeat = setInterval(() => { beats++; }, 2);
  const claim = store.claimSendAsync("team-sign-in", "heartbeat-claim", String(PRIVATE.id), NOW);
  try {
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(beats).toBeGreaterThan(2);
    writer.exec("COMMIT");
    expect(await claim).toBe(true);
  } finally {
    clearInterval(heartbeat);
    if (writer.inTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
});

test("poll-loop refusal settlement retries a held SQLite writer without blocking its heartbeat", async () => {
  expect(store.claimSend("team-sign-in", "heartbeat-failure", String(PRIVATE.id), NOW)).toMatchObject({ claimed: true });
  const writer = new Database(filename, { strict: true });
  writer.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
  let beats = 0;
  const heartbeat = setInterval(() => { beats++; }, 2);
  const failed = store.failSendAsync("team-sign-in", "heartbeat-failure", "rate_limited", []);
  try {
    await new Promise(resolve => setTimeout(resolve, 35));
    expect(beats).toBeGreaterThan(2);
    writer.exec("COMMIT");
    await failed;
    expect(store.sendRow("team-sign-in", "heartbeat-failure")).toMatchObject({ state: "failed", errorCode: "rate_limited" });
  } finally {
    clearInterval(heartbeat);
    if (writer.inTransaction) writer.exec("ROLLBACK");
    writer.close();
  }
});

test("confirmed partial send commits its messages and resumable failed state atomically", () => {
  store.claimSend("review", "partial", String(TEAM.id), NOW, "fixed-plan");
  store.completePartialSend({ callerKey: "review", clientRequestId: "partial", chatId: String(TEAM.id), conversationId: null,
    now: NOW, errorCode: "rate_limited", sent: [{ messageId: 88, date: T0, text: "prefix", replyToMessageId: null, topicId: null }] });
  expect(store.sendRow("review", "partial")).toMatchObject({ state: "failed", errorCode: "rate_limited", messageIds: [88], parts: 1 });
  expect(store.sentMessages(String(TEAM.id), [88])).toHaveLength(1);
  expect(store.claimSend("review", "partial", String(TEAM.id), NOW, "fixed-plan")).toMatchObject({ claimed: true, resume: { messageIds: [88] } });
  expect(store.claimSend("review", "partial", String(OLD_GROUP.id), NOW, "fixed-plan")).toMatchObject({ claimed: false });
});

test("message intake: chats appear from what the bot sees, texts, captions and media kinds are kept", () => {
  const applied = store.applyUpdates([
    update({ message: message(TEAM, 10, T0) }),
    update({ message: message(TEAM, 11, T0 + 1, { text: undefined, caption: "a chart", photo: [{}] }) }),
    update({ message: message(TEAM, 12, T0 + 2, { text: undefined, sticker: {} }) }),
    update({ message: message(PRIVATE, 1, T0 + 3, { from: { id: PRIVATE.id, first_name: "Person", last_name: "A", username: "person_a" } }) }),
    update({ channel_post: message(CHANNEL, 5, T0 + 4, { from: undefined, sender_chat: CHANNEL as TgMessage["chat"] }) }),
  ], NOW);
  expect(applied.maxUpdateId).toBe(5);
  expect(applied.touched.sort()).toEqual([String(CHANNEL.id), String(PRIVATE.id), String(TEAM.id)].sort());
  /* Group and channel have no membership event yet; a private chat is one the
     user opened, so the bot is in it. */
  expect(applied.needsMembership.sort()).toEqual([String(CHANNEL.id), String(TEAM.id)].sort());
  expect(store.chat(String(PRIVATE.id))).toMatchObject({ type: "private", title: "Person A", botStatus: "member" });

  const page = store.messagesPage(String(TEAM.id), { limit: 10, maxChars: 1000 });
  expect(page.messages.map((row) => [row.messageId, row.kind, row.text])).toEqual([
    [12, "sticker", null],
    [11, "photo", "a chart"],
    [10, "text", "message 10"],
  ]);
  expect(page.messages[0]!.from).toEqual({ name: "Person B", username: "person_b" });
  const channel = store.messagesPage(String(CHANNEL.id), { limit: 10, maxChars: 1000 });
  expect(channel.messages[0]!.from).toBeNull();
});

test("edits update the stored text in place; a redelivered batch changes nothing", () => {
  const batch = [
    update({ message: message(TEAM, 20, T0) }),
    update({ message: message(TEAM, 21, T0 + 1, { reply_to_message: { message_id: 20 } }) }),
  ];
  store.applyUpdates(batch, NOW);
  store.applyUpdates([update({ edited_message: message(TEAM, 20, T0, { text: "fixed", edit_date: T0 + 60 }) })], NOW);
  store.applyUpdates(batch, NOW);
  const page = store.messagesPage(String(TEAM.id), { limit: 10, maxChars: 1000 });
  expect(page.messages.map((row) => row.messageId)).toEqual([21, 20]);
  expect(page.messages[1]).toMatchObject({ text: "fixed", editedAt: new Date((T0 + 60) * 1000).toISOString() });
  expect(page.messages[0]!.replyToMessageId).toBe(20);
  expect(store.chat(String(TEAM.id))!.storedMessages).toBe(2);
});

test("forum topics: the topic is kept, and the topic opener is not a reply", () => {
  store.applyUpdates([update({ message: message({ ...TEAM, is_forum: true }, 30, T0, { is_topic_message: true, message_thread_id: 7, reply_to_message: { message_id: 7 } }) })], NOW);
  const row = store.messagesPage(String(TEAM.id), { limit: 1, maxChars: 1000 }).messages[0]!;
  expect(row).toMatchObject({ topicId: 7, replyToMessageId: null });
  expect(store.chat(String(TEAM.id))!.isForum).toBe(true);
});

test("forum knowledge survives discovery, reopening and legacy rows", () => {
  const discovered = { id: TEAM.id, type: TEAM.type, title: TEAM.title };
  store.recordLookedUpChat(discovered, null, NOW);
  expect(store.chat(String(TEAM.id))?.isForum).toBeNull();
  for (const forum of [true, false]) {
    store.recordLookedUpChat({ ...discovered, is_forum: forum }, "member", NOW);
    store.recordLookedUpChat(discovered, null, NOW);
    store.close();
    store = new TelegramBotStore(filename);
    expect(store.chat(String(TEAM.id))?.isForum).toBe(forum);
  }
  // Old writers stored both absent and false as zero. Only true is proof.
  store.postingState(db => db.exec("ALTER TABLE chats DROP COLUMN forum_known"));
  store.close();
  store = new TelegramBotStore(filename);
  expect(store.chat(String(TEAM.id))?.isForum).toBeNull();
  store.recordLookedUpChat({ ...discovered, is_forum: true }, null, NOW);
  store.postingState(db => db.exec("ALTER TABLE chats DROP COLUMN forum_known"));
  store.close();
  store = new TelegramBotStore(filename);
  expect(store.chat(String(TEAM.id))?.isForum).toBe(true);
});

test("my_chat_member: added, promoted, kicked — the bot learns its own status in each chat", () => {
  const membership = (status: string) => update({ my_chat_member: { chat: TEAM as TgMessage["chat"], date: T0, new_chat_member: { status } } });
  let applied = store.applyUpdates([membership("member")], NOW);
  expect(applied.needsMembership).toEqual([]);
  expect(store.chat(String(TEAM.id))).toMatchObject({ botStatus: "member", title: "Team Reports" });
  store.applyUpdates([membership("administrator")], NOW);
  expect(store.chat(String(TEAM.id))!.botStatus).toBe("administrator");
  applied = store.applyUpdates([membership("kicked")], NOW);
  expect(store.chat(String(TEAM.id))!.botStatus).toBe("kicked");
  /* A redelivered older message does not undo a block in a private chat. */
  store.applyUpdates([update({ my_chat_member: { chat: PRIVATE as TgMessage["chat"], date: T0, new_chat_member: { status: "kicked" } } })], NOW);
  store.applyUpdates([update({ message: message(PRIVATE, 2, T0) })], NOW);
  expect(store.chat(String(PRIVATE.id))!.botStatus).toBe("kicked");
});

test("a group upgraded to a supergroup keeps its alias, allowlist flag and messages under the new id", () => {
  store.applyUpdates([update({ message: message(OLD_GROUP, 40, T0) })], NOW);
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "ops", postAllowed: true })).toBe("ok");
  const NEW_ID = -1000000000606;
  const applied = store.applyUpdates([
    update({ message: message(OLD_GROUP, 41, T0 + 1, { text: undefined, migrate_to_chat_id: NEW_ID }) }),
  ], NOW);
  expect(applied.touched).toEqual([String(NEW_ID)]);
  expect(store.chat(String(OLD_GROUP.id))).toBeNull();
  expect(store.resolveChat("ops")).toMatchObject({ chatId: String(NEW_ID), type: "supergroup", alias: "ops", postAllowed: true, storedMessages: 2 });

  /* The service's migrate path, when the new chat already exists. */
  store.applyUpdates([update({ message: message(TEAM, 1, T0) })], NOW);
  store.migrateChat(String(NEW_ID), String(TEAM.id));
  expect(store.resolveChat("ops")).toMatchObject({ chatId: String(TEAM.id), postAllowed: true, storedMessages: 3 });
});

test("retention keeps the newest messages per chat and nothing older than the horizon", () => {
  const old = T0 - 40 * 86_400;
  store.applyUpdates([
    update({ message: message(TEAM, 1, old) }),
    ...[2, 3, 4, 5, 6].map((id) => update({ message: message(TEAM, id, T0 + id) })),
    update({ message: message(PRIVATE, 1, old) }),
  ], NOW);
  store.retain([String(TEAM.id)], NOW, { messages: 3, days: 30 });
  expect(store.messagesPage(String(TEAM.id), { limit: 10, maxChars: 1000 }).messages.map((row) => row.messageId)).toEqual([6, 5, 4]);
  /* Only touched chats are pruned in a round. */
  expect(store.chat(String(PRIVATE.id))!.storedMessages).toBe(1);
  store.retain([String(PRIVATE.id)], NOW);
  expect(store.chat(String(PRIVATE.id))!.storedMessages).toBe(0);
});

test("seat notice receipts survive send-history expiry while ordinary receipts are pruned", () => {
  const created = new Date(NOW.getTime() - 40 * 86_400_000);
  store.claimSend("prototype-review", "old-seat-notice", String(PRIVATE.id), created, "notice", { retainForever: true });
  store.completeSend({ callerKey: "prototype-review", clientRequestId: "old-seat-notice", chatId: String(PRIVATE.id),
    conversationId: null, sent: [{ messageId: 91, date: T0, text: "notice", replyToMessageId: null, topicId: null }], now: created });
  store.claimSend("prototype-review", "old-review", String(PRIVATE.id), created, "review");
  store.completeSend({ callerKey: "prototype-review", clientRequestId: "old-review", chatId: String(PRIVATE.id),
    conversationId: null, sent: [{ messageId: 92, date: T0 + 1, text: "review", replyToMessageId: null, topicId: null }], now: created });

  store.retain([], NOW, { messages: 10, days: 30 });

  expect(store.sendRow("prototype-review", "old-seat-notice")).toMatchObject({ state: "sent", messageIds: [91] });
  expect(store.sendRow("prototype-review", "old-review")).toBeNull();
});

test("a clone claim retries after restart only when dispatch never began", () => {
  store.claimSend("prototype-review", "pre-dispatch", String(PRIVATE.id), NOW, "same payload", { retainForever: true });
  store.postingState(db => db.query("UPDATE sends SET clone_dispatch_started=1 WHERE caller_key=? AND client_request_id=?")
    .run("prototype-review", "pre-dispatch"));
  expect(store.claimSend("prototype-review", "pre-dispatch", String(PRIVATE.id), NOW, "same payload",
    { retryUnsentPending: true, retainForever: true })).toMatchObject({ claimed: false, row: { cloneDispatchStarted: true } });

  store.claimSend("prototype-review", "unselected", String(PRIVATE.id), NOW, "same payload", { retainForever: true });
  store.close();
  store = new TelegramBotStore(filename);
  expect(store.claimSend("prototype-review", "unselected", String(PRIVATE.id), NOW, "same payload",
    { retryUnsentPending: true, retainForever: true })).toEqual({ claimed: true });
  expect(store.sendRow("prototype-review", "unselected")).toMatchObject({ state: "pending", botId: null,
    cloneSenderId: null, cloneDispatchStarted: false });

  store.claimSend("prototype-review", "selected-before-dispatch", String(PRIVATE.id), NOW, "same payload", { retainForever: true });
  store.postingState(db => db.query("UPDATE sends SET bot_id='clone:relay:target', clone_sender_id='sender' WHERE caller_key=? AND client_request_id=?")
    .run("prototype-review", "selected-before-dispatch"));
  expect(store.claimSend("prototype-review", "selected-before-dispatch", String(PRIVATE.id), NOW, "same payload",
    { retryUnsentPending: true, retainForever: true })).toMatchObject({ claimed: true, resume: { cloneDispatchStarted: false, botId: "clone:relay:target" } });
});

test("paging is newest first, and the cursor stays stable while new messages arrive", () => {
  store.applyUpdates([1, 2, 3, 4, 5].map((id) => update({ message: message(TEAM, id, T0 + id) })), NOW);
  const first = store.messagesPage(String(TEAM.id), { limit: 2, maxChars: 1000 });
  expect(first.messages.map((row) => row.messageId)).toEqual([5, 4]);
  expect(first.hasMore).toBe(true);
  store.applyUpdates([6, 7].map((id) => update({ message: message(TEAM, id, T0 + id) })), NOW);
  const second = store.messagesPage(String(TEAM.id), { limit: 2, maxChars: 1000, cursor: first.nextCursor! });
  expect(second.messages.map((row) => row.messageId)).toEqual([3, 2]);
  const third = store.messagesPage(String(TEAM.id), { limit: 2, maxChars: 1000, cursor: second.nextCursor! });
  expect(third.messages.map((row) => row.messageId)).toEqual([1]);
  expect(third).toMatchObject({ hasMore: false, nextCursor: null, storedSince: new Date((T0 + 1) * 1000).toISOString() });
  /* Same-second messages order by id. */
  store.applyUpdates([update({ message: message(TEAM, 9, T0 + 7) })], NOW);
  expect(store.messagesPage(String(TEAM.id), { limit: 3, maxChars: 1000 }).messages.map((row) => row.messageId)).toEqual([9, 7, 6]);
});

test("since bounds the page inclusively, and maxChars truncates with a flag", () => {
  store.applyUpdates([
    update({ message: message(TEAM, 1, T0) }),
    update({ message: message(TEAM, 2, T0 + 10, { text: "a".repeat(50) }) }),
  ], NOW);
  const page = store.messagesPage(String(TEAM.id), { limit: 10, maxChars: 20, since: T0 + 10 });
  expect(page.messages).toHaveLength(1);
  expect(page.messages[0]).toMatchObject({ messageId: 2, text: "a".repeat(20), truncated: true });
});

test("aliases are lowercase and unique, and clearing one with posting off removes it", () => {
  store.applyUpdates([update({ message: message(TEAM, 1, T0) }), update({ message: message(OLD_GROUP, 1, T0) })], NOW);
  expect(store.setChatSettings(String(TEAM.id), { alias: "Team-Reports", postAllowed: true })).toBe("ok");
  expect(store.resolveChat("TEAM-reports")).toMatchObject({ chatId: String(TEAM.id), alias: "team-reports", postAllowed: true });
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "team-reports", postAllowed: true })).toBe("alias_taken");
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "no spaces", postAllowed: true })).toBe("alias_invalid");
  /* Digits alone would read as a chat id, and capture the chat that has it. */
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "700000303", postAllowed: true })).toBe("alias_invalid");
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "2026", postAllowed: false })).toBe("alias_invalid");
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "q3-2026", postAllowed: false })).toBe("ok");
  expect(store.setChatSettings("-42", { alias: "ghost", postAllowed: true })).toBe("chat_unknown");
  expect(store.setChatSettings(String(TEAM.id), { alias: "", postAllowed: false })).toBe("ok");
  expect(store.chat(String(TEAM.id))).toMatchObject({ alias: null, postAllowed: false });
});

test("posting switched on with no alias assigns one from the title, numbered while taken", () => {
  const OTHER = { id: -500000303, type: "group", title: "Team Reports" };
  const NO_LATIN = { id: -500000404, type: "group", title: "Реліз" };
  store.applyUpdates([update({ message: message(TEAM, 1, T0) }), update({ message: message(OTHER, 1, T0) }), update({ message: message(NO_LATIN, 1, T0) })], NOW);
  expect(store.setChatSettings(String(TEAM.id), { alias: null, postAllowed: true })).toBe("ok");
  expect(store.chat(String(TEAM.id))).toMatchObject({ alias: "team-reports", postAllowed: true });
  /* The same title: the suggestion is taken, so a number follows. */
  expect(store.setChatSettings(String(OTHER.id), { alias: "", postAllowed: true })).toBe("ok");
  expect(store.chat(String(OTHER.id))).toMatchObject({ alias: "team-reports-2", postAllowed: true });
  /* A title that suggests nothing falls back to the chat id's tail. */
  expect(store.setChatSettings(String(NO_LATIN.id), { alias: null, postAllowed: true })).toBe("ok");
  expect(store.chat(String(NO_LATIN.id))).toMatchObject({ alias: "chat-000404", postAllowed: true });
  expect(store.resolveChat("chat-000404")?.chatId).toBe(String(NO_LATIN.id));
});

test("clearing the alias while posting is on names the chat again and keeps posting on; other chats keep what they have", () => {
  store.applyUpdates([update({ message: message(TEAM, 1, T0) }), update({ message: message(OLD_GROUP, 1, T0) })], NOW);
  expect(store.setChatSettings(String(TEAM.id), { alias: "weekly", postAllowed: true })).toBe("ok");
  expect(store.setChatSettings(String(OLD_GROUP.id), { alias: "old-one", postAllowed: true })).toBe("ok");
  expect(store.setChatSettings(String(TEAM.id), { alias: "", postAllowed: true })).toBe("ok");
  expect(store.chat(String(TEAM.id))).toMatchObject({ alias: "team-reports", postAllowed: true });
  expect(store.chat(String(OLD_GROUP.id))).toMatchObject({ alias: "old-one", postAllowed: true });
  /* Unchanged chats are not renamed when someone else's switch is turned on. */
  expect(store.setChatSettings(String(TEAM.id), { alias: "", postAllowed: true })).toBe("ok");
  expect(store.chat(String(TEAM.id))).toMatchObject({ alias: "team-reports", postAllowed: true });
});

test("a send key is claimed once; a failed attempt can be claimed again", () => {
  store.applyUpdates([update({ message: message(TEAM, 1, T0) })], NOW);
  expect(store.claimSend("conversation_a", "req-1", String(TEAM.id), NOW)).toEqual({ claimed: true });
  expect(store.claimSend("conversation_a", "req-1", String(TEAM.id), NOW)).toMatchObject({ claimed: false, row: { state: "pending" } });
  /* Keys are per caller. */
  expect(store.claimSend("conversation_b", "req-1", String(TEAM.id), NOW)).toEqual({ claimed: true });
  store.failSend("conversation_b", "req-1", "rate_limited", []);
  expect(store.claimSend("conversation_b", "req-1", String(TEAM.id), NOW)).toEqual({ claimed: true });
});

/* ---- who agents may write to ---------------------------------------------- */

test("a store written before private chats opened keeps its blocks and opens the rest, across restarts and later messages", () => {
  const named = { id: 700000311, type: "private", first_name: "Person", last_name: "Named" };
  const blocked = { id: 700000312, type: "private", first_name: "Person", last_name: "Blocked" };
  store.applyUpdates([PRIVATE, named, blocked, TEAM, OLD_GROUP, CHANNEL].map((chat, index) => update({ message: message(chat, index + 1, T0 + index) })), NOW);
  /* The rows as the release before wrote them: alias and flag, nothing else. */
  const old = new Database(filename, { strict: true });
  old.query("UPDATE chats SET alias='named', post_allowed=1 WHERE chat_id=?").run(String(named.id));
  old.query("UPDATE chats SET alias='blocked', post_allowed=0 WHERE chat_id=?").run(String(blocked.id));
  old.query("UPDATE chats SET alias='ops', post_allowed=0 WHERE chat_id=?").run(String(OLD_GROUP.id));
  old.query("UPDATE chats SET alias='news', post_allowed=1 WHERE chat_id=?").run(String(CHANNEL.id));
  old.close();
  const allowed = () => Object.fromEntries(store.chats().map(chat => [chat.chatId, chat.postAllowed]));
  const expected = { [PRIVATE.id]: true, [named.id]: true, [blocked.id]: false, [TEAM.id]: false, [OLD_GROUP.id]: false, [CHANNEL.id]: true };
  const reopen = () => { store.close(); store = new TelegramBotStore(filename); };

  reopen();
  expect(allowed()).toEqual(expected);
  store.applyUpdates([update({ message: message(blocked, 50, T0 + 50) }), update({ message: message(PRIVATE, 51, T0 + 51) })], NOW);
  store.recordLookedUpChat(blocked, null, NOW);
  reopen();
  expect(allowed()).toEqual(expected);
});

test("turning a private chat off always leaves a mark that survives, and turning it on clears the block", () => {
  store.applyUpdates([update({ message: message(PRIVATE, 1, T0) }), update({ message: message(TEAM, 2, T0) })], NOW);
  const id = String(PRIVATE.id);
  expect(store.chat(id)).toMatchObject({ alias: null, postAllowed: true });
  expect(store.setChatSettings(id, { alias: "", postAllowed: false })).toBe("ok");
  expect(store.chat(id)).toMatchObject({ alias: "person-a", postAllowed: false });
  /* Off again with an empty name neither drops the name nor the block. */
  expect(store.setChatSettings(id, { alias: "", postAllowed: false })).toBe("ok");
  store.applyUpdates([update({ message: message(PRIVATE, 3, T0 + 5) })], NOW);
  expect(store.chat(id)).toMatchObject({ alias: "person-a", postAllowed: false });
  expect(store.setChatSettings(id, { alias: "", postAllowed: true })).toBe("ok");
  expect(store.chat(id)).toMatchObject({ alias: "person-a", postAllowed: true });
  /* A group with no name and no permission stays refused. */
  expect(store.chat(String(TEAM.id))).toMatchObject({ alias: null, postAllowed: false });
});
