import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import {
  chooseFrameTimes,
  digestVideo,
  formatVideoTimestamp,
  probeDisplayedVideo,
  probeVideo,
  videoDigestText,
  videoPathsInText,
  videoToolPath,
  type VideoCommandRunner,
  type VideoProbe,
} from "./videoInput";

let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "video-input-")); });
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

const PROBE: VideoProbe = { durationSeconds: 6, width: 640, height: 360, hasAudio: true, container: "mov,mp4", codec: "h264" };
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46, 0, 1, 0xff, 0xd9]);

/** A scripted ffmpeg: writes the output path it is given and records each call. */
function fakeFfmpeg(options: { scenes?: number[]; missing?: boolean; sceneTimeout?: boolean } = {}) {
  const calls: string[][] = [];
  const run: VideoCommandRunner = async (command, args) => {
    calls.push([command, ...args]);
    if (options.missing) return { status: null, stdout: "", stderr: "", failure: "missing" };
    if (args.includes("null")) {
      if (options.sceneTimeout) return { status: null, stdout: "", stderr: "", failure: "timeout" };
      return { status: 0, stdout: "", stderr: (options.scenes ?? []).map(time => `[Parsed_showinfo_2] n: 0 pts_time:${time} `).join("\n") };
    }
    const target = args.at(-1)!;
    fs.writeFileSync(target, target.endsWith(".jpg") ? JPEG : Buffer.from("RIFF"));
    return { status: 0, stdout: "", stderr: "" };
  };
  return { run, calls };
}

describe("frame choice", () => {
  test("scene changes come first, uniform samples fill the rest, at most twelve", () => {
    expect(chooseFrameTimes(6, [3.0])).toEqual([0.25, 0.75, 1.25, 1.75, 2.25, 2.75, 3, 3.25, 3.75, 4.25, 4.75, 5.25]);
    expect(chooseFrameTimes(6, [3.0], 4)).toEqual([0.75, 2.25, 3, 3.75]);
  });

  test("many scene changes are thinned evenly to half the cap", () => {
    /* Offset from the uniform grid ((i + 0.5) * 5 s) so a uniform sample never
       coincides with a scene time. */
    const scenes = Array.from({ length: 40 }, (_, index) => index + 0.3);
    const times = chooseFrameTimes(60, scenes);
    expect(times).toHaveLength(12);
    expect(times.filter(time => scenes.includes(time))).toHaveLength(6);
  });

  test("an empty or zero-length video yields no frames", () => {
    expect(chooseFrameTimes(0, [1])).toEqual([]);
    expect(chooseFrameTimes(5, [], 0)).toEqual([]);
  });

  test("timestamps read as mm:ss.s, with hours past an hour", () => {
    expect(formatVideoTimestamp(3)).toBe("00:03.0");
    expect(formatVideoTimestamp(75.25)).toBe("01:15.3");
    expect(formatVideoTimestamp(3725)).toBe("1:02:05.0");
  });
});

describe("probe", () => {
  test("ffprobe decides: a missing tool, a refusal and an image are not videos", async () => {
    const file = path.join(root, "a.mp4");
    fs.writeFileSync(file, "x");
    expect(await probeVideo(file, { run: async () => ({ status: null, stdout: "", stderr: "", failure: "missing" }) }))
      .toEqual({ kind: "unavailable", reason: "ffprobe is not installed" });
    expect(await probeVideo(file, { run: async () => ({ status: null, stdout: "", stderr: "", failure: "timeout" }) }))
      .toEqual({ kind: "unavailable", reason: "ffprobe timed out" });
    expect(await probeVideo(file, { run: async () => ({ status: 1, stdout: "", stderr: "Invalid data" }) })).toEqual({ kind: "not-video" });
    const image = JSON.stringify({ format: { format_name: "png_pipe", duration: "0.04" }, streams: [{ codec_type: "video", codec_name: "png", width: 10, height: 10 }] });
    expect(await probeVideo(file, { run: async () => ({ status: 0, stdout: image, stderr: "" }) })).toEqual({ kind: "not-video" });
    const real = JSON.stringify({ format: { format_name: "mov,mp4", duration: "6.0" },
      streams: [{ codec_type: "video", codec_name: "h264", width: 640, height: 360 }, { codec_type: "audio", codec_name: "aac" }] });
    expect(await probeVideo(file, { run: async () => ({ status: 0, stdout: real, stderr: "" }) }))
      .toEqual({ kind: "video", probe: { durationSeconds: 6, width: 640, height: 360, hasAudio: true, container: "mov,mp4", codec: "h264" } });
  });
});

