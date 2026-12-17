import { createHash } from "node:crypto";
import fs from "node:fs";

import { hardenedRedact } from "@/lib/view/compactText";

import {
  normalizeSessionLine,
  type NormalizedSessionLine,
  type SessionRecord,
  type SessionRecordKind,
  type SessionToolCall,
} from "./reader";

const CHUNK_BYTES = 256 * 1024;
const MAX_SCAN_BYTES = 16 * 1024 * 1024;
const MAX_AUTHOR_SCAN_BYTES = 2 * CHUNK_BYTES;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_RECENT_MESSAGES = 8;

type SessionEngine = "claude" | "codex" | "copilot" | "antigravity";
type CursorRepresentation = "e" | "r";

interface CursorRecentMessage {
  h: string;
  t: number | null;
  e: CursorRepresentation;
}

export interface MessagesPageCursor {
  o: number;
  p: number;
  r: CursorRecentMessage[];
}

interface EncodedMessagesCursor extends MessagesPageCursor {
  v: 1;
  s: string;
}

export interface MessagesPageSource {
  descriptor: number;
  size: number;
  engine: SessionEngine;
}

export interface MessagesPageQuery {
  kinds: ReadonlySet<SessionRecordKind>;
  roles: ReadonlySet<SessionRecord["role"]>;
  since?: string;
  limit: number;
  maxChars: number;
  /** Trusted in-process projection, applied to complete text before clipping. */
  redactText?: (text: string, record: Pick<SessionRecord, "role" | "kind">) => string;
  cursor?: MessagesPageCursor | null;
  /** Total descriptor bytes this call may read, including timestamp/probe reads. */
  maxScanBytes?: number;
  /** Skip the tail `lastRecordAt` probe when the caller ignores `lastRecordAt`. */
  skipLatestProbe?: boolean;
}

export interface ConversationMessage extends SessionRecord {
  seq: number;
  truncated?: true;
  /** Internal, non-serialized evidence retained before redaction and truncation. */
  sourceText?: string;
  sourceId?: string;
  part?: number;
  call?: SessionToolCall;
}

export interface MessagesPage {
  records: ConversationMessage[];
  cursor: MessagesPageCursor | null;
  hasMore: boolean;
  lastRecordAt: string | null;
  scanned: { bytes: number; lines: number; capped: boolean };
}

export class InvalidMessagesCursorError extends Error {
  constructor() {
    super("conversation messages cursor is invalid for this transcript and filter scope");
    this.name = "InvalidMessagesCursorError";
  }
}

