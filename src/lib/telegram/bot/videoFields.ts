import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { probeDisplayedVideo, runVideoCommand, type VideoCommandRunner, type VideoDependencies } from "@/lib/videoInput";

/** The Bot API's bounds for `thumbnail`: a JPEG under 200 kB, at most 320 px per side. */
export const THUMBNAIL_MAX_SIDE = 320;
export const THUMBNAIL_MAX_BYTES = 200_000;
/** One deadline for the probe and the thumbnail together. */
const VIDEO_FIELDS_TIMEOUT_MS = 10_000;

/** Optional `sendVideo` fields of the Bot API (https://core.telegram.org/bots/api#sendvideo). */
export interface TelegramVideoFields {
  width?: number;
  height?: number;
  duration?: number;
  thumbnail?: Blob;
}

/**
 * What Telegram is told about an MP4: its displayed size, its length in whole
 * seconds and a thumbnail. ffprobe and ffmpeg read a private copy of the bytes
 * being sent, so a file replaced on disk meanwhile cannot describe them. Any
 * failure leaves the fields out; it never stops the send.
 */
export async function telegramVideoFields(file: Blob, dependencies: VideoDependencies = {}): Promise<TelegramVideoFields> {
  const now = dependencies.now ?? Date.now;
  const deadlineAt = now() + VIDEO_FIELDS_TIMEOUT_MS;
  const command = dependencies.run ?? runVideoCommand;
  const run: VideoCommandRunner = async (name, args, timeoutMs) => {
    const remaining = deadlineAt - now();
    return remaining > 0 ? command(name, args, Math.min(timeoutMs, remaining)) : { status: null, stdout: "", stderr: "", failure: "timeout" };
  };
  let directory: string | null = null;
  try {
    directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "delegatus-telegram-video-"));
    const source = path.join(directory, "video.mp4");
    await fs.promises.writeFile(source, Buffer.from(await file.arrayBuffer()), { mode: 0o600 });
    const probed = await probeDisplayedVideo(source, { ...dependencies, run });
    if (probed.kind !== "video") return {};
    const { width, height, durationSeconds } = probed.probe;
    const fields: TelegramVideoFields = { width, height, duration: Math.max(1, Math.round(durationSeconds)) };
    try {
      const target = path.join(directory, "thumbnail.jpg");
      const scale = Math.min(1, THUMBNAIL_MAX_SIDE / Math.max(width, height));
      const side = (value: number) => Math.max(1, Math.round(value * scale));
      /* ffmpeg applies the rotation itself before this filter. */
      const made = await run(dependencies.ffmpeg ?? "ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-threads", "1",
        "-ss", String(Math.min(1, durationSeconds / 2)), "-i", source, "-an", "-frames:v", "1",
        "-vf", `scale=${side(width)}:${side(height)},setsar=1`, "-q:v", "4", target], VIDEO_FIELDS_TIMEOUT_MS);
      if (made.status === 0) {
        const bytes = await fs.promises.readFile(target);
        if (bytes.length > 0 && bytes.length < THUMBNAIL_MAX_BYTES) fields.thumbnail = new Blob([Uint8Array.from(bytes)], { type: "image/jpeg" });
      }
    } catch { /* The size and length still go without a thumbnail. */ }
    return fields;
  } catch {
    return {};
  } finally {
    if (directory) await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
  }
}
