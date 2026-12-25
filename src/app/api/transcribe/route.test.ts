import fs from "node:fs";
import path from "node:path";

import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { NextRequest } from "next/server";

import * as codexAuth from "@/lib/codexAuth";
import * as chatgpt from "@/lib/transcribe/chatgpt";
import { configFilePath } from "@/lib/configDir";
import { dictationWav } from "@/lib/transcribe/dictationSession";
import * as local from "@/lib/transcribe/local";
import * as policy from "@/lib/openaiServices/policy";
import * as backend from "@/lib/transcribeBackend";

import { POST } from "./route";

const payload = "recorded audio fixture";
const supplementalAudio = [
  ["ac3", "audio/ac3"], ["awb", "audio/amr-wb"], ["l16", "audio/l16"], ["gsm", "audio/x-gsm"],
] as const;
const restores: Array<() => void> = [];

afterEach(() => {
  for (const restore of restores.splice(0).reverse()) restore();
  fs.rmSync(configFilePath("transcribe-backend"), { force: true });
});

async function upload(filename: string, type: string, language = "uk", bytes: BlobPart = payload) {
  const form = new FormData();
  form.append("file", new Blob([bytes], { type }), filename);
  if (language) form.append("language", language);
  // Serialize and parse real multipart bytes: returning a fabricated FormData
  // would hide Bun's filename-based MIME inference.
  const serialized = new Request("http://127.0.0.1/api/transcribe", { method: "POST", body: form });
  const req = new NextRequest(serialized.url, {
    method: "POST",
    headers: { "content-type": serialized.headers.get("content-type")!, host: "127.0.0.1" },
    body: await serialized.arrayBuffer(),
  });
  const parsed = (await req.clone().formData()).get("file") as File;
  return { parsedType: parsed.type, response: await POST(req) };
}

