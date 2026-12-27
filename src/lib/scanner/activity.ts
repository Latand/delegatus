import fs from "node:fs";

import type { TurnState } from "@/lib/accounts/migration/contracts";
import { touchCacheEntry } from "@/lib/cacheTelemetry";
import type { Activity, ConversationRoot, RootKey, TranscriptEngine } from "../types";
import { globalCache } from "./caches";
import { readHead } from "./head";
import { outputHolders } from "./process";
import { claudeRecoveryTailRelease, turnStateFromRecords as structuredTurnStateFromRecords } from "@/lib/accounts/migration/turnState";

type CachedTurnEvidence = {
  size: number;
  mtimeMs: number;
  engine: TranscriptEngine;
  authoritative: boolean;
  turn: TurnState;
  composerReleased: boolean;
  recoveryReleased: boolean;
};

globalCache<unknown>("turn").clear();
globalCache<unknown>("turn-evidence-v1").clear();
/* v3 replaces the entry's `codex: boolean` discriminator with the engine, so a
   v2 entry surviving a hot reload can no longer be matched by identity. */
globalCache<unknown>("turn-evidence-v2").clear();
const turnEvidenceCache = globalCache<CachedTurnEvidence>(
  "turn-evidence-v3",
  (entry, key) => key.length * 2 + 128 + (entry.turn.terminalAt?.length ?? 0) * 2,
  "estimated-bytes",
);
const TURN_EVIDENCE_CACHE_CAP = 4_096;

/** Shared tail read+parse, keyed by path and file identity. Within one
    /api/files scan the per-entry derivations (turn state, model, context, plan,
    effort, questions) all ask for the same tail, so the first pays
    the 128 KB read and JSON parse and the rest reuse it. Replaced when the file
    grows. Unlike its siblings this cache holds whole parsed record arrays, so
    it is bounded: only actively-growing transcripts benefit from it anyway
    (idle files resolve through the small derived caches and never come back). */
type CachedTailRecords = {
  size: number;
  mtimeMs: number;
  nbytes: number;
  prefixTruncated: boolean;
  sourceBytes: number;
  records: Record<string, unknown>[];
};
const tailCache = globalCache<CachedTailRecords>(
  "tail-v3",
  (entry, key) => key.length * 2 + entry.sourceBytes,
  "source-utf16",
);
const TAIL_CACHE_CAP = 64;
/* The weight is `sourceBytes`, the decoded tail's UTF-16 size. It is a payload
   estimate for the budget and telemetry, not a resident-memory measurement.
   A default 128 KiB window decodes to at most 131 072 code units, so it weighs
   at most 256 KiB; 64 of them fit in 16 MiB. The widest production read (the
   spawn notice's 8 MiB + 128 KiB tail) weighs at most 16.25 MiB, the per-entry
   cap, so one settled child polled repeatedly still hits. The total leaves room
   for two such windows beside a full set of default ones. */
const TAIL_NORMAL_ENTRY_BYTES = 2 * 131_072;
const TAIL_ENTRY_BYTE_CAP = 2 * (8 * 1_048_576 + 128 * 1_024);
const TAIL_CACHE_BYTE_CAP = TAIL_CACHE_CAP * TAIL_NORMAL_ENTRY_BYTES + 2 * TAIL_ENTRY_BYTE_CAP;
type CachedHeadRecords = {
  size: number;
  mtimeMs: number;
  nbytes: number;
  recordLimit: number;
  sourceBytes: number;
  records: Record<string, unknown>[];
};
const headCache = globalCache<CachedHeadRecords>(
  "head-records-v2",
  (entry, key) => key.length * 2 + entry.sourceBytes * 2,
  "source-utf16",
);
const HEAD_CACHE_CAP = 64;
const HEAD_CACHE_BYTE_CAP = 16 * 1024 * 1024;
export const HEAD_RECORD_BYTES = 4 * 1024 * 1024;
const HEAD_RECORD_LIMIT = 41;

/** Shared bounded head read for launch metadata that does not survive in the
    transcript tail. Large active JSONL files append frequently, so reading the
    complete file before selecting its first rows creates work proportional to
    conversation history on every poll. Model and effort projections share this
    size-keyed prefix instead. */
export interface HeadRecordsResult {
  records: Record<string, unknown>[];
  complete: boolean;
}

