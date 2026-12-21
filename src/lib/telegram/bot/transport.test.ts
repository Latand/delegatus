import { afterAll, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import util from "node:util";

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-telegram-bot-transport-"));
const OLD_STATE = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = path.join(SANDBOX, "state");

const { createBotApiTransport, removeBotToken, saveBotToken, scrubTokenText, storedBotId, telegramBotTokenPath, withStoredBotToken } = await import("./transport");
const { UnsafeTelegramSessionError } = await import("../sessionStore");
const { fakeBotToken } = await import("./fakeTransport");

const TOKEN = fakeBotToken();
const TOKEN_TAIL = TOKEN.slice(TOKEN.indexOf(":") + 1);

beforeEach(() => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
});
afterAll(() => {
  if (OLD_STATE === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = OLD_STATE;
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

test("token never serialised: the transport exposes only call and download, and stringifies to nothing", () => {
  const transport = createBotApiTransport(TOKEN, async () => jsonResponse({ ok: true, result: true }));
  expect(Object.keys(transport)).toEqual(["call", "download"]);
  expect(JSON.stringify(transport)).toBe("{}");
  const inspected = util.inspect(transport, { depth: 10, showHidden: true });
  expect(inspected).not.toContain(TOKEN_TAIL);
  expect(inspected).not.toContain(TOKEN);
  expect(String(transport)).not.toContain(TOKEN_TAIL);
});

test("the token reaches only the request URL, and a successful answer passes through", async () => {
  const seen: Array<{ url: string; body: unknown }> = [];
  const transport = createBotApiTransport(TOKEN, async (url, init) => {
    seen.push({ url, body: JSON.parse(String(init.body)) });
    return jsonResponse({ ok: true, result: { id: 4242424, is_bot: true } });
  });
  const result = await transport.call("getMe", { probe: 1 });
  expect(result).toEqual({ ok: true, result: { id: 4242424, is_bot: true } });
  expect(seen).toEqual([{ url: `https://api.telegram.org/bot${TOKEN}/getMe`, body: { probe: 1 } }]);
});

test("a file download reaches the file endpoint with the token only in the URL and returns the bytes", async () => {
  const seen: Array<{ url: string; method: string | undefined }> = [];
  const bytes = Uint8Array.from([0xff, 0xd8, 0xff, 1, 2, 3]);
  const transport = createBotApiTransport(TOKEN, async (url, init) => {
    seen.push({ url, method: init.method });
    return new Response(bytes, { headers: { "content-type": "image/jpeg" } });
  });
  const result = await transport.download!("profile_photos/file_7.jpg", { maxBytes: 1024 });
  expect(result).toEqual({ ok: true, bytes, contentType: "image/jpeg" });
  expect(seen).toEqual([{ url: `https://api.telegram.org/file/bot${TOKEN}/profile_photos/file_7.jpg`, method: "GET" }]);
  expect(JSON.stringify(result)).not.toContain(TOKEN_TAIL);
});

test("a file download refuses a path that could leave the file root, without a request", async () => {
  let requests = 0;
  const transport = createBotApiTransport(TOKEN, async () => { requests += 1; return new Response("x"); });
  for (const filePath of ["../getMe", "photos/../../x.jpg", "https://example.test/x.jpg", "photos/x.jpg?y=1", "", "/photos/x.jpg", "photos//x.jpg"]) {
    expect(await transport.download!(filePath, { maxBytes: 1024 })).toEqual({ ok: false, kind: "http", status: 400 });
  }
  expect(requests).toBe(0);
});

test("a file download over its byte bound stops reading, by declared length or by the stream itself", async () => {
  let cancelled = false;
  const declared = createBotApiTransport(TOKEN, async () => new Response(new Uint8Array(10), { headers: { "content-length": "4096" } }));
  expect(await declared.download!("photos/a.jpg", { maxBytes: 1024 })).toEqual({ ok: false, kind: "too_large", status: 200 });
  const streamed = createBotApiTransport(TOKEN, async () => new Response(new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(512)); },
    cancel() { cancelled = true; },
  })));
  expect(await streamed.download!("photos/a.jpg", { maxBytes: 1024 })).toEqual({ ok: false, kind: "too_large", status: 200 });
  expect(cancelled).toBe(true);
});

