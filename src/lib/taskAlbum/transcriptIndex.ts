import fsSync from "node:fs";
import fs from "node:fs/promises";

import { albumCheckpoint, type SavedTranscript } from "./indexCheckpoint";
import { extractLineImages, inlineImageAt, lineMayHoldImage, lineTimestamp, type AlbumVia, type PendingReads } from "./extract";

/**
 * The pictures of every transcript a task's album has read, kept per
 * transcript and advanced incrementally: each read picks up at the byte after
 * the last complete line it indexed, so opening an album again reads only what
 * was appended since. A transcript that shrank or was replaced (another inode)
 * is indexed again from the start.
 *
 * Work is bounded twice: every call carries a byte budget shared by all the
 * transcripts it touches (a long cold transcript is finished over several
 * opens, and the answer says it is still indexing), and the process keeps a
 * bounded number of transcripts, least recently used first out. Only the
 * pictures' identities are kept — never their bytes; an inline picture is read
 * back from its line when it is shown.
 *
 * The interactive pass calls the file system synchronously and yields to the event
 * loop only once it has worked for a slice. With eight board views opening at
 * once, every await queued behind all the other requests the server was
 * answering: five transcripts of four lines each, about twenty awaits, took
 * ten seconds to index under the candidate performance gate (#2761).
 */

export interface IndexedImage {
  itemId?: string;
  key: string;
  via: AlbumVia;
  /** When the transcript first carried it, in ms. */
  ts: number;
  path?: string;
  inline?: { offset: number; ordinal: number; media: string; bytes: number; sha256: string };
}

interface TranscriptState {
  signature?: string;
  skipping?: boolean;
  dev: number;
  ino: number;
  /** Byte just past the last complete line indexed. */
  offset: number;
  size: number;
  reads: PendingReads;
  images: IndexedImage[];
  keys: Set<string>;
  /** The newest timestamp seen, for a line that carries none. */
  lastTs: number;
}

const MAX_TRANSCRIPTS = 4000;
const MAX_IMAGES_PER_TRANSCRIPT = 2000;
const CHUNK_BYTES = 1024 * 1024;
/** How long one index call reads and indexes before it lets other work run. */
const SLICE_MS = 25;

/** When the work since the call's last yield began; shared by its passes. */
interface Slice {
  start: number;
}

async function yieldIfDue(slice: Slice): Promise<void> {
  if (performance.now() - slice.start < SLICE_MS) return;
  await new Promise<void>((resolve) => setImmediate(resolve));
  slice.start = performance.now();
}
/** A line longer than this is skipped unread; no picture record is that large. */
const MAX_LINE_BYTES = 48 * 1024 * 1024;

const states = new Map<string, TranscriptState>();
/** The pass each transcript is running, which the next one waits for. */
const passes = new Map<string, Promise<unknown>>();

function remember(path: string, state: TranscriptState): void {
  states.delete(path);
  states.set(path, state);
  while (states.size > MAX_TRANSCRIPTS) states.delete(states.keys().next().value!);
}

function fresh(dev: number, ino: number, mtimeMs: number): TranscriptState {
  return { dev, ino, offset: 0, size: 0, reads: new Map(), images: [], keys: new Set(), lastTs: mtimeMs };
}

function indexLine(state: TranscriptState, text: string, offset: number): void {
  if (!lineMayHoldImage(text)) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  const ts = lineTimestamp(parsed as Record<string, unknown>) ?? state.lastTs;
  state.lastTs = Math.max(state.lastTs, ts);
  for (const image of extractLineImages(parsed, state.reads)) {
    if (state.keys.has(image.key) || state.images.length >= MAX_IMAGES_PER_TRANSCRIPT) continue;
    state.keys.add(image.key);
    state.images.push({
      key: image.key,
      ...(image.itemId ? { itemId: image.itemId } : {}),
      via: image.via,
      ts,
      ...(image.path ? { path: image.path } : {}),
      ...(image.inline ? { inline: { offset, ...image.inline } } : {}),
    });
  }
}

