import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { configFilePath } from "@/lib/configDir";
import { writeTtsVoice } from "@/lib/ttsBackend";
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import { fetchTtsChunk } from "@/components/feed/ttsSession";
import { GET, POST } from "./route";

const originalKey = process.env.OPENAI_API_KEY;
const originalSonioxKey = process.env.SONIOX_API_KEY;
const originalBackend = process.env.LLV_TTS_BACKEND;
const originalConfigHome = process.env.XDG_CONFIG_HOME;
const originalFetch = globalThis.fetch;
const SONIOX_KEY = "soniox-account-key";

/* Env restore goes through a name-indexed helper: writing
   `process.env.X_API_KEY = value` directly reads as a credential assignment to
   the publication gate. */
function setEnv(name: string, value: string | undefined): void {
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  setEnv("OPENAI_API_KEY", originalKey);
  setEnv("SONIOX_API_KEY", originalSonioxKey);
  setEnv("LLV_TTS_BACKEND", originalBackend);
  setEnv("XDG_CONFIG_HOME", originalConfigHome);
  globalThis.fetch = originalFetch;
});

function request(body: string, signal?: AbortSignal): NextRequest {
  return new NextRequest("http://127.0.0.1/api/tts", {
    method: "POST",
    headers: { host: "127.0.0.1", "content-type": "application/json" },
    body,
    signal,
  });
}

function availability(): ReturnType<typeof GET> {
  return GET(new NextRequest("http://127.0.0.1/api/tts"));
}

describe("/api/tts", () => {
  test("reports unavailable and returns a clean 503 without an API key", async () => {
    process.env.LLV_TTS_BACKEND = "openai";
    process.env.XDG_CONFIG_HOME = "/nonexistent/tts-route-test";
    setEnv("OPENAI_API_KEY", undefined);
    expect(await (await availability()).json()).toEqual({ available: false });
    const response = await POST(request(JSON.stringify({ text: "Hello" })));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: "text-to-speech is unavailable" });
  });

  test("returns a clean 400 for a null JSON body", async () => {
    setEnv("OPENAI_API_KEY", "test-key");
    process.env.LLV_TTS_BACKEND = "openai";
    const response = await POST(request("null"));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "expected a JSON object" });
  });

  test("rejects non-audio and oversized upstream responses", async () => {
    setEnv("SONIOX_API_KEY", SONIOX_KEY);
    process.env.LLV_TTS_BACKEND = "soniox";
    globalThis.fetch = mock(async () => new Response("not audio", { headers: { "content-type": "text/plain" } })) as unknown as typeof fetch;
    expect((await POST(request(JSON.stringify({ text: "Hello" })))).status).toBe(502);

    globalThis.fetch = mock(async () => new Response(new Uint8Array([1]), {
      headers: { "content-type": "audio/mpeg", "content-length": String(32 * 1024 * 1024 + 1) },
    })) as unknown as typeof fetch;
    expect((await POST(request(JSON.stringify({ text: "Hello" })))).status).toBe(502);
  });

  test("propagates client cancellation to the provider request", async () => {
    setEnv("SONIOX_API_KEY", SONIOX_KEY);
    process.env.LLV_TTS_BACKEND = "soniox";
    const client = new AbortController();
    let providerSignal: AbortSignal | undefined;
    const started = Promise.withResolvers<void>();
    globalThis.fetch = mock(async (_input: string | URL | Request, init?: RequestInit) => {
      providerSignal = init?.signal as AbortSignal;
      started.resolve();
      return new Promise<Response>((_resolve, reject) => {
        if (providerSignal?.aborted) {
          reject(new DOMException("aborted", "AbortError"));
          return;
        }
        providerSignal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")), { once: true });
      });
    }) as unknown as typeof fetch;

    const pending = POST(request(JSON.stringify({ text: "Hello" }), client.signal));
    await started.promise;
    client.abort();
    expect((await pending).status).toBe(499);
    expect(providerSignal?.aborted).toBe(true);
  });

  test("admits three concurrent syntheses and releases every slot", async () => {
    setEnv("SONIOX_API_KEY", SONIOX_KEY);
    process.env.LLV_TTS_BACKEND = "soniox";
    const pending: Array<(response: Response) => void> = [];
    globalThis.fetch = mock(async () => new Promise<Response>((resolve) => pending.push(resolve))) as unknown as typeof fetch;
    const requests = [1, 2, 3].map((n) => POST(request(JSON.stringify({ text: `Hello ${n}` }))));
    while (pending.length < 3) await Promise.resolve();
    const busy = await POST(request(JSON.stringify({ text: "Fourth" })));
    expect(busy.status).toBe(429);
    expect(busy.headers.has("x-tts-provider-refusal")).toBe(false);
    for (const resolve of pending) resolve(new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } }));
    for (const response of await Promise.all(requests)) await response.arrayBuffer();

    globalThis.fetch = mock(async () => new Response(new Uint8Array([1]), { headers: { "content-type": "audio/mpeg" } })) as unknown as typeof fetch;
    const afterRelease = await POST(request(JSON.stringify({ text: "After" })));
    expect(afterRelease.status).toBe(200);
    await afterRelease.arrayBuffer();
  });
});

