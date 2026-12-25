import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Video attachments for agents (composer inbox files and relay originals).
 *
 * A GPT-6.3 Astra Codex session whose account offers the Video Understanding
 * app reads a video itself: it is handed the local path and calls
 * `video_understanding.get_metadata` and `video_understanding.video_view`.
 * Everything else gets a small, bounded digest made here with the local
 * ffmpeg/ffprobe and, for a transcript, the local faster-whisper helper: key
 * frames (uniform samples plus scene changes, at most twelve, JPEG at most 1280
 * px on a side, each with its timestamp), the audio track (for a Codex model
 * that takes audio input) or a transcript of it (for every other engine).
 *
 * Nothing here calls a network service. Every step has a deadline; a missing
 * tool, a timeout or a refusal is reported as a plain note and never stops the
 * message. A file whose bytes are not a video stays an ordinary file.
 */

export const VIDEO_INPUT_EXTENSIONS: ReadonlySet<string> = new Set([".mp4", ".mov", ".webm"]);
/** The Video Understanding tool reads these containers ("Inspect an MP4 or WebM"). */
export const VIDEO_TOOL_EXTENSIONS: ReadonlySet<string> = new Set([".mp4", ".webm"]);
export const MAX_VIDEO_FRAMES = 12;
export const VIDEO_FRAME_MAX_SIDE = 1280;
/** Audio handed to a model is cut at ten minutes; a longer track is named partial. */
export const MAX_VIDEO_AUDIO_SECONDS = 600;
export const MAX_VIDEO_TRANSCRIPT_CHARS = 6000;
const SCENE_THRESHOLD = 0.2;
const PROBE_TIMEOUT_MS = 10_000;
const COMMAND_OUTPUT_LIMIT = 4 * 1024 * 1024;
const DIGEST_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export interface VideoCommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  /** `missing`: the executable is not installed; `timeout`: the deadline ended it. */
  failure?: "missing" | "timeout";
}

export type VideoCommandRunner = (command: string, args: readonly string[], timeoutMs: number) => Promise<VideoCommandResult>;
export type VideoTranscriber = (audioPath: string, timeoutMs: number) => Promise<string>;

/** Runs one ffmpeg/ffprobe call in its own process group; the deadline ends the group. */
export const runVideoCommand: VideoCommandRunner = (command, args, timeoutMs) => new Promise((resolve) => {
  let stdout = "", stderr = "", settled = false, timedOut = false;
  const child = spawn(command, [...args], { stdio: ["ignore", "pipe", "pipe"], detached: true });
  const finish = (result: VideoCommandResult) => { if (!settled) { settled = true; clearTimeout(timer); resolve(result); } };
  const stop = () => { try { if (child.pid) process.kill(-child.pid, "SIGKILL"); } catch { /* already gone */ } };
  const timer = setTimeout(() => { timedOut = true; stop(); }, Math.max(1, timeoutMs));
  const collect = (target: "stdout" | "stderr") => (chunk: Buffer) => {
    if (target === "stdout") stdout += chunk; else stderr += chunk;
    if (stdout.length + stderr.length > COMMAND_OUTPUT_LIMIT) stop();
  };
  child.stdout!.on("data", collect("stdout"));
  child.stderr!.on("data", collect("stderr"));
  child.once("error", (error: NodeJS.ErrnoException) => finish({ status: null, stdout, stderr,
    failure: error.code === "ENOENT" ? "missing" : undefined }));
  child.once("close", (status) => finish({ status, stdout, stderr, ...(timedOut ? { failure: "timeout" as const } : {}) }));
});

export interface VideoDependencies {
  run?: VideoCommandRunner;
  transcribe?: VideoTranscriber;
  ffmpeg?: string;
  ffprobe?: string;
  now?: () => number;
}

export interface VideoProbe {
  durationSeconds: number;
  width: number;
  height: number;
  hasAudio: boolean;
  container: string;
  codec: string;
}

export type VideoProbeResult =
  | { kind: "video"; probe: VideoProbe }
  | { kind: "not-video" }
  | { kind: "unavailable"; reason: string };

const IMAGE_CODECS = new Set(["mjpeg", "png", "gif", "webp", "bmp", "tiff", "jpeg2000"]);

export function hasVideoExtension(file: string): boolean {
  return VIDEO_INPUT_EXTENSIONS.has(path.extname(file).toLowerCase());
}

