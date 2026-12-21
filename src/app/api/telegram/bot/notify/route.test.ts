import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-alert-route-"));
const SAVED = Object.fromEntries(["LLV_STATE_DIR", "LLV_ALERT_CHAT", "LLV_ALERT_KEY_SHA256", "DELEGATUS_ALERT_CHAT", "DELEGATUS_ALERT_KEY_SHA256", "LLV_TOKEN"].map(name => [name, process.env[name]]));
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { POST } = await import("./route");
const { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } = await import("@/lib/telegram/bot/service");
const { FakeBotTransport, fakeBotToken, ok } = await import("@/lib/telegram/bot/fakeTransport");
const { ALERT_BODY_MAX_BYTES, ALERT_SENDS_PER_WINDOW, ALERT_TEXT_MAX_CHARS } = await import("@/lib/telegram/bot/alertRoute");

/* Invented chats and keys, built at runtime; none of them exists anywhere. */
const BOT_ID = 4242424;
const ALERTS = { id: -1000000000101, type: "supergroup", title: "Host alerts" };
const REPORTS = { id: -1000000000202, type: "supergroup", title: "Team reports" };
const KEY_A = "a".repeat(43);
const KEY_B = "b".repeat(43);
const ACCESS_KEY = "t".repeat(43);
const T0 = new Date("2026-12-18T10:00:00Z");
const sha256 = (value: string) => crypto.createHash("sha256").update(value).digest("hex");
const keyId = (key: string) => sha256(key).slice(0, 8);

let clock = T0;
let transport: InstanceType<typeof FakeBotTransport>;
let service: InstanceType<typeof TelegramBotService>;
let nextMessageId = 100;

function newService() {
  return new TelegramBotService({
    ...productionTelegramBotDependencies(),
    clones: undefined,
    transportFor: () => transport,
    now: () => clock,
    sleep: async () => {},
    conversationTitle: () => null,
    documentEnvironment: () => ({ home: path.join(SANDBOX, "home"), stateDir: process.env.LLV_STATE_DIR! }),
  });
}

beforeEach(async () => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  clock = T0;
  nextMessageId = 100;
  process.env.LLV_ALERT_CHAT = "host-alerts";
  process.env.LLV_ALERT_KEY_SHA256 = `${sha256(KEY_A)}, ${sha256(KEY_B).toUpperCase()}`;
  process.env.LLV_TOKEN = ACCESS_KEY;
  delete process.env.DELEGATUS_ALERT_CHAT;
  delete process.env.DELEGATUS_ALERT_KEY_SHA256;
  transport = new FakeBotTransport();
  transport.handlers.sendMessage = () => ok({ message_id: nextMessageId++, date: Math.floor(clock.getTime() / 1000) });
  service = newService();
  setTelegramBotServiceForTests(service);
  transport.script("getMe", ok({ id: BOT_ID, is_bot: true, first_name: "Report Bot", username: "report_test_bot" }));
  await service.connect(fakeBotToken(String(BOT_ID)));
  await service.stopPoller();
  transport.script("getUpdates", ok([ALERTS, REPORTS].map((chat, index) => ({
    update_id: index + 1, my_chat_member: { chat, date: 1, new_chat_member: { status: "administrator" } },
  }))));
  await service.pollOnce(new AbortController().signal);
  service.setChat(String(ALERTS.id), "host-alerts", true);
  service.setChat(String(REPORTS.id), "team-reports", true);
});

afterEach(async () => {
  await service.remove();
  setTelegramBotServiceForTests(null);
});

