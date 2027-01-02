import { expect, spyOn, test } from "bun:test";
import http from "node:http";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { watch } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { documentBasename, prepareInboundMedia, validateMediaInput, validatePdfStructure, writeInboundAgentInput } from "./mediaInput";
import { inputSchema, requestSchema, type ExternalRelayRequest } from "./protocol";
import { answerPrompt } from "./prompt";
import { richRequest } from "./rich.fixture";
import { contextRequest } from "./request.fixture";
import { ExternalRelayError, relayDownloadMedia } from "./client";
import { admittedSeedMedia, RELAY_MEDIA_ANY_DOCUMENT, RELAY_MEDIA_VIDEO, type InputMedia } from "./mediaInputValidation";
import { runPdfWorkerUnscoped, validPdf } from "./pdf.fixture";
const MiB = 1024 * 1024;
const ref = (id = "media_a", size = 5) => ({ ref: id, kind: "document" as const, availability: "ready" as const, mime_type: "text/plain", byte_size: size, filename: "input.txt", expires_at: "2099-01-01T00:00:00Z" });
function request(items: InputMedia[] = [ref()]): ExternalRelayRequest {
  const r = richRequest();
  r.features = ["relay_rich_messages", "relay_media_in", "requester_context"];
  r.input.conversation = [{ id: "message", author: { key: "person", name: "Person", self: false }, sent_at: "2026-10-17T12:00:00Z", text: "Read this", reply_to: null, media: items }];
  r.input.respond_to = "message";
  return r;
}
function documentRequest(items: InputMedia[] = [ref()]) {
  const r = request(items); r.features!.push(RELAY_MEDIA_ANY_DOCUMENT); return r;
}
function refuses(fn: () => unknown, code: string, status: number) {
  try { fn(); throw new Error("accepted hostile input"); }
  catch (error) { expect(error).toBeInstanceOf(ExternalRelayError); expect(error).toMatchObject({ code, status }); }
}
test("media metadata and extracted documents survive negotiated parsing only", () => {
  const r = request();
  r.input.documents = [{ title: "Document", text: "Extracted", message_id: "message", media_ref: "media_a", extraction: "complete" }];
  expect(requestSchema.parse(r)).toEqual(r);
  const legacy = requestSchema.parse({ ...r, features: undefined });
  expect(legacy.input.conversation[0]).not.toHaveProperty("media");
  expect(legacy.input.documents[0]).toEqual({ title: "Document", text: "Extracted" });
});
test("all inbound metadata limits fail closed with exact errors", () => {
  const album = request(Array.from({ length: 10 }, (_, i) => ref(`media_${i}`, 20 * MiB)));
  expect(validateMediaInput(requestSchema.parse(album))).toHaveLength(10);
  const extra = request(Array.from({ length: 11 }, (_, i) => ref(`media_${i}`)));
  refuses(() => validateMediaInput(extra), "too_large", 413);
  expect(requestSchema.safeParse(extra).success).toBe(false);
  refuses(() => validateMediaInput(request([ref("media_a", 20 * MiB + 1)])), "too_large", 413);
  refuses(() => validateMediaInput(request([...Array.from({ length: 10 }, (_, i) => ref(`media_${i}`, 20 * MiB)), ref("extra", 1)])), "too_large", 413);
  for (const changed of [{ ref: "../secret" }, { ref: "https://example.com/x" }, { filename: "../secret" }, { filename: "a\\secret" }, { filename: "a\u0000b" }, { byte_size: 0 }, { byte_size: undefined }, { mime_type: undefined }, { expires_at: undefined }, { expires_at: "bad" }]) {
    const r = request(); Object.assign(r.input.conversation[0]!.media![0]!, changed);
    refuses(() => validateMediaInput(r), "malformed", 400);
    expect(requestSchema.safeParse(r).success).toBe(false);
  }
  const badType = request(); badType.input.conversation[0]!.media![0]!.mime_type = "image/svg+xml";
  refuses(() => validateMediaInput(badType), "unsupported_media_type", 415);
  const foreign = request(); foreign.input.respond_to = "missing";
  refuses(() => validateMediaInput(foreign), "malformed", 400);
  const noContext = request(); noContext.features = ["relay_media_in"];
  refuses(() => validateMediaInput(noContext), "malformed", 400);
  const docs = request();
  for (const changed of [{ text: "x".repeat(16001) }, { media_ref: "foreign" }, { message_id: "foreign" }, { extraction: undefined }]) {
    docs.input.documents = [{ title: "x", text: "text", media_ref: "media_a", message_id: "message", extraction: "complete", ...changed }] as ExternalRelayRequest["input"]["documents"];
    refuses(() => validateMediaInput(docs), "malformed", 400);
  }
  docs.input.documents = Array.from({ length: 3 }, () => ({ title: "x", text: "x".repeat(16000), media_ref: "media_a", message_id: "message", extraction: "complete" }));
  refuses(() => validateMediaInput(docs), "too_large", 413);
});
async function fixture(handler: (req: http.IncomingMessage, res: http.ServerResponse) => void | Promise<void>) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "relay-input-test-"));
  const server = http.createServer((req, res) => { req.socket.on("error", () => {}); void Promise.resolve(handler(req, res)).catch(() => res.destroy()); });
  server.listen(0, "127.0.0.1"); await once(server, "listening");
  const address = server.address(); if (!address || typeof address === "string") throw new Error("missing port");
  return { directory, relay: { api_base: `http://127.0.0.1:${address.port}/api/relay/v1`, credential: "fixture-credential" },
    close: async () => { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); await fs.rm(directory, { recursive: true, force: true }); } };
}
const options = () => ({ signal: new AbortController().signal, deadlineAt: Date.parse("2099-01-01T00:00:00Z"), authorize: () => {} });

function historyRequest(trigger: number, parent: number | null, mediaIndexes: readonly number[], size = 5) {
  const r = request([]);
  const template = r.input.conversation[0]!;
  r.input.requester = { ...requestSchema.parse(contextRequest).input.requester!, key: template.author.key };
  r.input.conversation = Array.from({ length: 40 }, (_, index) => ({
    ...template, id: `message_${index}`, text: `History entry ${index}`,
    reply_to: index === trigger && parent !== null ? `message_${parent}` : null,
    ...(mediaIndexes.includes(index) ? { media: [{ ...ref(`media_${index}`, size), kind: "photo" as const, mime_type: "image/png" }] } : {}),
  }));
  r.input.respond_to = `message_${trigger}`;
  return r;
}

test.each([
  { trigger: 39, parent: null, mediaIndexes: [38, 39], kept: [39] },
  { trigger: 37, parent: 32, mediaIndexes: [37, 38, 39], kept: [37] },
  { trigger: 39, parent: 29, mediaIndexes: [27, 28, 29], kept: [29] },
  { trigger: 39, parent: 22, mediaIndexes: [21, 22, 23], kept: [22] },
])("history media layout %j proceeds through parsing, download and agent prompt", async ({ trigger, parent, mediaIndexes, kept }) => {
  const keptIndexes = new Set<number>(kept);
  const dropped = mediaIndexes.filter(index => !keptIndexes.has(index));
  const sharp = (await import("sharp")).default;
  const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const raw = historyRequest(trigger, parent, mediaIndexes, bytes.length);
  // Cover both member and administrator requests with the same media scope.
  if (parent !== null) Object.assign(raw.input.requester!, { is_admin: false, can_restrict_members: false });
  expect(inputSchema.safeParse(raw.input).success).toBe(true);
  const before = structuredClone(raw);
  const downloads: string[] = [];
  const f = await fixture((req, res) => {
    downloads.push(req.url!.split("/").at(-1)!);
    res.writeHead(200, { "content-type": "image/png", "content-length": bytes.length }); res.end(bytes);
  });
  const diagnostic = spyOn(console, "info").mockImplementation(() => {});
  try {
    const parsed = requestSchema.parse(raw);
    const refs = kept.map(index => `media_${index}`);
    expect(validateMediaInput(parsed).map(media => media.ref)).toEqual(refs);
    expect(parsed.input.conversation.map(message => message.text)).toEqual(raw.input.conversation.map(message => message.text));
    expect(raw).toEqual(before);
    const prompt = answerPrompt(parsed);
    const history = JSON.parse(prompt.split("<conversation>\n")[1]!.split("\n</conversation>")[0]!);
    expect(history).toEqual(parsed.input.conversation.map(message => ({ ...message, sent_at_local: expect.any(String) })));
    for (const index of dropped) {
      expect(history[index]).not.toHaveProperty("media");
      expect(prompt).not.toContain(`media_${index}`);
    }
    const result = await prepareInboundMedia(f.relay, parsed, f.directory, options());
    try {
      expect(result.files.map(file => file.ref)).toEqual(refs);
      expect(downloads).toEqual(refs);
    } finally { await result.dispose(); }
    expect(diagnostic.mock.calls).toEqual(dropped.map(entryIndex => [
      "External relay history media dropped", JSON.stringify({ request: raw.request_id, entryIndex, count: 1 }),
    ]));
    // Recovery and downstream validation see an already-normalized projection.
    expect(requestSchema.parse(parsed)).toEqual(parsed);
    expect(diagnostic).toHaveBeenCalledTimes(mediaIndexes.length - kept.length);
  } finally { diagnostic.mockRestore(); await f.close(); }
});