/**
 * Advances one transcript's index by at most `budget` bytes and answers how
 * many bytes it read. `complete` is false while bytes remain.
 *
 * One pass at a time per transcript: a pass keeps its offset, its pending
 * Reads and its keys across awaits, so a second pass over the same bytes
 * would find a Read the first already paired and index its picture again
 * under another key. A caller that arrives mid-pass waits for it and then
 * continues from where it stopped.
 */
function advance(path: string, budget: number, slice: Slice, resume?: SavedTranscript | null): Promise<{ read: number; complete: boolean }> {
  const run = (passes.get(path) ?? Promise.resolve()).then(() => advanceNow(path, budget, slice, resume));
  const settled = run.catch(() => {});
  passes.set(path, settled);
  void settled.then(() => {
    if (passes.get(path) === settled) passes.delete(path);
  });
  return run;
}

function transcriptSignature(stat: fsSync.Stats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs].join(":");
}

async function advanceNow(path: string, budget: number, slice: Slice, resume?: SavedTranscript | null): Promise<{ read: number; complete: boolean }> {
  await yieldIfDue(slice);
  const bounded = resume !== undefined;
  let stat;
  try {
    stat = bounded ? await fs.stat(path) : fsSync.statSync(path);
  } catch {
    states.delete(path);
    return { read: 0, complete: true };
  }
  let state = states.get(path);
  const signature = transcriptSignature(stat);
  if (!state || state.dev !== stat.dev || state.ino !== stat.ino || stat.size < state.offset
    || (bounded && state.signature !== signature)) state = fresh(stat.dev, stat.ino, stat.mtimeMs);
  if (resume && resume.signature === signature && resume.offset <= stat.size && resume.offset > state.offset) {
    state = { ...state, offset: resume.offset, skipping: resume.skipping, lastTs: resume.lastTs,
      reads: new Map(resume.reads), images: resume.images, keys: new Set(resume.images.map(image => image.key)) };
  }
  state.signature = signature;
  remember(path, state);
  state.size = stat.size;
  if (state.offset >= stat.size) return { read: 0, complete: true };
  if (budget <= 0) return { read: 0, complete: false };

  let descriptor;
  try {
    descriptor = bounded ? await fs.open(path, "r") : fsSync.openSync(path, "r");
  } catch {
    return { read: 0, complete: true };
  }
  let read = 0;
  let reachedEnd = false;
  try {
    if (typeof descriptor !== "number" && transcriptSignature(await descriptor.stat()) !== signature) {
      states.delete(path);
      return { read, complete: false };
    }
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let lineStart = state.offset;
    let position = state.offset;
    let skipping = state.skipping ?? false;
    /* Interactive callers finish a pending line. Done carries the start
       of the line or a skip marker across its strict byte boundary. */
    let stopped = false;
    while (!stopped && position < stat.size && (read < budget || (!bounded && (pendingBytes > 0 || skipping)))) {
      const want = Math.min(CHUNK_BYTES, stat.size - position, read < budget ? budget - read : CHUNK_BYTES);
      await yieldIfDue(slice);
      const chunk = Buffer.alloc(want);
      const bytesRead = typeof descriptor === "number" ? fsSync.readSync(descriptor, chunk, 0, want, position)
        : (await descriptor.read(chunk, 0, want, position)).bytesRead;
      if (bytesRead <= 0) break;
      read += bytesRead;
      let cursor = 0;
      const view = chunk.subarray(0, bytesRead);
      for (let newline = view.indexOf(10, cursor); newline !== -1; newline = view.indexOf(10, cursor)) {
        if (!skipping) {
          const tail = view.subarray(cursor, newline);
          const line = pendingBytes ? Buffer.concat([...pending, tail]) : tail;
          indexLine(state, line.toString("utf8"), lineStart);
        }
        pending = [];
        pendingBytes = 0;
        skipping = false;
        lineStart = position + newline + 1;
        state.offset = lineStart;
        cursor = newline + 1;
        if (read >= budget) {
          stopped = true;
          break;
        }
      }
      if (!stopped && cursor < view.length && !skipping) {
        pending.push(view.subarray(cursor));
        pendingBytes += view.length - cursor;
        if (pendingBytes > MAX_LINE_BYTES) {
          pending = [];
          pendingBytes = 0;
          skipping = true;
        }
      }
      position += bytesRead;
    }
    /* A last line with no newline yet is a record still being written: the
       offset stays before it and the next read takes it whole. */
    // Done stops at the exact byte cap. Replay only an unfinished short
    // line. Once it exceeds MAX_LINE_BYTES carry the skip to its newline.
    if (bounded && skipping) state.offset = position;
    state.skipping = skipping;
    reachedEnd = state.offset >= stat.size || (!stopped && position >= stat.size);
  } finally {
    if (typeof descriptor === "number") fsSync.closeSync(descriptor);
    else await descriptor.close();
  }
  if (bounded) {
    const current = await fs.stat(path).catch(() => undefined);
    if (!current || transcriptSignature(current) !== signature) {
      states.delete(path);
      return { read, complete: false };
    }
  }
  return { read, complete: reachedEnd };
}