const PROBE_ENTRIES = "format=format_name,duration:stream=codec_type,codec_name,width,height,duration";
/** `rotation` is the display matrix; ffprobe before 5.0 also writes it as a `rotate` tag. */
const DISPLAY_ENTRIES = `${PROBE_ENTRIES},sample_aspect_ratio:stream_tags=rotate:stream_side_data=rotation`;

interface ProbedStream {
  codec_type?: string;
  codec_name?: string;
  width?: number;
  height?: number;
  duration?: string;
  sample_aspect_ratio?: string;
  tags?: { rotate?: string };
  side_data_list?: { rotation?: number }[];
}

/** ffprobe decides: a name ending in .mp4 whose bytes hold no decodable moving
    video stream is an ordinary file. Width and height are the stored ones. */
export async function probeVideo(file: string, dependencies: VideoDependencies = {}): Promise<VideoProbeResult> {
  return (await readProbe(file, PROBE_ENTRIES, dependencies)).result;
}

/** {@link probeVideo} with the width and height a player shows: the pixel
    aspect ratio applied, then the rotation the file asks for. */
export async function probeDisplayedVideo(file: string, dependencies: VideoDependencies = {}): Promise<VideoProbeResult> {
  const { result, stream } = await readProbe(file, DISPLAY_ENTRIES, dependencies);
  if (result.kind !== "video" || !stream) return result;
  const { probe } = result;
  const aspect = /^([1-9]\d*):([1-9]\d*)$/.exec(stream.sample_aspect_ratio ?? "");
  const width = aspect ? Math.max(1, Math.round(probe.width * Number(aspect[1]) / Number(aspect[2]))) : probe.width;
  const rotation = stream.side_data_list?.find(data => typeof data.rotation === "number")?.rotation ?? Number(stream.tags?.rotate ?? 0);
  /* Like ffmpeg's own autorotation, within one degree of a quarter turn. */
  const quarterTurned = Math.abs(Math.abs(rotation) % 180 - 90) < 1;
  return { kind: "video", probe: { ...probe, width: quarterTurned ? probe.height : width, height: quarterTurned ? width : probe.height } };
}

async function readProbe(file: string, entries: string, dependencies: VideoDependencies): Promise<{ result: VideoProbeResult; stream?: ProbedStream }> {
  const run = dependencies.run ?? runVideoCommand;
  const result = await run(dependencies.ffprobe ?? "ffprobe", ["-v", "error", "-show_entries", entries, "-of", "json", file], PROBE_TIMEOUT_MS);
  if (result.failure === "missing") return { result: { kind: "unavailable", reason: "ffprobe is not installed" } };
  if (result.failure === "timeout") return { result: { kind: "unavailable", reason: "ffprobe timed out" } };
  if (result.status !== 0) return { result: { kind: "not-video" } };
  let parsed: { format?: { format_name?: string; duration?: string }; streams?: ProbedStream[] };
  try { parsed = JSON.parse(result.stdout); } catch { return { result: { kind: "not-video" } }; }
  const streams = parsed.streams ?? [];
  const video = streams.find(stream => stream.codec_type === "video" && !IMAGE_CODECS.has(stream.codec_name ?? ""));
  const container = parsed.format?.format_name ?? "";
  const durationSeconds = Number(parsed.format?.duration ?? video?.duration);
  if (!video || /(^|,)(image2|[a-z0-9]+_pipe)(,|$)/.test(container) || !Number.isFinite(durationSeconds) || durationSeconds <= 0
    || !Number.isInteger(video.width) || !Number.isInteger(video.height)) return { result: { kind: "not-video" } };
  return { stream: video, result: { kind: "video", probe: { durationSeconds, width: video.width!, height: video.height!,
    hasAudio: streams.some(stream => stream.codec_type === "audio"), container, codec: video.codec_name ?? "" } } };
}

/**
 * Twelve moments at most: every detected scene change first (evenly thinned
 * when there are too many), then uniform samples across the duration where no
 * chosen frame is already near. Pure, so the choice is the same on a retry.
 */