test("history media is discarded before descriptor validation and permitted-item budgets", () => {
  const raw = historyRequest(39, 38, [37, 38, 39]);
  raw.input.conversation[39]!.media = [ref("trigger_a", 10 * MiB), ref("trigger_b", 10 * MiB)];
  raw.input.conversation[38]!.media = [ref("parent_a", 10 * MiB), ref("parent_b", 10 * MiB)];
  raw.input.conversation[38]!.reply_to = "message_37";
  Object.assign(raw.input.conversation[37]!, { media: [null, { ref: "../outside" }, "invalid", {}, {}] });
  const diagnostic = spyOn(console, "info").mockImplementation(() => {});
  try {
    const parsed = requestSchema.parse(raw);
    expect(validateMediaInput(parsed).map(media => media.ref)).toEqual(["trigger_a", "trigger_b", "parent_a", "parent_b"]);
    expect(parsed.input.conversation[37]).not.toHaveProperty("media");
    expect(diagnostic.mock.calls).toEqual(Array.from({ length: 5 }, () => [
      "External relay history media dropped", JSON.stringify({ request: raw.request_id, entryIndex: 37, count: 1 }),
    ]));
  } finally { diagnostic.mockRestore(); }
});

test.each([38, 39])("trigger/direct-parent entry %s retains every metadata check after history drops", async entryIndex => {
  const failures = [
    [{ ...ref(), ref: "../outside" }], [{ ...ref(), filename: "../outside" }],
    [{ ...ref(), expires_at: undefined }], [{ ...ref(), mime_type: "image/svg+xml" }],
    [{ ...ref(), byte_size: 20 * MiB + 1 }],
    [...Array.from({ length: 10 }, (_, index) => ref(`large_${index}`, 20 * MiB)), ref("extra", 1)],
    Array.from({ length: 11 }, (_, index) => ref(`ref_${index}`)),
  ];
  let downloads = 0;
  const f = await fixture((_req, res) => { downloads++; res.end(); });
  const diagnostic = spyOn(console, "info").mockImplementation(() => {});
  try {
    const valid = requestSchema.parse(historyRequest(39, 38, [37, 38, 39]));
    expect(validateMediaInput(valid).map(media => media.ref)).toEqual(["media_39", "media_38"]);
    for (const media of failures) {
      const raw = historyRequest(39, 38, [37, 38, 39]);
      raw.input.conversation[entryIndex]!.media = media;
      const policyRefusal = media.length === 1 && (media[0]!.mime_type === "image/svg+xml" || media[0]!.byte_size! > 20 * MiB);
      expect(requestSchema.safeParse(raw).success).toBe(policyRefusal);
      await expect(prepareInboundMedia(f.relay, raw, f.directory, options())).rejects.toBeInstanceOf(ExternalRelayError);
    }
    const duplicate = historyRequest(39, 38, [37, 38, 39]);
    duplicate.input.conversation[38]!.media = [{ ...duplicate.input.conversation[39]!.media![0]!, byte_size: 6 }];
    expect(requestSchema.safeParse(duplicate).success).toBe(false);
    const noContext = historyRequest(39, 38, [37, 38, 39]);
    noContext.features = ["relay_media_in"];
    expect(requestSchema.safeParse(noContext).success).toBe(false);
    const extracted = historyRequest(39, 38, [37, 38, 39]);
    extracted.input.documents = [{ title: "History extraction", text: "text", message_id: "message_37", media_ref: "media_37", extraction: "complete" }];
    expect(requestSchema.safeParse(extracted).success).toBe(false);
    expect(downloads).toBe(0);
  } finally { diagnostic.mockRestore(); await f.close(); }
});

test.each([
  ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "budget.xlsx"],
  ["application/octet-stream", "original.bin"],
  ["Application/Octet-Stream", "mixed-case.bin"],
  ["application/octet-stream; format=opaque", "parameters.bin"],
  ["text/html", "page.html"],
  ["image/svg+xml", "drawing.svg"],
])("%s documents download as opaque bytes only with the any-document feature", async (mime, filename) => {
  // Includes binary, markup and executable signatures: none is parsed or run.
  const bytes = Buffer.from([80, 75, 0, 255, ...Buffer.from("<svg/>MZ")]);
  const media = { ...ref("media_a", bytes.length), mime_type: mime, filename };
  let calls = 0;
  const r = documentRequest([media]);
  r.input.documents = [{ title: filename, text: "", message_id: "message", media_ref: media.ref, extraction: "unavailable" }];
  const f = await fixture((req, res) => {
    calls++; expect(req.headers["delegatus-relay-lease"]).toBe(r.lease_id);
    res.writeHead(200, { "content-type": mime, "content-length": bytes.length }); res.end(bytes);
  });
  try {
    expect(requestSchema.parse(r)).toEqual(r);
    const result = await prepareInboundMedia(f.relay, r, f.directory, options());
    expect(result.files).toHaveLength(1); const file = result.files[0]!;
    expect(path.basename(file.path)).toBe(filename);
    expect(await fs.readFile(file.path)).toEqual(bytes);
    expect((await fs.stat(file.path)).mode & 0o777).toBe(0o600);
    const projected = JSON.parse(result.prompt.split("<inbound_media>\n")[1]!.split("\n</inbound_media>")[0]!);
    expect(projected[0]).toMatchObject({ filename, mime_type: mime, byte_size: bytes.length, local_path: file.path });
    expect(await writeInboundAgentInput(result.files, result.prompt, f.directory, options().signal, () => {})).toBeUndefined();
    expect(admittedSeedMedia(r, { seed_media_refs: [media.ref] })).toBe(false);
    await result.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
    await expect(prepareInboundMedia(f.relay, request([media]), f.directory, options()))
      .rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(requestSchema.parse(request([media])).input.conversation[0]!.media![0]!.availability).toBe("unsupported_type");
    expect(calls).toBe(1);
  } finally { await f.close(); }
});

test("any-document filenames reject traversal and controls before any download", async () => {
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.end(); });
  try {
    for (const filename of ["../escape.xlsx", "a/b", "a\\b", ".", "..", "", "a\u0000b", "a\nb", "a\u0085b", "x".repeat(129)]) {
      const r = documentRequest([{ ...ref(), filename, mime_type: "application/octet-stream" }]);
      await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "malformed", status: 400 });
      expect(requestSchema.safeParse(r).success).toBe(false);
    }
    expect(calls).toBe(0); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("original filenames survive with deterministic collisions that reserve later original names", async () => {
  const names = ["Звіт.xlsx", "Звіт.xlsx", "Звіт (2).xlsx", "звіт.xlsx"];
  const f = await fixture((req, res) => { res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 5 }); res.end(`data${req.url!.slice(-1)}`); });
  try {
    const r = documentRequest(names.map((filename, index) => ({ ...ref(`media_${index}`), filename, mime_type: "application/octet-stream" })));
    for (let attempt = 0; attempt < 2; attempt++) {
      const result = await prepareInboundMedia(f.relay, r, f.directory, options());
      expect(result.files.map(file => path.basename(file.path))).toEqual(["Звіт.xlsx", "Звіт (3).xlsx", "Звіт (2).xlsx", "звіт (4).xlsx"]);
      for (const file of result.files) expect(await fs.readFile(file.path, "utf8")).toBe(`data${file.ref.slice(-1)}`);
      expect(result.files.every(file => path.dirname(file.path) === path.dirname(result.files[0]!.path))).toBe(true);
      await result.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
    }
  } finally { await f.close(); }
});

