import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { NextRequest } from "next/server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { POST as mcpPost } from "@/app/api/mcp/route";
import { POST as agentPost } from "@/app/api/telegram/bot/agent/route";
import { setCallerConversationResolverForTests } from "@/lib/agent/operatorAuthority";
import { ownFixtureChild, reapFixtureChildren } from "@/lib/mcp/ownedFixtureChildren";
import { setMcpHttpDependenciesForTests } from "@/lib/mcp/http";
import { createMcpToolService, MemoryMcpReceiptStore } from "@/lib/mcp/server";
import { viewerMcpBindings, viewerMcpToolPolicy, productionViewerControlDependencies } from "@/lib/mcp/bindings";
import { clonePairing, cloneReceipt, cloneTargets } from "@/lib/externalRelay/clone.fixture";
import { cloneMethodDescriptor, cloneMethodLimits, cloneMethodRights, cloneMethodsNow, clonePdfBytes, decodeCloneMultipart } from "@/lib/externalRelay/cloneMethods.fixture";
import type { CloneSendRights } from "@/lib/externalRelay/cloneMethods";
import { CloneDirectory } from "@/lib/externalRelay/cloneDirectory";
import { cloneClientKey, sendAsClone } from "@/lib/externalRelay/cloneSend";
import { publishedRelayReference } from "@/lib/externalRelay/publishedReferences";
import { startTestRelay } from "@/lib/externalRelay/testRelay";
import { destinationTarget } from "@/lib/externalRelay/ownerDestination.fixture";
import * as knownRelays from "@/lib/externalRelay/knownRelays";
import { externalRelayFile, updateRelayStore, writeRelayFile } from "@/lib/externalRelay/store";
import { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } from "./service";
import { FakeBotTransport, fakeBotToken, ok } from "./fakeTransport";
import { officeParts, officeZip } from "./officeDocuments.fixture";
import { outboundState, scopedOutbound } from "./outbound";
import { DOCUMENT_MAX_BYTES } from "./contracts";
import { BOT_API_UPLOAD_MAX_BYTES, directUploadRefusal } from "./multiBot";
import { telegramBotTokenPath } from "./transport";
import { TelegramBotError } from "./errors";
import { cloneTransport, type ClonePostingPort } from "./clone";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "clone-methods-")), prior = process.env.LLV_STATE_DIR;
const group = { id: -1000000000101, type: "supergroup", title: "Fixture reports", is_forum: true };
let service: TelegramBotService, bot: FakeBotTransport, server: Awaited<ReturnType<typeof startTestRelay>>;
let directory: CloneDirectory, port: ClonePostingPort, relay: ReturnType<typeof clonePairing>;
let store: ReturnType<ReturnType<typeof productionTelegramBotDependencies>["openStore"]>;
let sends: Array<{ input: Record<string, unknown>; files: Map<string, File>; raw: Buffer | null }>;
let limits: ReturnType<typeof cloneMethodLimits>, rights: CloneSendRights | null, now: number, sequence = 0;
let answer: () => { status?: number; body?: unknown; drop?: boolean };
let pdf: string, photo: string, descriptors: number, rightsReads: number;
let relayRequests: Array<string | undefined>;
let advertised: boolean, limitsPresent: boolean;
let publicationFeature: boolean;
let targetCatalog: ReturnType<typeof cloneTargets>;
let beforeReply: (() => Promise<void>) | null;
let onUploadDisconnect: (() => void) | null;
beforeEach(async () => {
  now = cloneMethodsNow; sends = []; limits = cloneMethodLimits(); rights = cloneMethodRights(); descriptors = 0; rightsReads = 0;
  relayRequests = [];
  beforeReply = null;
  onUploadDisconnect = null;
  advertised = true;
  limitsPresent = true;
  publicationFeature = false;
  targetCatalog = cloneTargets();
  const home = path.join(root, String(++sequence), "home"), state = path.join(root, String(sequence), "state"); process.env.LLV_STATE_DIR = state;
  answer = () => ({ body: { ...cloneReceipt(100 + sends.length), message_ids: [100 + sends.length] } });
  server = await startTestRelay(async (req, body) => {
    relayRequests.push(req.url);
    req.socket.once("close", () => onUploadDisconnect?.());
    if (req.url === "/.well-known/delegatus-relay.json") {
      descriptors++; const descriptor = cloneMethodDescriptor(server.origin, limits);
      return { body: { ...descriptor, features: [...(advertised ? ["clone_send_methods"] : []), ...(publicationFeature ? ["relay_publication_kind"] : [])], limits: limitsPresent ? descriptor.limits : relay.limits } };
    }
    if (req.url!.includes("include=rights")) { rightsReads++; return { body: { chats: [{ chat_id: group.id, send_rights: rights }], next_cursor: null } }; }
    if (req.url!.includes("include=chats")) return { body: targetCatalog };
    if (!req.url!.endsWith("/send")) throw new Error("unexpected route");
    const decoded = Buffer.isBuffer(body) ? await decodeCloneMultipart(req.headers, body) : { input: body as Record<string, unknown>, files: new Map<string, File>() };
    if (Buffer.isBuffer(body)) expect(Number(req.headers["content-length"])).toBe(body.length);
    // The exact key must already be durable when the first byte reaches HTTP.
    const keys = await outboundState(store.filename, false, db => db.query<{ clone_keys: string }, []>("SELECT clone_keys FROM sends WHERE state='pending'").all());
    expect(keys.some(row => Object.values(JSON.parse(row.clone_keys)).includes(decoded.input.client_key))).toBe(true);
    sends.push({ ...decoded, raw: Buffer.isBuffer(body) ? body : null });
    // Relay's SendVideo schema has additionalProperties false without supports_streaming.
    if (decoded.input.method === "sendVideo" && Object.hasOwn(decoded.input, "supports_streaming"))
      return { status: 400, body: { error: { code: "malformed", key_state: "unused" } } };
    const attachments: string[] = [];
    const visit = (value: unknown): void => {
      if (typeof value === "string" && value.startsWith("attach://")) attachments.push(value.slice("attach://".length));
      else if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") Object.values(value).forEach(visit);
    };
    visit(decoded.input);
    expect([...decoded.files.keys()]).toEqual(attachments);
    await beforeReply?.();
    return answer();
  });
  relay = clonePairing(server.origin); relay.features = ["clone_send_methods"];
  relay.targets[0]!.answered_by = "install";
  directory = new CloneDirectory({ file: path.join(state, "clones.json"), relays: () => [relay], now: () => now, origin: server.origin });
  port = { route: (chat, options) => directory.route(chat, options), peek: chat => directory.peek(chat), valid: (r, chat) => directory.valid(r, chat),
    groupRoutes: chat => directory.groupRoutes(chat),
    supportsPublicationKind: route => directory.supportsPublicationKind(route),
    refreshAuthority: () => directory.refreshAuthoritySnapshot(),
    privateRefusal: () => directory.privateRefusal(),
    discoverChats: () => directory.discoverChats(),
    invalidate: (r, kind) => directory.invalidate(r, kind),
    send: (r, input, options) => sendAsClone(r.relay, r.targetId, input, { ...options, now: () => now, deadline: now + 500,
      sleep: async ms => { now += ms; } }) };
  bot = new FakeBotTransport();
  bot.handlers.getMe = () => ok({ id: 4242424, is_bot: true, first_name: "Fixture bot", username: "fixture_bot" });
  bot.handlers.getWebhookInfo = () => ok({ url: "https://example.invalid/webhook" });
  bot.handlers.getChatMember = () => ok({ status: "administrator" });
  for (const [index, method] of ["sendMessage", "sendDocument", "sendPhoto", "sendRichMessage"].entries()) bot.handlers[method] = () => ok({ message_id: 200 + index, date: Math.floor(now / 1000) });
  bot.handlers.sendMediaGroup = () => ok([101, 102].map(message_id => ({ message_id, date: Math.floor(now / 1000) })));
  service = new TelegramBotService({ ...productionTelegramBotDependencies(), clones: port, now: () => new Date(now),
    transportFor: () => bot, documentEnvironment: () => ({ home, stateDir: state }) });
  await service.connect(fakeBotToken("4242424"));
  store = productionTelegramBotDependencies().openStore();
  store.recordLookedUpChat(group, "member", new Date(now));
  expect(store.setChatSettings(String(group.id), { alias: "reports", postAllowed: true })).toBe("ok");
  const handoff = path.join(home, "handoff"); fs.mkdirSync(handoff, { recursive: true });
  pdf = path.join(handoff, "report.pdf"); fs.writeFileSync(pdf, clonePdfBytes());
  photo = path.join(handoff, "frame.png");
  await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "white" } }).png().toFile(photo);
});
afterEach(async () => { store.close(); await service.remove(); await server.close(); await reapFixtureChildren(); });
afterAll(() => { if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior; fs.rmSync(root, { recursive: true, force: true }); });
const common = (key: string) => ({ conversationId: "fixture-writer", clientRequestId: key, chat: "reports", topicId: 12, replyToMessageId: 17, silent: true });
const document = (key = "pdf") => service.sendDocument({ ...common(key), document: { path: pdf, caption: "Fixture PDF" } });
const media = (key = "photo", album = false) => service.sendMedia({ ...common(key), images: (album ? [photo, photo] : [photo]).map(path => ({ path, caption: "Fixture photo" })) });

test.each([false, true])("allowlisted private photos and documents use the clone without rights discovery or a bot token, owner=%s", async owner => {
  fs.rmSync(telegramBotTokenPath());
  const chat = owner ? relay.owner.id : "700000102";
  store.recordLookedUpChat({ id: Number(chat), type: "private" }, null, new Date(now));
  service.setChat(chat, "owner-inbox", true);
  await expect(service.sendMedia({ ...common("private-photo"), chat: "owner-inbox", topicId: undefined, images: [{ path: photo, caption: "Fixture photo" }] }))
    .resolves.toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  await expect(service.sendDocument({ ...common("private-document"), chat: "owner-inbox", topicId: undefined, document: { path: pdf } }))
    .resolves.toMatchObject({ messageIds: [102], sentBy: { name: "Report clone" } });
  expect(sends.map(({ input }) => [input.chat_id, input.method])).toEqual([[Number(chat), "sendPhoto"], [Number(chat), "sendDocument"]]);
  expect(rightsReads).toBe(0);
  expect(bot.callsOf("sendPhoto")).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
async function restartDocument(key: string, file: { path: string; filename?: string } = { path: pdf }) {
  const script = `import {TelegramBotService,productionTelegramBotDependencies} from './src/lib/telegram/bot/service';
    import {FakeBotTransport} from './src/lib/telegram/bot/fakeTransport';
    const bot=new FakeBotTransport();
    const service=new TelegramBotService({...productionTelegramBotDependencies(),transportFor:()=>bot,now:()=>new Date(${cloneMethodsNow})});
    try { const result=await service.sendDocument(JSON.parse(process.env.CLONE_FIXTURE_SEND)); console.log(JSON.stringify({result,calls:bot.calls})); }
    catch(error) {console.log(JSON.stringify({code:error.code,calls:bot.calls}));}
    finally {await service.stopPublications();service['store']().close();}`;
  const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, CLONE_FIXTURE_SEND: JSON.stringify({ ...common(key), document: file }) }, stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => child.kill(), 15000);
  try {
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ error, exit }).toEqual({ error: "", exit: 0 }); return JSON.parse(output);
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); await child.exited; }
}
async function childCloneSend(route: Parameters<ClonePostingPort["send"]>[0], input: Parameters<ClonePostingPort["send"]>[1],
  options: Parameters<ClonePostingPort["send"]>[2], deadlineMs: number) {
  const payload = options.payload && { input: options.payload.input, files: await Promise.all(options.payload.files.map(async file => ({
    name: file.name, filename: file.filename, kind: file.kind, type: file.blob.type,
    bytes: Buffer.from(await file.blob.arrayBuffer()).toString("base64") }))) };
  const script = `import {sendAsClone} from './src/lib/externalRelay/cloneSend';
    const data=JSON.parse(process.env.CLONE_FIXTURE_SEND);
    const payload=data.payload&&{input:data.payload.input,files:data.payload.files.map(file=>({...file,blob:new Blob([Buffer.from(file.bytes,'base64')],{type:file.type})}))};
    const result=await sendAsClone(data.route.relay,data.route.targetId,data.input,{payload,partIndex:data.partIndex,deadline:data.deadline});
    console.log(JSON.stringify(result));`;
  const child = ownFixtureChild(Bun.spawn([process.execPath, "-e", script], { env: { ...process.env,
    CLONE_FIXTURE_SEND: JSON.stringify({ route, input, payload, partIndex: options.partIndex, deadline: Date.now() + deadlineMs }) }, stdout: "pipe", stderr: "pipe" }));
  const timer = setTimeout(() => child.kill(), deadlineMs < 10000 ? deadlineMs + 5000 : 35000);
  try {
    const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect(exit).toBe(0); void error; return JSON.parse(output.trim().split("\n").at(-1)!);
  } finally { clearTimeout(timer); if (child.exitCode === null) child.kill(); await child.exited; }
}

