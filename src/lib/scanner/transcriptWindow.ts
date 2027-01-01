import fs, { constants, type Stats } from "node:fs";

import { suspendScannerCaches } from "./caches";
import { fileBinding, type FileDescriptionIdentity } from "./fileIdentity";

/** What one entry may read of a transcript, and of the sidecar beside it. */
export const ENTRY_WINDOW_BYTES = 64 * 1024;
/** A record still being written has no newline yet. Past this age the file is torn. */
const APPENDING_MS = 5_000;

/** One transcript's bytes, read once. While a derivation runs over it, the
    scanner's readers take from here what it holds and leave their caches
    alone: neither a shorter reading nor a whole catalog's may answer for the
    board's own. */
export interface TranscriptWindow {
  path: string;
  head: Buffer;
  headRecords?: { records: Record<string, unknown>[]; complete: boolean };
  tail: { records: Record<string, unknown>[]; complete: boolean; prefixTruncated: boolean };
  sidecar: { path: string; value: Record<string, unknown> | null; complete: boolean } | null;
}

/** The bounded bytes of one validated file. */
export interface EntryWindow extends TranscriptWindow {
  /** Bytes between the head and the tail were left unread. */
  clipped: boolean;
}

let active: TranscriptWindow | null = null;

export function transcriptWindow(pathname: string): TranscriptWindow | null {
  return active !== null && active.path === pathname ? active : null;
}

export function sidecarWindow(pathname: string): TranscriptWindow["sidecar"] {
  return active?.sidecar?.path === pathname ? active.sidecar : null;
}

export function withTranscriptWindow<T>(window: TranscriptWindow, work: () => T): T {
  const previous = active;
  active = window;
  try { return suspendScannerCaches(work); } finally { active = previous; }
}

const absent = (error: NodeJS.ErrnoException) => ["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code ?? "");

async function readRange(file: fs.promises.FileHandle, start: number, end: number, signal: AbortSignal): Promise<Buffer | null> {
  const buffer = Buffer.alloc(Math.max(0, end - start));
  for (let offset = 0; offset < buffer.length;) {
    signal.throwIfAborted();
    const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, start + offset);
    if (!bytesRead) return null;
    offset += bytesRead;
  }
  return buffer;
}

function tailWindow(bytes: Buffer, prefixTruncated: boolean, appending: boolean): TranscriptWindow["tail"] {
  const unreadable = { records: [], complete: false, prefixTruncated };
  const start = prefixTruncated ? bytes.indexOf(0x0a) + 1 : 0;
  if (prefixTruncated && !start) return unreadable;
  const lines = bytes.toString("utf8", start).split("\n");
  const records: Record<string, unknown>[] = [];
  for (const [index, line] of lines.entries()) {
    if (!line.trim()) continue;
    let record: unknown;
    try { record = JSON.parse(line); } catch {
      // The writer has not finished its last line; the window ends before it.
      if (appending && index === lines.length - 1) break;
      return unreadable;
    }
    if (!record || typeof record !== "object" || Array.isArray(record)) return unreadable;
    records.push(record as Record<string, unknown>);
  }
  return { records, complete: true, prefixTruncated };
}

async function readSidecar(pathname: string, signal: AbortSignal): Promise<{ sidecar: NonNullable<TranscriptWindow["sidecar"]>; stat: Stats | null }> {
  const file = await fs.promises.open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (absent(error)) return null;
    throw error;
  });
  if (!file) return { sidecar: { path: pathname, value: null, complete: true }, stat: null };
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > ENTRY_WINDOW_BYTES) return { sidecar: { path: pathname, value: null, complete: false }, stat };
    const bytes = await readRange(file, 0, stat.size, signal);
    let value: unknown;
    try { value = JSON.parse(bytes?.toString("utf8") ?? ""); } catch { return { sidecar: { path: pathname, value: null, complete: false }, stat }; }
    return { sidecar: { path: pathname, value: value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null, complete: true }, stat };
  } finally { await file.close(); }
}

export interface OpenTranscript {
  stat: Stats;
  identity: FileDescriptionIdentity;
  /** The bounded read, taken only when no stored description answers. */
  read(): Promise<EntryWindow | null>;
}

/** Opens one regular file, never what a link at that name points to, and hands
    it to `work`. The descriptor stays open, so every byte comes from the file
    whose identity was checked. Null: nothing readable is there. */
export async function withOpenTranscript<T>(
  pathname: string,
  sidecarPath: string | null,
  signal: AbortSignal,
  work: (transcript: OpenTranscript) => Promise<T>,
): Promise<T | null> {
  signal.throwIfAborted();
  const file = await fs.promises.open(pathname, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: NodeJS.ErrnoException) => {
    if (absent(error)) return null;
    throw error;
  });
  if (!file) return null;
  try {
    const stat = await file.stat();
    if (!stat.isFile()) return null;
    const beside = sidecarPath ? await readSidecar(sidecarPath, signal) : null;
    const identity: FileDescriptionIdentity = {
      size: stat.size, mtimeMs: stat.mtimeMs,
      sidecarSize: beside?.stat?.size ?? null, sidecarMtimeMs: beside?.stat?.mtimeMs ?? null,
      binding: fileBinding(stat, beside?.stat ?? null), complete: beside?.sidecar.complete ?? true,
    };
    const read = async (): Promise<EntryWindow | null> => {
      const headEnd = Math.min(stat.size, ENTRY_WINDOW_BYTES);
      const tailStart = Math.max(0, stat.size - ENTRY_WINDOW_BYTES);
      const head = await readRange(file, 0, headEnd, signal);
      const tail = tailStart === 0 ? head : await readRange(file, tailStart, stat.size, signal);
      if (!head || !tail) return null;
      // Growth leaves the bytes before the first size as they were read.
      const after = await file.stat();
      if (after.size < stat.size || after.size === stat.size && (after.mtimeMs !== stat.mtimeMs || after.ctimeMs !== stat.ctimeMs)) return null;
      return {
        path: pathname, head, sidecar: beside?.sidecar ?? null, clipped: tailStart > headEnd,
        tail: tailWindow(tail, tailStart > 0, after.size > stat.size || Date.now() - stat.mtimeMs < APPENDING_MS),
      };
    };
    return await work({ stat, identity, read });
  } finally { await file.close(); }
}