test("a refused or failed file download comes back as a status or a bare code, never the URL", async () => {
  const refusedDownload = createBotApiTransport(TOKEN, async () => new Response("Not Found", { status: 404 }));
  expect(await refusedDownload.download!("photos/a.jpg", { maxBytes: 1024 })).toEqual({ ok: false, kind: "http", status: 404 });
  const thrown = createBotApiTransport(TOKEN, async (url) => { throw Object.assign(new Error(`fetch failed for ${url}`), { code: "ECONNRESET" }); });
  const failed = await thrown.download!("photos/a.jpg", { maxBytes: 1024 });
  expect(failed).toEqual({ ok: false, kind: "network_failed", status: null });
  const unreachable = createBotApiTransport(TOKEN, async (url) => { throw Object.assign(new Error(`fetch failed for ${url}`), { code: "ENOTFOUND" }); });
  expect(await unreachable.download!("photos/a.jpg", { maxBytes: 1024 })).toEqual({ ok: false, kind: "unreachable", status: null });
  const slow = createBotApiTransport(TOKEN, (_url, init) => new Promise((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
  }));
  expect(await slow.download!("photos/a.jpg", { maxBytes: 1024, timeoutMs: 5 })).toEqual({ ok: false, kind: "timed_out", status: null });
});

test("photo uploads use multipart form data with attach names and JSON fields", async () => {
  let fields: FormData | null = null;
  const transport = createBotApiTransport(TOKEN, async (_url, init) => {
    expect(init.headers).toBeUndefined();
    fields = init.body as FormData;
    return jsonResponse({ ok: true, result: [{ message_id: 1, date: 1 }, { message_id: 2, date: 1 }] });
  });
  const media = JSON.stringify([{ type: "photo", media: "attach://photo0" }, { type: "photo", media: "attach://photo1" }]);
  await transport.call("sendMediaGroup", { chat_id: -1001, media, reply_parameters: { message_id: 9 }, photo0: new Blob([Uint8Array.from([1])], { type: "image/jpeg" }), photo1: new Blob([Uint8Array.from([2])], { type: "image/png" }) });
  expect(fields).toBeInstanceOf(FormData);
  expect(fields!.get("chat_id")).toBe("-1001");
  expect(fields!.get("media")).toBe(media);
  expect(fields!.get("reply_parameters")).toBe('{"message_id":9}');
  expect((fields!.get("photo0") as File).name).toBe("photo0.jpg");
  expect((fields!.get("photo1") as File).name).toBe("photo1.png");
});

test("a document upload keeps the File's own name in the multipart body", async () => {
  let fields: FormData | null = null;
  const transport = createBotApiTransport(TOKEN, async (_url, init) => {
    fields = init.body as FormData;
    return jsonResponse({ ok: true, result: { message_id: 1, date: 1 } });
  });
  await transport.call("sendDocument", { chat_id: -1001, caption: "Weekly", document: new File(["# Report\n"], "Weekly report.md", { type: "text/markdown" }) });
  expect(fields!.get("caption")).toBe("Weekly");
  const document = fields!.get("document") as File;
  expect(document.name).toBe("Weekly report.md");
  expect(await document.text()).toBe("# Report\n");
});

test("a fetch rejection that quotes the request URL comes back as a bare code", async () => {
  const transport = createBotApiTransport(TOKEN, async (url) => {
    throw new TypeError(`fetch failed: request to ${url} failed, reason: connect ECONNREFUSED`);
  });
  const result = await transport.call("getUpdates", {});
  expect(result).toEqual({ ok: false, kind: "network_failed", status: null, description: null, retryAfterSeconds: null, migrateToChatId: null });
  expect(JSON.stringify(result)).not.toContain(TOKEN_TAIL);
});