afterAll(() => {
  for (const [name, value] of Object.entries(SAVED)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function alert(body: unknown, init: { key?: string | null; headers?: Record<string, string>; raw?: string } = {}): NextRequest {
  const key = init.key === undefined ? KEY_A : init.key;
  return new NextRequest("http://127.0.0.1/api/telegram/bot/notify", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...(key ? { authorization: `Bearer ${key}` } : {}), ...init.headers },
    body: init.raw ?? JSON.stringify(body),
  });
}

/* The request shape the server set's health sender posts. */
const healthAlert = (id: string, text = "⚠️ host-a\n🔴 disk 91%") => ({ op: "send", chat: "host-alerts", text, clientRequestId: id });

const posts = () => transport.callsOf("sendMessage");
const sendRows = (callerKey: string) => service.existingStore()!.sendsSince(callerKey, new Date(0)).count;

/** A new process: the old service lets go of its store, and a new one opens it. */
async function restart() {
  await service.stopPoller();
  Reflect.get(service, "storeCache")?.close();
  service = newService();
  setTelegramBotServiceForTests(service);
}

test("the right key posts the alert to the alert chat only, as plain text", async () => {
  const response = await POST(alert(healthAlert("serverset-health:host-a:1:abc")));
  expect(response.status).toBe(200);
  const answer = await response.json();
  expect(answer).toEqual({ chat: "host-alerts", chatId: String(ALERTS.id), messageIds: [100], sentAt: T0.toISOString(),
    attributedTo: { alert: keyId(KEY_A) }, parts: 1, sentBy: { name: "Report Bot", username: "report_test_bot" }, alreadySent: false });
  expect(posts().map(call => [call.params.chat_id, call.params.text, call.params.parse_mode])).toEqual([[ALERTS.id, "⚠️ host-a\n🔴 disk 91%", undefined]]);
  expect(sendRows(`text:alert:${keyId(KEY_A)}`)).toBe(1);
  // `chat` is optional; without it the alert still goes to the configured chat.
  const bare = await POST(alert({ text: "second", clientRequestId: "r2" }, { key: KEY_B }));
  expect(bare.status).toBe(200);
  expect(posts().map(call => call.params.chat_id)).toEqual([ALERTS.id, ALERTS.id]);
  expect(sendRows(`text:alert:${keyId(KEY_B)}`)).toBe(1);
});

test("without both settings the route is not there", async () => {
  for (const unset of ["LLV_ALERT_CHAT", "LLV_ALERT_KEY_SHA256"]) {
    const saved = process.env[unset];
    delete process.env[unset];
    const response = await POST(alert(healthAlert(`off-${unset}`)));
    expect(response.status).toBe(404);
    process.env[unset] = saved;
  }
  process.env.LLV_ALERT_KEY_SHA256 = "not-a-digest, 1234";
  expect((await POST(alert(healthAlert("malformed-digests")))).status).toBe(404);
  expect(posts()).toEqual([]);
});

test("the DELEGATUS_ name of a setting wins over its LLV_ name", async () => {
  process.env.DELEGATUS_ALERT_CHAT = "team-reports";
  process.env.DELEGATUS_ALERT_KEY_SHA256 = sha256(KEY_B);
  expect((await POST(alert(healthAlert("legacy-name")))).status).toBe(401);
  expect((await POST(alert(healthAlert("legacy-name"), { key: KEY_B }))).status).toBe(403);
  expect((await POST(alert({ text: "to the named chat", clientRequestId: "named" }, { key: KEY_B }))).status).toBe(200);
  expect(posts().map(call => call.params.chat_id)).toEqual([REPORTS.id]);
});

test("a missing key, a wrong key, a key of another length and the access key are refused before the body is read", async () => {
  const cases: Array<[string, NextRequest]> = [
    ["missing", alert(healthAlert("k1"), { key: null })],
    ["wrong", alert(healthAlert("k2"), { key: "c".repeat(43) })],
    ["shorter", alert(healthAlert("k3"), { key: "a".repeat(12) })],
    ["digest itself", alert(healthAlert("k4"), { key: sha256(KEY_A) })],
    ["access key as bearer", alert(healthAlert("k5"), { key: ACCESS_KEY })],
    ["access key as cookie", alert(healthAlert("k6"), { key: null, headers: { cookie: `llv_auth=${ACCESS_KEY}` } })],
    ["basic scheme", alert(healthAlert("k7"), { key: null, headers: { authorization: `Basic ${KEY_A}` } })],
    ["wrong key, malformed body", alert(null, { key: "c".repeat(43), raw: "{" })],
  ];
  for (const [name, request] of cases) {
    const response = await POST(request);
    expect([name, response.status, (await response.json()).code]).toEqual([name, 401, "forbidden"]);
  }
  expect(posts()).toEqual([]);
  expect(sendRows(`text:alert:${keyId(KEY_A)}`)).toBe(0);
});

test("a chat other than the alert chat is refused, even one agents may post to", async () => {
  for (const chat of ["team-reports", String(REPORTS.id), "HOST-ALERTS", ""]) {
    const response = await POST(alert({ ...healthAlert(`other-${chat}`), chat }));
    expect([chat, response.status, (await response.json()).code]).toEqual([chat, 403, "chat_not_allowed"]);
  }
  expect(posts()).toEqual([]);
});

test("an alert chat the operator has not allowed for posting is refused", async () => {
  service.setChat(String(ALERTS.id), "host-alerts", false);
  const response = await POST(alert(healthAlert("not-allowed")));
  expect([response.status, (await response.json()).code]).toEqual([403, "chat_not_allowed"]);
  expect(posts()).toEqual([]);
});

test("a browser's request and a foreign Host are refused", async () => {
  const browserHeaders: Array<Record<string, string>> = [{ origin: "http://127.0.0.1" }, { "sec-fetch-site": "same-origin" }, { host: "attacker.example" }];
  for (const headers of browserHeaders) {
    const response = await POST(alert(healthAlert(`browser-${Object.keys(headers)[0]}`), { headers }));
    expect(response.status).toBe(403);
  }
  expect(posts()).toEqual([]);
});

test("oversized and malformed bodies and a text over the bound are refused", async () => {
  const large = JSON.stringify(healthAlert("large", "x".repeat(ALERT_BODY_MAX_BYTES)));
  const malformed: Array<[NextRequest, string]> = [
    [alert(null, { raw: large }), "body_too_large"],
    [alert(null, { raw: "{" }), "invalid_json"],
    [alert(["text"]), "bad_request"],
    [alert({ clientRequestId: "no-text" }), "text_empty"],
    [alert({ text: "  ", clientRequestId: "blank" }), "text_empty"],
    [alert({ text: "no id" }), "bad_request"],
    [alert({ text: "long id", clientRequestId: "i".repeat(129) }), "bad_request"],
    [alert({ text: "spaced id", clientRequestId: " padded " }), "bad_request"],
    [alert({ text: "control id", clientRequestId: "a\nb" }), "bad_request"],
    [alert(healthAlert("long-alert", "y".repeat(ALERT_TEXT_MAX_CHARS + 1))), "text_too_long"],
  ];
  for (const [request, code] of malformed) {
    const response = await POST(request);
    expect([response.status, (await response.json()).code]).toEqual([400, code]);
  }
  expect(posts()).toEqual([]);

  // Exactly at the bound the alert goes out whole, as one message.
  const response = await POST(alert(healthAlert("bound-alert", "y".repeat(ALERT_TEXT_MAX_CHARS))));
  expect(response.status).toBe(200);
  expect(posts().map(call => String(call.params.text).length)).toEqual([ALERT_TEXT_MAX_CHARS]);
});

test("the same key and request id post once; the same id under another key is that key's own", async () => {
  const first = await (await POST(alert(healthAlert("round-1")))).json();
  const again = await POST(alert(healthAlert("round-1")));
  expect(again.status).toBe(200);
  expect(await again.json()).toEqual({ ...first, alreadySent: true });
  expect(posts()).toHaveLength(1);
  // A new process over the same store still knows the id.
  await restart();
  expect((await (await POST(alert(healthAlert("round-1")))).json()).alreadySent).toBe(true);
  expect(posts()).toHaveLength(1);
  expect((await (await POST(alert(healthAlert("round-1"), { key: KEY_B }))).json()).alreadySent).toBe(false);
  expect(posts()).toHaveLength(2);
});

test("a key's sends per rolling hour are bounded from the store, so a restart does not reset the bound", async () => {
  const minute = 60_000;
  for (let index = 0; index < ALERT_SENDS_PER_WINDOW; index += 1) {
    clock = new Date(T0.getTime() + index * minute);
    expect((await POST(alert(healthAlert(`rate-${index}`)))).status).toBe(200);
  }
  clock = new Date(T0.getTime() + ALERT_SENDS_PER_WINDOW * minute);
  const limited = await POST(alert(healthAlert("rate-over")));
  expect([limited.status, (await limited.json()).code]).toEqual([429, "rate_limited"]);
  // The earliest counted send leaves the window an hour after it was opened.
  expect(limited.headers.get("retry-after")).toBe(String(60 * 60 - ALERT_SENDS_PER_WINDOW * 60));
  expect(posts()).toHaveLength(ALERT_SENDS_PER_WINDOW);

  // A replay of a settled id is its receipt, never a new send, so the bound does not refuse it.
  const replay = await POST(alert(healthAlert("rate-0")));
  expect([replay.status, (await replay.json()).alreadySent]).toEqual([200, true]);
  // Another host's key has a bound of its own.
  expect((await POST(alert(healthAlert("rate-other"), { key: KEY_B }))).status).toBe(200);

  await restart();
  const afterRestart = await POST(alert(healthAlert("rate-over")));
  expect(afterRestart.status).toBe(429);
  expect(posts()).toHaveLength(ALERT_SENDS_PER_WINDOW + 1);

  clock = new Date(T0.getTime() + 60 * minute);
  expect((await POST(alert(healthAlert("rate-over")))).status).toBe(200);
  expect(posts()).toHaveLength(ALERT_SENDS_PER_WINDOW + 2);
});
