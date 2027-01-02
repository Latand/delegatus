import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { NextRequest } from "next/server";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-secret-order-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { TelegramBotError, TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } = await import("./service");
type TelegramBotDependencies = import("./service").TelegramBotDependencies;
const { FakeBotTransport, fakeBotToken, ok, refused } = await import("./fakeTransport");
const { documentSecret } = await import("./documents");
const { readSecretOrder, secretOrderSender } = await import("./secretOrder");
const { soloBrowserSession } = await import("@/lib/agent/operatorSession");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const agentRoute = await import("@/app/api/telegram/bot/agent/route");

import type { TgUpdate } from "./store";

const BOT_ID = 4242424;
const TOKEN = fakeBotToken(String(BOT_ID));
const NOW = new Date("2026-12-19T12:00:00Z");
const T0 = Math.floor(NOW.getTime() / 1000) - 600;
const HOME = path.join(SANDBOX, "home");
const HANDOFF = path.join(HOME, "handoff");

/* Invented chats; none of these ids exists. */
const TEAM = { id: -1000000000101, type: "supergroup", title: "Team Reports" };
const OWNER = { id: 700000101, type: "private", first_name: "Owner" };
const STRANGER = { id: 700000202, type: "private", first_name: "Someone else" };

/* The secret is generated at runtime, so no source line carries one. */
const SECRET_VALUE = crypto.randomBytes(24).toString("base64url");
const SECRET_FILE_TEXT = `${["SERVICE", "API", "KEY"].join("_")}=${SECRET_VALUE}\n`;
const ORDER = { quote: "Send me the service key as a file in Telegram", via: "operator" as const };
const SEAT = "conversation_seat_fixture";

let transport: InstanceType<typeof FakeBotTransport>;
let service: InstanceType<typeof TelegramBotService>;
let ownerChatId: string | null;

function newService(overrides: Partial<TelegramBotDependencies> = {}) {
  return new TelegramBotService({
    ...productionTelegramBotDependencies(),
    clones: undefined,
    transportFor: () => transport,
    now: () => NOW,
    sleep: async () => {},
    conversationTitle: () => null,
    documentEnvironment: () => ({ home: HOME, stateDir: process.env.LLV_STATE_DIR! }),
    ownerChatId: () => ownerChatId,
    ...overrides,
  });
}

const joined = (chat: object, updateId: number): TgUpdate =>
  ({ update_id: updateId, my_chat_member: { chat: chat as never, date: T0, new_chat_member: { status: "member" } } });
const said = (chat: object, updateId: number, messageId: number): TgUpdate =>
  ({ update_id: updateId, message: { message_id: messageId, date: T0 + messageId, chat: chat as never, from: { id: 700000505, first_name: "Person" }, text: `message ${messageId}` } });

async function connect() {
  transport.script("getMe", ok({ id: BOT_ID, is_bot: true, first_name: "Report Bot", username: "report_test_bot", can_join_groups: true, can_read_all_group_messages: false }));
  await service.connect(TOKEN);
  await service.stopPoller();
  transport.script("getUpdates", ok([joined(TEAM, 1), said(TEAM, 2, 1), said(OWNER, 3, 2), said(STRANGER, 4, 3)]));
  await service.pollOnce(new AbortController().signal);
  service.setChat(String(TEAM.id), "team-reports", true);
  /* Both private chats are allowlisted, so only the owner rule tells them apart. */
  service.setChat(String(OWNER.id), "owner", true);
  service.setChat(String(STRANGER.id), "someone", true);
}

function secretFile(): string {
  fs.mkdirSync(HANDOFF, { recursive: true });
  const file = path.join(HANDOFF, "service-key.txt");
  fs.writeFileSync(file, SECRET_FILE_TEXT);
  return file;
}

async function refusal(run: () => Promise<unknown>): Promise<InstanceType<typeof TelegramBotError>> {
  try { await run(); } catch (error) {
    if (error instanceof TelegramBotError) return error;
    throw error;
  }
  throw new Error("expected a TelegramBotError");
}

function auditRows() {
  return service.existingStore()!.secretDeliveries();
}

beforeEach(async () => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  fs.rmSync(HOME, { recursive: true, force: true });
  transport = new FakeBotTransport();
  ownerChatId = String(OWNER.id);
  service = newService();
  await connect();
});
afterEach(async () => {
  setTelegramBotServiceForTests(null);
  setCallerConversationResolverForTests(null);
  await service.remove();
});
afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

test("the fixture file is one the ordinary secret filter refuses", () => {
  expect(documentSecret(SECRET_FILE_TEXT)?.secretClass).toBe("credential_assignment");
});