export function chooseFrameTimes(durationSeconds: number, sceneTimes: readonly number[], cap = MAX_VIDEO_FRAMES): number[] {
  if (!(durationSeconds > 0) || cap <= 0) return [];
  const round = (value: number) => Math.round(value * 100) / 100;
  const last = Math.max(0, durationSeconds - 0.05);
  const scenes = [...new Set(sceneTimes.filter(time => time > 0 && time < durationSeconds).map(round))].sort((a, b) => a - b);
  const sceneBudget = Math.min(scenes.length, Math.ceil(cap / 2));
  const keptScenes = sceneBudget >= scenes.length ? scenes
    : Array.from({ length: sceneBudget }, (_, index) => scenes[Math.floor(index * scenes.length / sceneBudget)]!);
  const gap = durationSeconds / (cap * 2);
  const chosen = [...keptScenes];
  const uniformCount = cap;
  for (let index = 0; index < uniformCount && chosen.length < cap; index += 1) {
    const time = round(Math.min(last, (index + 0.5) * durationSeconds / uniformCount));
    if (chosen.every(other => Math.abs(other - time) >= gap)) chosen.push(time);
  }
  return [...new Set(chosen)].sort((a, b) => a - b).slice(0, cap);
}

/** `mm:ss.s`, or `h:mm:ss.s` past an hour. */
export function formatVideoTimestamp(seconds: number): string {
  const tenths = Math.max(0, Math.round(seconds * 10));
  const hours = Math.floor(tenths / 36000), minutes = Math.floor(tenths % 36000 / 600), rest = tenths % 600 / 10;
  const mmss = `${String(minutes).padStart(2, "0")}:${rest.toFixed(1).padStart(4, "0")}`;
  return hours ? `${hours}:${mmss}` : mmss;
}

export interface VideoFrame { path: string; seconds: number }

export interface VideoDigestOptions {
  /** Frames to extract, 0 for none. */
  maxFrames: number;
  /** Keep the audio track as a file for a model that takes audio input. */
  audio: boolean;
  /** Transcribe the audio track with the local faster-whisper helper. */
  transcribe: boolean;
  /** Where digests are kept, one directory per video content digest. */
  cacheRoot: string;
  /** Absolute deadline (epoch ms) for the whole digest. */
  deadlineAt: number;
}

export interface VideoDigest {
  file: string;
  probe: VideoProbe;
  frames: VideoFrame[];
  audioPath: string | null;
  /** The local faster-whisper text of the audio track; null when not transcribed. */
  speech: string | null;
  /** Plain sentences naming whatever is missing or cut short. */
  notes: string[];
}

async function fileDigest(file: string): Promise<string> {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

/** Old digests leave after a week; each new digest sweeps once. */
async function sweepDigests(root: string, now: number): Promise<void> {
  let entries: fs.Dirent[];
  try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[a-f0-9]{24}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    try {
      const stat = await fs.promises.stat(directory);
      if (now - stat.mtimeMs > DIGEST_RETENTION_MS) await fs.promises.rm(directory, { recursive: true, force: true });
    } catch { /* gone already */ }
  }
}

interface CachedDigest { frames: VideoFrame[]; audioPath: string | null; speech: string | null; notes: string[]; options: string }

/**
 * The bounded fallback digest of one video. A second call for the same bytes
 * and options answers from the cached manifest, so a retried delivery carries
 * the same frames and text.
 */
