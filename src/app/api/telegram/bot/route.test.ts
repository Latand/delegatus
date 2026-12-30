import { soloBrowserSession } from "@/lib/agent/operatorSession";
import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

import { NextRequest } from "next/server";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-bot-route-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const operatorRoute = await import("./route");
const agentRoute = await import("./agent/route");
const { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } = await import("@/lib/telegram/bot/service");
const { FakeBotTransport, fakeBotToken, ok, refused, unreachable } = await import("@/lib/telegram/bot/fakeTransport");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { VIEWER_SPAWN_CAPABILITY_HEADER } = await import("@/lib/agent/capabilityHeader");
const { clonePairing } = await import("@/lib/externalRelay/clone.fixture");
const { cloneRouteId } = await import("@/lib/externalRelay/cloneDirectory");
const { cloneMethodLimits, cloneMethodRights } = await import("@/lib/externalRelay/cloneMethods.fixture");
const { sendAsClone } = await import("@/lib/externalRelay/cloneSend");
const { startTestRelay } = await import("@/lib/externalRelay/testRelay");

const BOT_ID = 4242424;
const TOKEN = fakeBotToken(String(BOT_ID));
const TOKEN_TAIL = TOKEN.slice(TOKEN.indexOf(":") + 1);
/* A capability-shaped value for an invented conversation. */
const AGENT_CAPABILITY = "A".repeat(43);
const AGENT = { [VIEWER_SPAWN_CAPABILITY_HEADER]: AGENT_CAPABILITY };
/* The stamp a Delegatus page's own fetch carries, which connecting a bot (a catalog key) requires. */
const PAGE = { "sec-fetch-site": "same-origin", origin: "http://127.0.0.1" };
const TEAM = { id: -1000000000101, type: "supergroup", title: "Team Reports" };
/* The Viewer host's home for document roots: a sandbox, never the real one. */
const HOME = path.join(SANDBOX, "home");

let transport: InstanceType<typeof FakeBotTransport>;
let sendingTransports: Map<string, InstanceType<typeof FakeBotTransport>>;
let service: InstanceType<typeof TelegramBotService>;
let relayServer: Awaited<ReturnType<typeof startTestRelay>>;
let cloneSends: number;

beforeEach(async () => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  transport = new FakeBotTransport();
  sendingTransports = new Map();
  cloneSends = 0;
  // The Bot API fixture is reachable only after Relay proves it did not send.
  relayServer = await startTestRelay(req => {
    if (req.method !== "POST" || !req.url?.endsWith("/targets/fixture-clone/send")) return { status: 404 };
    cloneSends++;
    return { status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } };
  });
  const relay = clonePairing(relayServer.origin);
  const targetId = "fixture-clone";
  const send = { limits: cloneMethodLimits(), rights: cloneMethodRights() };
  service = new TelegramBotService({
    ...productionTelegramBotDependencies(),
    clones: {
      route: async chatId => ({ id: cloneRouteId(relay.id, targetId), relay, targetId, chatId,
        name: "Report clone", methodsFeature: true, send }),
      peek: () => null,
      valid: (route, chatId) => route.chatId === chatId,
      invalidate: () => {},
      send: (route, input, options) => sendAsClone(route.relay, route.targetId, input, options),
    },
    transportFor: (token) => sendingTransports.get(token) ?? transport,
    now: () => new Date("2026-01-01T00:00:00Z"),
    sleep: async () => {},
    conversationTitle: () => "Report writer",
    documentEnvironment: () => ({ home: HOME, stateDir: process.env.LLV_STATE_DIR! }),
  });
  setTelegramBotServiceForTests(service);
  setCallerConversationResolverForTests((digest) => (digest ? "conversation_writer" : null));
});
afterEach(async () => {
  await service.remove();
  await relayServer.close();
  setTelegramBotServiceForTests(null);
  setCallerConversationResolverForTests(null);
});
afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function request(pathname: string, init: { method?: string; body?: unknown; headers?: Record<string, string> } = {}): NextRequest {
  const action = (init.body as { action?: string } | undefined)?.action;
  const page = init.headers === PAGE || (!init.headers && pathname === "/api/telegram/bot" && action !== "connect" && action !== "add_bot");
  return new NextRequest(`http://127.0.0.1${pathname}`, {
    method: init.method ?? "GET",
    headers: { host: "127.0.0.1", "content-type": "application/json", ...(page ? { cookie: `llv_operator=${soloBrowserSession()}` } : {}), ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

async function text(response: Response): Promise<string> {
  return await response.text();
}

function leaks(body: string): boolean {
  return body.includes(TOKEN_TAIL) || body.includes(TOKEN) || body.includes(String(BOT_ID));
}

const THUMBS_UP = { type: "emoji", emoji: "👍" };
const HEART = { type: "emoji", emoji: "❤" };
const CUSTOM_REACTION = { type: "custom_emoji", custom_emoji_id: "9007199254740993" };
const PAID_REACTION = { type: "paid" };

function reactionCatalog(chat = "team-reports", headers = AGENT) {
  return agentRoute.GET(request(`/api/telegram/bot/agent?op=reactions&${new URLSearchParams({ chat })}`, { headers }));
}

function setReaction(reaction: unknown, messageId = 5, chat = "team-reports", headers = AGENT) {
  return agentRoute.POST(request("/api/telegram/bot/agent", {
    method: "POST", headers, body: { op: "set_reaction", chat, messageId, reaction },
  }));
}

async function connected() {
  transport.script("getMe", ok({ id: BOT_ID, is_bot: true, first_name: "Report Bot", username: "report_test_bot" }));
  const response = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: PAGE, body: { action: "connect", token: TOKEN } }));
  expect(response.status).toBe(200);
  await service.stopPoller();
  transport.script("getUpdates", ok([
    { update_id: 1, my_chat_member: { chat: TEAM, date: 1, new_chat_member: { status: "administrator" } } },
    { update_id: 2, message: { message_id: 5, date: 2, chat: TEAM, from: { id: 700000505, first_name: "Person" }, text: "hi" } },
  ]));
  await service.pollOnce(new AbortController().signal);
  return response;
}

test("token never serialised: connect, status, chat edits and every agent answer carry no token or bot id", async () => {
  const connect = await connected();
  const bodies = [await text(connect)];
  bodies.push(await text(await operatorRoute.GET(request("/api/telegram/bot"))));
  bodies.push(await text(await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "chat", chatId: String(TEAM.id), alias: "team-reports", postAllowed: true } }))));
  bodies.push(await text(await agentRoute.GET(request("/api/telegram/bot/agent?op=chats"))));
  bodies.push(await text(await agentRoute.GET(request("/api/telegram/bot/agent?op=messages&chat=team-reports"))));
  transport.script("sendMessage", ok({ message_id: 6, date: 3 }));
  bodies.push(await text(await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send", clientRequestId: "r1", chat: "team-reports", text: "report" } }))));
  /* A refused connect echoes nothing of what it was given. */
  bodies.push(await text(await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: PAGE, body: { action: "connect", token: `${TOKEN}x` } }))));
  for (const body of bodies) expect(leaks(body)).toBe(false);
  expect(bodies[1]).toContain("Report Bot");
});

