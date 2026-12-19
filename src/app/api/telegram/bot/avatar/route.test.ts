import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

import { NextRequest } from "next/server";

/* The report-group picker's avatar route: a known chat's Telegram photo,
   read through the bot on the server and cached on disk; every other answer
   is the placeholder signal, and the token appears in none of them. Chats,
   names and images are invented. */

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-avatar-route-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { GET } = await import("./route");
const { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } = await import("@/lib/telegram/bot/service");
const { FakeBotTransport, fakeBotToken, ok, refused, unreachable } = await import("@/lib/telegram/bot/fakeTransport");
const { AVATAR_FAILURE_BACKOFF_MS, AVATAR_TTL_MS, ChatAvatarCache, setChatAvatarCacheForTests } = await import("@/lib/telegram/bot/chatAvatars");
const { ensureTelegramStateDir } = await import("@/lib/telegram/sessionStore");

const BOT_ID = 4242424;
const TOKEN = fakeBotToken(String(BOT_ID));
const TOKEN_TAIL = TOKEN.slice(TOKEN.indexOf(":") + 1);
const TEAM = { id: -1000000000101, type: "supergroup", title: "Team Reports" };
const PERSON = { id: 700000202, type: "private", first_name: "Person" };
const START = Date.parse("2026-01-01T00:00:00Z");

let transport: InstanceType<typeof FakeBotTransport>;
let service: InstanceType<typeof TelegramBotService>;
let clock: number;
let photo: Uint8Array<ArrayBuffer>;
const logged: string[] = [];
const originalConsole = { log: console.log, warn: console.warn, error: console.error, info: console.info };

function installCache() {
  setChatAvatarCacheForTests(new ChatAvatarCache({
    knownChatId: (reference) => service.knownChatId(reference),
    chatPhoto: (chatId, options) => service.chatPhoto(chatId, options),
    directory: () => ensureTelegramStateDir(true),
    now: () => clock,
  }));
}

beforeEach(async () => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  clock = START;
  transport = new FakeBotTransport();
  service = new TelegramBotService({
    ...productionTelegramBotDependencies(),
    transportFor: () => transport,
    now: () => new Date(clock),
    sleep: async () => {},
  });
  setTelegramBotServiceForTests(service);
  installCache();
  photo = Uint8Array.from(await sharp({ create: { width: 160, height: 160, channels: 3, background: { r: 40, g: 120, b: 200 } } }).jpeg().toBuffer());
  transport.script("getMe", ok({ id: BOT_ID, is_bot: true, first_name: "Report Bot", username: "report_test_bot" }));
  await service.connect(TOKEN);
  await service.stopPoller();
  transport.script("getUpdates", ok([
    { update_id: 1, my_chat_member: { chat: TEAM, date: 1, new_chat_member: { status: "administrator" } } },
    { update_id: 2, message: { message_id: 5, date: 2, chat: PERSON, from: { id: PERSON.id, first_name: "Person" }, text: "hi" } },
  ]));
  await service.pollOnce(new AbortController().signal);
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.calls.length = 0;
  for (const method of ["log", "warn", "error", "info"] as const) console[method] = (...args: unknown[]) => { logged.push(args.map(String).join(" ")); };
});
afterEach(async () => {
  Object.assign(console, originalConsole);
  await service.remove();
  setTelegramBotServiceForTests(null);
  setChatAvatarCacheForTests(null);
});
afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function request(chat: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`http://127.0.0.1/api/telegram/bot/avatar?${new URLSearchParams({ chat })}`, {
    headers: { host: "127.0.0.1", "sec-fetch-site": "same-origin", ...headers },
  });
}

/** One Telegram exchange for a chat that has a photo. */
function scriptPhoto(chatId: number, fileId = "small-file-1", filePath = "photos/file_1.jpg") {
  transport.script("getChat", ok({ id: chatId, type: "supergroup", photo: { small_file_id: fileId, small_file_unique_id: "u1", big_file_id: "big", big_file_unique_id: "u2" } }));
  transport.script("getFile", ok({ file_id: fileId, file_unique_id: "u1", file_size: photo.byteLength, file_path: filePath }));
  transport.files[filePath] = photo;
}

const telegramCalls = () => transport.calls.filter((call) => call.method !== "getUpdates").map((call) => call.method);
const avatarDir = () => path.join(process.env.LLV_STATE_DIR!, "telegram", "avatars");
const avatarFiles = () => (fs.existsSync(avatarDir()) ? fs.readdirSync(avatarDir()).sort() : []);

async function seen(response: Response): Promise<string> {
  const body = Buffer.from(await response.arrayBuffer()).toString("latin1");
  return `${response.status} ${JSON.stringify([...response.headers])} ${body}`;
}