export async function digestVideo(file: string, probe: VideoProbe, options: VideoDigestOptions, dependencies: VideoDependencies = {}): Promise<VideoDigest> {
  const run = dependencies.run ?? runVideoCommand;
  const now = dependencies.now ?? Date.now;
  const ffmpeg = dependencies.ffmpeg ?? "ffmpeg";
  const remaining = () => options.deadlineAt - now();
  const notes: string[] = [];
  const key = (await fileDigest(file)).slice(0, 24);
  const directory = path.join(options.cacheRoot, key);
  const optionKey = JSON.stringify([options.maxFrames, options.audio, options.transcribe]);
  const manifestPath = path.join(directory, `digest-${crypto.createHash("sha256").update(optionKey).digest("hex").slice(0, 12)}.json`);
  try {
    const cached = JSON.parse(await fs.promises.readFile(manifestPath, "utf8")) as CachedDigest;
    if (cached.options === optionKey && cached.frames.every(frame => fs.existsSync(frame.path))
      && (!cached.audioPath || fs.existsSync(cached.audioPath))) {
      await fs.promises.utimes(directory, new Date(), new Date()).catch(() => {});
      return { file, probe, frames: cached.frames, audioPath: cached.audioPath, speech: cached.speech, notes: cached.notes };
    }
  } catch { /* no usable cache */ }
  await sweepDigests(options.cacheRoot, now());
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  let ffmpegMissing = false;
  const frames: VideoFrame[] = [];
  if (options.maxFrames > 0) {
    let scenes: number[] = [];
    const sceneBudget = Math.min(remaining() / 3, 60_000);
    if (sceneBudget > 500) {
      const detected = await run(ffmpeg, ["-hide_banner", "-nostats", "-i", file, "-an", "-vf",
        `scale=320:-2,select='gt(scene,${SCENE_THRESHOLD})',showinfo`, "-f", "null", "-"], sceneBudget);
      if (detected.failure === "missing") ffmpegMissing = true;
      else {
        scenes = [...detected.stderr.matchAll(/pts_time:([0-9.]+)/g)].map(match => Number(match[1])).filter(Number.isFinite);
        if (detected.failure === "timeout") notes.push("Scene-change detection ran out of time; frames are uniform samples only.");
      }
    } else notes.push("No time was left for scene-change detection; frames are uniform samples only.");
    const times = ffmpegMissing ? [] : chooseFrameTimes(probe.durationSeconds, scenes, options.maxFrames);
    for (const [index, seconds] of times.entries()) {
      if (remaining() < 500) { notes.push(`Frame extraction ran out of time after ${frames.length} of ${times.length} frames.`); break; }
      const target = path.join(directory, `frame-${String(index + 1).padStart(2, "0")}-${formatVideoTimestamp(seconds).replace(/[:.]/g, "_")}.jpg`);
      const extracted = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-ss", String(seconds), "-i", file, "-frames:v", "1",
        "-vf", `scale='min(${VIDEO_FRAME_MAX_SIDE},iw)':'min(${VIDEO_FRAME_MAX_SIDE},ih)':force_original_aspect_ratio=decrease`,
        "-q:v", "4", target], Math.min(remaining(), 20_000));
      if (extracted.failure === "missing") { ffmpegMissing = true; break; }
      if (extracted.status === 0 && fs.existsSync(target) && fs.statSync(target).size > 0) frames.push({ path: target, seconds });
    }
    if (!ffmpegMissing && frames.length < times.length && !notes.some(note => note.startsWith("Frame extraction")))
      notes.push(`Only ${frames.length} of ${times.length} frames could be extracted.`);
  }
  let audioPath: string | null = null;
  let transcript: string | null = null;
  if ((options.audio || options.transcribe) && probe.hasAudio && !ffmpegMissing) {
    if (remaining() < 1000) notes.push("No time was left to extract the audio track.");
    else {
      const target = path.join(directory, "audio.wav");
      const extracted = await run(ffmpeg, ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-vn", "-ac", "1", "-ar", "16000",
        "-t", String(MAX_VIDEO_AUDIO_SECONDS), "-c:a", "pcm_s16le", target], Math.min(remaining(), 60_000));
      if (extracted.failure === "missing") ffmpegMissing = true;
      else if (extracted.status === 0 && fs.existsSync(target)) {
        audioPath = target;
        if (probe.durationSeconds > MAX_VIDEO_AUDIO_SECONDS) notes.push(`The audio track is cut at ${formatVideoTimestamp(MAX_VIDEO_AUDIO_SECONDS)} (partial).`);
      } else notes.push(extracted.failure === "timeout" ? "Audio extraction ran out of time." : "The audio track could not be extracted.");
    }
  }
  if (ffmpegMissing) notes.push("ffmpeg is not installed, so no frames or audio could be extracted.");
  if (options.transcribe && audioPath) {
    const transcribe = dependencies.transcribe ?? defaultTranscriber;
    const budget = Math.min(remaining(), 120_000);
    if (budget < 2000) notes.push("No time was left to transcribe the audio.");
    else {
      try {
        const text = (await transcribe(audioPath, budget)).trim();
        transcript = text.length > MAX_VIDEO_TRANSCRIPT_CHARS ? `${text.slice(0, MAX_VIDEO_TRANSCRIPT_CHARS)}… (partial)` : text;
      } catch (error) {
        notes.push(`No transcript: ${error instanceof Error ? error.message : String(error)}.`);
      }
    }
  }
  if (!options.audio && audioPath) { await fs.promises.rm(audioPath, { force: true }); audioPath = null; }
  if (options.transcribe && !probe.hasAudio) notes.push("The video has no audio track.");
  const cached: CachedDigest = { frames, audioPath, speech: transcript, notes, options: optionKey };
  const partial = notes.length > 0;
  if (!partial) await fs.promises.writeFile(manifestPath, JSON.stringify(cached), { mode: 0o600 }).catch(() => {});
  return { file, probe, frames, audioPath, speech: transcript, notes };
}