test("an unreadable or malformed success body stays uncertain, while Telegram rejection is definitive", async () => {
  const truncated = createBotApiTransport(TOKEN, async () => new Response('{"ok":true,"result":[', { status: 200 }));
  expect(await truncated.call("sendMediaGroup", {})).toMatchObject({ ok: false, kind: "network_failed" });

  const missingResult = createBotApiTransport(TOKEN, async () => jsonResponse({ ok: true }));
  expect(await missingResult.call("sendPhoto", {})).toMatchObject({ ok: false, kind: "network_failed" });

  const rejected = createBotApiTransport(TOKEN, async () => jsonResponse({ ok: false, error_code: 400, description: "bad request" }, 400));
  expect(await rejected.call("sendPhoto", {})).toMatchObject({ ok: false, kind: "http", status: 400 });
});

test("a connection refused or a name that never resolved is unreachable; a connection cut later may have carried the request", async () => {
  /* The codes Bun raises, read from a closed port, an unresolvable name and
     a server that dropped the socket after reading the request. */
  const throwing = (code: string) => createBotApiTransport(TOKEN, async (url) => {
    throw Object.assign(new Error(`request to ${url} failed`), { code });
  });
  for (const code of ["ConnectionRefused", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"]) {
    expect(await throwing(code).call("sendMessage", {})).toMatchObject({ ok: false, kind: "unreachable" });
  }
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT"]) {
    expect(await throwing(code).call("sendMessage", {})).toMatchObject({ ok: false, kind: "network_failed" });
  }
});

test("a request that outlives its timeout is timed_out, and an outer abort ends it too", async () => {
  const hanging = (_url: string, init: RequestInit) => new Promise<Response>((_resolve, reject) => {
    init.signal?.addEventListener("abort", () => reject(new Error(`aborted https://api.telegram.org/bot${TOKEN}/getUpdates`)));
  });
  const transport = createBotApiTransport(TOKEN, hanging);
  expect(await transport.call("getUpdates", {}, { timeoutMs: 10 })).toMatchObject({ ok: false, kind: "timed_out" });
  const controller = new AbortController();
  const pending = transport.call("getUpdates", {}, { signal: controller.signal, timeoutMs: 60_000 });
  controller.abort();
  expect(await pending).toMatchObject({ ok: false, kind: "network_failed" });
});

test("Telegram's description is passed through with the token cut out, and its parameters are read", async () => {
  const transport = createBotApiTransport(TOKEN, async () => jsonResponse({
    ok: false,
    error_code: 429,
    description: `Too Many Requests for bot${TOKEN} (tail ${TOKEN_TAIL})`,
    parameters: { retry_after: 7 },
  }, 429));
  const result = await transport.call("sendMessage", {});
  expect(result).toEqual({
    ok: false,
    kind: "http",
    status: 429,
    description: "Too Many Requests for bot[token] (tail [token])",
    retryAfterSeconds: 7,
    migrateToChatId: null,
  });
  const migrating = createBotApiTransport(TOKEN, async () => jsonResponse({
    ok: false, error_code: 400, description: "Bad Request: group chat was upgraded to a supergroup chat", parameters: { migrate_to_chat_id: -1001234567890 },
  }, 400));
  expect(await migrating.call("sendMessage", {})).toMatchObject({ status: 400, migrateToChatId: "-1001234567890" });
  expect(scrubTokenText("x".repeat(500), TOKEN)).toHaveLength(300);
});

test("a malformed token is refused before a transport exists", () => {
  expect(() => createBotApiTransport("not-a-token", async () => jsonResponse({}))).toThrow("invalid shape");
});

test("the token file is owner-only, read back only through a callback, and a symlink is refused", () => {
  saveBotToken(TOKEN, "4242424", new Date("2026-09-24T08:00:00Z"));
  const file = telegramBotTokenPath();
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(fs.statSync(path.dirname(file)).mode & 0o777).toBe(0o700);
  expect(storedBotId()).toBe("4242424");
  expect(withStoredBotToken((token) => token === TOKEN)).toBe(true);

  removeBotToken();
  expect(storedBotId()).toBeNull();

  const elsewhere = path.join(SANDBOX, "elsewhere.json");
  fs.writeFileSync(elsewhere, JSON.stringify({ version: 1, botId: "4242424", token: TOKEN, savedAt: "x" }), { mode: 0o600 });
  fs.symlinkSync(elsewhere, file);
  expect(() => storedBotId()).toThrow(UnsafeTelegramSessionError);
  expect(() => saveBotToken(TOKEN, "4242424")).toThrow(UnsafeTelegramSessionError);
});

