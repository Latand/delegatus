import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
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
import { externalRelayFile, updateRelayStore, writeRelayFile } from "@/lib/externalRelay/store";
import { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } from "./service";
import { FakeBotTransport, fakeBotToken, ok } from "./fakeTransport";
import { officeParts, officeZip } from "./officeDocuments.fixture";
import { outboundState, scopedOutbound } from "./outbound";
import { DOCUMENT_MAX_BYTES } from "./contracts";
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
let confirmationSequence: number;
let advertised: boolean, limitsPresent: boolean;
let targetCatalog: ReturnType<typeof cloneTargets>;
let beforeReply: (() => Promise<void>) | null;
let onUploadDisconnect: (() => void) | null;
beforeEach(async () => {
  now = cloneMethodsNow; sends = []; limits = cloneMethodLimits(); rights = cloneMethodRights(); descriptors = 0; rightsReads = 0;
  relayRequests = []; confirmationSequence = 0;
  beforeReply = null;
  onUploadDisconnect = null;
  advertised = true;
  limitsPresent = true;
  targetCatalog = cloneTargets();
  const home = path.join(root, String(++sequence), "home"), state = path.join(root, String(sequence), "state"); process.env.LLV_STATE_DIR = state;
  answer = () => ({ body: { ...cloneReceipt(100 + sends.length), message_ids: [100 + sends.length] } });
  server = await startTestRelay(async (req, body) => {
    relayRequests.push(req.url);
    req.socket.once("close", () => onUploadDisconnect?.());
    if (req.url === "/.well-known/delegatus-relay.json") {
      descriptors++; const descriptor = cloneMethodDescriptor(server.origin, limits);
      return { body: { ...descriptor, features: advertised ? ["clone_send_methods"] : [], limits: limitsPresent ? descriptor.limits : relay.limits } };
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
    refreshAuthority: () => directory.refreshAuthoritySnapshot(),
    confirmationSender: chat => directory.confirmationSender(chat),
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
    fileConfirmationId: () => `clone-methods-confirmation-${++confirmationSequence}`,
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
test("a clone-only Office send retains the multipart size refusal after local fallback fails", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  limits.files.document.mime_types.push(officeFormats[0][1]);
  limits.max_body_bytes = 1;
  const sendClone = spyOn(port, "send");
  await expect(service.sendDocument({ ...common("oversize-envelope"), document: officeFile("xlsx") })).rejects.toMatchObject({
    code: "document_too_large",
    message: "The multipart upload exceeds the clone relay's request size limit.",
    extra: { refusals: [expect.objectContaining({ code: "document_too_large", source: "send" })] },
  });
  expect(store.sendRow("document:fixture-writer", "oversize-envelope")).toMatchObject({ state: "failed", errorCode: "document_too_large", messageIds: [] });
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
test("document pixel-limit refusal names the attachment and dimension check", async () => {
  bot.handlers.getChatMember = () => ok({ status: "kicked" });
  const [extension, mime] = officeFormats[0]; limits.files.document.mime_types.push(mime);
  limits.files.document.max_pixels = 20_000_000;
  await expect(service.sendDocument({ ...common("document-pixel-limit"), document: officeFile(extension) })).rejects.toMatchObject({
    code: "photo_invalid", message: expect.stringContaining("The document attachment exceeds the clone relay's pixel limit or its dimensions could not be read."),
  });
  expect(sends).toEqual([]); expect(bot.callsOf("sendDocument")).toHaveLength(0);
});
test.each(["approve", "revoke", "replace", "refresh"] as const)("pairing-only file confirmation handles %s", async mode => {
  fs.rmSync(telegramBotTokenPath());
  if (mode === "refresh") await document("warm-file-capabilities");
  const before = sends.length;
  const filename = path.join(path.dirname(path.dirname(pdf)), "outside.pdf"); fs.copyFileSync(pdf, filename);
  let id = "";
  try { await service.sendDocument({ ...common("pairing-confirmation"), document: { path: filename } }); }
  catch (error) { id = (error as { extra: { confirmation: { id: string } } }).extra.confirmation.id; }
  expect(id).not.toBe(""); expect(sends).toHaveLength(before);
  const confirmation = service.fileConfirmation(id);
  if (mode === "revoke") relay.paused = true;
  if (mode === "replace") relay = { ...relay, id: "replacement-fixture", pairedAt: new Date(now).toISOString() };
  if (mode === "refresh") {
    now += 61_000;
    rights = cloneMethodRights({ read_at: new Date(now).toISOString() });
  }
  const decision = service.decideFileConfirmation(id, confirmation.digest, true, () => {});
  if (mode === "approve" || mode === "refresh") {
    expect(await decision).toMatchObject({ sentBy: { name: "Report clone" } });
    expect(sends).toHaveLength(before + 1);
    if (mode === "refresh") { expect(descriptors).toBe(2); expect(rightsReads).toBe(2); }
  } else {
    await expect(decision).rejects.toMatchObject({ code: "confirmation_invalid" });
    expect(service.fileConfirmation(id).state).toBe("failed");
    expect(sends).toHaveLength(before);
    expect(bot.callsOf("sendDocument")).toHaveLength(0);
  }
});
test("pairing replacement just before HTTP requires a fresh confirmation even with the same clone ID", async () => {
  fs.rmSync(telegramBotTokenPath());
  const filename = path.join(path.dirname(path.dirname(pdf)), "outside.pdf"); fs.copyFileSync(pdf, filename);
  const input = { ...common("confirm-pairing-change"), document: { path: filename } };
  async function requestConfirmation() {
    const id = `clone-methods-confirmation-${confirmationSequence + 1}`;
    await expect(service.sendDocument(input)).rejects.toMatchObject({ code: "document_outside_roots", extra: { confirmation: { id } } });
    return service.fileConfirmation(id);
  }
  const original = await requestConfirmation();
  const send = port.send;
  port.send = (route, params, options) => {
    const beforeSend = options.beforeSend;
    return send(route, params, { ...options, beforeSend: async () => {
      expect(route.relay).toEqual(relay);
      relay = { ...relay, credential: `${relay.credential} replacement` };
      await beforeSend?.();
    } });
  };
  await expect(service.decideFileConfirmation(original.id, original.digest, true, () => {}))
    .rejects.toMatchObject({ code: "confirmation_invalid" });
  expect(service.fileConfirmation(original.id).state).toBe("failed");
  expect(store.sendRow("confirmed-document:fixture-writer", `file-confirmation:${original.id}`))
    .toMatchObject({ state: "failed", errorCode: "confirmation_invalid", messageIds: [] });
  expect(sends).toEqual([]);
  expect(bot.callsOf("sendDocument")).toHaveLength(0);

  port.send = send;
  const fresh = await requestConfirmation();
  expect(fresh.digest).not.toBe(original.digest);
  expect(await service.decideFileConfirmation(fresh.id, fresh.digest, true, () => {}))
    .toMatchObject({ messageIds: [101], sentBy: { name: "Report clone" } });
  expect(sends).toHaveLength(1);
});
test("a cold directory with multiple possible clone senders requires coverage before confirmation", async () => {
  fs.rmSync(telegramBotTokenPath());
  relay.targets.push({ ...relay.targets[0]!, id: "another-clone" });
  const filename = path.join(path.dirname(path.dirname(pdf)), "outside.pdf"); fs.copyFileSync(pdf, filename);
  const input = { ...common("confirm-after-coverage"), document: { path: filename } };
  await expect(service.sendDocument(input)).rejects.toMatchObject({
    code: "document_outside_roots", message: expect.stringContaining("Refresh the chat's sender"),
  });
  await directory.idle();
  expect(relayRequests).toEqual([]);
  expect(confirmationSequence).toBe(0);

  await service.discoverCloneChats();
  const id = "clone-methods-confirmation-1";
  await expect(service.sendDocument(input)).rejects.toMatchObject({ code: "document_outside_roots", extra: { confirmation: { id } } });
  const confirmation = service.fileConfirmation(id);
  expect(await service.decideFileConfirmation(id, confirmation.digest, true, () => {}))
    .toMatchObject({ sentBy: { name: "Report clone" }, messageIds: [101] });
  expect(sends).toHaveLength(1);
});
test.each([false, true])("cold private file approval follows active install coverage, active=%s", async active => {
  const owner = relay.owner.id;
  store.recordLookedUpChat({ id: Number(owner), type: "private" }, null, new Date(now));
  service.setChat(owner, "owner-inbox", true);
  const install = targetCatalog.targets[0]!;
  install.active = active;
  const serviceClone = { ...install, target_id: "service-clone", name: "Service clone", active: true, chats: [] };
  const binding = relay.targets[0]!;
  relay.targets.unshift({ ...binding, id: serviceClone.target_id, answered_by: "service" });
  targetCatalog.targets.unshift(serviceClone);
  if (active) {
    relay.targets.splice(1, 0, { ...binding, id: "second-clone" });
    targetCatalog.targets.splice(1, 0, { ...install, target_id: "second-clone", name: "Second clone", chats: [] });
  }
  const outside = path.join(path.dirname(path.dirname(pdf)), "outside.pdf"); fs.copyFileSync(pdf, outside);
  const input = { ...common("private-confirmation"), chat: "owner-inbox", topicId: undefined, document: { path: outside } };
  const confirmationId = "clone-methods-confirmation-1";
  await expect(service.sendDocument(input)).rejects.toMatchObject({ code: "document_outside_roots",
    ...(active ? { extra: { confirmation: { id: confirmationId } } } : { message: expect.stringContaining("Refresh the chat's sender") }),
  });
  expect(relayRequests).toContain("/api/relay/v1/targets?include=chats");
  expect(sends).toHaveLength(0);
  if (active) {
    expect(await directory.route(owner)).toMatchObject({ targetId: install.target_id });
    const confirmation = service.fileConfirmation(confirmationId);
    expect(await service.decideFileConfirmation(confirmationId, confirmation.digest, true, () => {}))
      .toMatchObject({ sentBy: { name: "Report clone" }, messageIds: [101] });
    expect(relayRequests.filter(url => url?.endsWith("/send"))).toEqual([`/api/relay/v1/targets/${install.target_id}/send`]);
    expect(sends).toHaveLength(1);
  } else {
    expect(await directory.route(owner)).toBeNull();
    expect(confirmationSequence).toBe(0);
    expect(relayRequests.filter(url => url?.endsWith("/send"))).toEqual([]);
  }
  expect(bot.callsOf("sendDocument")).toHaveLength(0);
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
  expect(sends).toHaveLength(2);
  expect(await scopedOutbound(store.filename, "clone:paired-clone-fixture:fixture-clone", String(group.id), 12, Math.floor(now / 1000)))
    .toMatchObject([{ messageId: 101, text: "Fixture photo" }]);
  expect(bot.callsOf("sendPhoto")).toHaveLength(0);
});
test.each(["photo", "document"] as const)("an uncertain %s replay keeps its original client key", async kind => {
  answer = () => ({ status: 503, body: { error: { code: "telegram_unavailable" } } });
  const request = () => kind === "photo" ? media("uncertain-file") : document("uncertain-file");
  await expect(request()).rejects.toMatchObject({ code: "send_uncertain" });
  const attemptedKeys = sends.map(send => send.input.client_key);
  const beforeReplay = sends.length;
  let retained: { message?: string; code?: string } = {};
  try { await request(); } catch (error) { retained = error as typeof retained; }
  expect(retained.code).toBe("send_uncertain");
  expect(retained.message).toContain("keep the same clientRequestId");
  expect(retained.message).not.toContain("use a new clientRequestId");
  expect(sends).toHaveLength(beforeReplay);
  expect(new Set(attemptedKeys).size).toBe(1);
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
    await expect(document()).rejects.toMatchObject({ code: "send_uncertain" });
    expect(store.sendRow("document:fixture-writer", "pdf")?.state).toBe("pending");
    expect(bot.callsOf("sendDocument")).toHaveLength(0);
    expect(await restartDocument("pdf")).toMatchObject({ code: "send_uncertain", calls: [] });
  }
  expect(sends).toHaveLength(1);
});
test("each text part persists its own key before HTTP", async () => {
  await service.send({ ...common("parts"), text: "x".repeat(5000) });
  expect(sends).toHaveLength(2);
  const row = await outboundState(store.filename, false, db => db.query<{ clone_keys: string }, []>("SELECT clone_keys FROM sends WHERE client_request_id='parts'").get());
  expect(JSON.parse(row!.clone_keys)).toEqual({ 0: sends[0]!.input.client_key, 1: sends[1]!.input.client_key });
  expect(sends[0]!.input.client_key).not.toBe(sends[1]!.input.client_key);
});
test.each(["roots", "detector"] as const)("%s confirmation gates stay before clone transport", async mode => {
  const filename = path.join(path.dirname(path.dirname(pdf)), mode === "roots" ? "outside.md" : "handoff/secret.md");
  fs.writeFileSync(filename, mode === "roots" ? "Fixture outside roots" : ["-----BEGIN ", "PRIVATE KEY-----"].join(""));
  const input = { ...common("confirmation"), document: { path: filename } };
  let id = "";
  try { await service.sendDocument(input); throw new Error("confirmation was bypassed"); }
  catch (error) {
    const refusal = error as { code: string; extra?: { confirmation?: { id: string } } };
    expect(refusal.code).toBe(mode === "roots" ? "document_outside_roots" : "document_secret");
    id = refusal.extra!.confirmation!.id;
  }
  expect(sends).toEqual([]); expect(bot.callsOf("sendDocument")).toHaveLength(0);
  const confirmation = service.fileConfirmation(id);
  expect(await service.decideFileConfirmation(id, confirmation.digest, true, () => {})).toMatchObject({ messageIds: [101] });
  expect(service.fileConfirmation(id).state).toBe("sent");
  expect(sends).toHaveLength(1); expect(sends[0]!.input.method).toBe("sendDocument");
});
test("owner revocation before clone dispatch leaves the exact document gated", async () => {
  const filename = path.join(path.dirname(pdf), "review.md");
  fs.writeFileSync(filename, ["-----BEGIN ", "PRIVATE KEY-----"].join(""));
  const input = { ...common("clone-review"), document: { path: filename } };
  await expect(service.sendDocument(input)).rejects.toMatchObject({ code: "document_secret" });
  const pending = service.fileConfirmation("clone-methods-confirmation-1");
  let authorized = true;
  const send = port.send;
  port.send = (route, payload, options) => {
    authorized = false;
    return send(route, payload, options);
  };
  await expect(service.decideFileConfirmation(pending.id, pending.digest, true, () => {
    if (!authorized) throw new TelegramBotError("forbidden", "Owner session revoked");
  })).rejects.toMatchObject({ code: "forbidden" });
  expect(authorized).toBe(false);
  await expect(service.sendDocument({ ...input, clientRequestId: "clone-retry" })).rejects.toMatchObject({
    code: "document_secret", extra: { confirmation: { id: "clone-methods-confirmation-2" } },
  });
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
    else { await expect(pending).rejects.toMatchObject({ code: "send_uncertain" }); await expect(send()).rejects.toMatchObject({ code: "send_uncertain" }); }
    expect(sends).toHaveLength(1); expect(bot.callsOf(mode === "text-default" ? "sendMessage" : "sendDocument")).toHaveLength(0);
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
  await expect(document("child-cancel-upload")).rejects.toMatchObject({ code: "send_uncertain" });
  expect(store.sendRow("document:fixture-writer", "child-cancel-upload")?.state).toBe("pending");
  expect(sends).toHaveLength(1); expect(bot.callsOf("sendDocument")).toHaveLength(0);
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
  await expect(media("bad-receipt", true)).rejects.toMatchObject({ code: "send_uncertain" });
  expect(sends).toHaveLength(1); expect(bot.callsOf("sendMediaGroup")).toHaveLength(0);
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
test.each(["document", "media", "album"] as const)("SDK MCP %s reaches real service, transport and port-0 relay", async kind => {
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
      : { images: (kind === "album" ? [photo, photo] : [photo]).map(path => ({ path, caption: "Fixture" })) }) };
    const call = () => client.callTool({ name: kind === "document" ? "telegram_bot_send_document" : "telegram_bot_send_media", arguments: args }, undefined, { timeout: 480000 });
    const pending = call();
    if (kind === "document") {
      await Promise.race([arrived, pending.then(() => { throw new Error("file call ended before relay admission"); })]);
      tick += 6000;
      for (const [id, timer] of [...timers]) if (timer.due <= tick) { timers.delete(id); timer.fn(); }
      releaseReply();
    }
    const receipt = await pending; await finished;
    expect(receipt.structuredContent).toMatchObject({ ok: true, messageIds: kind === "album" ? [101, 102] : [101], sentBy: { name: "Report clone" } });
    expect(callBudgets[0]).toBe(480000);
    expect((await call()).structuredContent).toMatchObject({ ok: true, replayed: true }); expect(sends).toHaveLength(kind === "album" ? 2 : 1);
    service.setChat(String(group.id), "reports", false);
    expect((await client.callTool({ name: kind === "document" ? "telegram_bot_send_document" : "telegram_bot_send_media",
      arguments: { ...args, clientRequestId: "not-allowed" } })).structuredContent).toMatchObject({ ok: false, code: "chat_not_allowed" });
    expect(sends).toHaveLength(kind === "album" ? 2 : 1);
    expect((await client.callTool({ name: kind === "document" ? "telegram_bot_send_document" : "telegram_bot_send_media",
      arguments: { ...args, clientRequestId: "short-caller" }, _meta: { "delegatus/deadlineAt": cloneMethodsNow + 2000 } })).structuredContent).toMatchObject({ ok: false, code: "chat_not_allowed" });
    expect(callBudgets.at(-1)).toBe(2000);
    service.setChat(String(group.id), "reports", true); relay.features = []; advertised = false; now += 60_001;
    updateRelayStore(store => ({ ...store, relays: [relay] }));
    expect((await client.callTool({ name: kind === "document" ? "telegram_bot_send_document" : "telegram_bot_send_media",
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