test("filesystem-restricted and long Unicode filenames retain their original prompt metadata", async () => {
  const names = ["CON.txt", "part:one?.bin", "😀".repeat(123) + ".xlsx", "report. "];
  const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 5 }); res.end("hello"); });
  try {
    const result = await prepareInboundMedia(f.relay, documentRequest(names.map((filename, index) => ({ ...ref(`media_${index}`), filename, mime_type: "application/octet-stream" }))), f.directory, options());
    expect(result.files.map(file => path.basename(file.path))).toEqual(process.platform === "win32"
      ? ["_CON.txt", "part_one_.bin", "😀".repeat(62) + ".xlsx", "report_"]
      : ["CON.txt", "part:one?.bin", "😀".repeat(62) + ".xlsx", "report. "]);
    for (const file of result.files) expect(Buffer.byteLength(path.basename(file.path))).toBeLessThanOrEqual(255);
    const projected = JSON.parse(result.prompt.split("<inbound_media>\n")[1]!.split("\n</inbound_media>")[0]!);
    expect(projected.map((media: InputMedia) => media.filename)).toEqual(names);
    await result.dispose();
  } finally { await f.close(); }
});

test("Windows device names and unsafe characters are sanitized on every host platform", () => {
  for (const name of ["CON.txt", "NUL .txt", "COM¹.xlsx", "LPT².bin", "CONIN$", "CONOUT$"]) {
    expect(documentBasename(name, "win32")).toBe(`_${name}`);
    expect(documentBasename(name, "linux")).toBe(name);
  }
  expect(documentBasename("report:part?.xlsx", "win32")).toBe("report_part_.xlsx");
  expect(documentBasename("report. ", "win32")).toBe("report_");
});