test("an ordered secret goes to the owner's private chat as a document and is audited without its value", async () => {
  const file = secretFile();
  transport.script("sendDocument", ok({ message_id: 501, date: T0 + 100 }));
  const input = { conversationId: SEAT, clientRequestId: "secret-1", chat: "owner", document: { path: file },
    operatorOrder: { ...ORDER, sentBy: SEAT } };
  expect(await service.sendDocument(input)).toMatchObject({
    chatId: String(OWNER.id), messageIds: [501], alreadySent: false, secretDelivery: { secretClass: "credential_assignment" },
  });
  const calls = transport.callsOf("sendDocument");
  expect(calls).toHaveLength(1);
  expect(calls[0]!.params.chat_id).toBe(OWNER.id);
  const sent = calls[0]!.params.document as File;
  expect(sent.name).toBe("service-key.txt");
  expect(await sent.text()).toBe(SECRET_FILE_TEXT);

  const rows = auditRows();
  expect(rows).toEqual([{
    callerKey: `secret-document:${SEAT}`, clientRequestId: "secret-1", state: "sent", orderedBy: "operator", orderVia: "operator",
    orderQuote: ORDER.quote, sentBy: SEAT, secretClass: "credential_assignment", chatId: String(OWNER.id), messageId: 501,
    createdAt: NOW.toISOString(), sentAt: NOW.toISOString(), errorCode: null,
  }]);
  /* Neither the value nor where it lived is in the audit table. */
  const table = fs.readFileSync(service.existingStore()!.filename);
  expect(JSON.stringify(rows)).not.toContain(SECRET_VALUE);
  expect(JSON.stringify(rows)).not.toContain(HANDOFF);
  expect(table.includes(Buffer.from(SECRET_VALUE))).toBe(false);

  /* The same key replays its receipt and never posts twice. */
  expect(await service.sendDocument(input)).toMatchObject({ messageIds: [501], alreadySent: true, secretDelivery: { secretClass: "credential_assignment" } });
  expect(transport.callsOf("sendDocument")).toHaveLength(1);
});

test("the same call without an order keeps the document_secret refusal, for the owner chat and every other", async () => {
  const file = secretFile();
  for (const chat of ["owner", "team-reports", "someone"]) {
    const error = await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: `plain-${chat}`, chat, document: { path: file } }));
    expect([chat, error.code, error.extra.secretClass]).toEqual([chat, "document_secret", "credential_assignment"]);
  }
  expect(transport.callsOf("sendDocument")).toHaveLength(0);
  expect(auditRows()).toEqual([]);
});

test("an order cannot send to a group, another person's private chat, or while no pairing names the owner", async () => {
  const file = secretFile();
  const order = { ...ORDER, sentBy: SEAT };
  for (const chat of ["team-reports", "someone", String(TEAM.id)]) {
    const error = await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: `wrong-${chat}`, chat, document: { path: file }, operatorOrder: order }));
    expect([chat, error.code]).toEqual([chat, "secret_order_chat_refused"]);
  }
  ownerChatId = null;
  expect((await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: "unpaired", chat: "owner", document: { path: file }, operatorOrder: order }))).code)
    .toBe("secret_order_chat_refused");
  /* A pairing that names a group id still names no private chat. */
  ownerChatId = String(TEAM.id);
  expect((await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: "group-owner", chat: "team-reports", document: { path: file }, operatorOrder: order }))).code)
    .toBe("secret_order_chat_refused");
  expect(transport.callsOf("sendDocument")).toHaveLength(0);
  expect(auditRows()).toEqual([]);
});

test("a pairing that changes after admission stops the ordered file before it leaves", async () => {
  const file = secretFile();
  let reads = 0;
  service = newService({ ownerChatId: () => (++reads > 1 ? String(STRANGER.id) : String(OWNER.id)) });
  const error = await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: "moved", chat: "owner", document: { path: file }, operatorOrder: { ...ORDER, sentBy: SEAT } }));
  expect(error.code).toBe("secret_order_chat_refused");
  expect(transport.callsOf("sendDocument")).toHaveLength(0);
  expect(auditRows()).toEqual([]);
});

test("a quote that itself carries a secret, or no quote at all, is refused", async () => {
  const file = secretFile();
  const withSecret = await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: "quoted", chat: "owner", document: { path: file },
    operatorOrder: { quote: `send ${SECRET_FILE_TEXT}`, via: "operator", sentBy: SEAT } }));
  expect(withSecret).toMatchObject({ code: "document_secret", extra: { location: "operatorOrder.quote" } });
  expect(withSecret.message).not.toContain(SECRET_VALUE);
  const empty = await refusal(() => service.sendDocument({ conversationId: SEAT, clientRequestId: "empty", chat: "owner", document: { path: file },
    operatorOrder: { quote: "   ", via: "operator", sentBy: SEAT } }));
  expect(empty.code).toBe("secret_order_refused");
  expect(transport.callsOf("sendDocument")).toHaveLength(0);
});