export function headRecordsResult(
  pathname: string,
  size: number,
  mtimeMs: number,
  nbytes = HEAD_RECORD_BYTES,
  recordLimit = HEAD_RECORD_LIMIT,
): HeadRecordsResult {
  const cached = headCache.get(pathname);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.nbytes === nbytes && cached.recordLimit === recordLimit) {
    return { records: cached.records.slice(), complete: true };
  }
  const head = readHead(pathname, size, mtimeMs, { maxBytes: nbytes, lineLimit: recordLimit });
  if (!head.complete || !head.value) return { records: [], complete: false };
  const { text: data, read, bytes } = head.value;

  let lines = data.split("\n");
  if (read < size && !data.endsWith("\n")) lines = lines.slice(0, -1);
  const records: Record<string, unknown>[] = [];
  for (const line of lines.slice(0, recordLimit)) {
    const text = line.trim();
    if (!text) continue;
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) records.push(value);
    } catch {
      // A truncated or malformed row carries no usable launch metadata.
    }
  }
  headCache.delete(pathname);
  let cachedBytes = 0;
  for (const entry of headCache.values()) cachedBytes += entry.sourceBytes;
  while (headCache.size > 0 && (headCache.size >= HEAD_CACHE_CAP || cachedBytes + bytes.length > HEAD_CACHE_BYTE_CAP)) {
    const oldest = headCache.keys().next().value;
    if (oldest === undefined) break;
    cachedBytes -= headCache.get(oldest)?.sourceBytes ?? 0;
    headCache.delete(oldest);
  }
  headCache.set(pathname, { size, mtimeMs, nbytes, recordLimit, sourceBytes: bytes.length, records });
  return { records: records.slice(), complete: true };
}

export function headRecords(
  pathname: string,
  size: number,
  mtimeMs: number,
  nbytes = HEAD_RECORD_BYTES,
  recordLimit = HEAD_RECORD_LIMIT,
): Record<string, unknown>[] {
  return headRecordsResult(pathname, size, mtimeMs, nbytes, recordLimit).records;
}

export interface TailRecordsResult {
  records: Record<string, unknown>[];
  complete: boolean;
  prefixTruncated: boolean;
  /** UTF-16 byte estimate of the decoded tail window used for O(1) cache accounting. */
  sourceBytes?: number;
  /** Stable unreadable content is local to this transcript; I/O and changing
      identities still leave the scanner's observation incomplete. */
  failure?: "content" | "changed" | "io";
}

function storeTurnEvidence(pathname: string, evidence: CachedTurnEvidence): void {
  const key = `${evidence.authoritative ? "authoritative" : "activity"}:${pathname}`;
  turnEvidenceCache.delete(key);
  while (turnEvidenceCache.size >= TURN_EVIDENCE_CACHE_CAP) {
    const oldest = turnEvidenceCache.keys().next().value;
    if (oldest === undefined) break;
    turnEvidenceCache.delete(oldest);
  }
  turnEvidenceCache.set(key, evidence);
}

export interface TranscriptTurnResult {
  turn: TurnState;
  complete: boolean;
  composerReleased: boolean;
  /** True when the projection was released only because the tail is Claude
      recovery bookkeeping (issue #516). Host-aware consumers re-impose busy
      while a live host still owns the transcript. */
  recoveryReleased: boolean;
}

function recoveryRelease(
  turn: TurnState,
  records: Record<string, unknown>[],
  engine: TranscriptEngine,
  authoritative: boolean,
): boolean {
  if (engine !== "claude" || !authoritative || turn.state !== "terminal") return false;
  return claudeRecoveryTailRelease(records) !== null;
}

/** The transcript dialect a scanner root's files are written in. */
export function transcriptEngineForRoot(root: RootKey): TranscriptEngine {
  if (root === "codex-sessions") return "codex";
  if (root === "openclaw-sessions") return "openclaw";
  if (root === "copilot-sessions") return "copilot";
  if (root === "antigravity-sessions") return "antigravity";
  return "claude";
}

/** Complete, identity-bound turn evidence shared by scanner and migration
    consumers. The compact cache retains production-sized inventories without
    retaining every parsed tail record. */