test("agent media route uses the caller capability and topic link for an album", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  /* Photos come from under the document roots: the default one here. */
  const image = path.join(HOME, "handoff", "route-photo.jpg");
  fs.mkdirSync(path.dirname(image), { recursive: true });
  fs.writeFileSync(image, await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 12, g: 34, b: 56 } } }).jpeg().toBuffer());
  transport.script("sendMediaGroup", ok([{ message_id: 71, date: 5 }, { message_id: 72, date: 6 }]));
  const response = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send_media", clientRequestId: "media-route", chat: "team-reports", topicId: 5, images: [{ path: image, caption: "First" }, { path: image, caption: "Second" }], conversationId: "forged" } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messageIds: [71, 72], attributedTo: { conversationId: "conversation_writer" } });
  expect(cloneSends).toBe(1);
  expect(service.readMessages({ chat: "team-reports" }).messages.slice(0, 2)).toMatchObject([{ direction: "out", kind: "photo" }, { direction: "out", kind: "photo" }]);
  expect(transport.callsOf("sendMediaGroup")[0]!.params.message_thread_id).toBe(5);
});

test.each(["send_media", "send_document"])("%s names the outside file and allowed roots relative to the host home", async (op) => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  fs.mkdirSync(HOME, { recursive: true });
  const outside = path.join(HOME, "outside.jpg");
  fs.writeFileSync(outside, await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 12, g: 34, b: 56 } } }).jpeg().toBuffer());
  const check = async (roots: string) => {
    const response = await agentRoute.POST(request("/api/telegram/bot/agent", {
      method: "POST", headers: AGENT,
      body: { op, clientRequestId: `${op}-${roots}`, chat: "team-reports", images: [{ path: outside, caption: "" }], document: { path: outside } },
    }));
    expect(response.status).toBe(403);
    const body = await response.json();
    expect(body.code).toBe("document_outside_roots");
    expect(body.retryable).toBe(false);
    expect(body).not.toHaveProperty("confirmation");
    expect(body.error).toBe(`${op === "send_media" ? "photo 1: " : ""}$HOME/outside.jpg is outside the allowed document roots (${roots}); write the file under one of them`);
    expect(body.error).not.toContain(HOME);
  };
  await check("$HOME/handoff");
  service.setDocumentRoots([path.join(HOME, "reports"), path.join(HOME, "exports")]);
  await check("$HOME/reports, $HOME/exports");
  expect(transport.calls.filter(call => call.method.startsWith("send"))).toHaveLength(0);
});

test("agent send resolves a public topic link and forwards message_thread_id", async () => {
  await connected();
  transport.script("getUpdates", ok([{ update_id: 3, my_chat_member: { chat: { ...TEAM, username: "public_reports", is_forum: true }, date: 3, new_chat_member: { status: "administrator" } } }]));
  await service.pollOnce(new AbortController().signal);
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.script("sendMessage", ok({ message_id: 9, date: 4 }));
  const sent = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send", clientRequestId: "topic-link", chat: "t.me/public_reports/51865", text: "report" } }));
  expect(sent.status).toBe(200);
  expect(transport.callsOf("sendMessage")[0]!.params).toMatchObject({ chat_id: TEAM.id, message_thread_id: 51865 });
});

test("agent send treats a plain group's message link as a chat without a topic", async () => {
  await connected();
  transport.script("getUpdates", ok([{ update_id: 3, my_chat_member: { chat: { ...TEAM, username: "plain_group", is_forum: false }, date: 3, new_chat_member: { status: "administrator" } } }]));
  await service.pollOnce(new AbortController().signal);
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.script("sendMessage", ok({ message_id: 9, date: 4 }));
  const sent = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send", clientRequestId: "plain-link", chat: "t.me/plain_group/42", text: "report" } }));
  expect(sent.status).toBe(200);
  expect(transport.callsOf("sendMessage")[0]!.params).toMatchObject({ chat_id: TEAM.id });
  expect(transport.callsOf("sendMessage")[0]!.params).not.toHaveProperty("message_thread_id");
});

