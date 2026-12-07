import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NextRequest } from "next/server";
import { commentHidingArchive, hiddenSeparators, officeParts, officeWordRun, officeZip } from "@/lib/telegram/bot/officeDocuments.fixture";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "telegram-office-"));
const original = { ...process.env };
process.env.LLV_STATE_DIR = path.join(root, "state");
const home = path.join(root, "home"), handoff = path.join(home, "handoff");
const { TelegramBotService, productionTelegramBotDependencies, setTelegramBotServiceForTests } = await import("@/lib/telegram/bot/service");
const { FakeBotTransport, fakeBotToken, ok } = await import("@/lib/telegram/bot/fakeTransport");
const { setCallerConversationResolverForTests } = await import("@/lib/agent/operatorAuthority");
const { VIEWER_SPAWN_CAPABILITY_ENV } = await import("@/lib/agent/spawnPolicy");
const { productionViewerControlDependencies, viewerMcpBindings } = await import("./bindings");
const { createMcpToolService, createViewerMcpServer, MemoryMcpReceiptStore } = await import("./server");
const { POST } = await import("@/app/api/telegram/bot/agent/route");
const { DOCUMENT_MAX_BYTES } = await import("@/lib/telegram/bot/contracts");
const transport = new FakeBotTransport();
const now = new Date("2026-10-30T12:00:00Z");
let confirmationSequence = 0, messageSequence = 100, requestSequence = 0;
const bot = new TelegramBotService({ ...productionTelegramBotDependencies(), transportFor: () => transport,
  now: () => now, sleep: async () => {}, conversationTitle: () => "Report writer",
  fileConfirmationId: () => `office-${++confirmationSequence}`,
  documentEnvironment: () => ({ home, stateDir: process.env.LLV_STATE_DIR! }) });
const viewer = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: req => POST(new NextRequest(req)) });
const client = new Client({ name: "office-document-test", version: "1" });
const server = createViewerMcpServer(createMcpToolService(
  viewerMcpBindings(undefined, productionViewerControlDependencies(true)), new MemoryMcpReceiptStore()));
const chat = { id: -1000000000101, type: "supergroup", title: "Fixture reports", is_forum: true };
const publicChat = { id: -1000000000202, type: "channel", title: "Fixture releases", username: "fixture_public_reports" };

beforeAll(async () => {
  fs.mkdirSync(handoff, { recursive: true });
  setTelegramBotServiceForTests(bot);
  setCallerConversationResolverForTests(() => "conversation_office");
  process.env[VIEWER_SPAWN_CAPABILITY_ENV] = "O".repeat(43);
  process.env.LLV_VIEWER_CONTROL_URL = `http://127.0.0.1:${viewer.port}`;
  transport.script("getMe", ok({ id: 4242424, is_bot: true, first_name: "Fixture bot" }));
  await bot.connect(fakeBotToken()); await bot.stopPoller();
  transport.script("getUpdates", ok([
    { update_id: 1, my_chat_member: { chat, date: 1, new_chat_member: { status: "administrator" } } },
    { update_id: 2, my_chat_member: { chat: publicChat, date: 1, new_chat_member: { status: "administrator", can_post_messages: true } } },
  ]));
  await bot.pollOnce(new AbortController().signal);
  bot.setChat(String(chat.id), "reports", true);
  bot.setChat(String(publicChat.id), "public-reports", false);
  transport.handlers.sendDocument = () => ok({ message_id: ++messageSequence, date: 1 });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(a), server.connect(b)]);
});
afterAll(async () => {
  await client.close(); await server.close(); await viewer.stop(true);
  await bot.remove(); await bot.stopPublications();
  setTelegramBotServiceForTests(null); setCallerConversationResolverForTests(null);
  for (const key of ["LLV_STATE_DIR", "LLV_VIEWER_CONTROL_URL", VIEWER_SPAWN_CAPABILITY_ENV]) {
    if (original[key] === undefined) delete process.env[key]; else process.env[key] = original[key];
  }
  fs.rmSync(root, { recursive: true, force: true });
});

