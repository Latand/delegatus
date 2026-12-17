import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { inboxDir, statePath } from "@/lib/configDir";
import { ownerRunRoot } from "@/lib/externalRelay/runDirectory";
import {
  digestVideo,
  MAX_VIDEO_FRAMES,
  probeVideo,
  videoDigestText,
  videoPathsInText,
  type VideoDependencies,
} from "@/lib/videoInput";

import { MAX_STRUCTURED_IMAGE_TOTAL_BYTES, MAX_STRUCTURED_IMAGES, type RuntimeImageUpload } from "./runtimeImageStore";
import { MAX_STRUCTURED_TEXT_BYTES } from "./structuredContent";

/** The whole Claude digest of one message, frames and transcript together. */
export const CLAUDE_VIDEO_BUDGET_MS = 150_000;
const MAX_VIDEOS_PER_MESSAGE = 4;
/** Room the delivery leaves for its own marker and framing. */
const TEXT_HEADROOM_BYTES = 1024;

export function videoAttachmentRoots(): string[] {
  return [path.join(inboxDir(), "files"), ownerRunRoot()];
}

export function videoDigestRoot(): string {
  try { return statePath("video-digests"); } catch { return path.join(os.tmpdir(), "delegatus-video-digests"); }
}

export interface ClaudeVideoMessage {
  text: string;
  images?: RuntimeImageUpload[];
  imageRefs?: { bytes: number }[];
}

/**
 * Claude reads a video as key frames (image blocks under the structured image
 * limits) plus a local faster-whisper transcript, folded into the message
 * before its images are stored and its digest is taken, so the delivered
 * record, its echo and a retry all carry the same content. A message that
 * names no video, or whose files are not videos, comes back unchanged.
 */
export async function withClaudeVideoDigests<T extends ClaudeVideoMessage>(message: T, options: {
  roots?: readonly string[]; cacheRoot?: string; budgetMs?: number; now?: () => number; dependencies?: VideoDependencies;
} = {}): Promise<T> {
  let files: string[];
  try { files = videoPathsInText(message.text, options.roots ?? videoAttachmentRoots()); } catch { return message; }
  if (!files.length) return message;
  const now = options.now ?? Date.now;
  const deadlineAt = now() + (options.budgetMs ?? CLAUDE_VIDEO_BUDGET_MS);
  const images = [...(message.images ?? [])];
  let imageCount = images.length + (message.imageRefs?.length ?? 0);
  let imageBytes = images.reduce((total, image) => total + Buffer.byteLength(image.base64, "base64"), 0)
    + (message.imageRefs ?? []).reduce((total, ref) => total + ref.bytes, 0);
  const notes: string[] = [];
  for (const file of files.slice(0, MAX_VIDEOS_PER_MESSAGE)) {
    try {
      const probed = await probeVideo(file, options.dependencies);
      if (probed.kind === "not-video") continue;
      if (probed.kind === "unavailable") { notes.push(`[Video ${file} was not processed: ${probed.reason}. Open it by its path.]`); continue; }
      const room = Math.max(0, Math.min(MAX_VIDEO_FRAMES, MAX_STRUCTURED_IMAGES - imageCount));
      const digest = await digestVideo(file, probed.probe, { maxFrames: room, audio: false, transcribe: true,
        cacheRoot: options.cacheRoot ?? videoDigestRoot(), deadlineAt }, { ...options.dependencies, now });
      const attached: typeof digest.frames = [];
      for (const frame of digest.frames) {
        const data = await fs.promises.readFile(frame.path);
        if (imageCount + 1 > MAX_STRUCTURED_IMAGES || imageBytes + data.byteLength > MAX_STRUCTURED_IMAGE_TOTAL_BYTES) break;
        images.push({ base64: data.toString("base64"), mime: "image/jpeg" });
        imageCount += 1; imageBytes += data.byteLength;
        attached.push(frame);
      }
      if (attached.length < digest.frames.length) digest.notes.push(`Only ${attached.length} of ${digest.frames.length} frames fit the message's image limit.`);
      if (!room && probed.probe.durationSeconds > 0) digest.notes.push("The message already holds its image limit, so no frames are attached.");
      notes.push(videoDigestText({ ...digest, frames: attached }));
    } catch (error) {
      notes.push(`[Video ${file} could not be processed: ${error instanceof Error ? error.message : String(error)}. Open it by its path.]`);
    }
  }
  if (!notes.length) return message;
  /* The operator's own text is never cut; the notes take what room is left. */
  const room = MAX_STRUCTURED_TEXT_BYTES - TEXT_HEADROOM_BYTES - Buffer.byteLength(message.text) - 1;
  let note = notes.join("\n");
  if (Buffer.byteLength(note) > room) {
    const suffix = "… (cut to fit the message limit)]";
    note = room > Buffer.byteLength(suffix) + 64
      ? Buffer.from(note).subarray(0, room - Buffer.byteLength(suffix)).toString("utf8").replace(/\uFFFD+$/, "") + suffix
      : "";
  }
  const text = note ? `${message.text}\n${note}` : message.text;
  return { ...message, text, ...(images.length ? { images } : {}) };
}