test("a miss reads the photo through the bot once; a hit answers from disk with cache headers and no Telegram call", async () => {
  scriptPhoto(TEAM.id);
  const first = await GET(request("team-reports"));
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toBe("image/jpeg");
  expect(first.headers.get("cache-control")).toBe(`private, max-age=${AVATAR_TTL_MS / 1000}`);
  expect(first.headers.get("x-delegatus-avatar")).toBe("photo");
  expect(first.headers.get("x-content-type-options")).toBe("nosniff");
  const etag = first.headers.get("etag")!;
  expect(new Uint8Array(await first.arrayBuffer())).toEqual(photo);
  expect(telegramCalls()).toEqual(["getChat", "getFile"]);
  expect(transport.calls.find((call) => call.method === "getChat")!.params).toEqual({ chat_id: TEAM.id });
  expect(transport.downloads).toEqual(["photos/file_1.jpg"]);
  expect(avatarFiles()).toHaveLength(2);
  for (const file of avatarFiles()) expect(fs.statSync(path.join(avatarDir(), file)).mode & 0o077).toBe(0);

  /* An hour later, from disk: the same bytes, the time left as max-age. */
  clock += 60 * 60 * 1000;
  transport.calls.length = 0;
  const second = await GET(request("team-reports"));
  expect(second.status).toBe(200);
  expect(new Uint8Array(await second.arrayBuffer())).toEqual(photo);
  expect(second.headers.get("cache-control")).toBe(`private, max-age=${AVATAR_TTL_MS / 1000 - 3600}`);
  expect(second.headers.get("etag")).toBe(etag);
  expect(telegramCalls()).toEqual([]);

  /* The browser's revalidation is answered without a body. */
  const revalidated = await GET(request("team-reports", { "if-none-match": etag }));
  expect(revalidated.status).toBe(304);
  expect(await revalidated.text()).toBe("");

  /* A restarted process reads the same disk entry. */
  installCache();
  expect((await GET(request(String(TEAM.id)))).status).toBe(200);
  expect(telegramCalls()).toEqual([]);
});

test("after the TTL the photo is read again and the entry replaced", async () => {
  scriptPhoto(TEAM.id);
  expect((await GET(request("team-reports"))).status).toBe(200);
  clock += AVATAR_TTL_MS;
  transport.calls.length = 0;
  scriptPhoto(TEAM.id, "small-file-2", "photos/file_2.jpg");
  const again = await GET(request("team-reports"));
  expect(again.status).toBe(200);
  expect(telegramCalls()).toEqual(["getChat", "getFile"]);
  expect(transport.downloads).toEqual(["photos/file_1.jpg", "photos/file_2.jpg"]);
  expect(avatarFiles()).toHaveLength(2);
});

test("a private chat's photo is the person's own, read the same way", async () => {
  scriptPhoto(PERSON.id, "person-file", "profile_photos/file_3.jpg");
  const response = await GET(request(String(PERSON.id)));
  expect(response.status).toBe(200);
  expect(transport.calls.find((call) => call.method === "getChat")!.params).toEqual({ chat_id: PERSON.id });
  expect(transport.downloads).toEqual(["profile_photos/file_3.jpg"]);
});

test("a chat without a photo is the placeholder, remembered so the next open asks Telegram nothing", async () => {
  transport.script("getChat", ok({ id: TEAM.id, type: "supergroup" }));
  const response = await GET(request("team-reports"));
  expect(response.status).toBe(404);
  expect(response.headers.get("x-delegatus-avatar")).toBe("placeholder");
  expect(response.headers.get("cache-control")).toBe("private, max-age=3600");
  expect(await response.json()).toEqual({ avatar: "placeholder", reason: "none" });
  transport.calls.length = 0;
  expect((await GET(request("team-reports"))).status).toBe(404);
  expect(telegramCalls()).toEqual([]);
});

test("an unknown chat is the placeholder without any Telegram call", async () => {
  for (const chat of ["no-such-chat", "-1000000000999", "", "x".repeat(200)]) {
    const response = await GET(request(chat));
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ avatar: "placeholder", reason: "unknown" });
    expect(response.headers.get("cache-control")).toBe("no-store");
  }
  expect(telegramCalls()).toEqual([]);
  expect(avatarFiles()).toEqual([]);
});

test("a transient failure is the placeholder, never written to disk, held for the backoff and retried after it", async () => {
  transport.script("getChat", unreachable("network_failed"));
  const failed = await GET(request("team-reports"));
  expect(failed.status).toBe(404);
  expect(await failed.json()).toEqual({ avatar: "placeholder", reason: "failed" });
  expect(failed.headers.get("cache-control")).toBe("no-store");
  expect(avatarFiles()).toEqual([]);

  transport.calls.length = 0;
  clock += AVATAR_FAILURE_BACKOFF_MS - 1;
  expect((await GET(request("team-reports"))).status).toBe(404);
  expect(telegramCalls()).toEqual([]);

  clock += 1;
  scriptPhoto(TEAM.id);
  expect((await GET(request("team-reports"))).status).toBe(200);
  expect(telegramCalls()).toEqual(["getChat", "getFile"]);
});