async function defaultTranscriber(audioPath: string, timeoutMs: number): Promise<string> {
  const { localTranscribe, localWhisperReady } = await import("@/lib/transcribe/local");
  if (!localWhisperReady()) throw new Error("the local faster-whisper helper is not installed");
  return (await localTranscribe(audioPath, "", { autoLanguage: true, timeoutMs })).text;
}

/** The text an agent reads beside the frames. */
export function videoDigestText(digest: VideoDigest, options: { audioAttached?: boolean } = {}): string {
  const { probe } = digest;
  const lines = [`[Video ${digest.file}: ${formatVideoTimestamp(probe.durationSeconds)} long, ${probe.width}x${probe.height}, ${probe.hasAudio ? "with" : "without"} audio.`];
  if (digest.frames.length) lines.push(`Attached ${digest.frames.length} key frames in order, at ${digest.frames.map(frame => formatVideoTimestamp(frame.seconds)).join(", ")}.`);
  if (options.audioAttached && digest.audioPath) lines.push("Its audio track is attached as audio input.");
  if (digest.speech !== null) lines.push(digest.speech ? `Transcript of its audio (local faster-whisper): ${digest.speech}` : "The local transcript of its audio is empty.");
  lines.push(...digest.notes);
  return `${lines.join("\n")}]`;
}

/** The instruction handed to a session that has the Video Understanding app. */
export function videoToolInstruction(file: string, probe: VideoProbe, toolPath: string): string {
  return [`[Video attachment ${file}: ${formatVideoTimestamp(probe.durationSeconds)} long, ${probe.width}x${probe.height}, ${probe.hasAudio ? "with" : "without"} audio.`,
    `Watch it with the Video Understanding app: call video_understanding.get_metadata with path ${toolPath}, then video_understanding.video_view with the returned source_ref`
      + `${probe.hasAudio ? " and modalities [\"frames\", \"audio\"]" : ""}. Cite moments by their timestamps.]`].join("\n");
}

/** A .mov is remuxed (stream copy, no re-encode) to .mp4 for the Video Understanding app. */
export async function videoToolPath(file: string, cacheRoot: string, deadlineAt: number, dependencies: VideoDependencies = {}): Promise<string | null> {
  const extension = path.extname(file).toLowerCase();
  if (VIDEO_TOOL_EXTENSIONS.has(extension)) return file;
  const run = dependencies.run ?? runVideoCommand;
  const now = dependencies.now ?? Date.now;
  const directory = path.join(cacheRoot, (await fileDigest(file)).slice(0, 24));
  await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
  const target = path.join(directory, "remux.mp4");
  if (fs.existsSync(target) && fs.statSync(target).size > 0) return target;
  const result = await run(dependencies.ffmpeg ?? "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", file, "-c", "copy",
    "-movflags", "+faststart", target], Math.max(1, Math.min(deadlineAt - now(), 60_000)));
  return result.status === 0 && fs.existsSync(target) ? target : null;
}

/**
 * Video files a delivered message names under one of the given roots: each
 * absolute path on a line of its own (how composer attachments are folded in)
 * or as a JSON `local_path` (relay originals). Only existing regular files with
 * a video extension, in order, once each.
 */
export function videoPathsInText(text: string, roots: readonly string[]): string[] {
  const candidates = [
    ...text.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith("/")),
    ...[...text.matchAll(/"local_path":"((?:[^"\\]|\\.)*)"/g)].map(match => { try { return JSON.parse(`"${match[1]}"`) as string; } catch { return ""; } }),
  ];
  const allowed = roots.map(root => path.resolve(root));
  const found: string[] = [];
  for (const candidate of candidates) {
    if (!candidate || !hasVideoExtension(candidate)) continue;
    const resolved = path.resolve(candidate);
    if (resolved !== candidate || found.includes(resolved)) continue;
    if (!allowed.some(root => resolved.startsWith(root + path.sep))) continue;
    try {
      const real = fs.realpathSync(resolved);
      if (!allowed.some(root => { try { return real.startsWith(fs.realpathSync(root) + path.sep); } catch { return false; } })) continue;
      if (!fs.statSync(real).isFile()) continue;
    } catch { continue; }
    found.push(resolved);
  }
  return found;
}