export function transcriptTurnResult(
  pathname: string,
  size: number,
  mtimeMs: number,
  engine: TranscriptEngine,
  authoritative = true,
): TranscriptTurnResult {
  const key = `${authoritative ? "authoritative" : "activity"}:${pathname}`;
  const cached = turnEvidenceCache.get(key);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.engine === engine) {
    touchCacheEntry(turnEvidenceCache, key);
    return {
      turn: { ...cached.turn },
      complete: true,
      composerReleased: cached.composerReleased,
      recoveryReleased: cached.recoveryReleased,
    };
  }
  const tail = tailRecordsResult(pathname, size, mtimeMs);
  const turn = structuredTurnStateFromRecords(tail.records, engine, authoritative);
  const recoveryReleased = tail.complete && recoveryRelease(turn, tail.records, engine, authoritative);
  if (tail.complete) {
    storeTurnEvidence(pathname, { size, mtimeMs, engine, authoritative, turn, composerReleased: false, recoveryReleased });
    const companionAuthoritative = !authoritative;
    const companionKey = `${companionAuthoritative ? "authoritative" : "activity"}:${pathname}`;
    const cachedCompanion = turnEvidenceCache.get(companionKey);
    const companionComposerReleased = cachedCompanion?.size === size
      && cachedCompanion.mtimeMs === mtimeMs
      && cachedCompanion.engine === engine
      && cachedCompanion.composerReleased;
    const companionTurn = structuredTurnStateFromRecords(tail.records, engine, companionAuthoritative);
    storeTurnEvidence(pathname, {
      size,
      mtimeMs,
      engine,
      authoritative: companionAuthoritative,
      turn: companionTurn,
      composerReleased: companionComposerReleased,
      recoveryReleased: recoveryRelease(companionTurn, tail.records, engine, companionAuthoritative),
    });
  }
  return { turn, complete: tail.complete, composerReleased: false, recoveryReleased };
}

/** Turn evidence already held for this exact file identity, or null. Reads no
    bytes: the scheme window asks it for every discovered transcript so an open
    turn keeps its card whatever the caps say (issue #942), and a cold cache
    must never turn selection into a full-corpus tail read. */
export function cachedTranscriptTurn(
  pathname: string,
  size: number,
  mtimeMs: number,
  engine: TranscriptEngine,
): TurnState | null {
  for (const key of [`activity:${pathname}`, `authoritative:${pathname}`]) {
    const cached = turnEvidenceCache.get(key);
    if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.engine === engine) {
      return { ...cached.turn };
    }
  }
  return null;
}

/** A complete snapshot can prime an ordinary settled Claude turn when it
    explicitly records that recovery bookkeeping did not release it. Recovery
    releases and older snapshots lacking that distinction rebuild from the
    actual tail so the migration coordinator keeps its live-host fence. */
export function primeTranscriptTurnEvidence(
  pathname: string,
  size: number,
  mtimeMs: number,
  engine: TranscriptEngine,
  turn: TurnState,
  options: { authoritative?: boolean; composerReleased?: boolean; recoveryReleased?: boolean } = {},
): void {
  const authoritative = options.authoritative ?? true;
  const composerReleased = options.composerReleased ?? false;
  if (engine === "claude" && authoritative && turn.state === "terminal" && options.recoveryReleased !== false) return;
  storeTurnEvidence(pathname, {
    size,
    mtimeMs,
    engine,
    authoritative,
    turn: { ...turn },
    composerReleased,
    recoveryReleased: false,
  });
}

export function recordTranscriptComposerRelease(
  pathname: string,
  size: number,
  mtimeMs: number,
  engine: TranscriptEngine,
): void {
  const key = `authoritative:${pathname}`;
  const cached = turnEvidenceCache.get(key);
  if (!cached || cached.size !== size || cached.mtimeMs !== mtimeMs || cached.engine !== engine) return;
  storeTurnEvidence(pathname, { ...cached, composerReleased: true });
}

export type TailBackfill = { before: number; size: number };

export type StableTailRead =
  | { integrity: "complete"; prefixTruncated: boolean; records: Record<string, unknown>[]; backfill?: TailBackfill }
  | { integrity: "uncertain"; records: [] };

function sameFileState(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeNs === right.mtimeNs
    && left.ctimeNs === right.ctimeNs;
}

