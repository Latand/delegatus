import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rmdir, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { z } from "zod";
import { statePath } from "@/lib/configDir";
import { procBackend } from "@/lib/proc";
import { ExternalRelayError, readRelayBytesUrl, relayCall } from "./client";
import type { PairedRelay, RelayCloneAvatarJob } from "./store";

type Generating = Extract<RelayCloneAvatarJob, { state: "generating" }>;
type Ready = Extract<RelayCloneAvatarJob, { state: "ready" }>;

const GENERATION_MS = 120_000;
const PREVIEW_MS = 10_000;
export const CLONE_AVATAR_OUTCOME_WRITE_MS = 60_000;
const PREVIEW_TTL_MS = 24 * 60 * 60_000;
const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const host = globalThis as typeof globalThis & { __delegatusCloneAvatars?: Set<string> };
const activeJobs = host.__delegatusCloneAvatars ??= new Set<string>();
const jobIdPattern = /^[a-f0-9]{32}$/;
export const cloneAvatarJobId = z.string().regex(jobIdPattern);
export const cloneCandidateId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const avatarReply = z.object({
  candidates: z.array(z.object({ candidate_id: cloneCandidateId, url: z.string().max(4096).url() })).min(1).max(4)
    .refine(items => new Set(items.map(item => item.candidate_id)).size === items.length),
  remaining_today: z.number().int().nonnegative(),
});

const previewRoot = () => statePath("external-relay", "avatar-previews");
const previewDirectory = (id: string) => path.join(previewRoot(), cloneAvatarJobId.parse(id));
const previewPath = (id: string, index: number) => path.join(previewDirectory(id), `${index + 1}.jpg`);
const absent = (error: unknown) => (error as NodeJS.ErrnoException).code === "ENOENT";

export function newCloneAvatarJob(requestId: string, promptTruncated: boolean): Generating {
  return {
    id: randomBytes(16).toString("hex"), requestId, startedAt: Date.now(),
    state: "generating", pid: process.pid, identity: procBackend.processIdentity(process.pid),
    ...(promptTruncated ? { promptTruncated: true } : {}),
  };
}

export const cloneAvatarExpired = (job: RelayCloneAvatarJob) => Date.now() >= job.startedAt + PREVIEW_TTL_MS;

export function cloneAvatarRunning(job: Generating): boolean {
  if (job.pid === process.pid && activeJobs.has(job.id)) return true;
  return Date.now() < job.startedAt + GENERATION_MS + PREVIEW_MS + CLONE_AVATAR_OUTCOME_WRITE_MS
    && job.identity !== null && procBackend.processIdentity(job.pid) === job.identity;
}

export async function trackCloneAvatar(id: string, run: () => Promise<void>): Promise<void> {
  activeJobs.add(id);
  try { await run(); }
  finally { activeJobs.delete(id); }
}

export function cloneAvatarAnswer(job: RelayCloneAvatarJob) {
  const entry = { jobId: job.id, ...(job.promptTruncated ? { promptTruncated: true } : {}) };
  switch (job.state) {
    case "ready":
      return { ...entry, state: job.state, remainingToday: job.remainingToday,
        candidates: job.candidates.map((candidate, index) => ({ candidate, preview: previewPath(job.id, index) })) };
    case "failed":
      return { ...entry, state: job.state, code: job.code,
        ...(job.retryAfterSeconds !== undefined ? { retryAfterSeconds: job.retryAfterSeconds } : {}),
        ...(job.remainingToday !== undefined ? { remainingToday: job.remainingToday } : {}) };
    default:
      return { ...entry, state: job.state };
  }
}

export async function makeClonePreview(bytes: Buffer): Promise<Buffer> {
  return sharp(bytes, { failOn: "warning", limitInputPixels: 50_000_000 })
    .rotate().resize(160, 160, { fit: "cover" }).flatten({ background: "#ffffff" })
    .jpeg({ quality: 80 }).toBuffer();
}

export const clonePreviewDataUrl = (bytes: Buffer) => `data:image/jpeg;base64,${bytes.toString("base64")}`;

export async function readCloneCandidate(job: Ready, candidate: string): Promise<string> {
  const index = job.candidates.indexOf(candidate);
  if (index >= 0 && !cloneAvatarExpired(job)) {
    try { return clonePreviewDataUrl(await readFile(previewPath(job.id, index))); }
    catch (error) { if (!absent(error)) throw error; }
  }
  throw new ExternalRelayError("candidate_not_found", 404);
}

/** Preview GETs carry no pairing credential. Cross-origin URLs require public HTTPS. */
export async function generateCloneAvatars(
  relay: PairedRelay, job: Generating, prompt: string, beforeSend: () => void, assertOpen: () => void,
): Promise<Ready> {
  const signal = AbortSignal.timeout(GENERATION_MS);
  const result = await relayCall(relay.api_base, `/clone-requests/${encodeURIComponent(job.requestId)}/avatar-candidates`,
    "POST", undefined, relay.credential, {
      maxBytes: relay.limits.max_response_bytes, timeoutMs: GENERATION_MS, signal,
      prepareBody: () => { beforeSend(); assertOpen(); return { prompt }; },
    });
  assertOpen();
  const reply = avatarReply.parse(result.body);
  const previewSignal = AbortSignal.timeout(PREVIEW_MS);
  const previews = await Promise.all(reply.candidates.map(async ({ url }) =>
    makeClonePreview(await readRelayBytesUrl(url, MAX_IMAGE_BYTES, {
      query: true, signal: previewSignal, pairedOrigin: relay.origin,
    }))));
  assertOpen();
  previewSignal.throwIfAborted();
  const directory = previewDirectory(job.id);
  await mkdir(previewRoot(), { recursive: true, mode: 0o700 });
  await mkdir(directory, { mode: 0o700 });
  // Wait for every write before releasing ownership so cleanup cannot race a sibling write.
  const writes = await Promise.allSettled(previews.map((bytes, index) =>
    writeFile(previewPath(job.id, index), bytes, { flag: "wx", mode: 0o600 })));
  if (writes.some(write => write.status === "rejected")) throw new Error("clone preview write failed");
  return {
    id: job.id, requestId: job.requestId, startedAt: job.startedAt, promptTruncated: job.promptTruncated,
    state: "ready", candidates: reply.candidates.map(item => item.candidate_id), remainingToday: reply.remaining_today,
  };
}

export async function removeClonePreviews(id: string): Promise<void> {
  const directory = previewDirectory(id);
  const stat = await lstat(directory).catch(error => { if (!absent(error)) throw error; });
  if (!stat?.isDirectory()) return;
  // Only these four names are written by this module.
  await Promise.all([0, 1, 2, 3].map(index => unlink(previewPath(id, index)).catch(error => { if (!absent(error)) throw error; })));
  await rmdir(directory).catch(error => { if (!absent(error)) throw error; });
}

/** Also collects files left by an interrupted write or a removed pairing. */
export async function sweepCloneAvatarPreviews(now = Date.now()): Promise<void> {
  const directory = await readdir(previewRoot(), { withFileTypes: true }).catch(error => { if (!absent(error)) throw error; return []; });
  for (const entry of directory) {
    if (!entry.isDirectory() || !jobIdPattern.test(entry.name)) continue;
    const stat = await lstat(previewDirectory(entry.name)).catch(error => { if (!absent(error)) throw error; });
    if (stat?.isDirectory() && now >= stat.mtimeMs + PREVIEW_TTL_MS) await removeClonePreviews(entry.name);
  }
}