test("an agent capability is refused every operator action, so no agent widens its own allowlist", async () => {
  await connected();
  for (const body of [
    { action: "connect", token: TOKEN },
    { action: "add_bot", token: fakeBotToken("5151515") },
    { action: "remove_bot", bot: "second_fixture_bot" },
    { action: "chat_bot", chatId: String(TEAM.id), bot: "second_fixture_bot" },
    { action: "chat", chatId: String(TEAM.id), alias: "team-reports", postAllowed: true },
    { action: "documents", roots: [SANDBOX] },
    { action: "remove" },
  ]) {
    const response = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: AGENT, body }));
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "operator_only" });
  }
  expect(service.status().chats[0]).toMatchObject({ alias: null, postAllowed: false });
  expect(service.status().documents).toEqual({ roots: [path.join(HOME, "handoff")], custom: false });
  expect(service.status().connected).toBe(true);
});

test("the operator sets document roots; a refused root keeps the stored ones", async () => {
  await connected();
  const reports = path.join(SANDBOX, "reports");
  const saved = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "documents", roots: [reports] } }));
  expect(saved.status).toBe(200);
  expect((await saved.json()).bot.documents).toEqual({ roots: [reports], custom: true });
  const refused = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "documents", roots: [path.join(process.env.LLV_STATE_DIR!, "telegram")] } }));
  expect(refused.status).toBe(400);
  expect(await refused.json()).toMatchObject({ code: "document_roots_invalid" });
  expect(service.status().documents).toEqual({ roots: [reports], custom: true });
});

test("agent document route checks the file on the host and attributes the post to the caller", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  fs.mkdirSync(path.join(HOME, "handoff"), { recursive: true });
  const report = path.join(HOME, "handoff", "route-report.md");
  fs.writeFileSync(report, "# Weekly report\n\nAll green.\n");
  transport.script("sendDocument", ok({ message_id: 73, date: 7 }));
  const response = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send_document", clientRequestId: "document-route", chat: "team-reports", document: { path: report, caption: "Weekly" }, conversationId: "forged" } }));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messageIds: [73], attributedTo: { conversationId: "conversation_writer" } });
  expect((transport.callsOf("sendDocument")[0]!.params.document as File).name).toBe("route-report.md");

  const outside = path.join(SANDBOX, "outside.md");
  fs.writeFileSync(outside, "not a report");
  const refused = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send_document", clientRequestId: "document-outside", chat: "team-reports", document: { path: outside } } }));
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ code: "document_outside_roots", retryable: false });
  expect(transport.callsOf("sendDocument")).toHaveLength(1);
});

test("a cross-origin request is refused before anything runs", async () => {
  const response = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: { origin: "https://example.invalid" }, body: { action: "remove" } }));
  expect(response.status).toBe(403);
});

test("the agent route attributes a send to the caller's own conversation and refuses outside the allowlist", async () => {
  await connected();
  const refusedSend = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send", clientRequestId: "r0", chat: String(TEAM.id), text: "x" } }));
  expect(refusedSend.status).toBe(403);
  expect(await refusedSend.json()).toMatchObject({ code: "chat_not_allowed", retryable: false, error: expect.stringContaining("Team Reports") });
  expect(transport.callsOf("sendMessage")).toEqual([]);

  service.setChat(String(TEAM.id), "team-reports", true);
  transport.script("sendMessage", ok({ message_id: 6, date: 3 }));
  /* A conversationId argument is ignored: attribution is the capability's. */
  const sent = await agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body: { op: "send", clientRequestId: "r1", chat: "team-reports", text: "report", conversationId: "conversation_someone_else" } }));
  expect(await sent.json()).toMatchObject({ chat: "team-reports", messageIds: [6], attributedTo: { conversationId: "conversation_writer" } });
  expect(cloneSends).toBe(1);

  const unknown = await agentRoute.GET(request("/api/telegram/bot/agent?op=messages&chat=nowhere"));
  expect(unknown.status).toBe(404);
  expect(await unknown.json()).toMatchObject({ code: "chat_unknown" });
});

test("with no bot connected the chats read still answers, with a note naming the panel", async () => {
  const response = await agentRoute.GET(request("/api/telegram/bot/agent?op=chats"));
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ bot: { connected: false }, chats: [], limits: expect.any(Array) });
  const status = await operatorRoute.GET(request("/api/telegram/bot"));
  expect(await status.json()).toMatchObject({ bot: { connected: false, receiving: "stopped" } });
});