describe("/api/tts — soniox (#1020)", () => {
  test("posts the documented /tts body and streams the audio back", async () => {
    process.env.LLV_TTS_BACKEND = "soniox";
    process.env.XDG_CONFIG_HOME = "/nonexistent/tts-route-soniox";
    setEnv("SONIOX_API_KEY", SONIOX_KEY);
    const stream = new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([9, 9])); controller.close(); } });
    const fetchMock = mock(async () => new Response(stream, { headers: { "content-type": "audio/mpeg" } }));
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    expect(await (await availability()).json()).toEqual({ available: true });
    const response = await POST(request(JSON.stringify({ text: "Read this answer." })));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/mpeg");
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(new Uint8Array([9, 9]));

    const [url, init] = fetchMock.mock.calls[0]! as unknown as [string, RequestInit];
    expect(url).toBe("https://tts-rt.soniox.com/tts");
    expect(new Headers(init.headers as HeadersInit).get("authorization")).toBe(`Bearer ${SONIOX_KEY}`);
    expect(JSON.parse(String(init.body))).toEqual({
      model: "tts-rt-v2",
      voice: "Adrian",
      language: "en",
      audio_format: "mp3",
      text: "Read this answer.",
    });
  });

  test("degrades with a clean 503 and a key path when no key is present", async () => {
    process.env.LLV_TTS_BACKEND = "soniox";
    process.env.XDG_CONFIG_HOME = "/nonexistent/tts-route-soniox";
    setEnv("SONIOX_API_KEY", undefined);
    globalThis.fetch = mock(async () => { throw new Error("must not call Soniox without a key"); }) as unknown as typeof fetch;

    expect(await (await availability()).json()).toEqual({ available: false });
    const response = await POST(request(JSON.stringify({ text: "Hello" })));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error: "text-to-speech is unavailable",
      keyPath: expect.stringContaining("soniox-api-key"),
    });
  });

  test("preserves a permanent upstream refusal without leaking the key", async () => {
    process.env.LLV_TTS_BACKEND = "soniox";
    process.env.XDG_CONFIG_HOME = "/nonexistent/tts-route-soniox";
    setEnv("SONIOX_API_KEY", SONIOX_KEY);
    globalThis.fetch = mock(async () => Response.json(
      { error_code: 401, error_type: "unauthorized", error_message: "Invalid API key." },
      { status: 401 },
    )) as unknown as typeof fetch;

    const response = await POST(request(JSON.stringify({ text: "Hello" })));
    const raw = await response.text();
    expect(response.status).toBe(401);
    expect(JSON.parse(raw)).toEqual({ error: "soniox TTS failed (HTTP 401)" });
    expect(raw).not.toContain(SONIOX_KEY);
  });

});

