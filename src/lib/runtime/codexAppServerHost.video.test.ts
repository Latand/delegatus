import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { codexVideoAppArgs, codexVideoAppThreadConfig, parseCodexFeatures, setCodexFeatureReaderForTest } from "@/lib/agent/codexSpawnPolicy";
import { inboxDir } from "@/lib/configDir";

import { CodexAppServerHost } from "./codexAppServerHost";
import { FakeAppServer, fakeSpawn, MemoryEventStore } from "./codexAppServerHost.fixture";

/* The Codex half of video attachments: an Astra session keeps only the Video
   Understanding app; a message naming an inbox video is answered with the tool
   instruction where the session lists video_view, and with key frames, the
   audio track and a note where it does not. */

const ffmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const restoreFeatures = setCodexFeatureReaderForTest(() => parseCodexFeatures(
  "multi_agent stable true\nmulti_agent_v2 stable false\napps stable true\nplugins stable true\nview_image stable true"));
afterAll(restoreFeatures);

let batch: string;
let video: string;
let notVideo: string;
beforeAll(() => {
  batch = path.join(inboxDir(), "files", `video-test-${process.pid}`);
  fs.mkdirSync(batch, { recursive: true });
  video = path.join(batch, "clip.mp4");
  notVideo = path.join(batch, "fake.mp4");
  fs.writeFileSync(notVideo, "these bytes are a text file named like a video\n");
  if (ffmpeg) {
    const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y",
      "-f", "lavfi", "-i", "color=c=blue:s=320x180:r=10:d=2", "-f", "lavfi", "-i", "color=c=red:s=320x180:r=10:d=2",
      "-f", "lavfi", "-i", "sine=f=800:r=16000:d=4",
      "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]", "-map", "2:a", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-c:a", "aac", "-shortest", video]);
    if (made.status !== 0) throw new Error(`fixture video: ${made.stderr}`);
  }
});
afterAll(() => fs.rmSync(batch, { recursive: true, force: true }));

const ASTRA = { id: "gpt-6.3-astra", model: "gpt-6.3-astra", isDefault: true, inputModalities: ["text", "image", "audio"] };
const VIEWER = { name: "viewer", tools: { stage_report: {} } };

/* The thread's features table replaces the app-server's, so the launch flags
   alone leave codex_apps out of the thread (found on a live 0.178.0 run). */
function threadConfig(server: FakeAppServer): { features?: Record<string, unknown>; apps?: unknown } {
  const start = server.requests.filter(request => request.method === "thread/start").at(-1);
  return ((start?.params as { config?: { features?: Record<string, unknown>; apps?: unknown } } | undefined)?.config) ?? {};
}

function lastInput(server: FakeAppServer): Array<Record<string, unknown>> {
  const start = server.requests.filter(request => request.method === "turn/start").at(-1);
  return ((start?.params as { input?: Array<Record<string, unknown>> } | undefined)?.input) ?? [];
}

async function open(server: FakeAppServer, model: string, captured: { args?: string[] } = {}) {
  return CodexAppServerHost.start({ cwd: "/repo", model, readProtocolVersion: () => "0.178.0", eventStore: new MemoryEventStore(),
    spawnProcess: fakeSpawn(server, captured) });
}

describe("launch policy", () => {
  test("an Astra session keeps only the Video Understanding app; other models keep apps off", async () => {
    const astra = new FakeAppServer("astra-args");
    astra.modelList = [ASTRA];
    const captured: { args?: string[] } = {};
    const host = await open(astra, "gpt-6.3-astra", captured);
    try {
      const args = captured.args!.join(" ");
      expect(args).toContain(codexVideoAppArgs().join(" "));
      expect(args).not.toContain("features.apps=false");
      const config = threadConfig(astra);
      expect([config.features?.apps, config.features?.connectors]).toEqual([true, true]);
      expect(config.apps).toEqual(codexVideoAppThreadConfig().apps);
    } finally { await host.release(); }

    const other = new FakeAppServer("other-args");
    other.modelList = [{ id: "gpt-6.2-sol", model: "gpt-6.2-sol", isDefault: true, inputModalities: ["text", "image"] }];
    const otherCaptured: { args?: string[] } = {};
    const otherHost = await open(other, "gpt-6.2-sol", otherCaptured);
    try {
      const args = otherCaptured.args!.join(" ");
      expect(args).toContain("features.apps=false");
      expect(args).not.toContain("connector_openai_video_tool");
      const config = threadConfig(other);
      expect(config.features?.apps).toBe(false);
      expect(config.apps).toBeUndefined();
    } finally { await otherHost.release(); }
  });
});