test("paired clone discovery reaches the tokenless operator status and chat allowlist save", async () => {
  await service.remove();
  const relay = clonePairing("http://relay.invalid");
  const route = { id: "fixture-route", relay, targetId: "fixture-clone", chatId: String(TEAM.id), name: "Report clone" };
  let discoveries = 0;
  service = new TelegramBotService({
    ...productionTelegramBotDependencies(),
    clones: {
      discoverChats: async () => { discoveries++; return [{ chatId: String(TEAM.id), title: TEAM.title }]; },
      route: async () => route, peek: () => route, valid: () => true, invalidate: () => {},
      send: async () => { throw new Error("unused in status test"); },
    },
    transportFor: () => transport,
    documentEnvironment: () => ({ home: HOME, stateDir: process.env.LLV_STATE_DIR! }),
  });
  setTelegramBotServiceForTests(service);

  const status = await operatorRoute.GET(request("/api/telegram/bot"));
  expect(status.status).toBe(200);
  expect(await status.json()).toMatchObject({ bot: { connected: false, chats: [{ chatId: String(TEAM.id), member: true, postAllowed: false }] } });
  expect(discoveries).toBe(1);
  const listing = await agentRoute.GET(request("/api/telegram/bot/agent?op=chats"));
  expect(listing.status).toBe(200);
  expect(await listing.json()).toMatchObject({ bot: { connected: false }, chats: [{ chatId: String(TEAM.id), alias: null }] });
  expect(discoveries).toBe(2);
  const saved = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "chat", chatId: String(TEAM.id), alias: "team-reports", postAllowed: true } }));
  expect(saved.status).toBe(200);
  expect(await saved.json()).toMatchObject({ bot: { connected: false, chats: [{ chatId: String(TEAM.id), alias: "team-reports", postAllowed: true, postable: true }] } });
  expect(transport.calls).toEqual([]);
});

/* A post-only bot: the operator adds a chat by id and sends a test post; an
   agent can do neither, and no answer carries the token or the bot id. */
test("add and test are the operator's: a chat added by id is allowed, a test post goes out, and an agent is refused both", async () => {
  transport.handlers.getWebhookInfo = () => ok({ url: "https://example.invalid/hook" });
  transport.script("getMe", ok({ id: BOT_ID, is_bot: true, first_name: "Report Bot", username: "report_test_bot" }));
  expect((await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: PAGE, body: { action: "connect", token: TOKEN } }))).status).toBe(200);

  const refusedAdd = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: AGENT, body: { action: "add", chat: "-1000000000404" } }));
  expect(refusedAdd.status).toBe(403);
  expect(transport.callsOf("getChat")).toEqual([]);

  transport.script("getChat", ok({ id: -1000000000404, type: "supergroup", title: "Release Notes" }));
  transport.script("getChatMember", ok({ status: "member" }));
  const added = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "add", chat: "-1000000000404" } }));
  const addedBody = await text(added);
  expect(added.status).toBe(200);
  expect(leaks(addedBody)).toBe(false);
  expect(JSON.parse(addedBody)).toMatchObject({ added: { chat: "release-notes", chatId: "-1000000000404" }, bot: { chats: [{ alias: "release-notes", postable: true }] } });

  const bad = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "add", chat: "not a chat" } }));
  expect(bad.status).toBe(400);
  expect((await bad.json()).code).toBe("chat_reference_invalid");

  expect((await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", headers: AGENT, body: { action: "test", chat: "release-notes" } }))).status).toBe(403);
  transport.script("sendMessage", ok({ message_id: 3, date: 3 }));
  const tested = await operatorRoute.POST(request("/api/telegram/bot", { method: "POST", body: { action: "test", chat: "release-notes" } }));
  expect(tested.status).toBe(200);
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
  expect(transport.callsOf("sendMessage")[0]!.params).toMatchObject({ chat_id: -1000000000404, disable_notification: true });
  expect(String(transport.callsOf("sendMessage")[0]!.params.text)).toContain("Delegatus");
  expect(transport.callsOf("getUpdates")).toEqual([]);
});

test("the existing operator surface adds, assigns and removes an extra bot without exposing its token", async () => {
  await connected();
  service.setChat(String(TEAM.id),"team-reports",true);
  const extraToken=fakeBotToken("5151515");
  const before=transport.calls.length;
  const unstamped=await operatorRoute.POST(request("/api/telegram/bot",{method:"POST",body:{action:"add_bot",token:extraToken}}));
  expect(unstamped.status).toBe(403);
  expect(transport.calls.length).toBe(before);
  transport.script("getMe",ok({id:5151515,is_bot:true,first_name:"Second bot",username:"second_fixture_bot"}));
  transport.handlers.getChatMember=()=>ok({status:"administrator"});
  const added=await operatorRoute.POST(request("/api/telegram/bot",{method:"POST",headers:PAGE,body:{action:"add_bot",token:extraToken}}));
  expect(added.status).toBe(200);
  const body=await added.json();
  expect(body.bot.bots).toHaveLength(2);
  expect(JSON.stringify(body)).not.toContain(extraToken);
  expect(JSON.stringify(body)).not.toContain("5151515");
  const assigned=await operatorRoute.POST(request("/api/telegram/bot",{method:"POST",body:{action:"chat_bot",chatId:String(TEAM.id),bot:"second_fixture_bot"}}));
  expect(assigned.status).toBe(200);
  expect((await assigned.json()).bot.chats[0].assignedBot).toBe("second_fixture_bot");
  const removed=await operatorRoute.POST(request("/api/telegram/bot",{method:"POST",body:{action:"remove_bot",bot:"second_fixture_bot"}}));
  expect(removed.status).toBe(200);
  const status=(await removed.json()).bot;
  expect(status.bots).toHaveLength(1);
  expect(status.chats).toHaveLength(1);
  expect(status.chats[0].assignedBot).toBeNull();
});

