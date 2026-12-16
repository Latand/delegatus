import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "bun:test";

import type { VideoCommandRunner } from "@/lib/videoInput";

import { digestInboundVideos, type InboundFile } from "./mediaInput";

/* Relay originals: a downloaded video becomes key frames (extra native images
   within the ten-image input limit) and a note with a local transcript; bytes
   that are not a video stay an ordinary file with a note. */

let directory: string;
beforeEach(() => { directory = fs.mkdtempSync(path.join(os.tmpdir(), "relay-video-")); });
afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);
const PROBE_JSON = JSON.stringify({ format: { format_name: "mov,mp4", duration: "6.0" },
  streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }, { codec_type: "audio", codec_name: "aac" }] });
const run: VideoCommandRunner = async (command, args) => {
  if (command === "ffprobe") return args.at(-1)!.includes("fake") ? { status: 1, stdout: "", stderr: "" } : { status: 0, stdout: PROBE_JSON, stderr: "" };
  if (args.includes("null")) return { status: 0, stdout: "", stderr: "pts_time:3" };
  fs.writeFileSync(args.at(-1)!, args.at(-1)!.endsWith(".jpg") ? JPEG : Buffer.from("RIFF"));
  return { status: 0, stdout: "", stderr: "" };
};
const file = (name: string, kind: InboundFile["kind"], mime: string): InboundFile => {
  const target = path.join(directory, name);
  fs.writeFileSync(target, name);
  return { ref: `ref-${name}`, path: target, kind, mime_type: mime };
};

test("a relay video yields frames within the image limit and a transcript note; a fake one is named", async () => {
  const photos = Array.from({ length: 4 }, (_, index) => file(`p${index}.jpg`, "photo", "image/jpeg"));
  const video = file("0.mp4", "video", "video/mp4");
  const fake = file("fake.mp4", "document", "video/mp4");
  const result = await digestInboundVideos([...photos, video, fake], directory, Date.now() + 600_000, Date.now, () => {},
    { run, transcribe: async () => "hello <there>" });
  expect(result.frames).toHaveLength(6);
  expect(result.frames.every(frame => frame.kind === "photo" && frame.mime_type === "image/jpeg" && frame.ref.startsWith("ref-0.mp4#frame-"))).toBe(true);
  expect(result.frames.every(frame => frame.snapshot?.size === JPEG.length)).toBe(true);
  expect(result.notes[0]).toContain("Attached 6 key frames in order");
  expect(result.notes[0]).toContain("hello \\u003cthere>");
  expect(result.notes[1]).toBe(`[${fake.path} is not a readable video; treat it as an ordinary file.]`);
});

test("no time left before the answer reserve leaves the path and a note", async () => {
  const video = file("0.mp4", "video", "video/mp4");
  const result = await digestInboundVideos([video], directory, Date.now() + 30_000, Date.now, () => {}, { run });
  expect(result.frames).toEqual([]);
  expect(result.notes).toEqual([`[Video ${video.path}: no time was left to read it. Open it by its path.]`]);
});

test("a cancelled request stops between videos", async () => {
  const video = file("0.mp4", "video", "video/mp4");
  await expect(digestInboundVideos([video], directory, Date.now() + 600_000, Date.now, () => { throw new Error("lease_lost"); }, { run }))
    .rejects.toThrow("lease_lost");
});