describe("displayed size", () => {
  const scripted = (stream: object) => async () => ({ status: 0, stderr: "", stdout: JSON.stringify({ format: { format_name: "mov,mp4", duration: "6.0" },
    streams: [{ codec_type: "video", codec_name: "h264", width: 720, height: 576, ...stream }] }) });
  test.each([
    ["no side data", {}, [720, 576]],
    ["90 degrees", { side_data_list: [{}, { rotation: 90 }] }, [576, 720]],
    ["-90 degrees", { side_data_list: [{ rotation: -90 }] }, [576, 720]],
    ["270 degrees", { side_data_list: [{ rotation: 270 }] }, [576, 720]],
    ["180 degrees", { side_data_list: [{ rotation: -180 }] }, [720, 576]],
    ["the older rotate tag", { tags: { rotate: "90" } }, [576, 720]],
    ["an unreadable rotate tag", { tags: { rotate: "sideways" } }, [720, 576]],
    ["wide pixels", { sample_aspect_ratio: "16:15" }, [768, 576]],
    ["wide pixels turned", { sample_aspect_ratio: "16:15", side_data_list: [{ rotation: 90 }] }, [576, 768]],
    ["an unknown pixel aspect", { sample_aspect_ratio: "0:1" }, [720, 576]],
  ] as const)("%s", async (_label, stream, [width, height]) => {
    const run = scripted(stream);
    expect(await probeDisplayedVideo("clip.mp4", { run })).toMatchObject({ kind: "video", probe: { width, height, durationSeconds: 6 } });
    /* Every other caller keeps the stored size. */
    expect(await probeVideo("clip.mp4", { run })).toMatchObject({ kind: "video", probe: { width: 720, height: 576 } });
  });
  test("a missing tool is reported the same way", async () => {
    expect(await probeDisplayedVideo("clip.mp4", { run: async () => ({ status: null, stdout: "", stderr: "", failure: "missing" }) }))
      .toEqual({ kind: "unavailable", reason: "ffprobe is not installed" });
  });
});

describe("digest", () => {
  const file = () => { const target = path.join(root, "clip.mp4"); fs.writeFileSync(target, "video bytes"); return target; };

  test("frames, audio and transcript, with timestamps in the note; a retry reuses the digest", async () => {
    const ffmpeg = fakeFfmpeg({ scenes: [3] });
    const transcripts: string[] = [];
    const options = { maxFrames: 12, audio: false, transcribe: true, cacheRoot: path.join(root, "cache"), deadlineAt: Date.now() + 60_000 };
    const transcribe = async (audio: string) => { transcripts.push(audio); return "a beep"; };
    const digest = await digestVideo(file(), PROBE, options, { run: ffmpeg.run, transcribe });
    expect(digest.frames.map(frame => frame.seconds)).toContain(3);
    expect(digest.frames).toHaveLength(12);
    expect(digest.audioPath).toBeNull();
    expect(digest.speech).toBe("a beep");
    expect(digest.notes).toEqual([]);
    const text = videoDigestText(digest);
    expect(text).toContain("Attached 12 key frames in order, at 00:00.3");
    expect(text).toContain("00:03.0");
    expect(text).toContain("Transcript of its audio (local faster-whisper): a beep");
    const callsBefore = ffmpeg.calls.length;
    const again = await digestVideo(path.join(root, "clip.mp4"), PROBE, options, { run: ffmpeg.run, transcribe });
    expect(ffmpeg.calls.length).toBe(callsBefore);
    expect(transcripts).toHaveLength(1);
    expect(again.frames).toEqual(digest.frames);
  });

  test("a missing ffmpeg leaves no frames and says so", async () => {
    const digest = await digestVideo(file(), PROBE, { maxFrames: 12, audio: true, transcribe: false, cacheRoot: path.join(root, "cache"),
      deadlineAt: Date.now() + 60_000 }, { run: fakeFfmpeg({ missing: true }).run });
    expect(digest.frames).toEqual([]);
    expect(digest.audioPath).toBeNull();
    expect(digest.notes).toContain("ffmpeg is not installed, so no frames or audio could be extracted.");
  });

  test("a scene-detection timeout falls back to uniform frames and is named", async () => {
    const digest = await digestVideo(file(), PROBE, { maxFrames: 6, audio: true, transcribe: false, cacheRoot: path.join(root, "cache"),
      deadlineAt: Date.now() + 60_000 }, { run: fakeFfmpeg({ sceneTimeout: true }).run });
    expect(digest.frames.map(frame => frame.seconds)).toEqual([0.5, 1.5, 2.5, 3.5, 4.5, 5.5]);
    expect(digest.audioPath).not.toBeNull();
    expect(digest.notes).toEqual(["Scene-change detection ran out of time; frames are uniform samples only."]);
  });

  test("a spent deadline returns what is there with a partial note", async () => {
    let clock = 1_000_000;
    const digest = await digestVideo(file(), PROBE, { maxFrames: 12, audio: false, transcribe: true, cacheRoot: path.join(root, "cache"),
      deadlineAt: clock + 400 }, { run: fakeFfmpeg().run, now: () => clock, transcribe: async () => { throw new Error("unreachable"); } });
    clock += 1;
    expect(digest.frames).toEqual([]);
    expect(digest.notes.join(" ")).toContain("No time was left");
  });

  test("a failing or missing transcriber is named, never thrown", async () => {
    const digest = await digestVideo(file(), PROBE, { maxFrames: 0, audio: false, transcribe: true, cacheRoot: path.join(root, "cache"),
      deadlineAt: Date.now() + 60_000 }, { run: fakeFfmpeg().run, transcribe: async () => { throw new Error("the local faster-whisper helper is not installed"); } });
    expect(digest.speech).toBeNull();
    expect(digest.notes).toEqual(["No transcript: the local faster-whisper helper is not installed."]);
  });

  test("a video without audio says so and runs no transcription", async () => {
    const digest = await digestVideo(file(), { ...PROBE, hasAudio: false }, { maxFrames: 0, audio: false, transcribe: true,
      cacheRoot: path.join(root, "cache"), deadlineAt: Date.now() + 60_000 }, { run: fakeFfmpeg().run, transcribe: async () => "never" });
    expect(digest.speech).toBeNull();
    expect(digest.notes).toEqual(["The video has no audio track."]);
  });
});