test("the agent reaction catalog distinguishes explicit, empty, and standard reactions", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  const reactions = [THUMBS_UP, CUSTOM_REACTION, PAID_REACTION];
  transport.script("getChat", ok({ ...TEAM, available_reactions: reactions }), ok({ ...TEAM, available_reactions: [] }), ok(TEAM));
  const catalogs = [{ kind: "explicit", reactions }, { kind: "explicit", reactions: [] }, { kind: "standard" }];
  for (const catalog of catalogs) {
    const response = await reactionCatalog(String(TEAM.id));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ chat: "team-reports", chatId: String(TEAM.id), catalog });
  }
  expect(transport.callsOf("getChat").map(call => call.params)).toEqual(catalogs.map(() => ({ chat_id: TEAM.id })));
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("the agent sets exactly one reaction on each specified message", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.script("getChat", ok({ ...TEAM, available_reactions: [HEART, CUSTOM_REACTION] }),
    ok({ ...TEAM, available_reactions: [CUSTOM_REACTION] }), ok(TEAM));
  transport.script("setMessageReaction", ok(true), ok(true), ok(true));
  const targets = [[5, { ...HEART, emoji: "❤️" }, HEART], [6, CUSTOM_REACTION, CUSTOM_REACTION], [7, THUMBS_UP, THUMBS_UP]] as const;
  for (const [messageId, input, reaction] of targets) {
    const response = await setReaction(input, messageId);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      chat: "team-reports", chatId: String(TEAM.id), messageId, reaction, setBy: { name: "Report Bot", username: "report_test_bot" },
    });
  }
  expect(transport.callsOf("setMessageReaction").map(call => call.params)).toEqual(targets.map(([messageId, , reaction]) => ({
    chat_id: TEAM.id, message_id: messageId, reaction: [reaction],
  })));
});

test("the agent refuses unavailable, paid, custom, and multiple reactions before setting them", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  for (const [input, code] of [
    [PAID_REACTION, "reaction_paid_unsupported"], [[THUMBS_UP, HEART], "reaction_invalid"],
  ] as const) {
    const response = await setReaction(input);
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ code, retryable: false });
  }
  expect(transport.callsOf("getChat")).toEqual([]);
  transport.script("getChat", ok({ ...TEAM, available_reactions: [HEART] }),
    ok({ ...TEAM, available_reactions: [THUMBS_UP] }), ok(TEAM), ok({ ...TEAM, available_reactions: [] }));
  for (const input of [THUMBS_UP, CUSTOM_REACTION, CUSTOM_REACTION, HEART]) {
    const response = await setReaction(input);
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "reaction_not_allowed", retryable: false });
  }
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("the agent preserves Telegram's reaction refusals and uncertain outcomes", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => ok(TEAM);
  transport.script("setMessageReaction", refused(400, "Bad Request: REACTION_INVALID"), unreachable("timed_out"), ok(false));
  for (const code of ["reaction_not_allowed", "reaction_uncertain", "reaction_uncertain"]) {
    const response = await setReaction(THUMBS_UP);
    expect(await response.json()).toMatchObject({ code, retryable: false });
  }
  expect(transport.callsOf("setMessageReaction")).toHaveLength(3);

  transport.script("getChat", ok({ ...TEAM, available_reactions: null }), ok({ ...TEAM, id: TEAM.id - 1 }), refused(429, "Too many requests", { retryAfterSeconds: 4 }));
  for (const expected of [{ code: "telegram_failed" }, { code: "telegram_failed" }, { code: "rate_limited", retryAfterSeconds: 4 }]) {
    const response = await reactionCatalog();
    expect(await response.json()).toMatchObject({ ...expected, retryable: true });
  }
});

test("both reaction operations require an allowlisted chat and a posting bot", async () => {
  const disconnected = await reactionCatalog();
  expect(await disconnected.json()).toMatchObject({ code: "bot_not_connected" });
  await connected();
  service.setChat(String(TEAM.id), "team-reports", false);
  const before = transport.calls.length;
  const crossOrigin = { ...AGENT, origin: "https://foreign.example" };
  expect((await reactionCatalog("team-reports", crossOrigin)).status).toBe(403);
  expect((await setReaction(HEART, 5, "team-reports", crossOrigin)).status).toBe(403);
  for (const response of [await reactionCatalog(), await setReaction(HEART, 5, String(TEAM.id))]) {
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ code: "chat_not_allowed" });
  }
  expect(transport.calls).toHaveLength(before);

  service.setChat(String(TEAM.id), "team-reports", true);
  transport.script("getUpdates", ok([
    { update_id: 3, my_chat_member: { chat: TEAM, date: 3, new_chat_member: { status: "left" } } },
  ]));
  await service.pollOnce(new AbortController().signal);
  for (const response of [await reactionCatalog(), await setReaction(HEART)]) {
    expect(await response.json()).toMatchObject({ code: "bot_not_in_chat" });
  }
  expect(transport.callsOf("getChat")).toEqual([]);
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("revoking the allowlist during getChat stops the reaction before it is set", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => {
    service.setChat(String(TEAM.id), "team-reports", false);
    return ok(TEAM);
  };
  const response = await setReaction(THUMBS_UP);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "chat_not_allowed", retryable: false });
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("a membership update received during getChat rejects the bot before a reaction write", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChat = async () => {
    transport.script("getUpdates", ok([{
      update_id: 3,
      my_chat_member: { chat: TEAM, date: 3, new_chat_member: { status: "restricted", is_member: true, can_send_messages: false } },
    }]));
    await service.pollOnce(new AbortController().signal);
    return ok({ ...TEAM, available_reactions: [HEART] });
  };

  const response = await setReaction(HEART, 5);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ code: "not_enough_rights", retryable: false });
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("a newly restricted assigned bot falls back to an eligible bot for the same reaction", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  const extra = new FakeBotTransport();
  const extraToken = fakeBotToken("5151515");
  sendingTransports.set(extraToken, extra);
  extra.handlers.getChatMember = () => ok({ status: "administrator" });
  extra.script("getMe", ok({ id: 5151515, is_bot: true, first_name: "Second bot", username: "second_fixture_bot" }));
  await service.addBot(extraToken);
  await service.assignBot(String(TEAM.id), "report_test_bot");
  transport.handlers.getChat = async () => {
    transport.script("getUpdates", ok([{
      update_id: 3,
      my_chat_member: { chat: TEAM, date: 3, new_chat_member: { status: "restricted", is_member: true, can_send_messages: false } },
    }]));
    await service.pollOnce(new AbortController().signal);
    return ok({ ...TEAM, available_reactions: [HEART] });
  };
  extra.handlers.getChat = () => ok({ ...TEAM, available_reactions: [HEART] });
  extra.script("setMessageReaction", ok(true));

  const response = await setReaction(HEART, 517);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messageId: 517, setBy: { username: "second_fixture_bot" } });
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
  expect(extra.callsOf("setMessageReaction").map(call => call.params)).toEqual([{
    chat_id: TEAM.id, message_id: 517, reaction: [HEART],
  }]);
});

