import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { clonePairing, cloneReceipt, cloneTargets } from "@/lib/externalRelay/clone.fixture";
import { CloneDirectory, cloneDirectory } from "@/lib/externalRelay/cloneDirectory";
import { sendAsClone, type CloneSendInput } from "@/lib/externalRelay/cloneSend";
import { cloneMethodDescriptor } from "@/lib/externalRelay/cloneMethods.fixture";
import { destinationTarget } from "@/lib/externalRelay/ownerDestination.fixture";
import { recordManagerReport } from "@/lib/bridge/service";
import * as authority from "@/lib/orchestrator/authority";
import { setReportTelegram } from "@/lib/projects/settings";
import { VIEWER_SPAWN_CAPABILITY_HEADER } from "@/lib/agent/spawnPolicy";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { refreshRelayDescriptorFeatures } from "@/lib/externalRelay/poller";
import { updateRelayStore } from "@/lib/externalRelay/store";
import * as knownRelays from "@/lib/externalRelay/knownRelays";
import { TelegramBotService, productionTelegramBotDependencies } from "./service";
import { FakeBotTransport, fakeBotToken, ok, unreachable } from "./fakeTransport";
import { outboundState } from "./outbound";
import { telegramBotTokenPath } from "./transport";
import type { ClonePostingPort } from "./clone";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { NextRequest } from "next/server";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { POST as agentPost } from "@/app/api/telegram/bot/agent/route";
import { setTelegramBotServiceForTests } from "./service";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { setMcpHttpDependenciesForTests } from "@/lib/mcp/http";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { viewerMcpBindings, viewerMcpToolPolicy, productionViewerControlDependencies } from "@/lib/mcp/bindings";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clone-bot-")), prior = process.env.LLV_STATE_DIR;
const group = { id: -1000000000101, type: "supergroup", title: "Fixture reports", is_forum: true };
let service: TelegramBotService, bot: FakeBotTransport, server: Awaited<ReturnType<typeof startTestRelay>>;
let directory: CloneDirectory, port: ClonePostingPort, relay: ReturnType<typeof clonePairing>;
let store: ReturnType<ReturnType<typeof productionTelegramBotDependencies>["openStore"]>;
let sends: CloneSendInput[], discoveries: number, answer: (input: CloneSendInput) => ReturnType<Parameters<typeof startTestRelay>[0]>;
let descriptorFeature: boolean | "unavailable" | "wrong-api", descriptorReads: number;
let beforeDescriptor: (() => Promise<void>) | undefined;
let now: number, sequence = 0;
beforeEach(async () => {
  now = Date.parse("2026-10-20T12:00:00Z"); sends = []; discoveries = 0;
  descriptorFeature = "unavailable"; descriptorReads = 0; beforeDescriptor = undefined;
  process.env.LLV_STATE_DIR = path.join(root, String(++sequence));
  answer = () => ({ body: cloneReceipt(100 + sends.length) });
  server = await startTestRelay(async (req, body) => {
    if (req.url === "/.well-known/delegatus-relay.json") {
      descriptorReads++;
      await beforeDescriptor?.();
      if (descriptorFeature === "unavailable") return { status: 404 };
      const descriptor = cloneMethodDescriptor(server.origin);
      return { body: { ...descriptor, api_base: descriptorFeature === "wrong-api" ? `${server.origin}/other/v1` : descriptor.api_base,
        features: descriptorFeature ? [...descriptor.features, "relay_publication_kind"] : descriptor.features } };
    }
    if (req.url!.includes("include=chats")) { discoveries++; return { body: cloneTargets() }; }
    if (!req.url!.endsWith("/send")) throw new Error("unexpected relay route");
    sends.push(body as CloneSendInput); return answer(body as CloneSendInput);
  });
  relay = clonePairing(server.origin);
  relay.targets[0]!.answered_by = "install";
  directory = new CloneDirectory({ file: path.join(process.env.LLV_STATE_DIR, "clones.json"), relays: () => [relay], now: () => now, origin: server.origin });
  port = { route: (chat, options) => directory.route(chat, options), peek: chat => directory.peek(chat), valid: (r, chat) => directory.valid(r, chat),
    refreshAuthority: () => directory.refreshAuthoritySnapshot(),
    privateRefusal: () => directory.privateRefusal(),
    invalidate: (r, kind) => directory.invalidate(r, kind),
    send: (r, input, options) => sendAsClone(r.relay, r.targetId, input, { ...options, now: () => now, deadline: now + 300,
      sleep: async ms => { now += ms; } }) };
  bot = new FakeBotTransport();
  bot.handlers.getMe = () => ok({ id: 4242424, is_bot: true, first_name: "Fixture bot", username: "fixture_bot" });
  bot.handlers.getWebhookInfo = () => ok({ url: "https://example.invalid/webhook" });
  bot.handlers.getChatMember = () => ok({ status: "administrator" });
  bot.handlers.sendMessage = () => ok({ message_id: 201, date: Math.floor(now / 1000) });
  service = new TelegramBotService({ ...productionTelegramBotDependencies(), clones: port, now: () => new Date(now),
    transportFor: () => bot, documentEnvironment: () => ({ home: root, stateDir: process.env.LLV_STATE_DIR! }) });
  await service.connect(fakeBotToken("4242424"));
  store = productionTelegramBotDependencies().openStore();
  store.recordLookedUpChat(group, "member", new Date(now)); service.setChat(String(group.id), "reports", true);
  await directory.route(String(group.id));
});