function file(name: string, bytes: Buffer, outside = false): string {
  const filename = path.join(outside ? home : handoff, name); fs.writeFileSync(filename, bytes); return filename;
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Expected structured tool answer");
  return value as Record<string, unknown>;
}
async function send(filename: string, extra: Record<string, unknown> = {}, shown?: string) {
  const result = await client.callTool({ name: "telegram_bot_send_document", arguments: {
    clientRequestId: `office-request-${++requestSequence}`, chat: "reports", topicId: 7,
    document: { path: filename, caption: "Neutral report", ...(shown ? { filename: shown } : {}) }, ...extra,
  } });
  return object(result.structuredContent);
}
const formats = [
  ["xlsx", "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"],
  ["docx", "application/vnd.openxmlformats-officedocument.wordprocessingml.document"],
  ["pptx", "application/vnd.openxmlformats-officedocument.presentationml.presentation"],
] as const;
const content = (kind: typeof formats[number][0], text?: string) => officeZip(officeParts(kind, text));

test.each(formats)("%s reaches sendDocument with its MIME through SDK, tool service and real agent HTTP route", async (kind, mime) => {
  const bytes = content(kind), name = `report.${kind}`;
  const before = transport.callsOf("sendDocument").length;
  expect(await send(file(name, bytes), { replyToMessageId: 9, silent: true })).toMatchObject({ ok: true, attributedTo: { conversationId: "conversation_office" } });
  const calls = transport.callsOf("sendDocument"); expect(calls).toHaveLength(before + 1);
  expect(calls.at(-1)!.params).toMatchObject({ chat_id: chat.id, message_thread_id: 7, caption: "Neutral report", disable_notification: true, reply_parameters: { message_id: 9 } });
  const document = calls.at(-1)!.params.document;
  expect(document).toBeInstanceOf(File);
  if (!(document instanceof File)) throw new Error("Missing uploaded File");
  expect([document.name, document.type]).toEqual([name, mime]);
  expect(Buffer.from(await document.arrayBuffer()).equals(bytes)).toBe(true);
});

function openpyxlRecalcParts(text?: string): Record<string, string> {
  const parts = officeParts("xlsx", text);
  // openpyxl 3.1.5 writes these workbook properties by default.
  parts["xl/workbook.xml"] = parts["xl/workbook.xml"]!.replace("</workbook>",
    '<definedNames/><calcPr calcId="124519" fullCalcOnLoad="1"/></workbook>');
  return parts;
}

test("openpyxl's default recalculation flag allows one byte-identical upload of literal cells", async () => {
  const parts = openpyxlRecalcParts();
  parts["xl/worksheets/sheet1.xml"] = parts["xl/worksheets/sheet1.xml"]!.replace("</row>", '<c r="B1"><v>12</v></c></row>');
  const bytes = officeZip(parts);
  const name = "ordinary.xlsx", filename = file(name, bytes);
  const before = transport.callsOf("sendDocument").length;
  const issued = confirmationSequence;
  const request = { clientRequestId: "office-openpyxl-literal-cells" };
  bot.setChat(String(chat.id), "reports", false);
  try { expect(await send(filename)).toMatchObject({ ok: false, code: "chat_not_allowed" }); }
  finally { bot.setChat(String(chat.id), "reports", true); }
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
  expect(await send(filename, request)).toMatchObject({ ok: true });
  expect(await send(filename, request)).toMatchObject({ ok: true, replayed: true });
  const calls = transport.callsOf("sendDocument");
  expect(calls).toHaveLength(before + 1);
  expect(calls.at(-1)!.params).toMatchObject({ chat_id: chat.id, message_thread_id: 7 });
  const upload = calls.at(-1)!.params.document;
  if (!(upload instanceof File)) throw new Error("Missing uploaded File");
  expect([upload.name, upload.type]).toEqual([name, formats[0][1]]);
  expect(Buffer.from(await upload.arrayBuffer()).equals(bytes)).toBe(true);
  expect(confirmationSequence).toBe(issued);
});