describe("attachment paths", () => {
  test("only existing video files under a root, on their own line or as a relay local_path", () => {
    const inbox = path.join(root, "inbox");
    fs.mkdirSync(inbox);
    const clip = path.join(inbox, "clip.mov");
    const notes = path.join(inbox, "notes.pdf");
    fs.writeFileSync(clip, "x");
    fs.writeFileSync(notes, "x");
    const outside = path.join(root, "outside.mp4");
    fs.writeFileSync(outside, "x");
    const link = path.join(inbox, "link.mp4");
    fs.symlinkSync(outside, link);
    const relay = JSON.stringify([{ ref: "r1", local_path: clip }]);
    const text = ["see", clip, notes, outside, link, path.join(inbox, "missing.webm"), `${inbox}/../outside.mp4`, `<inbound_media>\n${relay}\n</inbound_media>`].join("\n");
    expect(videoPathsInText(text, [inbox])).toEqual([clip]);
    expect(videoPathsInText("mentions clip.mp4 inline", [inbox])).toEqual([]);
  });

  test("a .mov is remuxed for the Video Understanding app; .mp4 and .webm pass as they are", async () => {
    const mov = path.join(root, "clip.mov");
    fs.writeFileSync(mov, "x");
    const ffmpeg = fakeFfmpeg();
    expect(await videoToolPath(path.join(root, "clip.mp4"), path.join(root, "cache"), Date.now() + 10_000, { run: ffmpeg.run })).toBe(path.join(root, "clip.mp4"));
    const remuxed = await videoToolPath(mov, path.join(root, "cache"), Date.now() + 10_000, { run: ffmpeg.run });
    expect(remuxed).toMatch(/remux\.mp4$/);
    expect(ffmpeg.calls.at(-1)).toContain("copy");
    const failed = await videoToolPath(mov, path.join(root, "cache2"), Date.now() + 10_000, { run: async () => ({ status: 1, stdout: "", stderr: "" }) });
    expect(failed).toBeNull();
  });
});

const realFfmpeg = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
describe.skipIf(!realFfmpeg)("real ffmpeg", () => {
  test("a synthetic video with a cut at 00:03 yields a frame at the cut, JPEGs within 1280 px", async () => {
    // Blue to yellow: the scene score reads luma, and a blue and a red of equal luma score near zero.
    const file = path.join(root, "cut.mp4");
    const made = spawnSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", "color=c=0x1f4fbf:s=1920x1080:r=25:d=3",
      "-f", "lavfi", "-i", "color=c=0xf0d040:s=1920x1080:r=25:d=3", "-filter_complex", "[0:v][1:v]concat=n=2:v=1:a=0[v]", "-map", "[v]",
      "-c:v", "libx264", "-pix_fmt", "yuv420p", file]);
    expect(made.status).toBe(0);
    const probed = await probeVideo(file);
    if (probed.kind !== "video") throw new Error("expected a video");
    expect(probed.probe).toMatchObject({ width: 1920, height: 1080, hasAudio: false });
    const digest = await digestVideo(file, probed.probe, { maxFrames: 12, audio: true, transcribe: false, cacheRoot: path.join(root, "cache"),
      deadlineAt: Date.now() + 60_000 });
    expect(digest.frames.map(frame => frame.seconds)).toContain(3);
    expect(digest.frames.length).toBeLessThanOrEqual(12);
    const size = spawnSync("ffprobe", ["-v", "error", "-show_entries", "stream=width,height", "-of", "csv=p=0", digest.frames[0]!.path]).stdout.toString().trim();
    expect(size).toBe("1280,720");
    expect(digest.audioPath).toBeNull();
  }, 60_000);

  test("random bytes named .webm are not a video", async () => {
    const file = path.join(root, "noise.webm");
    fs.writeFileSync(file, Buffer.from(Array.from({ length: 4096 }, (_, index) => (index * 7919) % 256)));
    expect(await probeVideo(file)).toEqual({ kind: "not-video" });
  });
});