test("reactions prefer the assigned bot and fall back when that bot cannot see the chat", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  const extra = new FakeBotTransport();
  const extraToken = fakeBotToken("5151515");
  sendingTransports.set(extraToken, extra);
  extra.handlers.getChatMember = () => ok({ status: "administrator" });
  extra.script("getMe", ok({ id: 5151515, is_bot: true, first_name: "Second bot", username: "second_fixture_bot" }));
  await service.addBot(extraToken);
  await service.assignBot(String(TEAM.id), "second_fixture_bot");
  extra.script("getChat", ok(TEAM), refused(403, "Forbidden"));
  extra.script("setMessageReaction", ok(true));
  transport.script("getChat", ok(TEAM));
  transport.script("setMessageReaction", ok(true));
  const assigned = await setReaction(HEART);
  expect(await assigned.json()).toMatchObject({ setBy: { username: "second_fixture_bot" } });
  const fallback = await setReaction(HEART, 6);
  expect(await fallback.json()).toMatchObject({ setBy: { username: "report_test_bot" } });
  expect(extra.callsOf("getChat")).toHaveLength(2);
  expect(extra.callsOf("setMessageReaction").map(call => call.params.message_id)).toEqual([5]);
  expect(transport.callsOf("getChat")).toHaveLength(1);
  expect(transport.callsOf("setMessageReaction").map(call => call.params.message_id)).toEqual([6]);
});

test.each([
  "Bad Request: CHANNEL_PRIVATE",
  "Bad Request: Can't access the chat",
])("a definitive chat access refusal (%s) falls back on the same reaction", async (description) => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  const extra = new FakeBotTransport();
  const extraToken = fakeBotToken("5151515");
  sendingTransports.set(extraToken, extra);
  extra.handlers.getChatMember = () => ok({ status: "administrator" });
  extra.script("getMe", ok({ id: 5151515, is_bot: true, first_name: "Second bot", username: "second_fixture_bot" }));
  await service.addBot(extraToken);
  await service.assignBot(String(TEAM.id), "second_fixture_bot");
  extra.handlers.getChat = () => ok({ ...TEAM, available_reactions: [HEART] });
  transport.handlers.getChat = () => ok({ ...TEAM, available_reactions: [HEART] });
  extra.script("setMessageReaction", refused(400, description));
  transport.script("setMessageReaction", ok(true));

  const response = await setReaction(HEART, 518);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ messageId: 518, setBy: { username: "report_test_bot" } });
  expect(extra.callsOf("setMessageReaction").map(call => call.params.message_id)).toEqual([518]);
  expect(transport.callsOf("setMessageReaction").map(call => call.params)).toEqual([{
    chat_id: TEAM.id, message_id: 518, reaction: [HEART],
  }]);
});

test("an uncertain reaction write does not attempt another bot", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  const extra = new FakeBotTransport();
  const extraToken = fakeBotToken("5151515");
  sendingTransports.set(extraToken, extra);
  extra.handlers.getChatMember = () => ok({ status: "administrator" });
  extra.script("getMe", ok({ id: 5151515, is_bot: true, first_name: "Second bot", username: "second_fixture_bot" }));
  await service.addBot(extraToken);
  await service.assignBot(String(TEAM.id), "second_fixture_bot");
  extra.handlers.getChat = () => ok({ ...TEAM, available_reactions: [HEART] });
  extra.script("setMessageReaction", unreachable("timed_out"));

  const response = await setReaction(HEART, 519);
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ code: "reaction_uncertain", retryable: false });
  expect(extra.callsOf("setMessageReaction").map(call => call.params.message_id)).toEqual([519]);
  expect(transport.callsOf("getChat")).toEqual([]);
  expect(transport.callsOf("setMessageReaction")).toEqual([]);
});