test.each(["literal", "formula", "custom formatting"] as const)("recalc-enabled XLSX still requires consent with %s content", async kind => {
  const fixtureToken = ["gh", "p_", "Ab9".repeat(12)].join("");
  const parts = openpyxlRecalcParts(kind === "literal" ? fixtureToken : undefined);
  if (kind === "formula") {
    parts["xl/worksheets/sheet1.xml"] = parts["xl/worksheets/sheet1.xml"]!.replace("</row>",
      `<c r="B1" t="inlineStr"><is><t>${fixtureToken.slice(0, 15)}</t></is></c><c r="C1" t="inlineStr"><is><t>${fixtureToken.slice(15)}</t></is></c><c r="D1"><f>CONCAT(B1,C1)</f><v/></c></row>`);
  }
  if (kind === "custom formatting") {
    parts["xl/styles.xml"] = '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><numFmts count="1"><numFmt numFmtId="164" formatCode="0.0"/></numFmts></styleSheet>';
  }
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`recalc-${kind}.xlsx`, officeZip(parts)));
  expect(answer).toMatchObject({ ok: false, code: "document_secret" });
  const id = object(object(answer.details).confirmation).id;
  if (typeof id !== "string") throw new Error("Missing confirmation id");
  expect(bot.fileConfirmation(id).reasons).toMatchObject([
    kind === "literal" ? { code: "document_secret", secretClass: "api_token" }
      : { code: "document_secret", secretClass: "computed_text", line: 1 },
  ]);
  expect(JSON.stringify(answer)).not.toContain(fixtureToken);
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("a dense XLSX sends and still inspects a displayed secret after the ordinary cells", async () => {
  const rows = Array.from({ length: 1_750 }, (_, index) => {
    const row = index + 1;
    const cells = Array.from("ABCDEFGHI", (column, offset) =>
      `<c r="${column}${row}"><v>${row * 101 + offset * 37}</v></c>`).join("");
    return `<row r="${row}">${cells}</row>`;
  }).join("");
  const workbook = (lastText: string) => {
    const parts = officeParts("xlsx");
    parts["xl/worksheets/sheet1.xml"] = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${rows}<row r="1751"><c r="A1751" t="inlineStr"><is>${lastText}</is></c></row></sheetData></worksheet>`;
    return officeZip(parts);
  };
  const before = transport.callsOf("sendDocument").length;
  const issued = confirmationSequence;
  const name = "dense.xlsx";
  const clean = workbook("<t>Sample report</t>");
  expect(await send(file(name, clean))).toMatchObject({ ok: true });
  const calls = transport.callsOf("sendDocument");
  expect(calls).toHaveLength(before + 1);
  expect(calls.at(-1)!.params).toMatchObject({ chat_id: chat.id, message_thread_id: 7 });
  const upload = calls.at(-1)!.params.document;
  if (!(upload instanceof File)) throw new Error("Missing uploaded File");
  expect([upload.name, upload.type]).toEqual([name, formats[0][1]]);
  expect(Buffer.from(await upload.arrayBuffer()).equals(clean)).toBe(true);
  expect(confirmationSequence).toBe(issued);

  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const split = `<r><t>${secret.slice(0, 10)}</t></r><rPh sb="0" eb="1"><t>.</t></rPh><r><t>${secret.slice(10)}</t></r>`;
  expect(await send(file("dense-with-secret.xlsx", workbook(split)))).toMatchObject({
    ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } },
  });
  expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
});

test("XLSX with too many conditional display pieces still refuses before transport", async () => {
  const parts = officeParts("xlsx");
  parts["xl/worksheets/sheet1.xml"] = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006" xmlns:x="urn:fixture:extension" mc:Ignorable="x"><sheetData/>${"<x:note>Sample</x:note>".repeat(30_001)}</worksheet>`;
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file("too-many-display-pieces.xlsx", officeZip(parts)));
  expect(answer).toMatchObject({ ok: false, code: "document_invalid" });
  expect(object(answer.details)).not.toHaveProperty("confirmation");
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each(formats)("%s retains size, roots, destination opt-in and filename guards", async kind => {
  const before = transport.callsOf("sendDocument").length;
  const normal = file(`guard.${kind}`, content(kind));
  expect(await send(file(`outside.${kind}`, content(kind), true))).toMatchObject({ ok: false, code: "document_outside_roots", details: { confirmation: { id: expect.any(String) } } });
  const large = file(`large.${kind}`, content(kind)); fs.truncateSync(large, DOCUMENT_MAX_BYTES + 1);
  expect(await send(large)).toMatchObject({ ok: false, code: "document_too_large" });
  expect(await send(normal, {}, "renamed.txt")).toMatchObject({ ok: false, code: "document_type" });
  expect(await send(normal, {}, kind === "docx" ? "renamed.xlsx" : "renamed.docx")).toMatchObject({ ok: false, code: "document_type" });
  expect(await send(normal, { chat: "unknown" })).toMatchObject({ ok: false, code: "chat_unknown" });
  expect(bot.status().chats.find(row => row.chatId === String(publicChat.id))).toMatchObject({ type: "channel", postAllowed: false });
  expect(await send(normal, { chat: "public-reports" })).toMatchObject({ ok: false, code: "chat_not_allowed" });
  bot.setChat(String(chat.id), "reports", false);
  try { expect(await send(normal)).toMatchObject({ ok: false, code: "chat_not_allowed" }); }
  finally { bot.setChat(String(chat.id), "reports", true); }
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
  bot.setChat(String(publicChat.id), "public-reports", true);
  try { expect(await send(normal, { chat: "public-reports" })).toMatchObject({ ok: true }); }
  finally { bot.setChat(String(publicChat.id), "public-reports", false); }
  expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
  expect(transport.callsOf("sendDocument").at(-1)!.params.chat_id).toBe(publicChat.id);
});

test.each(formats)("%s reuses consent for the exact approved document through the agent tool", async (kind, mime) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const name = `held.${kind}`, bytes = content(kind, secret), filename = file(name, bytes);
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(filename);
  expect(answer).toMatchObject({ ok: false, code: "document_secret" });
  const confirmation = object(object(answer.details).confirmation);
  if (typeof confirmation.id !== "string") throw new Error("Missing confirmation id");
  const pending = bot.fileConfirmation(confirmation.id);
  expect(pending.files[0]?.sha256).toBe(createHash("sha256").update(bytes).digest("hex"));
  expect(pending.reasons).toMatchObject([{ code: "document_secret" }]);
  expect(pending).toMatchObject({ chatId: String(chat.id), topicId: 7 });
  expect(JSON.stringify(answer)).not.toContain(secret);

  fs.writeFileSync(filename, content(kind, secret + "A"));
  await expect(bot.decideFileConfirmation(confirmation.id, pending.digest, true, () => {})).rejects.toMatchObject({ code: "confirmation_invalid" });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);

  fs.writeFileSync(filename, bytes);
  const retry = await send(filename);
  // Read the id first: an asymmetric matcher in toMatchObject replaces the matched value.
  const retryId = object(object(retry.details).confirmation).id;
  if (typeof retryId !== "string") throw new Error("Missing confirmation id");
  expect(retryId).not.toBe(confirmation.id);
  expect(retry).toMatchObject({ ok: false, code: "document_secret" });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
  const { digest } = bot.fileConfirmation(retryId);
  expect(await bot.decideFileConfirmation(retryId, digest, true, () => {})).toMatchObject({ parts: 1 });
  await expect(bot.decideFileConfirmation(retryId, digest, true, () => {})).rejects.toMatchObject({ code: "confirmation_invalid" });
  const issued = confirmationSequence;
  const resend = await send(filename);
  expect(resend).toMatchObject({ ok: true });
  expect(JSON.stringify(resend)).not.toContain(secret);
  expect(confirmationSequence).toBe(issued);
  const calls = transport.callsOf("sendDocument");
  expect(calls).toHaveLength(before + 2);
  expect(calls.at(-1)!.params).toMatchObject({ chat_id: chat.id, message_thread_id: 7 });
  const upload = calls.at(-1)!.params.document;
  expect(upload).toBeInstanceOf(File);
  if (!(upload instanceof File)) throw new Error("Missing uploaded File");
  expect([upload.name, upload.type]).toEqual([name, mime]);
  expect(Buffer.from(await upload.arrayBuffer()).equals(bytes)).toBe(true);
});