describe.skipIf(!ffmpeg)("video attachments", () => {
  test("with video_view listed, the model is told to watch the file itself", async () => {
    const server = new FakeAppServer("astra-tool");
    server.modelList = [ASTRA];
    server.viewerStatus = [VIEWER, { name: "codex_apps", tools: { "video_understanding.get_metadata": {}, "video_understanding.video_view": {} } }];
    const host = await open(server, "gpt-6.3-astra");
    try {
      expect(await host.send({ id: "tool-video", text: `what happens here?\n${video}` })).toMatchObject({ outcome: "turn-started" });
      const input = lastInput(server);
      expect(input.map(item => item.type)).toEqual(["text", "text"]);
      expect(String(input[1]!.text)).toContain(`video_understanding.get_metadata with path ${video}`);
      expect(String(input[1]!.text)).toContain("00:04.0 long");
      // The marked text stays first and carries the digest that proves the payload.
      expect(String(input[0]!.text)).toMatch(/^<!-- llv:structured-user ctx=/);
    } finally { await host.release(); }
  }, 60_000);

  test("without video_view, Astra gets key frames, the audio track and a plain note", async () => {
    const server = new FakeAppServer("astra-fallback");
    server.modelList = [ASTRA];
    server.viewerStatus = [VIEWER, { name: "codex_apps", tools: { "gmail.search_emails": {} } }];
    const host = await open(server, "gpt-6.3-astra");
    try {
      expect(await host.send({ id: "fallback-video", text: `what happens here?\n${video}` })).toMatchObject({ outcome: "turn-started" });
      const input = lastInput(server);
      const types = input.map(item => item.type);
      expect(types[0]).toBe("text");
      const frames = input.filter(item => item.type === "localImage");
      expect(frames.length).toBeGreaterThanOrEqual(4);
      expect(frames.length).toBeLessThanOrEqual(12);
      expect(input.filter(item => item.type === "localAudio")).toHaveLength(1);
      const note = String(input.at(-1)!.text);
      expect(note).toContain("The Video Understanding app is not available to this session");
      expect(note).toMatch(/at 00:00\.\d.*00:02\.0/);
      expect(note).toContain("Its audio track is attached as audio input.");
    } finally { await host.release(); }
  }, 60_000);

  test("a file named .mp4 whose bytes are not a video stays an ordinary file", async () => {
    const server = new FakeAppServer("astra-not-video");
    server.modelList = [ASTRA];
    server.viewerStatus = [VIEWER, { name: "codex_apps", tools: { "video_understanding.video_view": {} } }];
    const host = await open(server, "gpt-6.3-astra");
    try {
      expect(await host.send({ id: "fake-video", text: `look\n${notVideo}` })).toMatchObject({ outcome: "turn-started" });
      expect(lastInput(server).map(item => item.type)).toEqual(["text"]);
    } finally { await host.release(); }
  });

  test("a path outside the inbox is never read as an attachment", async () => {
    const server = new FakeAppServer("astra-outside");
    server.modelList = [ASTRA];
    server.viewerStatus = [VIEWER, { name: "codex_apps", tools: { "video_understanding.video_view": {} } }];
    const outside = path.join(path.dirname(path.dirname(path.dirname(batch))), "outside.mp4");
    fs.copyFileSync(video, outside);
    const host = await open(server, "gpt-6.3-astra");
    try {
      expect(await host.send({ id: "outside-video", text: `look\n${outside}` })).toMatchObject({ outcome: "turn-started" });
      expect(lastInput(server).map(item => item.type)).toEqual(["text"]);
    } finally { await host.release(); fs.rmSync(outside, { force: true }); }
  });
});