test("owner text fallback rechecks the verified clone before dispatch and refuses a changed pairing", async () => {
  const known = spyOn(knownRelays, "knownRelay").mockReturnValue({ id: "celestia", name: "Fixture relay", origin: server.origin });
  relay.targets[0] = destinationTarget("fixture-clone");
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const send = port.send;
  let preparing = false;
  port.send = (route, input, options) => {
    preparing = true;
    updateRelayStore(s => ({ ...s, relays: s.relays.map(pairing => ({ ...pairing, paused: true })) }));
    return send(route, input, options);
  };
  try {
    await expect(service.sendOwnerReview({ clientRequestId: "owner-pairing-change",
      message: { markdown: "Decision", images: [] } })).rejects.toMatchObject({ code: "chat_not_allowed" });
    expect(preparing).toBe(true);
    expect(sends).toHaveLength(0);
    expect(bot.callsOf("sendMessage")).toHaveLength(0);
    expect(bot.callsOf("sendRichMessage")).toHaveLength(0);
  } finally { known.mockRestore(); }
});

test.each([
  ["owner", "advertised"], ["owner", "absent"], ["owner", "unavailable"], ["owner", "wrong-api"],
  ["owner", "held"],
  ["other private chat", "advertised"], ["group", "advertised"],
] as const)("stored bridge report in %s with descriptor feature %s", async (destination, feature) => {
  descriptorFeature = feature === "advertised" ? true : feature === "absent" ? false : feature === "held" ? "unavailable" : feature;
  const project = "repo-fixture-reports";
  const conversationId = "conversation_fixture_seat";
  const chatId = destination === "group" ? String(group.id) : destination === "owner" ? relay.owner.id : "700000102";
  if (destination !== "group") {
    store.recordLookedUpChat({ id: Number(chatId), type: "private" }, "member", new Date(now));
    service.setChat(chatId, "private-reports", true);
  }
  const reportChat = destination === "group" ? "reports" : "private-reports";
  const html = "<b>Stored report</b>";
  setReportTelegram(project, { chat: reportChat, name: "Fixture" }, "operator");
  const report = recordManagerReport({ key: "stored-report", project, class: "completed", at: new Date(now).toISOString(),
    body: "Stored report", origin: { kind: "manager", role: "orchestrator", conversationId }, telegram: { chat: reportChat, html } })!;
  const caller = spyOn(authority, "authorizedManagerSeats").mockReturnValue([{ project, path: null, conversationId }]);
  const known = spyOn(knownRelays, "knownRelay").mockReturnValue({ id: "celestia", name: "Fixture relay", origin: server.origin });
  port.supportsPublicationKind = route => cloneDirectory().supportsPublicationKind(route);
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  const held = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>();
  if (feature === "held") beforeDescriptor = async () => { entered.resolve(); await held.promise; };
  const refresh = refreshRelayDescriptorFeatures(relay.id);
  setTelegramBotServiceForTests(service);
  setCallerConversationResolverForTests(() => conversationId);
  const post = (body: Record<string, unknown>) => agentPost(new NextRequest("http://127.0.0.1/api/telegram/bot/agent", {
    method: "POST", headers: { host: "127.0.0.1", "content-type": "application/json", [VIEWER_SPAWN_CAPABILITY_HEADER]: "a".repeat(43) },
    body: JSON.stringify({ op: "send", ...body }),
  }));
  try {
    if (feature === "held") await entered.promise;
    else await refresh;
    const request = { reportId: report.id, clientRequestId: `bridge-report:${report.id}` };
    // The held descriptor stays at its barrier until the POST result is verified.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const posting = post(request);
    const published = await (feature === "held" ? Promise.race([posting, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("report waited for the descriptor")), 2000);
    })]).finally(() => clearTimeout(timer)) : posting).catch(async error => {
      held.resolve();
      await posting;
      throw error;
    });
    expect(published.status, await published.clone().text()).toBe(200);
    expect(await published.json()).toMatchObject({ messageIds: [101] });
    expect((await post(request)).status).toBe(200);
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({ chat_id: Number(chatId), text: html, parse_mode: "HTML", silent: true });
    if (destination === "owner" && feature === "advertised") expect(sends[0]).toHaveProperty("publication_kind", "report");
    else expect(sends[0]).not.toHaveProperty("publication_kind");

    const ordinary = await post({ chat: reportChat, clientRequestId: "ordinary", text: "Ordinary message",
      publication_kind: "report", publicationKind: "form" });
    expect(ordinary.status).toBe(200);
    expect(sends).toHaveLength(2);
    expect(sends[1]).toMatchObject({ chat_id: Number(chatId), text: "Ordinary message" });
    expect(sends[1]).not.toHaveProperty("publication_kind");
    expect(descriptorReads).toBe(1);
    expect(bot.callsOf("sendMessage")).toHaveLength(0);
  } finally {
    held.resolve();
    await refresh;
    known.mockRestore();
    caller.mockRestore();
    setTelegramBotServiceForTests(null);
    setCallerConversationResolverForTests(null);
  }
});
test.each(["unused", "uncertain", "received"] as const)("the other private destination uses the clone, with fallback governed by %s", async mode => {
  const id = "700000102";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, "member", new Date(now));
  service.setChat(id, "fixture-private", true);
  answer = () => mode === "received" ? { body: cloneReceipt() }
    : { status: 403, body: { error: { code: "chat_not_allowed", key_state: mode } } };
  const input = { conversationId: null, clientRequestId: "other-private", chat: "fixture-private", text: "Fixture private" };
  if (mode === "uncertain") {
    await expect(service.send(input)).rejects.toMatchObject({ code: "send_uncertain" });
    await expect(service.send(input)).rejects.toMatchObject({ code: "send_uncertain" });
  } else {
    const result = await service.send(input);
    if (mode === "unused") {
      expect(result.refusals).toMatchObject([{ code: "chat_not_allowed", reason: "Posting to the chat is not allowed" }]);
      expect(service.listChats({ includeInactive: true }).chats.find(chat => chat.chatId === id)?.lastDelivery)
        .toMatchObject({ state: "sent", refusals: [{ bot: { name: "Report clone" }, reason: "Posting to the chat is not allowed" }] });
    }
    else expect(result).toMatchObject({ sentBy: { name: "Report clone" }, messageIds: [101] });
  }
  // A same-key retry of an uncertain clone send asks Celestia again under the recorded key.
  expect(sends.map(send => send.chat_id)).toEqual(mode === "uncertain" ? [Number(id), Number(id)] : [Number(id)]);
  expect(new Set(sends.map(send => send.client_key)).size).toBe(1);
  expect(bot.callsOf("sendMessage").map(call => call.params.chat_id)).toEqual(mode === "unused" ? [Number(id)] : []);
});
test("an uncertain first contact through a clone settles under its recorded key and lists the person only then", async () => {
  const id = "700000105";
  const contact = () => service.send({ conversationId: null, clientRequestId: "first-contact", text: "Fixture", ...service.agentDestination(id, { lookUp: true }) });
  bot.handlers.getChat = () => ok({ id: Number(id), type: "private", first_name: "Fixture person" });
  answer = () => ({ status: 409, body: { error: { code: "send_uncertain" } } });
  await expect(contact()).rejects.toMatchObject({ code: "send_uncertain" });
  expect(service.knownChatId(id)).toBeNull();
  // A lookup that fails on the retry says nothing about the earlier attempt.
  bot.script("getChat", unreachable("timed_out"));
  await expect(contact()).rejects.toMatchObject({ code: "send_uncertain", message: expect.stringContaining("same clientRequestId") });
  expect(store.sendRow("text:unidentified", "first-contact")?.state).toBe("pending");
  expect(sends).toHaveLength(1);
  answer = () => ({ body: cloneReceipt() });
  expect(await contact()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(2);
  expect(sends[1]!.client_key).toBe(sends[0]!.client_key);
  expect(store.chat(id)).toMatchObject({ title: "Fixture person", alias: null, postAllowed: true });
  expect(await contact()).toMatchObject({ messageIds: [101], alreadySent: true });
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("a kicked receiving bot does not prevent an allowed private chat from using its valid clone route", async () => {
  const id = "700000103";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, "kicked", new Date(now));
  service.setChat(id, "fixture-kicked-private", true);
  expect(await service.send({ conversationId: null, clientRequestId: "kicked-private", chat: "fixture-kicked-private", text: "Fixture" }))
    .toMatchObject({ sentBy: { name: "Report clone" }, messageIds: [101] });
  expect(sends.map(value => value.chat_id)).toEqual([Number(id)]);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("a local posting guard after selection never falls back to the Bot API", async () => {
  const send = port.send;
  port.send = (route, input, options) => {
    service.setChat(String(group.id), "reports", false);
    return send(route, input, options);
  };
  await expect(service.send({ conversationId: null, clientRequestId: "local-guard", chat: "reports", text: "Fixture" }))
    .rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("a kicked private receiving bot is ineligible for fallback after a clone refusal", async () => {
  const id = "700000104";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, "kicked", new Date(now));
  service.setChat(id, "fixture-kicked-refusal", true);
  store.setReceiving("polling"); // The bot's own updates recorded the block, so it is current.
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  await expect(service.send({ conversationId: null, clientRequestId: "kicked-refusal", chat: "fixture-kicked-refusal", text: "Fixture" }))
    .rejects.toMatchObject({ code: "bot_not_in_chat", message: expect.stringContaining("press Start"), extra: { refusals: [{ code: "chat_not_allowed" }, { code: "bot_not_in_chat" }] } });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
afterEach(async () => { store.close(); await service.remove(); await server.close(); });
afterAll(() => { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  fs.rmSync(root, { recursive: true, force: true }); });
const send = (key = "fixture-send", text = "Fixture report") => service.send({ conversationId: "fixture-writer", clientRequestId: key,
  chat: "reports", text, topicId: 12 });

test("removed bot's group sends through the clone once, with a published journal and no forwarding obligation", async () => {
  store.recordLookedUpChat(group, "kicked", new Date(now));
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  await service.refresh();
  const visible = service.listChats().chats[0]!;
  expect(visible).toMatchObject({ member: true, postAllowed: true });
  expect(visible.bots?.[0]).toMatchObject({ name: "Report clone", canPost: true });
  expect(await send()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone", username: null } });
  expect(await send()).toMatchObject({ alreadySent: true });
  expect(sends).toHaveLength(1); expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(sends[0]).toMatchObject({ chat_id: group.id, message_thread_id: 12 });
  expect(store.sendRow("text:fixture-writer", "fixture-send")?.botId).toBe(`clone:${relay.id}:fixture-clone`);
  expect(await outboundState(store.filename, false, db => db.query("SELECT state FROM relay_outbound").all())).toEqual([{ state: "published" }]);
  expect(await outboundState(store.filename, false, db => db.query("SELECT * FROM relay_outbound_handoffs").all())).toEqual([]);
});
test.each(["allowlist", "assignment"] as const)("clone chat verification rechecks %s after directory lookup", async change => {
  const route = port.route;
  port.route = async chat => {
    const found = await route(chat);
    if (change === "allowlist") service.setChat(chat, "reports", false);
    else await service.assignBot(chat, "fixture_bot");
    return found;
  };
  await expect(service.addChat(String(group.id))).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(store.chat(String(group.id))).toMatchObject({ alias: "reports", postAllowed: change !== "allowlist" });
  expect(sends).toEqual([]);
});
test("pairing-only clone discovery, allowlisting and idempotent send work without a stored bot token", async () => {
  fs.rmSync(telegramBotTokenPath(), { force: true });
  const calls: string[] = [];
  const deps = productionTelegramBotDependencies();
  store.close();
  process.env.LLV_STATE_DIR = path.join(root, `${sequence}-pairing-only`);
  store = deps.openStore();
  discoveries = 0;
  directory = new CloneDirectory({ file: path.join(process.env.LLV_STATE_DIR, "clones.json"), relays: () => [relay], now: () => now, origin: server.origin });
  port = { route: (chat, options) => directory.route(chat, options), peek: chat => directory.peek(chat), valid: (r, chat) => directory.valid(r, chat),
    refreshAuthority: () => directory.refreshAuthoritySnapshot(),
    invalidate: (r, kind) => directory.invalidate(r, kind), discoverChats: () => directory.discoverChats(),
    send: (r, input, options) => sendAsClone(r.relay, r.targetId, input, { ...options, now: () => now, deadline: now + 300,
      sleep: async ms => { now += ms; } }) };
  service = new TelegramBotService({ ...deps, clones: port, openStore: () => store,
    withStoredToken: () => null, transportFor: () => { calls.push("bot-api"); return bot; },
    now: () => new Date(now), documentEnvironment: () => ({ home: root, stateDir: process.env.LLV_STATE_DIR! }) });

  expect(store.chats()).toEqual([]);
  await service.discoverCloneChats();
  const listed = service.listChats();
  expect(listed).toMatchObject({ bot: { connected: false }, chats: [expect.objectContaining({ chatId: String(group.id), alias: null, postAllowed: false, bots: [expect.objectContaining({ name: "Report clone", canPost: true })] })] });
  expect(service.status()).toMatchObject({ connected: false, chats: [expect.objectContaining({ chatId: String(group.id), postAllowed: false, member: true })] });
  expect(discoveries).toBe(1);
  service.setChat(String(group.id), "reports", false);
  const saved = service.setChat(String(group.id), "reports", true);
  expect(saved).toMatchObject({ connected: false, chats: [expect.objectContaining({ chatId: String(group.id), alias: "reports", postAllowed: true, postable: true })] });
  expect(await send()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone", username: null } });
  expect(await send()).toMatchObject({ alreadySent: true });
  expect(sends).toHaveLength(1);
  expect(calls).toEqual([]);
  expect(fs.existsSync(telegramBotTokenPath())).toBe(false);
});
test("Relay destination refusal reaches status before bot fallback", async () => {
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  bot.handlers.sendMessage = () => {
    expect(store.sendRow("text:fixture-writer", "fixture-send")?.attempts[0]?.code).toBe("chat_not_allowed");
    expect(service.listChats().chats.find(chat => chat.alias === "reports")?.lastDelivery)
      .toMatchObject({ state: "refused", refusals: [{ bot: { name: "Report clone" }, code: "chat_not_allowed", reason: "Posting to the chat is not allowed" }] });
    return ok({ message_id: 201, date: Math.floor(now / 1000) });
  };
  expect(await send()).toMatchObject({ messageIds: [201], refusals: [{ bot: { name: "Report clone" }, code: "chat_not_allowed" }] });
  expect(sends).toHaveLength(1); expect(bot.callsOf("sendMessage")).toHaveLength(1);
});
test("cache persistence failure after clone_not_in_chat still falls back and settles the claim once", async () => {
  answer = () => ({ status: 409, body: { error: { code: "clone_not_in_chat" } } });
  const cacheFile = path.join(process.env.LLV_STATE_DIR!, "clones.json");
  fs.rmSync(cacheFile, { force: true }); fs.mkdirSync(cacheFile);
  expect(await send()).toMatchObject({ messageIds: [201], refusals: [{ bot: { name: "Report clone" }, code: "bot_not_in_chat" }] });
  expect(store.sendRow("text:fixture-writer", "fixture-send")?.state).toBe("sent");
  answer = () => ({ body: cloneReceipt(999) });
  expect(await send()).toMatchObject({ alreadySent: true, messageIds: [201] });
  expect(sends).toHaveLength(1); expect(bot.callsOf("sendMessage")).toHaveLength(1);
});
test("a group answer retries only the limited part before continuing, including a following send", async () => {
  const start = now, times: number[] = [];
  port.send = (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options,
    now: () => now, sleep: async ms => { now += ms; } });
  answer = () => {
    times.push(now - start);
    if (sends.length === 2) return { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } };
    if (sends.length === 5) return { status: 429, body: { error: { code: "rate_limited" }, parameters: { retry_after: 3 } } };
    return { body: cloneReceipt(100 + sends.length) };
  };
  const parts = ["a".repeat(4096), "b".repeat(4096), "end"];
  const text = parts.join("");
  expect(await send("ordered", text)).toMatchObject({ messageIds: [101, 103, 104], parts: 3 });
  expect(await send("ordered", text)).toMatchObject({ alreadySent: true, messageIds: [101, 103, 104] });
  expect(await send("following", "next")).toMatchObject({ messageIds: [106] });
  expect(times).toEqual([0, 0, 2000, 2000, 2000, 5000]);
  expect(sends.map(part => part.text)).toEqual([parts[0], parts[1], parts[1], parts[2], "next", "next"]);
  expect(sends[2]).toEqual(sends[1]);
  expect(sends[5]).toEqual(sends[4]);
  expect(new Set(sends.map(part => part.client_key)).size).toBe(4);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("429 refuses with a wait, releases only the unsent claim, and the same key later sends", async () => {
  answer = () => ({ status: 429, body: { error: { code: "rate_limited", retry_after_s: 7 } } });
  await expect(send()).rejects.toMatchObject({ code: "rate_limited", message: "Celestia is rate-limiting sends; retry after 7 s", extra: { retryAfterSeconds: 7 } });
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  answer = () => ({ body: cloneReceipt() }); now += 7000;
  expect(await send()).toMatchObject({ messageIds: [101] });
  expect(sends[0]!.client_key).toBe(sends[1]!.client_key);
});
test("uncertainty stays pending and blocks bot fallback and repeated logical sends", async () => {
  answer = () => ({ status: 409, body: { error: { code: "send_uncertain" } } });
  await expect(send()).rejects.toMatchObject({ code: "send_uncertain" });
  // The retry re-asks Celestia under the same key and never reaches a bot.
  await expect(send()).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(2); expect(sends[1]!.client_key).toBe(sends[0]!.client_key);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(store.sendRow("text:fixture-writer", "fixture-send")?.state).toBe("pending");
});
test("an ambiguous later multipart refusal keeps the prefix fenced under the same request key", async () => {
  answer = () => sends.length === 1 ? { body: cloneReceipt() } : { status: 403, body: { error: { code: "chat_not_allowed" } } };
  await expect(send("parts", "x".repeat(5000))).rejects.toMatchObject({ code: "send_uncertain", extra: { sentMessageIds: [101] },
    message: expect.stringContaining("same clientRequestId") });
  expect(sends).toHaveLength(2); expect(sends[0]!.client_key).not.toBe(sends[1]!.client_key);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(store.sendRow("text:fixture-writer", "parts")).toMatchObject({ state: "pending", messageIds: [101] });
});
test("bridge HTML, silent, reply and topic reach the relay; operator test posts use the same candidate", async () => {
  await service.send({ conversationId: "fixture-seat", clientRequestId: "bridge-copy", chat: "reports", text: "<b>Fixture report</b>",
    format: "html", silent: true, replyToMessageId: 17, topicId: 12 });
  expect(sends[0]).toMatchObject({ parse_mode: "HTML", silent: true, reply_to_message_id: 17, message_thread_id: 12 });
  await service.testPost("reports", "Fixture test");
  expect(sends).toHaveLength(2); expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("the clone route handles covered chats and unsupported or uncovered sends stay fenced", async () => {
  await service.assignBot(String(group.id), "fixture_bot"); await send("assigned");
  await service.assignBot(String(group.id), null);
  store.recordLookedUpChat({ id: 700000101, type: "private", first_name: "Fixture owner" }, "member", new Date(now));
  service.setChat("700000101", "owner", true);
  await service.send({ conversationId: null, clientRequestId: "private", chat: "owner", text: "Fixture private" });
  store.recordLookedUpChat({ ...group, id: -1000000000202 }, "member", new Date(now));
  service.setChat("-1000000000202", "other", true);
  await expect(service.send({ conversationId: null, clientRequestId: "other", chat: "other", text: "Uncovered" }))
    .rejects.toMatchObject({ code: "chat_not_allowed" });
  bot.handlers.sendRichMessage = () => ok({ message_id: 301, date: Math.floor(now / 1000) });
  await expect(service.sendRichMessage({ clientRequestId: "review", chat: "reports", message: { markdown: "Review", images: [] } }))
    .rejects.toMatchObject({ code: "clone_files_unsupported" });
  expect(sends.map(send => send.chat_id)).toEqual([group.id, 700000101]);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(bot.callsOf("sendRichMessage")).toHaveLength(0);
});
test("media and documents refuse when the covering clone has no file capabilities", async () => {
  const handoff = path.join(root, "handoff"); fs.mkdirSync(handoff, { recursive: true });
  const sharp = (await import("sharp")).default;
  const photo = path.join(handoff, "fixture-frame.png"), document = path.join(handoff, "fixture-report.md");
  await sharp({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toFile(photo);
  fs.writeFileSync(document, "A clean fixture report.");
  bot.handlers.sendPhoto = () => ok({ message_id: 401, date: Math.floor(now / 1000) });
  bot.handlers.sendDocument = () => ok({ message_id: 402, date: Math.floor(now / 1000) });
  const common = { conversationId: "fixture-writer", chat: "reports" };
  await expect(service.sendMedia({ ...common, clientRequestId: "photo", images: [{ path: photo, caption: "Fixture frame" }] }))
    .rejects.toMatchObject({ code: "clone_files_unsupported" });
  await expect(service.sendDocument({ ...common, clientRequestId: "document", document: { path: document } }))
    .rejects.toMatchObject({ code: "clone_files_unsupported" });
  expect(sends).toHaveLength(0); expect(bot.callsOf("sendPhoto")).toHaveLength(0); expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["document", "media"] as const)("MCP %s reports unavailable clone file capabilities without changing delivery", async kind => {
  const handoff = path.join(root, "handoff"); fs.mkdirSync(handoff, { recursive: true });
  const file = path.join(handoff, kind === "document" ? "fixture-report.md" : "fixture-frame.png");
  if (kind === "document") fs.writeFileSync(file, "A clean fixture report.");
  else await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toFile(file);
  const payload = kind === "document" ? { document: { path: file } } : { images: [{ path: file, caption: "Fixture frame" }] };
  const method = kind === "document" ? "sendDocument" : "sendPhoto";
  bot.handlers[method] = () => ok({ message_id: 401, date: Math.floor(now / 1000) });
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  const capability = "C".repeat(43);
  const oldControl = process.env.LLV_VIEWER_CONTROL_URL;
  const oldToken = process.env.LLV_VIEWER_CONTROL_TOKEN;
  process.env.LLV_VIEWER_CONTROL_TOKEN = "D".repeat(43);
  setTelegramBotServiceForTests(service);
  setCallerConversationResolverForTests(() => "fixture-writer");
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req =>
    new URL(req.url).pathname === "/api/mcp" ? mcpPost(new NextRequest(req)) : agentPost(new NextRequest(req)) });
  process.env.LLV_VIEWER_CONTROL_URL = listener.url.origin;
  const mcp = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore(), viewerMcpToolPolicy());
  setMcpHttpDependenciesForTests({ service: async () => mcp, conversationForCapability: value => value === capability ? "fixture-writer" : null });
  const client = new Client({ name: "clone-files-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), {
      requestInit: { headers: { "x-llv-spawn-capability": capability } },
    }));
    const call = async (key: string) => (await client.callTool({ name: `telegram_bot_send_${kind}`, arguments: {
      clientRequestId: key, chat: "reports", ...payload,
    } })).structuredContent;
    const refusal = await call("clone-file-refused");
    expect(refusal).toMatchObject({ ok: false, code: "clone_files_unsupported", retryable: false,
      error: 'The paired clone "Report clone" has no verified current relay file capabilities.',
      details: { refusals: [
        expect.objectContaining({ bot: { name: "Report clone", username: null }, code: "clone_files_unsupported",
          reason: 'The paired clone "Report clone" has no verified current relay file capabilities.', source: "check" }),
      ] } });
    expect(await call("clone-file-refused")).toMatchObject({ ...refusal as object, replayed: true });
    expect(store.sendRow(`${kind}:fixture-writer`, "clone-file-refused")).toMatchObject({ state: "failed",
      errorCode: "clone_files_unsupported", attempts: [expect.objectContaining({ code: "clone_files_unsupported", bot: { name: "Report clone", username: null } })] });
    expect(sends).toEqual([]); expect(bot.callsOf(method)).toHaveLength(0);
    expect(bot.callsOf("sendMessage")).toHaveLength(0);

    await service.assignBot(String(group.id), "fixture_bot");
    expect(await call("assigned-file")).toMatchObject({ ok: false, code: "clone_files_unsupported" });
    await service.assignBot(String(group.id), null);
    const route = port.route;
    try {
      port.route = async chat => { const found = await route(chat); service.setChat(chat, "reports", false); return found; };
      expect(await call("revoked-file")).toMatchObject({ ok: false, code: "chat_not_allowed" });
    } finally { port.route = route; service.setChat(String(group.id), "reports", true); }
    expect(store.sendRow(`${kind}:fixture-writer`, "revoked-file")).toMatchObject({ state: "failed", errorCode: "chat_not_allowed", messageIds: [] });
    const sameKeyRetry = kind === "document"
      ? service.sendDocument({ conversationId: "fixture-writer", clientRequestId: "revoked-file", chat: "reports", document: payload.document as { path: string } })
      : service.sendMedia({ conversationId: "fixture-writer", clientRequestId: "revoked-file", chat: "reports", images: payload.images as Array<{ path: string; caption: string }> });
    await expect(sameKeyRetry).rejects.toMatchObject({ code: "clone_files_unsupported" });
    expect(store.sendRow(`${kind}:fixture-writer`, "revoked-file")).toMatchObject({ state: "failed", errorCode: "clone_files_unsupported", messageIds: [] });
    expect(sends).toEqual([]); expect(bot.callsOf(method)).toHaveLength(0);

    // A local Bot API sender cannot take over a destination covered by this pairing.
    bot.handlers.getChatMember = () => ok({ status: "administrator" });
    await service.refresh();
    expect(await call("local-file")).toMatchObject({ ok: false, code: "clone_files_unsupported" });
    expect(await call("local-file")).toMatchObject({ ok: false, code: "clone_files_unsupported", replayed: true });
    expect(bot.callsOf(method)).toHaveLength(0); expect(sends).toEqual([]);

    // Proven clone text delivery exercises the same real relay observer.
    expect(await send("text-after-file")).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
    expect(sends).toHaveLength(1); expect(bot.callsOf("sendMessage")).toHaveLength(0);

    bot.handlers.getChatMember = () => ok({ status: "kicked" });
    await service.refresh();
    relay.paused = true;
    expect(await call("uncovered-file")).toMatchObject({ ok: false, code: "chat_not_allowed",
      details: { refusals: [expect.objectContaining({ code: "chat_not_allowed", clone: true, bot: { name: "Celestia", username: null } })] } });
    expect(bot.callsOf(method)).toHaveLength(0); expect(sends).toHaveLength(1);

    // The receiving bot, eight sending bots and the clone all keep a reason.
    relay.paused = false;
    for (let index = 1; index <= 8; index++) {
      const id = 4242424 + index;
      bot.handlers.getMe = () => ok({ id, is_bot: true, first_name: `Fixture sender ${index}`, username: `fixture_sender_${index}` });
      await service.addBot(fakeBotToken(String(id)));
    }
    const allRefused = await call("all-local-bots-absent");
    expect(allRefused).toMatchObject({ ok: false, code: "clone_files_unsupported" });
    const refusals = (allRefused as { details: { refusals: unknown[] } }).details.refusals;
    expect(refusals).toHaveLength(1);
    expect(refusals.at(-1)).toMatchObject({ bot: { name: "Report clone", username: null }, code: "clone_files_unsupported" });
    try {
      port.route = async chat => { const found = await route(chat); return found && { ...found, name: "R".repeat(1024) }; };
      expect(await call("long-clone-name")).toMatchObject({ ok: false, code: "clone_files_unsupported",
        error: `The paired clone "${"R".repeat(128)}" has no verified current relay file capabilities.` });
    } finally { port.route = route; }
    expect(bot.callsOf(method)).toHaveLength(0); expect(sends).toHaveLength(1);
  } finally {
    await client.close(); listener.stop(true);
    setMcpHttpDependenciesForTests(null); setTelegramBotServiceForTests(null); setCallerConversationResolverForTests(null);
    if (oldControl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = oldControl;
    if (oldToken === undefined) delete process.env.LLV_VIEWER_CONTROL_TOKEN; else process.env.LLV_VIEWER_CONTROL_TOKEN = oldToken;
  }
});
test.each(["document", "media"] as const)("pairing-only MCP %s reports unavailable clone file capabilities", async kind => {
  const handoff = path.join(root, "handoff"); fs.mkdirSync(handoff, { recursive: true });
  const file = path.join(handoff, kind === "document" ? "pairing-only-report.md" : "pairing-only-frame.png");
  if (kind === "document") fs.writeFileSync(file, "A clean fixture report.");
  else await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toFile(file);
  const payload = kind === "document" ? { document: { path: file } } : { images: [{ path: file, caption: "Fixture frame" }] };
  const deps = productionTelegramBotDependencies();
  await service.remove(); store.close(); fs.rmSync(telegramBotTokenPath(), { force: true });
  process.env.LLV_STATE_DIR = path.join(root, `${sequence}-pairing-only-mcp-${kind}`);
  store = deps.openStore();
  directory = new CloneDirectory({ file: path.join(process.env.LLV_STATE_DIR, "clones.json"), relays: () => [relay], now: () => now, origin: server.origin });
  port = { route: (chat, options) => directory.route(chat, options), peek: chat => directory.peek(chat), valid: (r, chat) => directory.valid(r, chat),
    refreshAuthority: () => directory.refreshAuthoritySnapshot(),
    invalidate: (r, reason) => directory.invalidate(r, reason), discoverChats: () => directory.discoverChats(),
    send: (r, input, options) => sendAsClone(r.relay, r.targetId, input, { ...options, now: () => now, deadline: now + 300,
      sleep: async ms => { now += ms; } }) };
  service = new TelegramBotService({ ...deps, clones: port, openStore: () => store, withStoredToken: () => null,
    transportFor: () => { throw new Error("pairing-only file sends must not create a bot transport"); }, now: () => new Date(now),
    documentEnvironment: () => ({ home: root, stateDir: process.env.LLV_STATE_DIR! }) });
  await service.discoverCloneChats();
  service.setChat(String(group.id), "reports", true);

  const capability = "P".repeat(43), oldControl = process.env.LLV_VIEWER_CONTROL_URL, oldToken = process.env.LLV_VIEWER_CONTROL_TOKEN;
  process.env.LLV_VIEWER_CONTROL_TOKEN = "Q".repeat(43);
  setTelegramBotServiceForTests(service);
  setCallerConversationResolverForTests(() => "fixture-writer");
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req =>
    new URL(req.url).pathname === "/api/mcp" ? mcpPost(new NextRequest(req)) : agentPost(new NextRequest(req)) });
  process.env.LLV_VIEWER_CONTROL_URL = listener.url.origin;
  const mcp = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore(), viewerMcpToolPolicy());
  setMcpHttpDependenciesForTests({ service: async () => mcp, conversationForCapability: value => value === capability ? "fixture-writer" : null });
  const client = new Client({ name: "pairing-only-clone-files-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), {
      requestInit: { headers: { "x-llv-spawn-capability": capability } },
    }));
    const refusal = await client.callTool({ name: `telegram_bot_send_${kind}`, arguments: {
      clientRequestId: `pairing-only-${kind}`, chat: "reports", ...payload,
    } });
    expect(refusal.structuredContent).toMatchObject({ ok: false, code: "clone_files_unsupported", retryable: false,
      error: 'The paired clone "Report clone" has no verified current relay file capabilities.',
      details: { refusals: [expect.objectContaining({ bot: { name: "Report clone", username: null }, code: "clone_files_unsupported" })] } });
    expect(store.sendRow(`${kind}:fixture-writer`, `pairing-only-${kind}`)).toMatchObject({ state: "failed", errorCode: "clone_files_unsupported", messageIds: [] });
    expect(sends).toEqual([]);
    expect(fs.existsSync(telegramBotTokenPath())).toBe(false);
  } finally {
    await client.close(); listener.stop(true);
    setMcpHttpDependenciesForTests(null); setTelegramBotServiceForTests(null); setCallerConversationResolverForTests(null);
    if (oldControl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = oldControl;
    if (oldToken === undefined) delete process.env.LLV_VIEWER_CONTROL_TOKEN; else process.env.LLV_VIEWER_CONTROL_TOKEN = oldToken;
  }
});
test("an unsupported directory blocks bot delivery without a proved clone refusal", async () => {
  const route = await directory.route(String(group.id));
  directory.invalidate(route!, "unsupported");
  await expect(send()).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(service.listChats({ includeInactive: true }).chats.find(chat => chat.chatId === String(group.id))?.lastDelivery)
    .toMatchObject({ state: "refused", refusals: [expect.objectContaining({ reason: expect.stringContaining("reports") })] });
});
test("allowlist and authority changes during lookup or HTTP preparation prevent all sends", async () => {
  service.setChat(String(group.id), "reports", false);
  await expect(send("not-allowed")).rejects.toMatchObject({ code: "chat_not_allowed" });
  service.setChat(String(group.id), "reports", true);
  const original = port.route;
  port.route = async chat => { const r = await original(chat); service.setChat(String(group.id), "reports", false); return r; };
  await expect(send("revoked-in-lookup")).rejects.toMatchObject({ code: "chat_not_allowed" });
  port.route = original; service.setChat(String(group.id), "reports", true);
  const originalSend = port.send;
  port.send = (r, input, options) => { relay.paused = true; return originalSend(r, input, options); };
  await expect(send("paused-before-emission")).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(0); expect(bot.callsOf("sendMessage")).toHaveLength(0);
});

test("a text-only clone receives escaped link HTML and a rejected mention retries as its label", async () => {
  answer = () => sends.length === 1 ? { status: 422, body: { error: { code: "telegram_rejected", key_state: "unused" } } }
    : { body: cloneReceipt(102) };
  const source = '<b> [Person & Co](tg://user?id=7) [site](https://example.org/?x=1&y=2)';
  await send("clone-links", source);
  const link = '<a href="https://example.org/?x=1&amp;y=2">site</a>';
  expect(sends.map(post => [post.parse_mode, post.text])).toEqual([
    ["HTML", `&lt;b&gt; <a href="tg://user?id=7">Person &amp; Co</a> ${link}`],
    ["HTML", `&lt;b&gt; Person &amp; Co ${link}`],
  ]);
  expect(sends[0]!.client_key).not.toBe(sends[1]!.client_key);
  expect(await send("clone-links", source)).toMatchObject({ alreadySent: true, messageIds: [102] });
  expect(sends).toHaveLength(2);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});

test("a plain message still fits a clone when its escaped HTML would exceed the wire limit", async () => {
  const prefix = "&".repeat(4095);
  await send("clone-label-only", prefix + "[P](tg://user?id=7)");
  expect(sends).toHaveLength(1);
  expect(sends[0]).toMatchObject({ text: prefix + "P", parse_mode: null });
});
