import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import type { VideoCommandRunner } from "@/lib/videoInput";

import { MAX_STRUCTURED_IMAGES } from "./runtimeImageStore";
import { MAX_STRUCTURED_TEXT_BYTES } from "./structuredContent";
import { withClaudeVideoDigests, type ClaudeVideoMessage } from "./videoAttachmentIntake";

let root: string;
let inbox: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "claude-video-"));
  inbox = path.join(root, "inbox");
  fs.mkdirSync(inbox);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const PROBE_JSON = JSON.stringify({ format: { format_name: "mov,mp4", duration: "6.0" },
  streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }, { codec_type: "audio", codec_name: "aac" }] });

/** ffprobe answers for `.mp4` names only; ffmpeg writes the file it is asked for. */
const run: VideoCommandRunner = async (command, args) => {
  if (command === "ffprobe") return args.at(-1)!.endsWith("fake.mp4")
    ? { status: 1, stdout: "", stderr: "Invalid data found" } : { status: 0, stdout: PROBE_JSON, stderr: "" };
  if (args.includes("null")) return { status: 0, stdout: "", stderr: "pts_time:3" };
  fs.writeFileSync(args.at(-1)!, args.at(-1)!.endsWith(".jpg") ? JPEG : Buffer.from("RIFF"));
  return { status: 0, stdout: "", stderr: "" };
};
const dependencies = { run, transcribe: async () => "a beep at three seconds" };
const options = () => ({ roots: [inbox], cacheRoot: path.join(root, "cache"), dependencies });

test("a Claude message naming an inbox video gains key frames and a local transcript", async () => {
  const video = path.join(inbox, "clip.mp4");
  fs.writeFileSync(video, "video bytes");
  const message: ClaudeVideoMessage = { text: `what happens?\n${video}` };
  const result = await withClaudeVideoDigests(message, options());
  expect(result.images).toHaveLength(12);
  expect(result.images!.every(image => image.mime === "image/jpeg" && image.base64 === JPEG.toString("base64"))).toBe(true);
  expect(result.text.startsWith(message.text)).toBe(true);
  expect(result.text).toContain("Attached 12 key frames in order");
  expect(result.text).toContain("00:03.0");
  expect(result.text).toContain("Transcript of its audio (local faster-whisper): a beep at three seconds");
  // A retry of the same message carries the same content.
  expect(await withClaudeVideoDigests(message, options())).toEqual(result);
});

test("bytes that are not a video, and messages without a video, come back unchanged", async () => {
  const fake = path.join(inbox, "fake.mp4");
  fs.writeFileSync(fake, "plain text");
  const message = { text: `look\n${fake}` };
  expect(await withClaudeVideoDigests(message, options())).toBe(message);
  const plain = { text: "no attachment here" };
  expect(await withClaudeVideoDigests(plain, options())).toBe(plain);
});

test("frames stop at the structured image limit and the note says so", async () => {
  const video = path.join(inbox, "clip.webm");
  fs.writeFileSync(video, "video bytes");
  const existing = Array.from({ length: MAX_STRUCTURED_IMAGES - 3 }, () => ({ base64: JPEG.toString("base64"), mime: "image/jpeg" }));
  const result = await withClaudeVideoDigests({ text: `see\n${video}`, images: existing }, options());
  expect(result.images).toHaveLength(MAX_STRUCTURED_IMAGES);
  expect(result.text).toContain("Attached 3 key frames in order");

  const full = Array.from({ length: MAX_STRUCTURED_IMAGES }, () => ({ base64: JPEG.toString("base64"), mime: "image/jpeg" }));
  const none = await withClaudeVideoDigests({ text: `see\n${video}`, images: full }, { ...options(), cacheRoot: path.join(root, "cache-full") });
  expect(none.images).toHaveLength(MAX_STRUCTURED_IMAGES);
  expect(none.text).toContain("The message already holds its image limit, so no frames are attached.");
});

test("the operator's own text is never cut; the note takes the room that is left", async () => {
  const video = path.join(inbox, "clip.mov");
  fs.writeFileSync(video, "video bytes");
  const long = "x".repeat(MAX_STRUCTURED_TEXT_BYTES - 1500);
  const words = Array.from({ length: 2000 }, () => "word").join(" ");
  const result = await withClaudeVideoDigests({ text: `${long}\n${video}` }, { ...options(), dependencies: { run, transcribe: async () => words } });
  expect(result.text.startsWith(`${long}\n${video}`)).toBe(true);
  expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(MAX_STRUCTURED_TEXT_BYTES - 1024);
  expect(result.text.endsWith("… (cut to fit the message limit)]")).toBe(true);
});

test("a missing ffprobe leaves the path and a plain note", async () => {
  const video = path.join(inbox, "clip.mp4");
  fs.writeFileSync(video, "video bytes");
  const missing: VideoCommandRunner = async () => ({ status: null, stdout: "", stderr: "", failure: "missing" });
  const result = await withClaudeVideoDigests<ClaudeVideoMessage>({ text: video }, { ...options(), dependencies: { run: missing } });
  expect(result.images).toBeUndefined();
  expect(result.text).toBe(`${video}\n[Video ${video} was not processed: ffprobe is not installed. Open it by its path.]`);
});