test.each(["docx", "xlsx"] as const)("formatted %s rich text still needs secret consent", async kind => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const split = kind === "docx"
    ? `${secret.slice(0, 10)}</w:t></w:r>\n  <w:r><w:t>${secret.slice(10)}`
    : `${secret.slice(0, 10)}</t></r>\n  <r><t>${secret.slice(10)}`;
  const parts = officeParts(kind, kind === "docx" ? split : "Neutral report");
  if (kind === "xlsx") parts["xl/worksheets/sheet1.xml"] = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>${split}</t></r></is></c></row></sheetData></worksheet>`;
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`formatted.${kind}`, officeZip(parts)));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("PPTX joins indented runs after a separate paragraph", async () => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const text = `Heading</a:t></a:r></a:p>\n<a:p><a:r><a:t>${secret.slice(0, 10)}</a:t></a:r>\n  <a:r><a:t>${secret.slice(10)}`;
  const before = transport.callsOf("sendDocument").length;
  expect(await send(file("formatted.pptx", content("pptx", text)))).toMatchObject({
    ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } },
  });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("DOCX keeps spaces inside text runs while dropping the surrounding XML indentation", async () => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const text = `Heading</w:t></w:r>\n  <w:r><w:t xml:space="preserve"> </w:t></w:r>\n  <w:r><w:t>${secret.slice(0, 10)}</w:t></w:r>\n  <w:r><w:t>${secret.slice(10)}`;
  const before = transport.callsOf("sendDocument").length;
  expect(await send(file("space.docx", content("docx", text)))).toMatchObject({
    ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } },
  });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each([
  ["docx", "</w:t></w:r><w:r><w:t> </w:t></w:r><w:r><w:t>"],
  ["xlsx", "</t></r><r><t>\n  </t></r><r><t>"],
  ["pptx", "</a:t></a:r><a:r><a:t>\t</a:t></a:r><a:r><a:t>"],
] as const)("%s whitespace-only runs outside xml:space=preserve cannot split a token from consent", async (kind, run) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const split = secret.slice(0, 10) + run + secret.slice(10);
  const parts = officeParts(kind, kind === "xlsx" ? "Neutral report" : split);
  if (kind === "xlsx") parts["xl/worksheets/sheet1.xml"] = `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><r><t>${split}</t></r></is></c></row></sheetData></worksheet>`;
  const before = transport.callsOf("sendDocument").length;
  expect(await send(file(`blank-run.${kind}`, officeZip(parts)))).toMatchObject({
    ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } },
  });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("DOCX keeps a preserved space between runs as a word boundary", async () => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const text = `${secret.slice(0, 10)}</w:t></w:r><w:r><w:t xml:space="preserve"> </w:t></w:r><w:r><w:t>${secret.slice(10)}`;
  const before = transport.callsOf("sendDocument").length;
  expect(await send(file("preserved-space.docx", content("docx", text)))).toMatchObject({ ok: true });
  expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
});

test.each([
  ["docx", "</w:t></w:r></w:p><w:p><w:r><w:t>"],
  ["xlsx", '</t></is></c><c r="B1" t="inlineStr"><is><t>'],
  ["pptx", "</a:t></a:r></a:p><a:p><a:r><a:t>"],
] as const)("%s keeps separate paragraphs or cells from forming one token", async (kind, boundary) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const before = transport.callsOf("sendDocument").length;
  const text = secret.slice(0, 10) + boundary + secret.slice(10);
  expect(await send(file(`separate.${kind}`, content(kind, text)))).toMatchObject({ ok: true });
  expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
});

test("OOXML inspection covers stored entries, metadata, UTF-16, XML entities and split text runs", async () => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const variants: Record<string, string | Buffer>[] = [
    officeParts("xlsx", `&#103;${secret.slice(1)}`),
    officeParts("docx", `${secret.slice(0, 10)}</w:t></w:r><w:r><w:t>${secret.slice(10)}`),
    { ...officeParts("xlsx"), "docProps/custom.xml": `<p>${secret}</p>` },
    { ...officeParts("xlsx"), "docProps/custom.xml": Buffer.from(`<p>${secret}</p>`, "utf16le") },
    officeParts("xlsx", `${["pass", "word"].join("")}: ${["orchid", "harbor", "violet"].join("")}`),
    { ...officeParts("xlsx"), "xl/worksheets/sheet1.xml": `<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="inlineStr"><is><t>Earlier cell</t></is></c><c r="B1" t="inlineStr"><is><r><t>${secret.slice(0, 10)}</t></r><r><t>${secret.slice(10)}</t></r></is></c></row></sheetData></worksheet>` },
  ];
  const before = transport.callsOf("sendDocument").length;
  for (const [index, parts] of variants.entries()) {
    const kind = index === 1 ? "docx" : "xlsx";
    expect(await send(file(`encoded-${index}.${kind}`, officeZip(parts, index !== 2)))).toMatchObject({ ok: false, code: "document_secret" });
  }
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each([
  ["line break", "<w:r><w:t>Notes</w:t><w:br/></w:r>"],
  ["tab", "<w:r><w:t>Notes</w:t><w:tab/></w:r>"],
] as const)("DOCX %s boundaries keep a following provider token under per-send confirmation", async (label, prefix) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${prefix}<w:r><w:t>${secret.slice(0, 10)}</w:t></w:r><w:r><w:t>${secret.slice(10)}</w:t></w:r></w:p></w:body></w:document>`;
  const bytes = officeZip({ ...officeParts("docx"), "word/document.xml": documentXml });
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`boundary-${label}.docx`, bytes));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("DOCX comments end at their closing delimiter while visible text runs stay joined for secret scanning", async () => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${secret.slice(0, 10)}</w:t></w:r><!-- invisible >annotation --><w:r><w:t>${secret.slice(10)}</w:t></w:r></w:p></w:body></w:document>`;
  const bytes = officeZip({ ...officeParts("docx"), "word/document.xml": documentXml });
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file("commented-secret.docx", bytes));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each([
  ["carriage return", "<w:r><w:t>Notes</w:t><w:cr/></w:r><w:r><w:t>"],
  ["processing instruction", "<w:r><w:t>"],
  ["quoted style attribute", "<w:r><w:t>"],
] as const)("DOCX %s syntax cannot hide a split provider token from confirmation", async (label, beforeToken) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const split = label === "carriage return"
    ? `${secret.slice(0, 10)}</w:t></w:r><w:r><w:t>${secret.slice(10)}`
    : label === "processing instruction"
      ? `${secret.slice(0, 10)}</w:t></w:r><?annotation invisible > note?><w:r><w:t>${secret.slice(10)}`
      : `${secret.slice(0, 10)}</w:t></w:r><w:r><w:rPr><w:rStyle w:val=">annotation"/></w:rPr><w:t>${secret.slice(10)}`;
  const documentXml = `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p>${beforeToken}${split}</w:t></w:r></w:p></w:body></w:document>`;
  const bytes = officeZip({ ...officeParts("docx"), "word/document.xml": documentXml });
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`lexical-${label}.docx`, bytes));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each([false, true])("OOXML accepts clean stored and data-descriptor ZIP members (%s)", async descriptor => {
  expect(await send(file(`stored-${descriptor}.xlsx`, officeZip(officeParts("xlsx"), false, descriptor)))).toMatchObject({ ok: true });
});

