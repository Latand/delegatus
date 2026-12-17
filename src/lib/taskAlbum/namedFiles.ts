import fs from "node:fs/promises";

import { resolveLocal } from "@/lib/artifact/localFile";

import { extractLineFiles, type PendingReads } from "./extract";

/**
 * The files each transcript names or opened, for a workspace member's read of
 * a task's pictures and documents (fileGrant.ts). The album index keeps only
 * pictures and stops at the byte budget of one album read; a member's
 * conversation feed or document preview asks about any previewable file, on a
 * task whose album was never opened. Each transcript is read once from its
 * start and then only from where the last read stopped, so the many pictures
 * of one feed share one pass. Only resolved paths are kept, never contents.
 *
 * Owner reads never come here: the grant is asked only after the folder rule
 * refused a member.
 */

interface TranscriptNames {
  dev: number;
  ino: number;
  /** Byte just past the last complete line read. */
  offset: number;
  reads: PendingReads;
  names: Set<string>;
  /** How many of `names` the shared total counts. */
  counted: number;
}

const CHUNK_BYTES = 1024 * 1024;
/** A line longer than this is skipped unread. */
const MAX_LINE_BYTES = 48 * 1024 * 1024;
/** Transcript bytes one question may read before it answers with what it has. */
const MAX_READ_BYTES = 512 * 1024 * 1024;
const MAX_NAMES_PER_TRANSCRIPT = 20_000;
/** Names kept across every transcript; the least recently asked go first. */
const MAX_NAMES = 400_000;

const states = new Map<string, TranscriptNames>();
const passes = new Map<string, Promise<number>>();
let held = 0;

function forget(path: string): void {
  const state = states.get(path);
  if (!state) return;
  held -= state.counted;
  state.counted = 0;
  states.delete(path);
}

function remember(path: string, state: TranscriptNames): void {
  if (states.get(path) !== state) forget(path);
  states.delete(path);
  states.set(path, state);
  held += state.names.size - state.counted;
  state.counted = state.names.size;
  while (held > MAX_NAMES && states.size > 1) forget(states.keys().next().value!);
}

function addLine(state: TranscriptNames, text: string): void {
  if (!text.includes("/")) return;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return;
  }
  for (const file of extractLineFiles(parsed, state.reads)) {
    if (state.names.size >= MAX_NAMES_PER_TRANSCRIPT) return;
    state.names.add(resolveLocal(file));
  }
}

/** Reads one transcript forward to its last complete line, at most `budget`
    bytes, and answers how many it read. One pass at a time per transcript: a
    caller arriving mid-pass waits for it and continues from where it stopped. */
function advance(path: string, budget: number): Promise<number> {
  const run = (passes.get(path) ?? Promise.resolve(0)).then(() => advanceNow(path, budget));
  const settled = run.catch(() => 0);
  passes.set(path, settled);
  void settled.then(() => {
    if (passes.get(path) === settled) passes.delete(path);
  });
  return run;
}

async function advanceNow(path: string, budget: number): Promise<number> {
  let handle;
  try {
    handle = await fs.open(path, "r");
  } catch {
    forget(path);
    return 0;
  }
  try {
    const stat = await handle.stat();
    let state = states.get(path);
    if (!state || state.dev !== stat.dev || state.ino !== stat.ino || stat.size < state.offset) {
      state = { dev: stat.dev, ino: stat.ino, offset: 0, reads: new Map(), names: new Set(), counted: 0 };
    }
    let read = 0;
    let position = state.offset;
    let lineStart = state.offset;
    let pending: Buffer[] = [];
    let pendingBytes = 0;
    let skipping = false;
    while (position < stat.size && (read < budget || pendingBytes > 0 || skipping)) {
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, stat.size - position));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, position);
      if (bytesRead <= 0) break;
      read += bytesRead;
      const view = chunk.subarray(0, bytesRead);
      let cursor = 0;
      for (let newline = view.indexOf(10, cursor); newline !== -1; newline = view.indexOf(10, cursor)) {
        if (!skipping) {
          const tail = view.subarray(cursor, newline);
          addLine(state, (pendingBytes ? Buffer.concat([...pending, tail]) : tail).toString("utf8"));
        }
        pending = [];
        pendingBytes = 0;
        skipping = false;
        lineStart = position + newline + 1;
        cursor = newline + 1;
      }
      if (cursor < view.length && !skipping) {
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
    /* A last line with no newline yet is still being written: the next read
       takes it whole. */
    state.offset = lineStart;
    remember(path, state);
    return read;
  } finally {
    await handle.close().catch(() => {});
  }
}

/**
 * Whether any of the transcripts names a file `accepts` takes, reading what
 * each transcript gained since it was last asked. Names are resolved the way
 * the file routes resolve a requested path (`~` expanded, `..` folded).
 */
export async function transcriptsNameFile(paths: readonly string[], accepts: (names: ReadonlySet<string>) => boolean): Promise<boolean> {
  let left = MAX_READ_BYTES;
  for (const path of paths) {
    left -= await advance(path, left);
    const names = states.get(path)?.names;
    if (names && accepts(names)) return true;
    if (left <= 0) return false;
  }
  return false;
}

/** Test seam: forget every transcript. */
export function resetNamedFiles(): void {
  states.clear();
  passes.clear();
  held = 0;
}