test("any-document feature preserves metadata limits, photo restrictions and unavailable extraction", () => {
  const binary = (id: string, size: number) => ({ ...ref(id, size), mime_type: "application/octet-stream" });
  validateMediaInput(documentRequest([binary("a", 20 * MiB), binary("b", 20 * MiB)]));
  for (const items of [[binary("a", 20 * MiB + 1)], [...Array.from({ length: 10 }, (_, i) => binary(`m_${i}`, 20 * MiB)), binary("extra", 1)], Array.from({ length: 11 }, (_, i) => binary(`m_${i}`, 1))]) {
    refuses(() => validateMediaInput(documentRequest(items)), "too_large", 413);
  }
  for (const mime_type of ["application/octet-stream", "image/svg+xml", "application/pdf", "text/plain"]) {
    const r = documentRequest([{ ...ref(), kind: "photo", mime_type }]);
    refuses(() => validateMediaInput(r), "unsupported_media_type", 415);
    expect(requestSchema.parse(r).input.conversation[0]!.media![0]!.availability).toBe("unsupported_type");
  }
  const r = documentRequest([binary("a", 5)]);
  r.input.documents = [{ title: "Extracted", text: "untrusted", message_id: "message", media_ref: "a", extraction: "complete" }];
  refuses(() => validateMediaInput(r), "malformed", 400);
  expect(requestSchema.safeParse(r).success).toBe(false);
});
test.each([false, true])("original download is authenticated, lease scoped and stored privately (any-document=%s)", async enabled => {
  const r = request(); let calls = 0;
  if (enabled) r.features!.push(RELAY_MEDIA_ANY_DOCUMENT);
  const f = await fixture((req, res) => {
    calls++; expect(req.url).toBe(`/api/relay/v1/requests/${r.request_id}/media/media_a`);
    expect(req.headers.authorization).toBe("Bearer fixture-credential");
    expect(req.headers["delegatus-relay-lease"]).toBe(r.lease_id);
    expect(req.headers["delegatus-relay-version"]).toBe("1");
    res.writeHead(200, { "content-type": "text/plain", "content-length": 5, "cache-control": "no-store", "content-disposition": "attachment; filename=../../outside.txt" }); res.end("hello");
  });
  try {
    const result = await prepareInboundMedia(f.relay, r, f.directory, options());
    expect(calls).toBe(1); expect(result.files).toHaveLength(1);
    const file = result.files[0]!;
    expect(path.basename(file.path)).toBe(enabled ? "input.txt" : "0.txt");
    expect(await fs.readFile(file.path, "utf8")).toBe("hello");
    expect(path.relative(f.directory, file.path).startsWith("..")).toBe(false);
    expect((await fs.stat(file.path)).mode & 0o777).toBe(0o600);
    expect(result.prompt).toContain("media_a"); expect(result.prompt).toContain(file.path);
    expect(JSON.stringify(r)).not.toContain(f.directory);
    await result.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});
test.each([false, true])("PDF structure is validated and malformed originals removed (any-document=%s)", async enabled => {
  const valid = validPdf();
  const restorePdfWorker = runPdfWorkerUnscoped();
  try { for (const [bytes, accepted] of [
    [valid, true],
    [Buffer.from("%PDF-1.7\n<script>hostile</script>\n%%EOF\n"), false],
    [valid.subarray(0, valid.length - 40), false],
  ] as const) {
    const r = request([ref("media_a", bytes.length)]);
    if (enabled) r.features!.push(RELAY_MEDIA_ANY_DOCUMENT);
    r.input.conversation[0]!.media![0]!.mime_type = enabled ? "Application/PDF" : "application/pdf";
    r.input.conversation[0]!.media![0]!.filename = "input.pdf";
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": "application/pdf", "content-length": bytes.length }); res.end(bytes);
    });
    try {
      if (accepted) {
        const result = await prepareInboundMedia(f.relay, r, f.directory, options());
        expect(result.files).toHaveLength(1); await result.dispose();
      } else {
        await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
        expect(await fs.readdir(f.directory)).toEqual([]);
      }
    } finally { await f.close(); }
  } } finally { restorePdfWorker(); }
});
test.each([false, true])("JPEG and PNG content validation remains enforced (any-document=%s)", async enabled => {
  const sharp = (await import("sharp")).default;
  for (const mime of ["image/png", "image/jpeg"] as const) {
    const image = sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } });
    const valid = await (mime === "image/png" ? image.png() : image.jpeg()).toBuffer();
    for (const [bytes, accepted] of [[valid, true], [valid.subarray(0, 16), false], [Buffer.from("<svg/>"), false]] as const) {
      const r = request([{ ...ref("media_a", bytes.length), mime_type: enabled ? mime.toUpperCase() : mime }]);
      if (enabled) r.features!.push(RELAY_MEDIA_ANY_DOCUMENT);
      const f = await fixture((_req, res) => { res.writeHead(200, { "content-type": mime, "content-length": bytes.length }); res.end(bytes); });
      try {
        if (accepted) { const result = await prepareInboundMedia(f.relay, r, f.directory, options()); expect(result.files).toHaveLength(1); await result.dispose(); }
        else await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
        expect(await fs.readdir(f.directory)).toEqual([]);
      } finally { await f.close(); }
    }
  }
});
test("PDF parsing runs in an owned bounded process and abort terminates it after its start handshake", async () => {
  const f = await fs.mkdtemp(path.join(os.tmpdir(), "relay-pdf-worker-"));
  const filename = path.join(f, "valid.pdf"); await fs.writeFile(filename, validPdf());
  try {
    const workerThreadId = await validatePdfStructure(filename, new AbortController().signal, () => {});
    expect(workerThreadId).not.toBe(process.pid);
    const controller = new AbortController(); let started: number | undefined;
    const pending = validatePdfStructure(filename, controller.signal, () => {}, {
      timeoutMs: 2_000,
      workerStarted: workerId => { started = workerId; controller.abort(new DOMException("fixture cancellation", "AbortError")); },
    });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(started).toBeTypeOf("number"); expect(started).not.toBe(process.pid);
  } finally { await fs.rm(f, { recursive: true, force: true }); }
});
test("PDF memory exhaustion kills only the bounded parser process and removes all originals", async () => {
  if (process.platform !== "linux") return;
  const r = request([ref("media_first", 5), ref("media_bomb", validPdf().length)]);
  r.input.conversation[0]!.media![1]!.mime_type = "application/pdf";
  r.input.conversation[0]!.media![1]!.filename = "input.pdf";
  const f = await fixture((req, res) => {
    const bytes = req.url?.endsWith("media_first") ? Buffer.from("first") : validPdf();
    res.writeHead(200, { "content-type": req.url?.endsWith("media_first") ? "text/plain" : "application/pdf", "content-length": bytes.length });
    res.end(bytes);
  });
  const parentPid = process.pid;
  try {
    await expect(prepareInboundMedia(f.relay, r, f.directory, {
      ...options(), pdfValidation: { workerEntry: path.join(import.meta.dir, "pdfMemoryBomb.fixture.ts"), memoryLimitMb: 96 },
    })).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(process.pid).toBe(parentPid);
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});
test.each([false, true])("stream accepts exact file and total limits without accumulating original buffers (any-document=%s)", async enabled => {
  const r = request(Array.from({ length: 10 }, (_, i) => ref(`media_${i}`, 20 * MiB)));
  const mime = enabled ? "application/octet-stream" : "text/plain";
  if (enabled) { r.features!.push(RELAY_MEDIA_ANY_DOCUMENT); for (const media of r.input.conversation[0]!.media!) media.mime_type = mime; }
  const f = await fixture(async (_req, res) => {
    res.writeHead(200, { "content-type": mime, "content-length": 20 * MiB });
    const chunk = Buffer.alloc(65536, 120);
    for (let i = 0; i < 320; i++) if (!res.write(chunk)) await once(res, "drain");
    res.end();
  });
  try { const result = await prepareInboundMedia(f.relay, r, f.directory, options()); expect(result.files).toHaveLength(10); await result.dispose(); }
  finally { await f.close(); }
});
test("stream byte budgets reset after restarting the real downloader process", async () => {
  let downloads = 0;
  const f = await fixture(async (_req, res) => {
    downloads++;
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 20 * MiB });
    const chunk = Buffer.alloc(65536, 120);
    for (let i = 0; i < 320; i++) if (!res.write(chunk)) await once(res, "drain");
    res.end();
  });
  const script = `import { prepareInboundMedia } from "./src/lib/externalRelay/mediaInput.ts";
    const input = JSON.parse(await Bun.stdin.text());
    const result = await prepareInboundMedia(input.relay, input.request, input.directory, {
      signal: new AbortController().signal, deadlineAt: Date.parse("2099-01-01T00:00:00Z"), authorize: () => {},
    });
    console.log(result.files.length); await result.dispose();`;
  try {
    for (let pass = 0; pass < 2; pass++) {
      const sandbox = path.join(f.directory, `process-${pass}`);
      for (const name of ["home", "config", "state", "tmp"]) await fs.mkdir(path.join(sandbox, name), { recursive: true });
      const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env,
        HOME: path.join(sandbox, "home"), XDG_CONFIG_HOME: path.join(sandbox, "config"), LLV_STATE_DIR: path.join(sandbox, "state"), TMPDIR: path.join(sandbox, "tmp"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
      }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const input = documentRequest(Array.from({ length: 10 }, (_, i) => ({ ...ref(`media_${i}`, 20 * MiB), mime_type: "application/octet-stream" })));
      input.features!.push("relay_history_media", "relay_history_documents", RELAY_MEDIA_VIDEO, "relay_media_large");
      child.stdin.write(JSON.stringify({ relay: f.relay, request: input, directory: f.directory }));
      child.stdin.end();
      const [output, errors, status] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      expect({ status, errors }).toEqual({ status: 0, errors: "" });
      expect(output.trim()).toBe("10");
      expect((await fs.readdir(f.directory)).some(name => name.startsWith("media-"))).toBe(false);
    }
    expect(downloads).toBe(20);
  } finally { await f.close(); }
});
test.each([false, true])("hostile responses preserve errors and delete every partial file (any-document=%s)", async enabled => {
  for (const mode of ["redirect", "missing_length", "oversize", "short", "mime", "html", "revoked", "interrupted", "expired"] as const) {
    const r = request(); const auth = options(); let revoked = false;
    if (enabled) r.features!.push(RELAY_MEDIA_ANY_DOCUMENT);
    auth.authorize = () => { if (revoked) throw new ExternalRelayError("lease_lost", 409); };
    if (mode === "expired") r.input.conversation[0]!.media![0]!.expires_at = "2000-01-01T00:00:00Z";
    const f = await fixture((_req, res) => {
      if (mode === "redirect") { res.writeHead(302, { location: "http://127.0.0.1:1/" }); res.end(); return; }
      if (mode === "revoked") revoked = true;
      const content = mode === "html" ? "<svg>" : "hello";
      res.writeHead(200, { "content-type": mode === "mime" ? "image/svg+xml" : "text/plain", ...(mode === "missing_length" ? {} : { "content-length": mode === "oversize" ? 20 * MiB + 1 : 5 }) });
      if (mode === "interrupted") { res.write("he"); res.destroy(); } else res.end(mode === "short" ? "he" : content);
    });
    try {
      const code = mode === "revoked" ? "lease_lost" : mode === "expired" ? "media_unavailable" : mode === "mime" || mode === "html" ? "unsupported_media_type" : mode === "oversize" ? "too_large" : "malformed";
      const status = mode === "redirect" ? 302 : mode === "revoked" ? 409 : mode === "expired" ? 422 : mode === "mime" || mode === "html" ? 415 : mode === "oversize" ? 413 : 400;
      await expect(prepareInboundMedia(f.relay, r, f.directory, auth)).rejects.toMatchObject({ code, status });
      expect(await fs.readdir(f.directory)).toEqual([]);
    } finally { await f.close(); }
  }
});
test("HTML tags beyond the common tag set are refused across stream chunk boundaries", async () => {
  for (const body of ["<h1>Injected</h1>", "<textarea>Injected</textarea>"]) {
    const r = request([ref("media_first", 2), ref("media_a", Buffer.byteLength(body))]);
    const f = await fixture((req, res) => {
      if (req.url?.endsWith("media_first")) {
        res.writeHead(200, { "content-type": "text/plain", "content-length": 2 }); res.end("ok"); return;
      }
      res.writeHead(200, { "content-type": "text/plain", "content-length": Buffer.byteLength(body) });
      res.write(body.slice(0, 2)); res.end(body.slice(2));
    });
    try {
      await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
      expect(await fs.readdir(f.directory)).toEqual([]);
    } finally { await f.close(); }
  }
});
test("unfinished long HTML tag names remain rejected across a confirmed file-write boundary", async () => {
  const prefix = `<x-${"a".repeat(100)}`;
  const r = request([ref("media_first", 2), ref("media_a", Buffer.byteLength(prefix) + 5)]);
  let allowClose!: () => void;
  const closeAllowed = new Promise<void>(resolve => { allowClose = resolve; });
  let prefixSent!: () => void;
  const prefixReady = new Promise<void>(resolve => { prefixSent = resolve; });
  const f = await fixture(async (req, res) => {
    if (req.url?.endsWith("media_first")) { res.writeHead(200, { "content-type": "text/plain", "content-length": 2 }); res.end("ok"); return; }
    res.writeHead(200, { "content-type": "text/plain", "content-length": Buffer.byteLength(prefix) + 5 });
    res.write(prefix); prefixSent(); await closeAllowed; res.end(">body");
  });
  try {
    const pending = prepareInboundMedia(f.relay, r, f.directory, options());
    await prefixReady;
    const mediaDir = path.join(f.directory, (await fs.readdir(f.directory))[0]!);
    const partialPath = path.join(mediaDir, "1.txt");
    const watcher = watch(mediaDir);
    try {
      await new Promise<void>((resolve, reject) => {
        const onChange = async () => {
          try { if ((await fs.stat(partialPath)).size >= Buffer.byteLength(prefix)) { watcher.close(); resolve(); } }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") reject(error); }
        };
        watcher.on("change", onChange); watcher.on("error", reject); void onChange();
      });
    } finally { watcher.close(); }
    allowClose();
    await expect(pending).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { allowClose(); await f.close(); }
});
test("ordinary inbound text formats remain accepted", async () => {
  for (const [mime, body] of [["text/plain", "hello"], ["text/markdown", "# heading"], ["text/csv", "a,b\n1,2"], ["application/json", "{\"ok\":true}"]] as const) {
    const r = request([ref("media_a", Buffer.byteLength(body))]);
    r.input.conversation[0]!.media![0]!.mime_type = mime;
    const f = await fixture((_req, res) => {
      res.writeHead(200, { "content-type": mime, "content-length": Buffer.byteLength(body) }); res.end(body);
    });
    try { const result = await prepareInboundMedia(f.relay, r, f.directory, options()); expect(result.files).toHaveLength(1); await result.dispose(); }
    finally { await f.close(); }
  }
});
test.each(["revoked", "aborted"] as const)("%s during an active stream removes the partial file and earlier originals", async mode => {
  const r = request([ref("media_first", 5), ref("media_second", 20 * MiB)]);
  const controller = new AbortController();
  let signalChunk!: () => void, releaseServer!: () => void;
  const chunkSeen = new Promise<void>(resolve => { signalChunk = resolve; });
  const allowMore = new Promise<void>(resolve => { releaseServer = resolve; });
  const auth = { ...options(), signal: controller.signal, authorize: () => {} };
  let bytesSent = 0, activeChecksAfterRevocation = 0;
  const f = await fixture(async (req, res) => {
    const refId = req.url?.split("/").pop();
    if (refId === "media_first") { res.writeHead(200, { "content-type": "text/plain", "content-length": 5 }); res.end("first"); return; }
    res.writeHead(200, { "content-type": "text/plain", "content-length": 20 * MiB });
    const chunk = Buffer.alloc(65536, 120);
    res.write(chunk); bytesSent += chunk.length;
    signalChunk();
    await allowMore;
    for (let i = 1; i < 320 && !res.destroyed; i++) {
      const writable = res.write(chunk); bytesSent += chunk.length;
      if (!writable) await new Promise<void>(resolve => {
        const done = () => { res.off("drain", done); res.off("close", done); resolve(); };
        res.once("drain", done); res.once("close", done);
      });
    }
    if (!res.destroyed) res.end();
  });
  try {
    const pending = prepareInboundMedia(f.relay, r, f.directory, auth);
    await chunkSeen;
    const mediaDir = path.join(f.directory, (await fs.readdir(f.directory))[0]!);
    const partialPath = path.join(mediaDir, "1.txt");
    const watcher = watch(mediaDir);
    try {
      await new Promise<void>((resolve, reject) => {
        const onChange = async () => {
          try { if ((await fs.stat(partialPath)).size >= 65536) { watcher.close(); resolve(); } }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") reject(error); }
        };
        watcher.on("change", onChange);
        watcher.on("error", reject);
        void onChange();
      });
    } finally { watcher.close(); }
    if (mode === "revoked") auth.authorize = () => { activeChecksAfterRevocation++; throw new ExternalRelayError("lease_lost", 409); };
    else controller.abort(new Error("cancelled"));
    releaseServer();
    await expect(pending).rejects.toBeDefined();
    if (mode === "revoked") expect(activeChecksAfterRevocation).toBeGreaterThan(0);
    expect(bytesSent).toBeLessThan(20 * MiB);
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { controller.abort(); releaseServer(); await f.close(); }
});
test("service download refusals preserve each authenticated error status and code", async () => {
  for (const [status, code] of [[400, "malformed"], [401, "unauthorized"], [404, "not_found"], [409, "lease_lost"], [413, "too_large"], [415, "unsupported_media_type"], [422, "media_unavailable"], [429, "rate_limited"]] as const) {
    const f = await fixture((_req, res) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify({ error: { code, retry_after_s: 1 } })); });
    try { await expect(prepareInboundMedia(f.relay, request(), f.directory, options())).rejects.toMatchObject({ code, status }); expect(await fs.readdir(f.directory)).toEqual([]); }
    finally { await f.close(); }
  }
});
test("unavailable refs stay visible without a download; cancellation sends nothing", async () => {
  const r = request(); Object.assign(r.input.conversation[0]!.media![0]!, { availability: "protected", byte_size: undefined, mime_type: undefined, expires_at: undefined });
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.end(); });
  try {
    const result = await prepareInboundMedia(f.relay, r, f.directory, options()); expect(result.files).toEqual([]); expect(result.prompt).toContain("protected"); expect(calls).toBe(0); await result.dispose();
    const abort = new AbortController(); abort.abort();
    await expect(prepareInboundMedia(f.relay, request(), f.directory, { ...options(), signal: abort.signal })).rejects.toBeDefined();
    expect(calls).toBe(0); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("Claude image input spools a native stream-json frame and preserves image bytes across chunk boundaries", async () => {
  const f = await fixture((_req, res) => { res.end(); });
  try {
    const image = path.join(f.directory, "image.png");
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const bytes = Buffer.concat([png, Buffer.alloc(98305 - png.length)]); await fs.writeFile(image, bytes);
    const input = await writeInboundAgentInput([{ ref: "photo", path: image, kind: "photo", mime_type: "image/png" }], "Read the attached photo", f.directory, new AbortController().signal, () => {});
    const frame = JSON.parse(await fs.readFile(input!, "utf8"));
    expect(frame).toMatchObject({ type: "user", message: { role: "user", content: [{ type: "text", text: "Read the attached photo" }, { type: "image", source: { type: "base64", media_type: "image/png" } }] } });
    expect(Buffer.from(frame.message.content[1].source.data, "base64")).toEqual(bytes);
    expect((await fs.stat(input!)).mode & 0o777).toBe(0o600);
  } finally { await f.close(); }
});

test("Claude previews bound noisy large images, preserve originals and emit decodable JPEG", async () => {
  const f = await fixture((_req, res) => { res.end(); });
  try {
    const sharp = (await import("sharp")).default;
    const pixels = Buffer.alloc(2048 * 2048 * 3);
    let seed = 17;
    for (let i = 0; i < pixels.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[i] = seed & 255; }
    const original = await sharp(pixels, { raw: { width: 2048, height: 2048, channels: 3 } }).png().toBuffer();
    const filename = path.join(f.directory, "large.png"); await fs.writeFile(filename, original);
    const input = await writeInboundAgentInput([{ ref: "large", path: filename, kind: "photo", mime_type: "image/png" }], "Read image", f.directory, options().signal, () => {});
    const source = JSON.parse(await fs.readFile(input!, "utf8")).message.content[1].source;
    expect(source.media_type).toBe("image/jpeg");
    const preview = Buffer.from(source.data, "base64");
    expect(preview.length).toBeLessThanOrEqual(MiB);
    const metadata = await sharp(preview).metadata();
    expect(metadata.width).toBeLessThanOrEqual(1568); expect(metadata.height).toBeLessThanOrEqual(1568);
    await sharp(preview).stats();
    expect(await fs.readFile(filename)).toEqual(original);
  } finally { await f.close(); }
});

test.each([1, 10])("valid escaped relay context reaches Claude with %s photos", async count => {
  const f = await fixture((_req, res) => { res.end(); });
  try {
    const sharp = (await import("sharp")).default;
    const bytes = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const image = path.join(f.directory, "image.png"); await fs.writeFile(image, bytes);
    const r = richRequest(); r.features!.push("requester_context", "relay_media_in");
    const message = r.input.conversation[0]!;
    r.input.conversation = Array.from({ length: 30 }, (_, i) => ({ ...message, id: `history_${i}`, text: '"'.repeat(10000) }));
    const trigger = r.input.conversation[29]!; r.input.respond_to = trigger.id;
    trigger.media = Array.from({ length: count }, (_, i) => ({ ref: `photo_${i}`, kind: "photo", availability: "ready", mime_type: "image/png", byte_size: bytes.length, expires_at: "2099-01-01T00:00:00Z" }));
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(MiB);
    const parsed = requestSchema.parse(r);
    const prompt = answerPrompt(parsed, "claude");
    expect(Buffer.byteLength(prompt)).toBeLessThan(MiB);
    expect(Buffer.byteLength(JSON.stringify({ type: "text", text: prompt }))).toBeGreaterThan(MiB);
    const files = validateMediaInput(parsed).map(media => ({ ref: media.ref, path: image, kind: media.kind, mime_type: media.mime_type! }));
    const input = await writeInboundAgentInput(files, prompt, f.directory, options().signal, () => {});
    const frame = JSON.parse(await fs.readFile(input!, "utf8"));
    expect(frame.message.content[0]).toEqual({ type: "text", text: prompt });
    expect(frame.message.content).toHaveLength(count + 1);
    for (const item of frame.message.content.slice(1)) expect(Buffer.from(item.source.data, "base64")).toEqual(bytes);
    expect((await fs.stat(input!)).size).toBeLessThan(16 * MiB);
  } finally { await f.close(); }
});

test("a ten-photo album shares the native frame with a full escaped claim context", async () => {
  const sharp = (await import("sharp")).default;
  const pixels = Buffer.alloc(1200 * 1200 * 3);
  let seed = 17;
  for (let i = 0; i < pixels.length; i++) { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; pixels[i] = seed & 255; }
  const bytes = await sharp(pixels, { raw: { width: 1200, height: 1200, channels: 3 } }).jpeg({ quality: 80 }).toBuffer();
  expect(bytes.length).toBeGreaterThan(900_000); expect(bytes.length).toBeLessThan(MiB);
  let downloads = 0;
  const f = await fixture((_req, res) => {
    downloads++;
    res.writeHead(200, { "content-type": "image/jpeg", "content-length": bytes.length }); res.end(bytes);
  });
  try {
    const r = richRequest(); r.features!.push("requester_context", "relay_media_in");
    const message = r.input.conversation[0]!;
    r.input.conversation = Array.from({ length: 60 }, (_, i) => ({ ...message, id: `history_${i}`, text: "<".repeat(16000) }));
    const trigger = r.input.conversation[59]!; r.input.respond_to = trigger.id;
    trigger.media = Array.from({ length: 10 }, (_, i) => ({ ref: `photo_${i}`, kind: "photo", availability: "ready", mime_type: "image/jpeg", byte_size: bytes.length, expires_at: "2099-01-01T00:00:00Z" }));
    expect(Buffer.byteLength(JSON.stringify(r))).toBeLessThan(MiB);
    const parsed = requestSchema.parse(r);
    const inbound = await prepareInboundMedia(f.relay, parsed, f.directory, options());
    try {
      const prompt = answerPrompt(parsed, "claude") + "\n" + inbound.prompt;
      expect(Buffer.byteLength(JSON.stringify({ type: "text", text: prompt }))).toBeGreaterThan(6 * MiB);
      const input = await writeInboundAgentInput(inbound.files, prompt, f.directory, options().signal, () => {});
      const stat = await fs.stat(input!);
      expect(stat.size).toBeGreaterThan(16 * MiB); expect(stat.size).toBeLessThanOrEqual(32 * MiB);
      const frame = JSON.parse(await fs.readFile(input!, "utf8"));
      expect(frame.message.content[0]).toEqual({ type: "text", text: prompt });
      expect(frame.message.content).toHaveLength(11);
      for (const item of frame.message.content.slice(1)) expect(Buffer.from(item.source.data, "base64")).toEqual(bytes);
      for (const file of inbound.files) expect(await fs.readFile(file.path)).toEqual(bytes);
      expect(downloads).toBe(10);
      await fs.unlink(input!);
    } finally { await inbound.dispose(); }
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("image count, escaped frame budget and revocation refuse before a frame survives", async () => {
  const f = await fixture((_req, res) => { res.end(); });
  try {
    const sharp = (await import("sharp")).default;
    const image = path.join(f.directory, "image.png");
    await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toFile(image);
    const file = { ref: "image", path: image, kind: "photo" as const, mime_type: "image/png" };
    await expect(writeInboundAgentInput(Array.from({ length: 11 }, () => file), "Read", f.directory, options().signal, () => {})).rejects.toMatchObject({ code: "too_large", status: 413 });
    await expect(writeInboundAgentInput([file], "\u0000".repeat(Math.ceil(32 * MiB / 6)), f.directory, options().signal, () => {})).rejects.toMatchObject({ code: "too_large", status: 413 });
    let live = true;
    const pending = writeInboundAgentInput([file], "Read", f.directory, options().signal, () => {
      if (!live) throw new ExternalRelayError("lease_lost", 409);
    });
    live = false;
    await expect(pending).rejects.toMatchObject({ code: "lease_lost", status: 409 });
    expect(await fs.readdir(f.directory)).toEqual(["image.png"]);
  } finally { await f.close(); }
});

test("ten exact-size native images share the exact frame budget with text after restarting the writer process", async () => {
  const f = await fixture((_req, res) => { res.end(); });
  try {
    const sharp = (await import("sharp")).default;
    const png = await sharp({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
    const bytes = Buffer.concat([png, Buffer.alloc(MiB - png.length)]);
    const image = path.join(f.directory, "image.png"); await fs.writeFile(image, bytes);
    const files = Array.from({ length: 10 }, (_, i) => ({ ref: `image_${i}`, path: image, kind: "photo" as const, mime_type: "image/png" }));
    const script = `import fs from "node:fs/promises";
      import { writeInboundAgentInput } from "./src/lib/externalRelay/mediaInput.ts";
      const { files, directory } = JSON.parse(await Bun.stdin.text());
      const empty = await writeInboundAgentInput(files, "", directory, new AbortController().signal, () => {});
      const overhead = (await fs.stat(empty)).size;
      await fs.unlink(empty);
      const prompt = "x".repeat(32 * 1024 * 1024 - overhead);
      const input = await writeInboundAgentInput(files, prompt, directory, new AbortController().signal, () => {});
      const frame = JSON.parse(await fs.readFile(input, "utf8"));
      const original = await fs.readFile(files[0].path);
      if (frame.message.content[0].text !== prompt || frame.message.content.length !== 11
        || frame.message.content.slice(1).some(image => !Buffer.from(image.source.data, "base64").equals(original))) process.exit(2);
      const stat = await fs.stat(input);
      await fs.unlink(input);
      try {
        await writeInboundAgentInput(files, prompt + "x", directory, new AbortController().signal, () => {});
        process.exit(3);
      } catch (error) { if (error.code !== "too_large" || error.status !== 413) throw error; }
      if ((await fs.readdir(directory)).length) process.exit(4);
      console.log(JSON.stringify({ count: frame.message.content.length - 1, bytes: stat.size, mode: stat.mode & 0o777 }));`;
    for (let pass = 0; pass < 2; pass++) {
      const sandbox = path.join(f.directory, `writer-${pass}`);
      for (const name of ["home", "config", "state", "tmp", "run"]) await fs.mkdir(path.join(sandbox, name), { recursive: true });
      const child = Bun.spawn([process.execPath, "-e", script], { env: { ...process.env,
        HOME: path.join(sandbox, "home"), XDG_CONFIG_HOME: path.join(sandbox, "config"), LLV_STATE_DIR: path.join(sandbox, "state"), TMPDIR: path.join(sandbox, "tmp"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
      }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      const completed = Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      await child.stdin.write(JSON.stringify({ files, directory: path.join(sandbox, "run") }));
      await child.stdin.end();
      const [output, errors, status] = await completed;
      expect({ status, errors }).toEqual({ status: 0, errors: "" });
      const result = JSON.parse(output);
      expect(result.count).toBe(10); expect(result.bytes).toBe(32 * MiB); expect(result.mode).toBe(0o600);
    }
  } finally { await f.close(); }
});

test("an eleventh ref or excess aggregate bytes sends no download", async () => {
  let downloads = 0;
  const f = await fixture((_req, res) => { downloads++; res.end(); });
  try {
    for (const items of [Array.from({ length: 11 }, (_, i) => ref(`media_${i}`)),
      [...Array.from({ length: 10 }, (_, i) => ref(`media_${i}`, 20 * MiB)), ref("extra", 1)]]) {
      await expect(prepareInboundMedia(f.relay, request(items), f.directory, options())).rejects.toMatchObject({ code: "too_large", status: 413 });
    }
    const full = request(Array.from({ length: 10 }, (_, i) => ref(`media_${i}`, 20 * MiB)));
    full.features!.push("relay_history_media", "relay_history_documents", RELAY_MEDIA_VIDEO, "relay_media_large");
    full.input.conversation.unshift({ ...full.input.conversation[0]!, id: "history", media: [ref("extra", 1)] });
    await expect(prepareInboundMedia(f.relay, full, f.directory, options())).rejects.toMatchObject({ code: "too_large", status: 413 });
    expect(downloads).toBe(0); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("trigger refs precede the direct parent and document extraction accepts exact scalar limits", () => {
  const r = request([ref("trigger_ref", 20 * MiB)]);
  r.input.conversation[0]!.reply_to = "parent";
  r.input.conversation.unshift({ id: "parent", author: { key: "parent_person", name: "Person", self: false }, sent_at: "2026-10-17T11:59:00Z", text: "Earlier file", reply_to: null, media: [ref("parent_ref", 20 * MiB)] });
  r.input.documents = [{ title: "Trigger", message_id: "message", media_ref: "trigger_ref", extraction: "truncated", text: "😀".repeat(16000) }, { title: "Parent", message_id: "parent", media_ref: "parent_ref", extraction: "complete", text: "x".repeat(16000) }];
  expect(validateMediaInput(requestSchema.parse(r)).map(media => media.ref)).toEqual(["trigger_ref", "parent_ref"]);
});

test("download rejects hostile route, credential and lease inputs before emitting a request", async () => {
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.end(); });
  try {
    const r = request();
    for (const changes of [{ request: "../other" }, { ref: "../other" }, { ref: "photo?token=example" }, { lease: "" }, { lease: "lease\r\nHeader: value" }, { credential: "" }]) {
      await expect(relayDownloadMedia(f.relay.api_base, changes.request ?? r.request_id, changes.lease ?? r.lease_id, changes.ref ?? "media_a", changes.credential ?? f.relay.credential,
        async () => {}, { signal: new AbortController().signal, beforeSend: () => {} })).rejects.toMatchObject({ code: "malformed", status: 400 });
    }
    expect(calls).toBe(0);
    let live = true;
    const pending = relayDownloadMedia(f.relay.api_base, r.request_id, r.lease_id, "media_a", f.relay.credential, async () => {}, {
      signal: new AbortController().signal, beforeSend: () => { if (!live) throw new ExternalRelayError("lease_lost", 409); },
    });
    live = false;
    await expect(pending).rejects.toMatchObject({ code: "lease_lost", status: 409 });
    expect(calls).toBe(0);
  } finally { await f.close(); }
});

test("a later failed original removes previously downloaded files and a retry starts with its own byte budget", async () => {
  let failSecond = true;
  const f = await fixture((req, res) => {
    const bad = failSecond && req.url?.endsWith("media_b");
    res.writeHead(200, { "content-type": bad ? "image/svg+xml" : "text/plain", "content-length": 5 }); res.end("hello");
  });
  try {
    const r = request([ref("media_a"), ref("media_b")]);
    await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    expect(await fs.readdir(f.directory)).toEqual([]);
    failSecond = false;
    const retry = await prepareInboundMedia(f.relay, r, f.directory, options());
    expect(retry.files.map(file => file.ref)).toEqual(["media_a", "media_b"]);
    await retry.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test.each(["mismatch", "decode", "executable", "archive"])("skipping a refused item preserves a passing peer and removes refused bytes (%s)", async mode => {
  const bytes = mode === "decode" ? Buffer.from([137,80,78,71,13,10,26,10,0])
    : Buffer.from(mode === "executable" ? "MZbinary" : mode === "archive" ? "PKbinary" : "hello");
  const mime = mode === "decode" ? "image/png" : "text/plain";
  const r = request([{ ...ref("bad", bytes.length), mime_type: mime }, ref("good")]);
  const f = await fixture((req, res) => {
    const bad = req.url!.endsWith("/bad"); const body = bad ? bytes : Buffer.from("hello");
    res.writeHead(200, { "content-type": bad && mode === "mismatch" ? "video/mp4" : bad ? mime : "text/plain", "content-length": body.length }); res.end(body);
  });
  try {
    const result = await prepareInboundMedia(f.relay, r, f.directory, { ...options(), skipRejected: true });
    expect(result.files.map(file => file.ref)).toEqual(["good"]);
    expect(await fs.readFile(result.files[0]!.path, "utf8")).toBe("hello");
    const stat = await fs.stat(result.files[0]!.path);
    expect(result.files[0]!.snapshot).toEqual({ dev: stat.dev, ino: stat.ino, size: stat.size,
      sha256: createHash("sha256").update("hello").digest("hex") });
    const media = JSON.parse(result.prompt.split("<inbound_media>\n")[1]!.split("\n</inbound_media>")[0]!);
    expect(media[0]).toMatchObject({ ref: "bad", readable: false, reason: "unsupported_media_type" });
    expect(media[0]).not.toHaveProperty("local_path");
    expect((await fs.readdir(path.dirname(result.files[0]!.path))).length).toBe(1);
    await result.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("skip mode keeps malformed metadata and custody loss decisive", async () => {
  let calls = 0, authorized = true;
  const f = await fixture((_req, res) => {
    calls++; authorized = false;
    res.writeHead(200, { "content-type": "video/mp4", "content-length": 5 }); res.end("hello");
  });
  try {
    const malformed = request([{ ...ref(), mime_type: "image/gif", filename: "../escape" }]);
    const changed = { ...options(), skipRejected: true, authorize: () => { if (!authorized) throw new ExternalRelayError("lease_lost", 409); } };
    await expect(prepareInboundMedia(f.relay, malformed, f.directory, changed)).rejects.toMatchObject({ code: "malformed" });
    expect(calls).toBe(0);
    await expect(prepareInboundMedia(f.relay, request(), f.directory, changed)).rejects.toMatchObject({ code: "lease_lost" });
    expect(calls).toBe(1); expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test.each(["image/gif", "video/mp4", "application/zip", "application/x-msdownload", "oversize"])("claim policy refusal stays unavailable through reparsing and seed admission (%s)", mode => {
  const r = request([{ ...ref("refused", mode === "oversize" ? 20 * MiB + 1 : 5), mime_type: mode === "oversize" ? "text/plain" : mode }]);
  const parsed = requestSchema.parse(r);
  const media = parsed.input.conversation[0]!.media![0]!;
  expect(media.availability).toBe(mode === "oversize" ? "too_large" : "unsupported_type");
  expect(requestSchema.parse(parsed)).toEqual(parsed);
  expect(validateMediaInput(parsed)).toEqual([media]);
  expect(admittedSeedMedia(parsed, { seed_media_refs: [media.ref] })).toBe(false);
  for (const changed of [{ filename: "../escape" }, { ref: "../escape" }, { byte_size: 0 }, { expires_at: undefined }]) {
    const malformed = structuredClone(r); Object.assign(malformed.input.conversation[0]!.media![0]!, changed);
    expect(requestSchema.safeParse(malformed).success).toBe(false);
  }
});

const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const projectedMedia = (prompt: string) => JSON.parse(prompt.split("<inbound_media>\n")[1]!.split("\n</inbound_media>")[0]!) as (InputMedia & { local_path?: string; readable?: false; reason?: string })[];

test("an opaque document served as application/octet-stream downloads with its listed type", async () => {
  const bytes = Buffer.from([80, 75, 3, 4, 20, 0, 255]);
  const media = { ...ref("media_a", bytes.length), mime_type: XLSX, filename: "budget.xlsx" };
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.writeHead(200, { "content-type": "application/octet-stream", "content-length": bytes.length }); res.end(bytes); });
  try {
    const r = documentRequest([media]);
    r.input.documents = [{ title: "budget.xlsx", text: "", message_id: "message", media_ref: "media_a", extraction: "unavailable" }];
    const result = await prepareInboundMedia(f.relay, requestSchema.parse(r), f.directory, options());
    expect(result.files).toMatchObject([{ ref: "media_a", kind: "document", mime_type: XLSX }]);
    expect(path.basename(result.files[0]!.path)).toBe("budget.xlsx");
    expect(await fs.readFile(result.files[0]!.path)).toEqual(bytes);
    expect(projectedMedia(result.prompt)[0]).toMatchObject({ mime_type: XLSX, local_path: result.files[0]!.path });
    await result.dispose(); expect(await fs.readdir(f.directory)).toEqual([]);
    expect(calls).toBe(1);
  } finally { await f.close(); }
});

test.each([
  ["image/png", "diagram.png"],
  ["application/pdf", "paper.pdf"],
  ["text/plain", "notes.txt"],
  ["video/mp4", "clip.mp4"],
])("a %s document answered with application/octet-stream is still refused", async (mime, filename) => {
  let calls = 0;
  const f = await fixture((_req, res) => { calls++; res.writeHead(200, { "content-type": "application/octet-stream", "content-length": 5 }); res.end("bytes"); });
  try {
    const r = documentRequest([{ ...ref("media_a", 5), mime_type: mime, filename }]);
    if (mime === "video/mp4") r.features!.push(RELAY_MEDIA_VIDEO);
    await expect(prepareInboundMedia(f.relay, r, f.directory, options())).rejects.toMatchObject({ code: "unsupported_media_type", status: 415 });
    const skipped = await prepareInboundMedia(f.relay, r, f.directory, { ...options(), skipRejected: true });
    expect(skipped.files).toEqual([]);
    expect(skipped.skipped).toEqual([{ ref: "media_a", reason: "unsupported_media_type" }]);
    expect(projectedMedia(skipped.prompt)[0]).toMatchObject({ readable: false, reason: "unsupported_media_type" });
    await skipped.dispose();
    expect(calls).toBe(2);
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});

test("without file access only images and extracted documents are downloaded", async () => {
  const png = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "red" } }).png().toBuffer();
  const items: Record<string, { mime: string; served: string; bytes: Buffer; filename: string }> = {
    media_png: { mime: "image/png", served: "image/png", bytes: png, filename: "diagram.png" },
    media_pdf: { mime: "application/pdf", served: "application/pdf", bytes: validPdf(), filename: "paper.pdf" },
    media_text: { mime: "text/plain", served: "text/plain", bytes: Buffer.from("notes"), filename: "notes.txt" },
    media_xlsx: { mime: XLSX, served: "application/octet-stream", bytes: Buffer.from([80, 75, 3, 4]), filename: "budget.xlsx" },
    media_extracted: { mime: "application/pdf", served: "application/pdf", bytes: validPdf(), filename: "extracted.pdf" },
  };
  const r = documentRequest(Object.entries(items).map(([id, item]) => ({ ...ref(id, item.bytes.length), mime_type: item.mime, filename: item.filename })));
  r.input.documents = [
    { title: "extracted.pdf", text: "Extracted text", message_id: "message", media_ref: "media_extracted", extraction: "truncated" },
    { title: "paper.pdf", text: "", message_id: "message", media_ref: "media_pdf", extraction: "unavailable" },
    { title: "budget.xlsx", text: "", message_id: "message", media_ref: "media_xlsx", extraction: "unavailable" },
  ];
  const downloads: string[] = [];
  const f = await fixture((req, res) => {
    const id = req.url!.split("/").at(-1)!; downloads.push(id);
    const item = items[id]!;
    res.writeHead(200, { "content-type": item.served, "content-length": item.bytes.length }); res.end(item.bytes);
  });
  const restorePdfWorker = runPdfWorkerUnscoped();
  try {
    const parsed = requestSchema.parse(r);
    const restricted = await prepareInboundMedia(f.relay, parsed, f.directory, { ...options(), fileAccess: false });
    expect(downloads).toEqual(["media_png", "media_extracted"]);
    expect(restricted.files.map(file => file.ref)).toEqual(["media_png", "media_extracted"]);
    expect(restricted.skipped).toEqual(["media_pdf", "media_text", "media_xlsx"].map(id => ({ ref: id, reason: "no_file_access" })));
    for (const item of projectedMedia(restricted.prompt)) {
      if (item.ref === "media_png" || item.ref === "media_extracted") expect(item.local_path).toBeString();
      else { expect(item).toMatchObject({ readable: false, reason: "no_file_access" }); expect(item).not.toHaveProperty("local_path"); }
    }
    await restricted.dispose();
    downloads.length = 0;
    const local = await prepareInboundMedia(f.relay, parsed, f.directory, options());
    expect(downloads).toEqual(Object.keys(items));
    expect(local.skipped).toEqual([]);
    expect(projectedMedia(local.prompt).every(item => typeof item.local_path === "string")).toBe(true);
    await local.dispose();
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { restorePdfWorker(); await f.close(); }
});

test("without file access at most ten images download, in admitted order; later ones are listed as image_limit", async () => {
  const png = await (await import("sharp")).default({ create: { width: 2, height: 2, channels: 3, background: "blue" } }).png().toBuffer();
  const pngs = (prefix: string) => Array.from({ length: 4 }, (_, item) => ({ ...ref(`${prefix}_${item}`, png.length), mime_type: "image/png", filename: `${prefix}_${item}.png` }));
  // Four PNG documents on the trigger and on each of three history messages: sixteen images.
  const r = request(pngs("trigger"));
  r.features!.push("relay_history_media", "relay_history_documents");
  const template = r.input.conversation[0]!;
  r.input.conversation = [...[0, 1, 2].map(index => ({ ...template, id: `message_history_${index}`, text: `History ${index}`,
    sent_at: `2026-10-17T11:00:0${index}Z`, media: pngs(`history_${index}`) })), template];
  const downloads: string[] = [];
  const f = await fixture((req, res) => {
    downloads.push(req.url!.split("/").at(-1)!);
    res.writeHead(200, { "content-type": "image/png", "content-length": png.length }); res.end(png);
  });
  const ordered = [...pngs("trigger"), ...pngs("history_2"), ...pngs("history_1"), ...pngs("history_0")].map(item => item.ref);
  try {
    const restricted = await prepareInboundMedia(f.relay, r, f.directory, { ...options(), skipRejected: true, fileAccess: false });
    expect(downloads).toEqual(ordered.slice(0, 10));
    expect(restricted.files.map(file => file.ref)).toEqual(ordered.slice(0, 10));
    expect(restricted.skipped).toEqual(ordered.slice(10).map(id => ({ ref: id, reason: "image_limit" })));
    const listed = projectedMedia(restricted.prompt);
    expect(listed.map(item => item.ref)).toEqual(ordered);
    for (const item of listed.slice(10)) { expect(item).toMatchObject({ readable: false, reason: "image_limit" }); expect(item).not.toHaveProperty("local_path"); }
    // Native input takes every downloaded image without refusing the turn.
    const input = await writeInboundAgentInput(restricted.files, "Read these", f.directory, new AbortController().signal, () => {});
    expect(input).toBeString();
    const content = JSON.parse(await fs.readFile(input!, "utf8")).message.content as { type: string }[];
    expect(content.filter(block => block.type === "image")).toHaveLength(10);
    await fs.rm(input!);
    await restricted.dispose();
    // A local owner run reads every original by path: all sixteen download.
    downloads.length = 0;
    const local = await prepareInboundMedia(f.relay, r, f.directory, { ...options(), skipRejected: true });
    expect(downloads).toEqual(ordered);
    expect(local.skipped).toEqual([]);
    await local.dispose();
    expect(await fs.readdir(f.directory)).toEqual([]);
  } finally { await f.close(); }
});