/** Reads a bounded JSONL tail whose records are safe to use for durable state.
 * The scanner's permissive, size-keyed cache serves display derivations; this
 * uncached path verifies every row and the open file's identity around I/O.
 * `strict` keeps a missing file and a torn tail `uncertain` and throws every
 * other I/O failure, for a caller to which a failed read is no reading.
 * Pass null to begin a backward scan, then pass the returned cursor. This
 * mode returns overlapping pages for existence checks, not event replay. */
export async function readStableTailRecords(pathname: string, nbytes = 131_072, options: { strict?: boolean; backfill?: TailBackfill | null } = {}): Promise<StableTailRead> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(pathname, "r");
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return { integrity: "uncertain", records: [] };
    const size = Number(before.size);
    if (!Number.isSafeInteger(size)) return { integrity: "uncertain", records: [] };
    const file = handle;
    // Keep checking the live tail while walking one older page per sample.
    // An older page includes one page of lookahead. Every row starting
    // in the older page and fitting in nbytes then has its end in view.
    const page = async (boundary: number) => {
      const end = Math.min(size, boundary + nbytes);
      const seek = Math.max(0, boundary - nbytes);
      const readSeek = Math.max(0, seek - 1);
      const buffer = Buffer.alloc(end - readSeek);
      let offset = 0;
      while (offset < buffer.length) {
        const read = await file.read(buffer, offset, buffer.length - offset, readSeek + offset);
        if (!read.bytesRead) return null;
        offset += read.bytesRead;
      }
      const start = seek ? buffer.indexOf(0x0a) + 1 : 0;
      const limit = end === size ? buffer.length : buffer.lastIndexOf(0x0a) + 1;
      if (seek && !start) {
        // A tail entirely inside one record cannot confirm a clean EOF.
        if (end === size && options.backfill !== undefined) return null;
        return Buffer.alloc(0);
      }
      return buffer.subarray(start, limit);
    };
    const tail = await page(size);
    if (!tail) return { integrity: "uncertain", records: [] };
    const cursor = options.backfill;
    let backfill: TailBackfill | undefined;
    let jsonBuffer = tail;
    if (cursor !== undefined && size > nbytes) {
      const resume = cursor && Number.isSafeInteger(cursor.size) && cursor.size <= size
        && Number.isSafeInteger(cursor.before) && cursor.before >= 0 && cursor.before < cursor.size
        && (cursor.before > 0 || cursor.size === size);
      const before = resume ? cursor.before : size;
      if (before && before < size) {
        const earlier = await page(before);
        if (!earlier) return { integrity: "uncertain", records: [] };
        jsonBuffer = Buffer.concat([earlier, Buffer.from("\n"), tail]);
      }
      // If the file grew during the walk, start another pass from its new
      // end after reaching the beginning of this snapshot.
      backfill = { size: resume ? cursor.size : size, before: before > nbytes ? before - nbytes : 0 };
    }
    const after = await handle.stat({ bigint: true });
    const pathAfter = await fs.promises.stat(pathname, { bigint: true });
    if (!sameFileState(before, after) || !sameFileState(after, pathAfter)) {
      return { integrity: "uncertain", records: [] };
    }

    let data: string;
    try {
      data = new TextDecoder("utf-8", { fatal: true }).decode(jsonBuffer);
    } catch {
      return { integrity: "uncertain", records: [] };
    }
    const lines = data.split("\n");
    const records: Record<string, unknown>[] = [];
    for (const line of lines) {
      const text = line.trim();
      if (!text) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        return { integrity: "uncertain", records: [] };
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { integrity: "uncertain", records: [] };
      }
      records.push(parsed as Record<string, unknown>);
    }
    return { integrity: "complete", prefixTruncated: size > nbytes, records, ...(backfill && { backfill }) };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (options.strict && code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return { integrity: "uncertain", records: [] };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function tailRecordsResult(pathname: string, size: number, mtimeMs: number, nbytes = 131_072): TailRecordsResult {
  const cached = tailCache.get(pathname);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.nbytes === nbytes) {
    return { records: cached.records.slice(), complete: true, prefixTruncated: cached.prefixTruncated };
  }
  const result = readTail(pathname, size, nbytes);
  if (!result.complete) return result;
  if (result.sourceBytes === undefined || !admitTailEntry(pathname, result.sourceBytes)) {
    /* Returned whole and never retained. An entry of an older revision of this
       file can never hit again, so it goes; another window of this revision stays. */
    if (cached && (cached.size !== size || cached.mtimeMs !== mtimeMs)) tailCache.delete(pathname);
    return { records: result.records, complete: true, prefixTruncated: result.prefixTruncated };
  }
  tailCache.set(pathname, {
    size,
    mtimeMs,
    nbytes,
    prefixTruncated: result.prefixTruncated,
    sourceBytes: result.sourceBytes ?? 0,
    records: result.records,
  });
  /* Hand out a fresh copy every call: consumers reverse() the result in place,
     which must never reorder the shared cached array under the next consumer. */
  return { records: result.records.slice(), complete: true, prefixTruncated: result.prefixTruncated };
}