test("the bot's token file never collides with the personal account's files", () => {
  expect(path.basename(telegramBotTokenPath())).toBe("bot-token.json");
});

test("failure descriptions redact identities before the length bound while preserving the cause", async () => {
  const chatId = -(10 ** 12 + 101);
  const handle = "@" + ["fixture", "person"].join("_");
  const description = `Bad Request: chat not found; chat_id=${chatId}; user_id=7; bot_id=${TOKEN.split(":")[0]}; ${handle}; ${TOKEN}; ${TOKEN_TAIL}; ${"x".repeat(400)}`;
  const transport = createBotApiTransport(TOKEN, async () => jsonResponse({ ok: false, error_code: 400, description }, 400));
  const result = await transport.call("sendMessage", {});
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("expected refusal");
  expect(result.description).toStartWith("Bad Request: chat not found");
  expect(result.description).toHaveLength(300);
  expect(result.description).toContain("user_id=[id]");
  for (const value of [String(chatId), handle, TOKEN, TOKEN_TAIL, TOKEN.split(":")[0]!]) expect(result.description).not.toContain(value);
});

test("labelled numeric identities are scrubbed with quoted or unquoted keys and values", () => {
  for (const label of ["chat_id", "user_id", "bot_id", "message_id", "topic_id"]) {
    for (const value of [-7, 1, 2345]) {
      for (const [keyQuote, valueQuote, separator] of [["", "", "="], ["", '"', "="], ['"', "", ": "], ['"', '"', ": "], ["'", "'", " = "]]) {
        const prefix = `Bad Request: chat not found; ${keyQuote}${label}${keyQuote}${separator}${valueQuote}`;
        expect(scrubTokenText(`${prefix}${value}${valueQuote}`, TOKEN)).toBe(`${prefix}[id]${valueQuote}`);
      }
    }
  }
});

test("email candidates are scrubbed completely before bounding, including adjacent addresses", () => {
  const address = (local: string, domain = "example.invalid") => [local, domain].join("@");
  for (const value of [address("local.part+tag-test_"), address("x".repeat(400)), address("local", `${"x".repeat(400)}.invalid`)]) {
    expect(scrubTokenText(`Bad Request: ${value}; chat not found`, TOKEN)).toBe("Bad Request: [email]; chat not found");
  }
  expect(scrubTokenText(address("first") + address("+second"), TOKEN)).toBe("[email][email]");
  expect(scrubTokenText("Bad Request: " + ["local", "host"].join("@"), TOKEN)).toBe("Bad Request: local[handle]");
});

test("long Telegram error descriptions have a bounded CPU cost through the transport", async () => {
  for (const hasSeparator of [false, true]) {
    const samples: number[] = [];
    for (const length of [16_000, 32_000, 64_000]) {
      const tag = "x".repeat(length) + (hasSeparator ? "@host" : "");
      const description = `Bad Request: can't parse entities: Unsupported start tag "${tag}" at byte offset 0`;
      const transport = createBotApiTransport(TOKEN, async () => jsonResponse({ ok: false, error_code: 400, description }, 400));
      const started = process.cpuUsage();
      const result = await transport.call("sendMessage", { text: `<${tag}>`, parse_mode: "HTML" });
      const used = process.cpuUsage(started);
      samples.push(used.user + used.system);
      expect(result.ok).toBe(false);
      if (result.ok) throw new Error("expected refusal");
      expect(result.description).toStartWith("Bad Request: can't parse entities: Unsupported start tag");
      expect(result.description).toHaveLength(300);
    }
    console.info("Telegram diagnostic CPU microseconds", { hasSeparator, samples });
    // CPU time excludes descheduling; leave ample room for JSON decoding and GC.
    for (const sample of samples) expect(sample).toBeLessThan(100_000);
    expect(samples[2]!).toBeLessThan(samples[0]! * 6 + 20_000);
  }
}, 15_000);
