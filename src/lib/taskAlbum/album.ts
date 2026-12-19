import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { pictureAddress } from "@/lib/reportMedia/address";
import { chatMention } from "@/lib/reportMedia/mention";
import { admittedAs, lexicalAllowedRoots, selectPicture, realAllowedRootsSync, realpathAdmitted, resolveLocal, type AllowedRoots } from "@/lib/artifact/localFile";

import type { AlbumVia } from "./extract";
import type { AlbumSeenStore } from "./seen";
import { taskAlbumTranscripts, type AlbumSource, type TaskAlbumWorld } from "./sources";
import { indexTranscripts, readInlineImage, transcriptImages, type IndexedImage } from "./transcriptIndex";

/**
 * A task's album: every picture its agents looked at, were handed or named,
 * across its conversations and pipeline stages, newest first. A historical
 * path needs an event selector or a content address under an admitted root.
 * Inline pictures are looked up in the transcript by their indexed content
 * and position, even while the named file still exists.
 */

/** The newest pictures an album holds; older ones are left out. */
export const ALBUM_MAX_IMAGES = 1000;
export const ALBUM_PAGE_DEFAULT = 60;
export const ALBUM_PAGE_MAX = 200;
/** Bytes of transcript one album read may index. */
export const ALBUM_INDEX_BUDGET = 64 * 1024 * 1024;
/** Bytes of transcript one board summary may index across all its tasks. */
export const SUMMARY_INDEX_BUDGET = 24 * 1024 * 1024;

export interface AlbumItem {
  id: string;
  /** Where the bytes load from, relative to the Viewer's own origin. */
  src: string;
  /** The file's name, or null for bytes pasted or read with no file. */
  name: string | null;
  ts: number;
  via: AlbumVia;
  source: AlbumSource;
  isNew: boolean;
}

export interface AlbumPage {
  items: AlbumItem[];
  total: number;
  nextCursor: string | null;
  /** Transcripts are still being indexed: more may appear on the next read. */
  indexing: boolean;
  lastOpenedAt: number | null;
  newCount: number;
}

export interface AlbumSummary {
  count: number;
  newCount: number;
  newestAt: number | null;
}

export interface TaskAlbumDeps {
  world: TaskAlbumWorld;
  canReadFile?: (project: string | null) => boolean;
  seen: AlbumSeenStore;
}

interface Collected {
  image: IndexedImage;
  transcriptPath: string;
  source: AlbumSource;
  mention?: string;
}

const STAT_TTL_MS = 20_000;
const MAX_STAT_ENTRIES = 20_000;
const fileChecks = new Map<string, { at: number; ok: boolean }>();

/** Whether a named file exists as a regular file under a served root, both
    as written and once its links are resolved. Cached briefly: a board
    summary asks about the same files every few seconds. Checked without an
    await: two syscalls, where an await each queued behind every other
    request a busy server was answering, a second or more apiece. */
function drawableFile(pathname: string, lexical: AllowedRoots, real: () => AllowedRoots, selectedFile?: string): boolean {
  const cached = selectedFile ? undefined : fileChecks.get(pathname);
  if (cached && Date.now() - cached.at < STAT_TTL_MS) return cached.ok;
  let ok = false;
  const admission = admittedAs(pathname, lexical, selectedFile);
  if (admission) {
    try {
      const resolved = fs.realpathSync(pathname);
      ok = realpathAdmitted(admission, resolved, real(), selectedFile) && fs.statSync(resolved).isFile();
    } catch {
      ok = false;
    }
  }
  if (selectedFile) return ok;
  fileChecks.delete(pathname);
  fileChecks.set(pathname, { at: Date.now(), ok });
  while (fileChecks.size > MAX_STAT_ENTRIES) fileChecks.delete(fileChecks.keys().next().value!);
  return ok;
}

export function albumImageId(key: string): string {
  return crypto.createHash("sha1").update(key).digest("hex").slice(0, 20);
}