/** Puts one file's default tail window into the shared cache with asynchronous
    reads, so the readers above find it there and a request never blocks on it.
    False means the window is unreadable or the file moved on meanwhile. */
export async function warmTranscriptTail(pathname: string, expected: fs.Stats): Promise<boolean> {
  const { size, mtimeMs } = expected;
  const cached = tailCache.get(pathname);
  if (cached && cached.size === size && cached.mtimeMs === mtimeMs && cached.nbytes === 131_072) return true;
  const read = await readStableTailRecords(pathname);
  // A window inside one long record carries no evidence, as in readTail.
  if (read.integrity !== "complete" || read.prefixTruncated && !read.records.length) return false;
  const after = await fs.promises.stat(pathname).catch(() => null);
  if (!after || after.ino !== expected.ino || after.dev !== expected.dev || after.size !== size || after.mtimeMs !== mtimeMs) return false;
  const sourceBytes = 2 * Math.min(size, 131_072);
  if (!admitTailEntry(pathname, sourceBytes)) return false;
  tailCache.set(pathname, { size, mtimeMs, nbytes: 131_072, prefixTruncated: read.prefixTruncated, sourceBytes, records: read.records });
  return true;
}

/** Makes room for `pathname` at `weight` and says whether it may be cached.
    The count and the total weight are both bounded. Pressure evicts the oldest
    entries above the default-window weight first, so a wide read never pushes
    out a default window of another file; a wide read that would need to is
    refused instead. A default window may then evict the oldest default window,
    as the count-only cache did. The entry being replaced is not charged. */
function admitTailEntry(pathname: string, weight: number): boolean {
  if (!(weight >= 0 && weight <= TAIL_ENTRY_BYTE_CAP)) return false;
  const isNormal = (bytes: number) => bytes <= TAIL_NORMAL_ENTRY_BYTES;
  // An entry a hot reload kept from before weights were recorded counts as the widest.
  const weightOf = (entry: CachedTailRecords) => Number.isFinite(entry.sourceBytes) ? entry.sourceBytes : TAIL_ENTRY_BYTE_CAP;
  let count = 1;
  let bytes = weight;
  let normalCount = 0;
  for (const [key, entry] of tailCache) {
    if (key === pathname) continue;
    count++;
    bytes += weightOf(entry);
    if (isNormal(weightOf(entry))) normalCount++;
  }
  const wide = !isNormal(weight);
  if (wide && normalCount >= TAIL_CACHE_CAP) return false;
  const over = () => count > TAIL_CACHE_CAP || bytes > TAIL_CACHE_BYTE_CAP;
  for (const evictNormal of wide ? [false] : [false, true]) {
    for (const [key, entry] of tailCache) {
      if (!over()) return true;
      if (key === pathname || isNormal(weightOf(entry)) !== evictNormal) continue;
      tailCache.delete(key);
      count--;
      bytes -= weightOf(entry);
    }
  }
  return !over();
}

export function tailRecords(pathname: string, size: number, mtimeMs: number, nbytes = 131_072): Record<string, unknown>[] {
  return tailRecordsResult(pathname, size, mtimeMs, nbytes).records;
}