test("PDF and photo use the clone with exact bytes, topic, reply, silence and real rights", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  expect(await document()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(await media()).toMatchObject({ messageIds: [102], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(2);
  for (const [index, method, field, filename] of [[0, "sendDocument", "document", pdf], [1, "sendPhoto", "photo", photo]] as const) {
    expect(sends[index]!.input).toMatchObject({ method, [field]: `attach://${field}`, chat_id: group.id, silent: true,
      message_thread_id: 12, reply_to_message_id: 17 });
    expect(Buffer.from(await sends[index]!.files.get(field)!.arrayBuffer())).toEqual(fs.readFileSync(filename));
    expect(bot.callsOf(method)).toHaveLength(0);
  }
  expect(service.listChats().chats[0]!.bots?.[0]).toMatchObject({ canPost: true, canSendPhotos: true, canSendDocuments: true, checkedAt: rights!.read_at, status: "member" });
  expect(descriptors).toBe(1); expect(rightsReads).toBe(1);
  expect(await document()).toMatchObject({ alreadySent: true }); expect(sends).toHaveLength(2);
  expect(await restartDocument("pdf")).toMatchObject({ result: { alreadySent: true, messageIds: [101] }, calls: [] });
});
const mp4 = Buffer.from(fs.readFileSync(path.join(import.meta.dir, "../../externalRelay/fixtures/media/valid-video.mp4.b64"), "utf8"), "base64");
function videoFile() {
  const file = path.join(path.dirname(pdf), "preview.mp4");
  fs.writeFileSync(file, mp4);
  return { path: file, caption: "<b>Preview</b>" };
}
function advertiseVideo() {
  limits.methods.push("sendVideo");
  limits.files.video = { mime_types: ["video/mp4"], max_bytes: DOCUMENT_MAX_BYTES };
}

test.each([
  ["method", "does not advertise sendVideo"],
  ["rights", "lacks the right to send video"],
  ["mime", "does not allow video MIME type video/mp4"],
] as const)("clone MP4 refusal for missing %s never falls back to a document or local bot", async (missing, reason) => {
  if (missing !== "method") advertiseVideo();
  if (missing === "rights") rights = cloneMethodRights({ can_send_videos: false });
  if (missing === "mime") limits.files.video.mime_types = ["video/webm"];
  await expect(service.sendDocument({ ...common("blocked-video"), document: videoFile() })).rejects.toMatchObject({
    code: "clone_files_unsupported", message: expect.stringContaining(reason),
  });
  expect(store.sendRow("document:fixture-writer", "blocked-video")).toMatchObject({
    state: "failed", errorCode: "clone_files_unsupported", messageIds: [],
  });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});

function privateVideoChat(id: string) {
  advertiseVideo();
  store.recordLookedUpChat({ id: Number(id), type: "private" }, "member", new Date(now));
  service.setChat(id, "video-inbox", true);
  bot.handlers.sendVideo = () => ok({ message_id: 301, date: Math.floor(now / 1000) });
  return (key: string) => service.sendDocument({ ...common(key), chat: "video-inbox", topicId: undefined, replyToMessageId: undefined, document: videoFile() });
}
test.each([
  ["a 400 bad_request", 400, "bad_request", "bad_request"],
  ["a destination refusal", 403, "chat_not_allowed", "chat_not_allowed"],
] as const)("a private MP4 that Relay refuses with %s on an unused key goes once through the direct bot's sendVideo", async (_label, status, code, recorded) => {
  const send = privateVideoChat("700000111");
  answer = () => ({ status, body: { error: { code, key_state: "unused" } } });
  const result = await send("video-fallback");
  expect(result).toMatchObject({ messageIds: [301], sentBy: { name: "Fixture bot" }, refusals: [{ bot: { name: "Report clone" }, code: recorded }] });
  expect(sends).toHaveLength(1);
  expect(sends[0]!.input).toMatchObject({ method: "sendVideo", chat_id: 700000111 });
  const direct = bot.callsOf("sendVideo");
  expect(direct).toHaveLength(1);
  expect(direct[0]!.params).toMatchObject({ chat_id: 700000111, supports_streaming: true });
  expect(Buffer.from(await (direct[0]!.params.video as File).arrayBuffer())).toEqual(mp4);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
  expect(store.sendRow("document:fixture-writer", "video-fallback")).toMatchObject({ state: "sent", messageIds: [301] });
  // A replay of the same request, in this process and in a fresh one, sends nothing again.
  expect(await send("video-fallback")).toMatchObject({ alreadySent: true, messageIds: [301] });
  expect(await restartDocument("video-fallback", videoFile())).toMatchObject({ result: { alreadySent: true, messageIds: [301] }, calls: [] });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendVideo")).toHaveLength(1);
});
test.each([
  ["an uncertain key", () => ({ status: 400, body: { error: { code: "bad_request", key_state: "uncertain" } } })],
  ["a pending key", () => ({ status: 400, body: { error: { code: "bad_request", key_state: "pending" } } })],
  ["no key state", () => ({ status: 400, body: { error: { code: "bad_request" } } })],
  ["an unreadable body", () => ({ status: 400, raw: Buffer.from("not json") })],
  ["a send_uncertain conflict", () => ({ status: 409, body: { error: { code: "send_uncertain" } } })],
  ["a dropped connection", () => ({ drop: true })],
  ["a 400 unused key after a lost first answer", () => sends.length === 1 ? { drop: true }
    : { status: 400, body: { error: { code: "bad_request", key_state: "unused" } } }],
] as const)("a private MP4 stays uncertain without a direct send after %s", async (_label, relayAnswer) => {
  const send = privateVideoChat("700000112");
  answer = relayAnswer;
  await expect(send("video-uncertain")).rejects.toMatchObject({ code: "send_uncertain" });
  const attempted = sends.length;
  expect(attempted).toBeGreaterThanOrEqual(1);
  expect(new Set(sends.map(value => value.input.client_key)).size).toBe(1);
  await expect(send("video-uncertain")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(store.sendRow("document:fixture-writer", "video-uncertain")).toMatchObject({ state: "pending", messageIds: [] });
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each([
  ["a private PDF", "document"],
  ["a private MP4 refused with 413", "video413"],
] as const)("%s refused by Relay with an unused-key bad_request keeps the clone refusal without a direct send", async (_label, kind) => {
  const send = privateVideoChat("700000113");
  answer = () => ({ status: kind === "video413" ? 413 : 400, body: { error: { code: "bad_request", key_state: "unused" } } });
  const request = kind === "document"
    ? service.sendDocument({ ...common("private-refused"), chat: "video-inbox", topicId: undefined, replyToMessageId: undefined, document: { path: pdf } })
    : send("private-refused");
  await expect(request).rejects.toMatchObject({ code: "bad_request" });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});

test("a clone's MP4, PDF and photos read back under the kind of the method used", async () => {
  advertiseVideo();
  await service.sendDocument({ ...common("clone-video"), document: videoFile() });
  await document("clone-pdf");
  await media("clone-photo");
  await media("clone-album", true);
  expect(sends.map(send => send.input.method)).toEqual(["sendVideo", "sendDocument", "sendPhoto", "sendPhoto", "sendPhoto"]);
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  const kinds = Object.fromEntries(service.readMessages({ chat: "reports" }).messages.map(message => [message.messageId, message.kind]));
  expect(kinds).toEqual({ 101: "video", 102: "document", 103: "photo", 104: "photo", 105: "photo" });
});
test.each([
  ["a video", { video: { file_id: "v" } }, "video"],
  ["a document", { document: { file_id: "d" } }, "document"],
  ["nothing named", {}, "video"],
] as const)("the direct fallback after a clone refusal reads back as %s", async (_label, made, kind) => {
  const send = privateVideoChat("700000121");
  bot.handlers.sendVideo = () => ok({ message_id: 301, date: Math.floor(now / 1000), ...made });
  answer = () => ({ status: 400, body: { error: { code: "bad_request", key_state: "unused" } } });
  expect(await send("fallback-kind")).toMatchObject({ messageIds: [301], sentBy: { name: "Fixture bot" } });
  expect(sends).toHaveLength(1);
  expect(service.readMessages({ chat: "video-inbox" }).messages).toMatchObject([{ messageId: 301, direction: "out", kind, filename: "preview.mp4" }]);
});

const officeFormats = [
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
] as const;
function officeFile(extension: typeof officeFormats[number][0], bytes = officeZip(officeParts(extension))) {
  const filename = path.join(path.dirname(pdf), `report.${extension}`);
  fs.writeFileSync(filename, bytes);
  return { path: filename, filename: `Summary.${extension}` };
}
test.each(officeFormats)("%s uses the clone when the relay advertises its MIME type", async (extension, mime) => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  rights = cloneMethodRights({ status: "administrator" });
  limits.files.document.mime_types.push(mime);
  const bytes = officeZip(officeParts(extension));
  const office = officeFile(extension, bytes);
  const send = () => service.sendDocument({ ...common("office"), document: office });

  expect(await document()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(await send()).toMatchObject({ messageIds: [102], sentBy: { name: "Report clone" }, alreadySent: false });
  const upload = sends[1]!;
  expect(upload.input).toMatchObject({ method: "sendDocument", document: "attach://document", chat_id: group.id,
    message_thread_id: 12, reply_to_message_id: 17, silent: true, client_key: cloneClientKey(relay.id, "document:fixture-writer", "office", 0) });
  const file = upload.files.get("document")!;
  expect(file.name).toBe(office.filename);
  expect(file.type).toBe(mime);
  expect(Buffer.from(await file.arrayBuffer())).toEqual(Buffer.from(bytes));
  expect(service.readMessages({ chat: "reports" }).messages).toMatchObject([
    { messageId: 102, kind: "document", direction: "out", filename: office.filename, topicId: 12, replyToMessageId: 17 },
    { messageId: 101, kind: "document", direction: "out", filename: "report.pdf", topicId: 12, replyToMessageId: 17 },
  ]);
  expect(service.listChats().chats[0]?.lastDelivery).toMatchObject({ state: "sent", bot: { name: "Report clone" } });
  expect(await send()).toMatchObject({ messageIds: [102], sentBy: { name: "Report clone" }, alreadySent: true });
  expect(await restartDocument("office", office)).toMatchObject({
    result: { messageIds: [102], sentBy: { name: "Report clone" }, alreadySent: true }, calls: [],
  });
  expect(sends).toHaveLength(2);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each([
  ["mime", `does not allow document MIME type ${officeFormats[0][1]}`],
  ["file-size", "has a 1-byte limit per document attachment"],
  ["method", "does not advertise sendDocument"],
  ["right", "lacks the right to send document attachments in this chat"],
  ["missing-rights", "has no verified current sending rights in this chat"],
  ["missing-limits", "has no verified current relay file capabilities"],
  ["no-file-method", "covers this chat but cannot send files yet"],
] as const)("clone-only Office refusal identifies %s and never uploads", async (mode, reason) => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  rights = cloneMethodRights({ status: "administrator" });
  if (mode !== "mime") limits.files.document.mime_types.push(officeFormats[0][1]);
  if (mode === "file-size") limits.files.document.max_bytes = 1;
  if (mode === "method") limits.methods = ["sendMessage", "sendPhoto"];
  if (mode === "right") rights = cloneMethodRights({ status: "administrator", can_send_documents: false });
  if (mode === "missing-rights") rights = null;
  if (mode === "missing-limits") limitsPresent = false;
  if (mode === "no-file-method") limits.methods = ["sendMessage"];
  const office = officeFile("xlsx");
  const send = () => service.sendDocument({ ...common("refused-office"), document: office });
  if (mode === "mime") {
    expect(await document()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  }
  const sendClone = spyOn(port, "send");
  const message = `The paired clone "Report clone" ${reason}.`;
  const attempts = [expect.objectContaining({ code: "clone_files_unsupported", reason: message, source: "check" })];
  let caught: unknown;
  try { await send(); } catch (error) { caught = error; }
  expect(caught).toBeInstanceOf(TelegramBotError);
  expect(caught).toMatchObject({ code: "clone_files_unsupported", message, extra: { refusals: attempts } });
  expect(store.sendRow("document:fixture-writer", "refused-office")).toMatchObject({
    state: "failed", errorCode: "clone_files_unsupported", attempts, messageIds: [],
  });
  expect(sends).toHaveLength(mode === "mime" ? 1 : 0);
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("a fresh relay descriptor enables retry of a refused Office send under the same key", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  const [extension, mime] = officeFormats[0];
  const office = officeFile(extension);
  const send = () => service.sendDocument({ ...common("office-after-refresh"), document: office });
  const sendClone = spyOn(port, "send");

  await expect(send()).rejects.toMatchObject({ code: "clone_files_unsupported", message: expect.stringContaining(mime) });
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(descriptors).toBe(1);
  expect(sends).toEqual([]);

  limits.files.document.mime_types.push(mime);
  now += 60001;
  rights = cloneMethodRights({ read_at: new Date(now).toISOString() });
  expect(await send()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" }, alreadySent: false });
  expect(descriptors).toBe(2);
  expect(sendClone).toHaveBeenCalledTimes(1);
  expect(sends).toHaveLength(1);
  expect(sends[0]!.input.client_key).toBe(cloneClientKey(relay.id, "document:fixture-writer", "office-after-refresh", 0));
  expect(sends[0]!.files.get("document")).toMatchObject({ name: office.filename, type: mime });
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("a clone-only Office send identifies the multipart request size cap after local fallback fails", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  limits.files.document.mime_types.push(officeFormats[0][1]);
  limits.max_body_bytes = 1;
  const sendClone = spyOn(port, "send");
  await expect(service.sendDocument({ ...common("oversize-envelope"), document: officeFile("xlsx") })).rejects.toMatchObject({
    code: "document_too_large",
    message: "The multipart upload exceeds the clone relay's request size limit.",
    extra: { refusals: [expect.objectContaining({ code: "document_too_large", reason: "The multipart upload exceeds the clone relay's request size limit.", source: "send" })] },
  });
  expect(store.sendRow("document:fixture-writer", "oversize-envelope")).toMatchObject({
    state: "failed", errorCode: "document_too_large", messageIds: [],
    attempts: [expect.objectContaining({ code: "document_too_large", reason: "The multipart upload exceeds the clone relay's request size limit.", source: "send" })],
  });
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(sends).toEqual([]);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["secret", "invalid"] as const)("%s Office content fails before transport even when the relay allows Office", async mode => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  limits.files.document.mime_types.push(officeFormats[0][1]);
  const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
  const bytes = mode === "secret" ? officeZip(officeParts("xlsx", marker)) : officeZip({ "unexpected.xml": "<broken" });
  expect(bytes.includes(Buffer.from(marker))).toBe(false);
  const office = officeFile("xlsx", bytes);
  const sendClone = spyOn(port, "send");
  const code = mode === "secret" ? "document_secret" : "document_invalid";
  await expect(service.sendDocument({ ...common("blocked-office"), document: office })).rejects.toMatchObject({
    code, ...(mode === "secret" ? { extra: { secretClass: "private_key" } } : {}),
  });
  expect(store.sendRow("document:fixture-writer", "blocked-office")).toMatchObject({ state: "failed", errorCode: code, messageIds: [], attempts: [] });
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(sends).toEqual([]);
  expect(descriptors).toBe(0); expect(rightsReads).toBe(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("a pairing alone sends files without a local bot token", async () => {
  fs.rmSync(telegramBotTokenPath());
  const before = bot.calls.length;
  expect(await document()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(await media()).toMatchObject({ messageIds: [102], sentBy: { name: "Report clone" } });
  expect(bot.calls).toHaveLength(before); expect(sends).toHaveLength(2);
});
test.each(["text-only", "missing-limits", "invalid-limits"] as const)("a %s descriptor yields the corresponding file refusal", async mode => {
  fs.rmSync(telegramBotTokenPath()); relay.features = []; advertised = mode !== "text-only"; limitsPresent = mode === "invalid-limits";
  if (mode === "invalid-limits") limits.files.document.max_bytes = 0;
  await expect(document()).rejects.toMatchObject({ code: "clone_files_unsupported", message: expect.stringContaining(
    advertised ? "has no verified current relay file capabilities" : "covers this chat but cannot send files yet") });
  expect(store.sendRow("document:fixture-writer", "pdf")).toMatchObject({ state: "failed", errorCode: "clone_files_unsupported", messageIds: [] });
  expect(sends).toEqual([]); expect(descriptors).toBe(1); expect(rightsReads).toBe(0);
  expect(await service.send({ ...common("legacy-pairing-text"), text: "Legacy" })).toMatchObject({ sentBy: { name: "Report clone" } });
});
test.each(["empty", "missing"] as const)("pairing-only Office send discovers live capabilities when stored pairing features are %s", async stored => {
  fs.rmSync(telegramBotTokenPath());
  if (stored === "empty") relay.features = []; else delete relay.features;
  const [extension, mime] = officeFormats[0]; limits.files.document.mime_types.push(mime);
  const office = officeFile(extension);
  expect(await service.sendDocument({ ...common("stale-pairing-features"), document: office }))
    .toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" }, alreadySent: false });
  expect(descriptors).toBe(1); expect(rightsReads).toBe(1); expect(sends).toHaveLength(1);
  expect(sends[0]!.files.get("document")).toMatchObject({ name: office.filename, type: mime });
});
const documentGateCases = [
  ["secret", "document_secret"], ["malformed", "document_invalid"], ["outside-root", "document_outside_roots"],
  ["dot-directory", "document_forbidden_path"], ["state-directory", "document_forbidden_path"],
  ["type", "document_type"], ["size", "document_too_large"], ["caption", "text_too_long"],
] as const;
test.each(documentGateCases.flatMap(([mode, code]) => [
  [mode, "cold", code] as const, [mode, "stale", code] as const,
]))("pairing-only %s document refusal makes zero relay requests with %s coverage", async (mode, coverage, code) => {
    fs.rmSync(telegramBotTokenPath());
    const [extension] = officeFormats[0];
    let filename = officeFile(extension).path;
    let caption: string | undefined;
    if (mode === "secret") {
      filename = path.join(path.dirname(pdf), "secret.xlsx");
      const marker = ["-----BEGIN ", "PRIVATE KEY-----"].join("");
      fs.writeFileSync(filename, officeZip(officeParts(extension, marker)));
    } else if (mode === "malformed") {
      filename = path.join(path.dirname(pdf), "malformed.xlsx"); fs.writeFileSync(filename, "not an Office package");
    } else if (mode === "outside-root") {
      filename = path.join(path.dirname(path.dirname(pdf)), "outside.xlsx"); fs.writeFileSync(filename, officeZip(officeParts(extension)));
    } else if (mode === "dot-directory") {
      const hidden = path.join(path.dirname(pdf), ".hidden"); fs.mkdirSync(hidden, { recursive: true });
      filename = path.join(hidden, "hidden.xlsx"); fs.writeFileSync(filename, officeZip(officeParts(extension)));
    } else if (mode === "state-directory") {
      fs.mkdirSync(process.env.LLV_STATE_DIR!, { recursive: true });
      filename = path.join(process.env.LLV_STATE_DIR!, "state.xlsx"); fs.writeFileSync(filename, officeZip(officeParts(extension)));
    } else if (mode === "type") {
      filename = path.join(path.dirname(pdf), "unsupported.bin"); fs.writeFileSync(filename, "Fixture");
    } else if (mode === "size") {
      fs.truncateSync(filename, DOCUMENT_MAX_BYTES + 1);
    } else {
      caption = "x".repeat(1025);
    }
    if (coverage === "stale") {
      await directory.route(String(group.id));
      await directory.idle();
      now += 900_001;
      relayRequests = [];
    }
    await expect(service.sendDocument({ ...common("blocked-document"), document: { path: filename, caption } })).rejects.toMatchObject({ code });
    await directory.idle();
    expect(relayRequests).toEqual([]);
    expect(sends).toEqual([]);
    expect(bot.callsOf("sendDocument")).toHaveLength(0);
  });
test("document pixel-limit refusal identifies the document dimension check", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  const [extension, mime] = officeFormats[0]; limits.files.document.mime_types.push(mime);
  limits.files.document.max_pixels = 20_000_000;
  const sendClone = spyOn(port, "send");
  await expect(service.sendDocument({ ...common("document-pixel-limit"), document: officeFile(extension) })).rejects.toMatchObject({
    code: "photo_invalid", message: "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read.",
    extra: { refusals: [expect.objectContaining({ code: "photo_invalid", reason: "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read.", source: "send" })] },
  });
  expect(store.sendRow("document:fixture-writer", "document-pixel-limit")).toMatchObject({
    state: "failed", errorCode: "photo_invalid", messageIds: [],
    attempts: [expect.objectContaining({ code: "photo_invalid", reason: "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read.", source: "send" })],
  });
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(sends).toEqual([]); expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["multipart", "pixels"] as const)("the clone transport retains the internal %s diagnostic before public classification", async mode => {
  const [extension, mime] = officeFormats[0];
  limits.files.document.mime_types.push(mime);
  if (mode === "multipart") limits.max_body_bytes = 1;
  else limits.files.document.max_pixels = 20_000_000;
  const route = await port.route(String(group.id), { discoverFileCapabilities: true });
  if (!route) throw new Error("Expected a fixture clone route");
  const persistKey = spyOn({ persist: async () => {} }, "persist");
  const sendClone = spyOn(port, "send");
  const transport = cloneTransport(port, route, "fixture-writer", `internal-${mode}`, async () => {}, persistKey);
  const result = await transport.call("sendDocument", {
    chat_id: group.id,
    document: new File([Uint8Array.from(officeZip(officeParts(extension)))], `report.${extension}`, { type: mime }),
  });
  expect(result).toMatchObject({
    ok: false,
    description: mode === "multipart" ? "The multipart upload exceeds the clone relay's request size limit."
      : "The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read.",
    classified: { code: mode === "multipart" ? "document_too_large" : "photo_invalid", fallback: false },
  });
  expect(persistKey).toHaveBeenCalledTimes(0);
  expect(sendClone).toHaveBeenCalledTimes(0);
  expect(sends).toEqual([]);
});
test("an owner clone without either advertised method refuses without trying the Bot API", async () => {
  const known = spyOn(knownRelays, "knownRelay").mockReturnValue({ id: "celestia", name: "Fixture relay", origin: server.origin });
  relay.targets[0] = destinationTarget("fixture-clone");
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  limits.methods = ["sendPhoto"];
  const input = { clientRequestId: "owner-without-text-method", message: { markdown: "Decision", images: [] } };
  try {
    await expect(service.sendOwnerReview(input)).rejects.toMatchObject({ code: "chat_not_allowed" });
    expect(sends).toHaveLength(0);
    expect(bot.callsOf("sendMessage")).toHaveLength(0);
    expect(bot.callsOf("sendRichMessage")).toHaveLength(0);
  } finally { known.mockRestore(); }
});

test("a rate-limited review resumes only the original clone and exact part plan", async () => {
  const id = "700000106";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, null, new Date(now));
  service.setChat(id, "review-private", true);
  relay.targets.push({ ...relay.targets[0]!, id: "second-clone" });
  targetCatalog.targets.push({ ...targetCatalog.targets[0]!, target_id: "second-clone", name: "Second clone" });
  expect(await directory.route(id)).not.toBeNull();
  const parts = ["Part one", "Part two"].map(markdown => ({ markdown, plainText: markdown, images: [] as Array<{ id: string; blob: Blob }> }));
  const sendReview = (messages = parts) => (service as unknown as { sendRich(input: unknown): Promise<unknown> }).sendRich({
    clientRequestId: "paused-review", chat: "review-private", message: messages[0], parts: messages,
  });
  answer = () => sends.length === 2 ? { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } }
    : { body: cloneReceipt(100 + sends.length) };
  await expect(sendReview()).rejects.toMatchObject({ code: "rate_limited", extra: { sentMessageIds: [101] } });
  targetCatalog.targets.reverse();
  now += 16 * 60_000;
  await directory.discoverChats();
  await expect(sendReview([parts[0]!, { ...parts[1]!, markdown: "Changed part" }])).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(2);
  answer = () => ({ body: cloneReceipt(103) });
  await expect(sendReview()).resolves.toMatchObject({ messageIds: [101, 103] });
  expect(relayRequests.filter(url => url?.includes("/send")).every(url => url?.includes("fixture-clone"))).toBe(true);
  expect(sends[2]!.input.chat_id).toBe(Number(id));
});
test("a rich owner review restores its per-part wire plan after publication capability changes", async () => {
  const known = spyOn(knownRelays, "knownRelay").mockReturnValue({ id: "celestia", name: "Fixture relay", origin: server.origin });
  relay.targets[0] = destinationTarget("fixture-clone");
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  publicationFeature = true;
  now += 16 * 60_000;
  const chat = relay.owner.id;
  store.recordLookedUpChat({ id: Number(chat), type: "private" }, null, new Date(now));
  service.setChat(chat, "owner-inbox", true);
  const ownerRoute = await directory.route(chat, { discoverFileCapabilities: true });
  expect(ownerRoute).toMatchObject({ privateChat: true });
  expect(ownerRoute && directory.supportsPublicationKind(ownerRoute)).toBe(true);
  const original = [
    { markdown: "Confirmed review prefix", plainText: "Confirmed review prefix", images: [] as Array<{ id: string; blob: Blob }> },
    { markdown: "Original review continuation", plainText: "Original review continuation", images: [] as Array<{ id: string; blob: Blob }> },
  ];
  const submit = (parts = original) => service.sendOwnerReview({ clientRequestId: "marked-rich-review", publicationKind: "form",
    message: parts[0]!, cloneParts: async () => parts });
  answer = () => sends.length === 1 ? { body: cloneReceipt(102) }
    : { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } };
  try {
    await expect(submit()).rejects.toMatchObject({ code: "rate_limited" });
    const saved = store.sendRow("prototype-review", "marked-rich-review")!.resumePlan!;
    expect(JSON.parse(saved)).toMatchObject({ kind: "rich-review", method: "sendRichMessage", publicationMarked: [true, true],
      parts: [{ markdown: "Confirmed review prefix" }, { markdown: "Original review continuation" }] });
    const confirmedPrefix = sends[0]!;
    const limitedContinuation = sends[1]!;
    expect(confirmedPrefix.input.publication_kind).toBe("form");
    expect(limitedContinuation.input.publication_kind).toBe("form");
    expect(store.sendRow("prototype-review", "marked-rich-review")?.messageIds).toEqual([102]);

    publicationFeature = false;
    now += 16 * 60_000;
    await directory.discoverChats();
    answer = () => ({ body: cloneReceipt(103) });
    await expect(submit([{ ...original[0]!, markdown: "Changed prefix output" },
      { ...original[1]!, markdown: "Changed continuation output" }])).resolves.toMatchObject({ messageIds: [102, 103] });
    expect(sends).toHaveLength(3);
    expect(sends[2]!.input).toEqual(limitedContinuation.input);
    expect(sends[2]!.raw).toEqual(limitedContinuation.raw);
    expect(sends[2]!.input).toMatchObject({ rich_message: { markdown: "Original review continuation" } });
  } finally { known.mockRestore(); }
});
test("a same-key report retry restores the persisted publication fallback key", async () => {
  const known = spyOn(knownRelays, "knownRelay").mockReturnValue({ id: "celestia", name: "Fixture relay", origin: server.origin });
  relay.targets[0] = destinationTarget("fixture-clone");
  updateRelayStore(s => ({ ...s, relays: [relay] }));
  publicationFeature = true;
  now += 16 * 60_000;
  const chat = relay.owner.id;
  store.recordLookedUpChat({ id: Number(chat), type: "private" }, null, new Date(now));
  service.setChat(chat, "owner-inbox", true);
  const ownerRoute = await directory.route(chat, { discoverFileCapabilities: true });
  expect(ownerRoute).toMatchObject({ privateChat: true });
  expect(ownerRoute && directory.supportsPublicationKind(ownerRoute)).toBe(true);
  const submit = () => service.send({ conversationId: "fixture-writer", clientRequestId: "report-publication-retry",
    chat: "owner-inbox", text: "[Person](tg://user?id=7) report", publicationKind: "report" });
  answer = () => sends.length === 1
    ? { status: 400, body: { error: { code: "malformed", key_state: "unused" } } }
    : sends.length === 2 ? { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } }
      : { body: cloneReceipt(104) };
  try {
    await expect(submit()).rejects.toMatchObject({ code: "rate_limited" });
    expect(sends).toHaveLength(2);
    expect(sends[0]!.input.publication_kind).toBe("report");
    expect(sends[1]!.input.publication_kind).toBeUndefined();
    const fallbackKey = sends[1]!.input.client_key;
    const row = store.sendRow("text:fixture-writer", "report-publication-retry")!;
    expect(JSON.parse(row.cloneKeys.__publication_fallbacks!)).toEqual({ 0: fallbackKey });

    now += 16 * 60_000;
    await directory.discoverChats();
    await expect(submit()).resolves.toMatchObject({ messageIds: [104] });
    expect(sends).toHaveLength(3);
    expect(sends[2]!.input).toEqual(sends[1]!.input);
    expect(sends[2]!.raw).toEqual(sends[1]!.raw);
  } finally { known.mockRestore(); }
});
test("a first-part rate limit binds destination and clone before retry", async () => {
  const id = "700000107";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, null, new Date(now));
  service.setChat(id, "first-part-private", true);
  relay.targets.push({ ...relay.targets[0]!, id: "second-clone" });
  targetCatalog.targets.push({ ...targetCatalog.targets[0]!, target_id: "second-clone", name: "Second clone" });
  const messages = ["First", "Second"].map(markdown => ({ markdown, plainText: markdown, images: [] as Array<{ id: string; blob: Blob }> }));
  const invoke = (chat = "first-part-private") => (service as unknown as { sendRich(input: unknown): Promise<unknown> }).sendRich({
    clientRequestId: "first-part-rate-limit", chat, message: messages[0], parts: messages,
  });
  answer = () => sends.length === 1 ? { status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 2 } } }
    : { body: cloneReceipt(100 + sends.length) };
  await expect(invoke()).rejects.toMatchObject({ code: "rate_limited" });
  let destinationChangeRejected = false;
  try { await invoke("reports"); } catch { destinationChangeRejected = true; }
  expect(destinationChangeRejected).toBe(true);
  expect(sends).toHaveLength(1);
  targetCatalog.targets.reverse(); now += 60_001;
  answer = () => ({ body: cloneReceipt(100 + sends.length) });
  await expect(invoke()).resolves.toMatchObject({ sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(3);
  expect(relayRequests.filter(url => url?.includes("/send")).every(url => url?.includes("fixture-clone"))).toBe(true);
});
test("an unpaired standalone Bot API installation keeps its sender candidates", async () => {
  port.hasPairing = () => false;
  port.route = async () => null;
  expect(await service.send({ conversationId: null, clientRequestId: "standalone", chat: "reports", text: "Standalone" }))
    .toMatchObject({ sentBy: { name: "Fixture bot" } });
  expect(bot.callsOf("sendMessage")).toHaveLength(1);
  expect(sends).toHaveLength(0);
});

test("private fallback re-reads receiving-bot membership after Relay refuses", async () => {
  const id = "700000108";
  store.recordLookedUpChat({ id: Number(id), type: "private" }, "member", new Date(now));
  service.setChat(id, "membership-race", true);
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  const send = port.send;
  port.send = async (route, input, options) => {
    store.recordLookedUpChat({ id: Number(id), type: "private" }, "kicked", new Date(now));
    return send(route, input, options);
  };
  await expect(service.send({ conversationId: null, clientRequestId: "membership-race", chat: "membership-race", text: "Race" }))
    .rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("an uncertain later album item retains the confirmed photo for replies", async () => {
  answer = () => sends.length === 1 ? { body: cloneReceipt(101) }
    : { status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } };
  await expect(media("partial-album", true)).rejects.toMatchObject({ code: "send_uncertain" });
  const row = store.sendRow("media:fixture-writer", "partial-album");
  expect(row).toMatchObject({ state: "pending", messageIds: [101] });
  expect(store.sentMessages(String(group.id), [101])).toEqual([{ messageId: 101, date: Math.floor(Date.parse("2026-10-20T12:00:00Z") / 1000),
    text: "Fixture photo", replyToMessageId: 17, topicId: 12 }]);
  expect(service.readMessages({ chat: "reports" }).messages).toMatchObject([{ messageId: 101, kind: "photo" }]);
  expect(sends).toHaveLength(2);
  expect(await scopedOutbound(store.filename, "clone:paired-clone-fixture:fixture-clone", String(group.id), 12, Math.floor(now / 1000)))
    .toMatchObject([{ messageId: 101, text: "Fixture photo" }]);
  expect(bot.callsOf("sendPhoto")).toHaveLength(0);
});
test.each(["photo", "document"] as const)("an uncertain %s replay asks Celestia again under its original client key", async kind => {
  answer = () => ({ status: 503, body: { error: { code: "telegram_unavailable" } } });
  const request = () => kind === "photo" ? media("uncertain-file") : document("uncertain-file");
  await expect(request()).rejects.toMatchObject({ code: "send_uncertain" });
  const beforeReplay = sends.length;
  await expect(request()).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends.length).toBeGreaterThan(beforeReplay);
  expect(new Set(sends.map(send => send.input.client_key)).size).toBe(1);
  expect(store.sendRow(`${kind === "photo" ? "media" : "document"}:fixture-writer`, "uncertain-file")).toMatchObject({ state: "pending", messageIds: [] });
  expect(bot.callsOf(kind === "photo" ? "sendPhoto" : "sendDocument")).toHaveLength(0);
});

test("a destination migrated during a clone request cannot use stale numeric permission for fallback", async () => {
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  beforeReply = async () => store.migrateChat(String(group.id), "-1000000000888");
  await expect(service.send({ ...common("migrated-during-clone"), text: "Fixture" }))
    .rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect(store.chat(String(group.id))).toBeNull();
  expect(store.chat("-1000000000888")).toMatchObject({ alias: "reports", postAllowed: true });
});
async function twoClones() {
  targetCatalog.targets.push({ ...targetCatalog.targets[0]!, target_id: "second", name: "Second clone" });
  relay.targets.push({ ...relay.targets[0]!, id: "second", name: "Second clone" });
  await service.discoverCloneChats();
  const chat = service.status().chats.find(c => c.alias === "reports")!;
  const choices = chat.bots!.flatMap(b => b.clone?.choice ?? []);
  expect(new Set(choices).size).toBe(2);
  return { id: chat.chatId, first: choices[0]!, second: choices[1]! };
}

test("a report, silent test and rich form use the selected target in a shared group", async () => {
  const { id, second } = await twoClones();
  await service.refresh();
  const saved = await service.assignBot(id, second);
  const chat = saved.chats.find(c => c.chatId === id)!;
  expect(chat.assignedBot).toBe(second);
  expect(chat.bots!.filter(b => b.canPost).map(b => [b.name, b.assigned])).toEqual([
    ["Report clone", false], ["Second clone", true], ["Fixture bot", false],
  ]);
  expect(JSON.stringify(chat)).not.toContain(relay.id);
  expect(JSON.stringify(chat)).not.toContain(relay.credential);
  expect(store.assignedBot(id)).toBe(second);
  await service.send({ ...common("report"), publicationKind: "report", text: "Report" });
  await service.testPost("reports", "Test");
  await service.sendRichMessage({ chat: "reports", clientRequestId: "form", message: { markdown: "Decision", images: [] } });
  expect(sends.map(s => s.input.method)).toEqual(["sendMessage", "sendMessage", "sendRichMessage"]);
  expect(sends[1]!.input.silent).toBe(true);
  expect(relayRequests.filter(url => url?.endsWith("/send"))).toEqual(Array(3).fill("/api/relay/v1/targets/second/send"));
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
  expect((await service.assignBot(id, null)).chats.find(c => c.chatId === id)?.assignedBot).toBeNull();
  expect(await directory.route(id)).toBeNull();
});

test("two clones without a bot token can be assigned and verified by chat id", async () => {
  fs.rmSync(telegramBotTokenPath(), { force: true });
  const { id, first, second } = await twoClones();
  expect((await service.assignBot(id, second)).connected).toBe(false);
  expect(await service.addChat(id, "changed")).toMatchObject({ chat: "changed" });
  expect(store.assignedBot(id)).toBe(second);
  await service.assignBot(id, first);
  await service.testPost("changed", "Test");
  expect(relayRequests.filter(url => url?.endsWith("/send"))).toEqual(["/api/relay/v1/targets/fixture-clone/send"]);
  await service.assignBot(id, null);
  expect(store.assignedBot(id)).toBeNull();
});

test("an assignment requires current posting rights for that chat", async () => {
  rights = cloneMethodRights({ can_send_messages: false });
  const { id, second } = await twoClones();
  for (const invalid of [second, "clone:missing", { choice: second }])
    await expect(service.assignBot(id, invalid)).rejects.toMatchObject({ code: "bad_request" });
  store.recordLookedUpChat({ ...group, id: -1000000000202 }, "member", new Date(now));
  await expect(service.assignBot("-1000000000202", second)).rejects.toMatchObject({ code: "bad_request" });
  store.recordLookedUpChat({ id: 700000101, type: "private" }, "member", new Date(now));
  await expect(service.assignBot("700000101", second)).rejects.toMatchObject({ code: "bad_request" });
  expect(store.assignedBot(id)).toBeNull();
  expect(sends).toHaveLength(0);
});

test("a disabled choice cannot redirect to the other clone or silently allow a bot", async () => {
  const { id, second } = await twoClones();
  await service.assignBot(id, second);
  relay.targets[1]!.enabled = false;
  await expect(service.assignBot(id, second)).rejects.toMatchObject({ code: "bad_request" });
  await expect(service.testPost("reports", "Test")).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(service.status().chats.find(c => c.chatId === id)).toMatchObject({
    assignedBot: second, lastDelivery: { state: "refused", refusals: [{ clone: true, source: "check" }] },
  });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});

test("a proved refusal of the chosen clone keeps its name on the fallback delivery", async () => {
  const { id, second } = await twoClones();
  await service.assignBot(id, second);
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  const { status } = await service.testPost("reports", "Test");
  expect(status.chats.find(c => c.chatId === id)?.lastDelivery).toMatchObject({
    state: "sent", bot: { name: "Fixture bot" }, refusals: [{ clone: true, bot: { name: "Second clone" }, code: "chat_not_allowed" }],
  });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendMessage")).toHaveLength(1);
});

test("a change during route resolution stops the stale sender before dispatch", async () => {
  const { id, second } = await twoClones();
  await service.assignBot(id, second);
  const route = port.route;
  port.route = async (chat, options) => {
    const found = await route(chat, options);
    await service.assignBot(id, null);
    return found;
  };
  await expect(service.testPost("reports", "Test")).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});

test("cold text routing refuses a clone's explicit send denial without a bot fallback", async () => {
  rights = cloneMethodRights({ can_send_messages: false });
  await expect(service.send({ ...common("denied-clone-text"), text: "Fixture text" })).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(descriptors).toBe(1);
  expect(rightsReads).toBe(1);
  expect(sends).toEqual([]);
  expect(bot.callsOf("sendMessage")).toHaveLength(0);
});
test("cold chat listing includes the clone's current document and photo rights", async () => {
  rights = cloneMethodRights({ status: "administrator", can_send_documents: true, can_send_photos: false });
  await service.discoverCloneChats();
  expect(service.listChats().chats.find(chat => chat.alias === "reports")?.bots).toContainEqual(expect.objectContaining({
    name: "Report clone", status: "administrator", canSendDocuments: true, canSendPhotos: false, checkedAt: rights.read_at,
  }));
  expect(descriptors).toBe(1);
  expect(rightsReads).toBe(1);
  expect(sends).toEqual([]);
});
test("album receipts keep Telegram order and rich-message media are JSON", async () => {
  answer = () => ({ body: cloneReceipt([107, 103][sends.length - 1]!) });
  expect(await media("album", true)).toMatchObject({ messageIds: [107, 103], parts: 2, sentBy: { name: "Report clone" } });
  expect(sends.map(({ input }) => [input.method, input.photo, input.caption])).toEqual([
    ["sendPhoto", "attach://photo", "Fixture photo"], ["sendPhoto", "attach://photo", "Fixture photo"],
  ]);
  expect(sends.map(send => [...send.files.keys()])).toEqual([["photo"], ["photo"]]);
  expect(publishedRelayReference(relay.api_base, "fixture-clone", "fixture_message_107")?.messageId).toBe(107);
  expect(publishedRelayReference(relay.api_base, "fixture-clone", "fixture_message_103")?.messageId).toBe(103);
  answer = () => ({ body: { ...cloneReceipt(), message_ids: [101] } });
  await service.sendRichMessage({ clientRequestId: "rich", chat: "reports", message: { markdown: "Fixture image", images: [{ id: "frame", blob: new Blob([fs.readFileSync(photo)], { type: "image/png" }) }] } });
  expect(sends[2]!.input.rich_message).toEqual({ markdown: "Fixture image", media: [{ id: "frame", media: { type: "photo", media: "attach://frame" } }] });
  expect(bot.callsOf("sendMediaGroup")).toHaveLength(0); expect(bot.callsOf("sendRichMessage")).toHaveLength(0);
});
test("an album item without an individual Relay method is refused before dispatch", async () => {
  limits.files.video = { mime_types: ["video/mp4"], max_bytes: 1024 };
  const route = await port.route(String(group.id), { discoverFileCapabilities: true });
  if (!route) throw new Error("Expected a fixture clone route");
  const persistedParts: number[] = [];
  const transport = cloneTransport(port, route, "fixture-writer", "unsupported-album-item", async () => {},
    async (_input, part) => { persistedParts.push(part); });
  const result = await transport.call("sendMediaGroup", {
    chat_id: group.id,
    media: [{ type: "video", media: "attach://clip" }, { type: "photo", media: "attach://frame" }],
    clip: new Blob(["fixture clip"], { type: "video/mp4" }),
    frame: new Blob([fs.readFileSync(photo)], { type: "image/png" }),
  });
  expect(result).toMatchObject({ ok: false, classified: { code: "clone_files_unsupported", fallback: false } });
  expect(persistedParts).toEqual([]);
  expect(sends).toEqual([]);
});
test.each(["absent", "denied", "expired"] as const)("%s file rights refuse clone media without bot fallback", async mode => {
  if (mode === "absent") rights = null;
  else if (mode === "denied") rights = cloneMethodRights({ can_send_photos: false, can_send_documents: false });
  else rights = cloneMethodRights({ read_at: new Date(now - 60001).toISOString() });
  await expect(document()).rejects.toMatchObject({ code: "clone_files_unsupported" });
  await expect(media()).rejects.toMatchObject({ code: "clone_files_unsupported" });
  expect(sends).toEqual([]); expect(bot.callsOf("sendDocument")).toHaveLength(0); expect(bot.callsOf("sendPhoto")).toHaveLength(0);
  expect(await service.send({ ...common("text-without-file-rights"), text: "Fixture text" })).toMatchObject({ sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(1); expect(sends[0]!.input.method).toBe("sendMessage");
});
test.each(["method", "file-size", "mime", "total", "body", "caption", "pixels", "html"] as const)("descriptor %s limit refuses without bot fallback", async mode => {
  if (mode === "method") limits.methods = ["sendMessage"];
  if (mode === "file-size") limits.files.document.max_bytes = 1;
  if (mode === "mime") limits.files.document.mime_types = ["text/plain"];
  if (mode === "total") limits.max_total_file_bytes = 1;
  if (mode === "body") limits.max_body_bytes = 1;
  if (mode === "caption") limits.max_caption_utf16 = 1;
  if (mode === "pixels") limits.files.photo.max_pixels = 1;
  if (mode === "html") { pdf = pdf.replace(/pdf$/, "html"); fs.writeFileSync(pdf, "<html><body>Fixture</body></html>"); limits.files.document.mime_types.push("text/html"); }
  const code = mode === "body" ? "document_too_large" : mode === "pixels" ? "photo_invalid" : "clone_files_unsupported";
  await expect(mode === "pixels" ? media() : document()).rejects.toMatchObject({ code });
  expect(sends).toEqual([]);
  expect(bot.callsOf(mode === "pixels" ? "sendPhoto" : "sendDocument")).toHaveLength(0);
});
test.each(["unused", "pending", "uncertain", "taken", "absent"] as const)("key_state %s owns fallback and durable replay", async state => {
  answer = () => ({ status: state === "unused" ? 403 : 409, body: { error: { code: state === "unused" ? "not_enough_rights" : "send_uncertain",
    ...(state === "absent" ? {} : { key_state: state }) } } });
  if (state === "unused") {
    expect(await document()).toMatchObject({ messageIds: [201], sentBy: { name: "Fixture bot" }, refusals: [expect.objectContaining({ code: "not_enough_rights" })] });
    expect(bot.callsOf("sendDocument")).toHaveLength(1);
  } else {
    await expect(document()).rejects.toMatchObject({ code: "send_uncertain" });
    // The same key asks Celestia again under its recorded key, which answers the same.
    await expect(document()).rejects.toMatchObject({ code: "send_uncertain" });
    expect(store.sendRow("document:fixture-writer", "pdf")?.state).toBe("pending");
    expect(bot.callsOf("sendDocument")).toHaveLength(0);
    expect(await restartDocument("pdf")).toMatchObject({ code: "send_uncertain", calls: [] });
  }
  expect(sends.length).toBeGreaterThanOrEqual(state === "unused" ? 1 : 2);
  if (state === "unused") expect(sends).toHaveLength(1);
  expect(new Set(sends.map(send => send.input.client_key)).size).toBe(1);
});
test("each text part persists its own key before HTTP", async () => {
  await service.send({ ...common("parts"), text: "x".repeat(5000) });
  expect(sends).toHaveLength(2);
  const row = await outboundState(store.filename, false, db => db.query<{ clone_keys: string }, []>("SELECT clone_keys FROM sends WHERE client_request_id='parts'").get());
  expect(JSON.parse(row!.clone_keys)).toEqual({ 0: sends[0]!.input.client_key, 1: sends[1]!.input.client_key });
  expect(sends[0]!.input.client_key).not.toBe(sends[1]!.input.client_key);
});
test.each(["roots", "detector"] as const)("%s refuses before clone discovery or Bot API transport", async mode => {
  const filename = path.join(path.dirname(path.dirname(pdf)), mode === "roots" ? "outside.md" : "handoff/secret.md");
  fs.writeFileSync(filename, mode === "roots" ? "Fixture outside roots" : ["-----BEGIN ", "PRIVATE KEY-----"].join(""));
  await expect(service.sendDocument({ ...common("local-refusal"), document: { path: filename } }))
    .rejects.toMatchObject(mode === "roots"
      ? { code: "document_outside_roots", extra: {} }
      : { code: "document_secret", extra: { secretClass: "private_key", line: 1 } });
  expect(descriptors).toBe(0);
  expect(rightsReads).toBe(0);
  expect(sends).toEqual([]);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});

test("lost reply retries the same multipart bytes and key, then adopts the replay", async () => {
  answer = () => sends.length === 1 ? { drop: true } : { body: { ...cloneReceipt(101, true), message_ids: [101] } };
  expect(await document()).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(2); expect(sends[0]!.raw).toEqual(sends[1]!.raw);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["file-default", "file-short", "text-default"] as const)("%s keeps its pinned deadline while the real relay reply is held", async mode => {
  let entered!: () => void, release!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  beforeReply = async () => { entered(); await held; };
  port.send = (route, input, options) => sendAsClone(route.relay, route.targetId, input, { ...options, now: () => now,
    ...(mode === "file-short" ? { deadline: now + 25000 } : {}) });
  const send = () => mode === "text-default" ? service.send({ ...common("held-deadline"), text: "Fixture text" }) : document("held-deadline");
  const pending = send();
  try {
    await Promise.race([started, pending.then(() => { throw new Error("send finished before the relay read"); })]);
    now += 125000;
    release();
    if (mode === "file-default") expect(await pending).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
    else if (mode === "file-short") { await expect(pending).rejects.toMatchObject({ code: "send_uncertain" }); await expect(send()).rejects.toMatchObject({ code: "send_uncertain" }); }
    else {
      await expect(pending).rejects.toMatchObject({ code: "send_uncertain" });
      // The same key asks Celestia again under the recorded key, and its receipt settles the send.
      expect(await send()).toMatchObject({ alreadySent: false, sentBy: { name: "Report clone" } });
    }
    expect(sends).toHaveLength(mode === "text-default" ? 2 : 1);
    expect(new Set(sends.map(send => send.input.client_key)).size).toBe(1);
    expect(bot.callsOf(mode === "text-default" ? "sendMessage" : "sendDocument")).toHaveLength(0);
  } finally { release(); await pending.catch(() => {}); }
});
test("multipart send survives a real child-process wait beyond the former 20-second cutoff", async () => {
  let requests = 0;
  beforeReply = async () => { requests++; if (requests === 1) await new Promise(resolve => setTimeout(resolve, 21000)); };
  port.send = (route, input, options) => childCloneSend(route, input, options, 60000);
  expect(await document("child-long-upload")).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(1); expect(requests).toBe(1); expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("caller deadline cancels the real child upload and leaves its durable claim uncertain", async () => {
  beforeReply = async () => new Promise<void>(resolve => { onUploadDisconnect = resolve; });
  port.send = (route, input, options) => childCloneSend(route, input, options, 2500);
  await expect(document("child-cancel-upload")).rejects.toMatchObject({ code: "send_uncertain" });
  // The retry uploads again under the same key and is cancelled the same way.
  await expect(document("child-cancel-upload")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(store.sendRow("document:fixture-writer", "child-cancel-upload")?.state).toBe("pending");
  expect(sends).toHaveLength(2); expect(sends[1]!.input.client_key).toBe(sends[0]!.input.client_key);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("a later pre-ledger unused state cannot permit fallback after a lost reply", async () => {
  answer = () => sends.length === 1 ? { drop: true } : { status: 413, body: { error: { code: "too_large", key_state: "unused" } } };
  await expect(document()).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(2); expect(sends[0]!.raw).toEqual(sends[1]!.raw);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["missing", "duplicate", "extra"] as const)("%s individual album receipt remains uncertain without another bot", async mode => {
  const ids = mode === "duplicate" ? [101, 101] : mode === "extra" ? [101, 102] : undefined;
  answer = () => ({ body: { ...cloneReceipt(), ...(ids ? { message_ids: ids } : {}), ...(mode === "missing" ? { message_key: undefined } : {}) } });
  await expect(media("bad-receipt", true)).rejects.toMatchObject({ code: "send_uncertain" });
  // The retry re-asks under the same key; the same unreadable receipt stays uncertain.
  await expect(media("bad-receipt", true)).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(2); expect(sends[1]!.input.client_key).toBe(sends[0]!.input.client_key);
  expect(bot.callsOf("sendMediaGroup")).toHaveLength(0);
});
test.each(["pairing", "descriptor", "limits"] as const)("feature absent in %s refreshes file capabilities and preserves legacy text wire", async source => {
  if (source === "pairing") relay.features = [];
  else if (source === "descriptor") { advertised = false; now += 60_001; }
  else { limitsPresent = false; now += 60_001; }
  if (source === "pairing") {
    expect(await document()).toMatchObject({ sentBy: { name: "Report clone" } });
    expect(await media()).toMatchObject({ sentBy: { name: "Report clone" } });
  } else {
    await expect(document()).rejects.toMatchObject({ code: "clone_files_unsupported" });
    await expect(media()).rejects.toMatchObject({ code: "clone_files_unsupported" });
  }
  const text = await service.send({ ...common("text"), text: "Legacy text", format: "html" });
  expect(text).toMatchObject({ sentBy: { name: "Report clone" } });
  expect(sends.at(-1)!.raw).toBeNull();
  expect(descriptors).toBe(1); expect(rightsReads).toBe(source === "pairing" ? 1 : 0);
});
test("local pairing invalidation before emission cannot trigger bot fallback", async () => {
  const send = port.send;
  port.send = async (r, input, options) => { relay.paused = true; return send(r, input, options); };
  await expect(document("paused")).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
  relay.paused = false; port.send = send;
  const route = port.route;
  port.route = async chat => { const result = await route(chat); service.setChat(chat, "reports", false); return result; };
  await expect(document("revoked")).rejects.toMatchObject({ code: "chat_not_allowed" });
  expect(sends).toEqual([]);
});
test.each(["document", "video", "media", "album"] as const)("SDK MCP %s reaches real service, transport and port-0 relay", async kind => {
  const name = kind === "document" || kind === "video" ? "telegram_bot_send_document" : "telegram_bot_send_media";
  if (kind === "video") {
    advertiseVideo();
    rights = cloneMethodRights({ can_send_documents: false });
  }
  const date = spyOn(Date, "now").mockReturnValue(cloneMethodsNow);
  writeRelayFile(externalRelayFile("relays"), { v: 1, installId: "fixture-install", label: "Fixture", relays: [relay], pending: [] });
  let tick = 0, timerId = 0;
  const timers = new Map<number, { due: number; fn: () => void }>();
  const scheduler = { setTimeout: (fn: () => void, ms: number) => { const id = ++timerId; timers.set(id, { due: tick + ms, fn }); return id; },
    clearTimeout: (id: unknown) => { timers.delete(id as number); } };
  let releaseReply = () => {}, arrived = Promise.resolve(), finished = Promise.resolve(), backendStarted = false;
  if (kind === "document") {
    let entered!: () => void, finish!: () => void;
    arrived = new Promise<void>(resolve => { entered = resolve; });
    finished = new Promise<void>(resolve => { finish = resolve; });
    const held = new Promise<void>(resolve => { releaseReply = resolve; });
    beforeReply = async () => { entered(); await held; };
    const sendDocument = service.sendDocument.bind(service);
    service.sendDocument = input => { backendStarted = true; return sendDocument(input).finally(finish); };
  }
  const capability = "C".repeat(43), oldControl = process.env.LLV_VIEWER_CONTROL_URL, oldToken = process.env.LLV_VIEWER_CONTROL_TOKEN;
  process.env.LLV_VIEWER_CONTROL_TOKEN = "D".repeat(43);
  setTelegramBotServiceForTests(service); setCallerConversationResolverForTests(() => "fixture-writer");
  const listener = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => new URL(req.url).pathname === "/api/mcp" ? mcpPost(new NextRequest(req)) : agentPost(new NextRequest(req)) });
  process.env.LLV_VIEWER_CONTROL_URL = listener.url.origin;
  const mcp = createMcpToolService(viewerMcpBindings(undefined, productionViewerControlDependencies(true, scheduler)), new MemoryMcpReceiptStore(), viewerMcpToolPolicy());
  const callBudgets: number[] = [], callTool = mcp.callTool.bind(mcp);
  mcp.callTool = (name, args, context) => { callBudgets.push((context?.deadlineAt ?? cloneMethodsNow) - cloneMethodsNow); return callTool(name, args, context); };
  setMcpHttpDependenciesForTests({ service: async () => mcp, conversationForCapability: value => value === capability ? "fixture-writer" : null });
  const client = new Client({ name: "clone-methods-fixture", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL("/api/mcp", listener.url), { requestInit: { headers: { "x-llv-spawn-capability": capability } } }));
    if (kind === "album") answer = () => ({ body: cloneReceipt(100 + sends.length) });
    const args = { clientRequestId: "mcp-file", chat: "reports", topicId: 12, ...(kind === "document" ? { document: { path: pdf } }
      : kind === "video" ? { document: videoFile(), format: "html", silent: true, replyToMessageId: 17 }
      : { images: (kind === "album" ? [photo, photo] : [photo]).map(path => ({ path, caption: "Fixture" })) }) };
    const call = () => client.callTool({ name, arguments: args }, undefined, { timeout: 480000 });
    const pending = call();
    if (kind === "document") {
      await Promise.race([arrived, pending.then(() => { throw new Error("file call ended before relay admission"); })]);
      tick += 6000;
      for (const [id, timer] of [...timers]) if (timer.due <= tick) { timers.delete(id); timer.fn(); }
      releaseReply();
    }
    const receipt = await pending; await finished;
    expect(receipt.structuredContent).toMatchObject({ ok: true, messageIds: kind === "album" ? [101, 102] : [101], sentBy: { name: "Report clone" } });
    if (kind === "video") {
      const { input, files } = sends[0]!;
      expect(input).toMatchObject({ method: "sendVideo", video: "attach://video",
        caption: "<b>Preview</b>", parse_mode: "HTML", silent: true, message_thread_id: 12, reply_to_message_id: 17 });
      // Relay's SendVideo schema has no supports_streaming and refuses unknown fields.
      expect(input).not.toHaveProperty("supports_streaming");
      expect(input).not.toHaveProperty("document");
      const video = files.get("video")!;
      expect(video.name).toBe("preview.mp4");
      expect(video.type).toBe("video/mp4");
      expect(Buffer.from(await video.arrayBuffer())).toEqual(mp4);
      expect(bot.callsOf("sendDocument")).toHaveLength(0);
      expect(bot.callsOf("sendVideo")).toHaveLength(0);
    }
    expect(callBudgets[0]).toBe(480000);
    expect((await call()).structuredContent).toMatchObject({ ok: true, replayed: true }); expect(sends).toHaveLength(kind === "album" ? 2 : 1);
    service.setChat(String(group.id), "reports", false);
    expect((await client.callTool({ name,
      arguments: { ...args, clientRequestId: "not-allowed" } })).structuredContent).toMatchObject({ ok: false, code: "chat_not_allowed" });
    expect(sends).toHaveLength(kind === "album" ? 2 : 1);
    expect((await client.callTool({ name,
      arguments: { ...args, clientRequestId: "short-caller" }, _meta: { "delegatus/deadlineAt": cloneMethodsNow + 2000 } })).structuredContent).toMatchObject({ ok: false, code: "chat_not_allowed" });
    expect(callBudgets.at(-1)).toBe(2000);
    service.setChat(String(group.id), "reports", true); relay.features = []; advertised = false; now += 60_001;
    updateRelayStore(store => ({ ...store, relays: [relay] }));
    expect((await client.callTool({ name,
      arguments: { ...args, clientRequestId: "feature-absent" } })).structuredContent).toMatchObject({ ok: false, code: "clone_files_unsupported" });
    expect(sends).toHaveLength(kind === "album" ? 2 : 1);
    expect(callBudgets.at(-1)).toBe(30000);
  } finally {
    releaseReply(); if (backendStarted) await finished;
    await client.close(); await listener.stop(true);
    setMcpHttpDependenciesForTests(null); setTelegramBotServiceForTests(null); setCallerConversationResolverForTests(null);
    if (oldControl === undefined) delete process.env.LLV_VIEWER_CONTROL_URL; else process.env.LLV_VIEWER_CONTROL_URL = oldControl;
    if (oldToken === undefined) delete process.env.LLV_VIEWER_CONTROL_TOKEN; else process.env.LLV_VIEWER_CONTROL_TOKEN = oldToken;
    date.mockRestore();
  }
});

test("clone methods encode links in text, documents and individual album captions", async () => {
  const caption = "<tag> [site](https://example.org)";
  const html = '&lt;tag&gt; <a href="https://example.org">site</a>';
  await service.send({ ...common("method-text"), text: caption });
  await service.sendDocument({ ...common("method-document"), document: { path: pdf, caption } });
  await service.sendMedia({ ...common("method-album"), images: [{ path: photo, caption }, { path: photo, caption: "[P](tg://user?id=7)" }] });
  expect(sends.map(({ input }) => [input.method, input.parse_mode, input.caption ?? input.text])).toEqual([
    ["sendMessage", "HTML", html], ["sendDocument", "HTML", html], ["sendPhoto", "HTML", html],
    ["sendPhoto", "HTML", '<a href="tg://user?id=7">P</a>'],
  ]);
});

test("a clone retries only the refused album item with its visible name", async () => {
  answer = () => sends.length === 2 ? { status: 400, body: { error: { code: "format_invalid", key_state: "unused" } } }
    : { body: cloneReceipt(100 + sends.length) };
  const input = { ...common("album-mention-refused"), images: [
    { path: photo, caption: "First" }, { path: photo, caption: "[Second](tg://user?id=7)" },
  ] };
  expect(await service.sendMedia(input)).toMatchObject({ messageIds: [101, 103] });
  expect(sends.map(({ input }) => [input.caption, input.parse_mode])).toEqual([
    ["First", null], ['<a href="tg://user?id=7">Second</a>', "HTML"], ["Second", null],
  ]);
  expect(new Set(sends.map(({ input }) => input.client_key)).size).toBe(3);
  expect(await service.sendMedia(input)).toMatchObject({ messageIds: [101, 103], alreadySent: true });
  expect(sends).toHaveLength(3);
});

/* A pending clone send settles on a same-key retry: the retry sends the same
   body to the clone that started it under the recorded key, Celestia
   deduplicates by that key, and only a receipt leaves pending. */
const receiptAnswer = (id: number, replayed: boolean) => () => ({ body: { ...cloneReceipt(id, replayed), message_ids: [id] } });
const resumeKinds = {
  document: { caller: "document:fixture-writer", request: (key: string) => document(key), botMethod: "sendDocument" },
  photo: { caller: "media:fixture-writer", request: (key: string) => media(key), botMethod: "sendPhoto" },
  text: { caller: "text:fixture-writer", request: (key: string) => service.send({ ...common(key), text: "Fixture resume" }), botMethod: "sendMessage" },
} as const;
async function pendingAfterLostAnswer(kind: keyof typeof resumeKinds, key: string) {
  answer = () => ({ drop: true });
  await expect(resumeKinds[kind].request(key)).rejects.toMatchObject({ code: "send_uncertain" });
  const row = store.sendRow(resumeKinds[kind].caller, key)!;
  expect(row).toMatchObject({ state: "pending", messageIds: [] });
  expect(row.botId).toStartWith("clone:");
  const recorded = row.cloneKeys["0"]!;
  expect(sends.length).toBeGreaterThanOrEqual(1);
  expect(sends.every(send => send.input.client_key === recorded)).toBe(true);
  return { recorded, before: sends.length };
}
test.each([
  ["document", true], ["document", false], ["photo", true], ["text", true],
] as const)("a pending clone %s resumes under its recorded key and settles sent (replayed %p)", async (kind, replayed) => {
  const key = `resume-sent-${kind}-${replayed}`;
  const { recorded, before } = await pendingAfterLostAnswer(kind, key);
  answer = receiptAnswer(150, replayed);
  expect(await resumeKinds[kind].request(key)).toMatchObject({ messageIds: [150], alreadySent: false, sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(before + 1);
  expect(sends.at(-1)!.input.client_key).toBe(recorded);
  expect(store.sendRow(resumeKinds[kind].caller, key)).toMatchObject({ state: "sent", messageIds: [150] });
  expect(publishedRelayReference(relay.api_base, "fixture-clone", "fixture_message_150")).toMatchObject({ messageId: 150 });
  // Settled: the next retry answers the receipt without asking anyone again.
  expect(await resumeKinds[kind].request(key)).toMatchObject({ alreadySent: true, messageIds: [150] });
  expect(sends).toHaveLength(before + 1);
  expect(bot.callsOf(resumeKinds[kind].botMethod)).toHaveLength(0);
});

test("a fresh Viewer process resumes the exact chosen clone after reassignment", async () => {
  const { id, first, second } = await twoClones();
  await service.assignBot(id, second);
  const { recorded, before } = await pendingAfterLostAnswer("document", "resume-restart");
  await service.assignBot(id, first);
  answer = () => sends.length === before + 1 ? receiptAnswer(160, true)() : receiptAnswer(161, false)();
  const home = path.dirname(path.dirname(pdf));
  const script = `import {TelegramBotService,productionTelegramBotDependencies} from './src/lib/telegram/bot/service';
    import {FakeBotTransport} from './src/lib/telegram/bot/fakeTransport';
    import {CloneDirectory} from './src/lib/externalRelay/cloneDirectory';
    import {sendAsClone} from './src/lib/externalRelay/cloneSend';
    const data=JSON.parse(process.env.CLONE_FIXTURE_RESUME);
    const directory=new CloneDirectory({file:data.file,relays:()=>[data.relay],now:()=>data.now,origin:data.origin});
    const port={route:(c,o)=>directory.route(c,o),peek:c=>directory.peek(c),groupRoutes:c=>directory.groupRoutes(c),valid:(r,c)=>directory.valid(r,c),
      supportsPublicationKind:r=>directory.supportsPublicationKind(r),refreshAuthority:()=>directory.refreshAuthoritySnapshot(),
      privateRefusal:()=>directory.privateRefusal(),discoverChats:()=>directory.discoverChats(),invalidate:(r,k)=>directory.invalidate(r,k),
      send:(r,i,o)=>sendAsClone(r.relay,r.targetId,i,{...o,deadline:Date.now()+10000})};
    const bot=new FakeBotTransport();
    const service=new TelegramBotService({...productionTelegramBotDependencies(),clones:port,transportFor:()=>bot,
      now:()=>new Date(data.now),documentEnvironment:()=>data.environment});
    try {
      const result=await service.sendDocument(data.send);
      const test=await service.testPost("reports","After restart");
      console.log(JSON.stringify({result,calls:bot.calls.length,assignment:test.status.chats.find(c=>c.alias==="reports").assignedBot}));
    }
    catch(error) {console.log(JSON.stringify({code:error.code,calls:bot.calls.length}));}
    finally {await service.stopPublications();service['store']().close();}`;
  const child = ownFixtureChild(Bun.spawn([process.execPath, "-e", script], { env: { ...process.env, CLONE_FIXTURE_RESUME: JSON.stringify({
    file: path.join(process.env.LLV_STATE_DIR!, "clones.json"), relay, now, origin: server.origin,
    environment: { home, stateDir: process.env.LLV_STATE_DIR }, send: { ...common("resume-restart"), document: { path: pdf, caption: "Fixture PDF" } },
  }) }, stdout: "pipe", stderr: "pipe" }));
  const [output, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  // Journal lines (a slow state lock, the clone-send outcome) are diagnostics, not errors.
  const unexpected = error.split("\n").filter(line => line.trim() && !/^\[(blocking-wait|relay [a-z-]+)\] /.test(line));
  expect({ exit, unexpected }).toEqual({ exit: 0, unexpected: [] });
  expect(JSON.parse(output.trim().split("\n").at(-1)!)).toMatchObject({ result: { messageIds: [160], alreadySent: false }, calls: 0, assignment: first });
  expect(sends).toHaveLength(before + 2);
  expect(sends.at(-2)!.input.client_key).toBe(recorded);
  expect(relayRequests.filter(url => url?.endsWith("/send")).slice(-2)).toEqual([
    "/api/relay/v1/targets/second/send", "/api/relay/v1/targets/fixture-clone/send",
  ]);
  expect(store.sendRow("document:fixture-writer", "resume-restart")).toMatchObject({ state: "sent", messageIds: [160] });
});

test.each([
  ["Celestia marks the key uncertain", () => ({ status: 409, body: { error: { code: "send_uncertain", key_state: "uncertain" } } }), "24 hours"],
  ["Celestia holds the key for other content", () => ({ status: 409, body: { error: { code: "idempotency_conflict", key_state: "taken" } } }), "different content"],
  ["Celestia still has it in flight", () => ({ status: 409, body: { error: { code: "send_in_progress", key_state: "pending", retry_after_s: 1 } } }), "in flight"],
  ["Celestia refuses the retry with an unused key", () => ({ status: 400, body: { error: { code: "bad_request", key_state: "unused" } } }), "does not show whether"],
  ["Celestia answers nothing again", () => ({ drop: true }), "same clientRequestId"],
] as const)("a resumed document stays pending with its reason when %s", async (_label, relayAnswer, reason) => {
  const { recorded, before } = await pendingAfterLostAnswer("document", "resume-uncertain");
  answer = relayAnswer;
  const refused = await document("resume-uncertain").then(() => null, (error: TelegramBotError) => error);
  expect(refused).toMatchObject({ code: "send_uncertain" });
  expect(refused!.message).toContain(reason);
  expect(sends.length).toBeGreaterThan(before);
  expect(sends.every(send => send.input.client_key === recorded)).toBe(true);
  expect(store.sendRow("document:fixture-writer", "resume-uncertain")).toMatchObject({ state: "pending", messageIds: [], cloneKeys: { 0: recorded } });
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
  // A later receipt under the same key still settles it.
  answer = receiptAnswer(170, true);
  expect(await document("resume-uncertain")).toMatchObject({ messageIds: [170] });
});

test("a resumed group document refused by a front end's 413 settles through the direct bot under no new key", async () => {
  const { recorded, before } = await pendingAfterLostAnswer("document", "resume-413");
  answer = () => ({ status: 413, raw: Buffer.from("<html>413 Request Entity Too Large</html>") });
  expect(await document("resume-413")).toMatchObject({ messageIds: [201], alreadySent: false });
  expect(sends).toHaveLength(before + 1);
  expect(sends.every(send => send.input.client_key === recorded)).toBe(true);
  expect(bot.callsOf("sendDocument")).toHaveLength(1);
  expect(store.sendRow("document:fixture-writer", "resume-413")).toMatchObject({ state: "sent", messageIds: [201] });
});

test("a rate-limited resume keeps the claim and names the wait for the same key", async () => {
  await pendingAfterLostAnswer("document", "resume-limited");
  answer = () => ({ status: 429, body: { error: { code: "rate_limited", key_state: "unused", retry_after_s: 9 } } });
  await expect(document("resume-limited")).rejects.toMatchObject({ code: "send_uncertain", extra: { retryAfterSeconds: 9 } });
  expect(store.sendRow("document:fixture-writer", "resume-limited")).toMatchObject({ state: "pending" });
});

test.each([
  ["the pairing is paused", () => { relay.paused = true; }],
  ["the pairing was renewed under another credential", () => { relay.credential = "renewed-fixture-credential-0000000000"; }],
] as const)("a resume asks nobody when %s, and the claim stays pending", async (_label, change) => {
  await pendingAfterLostAnswer("document", "resume-route");
  const before = sends.length;
  change();
  await expect(document("resume-route")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(before);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
  expect(store.sendRow("document:fixture-writer", "resume-route")).toMatchObject({ state: "pending", messageIds: [] });
});

test("a resume whose file is gone keeps the claim pending and asks nobody", async () => {
  await pendingAfterLostAnswer("document", "resume-file");
  const before = sends.length;
  fs.renameSync(pdf, `${pdf}.away`);
  try {
    await expect(document("resume-file")).rejects.toMatchObject({ code: "send_uncertain" });
  } finally { fs.renameSync(`${pdf}.away`, pdf); }
  expect(sends).toHaveLength(before);
  expect(store.sendRow("document:fixture-writer", "resume-file")).toMatchObject({ state: "pending", messageIds: [] });
  answer = receiptAnswer(180, true);
  expect(await document("resume-file")).toMatchObject({ messageIds: [180] });
});

test("a same-key call while the first upload still runs answers at once and uploads nothing", async () => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  beforeReply = () => held;
  const first = document("in-flight");
  for (let wait = 0; sends.length === 0 && wait < 1000; wait++) await Bun.sleep(5);
  await expect(document("in-flight")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(1);
  release();
  expect(await first).toMatchObject({ messageIds: [101], alreadySent: false });
  expect(await document("in-flight")).toMatchObject({ messageIds: [101], alreadySent: true });
  expect(sends).toHaveLength(1);
});

/* The reported send: a 7.7 MB private MP4 answered in 280 ms with HTTP 413 by
   what stands in front of Celestia, without Celestia's key_state. */
function largeVideoFile(bytes = 7_690_000) {
  const file = path.join(path.dirname(pdf), "large.mp4");
  fs.writeFileSync(file, Buffer.concat([mp4, Buffer.alloc(bytes - mp4.length, 7)]));
  return { path: file };
}
test("a front end's 413 on a large private MP4 proves the clone key unused and the direct bot sends it once", async () => {
  advertiseVideo();
  store.recordLookedUpChat({ id: 700000115, type: "private" }, "member", new Date(now));
  service.setChat("700000115", "large-video", true);
  bot.handlers.sendVideo = () => ok({ message_id: 301, date: Math.floor(now / 1000) });
  const video = largeVideoFile();
  const send = () => service.sendDocument({ ...common("large-video"), chat: "large-video", topicId: undefined, replyToMessageId: undefined, document: video });
  answer = () => ({ status: 413, raw: Buffer.from("<html><center><h1>413 Request Entity Too Large</h1></center></html>") });
  expect(await send()).toMatchObject({ messageIds: [301], alreadySent: false });
  expect(sends).toHaveLength(1);
  expect(sends[0]!.files.get("video")!.size).toBe(7_690_000);
  expect(sends[0]!.input).toMatchObject({ method: "sendVideo", video: "attach://video" });
  expect(sends[0]!.input).not.toHaveProperty("supports_streaming");
  expect(bot.callsOf("sendVideo")).toHaveLength(1);
  expect(bot.callsOf("sendVideo")[0]!.params).toMatchObject({ supports_streaming: true });
  expect(store.sendRow("document:fixture-writer", "large-video")).toMatchObject({ state: "sent", messageIds: [301] });
  // The same key replays the settled send without a second post on either route.
  expect(await send()).toMatchObject({ messageIds: [301], alreadySent: true });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendVideo")).toHaveLength(1);
});
test("a front end's 413 on a private PDF goes once to the direct bot's sendDocument", async () => {
  store.recordLookedUpChat({ id: 700000117, type: "private" }, "member", new Date(now));
  service.setChat("700000117", "large-pdf", true);
  answer = () => ({ status: 413, raw: Buffer.from("<html>413 Request Entity Too Large</html>") });
  const send = () => service.sendDocument({ ...common("large-pdf"), chat: "large-pdf", topicId: undefined, replyToMessageId: undefined, document: { path: pdf } });
  expect(await send()).toMatchObject({ messageIds: [201], alreadySent: false });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendDocument")).toHaveLength(1);
  expect(store.sendRow("document:fixture-writer", "large-pdf")).toMatchObject({ state: "sent", messageIds: [201] });
  expect(await send()).toMatchObject({ messageIds: [201], alreadySent: true });
  expect(sends).toHaveLength(1);
  expect(bot.callsOf("sendDocument")).toHaveLength(1);
});

/* A port-0 front end in place of the proxy before Celestia: it reads the
   request head and part of the body, answers 413 and closes the connection
   while the client is still uploading. */
async function midBodyFront() {
  const seen: Array<{ head: string; bodyBytes: number; body: string }> = [], sockets = new Set<net.Socket>();
  const front = net.createServer(socket => {
    sockets.add(socket);
    let buffered = Buffer.alloc(0), done = false;
    socket.on("error", () => {});
    socket.on("data", chunk => {
      if (done) return;
      buffered = Buffer.concat([buffered, typeof chunk === "string" ? Buffer.from(chunk, "latin1") : chunk]);
      const head = buffered.indexOf("\r\n\r\n");
      if (head < 0 || buffered.length - head - 4 < 65536) return;
      done = true;
      seen.push({ head: buffered.subarray(0, head).toString("latin1"), bodyBytes: buffered.length - head - 4, body: buffered.subarray(head + 4).toString("latin1") });
      const html = "<html><center><h1>413 Request Entity Too Large</h1></center></html>";
      socket.end(`HTTP/1.1 413 Request Entity Too Large\r\nContent-Type: text/html\r\nContent-Length: ${html.length}\r\nConnection: close\r\n\r\n${html}`,
        () => socket.destroy());
    });
  });
  await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(front.address() as net.AddressInfo).port}`;
  port.send = (r, input, options) => sendAsClone({ ...r.relay, api_base: `${origin}/api/relay/v1` }, r.targetId, input,
    { ...options, now: () => now, deadline: now + 500, sleep: async ms => { now += ms; } });
  return { seen, close: async () => {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>(resolve => front.close(() => resolve()));
  } };
}
test.each(["private", "group"] as const)("a %s MP4 refused with 413 mid-body by a closing front end goes once to the direct bot", async kind => {
  advertiseVideo();
  const front = await midBodyFront();
  try {
    bot.handlers.sendVideo = () => ok({ message_id: 302, date: Math.floor(now / 1000) });
    let chat = "reports";
    if (kind === "private") {
      store.recordLookedUpChat({ id: 700000118, type: "private" }, "member", new Date(now));
      service.setChat("700000118", "mid-body", true);
      chat = "mid-body";
    }
    const send = () => service.sendDocument({ ...common(`mid-body-${kind}`), chat, ...(kind === "private" ? { topicId: undefined, replyToMessageId: undefined } : {}),
      document: largeVideoFile() });
    expect(await send()).toMatchObject({ messageIds: [302], alreadySent: false });
    // One upload reached the front end and was cut short; Celestia saw none.
    expect(front.seen).toHaveLength(1);
    expect(front.seen[0]!.head).toMatch(/^POST \/api\/relay\/v1\/targets\/fixture-clone\/send HTTP\/1\.1/);
    expect(front.seen[0]!.bodyBytes).toBeLessThan(7_690_000);
    expect(sends).toHaveLength(0);
    expect(bot.callsOf("sendVideo")).toHaveLength(1);
    expect(bot.callsOf("sendVideo")[0]!.params).toMatchObject({ supports_streaming: true });
    expect(store.sendRow("document:fixture-writer", `mid-body-${kind}`)).toMatchObject({ state: "sent", messageIds: [302] });
    expect(await send()).toMatchObject({ messageIds: [302], alreadySent: true });
    expect(front.seen).toHaveLength(1);
    expect(bot.callsOf("sendVideo")).toHaveLength(1);
  } finally { await front.close(); }
});

/* The rows left by the reported sends: pending, sender a clone, no plan, no
   attempts, clone_dispatch_started 0 and one recorded key. A same-key retry
   asks again under that key; the front end's 413 proves it unsent, and the
   direct bot posts the MP4 once. */
test.each(["after the whole body", "mid-body and closes"] as const)("a pending MP4 row shaped like the reported ones resumes under its recorded key, meets a 413 %s and goes to the direct bot", async shape => {
  advertiseVideo();
  store.recordLookedUpChat({ id: 700000119, type: "private" }, "member", new Date(now));
  service.setChat("700000119", "reported-video", true);
  bot.handlers.sendVideo = () => ok({ message_id: 303, date: Math.floor(now / 1000) });
  const video = largeVideoFile();
  const send = () => service.sendDocument({ ...common("reported-video-1"), chat: "reported-video", topicId: undefined, replyToMessageId: undefined, document: video });
  answer = () => ({ drop: true });
  await expect(send()).rejects.toMatchObject({ code: "send_uncertain" });
  const row = await outboundState(store.filename, false, db => db.query<{ state: string; chat_id: string; message_ids: string; parts: number; error_code: string | null;
    bot_id: string | null; clone_sender_id: string | null; resume_plan: string | null; attempts: string; clone_dispatch_started: number; clone_keys: string }, [string, string]>(
    "SELECT state, chat_id, message_ids, parts, error_code, bot_id, clone_sender_id, resume_plan, attempts, clone_dispatch_started, clone_keys FROM sends WHERE caller_key=? AND client_request_id=?")
    .get("document:fixture-writer", "reported-video-1"));
  expect(row).toMatchObject({ state: "pending", chat_id: "700000119", message_ids: "[]", parts: 0, error_code: null, resume_plan: null, attempts: "[]", clone_dispatch_started: 0 });
  expect(row!.bot_id).toStartWith("clone:");
  expect(row!.clone_sender_id).toStartWith("clone:");
  const keys = JSON.parse(row!.clone_keys) as Record<string, string>;
  expect(Object.keys(keys)).toEqual(["0"]);
  const before = sends.length;
  expect(before).toBeGreaterThanOrEqual(1);
  const front = shape === "mid-body and closes" ? await midBodyFront() : null;
  try {
    if (!front) answer = () => ({ status: 413, raw: Buffer.from("<html><center><h1>413 Request Entity Too Large</h1></center></html>") });
    expect(await send()).toMatchObject({ messageIds: [303], alreadySent: false });
    if (front) {
      expect(sends).toHaveLength(before);
      expect(front.seen).toHaveLength(1);
      expect(front.seen[0]!.body).toContain(keys["0"]!);
    } else {
      expect(sends).toHaveLength(before + 1);
      expect(sends.at(-1)!.input.client_key).toBe(keys["0"]);
    }
    expect(bot.callsOf("sendVideo")).toHaveLength(1);
    expect(bot.callsOf("sendVideo")[0]!.params).toMatchObject({ supports_streaming: true });
    expect(store.sendRow("document:fixture-writer", "reported-video-1")).toMatchObject({ state: "sent", messageIds: [303] });
    expect(await send()).toMatchObject({ messageIds: [303], alreadySent: true });
    expect(bot.callsOf("sendVideo")).toHaveLength(1);
  } finally { await front?.close(); }
});

test("a file over the direct bot's 50 MB upload limit is refused before any send", async () => {
  const oversized = new File([new Uint8Array(BOT_API_UPLOAD_MAX_BYTES + 1)], "large.mp4", { type: "video/mp4" });
  expect(directUploadRefusal({ chat_id: 1, video: oversized })).toMatchObject({ code: "document_too_large" });
  expect(directUploadRefusal({ chat_id: 1, document: oversized })!.message).toContain("at most 50 MB");
  expect(directUploadRefusal({ chat_id: 1, video: new File([new Uint8Array(1024)], "small.mp4", { type: "video/mp4" }) })).toBeNull();
  // Through the tool, a 51 MB MP4 stops at the file check: no Relay upload and no Bot API call.
  advertiseVideo();
  store.recordLookedUpChat({ id: 700000120, type: "private" }, "member", new Date(now));
  service.setChat("700000120", "oversized-video", true);
  bot.handlers.sendVideo = () => ok({ message_id: 304, date: Math.floor(now / 1000) });
  await expect(service.sendDocument({ ...common("oversized-video"), chat: "oversized-video", topicId: undefined, replyToMessageId: undefined,
    document: largeVideoFile(51 * 1024 * 1024) })).rejects.toMatchObject({ code: "document_too_large" });
  expect(sends).toHaveLength(0);
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test("a 413 after a lost answer in the same call stays uncertain and resumes under the same key", async () => {
  answer = () => sends.length === 1 ? { drop: true } : { status: 413, raw: Buffer.from("<html>413</html>") };
  await expect(document("lost-then-413")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(store.sendRow("document:fixture-writer", "lost-then-413")).toMatchObject({ state: "pending" });
  answer = receiptAnswer(195, true);
  expect(await document("lost-then-413")).toMatchObject({ messageIds: [195] });
  expect(new Set(sends.map(send => send.input.client_key)).size).toBe(1);
});

test("a clone sendVideo leaves supports_streaming off the Relay wire while the direct bot keeps it", async () => {
  advertiseVideo();
  const sent = await service.sendDocument({ ...common("group-video"), document: videoFile() });
  expect(sent).toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(1);
  expect(sends[0]!.input).toMatchObject({ method: "sendVideo", video: "attach://video" });
  expect(sends[0]!.input).not.toHaveProperty("supports_streaming");
  expect(bot.callsOf("sendVideo")).toHaveLength(0);
  // The direct Bot API route documents the hint and still receives it.
  const direct = privateVideoChat("700000116");
  answer = () => ({ status: 403, body: { error: { code: "chat_not_allowed", key_state: "unused" } } });
  expect(await direct("private-video-direct")).toMatchObject({ messageIds: [301] });
  expect(sends.at(-1)!.input).not.toHaveProperty("supports_streaming");
  expect(bot.callsOf("sendVideo")[0]!.params).toMatchObject({ supports_streaming: true });
});