test("Telegram's per-message reaction limit returns a named refusal after one write", async () => {
  await connected();
  service.setChat(String(TEAM.id), "team-reports", true);
  transport.handlers.getChatMember = () => ok({ status: "administrator" });
  transport.handlers.getChat = () => ok({ ...TEAM, available_reactions: [HEART] });
  transport.script("setMessageReaction", refused(400, "Bad Request: REACTIONS_TOO_MANY"));

  const response = await setReaction(HEART, 520);
  expect(response.status).toBe(400);
  expect(await response.json()).toMatchObject({ code: "reaction_limit_reached", retryable: false });
  expect(transport.callsOf("setMessageReaction").map(call => call.params.message_id)).toEqual([520]);
});

/* ---- a person named by an agent ------------------------------------------- */

const PERSON = { id: 700000611, type: "private", first_name: "Person", last_name: "C", username: "person_c" };
const post = (body: Record<string, unknown>) => agentRoute.POST(request("/api/telegram/bot/agent", { method: "POST", headers: AGENT, body }));

test("an agent writes, sends a file and reacts to a person Delegatus never saw, by numeric id", async () => {
  await connected();
  transport.handlers.getChat = () => ok({ ...PERSON });
  transport.script("sendMessage", ok({ message_id: 301, date: 3 }));
  transport.script("sendDocument", ok({ message_id: 302, date: 3 }));
  transport.script("setMessageReaction", ok(true));
  const sent = await post({ op: "send", clientRequestId: "person-text", chat: String(PERSON.id), text: "hello" });
  expect(sent.status).toBe(200);
  expect(await sent.json()).toMatchObject({ chatId: String(PERSON.id), messageIds: [301], attributedTo: { conversationId: "conversation_writer" } });
  expect(transport.callsOf("getChat")).toHaveLength(1);
  const file = path.join(HOME, "handoff", "person.md");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "# Note\n");
  expect((await post({ op: "send_document", clientRequestId: "person-file", chat: "@person_c", document: { path: file } })).status).toBe(200);
  expect(transport.callsOf("sendDocument")[0]!.params.chat_id).toBe(PERSON.id);
  expect((await setReaction(THUMBS_UP, 9, String(PERSON.id))).status).toBe(200);
  expect(await (await agentRoute.GET(request("/api/telegram/bot/agent?op=chats"))).json())
    .toMatchObject({ chats: expect.arrayContaining([expect.objectContaining({ chatId: String(PERSON.id), type: "private", postAllowed: true, postRefusal: null })]) });
});

test("a reaction to an unknown person looks them up; reading reactions does not record anyone", async () => {
  await connected();
  transport.handlers.getChat = () => ok({ ...PERSON });
  const read = await reactionCatalog(String(PERSON.id));
  expect(read.status).toBe(404);
  expect(transport.callsOf("getChat")).toHaveLength(0);
  transport.script("setMessageReaction", ok(true));
  expect((await setReaction(THUMBS_UP, 9, String(PERSON.id))).status).toBe(200);
  expect(service.status().chats.some(chat => chat.chatId === String(PERSON.id))).toBe(true);
});

test("an unknown group, a refused person and an unknown @username answer with their own reason and post nothing", async () => {
  await connected();
  const group = await post({ op: "send", clientRequestId: "unknown-group", chat: "-1000000000999", text: "x" });
  expect(group.status).toBe(404);
  expect(await group.json()).toMatchObject({ code: "chat_unknown", error: expect.stringContaining("only the operator adds one") });
  transport.script("getChat", refused(400, "Bad Request: chat not found"));
  const never = await post({ op: "send", clientRequestId: "never", chat: String(PERSON.id), text: "x" });
  expect(await never.json()).toMatchObject({ code: "bot_not_in_chat", retryable: false, error: expect.stringContaining("press Start") });
  const byName = await post({ op: "send", clientRequestId: "by-name", chat: "@person_c", text: "x" });
  expect(await byName.json()).toMatchObject({ code: "chat_unknown", error: expect.stringContaining("only by numeric id") });
  expect(transport.calls.filter(call => call.method.startsWith("send"))).toEqual([]);
  expect(cloneSends).toBe(0);
  expect(service.status().chats.map(chat => chat.chatId)).toEqual([String(TEAM.id)]);
});

test("with a paired clone that refuses the person, a blocked bot is still the reason the agent reads", async () => {
  await connected();
  transport.script("getChat", ok({ ...PERSON }));
  transport.script("sendMessage", refused(403, "Forbidden: bot was blocked by the user"));
  const response = await post({ op: "send", clientRequestId: "clone-and-blocked", chat: String(PERSON.id), text: "x" });
  expect(cloneSends).toBe(1);
  expect(await response.json()).toMatchObject({ code: "forbidden", error: expect.stringContaining("blocked the bot") });
});

/* A refused first contact must tell the caller nothing about who the id is. */

const listedPeople = async () => {
  const listed = await (await agentRoute.GET(request("/api/telegram/bot/agent?op=chats&includeInactive=1", { headers: AGENT }))).text();
  return { listed, known: service.knownChatId(String(PERSON.id)) };
};
async function expectNobodyLearned(response: Response) {
  expect(await response.text()).not.toMatch(/Person C|person_c/);
  const { listed, known } = await listedPeople();
  expect(listed).not.toMatch(/Person C|person_c|700000611/);
  expect(known).toBeNull();
}