test.each([
  ["Telegram's 5xx on getChat", () => transport.script("getChat", refused(502, "Bad Gateway"))],
  ["a flood wait on getFile", () => {
    transport.script("getChat", ok({ id: TEAM.id, type: "supergroup", photo: { small_file_id: "f" } }));
    transport.script("getFile", refused(429, "Too Many Requests", { retryAfterSeconds: 3 }));
  }],
  ["a cut download", () => {
    transport.script("getChat", ok({ id: TEAM.id, type: "supergroup", photo: { small_file_id: "f" } }));
    transport.script("getFile", ok({ file_path: "photos/file_9.jpg" }));
    transport.files["photos/file_9.jpg"] = { ok: false, kind: "network_failed", status: null };
  }],
])("%s is a failure answered as the placeholder", async (_label, script) => {
  script();
  const response = await GET(request("team-reports"));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ avatar: "placeholder", reason: "failed" });
  expect(avatarFiles()).toEqual([]);
});

test.each([
  ["the bot cannot see the chat", () => transport.script("getChat", refused(403, "Forbidden: bot was kicked"))],
  ["a photo over the byte bound", () => {
    transport.script("getChat", ok({ id: TEAM.id, type: "supergroup", photo: { small_file_id: "f" } }));
    transport.script("getFile", ok({ file_path: "photos/file_9.jpg", file_size: 10 * 1024 * 1024 }));
  }],
  ["bytes that are not an image", () => {
    transport.script("getChat", ok({ id: TEAM.id, type: "supergroup", photo: { small_file_id: "f" } }));
    transport.script("getFile", ok({ file_path: "photos/file_9.jpg" }));
    transport.files["photos/file_9.jpg"] = new TextEncoder().encode("<html>not an image</html>");
  }],
  ["an answer for another chat", () => transport.script("getChat", ok({ id: -1000000000777, type: "supergroup", photo: { small_file_id: "f" } }))],
])("%s is the placeholder", async (_label, script) => {
  script();
  const response = await GET(request("team-reports"));
  expect(response.status).toBe(404);
  expect(await response.json()).toEqual({ avatar: "placeholder", reason: "none" });
  expect(transport.downloads.filter((file) => file !== "photos/file_9.jpg")).toEqual([]);
});

test("a path getFile returns outside the file root is refused before any download", async () => {
  transport.script("getChat", ok({ id: TEAM.id, type: "supergroup", photo: { small_file_id: "f" } }));
  transport.script("getFile", ok({ file_path: "../../getMe" }));
  const response = await GET(request("team-reports"));
  expect(response.status).toBe(404);
  expect(transport.downloads).toEqual([]);
});

test("requests for the same chat at once share one Telegram read", async () => {
  scriptPhoto(TEAM.id);
  const answers = await Promise.all([GET(request("team-reports")), GET(request("team-reports")), GET(request(String(TEAM.id)))]);
  expect(answers.map((answer) => answer.status)).toEqual([200, 200, 200]);
  expect(telegramCalls()).toEqual(["getChat", "getFile"]);
});

test("without a connected bot every chat is the placeholder", async () => {
  await service.remove();
  transport.calls.length = 0;
  const response = await GET(request("team-reports"));
  expect(response.status).toBe(404);
  expect(telegramCalls()).toEqual([]);
});

test("a cross-site request is refused", async () => {
  scriptPhoto(TEAM.id);
  const response = await GET(request("team-reports", { "sec-fetch-site": "cross-site", origin: "https://elsewhere.example" }));
  expect(response.status).toBe(403);
  expect(telegramCalls()).toEqual([]);
});

test("no answer, header or log line carries the token or the bot id", async () => {
  const answers: string[] = [];
  scriptPhoto(TEAM.id);
  answers.push(await seen(await GET(request("team-reports"))));
  answers.push(await seen(await GET(request("team-reports"))));
  transport.script("getChat", refused(400, `Bad Request: chat not found for ${TOKEN}`));
  answers.push(await seen(await GET(request(String(PERSON.id)))));
  clock += AVATAR_TTL_MS + AVATAR_FAILURE_BACKOFF_MS;
  transport.script("getChat", unreachable("timed_out"));
  answers.push(await seen(await GET(request("team-reports"))));
  answers.push(await seen(await GET(request("no-such-chat"))));
  for (const answer of [...answers, ...logged]) {
    expect(answer).not.toContain(TOKEN);
    expect(answer).not.toContain(TOKEN_TAIL);
    expect(answer).not.toContain(String(BOT_ID));
  }
  for (const file of avatarFiles()) {
    const text = fs.readFileSync(path.join(avatarDir(), file)).toString("latin1");
    expect(text).not.toContain(TOKEN_TAIL);
  }
});