export interface IndexProgress {
  complete: boolean;
  /** Bytes this call read. */
  read: number;
}

/** Advances every transcript in turn under one shared byte budget. */
export async function indexTranscripts(paths: readonly string[], budget: number, resume = false): Promise<IndexProgress> {
  const checkpoint = resume && paths.length ? await albumCheckpoint(paths) : undefined;
  let left = budget;
  let complete = true;
  const slice = { start: performance.now() };
  for (const [i, path] of paths.entries()) {
    const { read, complete: done } = await advance(path, left, slice, checkpoint ? checkpoint.rows[i] ?? null : undefined);
    left -= read;
    if (!done) complete = false;
  }
  if (checkpoint) await checkpoint.save(complete ? null : paths.map(path => {
    const state = states.get(path);
    if (!state?.signature || !state.offset) return null;
    return { signature: state.signature, offset: state.offset, skipping: !!state.skipping,
      lastTs: state.lastTs, reads: [...state.reads], images: state.images };
  }));
  return { complete, read: budget - left };
}

/** The pictures indexed so far for a transcript, oldest first. */
export function transcriptImages(path: string): readonly IndexedImage[] {
  return states.get(path)?.images ?? [];
}

/** The bytes of an inline picture, read back from its line. */
export async function readInlineImage(path: string, offset: number, ordinal: number, sha256: string): Promise<{ media: string; data: Buffer } | null> {
  let handle;
  try {
    handle = await fs.open(path, "r");
  } catch {
    return null;
  }
  try {
    const parts: Buffer[] = [];
    let total = 0;
    let position = offset;
    for (;;) {
      const chunk = Buffer.alloc(CHUNK_BYTES);
      const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, position);
      if (bytesRead <= 0) break;
      const view = chunk.subarray(0, bytesRead);
      const newline = view.indexOf(10);
      parts.push(newline === -1 ? view : view.subarray(0, newline));
      total += newline === -1 ? bytesRead : newline;
      if (newline !== -1 || total > MAX_LINE_BYTES) break;
      position += bytesRead;
    }
    if (total > MAX_LINE_BYTES) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(Buffer.concat(parts).toString("utf8"));
    } catch {
      return null;
    }
    const image = inlineImageAt(parsed, ordinal);
    return image?.sha256 === sha256 ? { media: image.media, data: Buffer.from(image.data, "base64") } : null;
  } finally {
    await handle.close();
  }
}

/** Test seam: forget every transcript. */
export function resetTranscriptIndex(): void {
  states.clear();
  passes.clear();
}