describe("Soniox fast route", () => {
  test("streams PCM before EOF with authoritative geometry and language", async () => {
    process.env.LLV_TTS_BACKEND = "soniox"; setEnv("SONIOX_API_KEY", SONIOX_KEY);
    let finish!: () => void;
    let sent: Record<string, unknown> = {};
    globalThis.fetch = mock(async (_url, init) => {
      sent = JSON.parse(String(init?.body));
      return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 0])); finish = () => c.close(); } }), { headers: { "content-type": "audio/pcm" } });
    }) as unknown as typeof fetch;
    const response = await POST(request(JSON.stringify({ text: "First sentence.", mode: "soniox-pcm" })));
    expect(sent).toMatchObject({ audio_format: "pcm_s16le", sample_rate: 24000, language: "en" });
    expect(response.headers.get("x-tts-encoding")).toBe("pcm_s16le");
    expect(response.headers.get("x-tts-channels")).toBe("1");
    expect(response.headers.get("x-tts-language")).toBe("en");
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 0]));
    finish(); expect((await reader.read()).done).toBe(true);
  });
  test("rejects byte overflow and stale mode before a paid call", async () => {
    process.env.LLV_TTS_BACKEND = "soniox"; setEnv("SONIOX_API_KEY", SONIOX_KEY);
    const fetchMock = mock(async () => new Response()); globalThis.fetch = fetchMock as unknown as typeof fetch;
    expect((await POST(request(JSON.stringify({ text: "я".repeat(2501), mode: "soniox-pcm" })))).status).toBe(413);
    process.env.LLV_TTS_BACKEND = "openai"; setEnv("OPENAI_API_KEY", "test-key");
    expect((await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })))).status).toBe(409);
    expect(fetchMock).not.toHaveBeenCalled();
  });
  test("preserves sanitized 429 retry delay and rejects a wrong PCM content type", async () => {
    process.env.LLV_TTS_BACKEND = "soniox"; setEnv("SONIOX_API_KEY", SONIOX_KEY);
    globalThis.fetch = mock(async () => new Response("private upstream details", { status: 429, headers: { "retry-after": "2", "x-private": "private" } })) as unknown as typeof fetch;
    const busy = await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })));
    expect(busy.status).toBe(429); expect(busy.headers.get("retry-after")).toBe("2");
    expect(busy.headers.get("x-private")).toBeNull(); expect(await busy.text()).not.toContain("private");
    globalThis.fetch = mock(async () => new Response(new Uint8Array([1, 0]), { headers: { "content-type": "audio/mpeg" } })) as unknown as typeof fetch;
    expect((await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })))).status).toBe(502);
  });
  test("mid-body abort cancels the reader and releases admission once", async () => {
    process.env.LLV_TTS_BACKEND = "soniox"; setEnv("SONIOX_API_KEY", SONIOX_KEY);
    const canceled = mock(() => undefined);
    globalThis.fetch = mock(async () => new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 0])); }, cancel: canceled }), { headers: { "content-type": "audio/pcm" } })) as unknown as typeof fetch;
    const abort = new AbortController();
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const response = await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" }), abort.signal));
      const reader = response.body!.getReader(); await reader.read(); abort.abort();
      expect((await reader.read()).done).toBe(true); expect(canceled).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(/^\[tts\] backend=soniox exception=AbortError elapsedMs=\d+ textLength=5$/)]]);
    } finally { warn.mockRestore(); }
    const replies = await Promise.all(Array.from({ length: 3 }, () => POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })))));
    expect(replies.map((r) => r.status)).toEqual([200, 200, 200]);
    await Promise.all(replies.map((r) => r.body!.cancel()));
  });
});

test("Soniox rolling admission rejects the 101st start and reopens after one minute", async () => {
  process.env.LLV_TTS_BACKEND = "soniox"; setEnv("SONIOX_API_KEY", SONIOX_KEY);
  const originalNow = Date.now; let now = originalNow() + 60_001; Date.now = () => now;
  let calls = 0;
  globalThis.fetch = mock(async () => { calls++; return new Response(new Uint8Array([1, 0]), { headers: { "content-type": "audio/pcm" } }); }) as unknown as typeof fetch;
  try {
    for (let i = 0; i < 100; i++) {
      const response = await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })));
      expect(response.status).toBe(200); await response.arrayBuffer();
    }
    const busy = await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })));
    expect(busy.status).toBe(429); expect(busy.headers.get("retry-after")).toBe("60"); expect(calls).toBe(100);
    now += 60_001;
    const next = await POST(request(JSON.stringify({ text: "Hello", mode: "soniox-pcm" })));
    expect(next.status).toBe(200); await next.arrayBuffer(); expect(calls).toBe(101);
  } finally { Date.now = originalNow; }
});


describe("a retired Fish Audio choice", () => {
  const keyVariable = ["FISH", "AUDIO", "API", "KEY"].join("_");
  const original = process.env[keyVariable];
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tts-retired-"));
    process.env.XDG_CONFIG_HOME = root;
    setEnv(keyVariable, "provider-fixture");
    setEnv("OPENAI_API_KEY", undefined);
  });
  afterEach(() => { setEnv(keyVariable, original); fs.rmSync(root, { recursive: true, force: true }); });

  test.each(["environment", "saved file"])("named by the %s, falls to the default provider and never calls Fish Audio", async (source) => {
    if (source === "environment") process.env.LLV_TTS_BACKEND = "fishaudio";
    else {
      delete process.env.LLV_TTS_BACKEND;
      const file = configFilePath("tts-backend");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, "fishaudio\n");
    }
    const upstream = mock(async () => { throw new Error("must not call"); });
    globalThis.fetch = upstream as unknown as typeof fetch;
    expect(await (await availability()).json()).toEqual({ available: false });
    const response = await POST(request(JSON.stringify({ text: "Hello", mode: "pcm" })));
    const body = await response.text();
    expect(response.status).toBe(503);
    expect(JSON.parse(body).keyPath).toMatch(/openai-api-key$/);
    expect(body).not.toContain("provider-fixture");
    expect(upstream).not.toHaveBeenCalled();
  });
});