export class StaleMessagesCursorError extends Error {
  constructor() {
    super("conversation messages cursor points beyond the current transcript");
    this.name = "StaleMessagesCursorError";
  }
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function timestampMillis(value: string | null): number | null {
  if (!value) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function normalizedMessageHash(record: SessionRecord): string {
  return createHash("sha256")
    .update(record.role)
    .update("\0")
    .update(record.text.trim().replace(/\s+/gu, " "))
    .digest("hex")
    .slice(0, 16);
}

function representationCode(value: NormalizedSessionLine["representation"]): CursorRepresentation | null {
  return value === "event" ? "e" : value === "response" ? "r" : null;
}

function cursorRecent(value: unknown): CursorRecentMessage[] | null {
  if (!Array.isArray(value) || value.length > MAX_RECENT_MESSAGES) return null;
  const recent: CursorRecentMessage[] = [];
  for (const candidate of value) {
    const row = objectRecord(candidate);
    if (!row
      || typeof row.h !== "string"
      || !/^[0-9a-f]{16}$/u.test(row.h)
      || (row.t !== null && (typeof row.t !== "number" || !Number.isFinite(row.t)))
      || (row.e !== "e" && row.e !== "r")) return null;
    recent.push({ h: row.h, t: row.t as number | null, e: row.e });
  }
  return recent;
}

export function messagesCursorScope(
  transcriptPath: string,
  kinds: ReadonlySet<SessionRecordKind>,
  roles: ReadonlySet<SessionRecord["role"]>,
  since?: string,
): string {
  return createHash("sha256")
    .update(JSON.stringify([
      transcriptPath,
      [...kinds].sort(),
      [...roles].sort(),
      since ?? "",
    ]))
    .digest("hex")
    .slice(0, 16);
}

export function encodeMessagesCursor(cursor: MessagesPageCursor, scope: string): string {
  const payload: EncodedMessagesCursor = { v: 1, ...cursor, s: scope };
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeMessagesCursor(token: string, scope: string): MessagesPageCursor {
  if (!token || token.length > 8_192) throw new InvalidMessagesCursorError();
  let value: unknown;
  try {
    value = JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
  } catch {
    throw new InvalidMessagesCursorError();
  }
  const row = objectRecord(value);
  const recent = cursorRecent(row?.r);
  if (!row
    || row.v !== 1
    || row.s !== scope
    || !Number.isSafeInteger(row.o)
    || (row.o as number) < 0
    || !Number.isSafeInteger(row.p)
    || (row.p as number) < 0
    || recent === null) throw new InvalidMessagesCursorError();
  return { o: row.o as number, p: row.p as number, r: recent };
}

function parsedLine(line: Buffer, engine: SessionEngine): NormalizedSessionLine[] {
  let value: unknown;
  try {
    value = JSON.parse(line.toString("utf8"));
  } catch {
    return [];
  }
  const row = objectRecord(value);
  if (!row) return [];
  const sourceId = engine === "claude" && typeof row.uuid === "string" ? row.uuid : undefined;
  return normalizeSessionLine(engine, row).map((candidate) => {
    candidate.sourceId = sourceId;
    return candidate;
  });
}

function newestRecordTimestamp(
  source: MessagesPageSource,
  charge: (bytes: number) => void,
  allowance: number,
): { value: string | null; lines: number } {
  const start = Math.max(0, source.size - Math.min(CHUNK_BYTES, allowance));
  const buffer = Buffer.allocUnsafe(source.size - start);
  const read = fs.readSync(source.descriptor, buffer, 0, buffer.length, start);
  charge(read);
  const data = buffer.subarray(0, read);
  const firstNewline = start === 0 ? -1 : data.indexOf(0x0a);
  if (start > 0 && firstNewline < 0) return { value: null, lines: 0 };
  const firstComplete = firstNewline + 1;
  let lineEnd = data.length;
  let lines = 0;
  while (lineEnd > firstComplete) {
    if (data[lineEnd - 1] === 0x0a) lineEnd -= 1;
    const newline = data.lastIndexOf(0x0a, lineEnd - 1);
    const lineStart = Math.max(firstComplete, newline + 1);
    const line = data.subarray(lineStart, lineEnd);
    if (line.length) {
      lines += 1;
      const normalized = parsedLine(line, source.engine);
      const timestamp = normalized.find((candidate) => candidate.record.ts)?.record.ts;
      if (timestamp) return { value: timestamp, lines };
    }
    lineEnd = lineStart;
  }
  return { value: null, lines };
}

function boundedRecord(
  normalized: NormalizedSessionLine,
  seq: number,
  maxChars: number,
  redactText?: (text: string, record: Pick<SessionRecord, "role" | "kind">) => string,
  part?: number,
): ConversationMessage {
  const redacted = hardenedRedact(redactText ? redactText(normalized.record.text, normalized.record) : normalized.record.text);
  const truncated = redacted.length > maxChars;
  const record: ConversationMessage = {
    seq,
    kind: normalized.record.kind,
    role: normalized.record.role,
    ts: normalized.record.ts,
    text: truncated ? redacted.slice(0, maxChars) : redacted,
    ...(truncated ? { truncated: true as const } : {}),
    ...(normalized.record.name ? { name: normalized.record.name } : {}),
    ...(normalized.record.phase ? { phase: normalized.record.phase } : {}),
  };
  Object.defineProperties(record, {
    sourceText: { value: normalized.record.text, enumerable: false },
    sourceId: { value: normalized.sourceId, enumerable: false },
    part: { value: part, enumerable: false },
    call: { value: normalized.call, enumerable: false },
  });
  return record;
}

export interface MessageAuthorContextResult {
  records: ConversationMessage[] | null;
  scannedBytes: number;
}

function createTwinFilter(recent: CursorRecentMessage[]): (candidate: NormalizedSessionLine) => boolean {
  return (candidate: NormalizedSessionLine): boolean => {
    const representation = representationCode(candidate.representation);
    if (candidate.record.kind !== "message" || !representation) return false;
    const hash = normalizedMessageHash(candidate.record);
    const timestamp = timestampMillis(candidate.record.ts);
    const twin = recent.some((prior) => prior.h === hash
      && prior.e !== representation
      && (timestamp !== null && prior.t !== null ? Math.abs(prior.t - timestamp) <= 2_000 : true));
    /* Keep one representative of a doubled Codex message. Remembering the
       discarded twin would make an immediately repeated, distinct message
       match that opposite representation and disappear as well. */
    if (!twin) {
      recent.unshift({ h: hash, t: timestamp, e: representation });
      if (recent.length > MAX_RECENT_MESSAGES) recent.pop();
    }
    return twin;
  };
}

/** Single-pass newest-first user-message reader with a strict byte ceiling.
 * Reads each chunk at most once (never re-reading across 200-record pages) so
 * small transcripts with thousands of short lines and dense neighborhoods stay
 * strictly within `maxBytes`. */
function readUserMessagesBackward(
  source: MessagesPageSource,
  startOffset: number,
  options: {
    maxBytes: number;
    lower?: number;
    upper?: number;
    sawUpperBoundary?: boolean;
  },
): MessageAuthorContextResult {
  const maxBytes = Math.max(0, options.maxBytes);
  const records: ConversationMessage[] = [];
  const isTwin = createTwinFilter([]);
  let end = Math.min(source.size, Math.max(0, startOffset));
  let bytes = 0;
  let carry = Buffer.alloc(0);
  let sawUpperBoundary = options.sawUpperBoundary ?? true;

  const consumeLine = (line: Buffer, offset: number): "continue" | "done" | "abort" => {
    const normalized = parsedLine(line, source.engine).filter((candidate) => candidate.record.text.trim());
    for (let part = normalized.length - 1; part >= 0; part -= 1) {
      const candidate = normalized[part]!;
      const timestamp = timestampMillis(candidate.record.ts);
      if (options.lower !== undefined && timestamp !== null && timestamp < options.lower) {
        return sawUpperBoundary ? "done" : "abort";
      }
      if (isTwin(candidate)) continue;
      if (candidate.record.kind !== "message" || candidate.record.role !== "user") continue;
      if (options.upper !== undefined) {
        if (timestamp === null) continue;
        if (timestamp > options.upper) {
          sawUpperBoundary = true;
          continue;
        }
        if (!sawUpperBoundary) return "abort";
      }
      records.push(boundedRecord(candidate, offset, 1, undefined, part));
      if (records.length > 10_000) return "abort";
    }
    return "continue";
  };

  while (end > 0) {
    if (bytes >= maxBytes) return { records: null, scannedBytes: bytes };
    const allowance = maxBytes - bytes;
    const start = Math.max(0, end - Math.min(CHUNK_BYTES, allowance));
    const buffer = Buffer.allocUnsafe(end - start);
    const read = fs.readSync(source.descriptor, buffer, 0, buffer.length, start);
    bytes += read;
    if (read === 0) break;
    const window = carry.length
      ? Buffer.concat([buffer.subarray(0, read), carry])
      : buffer.subarray(0, read);
    const firstNewline = start === 0 ? -1 : window.indexOf(0x0a);
    if (start > 0 && firstNewline < 0) {
      if (window.length > MAX_LINE_BYTES) return { records: null, scannedBytes: bytes };
      carry = Buffer.from(window);
      end = start;
      continue;
    }
    const lineBase = firstNewline < 0 ? 0 : firstNewline + 1;
    const nextCarry = firstNewline < 0 ? Buffer.alloc(0) : Buffer.from(window.subarray(0, firstNewline));
    let lineEnd = window.length;
    while (lineEnd > lineBase) {
      if (window[lineEnd - 1] === 0x0a) lineEnd -= 1;
      const newline = window.lastIndexOf(0x0a, lineEnd - 1);
      const lineStart = Math.max(lineBase, newline + 1);
      const line = window.subarray(lineStart, lineEnd);
      if (line.length) {
        const outcome = consumeLine(line, start + lineStart);
        if (outcome === "done") return { records, scannedBytes: bytes };
        if (outcome === "abort") return { records: null, scannedBytes: bytes };
      }
      lineEnd = lineStart;
    }
    carry = nextCarry;
    end = start;
  }

  return { records: sawUpperBoundary ? records : null, scannedBytes: bytes };
}

/** A complete, bounded author join domain. Partial transcript scans cannot
 * safely assign an occurrence to one of several identical messages. */
export function readMessageAuthorContext(
  source: MessagesPageSource,
  focus: ReadonlyArray<{ seq: number; role: string; ts: string | null }> = [],
): ConversationMessage[] | null {
  return readMessageAuthorContextWithStats(source, focus).records;
}

/** Bounded author join domain with exact scanned byte accounting. Every path
 * reads each byte at most once and stays strictly within `MAX_AUTHOR_SCAN_BYTES`
 * (512 KiB) total across forward and backward scans. */
export function readMessageAuthorContextWithStats(
  source: MessagesPageSource,
  focus: ReadonlyArray<{ seq: number; role: string; ts: string | null }> = [],
): MessageAuthorContextResult {
  if (source.size <= CHUNK_BYTES) {
    return readUserMessagesBackward(source, source.size, { maxBytes: MAX_AUTHOR_SCAN_BYTES });
  }
  if (focus.length > 0) {
    return readMessageAuthorNeighborhoodWithStats(source, focus);
  }
  return readUserMessagesBackward(source, source.size, { maxBytes: MAX_AUTHOR_SCAN_BYTES });
}

/** Find the first later user row outside the time neighborhood, starting at
 * the requested row. A tail-relative start can be arbitrarily far away after
 * an append, even when the neighborhood itself is small. */
function upperAuthorBoundary(
  source: MessagesPageSource,
  offset: number,
  upper: number,
  budget: number,
): { offset: number; bytes: number; atEnd: boolean } | { capped: true; bytes: number } {
  let position = offset;
  let bytes = 0;
  let carry = Buffer.alloc(0);
  while (position < source.size) {
    if (bytes >= budget) return { capped: true, bytes };
    const length = Math.min(CHUNK_BYTES, source.size - position, budget - bytes);
    const chunk = Buffer.allocUnsafe(length);
    const read = fs.readSync(source.descriptor, chunk, 0, length, position);
    if (!read) return { capped: true, bytes };
    bytes += read;
    const base = position - carry.length;
    const data = carry.length ? Buffer.concat([carry, chunk.subarray(0, read)]) : chunk.subarray(0, read);
    position += read;
    let start = 0;
    let newline = data.indexOf(0x0a);
    while (newline >= 0) {
      const line = data.subarray(start, newline);
      if (line.length) {
        const later = parsedLine(line, source.engine).some((candidate) => candidate.record.role === "user"
          && candidate.record.ts && Date.parse(candidate.record.ts) > upper);
        if (later) return { offset: base + newline + 1, bytes, atEnd: false };
      }
      start = newline + 1;
      newline = data.indexOf(0x0a, start);
    }
    carry = Buffer.from(data.subarray(start));
    if (carry.length > MAX_LINE_BYTES) return { capped: true, bytes };
  }
  if (carry.length) {
    const later = parsedLine(carry, source.engine).some((candidate) => candidate.record.role === "user"
      && candidate.record.ts && Date.parse(candidate.record.ts) > upper);
    if (later) return { offset: source.size, bytes, atEnd: false };
  }
  return { offset: source.size, bytes, atEnd: true };
}

/** Read the time neighborhood of a requested page under a dedicated tight I/O
 * budget (`MAX_AUTHOR_SCAN_BYTES`). The extra twenty minutes on either side
 * includes every row that could compete for an occurrence matching a focused
 * row. If the combined forward + backward budget cannot prove both time
 * boundaries (for example on a dense multi-MB session), stop immediately and
 * leave occurrence authors unassigned. */
function readMessageAuthorNeighborhoodWithStats(
  source: MessagesPageSource,
  focus: ReadonlyArray<{ seq: number; role: string; ts: string | null }>,
): MessageAuthorContextResult {
  const users = focus.filter((record) => record.role === "user" && record.ts && Number.isFinite(Date.parse(record.ts)));
  if (!users.length) return { records: null, scannedBytes: 0 };
  const times = users.map((record) => Date.parse(record.ts!));
  const window = 20 * 60_000;
  const lower = Math.min(...times) - window;
  const upper = Math.max(...times) + window;
  const newestOffset = Math.max(...users.map((record) => record.seq));
  const boundary = upperAuthorBoundary(source, newestOffset, upper, MAX_AUTHOR_SCAN_BYTES);
  if ("capped" in boundary) return { records: null, scannedBytes: boundary.bytes };
  const remaining = MAX_AUTHOR_SCAN_BYTES - boundary.bytes;
  const backward = readUserMessagesBackward(source, boundary.offset, {
    maxBytes: remaining,
    lower,
    upper,
    sawUpperBoundary: boundary.atEnd,
  });
  return {
    records: backward.records,
    scannedBytes: boundary.bytes + backward.scannedBytes,
  };
}

function boundedPageInteger(value: number, fallback: number, maximum: number): number {
  if (!Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(maximum, Math.floor(value)));
}

/**
 * Read one newest-first page from a descriptor that the caller has already
 * pinned and root-validated. The reader walks fixed tail windows and stops at
 * the page or scan ceiling; total work is independent of total file size.
 */
export function readMessagesPage(source: MessagesPageSource, query: MessagesPageQuery): MessagesPage {
  const limit = boundedPageInteger(query.limit, 20, 200);
  const maxChars = boundedPageInteger(query.maxChars, 4_000, 16_000);
  const scanLimit = boundedPageInteger(query.maxScanBytes ?? MAX_SCAN_BYTES, MAX_SCAN_BYTES, MAX_SCAN_BYTES);
  const since = query.since ? Date.parse(query.since) : null;
  const cursor = query.cursor ?? null;
  if (cursor && cursor.o > source.size) throw new StaleMessagesCursorError();

  const records: ConversationMessage[] = [];
  const recent = cursor ? [...cursor.r] : [];
  let bytes = 0;
  let lines = 0;
  let capped = false;
  let hasMore = false;
  let next: MessagesPageCursor | null = null;
  const charge = (count: number): void => { bytes += count; };
  const latest = query.skipLatestProbe
    ? { value: null, lines: 0 }
    : newestRecordTimestamp(source, charge, scanLimit);
  lines += latest.lines;

  const isTwin = createTwinFilter(recent);

  const consumeLine = (line: Buffer, offset: number, partLimit: number): "continue" | "full" | "since" => {
    lines += 1;
    const normalized = parsedLine(line, source.engine).filter((candidate) => candidate.record.text.trim());
    for (let part = Math.min(partLimit, normalized.length) - 1; part >= 0; part -= 1) {
      const candidate = normalized[part]!;
      const timestamp = timestampMillis(candidate.record.ts);
      if (since !== null && timestamp !== null && timestamp < since) {
        hasMore = false;
        next = null;
        return "since";
      }
      if (records.length >= limit) {
        hasMore = true;
        next = { o: offset, p: part + 1, r: [...recent] };
        return "full";
      }
      if (isTwin(candidate)) continue;
      if (!query.kinds.has(candidate.record.kind) || !query.roles.has(candidate.record.role)) continue;
      records.push(boundedRecord(candidate, offset, maxChars, query.redactText, part));
    }
    if (records.length >= limit) {
      hasMore = offset > 0;
      next = hasMore ? { o: offset, p: 0, r: [...recent] } : null;
      return "full";
    }
    return "continue";
  };

  const pageStart = cursor?.o ?? source.size;
  let end = pageStart;
  if (cursor && cursor.p > 0) {
    let probe = Buffer.alloc(0);
    while (probe.indexOf(0x0a) === -1
      && cursor.o + probe.length < source.size
      && probe.length < MAX_LINE_BYTES && bytes < scanLimit) {
      const length = Math.min(CHUNK_BYTES, source.size - cursor.o - probe.length, scanLimit - bytes);
      const chunk = Buffer.allocUnsafe(length);
      const read = fs.readSync(source.descriptor, chunk, 0, length, cursor.o + probe.length);
      charge(read);
      if (read === 0) break;
      probe = Buffer.concat([probe, chunk.subarray(0, read)]);
    }
    const newline = probe.indexOf(0x0a);
    // Never parse a partial line when the probe exhausted its allowance.
    if (newline < 0 && cursor.o + probe.length < source.size) {
      return { records, cursor, hasMore: true, lastRecordAt: latest.value, scanned: { bytes, lines, capped: true } };
    }
    const outcome = consumeLine(probe.subarray(0, newline < 0 ? probe.length : newline), cursor.o, cursor.p);
    if (outcome !== "continue") {
      return { records, cursor: next, hasMore, lastRecordAt: latest.value, scanned: { bytes, lines, capped } };
    }
  }

  let carry = Buffer.alloc(0);
  let stopped = false;
  while (end > 0 && !stopped) {
    if (bytes >= scanLimit) {
      capped = true;
      hasMore = true;
      const resumeEnd = Math.min(source.size, end + carry.length + (carry.length ? 1 : 0));
      /* A line wider than the call budget can leave `carry` spanning the
         entire scan. Rewinding to its later newline would reproduce the same
         empty page forever, so drop that over-budget record and advance to
         the oldest byte this call reached. */
      const resumeOffset = resumeEnd >= pageStart ? end : resumeEnd;
      next = { o: resumeOffset, p: 0, r: [...recent] };
      break;
    }
    const allowance = scanLimit - bytes;
    const start = Math.max(0, end - Math.min(CHUNK_BYTES, allowance));
    const buffer = Buffer.allocUnsafe(end - start);
    const read = fs.readSync(source.descriptor, buffer, 0, buffer.length, start);
    charge(read);
    if (read === 0) break;
    const window = carry.length
      ? Buffer.concat([buffer.subarray(0, read), carry])
      : buffer.subarray(0, read);
    const firstNewline = start === 0 ? -1 : window.indexOf(0x0a);
    if (start > 0 && firstNewline < 0) {
      carry = window.length > MAX_LINE_BYTES ? Buffer.alloc(0) : Buffer.from(window);
      end = start;
      continue;
    }
    const lineBase = firstNewline < 0 ? 0 : firstNewline + 1;
    const nextCarry = firstNewline < 0 ? Buffer.alloc(0) : Buffer.from(window.subarray(0, firstNewline));
    let lineEnd = window.length;
    while (lineEnd > lineBase) {
      if (window[lineEnd - 1] === 0x0a) lineEnd -= 1;
      const newline = window.lastIndexOf(0x0a, lineEnd - 1);
      const lineStart = Math.max(lineBase, newline + 1);
      const line = window.subarray(lineStart, lineEnd);
      if (line.length) {
        const outcome = consumeLine(line, start + lineStart, Number.POSITIVE_INFINITY);
        if (outcome !== "continue") {
          stopped = true;
          break;
        }
      }
      lineEnd = lineStart;
    }
    carry = nextCarry;
    end = start;
  }

  if (!stopped && end === 0 && !capped) {
    hasMore = false;
    next = null;
  }
  return {
    records,
    cursor: next,
    hasMore,
    lastRecordAt: latest.value,
    scanned: { bytes, lines, capped },
  };
}