describe("transcription multipart media guard", () => {
  test.each([
    ["dictation.webm", "audio/webm", "video/webm", "audio/webm", ".webm"],
    ["dictation.weba", "audio/webm", "audio/webm", "audio/webm", ".webm"],
    ["dictation.ogv", "video/ogg", "video/ogg", "audio/ogg", ".ogg"],
    ["dictation.ogg", "audio/ogg", "audio/ogg", "audio/ogg", ".ogg"],
    ["dictation.mp4", "audio/mp4", "video/mp4", "audio/mp4", ".mp4"],
    ["dictation.m4a", "audio/mp4", "audio/x-m4a", "audio/x-m4a", ".m4a"],
    ["dictation.mp3", "audio/mpeg", "audio/mpeg", "audio/mpeg", ".mp3"],
    ["dictation.caf", "audio/x-caf", "audio/x-caf", "audio/x-caf", ".caf"],
    ["dictation.au", "audio/basic", "audio/basic", "audio/basic", ".au"],
    ["dictation.mka", "audio/x-matroska", "audio/x-matroska", "audio/x-matroska", ".mka"],
    ["dictation.wma", "audio/x-ms-wma", "audio/x-ms-wma", "audio/x-ms-wma", ".wma"],
    ["dictation", "audio/webm", "", "audio/webm", ".webm"],
    ...supplementalAudio.map(([ext, mime]) => [`clip.${ext}`, mime, "", mime, `.${ext}`]),
  ])("transcribes %s through the ChatGPT branch", async (filename, type, parsedType, upstreamType, suffix) => {
    backend.writeTranscribeBackend("chatgpt");

    const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
    restores.push(() => auth.mockRestore());
    let audioPath = "";
    const transcribe = spyOn(chatgpt, "callTranscribe").mockImplementation(async (_auth, filePath, mime, language) => {
      audioPath = filePath;
      expect(fs.readFileSync(filePath, "utf8")).toBe(payload);
      expect(mime).toBe(upstreamType);
      expect(language).toBe("uk");
      return { status: 200, body: JSON.stringify({ text: "Transcribed speech" }) };
    });
    restores.push(() => transcribe.mockRestore());

    const result = await upload(filename, type);
    expect(result.parsedType).toBe(parsedType);
    expect(result.response.status).toBe(200);
    expect(await result.response.json()).toEqual({ text: "Transcribed speech" });
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(path.extname(audioPath)).toBe(suffix);
    expect(fs.existsSync(audioPath)).toBe(false);
  });

  test.each([200, 500])("uses a .wav temp file for PCM16 and removes it after upstream HTTP %i", async (status) => {
    backend.writeTranscribeBackend("chatgpt");
    const wav = await dictationWav([new Int16Array([0, 16384])], 16_000).arrayBuffer();
    const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
    let audioPath = "";
    let uploadedType = "";
    const transcribe = spyOn(chatgpt, "callTranscribe").mockImplementation(async (_auth, filePath, mime) => {
      audioPath = filePath;
      uploadedType = mime;
      expect(fs.readFileSync(filePath)).toEqual(Buffer.from(wav));
      return { status, body: JSON.stringify({ text: "Synthetic speech" }) };
    });
    restores.push(() => auth.mockRestore(), () => transcribe.mockRestore());

    const { parsedType, response } = await upload("dictation.wav", "audio/wav", "uk", wav);
    expect(transcribe).toHaveBeenCalledTimes(1);
    expect(uploadedType).toBe(parsedType);
    expect(uploadedType).toMatch(/^audio\/(wav|wave|x-wav|x-pn-wav|vnd\.wave)$/);
    expect(path.extname(audioPath)).toBe(".wav");
    expect(fs.existsSync(audioPath)).toBe(false);
    expect(response.status).toBe(status === 200 ? 200 : 502);
    expect(await response.json()).toEqual(status === 200
      ? { text: "Synthetic speech" }
      : { error: "transcription backend: HTTP 500" });
  });

  test.each([
    { error: "failure", text: "private diagnostic" }, { error: "private diagnostic" }, {}, { text: 42 },
    { status: "error", error_message: "private diagnostic", text: "private diagnostic" },
    { status: "FAILED", text: "private diagnostic" }, { status: 500, text: "private diagnostic" },
    { error_message: "private diagnostic", text: "private diagnostic" },
    { error_code: 503, text: "private diagnostic" },
  ])(
    "rejects a malformed ChatGPT success %j before normalizing it", async body => {
      backend.writeTranscribeBackend("chatgpt");
      const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
      const send = spyOn(chatgpt, "callTranscribe").mockResolvedValue({ status: 200, body: JSON.stringify(body) });
      restores.push(() => auth.mockRestore(), () => send.mockRestore());
      const { response } = await upload("dictation.wav", "audio/wav");
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "invalid transcription response" });
      expect(fs.existsSync(send.mock.calls[0][1])).toBe(false);
    },
  );

  test.each([
    ...supplementalAudio,
    ["wav", "audio/wav"], ["caf", "audio/x-caf"], ["au", "audio/basic"], ["mka", "audio/x-matroska"], ["wma", "audio/x-ms-wma"],
  ])("local transcription gets the .%s suffix and cleans up on failure", async (extension, mime) => {
    backend.writeTranscribeBackend("local");
    const transcribe = spyOn(local, "localTranscribe").mockRejectedValue(new Error("private diagnostic"));
    restores.push(() => transcribe.mockRestore());
    const { response } = await upload(`dictation.${extension}`, mime);
    expect(response.status).toBe(502);
    const [audioPath] = transcribe.mock.calls[0];
    expect(path.extname(audioPath)).toBe(`.${extension}`);
    expect(fs.existsSync(audioPath)).toBe(false);
    expect(await response.text()).not.toContain("private diagnostic");
  });

  test.each(["openai", "soniox", "elevenlabs"] as const)("keeps %s provider diagnostics out of the response", async provider => {
    const select = spyOn(policy, "resolveService").mockReturnValue({
      feature: "dictation", requested: provider, effective: provider, available: true, held: false, lockedBy: null, apiKey: "fixture",
    });
    const send = spyOn(globalThis, "fetch").mockResolvedValue(new Response("private provider detail", { status: 500 }));
    restores.push(() => select.mockRestore(), () => send.mockRestore());
    const wav = dictationWav([new Int16Array(16)], 16_000);
    const { response } = await upload("dictation.wav", "audio/wav", "uk", wav);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "transcription unavailable" });
    expect(send).toHaveBeenCalledTimes(1);
    if (provider === "elevenlabs") {
      const file = (send.mock.calls[0][1]!.body as FormData).get("file") as File;
      expect(await file.arrayBuffer()).toEqual(await wav.arrayBuffer());
    }
  });

  test.each([...supplementalAudio, ["bin", "audio/x-unknown"]] as const)(
    "uses the resolved %s format even with a misleading filename", async (suffix, type) => {
      backend.writeTranscribeBackend("chatgpt");
      const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
      const send = spyOn(chatgpt, "callTranscribe").mockResolvedValue({ status: 200, body: JSON.stringify({ text: "words" }) });
      restores.push(() => auth.mockRestore(), () => send.mockRestore());
      // Supply the MIME directly because Bun infers a known type from this filename.
      const form = new FormData();
      form.append("file", new File([payload], "misleading.wav", { type: type.toUpperCase() + "; parameters" }));
      const request = new NextRequest("http://127.0.0.1/api/transcribe", { method: "POST", headers: { host: "127.0.0.1" } });
      request.formData = async () => form;
      expect((await POST(request)).status).toBe(200);
      const [, audioPath, mime] = send.mock.calls[0];
      expect(mime).toBe(type);
      expect(path.extname(audioPath)).toBe(`.${suffix}`);
      expect(fs.existsSync(audioPath)).toBe(false);
    },
  );

  test.each(["text/plain", "audio/invalid type"])("a known filename cannot override a rejected type %s", async type => {
    const select = spyOn(policy, "resolveService");
    restores.push(() => select.mockRestore());
    const form = new FormData();
    form.append("file", new File([payload], "clip.awb", { type }));
    const request = new NextRequest("http://127.0.0.1/api/transcribe", { method: "POST", headers: { host: "127.0.0.1" } });
    request.formData = async () => form;
    expect((await POST(request)).status).toBe(415);
    expect(select).not.toHaveBeenCalled();
  });

  test("a missing or expired ChatGPT session gives a fixed sign-in reason", async () => {
    backend.writeTranscribeBackend("chatgpt");
    const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue(null);
    const transcribe = spyOn(chatgpt, "callTranscribe").mockResolvedValue({ status: 401, body: "private provider detail" });
    restores.push(() => auth.mockRestore(), () => transcribe.mockRestore());
    const missing = await upload("dictation.wav", "audio/wav");
    expect(await missing.response.json()).toEqual({ error: "ChatGPT sign-in required" });
    expect(transcribe).not.toHaveBeenCalled();
    auth.mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
    const expired = await upload("dictation.wav", "audio/wav");
    expect(await expired.response.json()).toEqual({ error: "ChatGPT session expired" });
    expect(fs.existsSync(transcribe.mock.calls[0][1])).toBe(false);
  });

  test("rejects oversized audio before selecting a backend", async () => {
    const select = spyOn(policy, "resolveService");
    restores.push(() => select.mockRestore());
    const { response } = await upload("dictation.wav", "audio/wav", "uk", new ArrayBuffer(16 * 1024 * 1024 + 1));
    expect(response.status).toBe(413);
    expect(select).not.toHaveBeenCalled();
  });

  test.each([
    ["image.png", "image/png"],
    ["text.txt", "text/plain"],
    ["archive.zip", "application/zip"],
    ["movie.avi", "video/x-msvideo"],
  ])("rejects %s before selecting a backend", async (filename, type) => {
    const select = spyOn(policy, "resolveService");
    restores.push(() => select.mockRestore());
    const { response } = await upload(filename, type);
    expect(response.status).toBe(415);
    expect(await response.json()).toEqual({ error: "expected audio" });
    expect(select).not.toHaveBeenCalled();
  });
});