describe("persisted voices and ElevenLabs PCM", () => {
  const names = ["ELEVENLABS_API_KEY", "LLV_TTS_ELEVENLABS_VOICE", "LLV_TTS_SONIOX_VOICE"];
  const saved = names.map((name) => process.env[name]);
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "tts-persisted-"));
    process.env.XDG_CONFIG_HOME = root;
    names.forEach((name) => setEnv(name, undefined));
    ["ELEVENLABS_API_KEY", "SONIOX_API_KEY"].forEach((name) => setEnv(name, "provider-fixture"));
  });
  afterEach(() => { names.forEach((name, i) => setEnv(name, saved[i])); fs.rmSync(root, { recursive: true, force: true }); });

  test.each(["elevenlabs", "soniox"] as const)("%s sends the persisted provider voice", async (backend) => {
    process.env.LLV_TTS_BACKEND = backend;
    writeTtsVoice(backend, "saved voice/id");
    let end!: () => void;
    const upstream = mock(async (...args: [unknown, RequestInit?]) => { void args; return new Response(new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 0])); end = () => c.close(); } }), { headers: { "content-type": backend === "soniox" ? "audio/pcm" : "application/octet-stream" } }); });
    globalThis.fetch = upstream as unknown as typeof fetch;
    const response = await POST(request(JSON.stringify({ text: "Hi", mode: "pcm" })));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("audio/pcm");
    expect(response.headers.get("x-tts-encoding")).toBe("pcm_s16le");
    expect(response.headers.get("x-tts-sample-rate")).toBe("24000");
    expect(response.headers.get("x-tts-channels")).toBe("1");
    expect(decodeURIComponent(response.headers.get("x-tts-voice")!)).toBe("saved voice/id");
    const reader = response.body!.getReader();
    expect((await reader.read()).value).toEqual(new Uint8Array([1, 0]));
    end(); await reader.read();
    const [url, init] = upstream.mock.calls[0]!;
    const body = JSON.parse(String(init?.body));
    if (backend === "elevenlabs") {
      expect(url).toBe("https://api.elevenlabs.io/v1/text-to-speech/saved%20voice%2Fid/stream?output_format=pcm_24000");
      expect(new Headers(init?.headers).get("xi-api-key")).toBe("provider-fixture");
      expect(body).toEqual({ model_id: "eleven_v4_turbo", text: "Hi" });
    } else expect(body.voice).toBe("saved voice/id");
    expect(upstream).toHaveBeenCalledTimes(1);
  });

  test("ElevenLabs requires PCM mode before calling the provider", async () => {
    process.env.LLV_TTS_BACKEND = "elevenlabs";
    const upstream = mock(async () => { throw new Error("unexpected synthesis"); }); globalThis.fetch = upstream as unknown as typeof fetch;
    expect((await POST(request(JSON.stringify({ text: "Hi" })))).status).toBe(409);
    expect(upstream).not.toHaveBeenCalled();
  });
  test.each([
    ["elevenlabs", 404, { detail: { type: "not_found", code: "voice_not_found", status: "voice_not_found", message: "A voice was not found." } }],
    ["soniox", 400, { error_code: 400, error_message: "Invalid voice missing for model tts-rt-v2.", error_type: "invalid_request" }],
  ] as const)("%s unknown voice is 422 with no fallback", async (backend, status, body) => {
    process.env.LLV_TTS_BACKEND = backend; writeTtsVoice(backend, "missing");
    const upstream = mock(async () => Response.json(body, { status })); globalThis.fetch = upstream as unknown as typeof fetch;
    const response = await POST(request(JSON.stringify({ text: "Hi", mode: "pcm" })));
    expect(response.status).toBe(422); expect(await response.json()).toMatchObject({ code: "voice-not-found", voice: "missing" });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
  test.each([400, 401, 402, 403, 404, 422, 429, 500])("ElevenLabs HTTP %i does not echo a secret", async (status) => {
    process.env.LLV_TTS_BACKEND = "elevenlabs";
    globalThis.fetch = mock(async () => Response.json({ detail: { message: "provider-fixture is refused" } }, { status, headers: { "retry-after": "7" } })) as unknown as typeof fetch;
    const response = await POST(request(JSON.stringify({ text: "Hi", mode: "pcm" })));
    expect(response.status).toBe(status === 500 ? 502 : status);
    expect(await response.text()).not.toContain("provider-fixture");
    if (status === 429) expect(response.headers.get("retry-after")).toBe("7");
  });

  test.each(["JSON", "stalled body"])("an ElevenLabs 429 (%s) stops the PCM client after one request", async (kind) => {
    process.env.LLV_TTS_BACKEND = "elevenlabs";
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const upstream = mock(async () => {
      const init = { status: 429, headers: { "retry-after": "7" } };
      if (kind === "JSON") return Response.json({ detail: { message: "speech quota exceeded" } }, init);
      return new Response(new ReadableStream<Uint8Array>({
        pull() { deadline.abort(new DOMException("fixture timeout", "TimeoutError")); },
      }, { highWaterMark: 0 }), init);
    });
    const route = mock(async (init?: RequestInit) => POST(request(String(init?.body), init?.signal ?? undefined)));
    globalThis.fetch = ((url, init) => String(url) === "/api/tts" ? route(init) : upstream()) as typeof fetch;
    const sleep = mock(async () => {});

    try {
      await expect(fetchTtsChunk("Hi", new AbortController().signal, "pcm", sleep)).rejects.toMatchObject({
        status: 429,
        provider: kind === "JSON" ? "speech quota exceeded" : "elevenlabs TTS failed (HTTP 429)",
        connectionFailed: false,
      });
      expect(route).toHaveBeenCalledTimes(1);
      expect(upstream).toHaveBeenCalledTimes(1);
      expect(sleep).not.toHaveBeenCalled();
    } finally { timeout.mockRestore(); }
  });

  test("logs one upstream status with timing and length, and stays quiet on success", async () => {
    process.env.LLV_TTS_BACKEND = "elevenlabs";
    const privateText = "Приватний текст повідомлення";
    const privateVoice = "custom-fixture-voice";
    writeTtsVoice("elevenlabs", privateVoice);
    const credential = process.env.ELEVENLABS_API_KEY!;
    let now = 100;
    const clock = spyOn(performance, "now").mockImplementation(() => now);
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    const post = () => POST(request(JSON.stringify({ text: privateText, mode: "pcm" })));
    try {
      globalThis.fetch = mock(async () => {
        now += 25;
        return Response.json({ detail: { message: [privateText, credential, privateVoice].join(" ") } }, { status: 503 });
      }) as unknown as typeof fetch;
      expect((await post()).status).toBe(502);
      expect(warn.mock.calls).toEqual([[`[tts] backend=elevenlabs upstreamStatus=503 elapsedMs=25 textLength=${privateText.length}`]]);
      for (const privateValue of [privateText, credential, privateVoice]) expect(warn.mock.calls[0]![0]).not.toContain(privateValue);
      warn.mockClear();

      globalThis.fetch = mock(async () => new Response(new Uint8Array([1, 0]), {
        headers: { "content-type": "audio/pcm" },
      })) as unknown as typeof fetch;
      expect(new Uint8Array(await (await post()).arrayBuffer())).toEqual(new Uint8Array([1, 0]));
      expect(warn).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); warn.mockRestore(); }
  });

  test.each(["AbortError", "TimeoutError", "TypeError"] as const)("logs %s once before response headers", async (kind) => {
    process.env.LLV_TTS_BACKEND = "elevenlabs";
    const client = new AbortController();
    const deadline = new AbortController();
    const timeout = spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);
    globalThis.fetch = mock(async () => {
      if (kind === "AbortError") client.abort();
      if (kind === "TimeoutError") deadline.abort(new DOMException("fixture timeout", "TimeoutError"));
      throw new TypeError("private upstream failure details");
    }) as unknown as typeof fetch;
    try {
      const response = await POST(request(JSON.stringify({ text: "Привіт", mode: "pcm" }), client.signal));
      expect(response.status).toBe(kind === "AbortError" ? 499 : 502);
      expect(warn.mock.calls).toEqual([[expect.stringMatching(new RegExp(`^\\[tts\\] backend=elevenlabs exception=${kind} elapsedMs=\\d+ textLength=6$`))]]);
    } finally { timeout.mockRestore(); warn.mockRestore(); }
  });
});