test("a Telegram refusal settles the audit row as refused, and a corrected retry under the same key sends", async () => {
  const file = secretFile();
  transport.script("sendDocument", refused(400, "Bad Request: file is empty"), ok({ message_id: 777, date: T0 + 101 }));
  const input = { conversationId: SEAT, clientRequestId: "retry", chat: "owner", document: { path: file }, operatorOrder: { ...ORDER, via: "owner_relay" as const, sentBy: SEAT } };
  expect((await refusal(() => service.sendDocument(input))).code).toBe("bad_request");
  expect(auditRows()).toMatchObject([{ state: "refused", errorCode: "bad_request", messageId: null, orderVia: "owner_relay" }]);
  expect(await service.sendDocument(input)).toMatchObject({ messageIds: [777], alreadySent: false });
  expect(auditRows()).toMatchObject([{ state: "sent", errorCode: null, messageId: 777 }]);
});

/* ---- who may order ------------------------------------------------------ */

const bare = (headers: Record<string, string> = {}) => ({ headers: new Headers(headers) });
const sources = (seat: string | null, operator = false) => ({
  capabilityIdentity: () => seat,
  operatorRequest: () => operator,
});

test("only the operator or a current seat may carry an order", () => {
  const capability = { [VIEWER_SPAWN_CAPABILITY_HEADER]: "A".repeat(43) };
  expect(secretOrderSender(bare(capability), sources(SEAT))).toBe(SEAT);
  expect(secretOrderSender(bare(capability), sources("operator"))).toBe("operator");
  /* A worker, a stage or a member-bound conversation resolves to nobody. */
  expect(secretOrderSender(bare(capability), sources(null, true))).toBeNull();
  expect(secretOrderSender(bare(), sources(SEAT, true))).toBe("operator");
  expect(secretOrderSender(bare(), sources(SEAT, false))).toBeNull();

  expect(readSecretOrder(bare(capability), ORDER, sources(SEAT))).toEqual({ ...ORDER, sentBy: SEAT });
  expect(readSecretOrder(bare(capability), { quote: ORDER.quote }, sources(SEAT))).toEqual({ ...ORDER, sentBy: SEAT });
  for (const [value, who] of [[ORDER, null], [null, SEAT], ["text", SEAT], [{ quote: "x", via: "group" }, SEAT]] as const) {
    let code: string | null = null;
    try { readSecretOrder(bare(capability), value, sources(who)); } catch (error) { code = (error as InstanceType<typeof TelegramBotError>).code; }
    expect(code).toBe("secret_order_refused");
  }
});

function agentRequest(body: unknown, headers: Record<string, string>): NextRequest {
  return new NextRequest("http://127.0.0.1/api/telegram/bot/agent", {
    method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  });
}

test("the agent route refuses an order from a worker conversation and sends one from the operator's session", async () => {
  setTelegramBotServiceForTests(service);
  const file = secretFile();
  const body = { op: "send_document", clientRequestId: "route-1", chat: "owner", document: { path: file }, operatorOrder: { quote: ORDER.quote, sentBy: SEAT } };
  /* The sender is the request's own identity; a named sender is ignored. */
  /* A capability the registry maps to an ordinary conversation: no seat, not the operator's root. */
  setCallerConversationResolverForTests(() => "conversation_worker_fixture");
  const worker = await agentRoute.POST(agentRequest(body, { [VIEWER_SPAWN_CAPABILITY_HEADER]: "A".repeat(43) }));
  expect(worker.status).toBe(403);
  expect(await worker.json()).toMatchObject({ code: "secret_order_refused", retryable: false });
  /* With no order the worker meets the ordinary filter, unchanged. */
  const { operatorOrder: _omitted, ...plain } = body;
  const unordered = await agentRoute.POST(agentRequest({ ...plain, clientRequestId: "route-plain" }, { [VIEWER_SPAWN_CAPABILITY_HEADER]: "A".repeat(43) }));
  expect(unordered.status).toBe(422);
  expect(await unordered.json()).toMatchObject({ code: "document_secret" });
  /* A request with neither a capability nor an operator credential is nobody. */
  const anonymous = await agentRoute.POST(agentRequest(body, {}));
  expect(anonymous.status).toBe(403);
  expect(transport.callsOf("sendDocument")).toHaveLength(0);

  setCallerConversationResolverForTests(null);
  transport.script("sendDocument", ok({ message_id: 900, date: T0 + 120 }));
  const operator = await agentRoute.POST(agentRequest(body, { "sec-fetch-site": "same-origin", origin: "http://127.0.0.1", cookie: `llv_operator=${soloBrowserSession()}` }));
  expect(operator.status).toBe(200);
  expect(await operator.json()).toMatchObject({ messageIds: [900], secretDelivery: { secretClass: "credential_assignment" } });
  expect(auditRows()).toMatchObject([{ sentBy: "operator", orderedBy: "operator", orderVia: "operator", state: "sent", messageId: 900 }]);
});