test.each([["", "uk"], ["be", "uk"], ["ru-RU", "ru"], ["en-US", "en"]])("the route restricts %j and tags a provider language outside the set", async (language, expected) => {
  backend.writeTranscribeBackend("chatgpt");
  const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
  const transcribe = spyOn(chatgpt, "callTranscribe").mockImplementation(async (_auth, _file, _mime, hint) => {
    expect(hint).toBe(expected);
    return { status: 200, body: JSON.stringify({ text: "speech", language: "be" }) };
  });
  restores.push(() => auth.mockRestore(), () => transcribe.mockRestore());
  const { response } = await upload("dictation.webm", "audio/webm", language);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ text: "speech", language: expected });
});


test.each([{ language_code: "bel" }, { languages: [{ code: "en" }, { code: "be" }] }])("the route normalizes provider language metadata %j", async metadata => {
  backend.writeTranscribeBackend("chatgpt");
  const auth = spyOn(codexAuth, "readCodexAuth").mockReturnValue({ accessToken: "fixture", accountId: "fixture" });
  const transcribe = spyOn(chatgpt, "callTranscribe").mockResolvedValue({ status: 200, body: JSON.stringify({ text: "speech", ...metadata }) });
  restores.push(() => auth.mockRestore(), () => transcribe.mockRestore());
  const { response } = await upload("dictation.webm", "audio/webm", "ru");
  expect(await response.json()).toEqual({ text: "speech", language: "ru" });
});