test("uninspectable and oversized expanded Office packages cannot send or gain a consent bypass", async () => {
  const valid = officeZip(officeParts("xlsx"));
  const encrypted = Buffer.from(valid); encrypted.writeUInt16LE(1, 6);
  const checksum = officeZip(officeParts("xlsx"), false);
  checksum[checksum.indexOf(Buffer.from("Neutral report"))] ^= 1;
  const missingRelationships = officeParts("xlsx");
  delete missingRelationships["_rels/.rels"];
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const variants = [Buffer.from("invalid"), valid.subarray(0, valid.length - 8), encrypted,
    officeZip({ ...officeParts("xlsx"), "large.xml": Buffer.alloc(DOCUMENT_MAX_BYTES + 1, 32) }),
    officeZip(officeParts("docx")), checksum, officeZip(missingRelationships),
    officeZip({ ...officeParts("xlsx", secret), "docProps/custom.xml": "<property><value></property>" }),
    officeZip({ ...officeParts("xlsx"), "docProps/custom.xml": "<property><!-- unfinished" }),
    officeZip({ ...officeParts("xlsx"), "docProps/custom.xml": "<!DOCTYPE property><property/>" }),
    officeZip({ ...officeParts("xlsx"), "docProps/custom.xml": Buffer.from([0x3c, 0xc0, 0x3e]) }),
    officeZip({ ...officeParts("xlsx"), "docProps/custom.xml": '<?xml version="1.0" encoding="windows-1252"?><property/>' })];
  const before = transport.callsOf("sendDocument").length;
  for (const [index, bytes] of variants.entries()) {
    const answer = await send(file(`invalid-${index}.xlsx`, bytes));
    expect(answer).toMatchObject({ ok: false, code: "document_invalid" });
    expect(object(answer.details)).not.toHaveProperty("confirmation");
  }
  expect(await send(file("invalid.xls", Buffer.from("invalid")))).toMatchObject({ ok: false, code: "document_type" });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each(["docx", "pptx"] as const)("%s packages that are truncated or hold malformed XML refuse without a confirmation", async kind => {
  const valid = officeZip(officeParts(kind));
  const main = kind === "docx" ? "word/document.xml" : "ppt/presentation.xml";
  const variants = [valid.subarray(0, Math.floor(valid.length / 2)), valid.subarray(0, valid.length - 8),
    officeZip({ ...officeParts(kind), [main]: "<unclosed>" }),
    officeZip({ ...officeParts(kind), "docProps/app.xml": "<Properties><Company>Neutral</Properties>" })];
  const before = transport.callsOf("sendDocument").length;
  for (const [index, bytes] of variants.entries()) {
    const answer = await send(file(`broken-${index}.${kind}`, bytes));
    expect(answer).toMatchObject({ ok: false, code: "document_invalid" });
    expect(object(answer.details)).not.toHaveProperty("confirmation");
  }
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test.each([
  ["chart-workbook.docx", (secret: string) => officeZip({ ...officeParts("docx"), "word/embeddings/Microsoft_Excel_Worksheet.xlsx": officeZip(officeParts("xlsx", secret)) })],
  ["stored-chart-workbook.docx", (secret: string) => officeZip({ ...officeParts("docx"), "word/embeddings/Microsoft_Excel_Worksheet.xlsx": officeZip(officeParts("xlsx", secret)) }, false)],
  ["embedded-document.pptx", (secret: string) => officeZip({ ...officeParts("pptx"), "ppt/embeddings/Microsoft_Word_Document.docx": officeZip(officeParts("docx", secret)) })],
  ["comments.xlsx", (secret: string) => officeZip({ ...officeParts("xlsx"), "xl/comments1.xml": `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">\n  <authors><author>Reviewer1</author></authors>\n  <commentList>\n    <comment ref="A1" authorId="0"><text>\n      <r><t>${secret.slice(0, 10)}</t></r>\n      <r><rPr><b/></rPr><t>${secret.slice(10)}</t></r>\n    </text></comment>\n  </commentList>\n</comments>` })],
  ["second-comment.xlsx", (secret: string) => officeZip({ ...officeParts("xlsx"), "xl/comments1.xml": `<comments xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><authors><author>Reviewer</author></authors><commentList><comment ref="A1" authorId="0"><text><t>Note1</t></text></comment><comment ref="B1" authorId="0"><text><r><t>${secret.slice(0, 10)}</t></r><r><rPr><b/></rPr><t>${secret.slice(10)}</t></r></text></comment></commentList></comments>` })],
  ["hyphen.docx", () => {
    const [a, b, c, d] = ["sk", "ant", "api03", "Ab9".repeat(6)];
    return officeZip({ ...officeParts("docx"), "word/document.xml": `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>${a}</w:t><w:noBreakHyphen/><w:t>${b}</w:t><w:noBreakHyphen/><w:t>${c}</w:t><w:noBreakHyphen/><w:t>${d}</w:t></w:r></w:p></w:body></w:document>` });
  }],
] as const)("%s holding a secret needs per-send consent before any transport call", async (name, build) => {
  const secret = ["gh", "p_", "Ab9".repeat(12)].join("");
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(name, build(secret)));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("a clean embedded workbook still sends", async () => {
  const before = transport.callsOf("sendDocument").length;
  const bytes = officeZip({ ...officeParts("docx"), "word/embeddings/Microsoft_Excel_Worksheet.xlsx": officeZip(officeParts("xlsx")) });
  expect(await send(file("clean-chart.docx", bytes))).toMatchObject({ ok: true });
  expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
});

test.each([
  ["ole.docx", () => officeZip({ ...officeParts("docx"), "word/embeddings/oleObject1.bin": Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(504)]) })],
  ["ole.xlsx", () => officeZip({ ...officeParts("xlsx"), "xl/embeddings/oleObject1.bin": Buffer.concat([Buffer.from("d0cf11e0a1b11ae1", "hex"), Buffer.alloc(504)]) })],
  ["nested.pptx", () => officeZip({ ...officeParts("pptx"), "ppt/embeddings/a.docx": officeZip({ ...officeParts("docx"), "word/embeddings/b.xlsx": officeZip({ ...officeParts("xlsx"), "xl/embeddings/c.docx": officeZip(officeParts("docx")) }) }) })],
  ["damaged-embedding.docx", () => officeZip({ ...officeParts("docx"), "word/embeddings/Sheet.xlsx": officeZip(officeParts("xlsx")).subarray(0, 64) })],
] as const)("%s with an embedding that cannot be inspected refuses without a confirmation", async (name, build) => {
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(name, build()));
  expect(answer).toMatchObject({ ok: false, code: "document_invalid" });
  expect(object(answer.details)).not.toHaveProperty("confirmation");
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

const separatorSecret = ["gh", "p_", "Ab9".repeat(12)].join("");
const separated = (left: string, right: string) => hiddenSeparators(left, right).map(([label, kind, part, xml]) =>
  [label, kind, officeZip({ ...officeParts(kind), [part]: xml })] as const);

test.each(separated(separatorSecret.slice(0, 10), separatorSecret.slice(10)))("%s cannot split a displayed token from per-send consent", async (label, kind, bytes) => {
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`hidden-${label.replaceAll(" ", "-")}.${kind}`, bytes));
  expect(answer).toMatchObject({ ok: false, code: "document_secret", details: { confirmation: { id: expect.any(String) } } });
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});

test("the same hidden markup around neutral text still sends without a confirmation", async () => {
  const cases = separated("Neutral", "Report");
  const before = transport.callsOf("sendDocument").length;
  for (const [label, kind, bytes] of cases) {
    expect(await send(file(`hidden-clean-${label.replaceAll(" ", "-")}.${kind}`, bytes))).toMatchObject({ ok: true });
  }
  expect(transport.callsOf("sendDocument")).toHaveLength(before + cases.length);
});

test.each([[true, "document_secret"], [false, null]] as const)("DOCX text hidden through the related styles part (hidden %s) is left out of the displayed line", async (hidden, code) => {
  const W = 'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"';
  const bytes = officeZip({
    ...officeParts("docx"),
    "word/_rels/document.xml.rels": '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="custom/look.xml"/></Relationships>',
    "word/custom/look.xml": `<w:styles ${W}><w:style w:type="character" w:styleId="Quiet"><w:rPr>${hidden ? "<w:vanish/>" : "<w:b/>"}</w:rPr></w:style></w:styles>`,
    "word/document.xml": `<w:document ${W}><w:body><w:p>${officeWordRun(separatorSecret.slice(0, 10))}${officeWordRun(".", '<w:rStyle w:val="Quiet"/>')}${officeWordRun(separatorSecret.slice(10))}</w:p></w:body></w:document>`,
  });
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`styled-${hidden}.docx`, bytes));
  if (code) {
    expect(answer).toMatchObject({ ok: false, code, details: { confirmation: { id: expect.any(String) } } });
    expect(transport.callsOf("sendDocument")).toHaveLength(before);
  } else {
    expect(answer).toMatchObject({ ok: true });
    expect(transport.callsOf("sendDocument")).toHaveLength(before + 1);
  }
});

test.each(formats)("%s whose archive comment hides a second package refuses without a confirmation", async kind => {
  const bytes = commentHidingArchive(content(kind), content(kind, separatorSecret));
  const before = transport.callsOf("sendDocument").length;
  const answer = await send(file(`comment-hidden.${kind}`, bytes));
  expect(answer).toMatchObject({ ok: false, code: "document_invalid" });
  expect(object(answer.details)).not.toHaveProperty("confirmation");
  expect(transport.callsOf("sendDocument")).toHaveLength(before);
});