/** Every indexed picture of a task, one per identity at its first sighting. */
async function collect(taskId: string, deps: TaskAlbumDeps, budget: number, resume = false): Promise<{ collected: Collected[]; indexing: boolean; read: number }> {
  const transcripts = taskAlbumTranscripts(taskId, deps.world);
  const { complete, read } = await indexTranscripts(transcripts.map((transcript) => transcript.path), budget, resume);
  const byKey = new Map<string, Collected>();
  for (const transcript of transcripts) {
    for (const image of transcriptImages(transcript.path)) {
      const conversation = transcript.source.conversationId;
      if (image.itemId && !conversation) continue;
      // The transcript's inline bytes win over any later occupant of its
      // path. Bare legacy references without a digest cannot be recovered.
      if (image.path && !image.inline && !image.itemId && !pictureAddress(image.path)) continue;
      const mention = image.itemId && conversation ? chatMention(conversation, image.itemId) : undefined;
      const key = mention ? JSON.stringify([mention, image.path]) : image.key;
      const held = byKey.get(key);
      if (!held || image.ts < held.image.ts) byKey.set(key, { image: { ...image, key }, mention, transcriptPath: transcript.path, source: transcript.source });
    }
  }
  return { collected: [...byKey.values()], indexing: !complete, read };
}

/** The drawable pictures, newest first, capped. */
function drawable(taskId: string, collected: Collected[], canReadFile?: TaskAlbumDeps["canReadFile"]): Array<Collected & { src: string }> {
  // Inline pictures are served from their admitted transcript; project-file
  // roots are needed only for a picture that actually names a local file.
  let lexical: AllowedRoots | null = null;
  let realRoots: AllowedRoots | null = null;
  const real = () => (realRoots ??= realAllowedRootsSync());
  const ordered = [...collected].sort((a, b) => b.image.ts - a.image.ts || a.image.key.localeCompare(b.image.key));
  const out: Array<Collected & { src: string }> = [];
  for (const entry of ordered) {
    if (out.length >= ALBUM_MAX_IMAGES) break;
    const file = entry.image.path && !entry.image.inline ? resolveLocal(entry.image.path) : null;
    /* A kept copy stands for a picture that is gone. The address keeps the
       picture's own path: the route finds the copy by it, and with it the
       project a workspace member is checked against. */
    const params = new URLSearchParams({ path: file ?? "" });
    if (entry.mention) params.set("mention", entry.mention);
    const selected = file ? selectPicture(file, params, lexical ??= lexicalAllowedRoots()) : null;
    if (selected?.row && (selected.row.hiddenPathPolicy !== 2 || canReadFile?.(selected.row.project) === false)) continue;
    if (file && selected && drawableFile(selected.place, lexical ??= lexicalAllowedRoots(), real, selected.row?.file)) {
      /* The task rides along: a workspace member reads the picture because
         this task names it, whatever project its folder resolves to. */
      params.set("taskId", taskId);
      out.push({ ...entry, src: `/api/artifact?${params.toString()}` });
    } else if (entry.image.inline) {
      out.push({ ...entry, src: `/api/tasks/${encodeURIComponent(taskId)}/album/image?id=${albumImageId(entry.image.key)}` });
    }
  }
  return out;
}

function parseCursor(cursor: string | null | undefined): number {
  const value = Number(cursor);
  return Number.isInteger(value) && value > 0 ? value : 0;
}

export function clampAlbumLimit(raw: unknown): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) return ALBUM_PAGE_DEFAULT;
  return Math.min(ALBUM_PAGE_MAX, Math.max(1, Math.floor(value)));
}