function readTail(pathname: string, size: number, nbytes: number): TailRecordsResult {
  let seek = 0;
  let data = "";
  let complete = false;
  try {
    const fd = fs.openSync(pathname, "r");
    try {
      const before = fs.fstatSync(fd);
      if (!before.isFile() || before.size !== size) return { records: [], complete: false, prefixTruncated: false, failure: "changed" };
      seek = Math.max(0, size - nbytes);
      const buf = Buffer.alloc(Math.max(0, size - seek));
      let read = 0;
      while (read < buf.length) {
        const chunk = fs.readSync(fd, buf, read, buf.length - read, seek + read);
        if (chunk === 0) break;
        read += chunk;
      }
      complete = read === buf.length;
      const after = fs.fstatSync(fd);
      const pathAfter = fs.statSync(pathname);
      if (after.dev !== before.dev || after.ino !== before.ino || after.size !== before.size
        || after.mtimeMs !== before.mtimeMs || pathAfter.dev !== after.dev || pathAfter.ino !== after.ino
        || pathAfter.size !== after.size || pathAfter.mtimeMs !== after.mtimeMs) {
        return { records: [], complete: false, prefixTruncated: false, failure: "changed" };
      }
      if (!complete) return { records: [], complete: false, prefixTruncated: seek > 0, failure: "io" };
      let tail = buf.subarray(0, read);
      if (seek > 0) {
        const firstNewline = tail.indexOf(0x0a);
        if (firstNewline < 0) return { records: [], complete: false, prefixTruncated: true, failure: "content" };
        tail = tail.subarray(firstNewline + 1);
      }
      try {
        data = new TextDecoder("utf-8", { fatal: true }).decode(tail);
      } catch {
        return { records: [], complete: false, prefixTruncated: seek > 0, failure: "content" };
      }
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { records: [], complete: false, prefixTruncated: false, failure: "io" };
  }
  const lines = data.split("\n");
  const out: Record<string, unknown>[] = [];
  for (const line of lines) {
    const text = line.trim();
    if (!text) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return { records: [], complete: false, prefixTruncated: seek > 0, failure: "content" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { records: [], complete: false, prefixTruncated: seek > 0, failure: "content" };
    out.push(parsed as Record<string, unknown>);
  }
  return { records: out, complete, prefixTruncated: seek > 0, sourceBytes: data.length * 2 };
}

/** Compatibility projection retained for scanner callers. */
export function turnStateFromRecords(records: Record<string, unknown>[], engine: TranscriptEngine): "done" | "busy" | null {
  const state = structuredTurnStateFromRecords(records, engine).state;
  return state === "terminal" ? "done" : state === "busy" ? "busy" : null;
}

/** Activity plus the machine-readable reason behind the judgement — surfaced
    in tooltips and the event log so a wrong idle/busy call is diagnosable
    instead of a mystery (the classic failure of pane-scraping orchestrators). */
export interface ActivityVerdict {
  state: Activity;
  reason: string;
  complete: boolean;
}

export function activityVerdict(
  root: ConversationRoot,
  pathname: string,
  mtime: number,
  size: number,
): ActivityVerdict {
  const age = Date.now() / 1000 - mtime;
  if (root === "opencode-sessions") {
    return age < 900
      ? { state: "recent", reason: "mtime_recent", complete: true }
      : { state: "idle", reason: "mtime_old", complete: true };
  }
  if (root === "claude-tasks" && pathname.endsWith(".output")) {
    if (outputHolders().has(pathname)) return { state: "live", reason: "output_held", complete: true };
    return { state: age < 900 ? "recent" : "idle", reason: "output_released", complete: true };
  }
  let complete = true;
  if (pathname.endsWith(".jsonl")) {
    const mtimeMs = mtime * 1000;
    const turn = transcriptTurnResult(pathname, size, mtimeMs, transcriptEngineForRoot(root), false);
    const state = turn.turn.state === "terminal" ? "done" : turn.turn.state === "busy" ? "busy" : null;
    complete = turn.complete;
    if (state === "busy") {
      return age < 180
        ? { state: "live", reason: "jsonl_turn_open", complete }
        : { state: "stalled", reason: "jsonl_turn_stalled", complete };
    }
    if (state === "done") {
      return { state: age < 900 ? "recent" : "idle", reason: "jsonl_turn_completed", complete };
    }
  }
  if (age < 20) return { state: "live", reason: "mtime_fresh", complete };
  if (age < 900) return { state: "recent", reason: "mtime_recent", complete };
  return { state: "idle", reason: "mtime_old", complete };
}

export function activity(
  root: RootKey,
  pathname: string,
  mtime: number,
  size: number,
): Activity {
  return activityVerdict(root, pathname, mtime, size).state;
}