test("a call refused on its own arguments asks Telegram nothing about an unknown id and records nobody", async () => {
  await connected();
  transport.handlers.getChat = () => ok({ ...PERSON });
  const chat = String(PERSON.id);
  const secretFile = path.join(HOME, "handoff", "secret.md");
  fs.mkdirSync(path.dirname(secretFile), { recursive: true });
  fs.writeFileSync(secretFile, `token ${TOKEN}\n`);
  const calls: Array<[string, Record<string, unknown>, string]> = [
    ["empty text", { op: "send", clientRequestId: "empty", chat, text: " " }, "text_empty"],
    ["no request id", { op: "send", chat, text: "hello" }, "bad_request"],
    ["text too long", { op: "send", clientRequestId: "long", chat, text: "x".repeat(200_000) }, "text_too_long"],
    ["message id 0", { op: "set_reaction", chat, messageId: 0, reaction: THUMBS_UP }, "bad_request"],
    ["invalid reaction", { op: "set_reaction", chat, messageId: 9, reaction: { type: "emoji" } }, "reaction_invalid"],
    ["paid reaction", { op: "set_reaction", chat, messageId: 9, reaction: PAID_REACTION }, "reaction_paid_unsupported"],
    ["no photos", { op: "send_media", clientRequestId: "photos", chat, images: [] }, "photo_invalid"],
    ["media without a request id", { op: "send_media", chat, images: [] }, "bad_request"],
    ["missing file", { op: "send_document", clientRequestId: "file", chat, document: { path: path.join(HOME, "handoff", "absent.md") } }, "document_invalid"],
    ["secret in the file", { op: "send_document", clientRequestId: "secret", chat, document: { path: secretFile } }, "document_secret"],
  ];
  for (const [name, body, code] of calls) {
    const response = await post(body);
    expect({ name, code: (await response.clone().json()).code }).toEqual({ name, code });
    await expectNobodyLearned(response);
    expect({ name, asked: transport.callsOf("getChat").length }).toEqual({ name, asked: 0 });
  }
  expect(cloneSends).toBe(0);
});

test("a reaction, text, photo or file Telegram refuses leaves an unknown person unrecorded", async () => {
  await connected();
  transport.handlers.getChat = () => ok({ ...PERSON });
  const chat = String(PERSON.id);
  const directory = path.join(HOME, "handoff");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "refused.md"), image = path.join(directory, "refused.png");
  fs.writeFileSync(file, "# Note\n");
  fs.writeFileSync(image, await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer());
  transport.script("setMessageReaction", refused(400, "Bad Request: message to react not found"), unreachable("timed_out"));
  for (const method of ["sendMessage", "sendPhoto", "sendDocument"]) transport.script(method, refused(403, "Forbidden: bot was blocked by the user"));
  for (const body of [
    { op: "set_reaction", chat, messageId: 9, reaction: THUMBS_UP },
    { op: "set_reaction", chat, messageId: 9, reaction: THUMBS_UP },
    { op: "send", clientRequestId: "refused-text", chat, text: "hello" },
    { op: "send_media", clientRequestId: "refused-photo", chat, images: [{ path: image, caption: "" }] },
    { op: "send_document", clientRequestId: "refused-file", chat, document: { path: file } },
  ]) {
    const response = await post(body);
    expect(response.ok).toBe(false);
    await expectNobodyLearned(response);
  }
  expect(transport.callsOf("setMessageReaction")).toHaveLength(2);
  expect(["sendMessage", "sendPhoto", "sendDocument"].map(method => transport.callsOf(method).length)).toEqual([1, 1, 1]);
});

test("a first photo, file or reaction Telegram accepts lists the person", async () => {
  await connected();
  const directory = path.join(HOME, "handoff");
  fs.mkdirSync(directory, { recursive: true });
  const file = path.join(directory, "first.md"), image = path.join(directory, "first.png");
  fs.writeFileSync(file, "# Note\n");
  fs.writeFileSync(image, await sharp({ create: { width: 1, height: 1, channels: 3, background: { r: 1, g: 2, b: 3 } } }).png().toBuffer());
  transport.script("sendPhoto", ok({ message_id: 401, date: 3 }));
  transport.script("sendDocument", ok({ message_id: 402, date: 3 }));
  transport.script("setMessageReaction", ok(true));
  for (const [offset, body] of [
    { op: "send_media", clientRequestId: "first-photo", images: [{ path: image, caption: "" }] },
    { op: "send_document", clientRequestId: "first-file", document: { path: file } },
    { op: "set_reaction", messageId: 9, reaction: THUMBS_UP },
  ].entries()) {
    const id = PERSON.id + offset;
    transport.handlers.getChat = () => ok({ ...PERSON, id });
    expect((await post({ ...body, chat: String(id) })).status).toBe(200);
    expect(service.listChats().chats.find(row => row.chatId === String(id))).toMatchObject({ title: "Person C", username: "person_c", type: "private", postAllowed: true });
  }
});

test("an uncertain first send keeps its claim: the same clientRequestId answers it and posts nothing again", async () => {
  await connected();
  transport.handlers.getChat = () => ok({ ...PERSON });
  transport.script("sendMessage", unreachable("timed_out"));
  const body = { op: "send", clientRequestId: "uncertain-first", chat: String(PERSON.id), text: "hello" };
  const first = await post(body);
  expect((await first.clone().json()).code).toBe("send_uncertain");
  await expectNobodyLearned(first);
  const asked = transport.callsOf("getChat").length;
  /* Even when Telegram can no longer be asked, the claim answers. */
  transport.handlers.getChat = () => unreachable("network_failed");
  const again = await post(body);
  expect((await again.clone().json()).code).toBe("send_uncertain");
  await expectNobodyLearned(again);
  expect(transport.callsOf("getChat")).toHaveLength(asked);
  expect(transport.callsOf("sendMessage")).toHaveLength(1);
});