export async function readTaskAlbum(
  taskId: string,
  options: { cursor?: string | null; limit?: number; budget?: number; since?: number | null; resume?: boolean },
  deps: TaskAlbumDeps,
): Promise<AlbumPage> {
  const { collected, indexing } = await collect(taskId, deps, options.budget ?? ALBUM_INDEX_BUDGET, options.resume);
  const images = drawable(taskId, collected, deps.canReadFile);
  const lastOpenedAt = deps.seen.lastOpened(taskId);
  /* An open album keeps judging «new» against the mark it found when it
     opened (`since`), so its own mark moving underneath it clears nothing
     on the next poll or page. */
  const mark = options.since ?? lastOpenedAt;
  const isNew = (ts: number) => mark === null || ts > mark;
  const start = parseCursor(options.cursor);
  const limit = options.limit ?? ALBUM_PAGE_DEFAULT;
  const page = images.slice(start, start + limit);
  return {
    items: page.map(({ image, source, src }) => ({
      id: albumImageId(image.key),
      src,
      name: image.path ? path.basename(image.path).replace(/^[a-f0-9]{64}-[0-9]+-/, "") : null,
      ts: image.ts,
      via: image.via,
      source,
      isNew: isNew(image.ts),
    })),
    total: images.length,
    nextCursor: start + limit < images.length ? String(start + limit) : null,
    indexing,
    lastOpenedAt,
    newCount: images.filter(({ image }) => isNew(image.ts)).length,
  };
}

/**
 * The operator has seen the album up to `through`, the newest picture it
 * showed them. The mark moves only that far, never to the clock: a picture
 * still unindexed when the album opened, however old its timestamp, stays new
 * as long as it is newer than everything shown. A missing or unreadable
 * `through` falls back to now; one in the future is clamped to now.
 */
export function markTaskAlbumSeen(taskId: string, through: unknown, deps: TaskAlbumDeps, now = Date.now()): number {
  const value = typeof through === "number" && Number.isFinite(through) && through > 0 ? through : now;
  return deps.seen.markOpened(taskId, Math.min(value, now));
}

/** A `since` query value: a finite mark, or null for «judge against the stored mark». */
export function parseAlbumSince(raw: string | null | undefined): number | null {
  if (raw === null || raw === undefined || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : null;
}

export async function taskAlbumSummaries(taskIds: readonly string[], deps: TaskAlbumDeps, budget = SUMMARY_INDEX_BUDGET): Promise<Record<string, AlbumSummary>> {
  const out: Record<string, AlbumSummary> = {};
  let left = budget;
  for (const taskId of taskIds) {
    /* Each task gets what the ones before it left; a later read continues
       where this one stopped. */
    const { collected, read } = await collect(taskId, deps, Math.max(0, left));
    left -= read;
    const images = drawable(taskId, collected, deps.canReadFile);
    const lastOpenedAt = deps.seen.lastOpened(taskId);
    out[taskId] = {
      count: images.length,
      newCount: images.filter(({ image }) => lastOpenedAt === null || image.ts > lastOpenedAt).length,
      newestAt: images[0]?.image.ts ?? null,
    };
  }
  return out;
}

/** The bytes of one of a task's inline pictures, by the id its album gave it.
    It looks the id up among what the album already indexed and reads no
    transcript bytes itself: a grid of thumbnails is one request each. */
export async function readTaskAlbumImage(taskId: string, imageId: string, deps: TaskAlbumDeps): Promise<{ media: string; data: Buffer } | null> {
  const { collected } = await collect(taskId, deps, 0);
  const entry = collected.find(({ image }) => albumImageId(image.key) === imageId);
  if (!entry?.image.inline) return null;
  return readInlineImage(entry.transcriptPath, entry.image.inline.offset, entry.image.inline.ordinal, entry.image.inline.sha256);
}

/** Whether a task's album names a local file, by the path the picture had.
    Like readTaskAlbumImage it reads no transcript bytes: the album read that
    drew the tile indexed it. */
export async function taskAlbumNamesFile(taskId: string, file: string, deps: TaskAlbumDeps): Promise<boolean> {
  const { collected } = await collect(taskId, deps, 0);
  return collected.some(({ image }) => image.path !== undefined && resolveLocal(image.path) === file);
}
