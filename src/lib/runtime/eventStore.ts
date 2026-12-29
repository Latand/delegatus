import { recordNativeTiming } from "./attemptTiming";
import { createHash, type Hash } from "node:crypto";
import { MeasuredCache } from "@/lib/cacheTelemetry";
import { validCodexRequestReceipt } from "./codexRequestReceipt";
import fs from "node:fs";
import path from "node:path";
import { open, stat } from "node:fs/promises";
import { setImmediate as yieldToLoop } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";

import { statePath } from "@/lib/configDir";

import { determined, undetermined, type Determinable } from "./determinable";
import type { RuntimeEvent } from "./engineHost";
import { normalizeVoiceDeliveries } from "./voiceDelivery";

export interface RuntimeEventStore {
  load(threadId: string): RuntimeEvent[];
  /** Writes immediately. File-backed callers must join pendingSync before acknowledgement. */
  append(threadId: string, event: RuntimeEvent): void;
  /** Join the kernel flush even when evidence originated in another process. */
  syncExisting?(threadId: string): Promise<void>;
  /** A snapshot of the sync covering seq (default: all writes so far). */
  pendingSync?(threadId: string, seq?: number): Promise<void> | undefined;
  /** Visit the validated prefix without retaining it; return its final cursor. */
  scan?(threadId: string, visit: (event: RuntimeEvent) => void): Promise<number>;
  /** Canonical on-disk ledger file path when backed by files. */
  ledgerPath?(threadId: string): string;
  /** Drop any cached copy/tail for this thread so the next read reloads from disk. */
  invalidate?(threadId: string): void;
  /**
   * Optional. Reads the ledger as `load` does, keeps no parsed copy of it, and
   * pins what was read: its complete bytes by digest, and the append tail those
   * bytes imply. Until `unpin`, an append refuses a file that no longer starts
   * with the pinned bytes, and never creates a ledger that was pinned with
   * records. A caller that must bound a wait by this is not charged a second
   * read of a long history.
   */
  loadPinned?(threadId: string): RuntimeEvent[];
  /** Write a bounded discovery suffix under one prefix check and one fsync. */
  appendPinnedBatch?(threadId: string, events: readonly RuntimeEvent[]): void;
  /**
   * Optional, with `loadPinned`. Throws unless the file is exactly the pinned
   * bytes followed by the records this store appended since, byte for byte.
   */
  verifyPinned?(threadId: string): void;
  /** Optional, with `loadPinned`. Ends the pin; the append tail stays. */
  unpin?(threadId: string): void;
}

export interface RuntimeEventCursorRecoveryDiagnostic {
  kind: "runtime-event-cursor-recovery";
  sessionId: string;
  durableTailSeq: number;
  registryCursor: number;
  chosenNextSeq: number;
  action: "use-durable-tail" | "use-registry-cursor";
  relation: "registry-behind" | "registry-ahead" | "durable-ledger-empty";
}

export type RuntimeEventCursorRecoveryReporter = (diagnostic: RuntimeEventCursorRecoveryDiagnostic) => void;

type LedgerIdentity = Pick<fs.Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;
type CachedLedger = { identity: LedgerIdentity; events: RuntimeEvent[] };

const MAX_CACHED_LEDGER_BYTES = 64 * 1024 * 1024;
const MAX_CACHED_LEDGERS = 64;
const eventStoreGlobals = globalThis as typeof globalThis & {
  __llvRuntimeEventSyncs?: Map<string, LedgerSync>;
  __llvRuntimeEventLedgers?: Map<string, CachedLedger>;
};

function ledgerCache(): Map<string, CachedLedger> {
  eventStoreGlobals.__llvRuntimeEventLedgers ??= new MeasuredCache<string, CachedLedger>("ledgers", "runtime/eventStore", entry => entry.identity.size, "source-jsonl");
  return eventStoreGlobals.__llvRuntimeEventLedgers;
}

function ledgerIdentity(stats: fs.Stats): LedgerIdentity {
  return {
    dev: stats.dev,
    ino: stats.ino,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
    ctimeMs: stats.ctimeMs,
  };
}

function sameLedgerIdentity(left: LedgerIdentity, right: LedgerIdentity): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.size === right.size
    && left.mtimeMs === right.mtimeMs
    && left.ctimeMs === right.ctimeMs;
}

function cachedLedger(filename: string, identity: LedgerIdentity): RuntimeEvent[] | null {
  const cache = ledgerCache();
  const cached = cache.get(filename);
  if (!cached || !sameLedgerIdentity(cached.identity, identity)) return null;
  cache.delete(filename);
  cache.set(filename, cached);
  return cached.events.slice();
}

/** `owned` hands the cache an array nobody else holds; otherwise it keeps a copy. */
function rememberLedger(filename: string, identity: LedgerIdentity, events: RuntimeEvent[], owned = false): void {
  const cache = ledgerCache();
  cache.delete(filename);
  cache.set(filename, { identity, events: owned ? events : events.slice() });
  let bytes = 0;
  for (const entry of cache.values()) bytes += entry.identity.size;
  while (cache.size > MAX_CACHED_LEDGERS || bytes > MAX_CACHED_LEDGER_BYTES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    const removed = cache.get(oldest);
    cache.delete(oldest);
    bytes -= removed?.identity.size ?? 0;
  }
}

function forgetLedger(filename: string): void {
  ledgerCache().delete(filename);
}

const MAX_DIAGNOSTIC_SESSION_ID_LENGTH = 160;

function reportRuntimeEventCursorRecovery(diagnostic: RuntimeEventCursorRecoveryDiagnostic): void {
  console.warn("[structured host] runtime event cursor recovered", diagnostic);
}

export function nextRuntimeEventSequence(cursor: number): number {
  if (!Number.isSafeInteger(cursor) || cursor < 0) {
    throw new Error("runtime event cursor is invalid");
  }
  const next = cursor + 1;
  if (!Number.isSafeInteger(next)) {
    throw new Error("runtime event cursor cannot advance safely");
  }
  return next;
}

export function reconcileRuntimeEventCursor(
  sessionId: string,
  durableTailSeq: number,
  registryCursor: number,
  report: RuntimeEventCursorRecoveryReporter = reportRuntimeEventCursorRecovery,
): number {
  if (!Number.isSafeInteger(durableTailSeq) || durableTailSeq < 0) {
    throw new Error("runtime event durable tail sequence is invalid");
  }
  if (!Number.isSafeInteger(registryCursor) || registryCursor < 0) {
    throw new Error("runtime event registry cursor is invalid");
  }
  const useRegistryCursor = durableTailSeq === 0 && registryCursor > 0;
  const cursor = useRegistryCursor ? registryCursor : durableTailSeq;
  const chosenNextSeq = nextRuntimeEventSequence(cursor);
  if (registryCursor !== durableTailSeq) {
    try {
      report({
        kind: "runtime-event-cursor-recovery",
        sessionId: sessionId.slice(0, MAX_DIAGNOSTIC_SESSION_ID_LENGTH),
        durableTailSeq,
        registryCursor,
        chosenNextSeq,
        action: useRegistryCursor ? "use-registry-cursor" : "use-durable-tail",
        relation: useRegistryCursor
          ? "durable-ledger-empty"
          : registryCursor < durableTailSeq ? "registry-behind" : "registry-ahead",
      });
    } catch { /* diagnostics never fence durable recovery */ }
  }
  return cursor;
}

function validEvent(value: unknown): value is RuntimeEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const event = value as Record<string, unknown>;
  if (!Number.isSafeInteger(event.seq) || (event.seq as number) <= 0) return false;
  const nonEmptyString = (field: unknown): field is string => typeof field === "string" && field.length > 0;
  switch (event.kind) {
    case "native-queue-changed":
      return nonEmptyString(event.threadId)
        && (event.evidenceRejectedFor === undefined || nonEmptyString(event.evidenceRejectedFor));
    case "turn-started":
      return nonEmptyString(event.turnId);
    case "delta":
      return nonEmptyString(event.turnId) && typeof event.text === "string";
    case "item":
      return (nonEmptyString(event.turnId) || event.turnId === null)
        && (event.phase === "started" || event.phase === "completed")
        && Object.hasOwn(event, "item");
    case "voice-transcript":
      return nonEmptyString(event.segmentId)
        && (event.role === "user" || event.role === "assistant")
        && typeof event.text === "string"
        && typeof event.final === "boolean"
        && typeof event.realtimeSessionId === "string";
    case "voice-chunk": {
      if (!nonEmptyString(event.turnId)) return false;
      const delivery = normalizeVoiceDeliveries([event.delivery])[0];
      return delivery?.ready === true
        && delivery.sourceTurnId === event.turnId
        && delivery.streamChunk !== undefined
        && isDeepStrictEqual(delivery, event.delivery);
    }
    case "turn-ended":
      return nonEmptyString(event.turnId)
        && (event.claudeResultUuid === undefined || (nonEmptyString(event.claudeResultUuid) && event.claudeResultUuid.length <= 128))
        && (event.status === "completed" || event.status === "interrupted" || event.status === "error");
    case "attention":
      return nonEmptyString(event.id) && nonEmptyString(event.method) && Object.hasOwn(event, "attention")
        && (event.codexReceipt === undefined || validCodexRequestReceipt(event.codexReceipt));
    case "attention-resolved":
      return (event.codexReceipt === undefined || validCodexRequestReceipt(event.codexReceipt)) && nonEmptyString(event.id)
        && (event.resolution === "answered" || event.resolution === "host-restarted" || event.resolution === "server-resolved" || event.resolution === "turn-ended");
    case "limits":
      return Object.hasOwn(event, "snapshot");
    case "realtime-delivery-progress":
      return nonEmptyString(event.deliveryId)
        && nonEmptyString(event.digest)
        && Number.isSafeInteger(event.responseIndex)
        && (event.responseIndex as number) >= 0
        && Number.isSafeInteger(event.offset)
        && (event.offset as number) >= 0;
    case "realtime-delivery-acknowledged":
      return nonEmptyString(event.deliveryId) && nonEmptyString(event.digest);
    case "session-status":
      return (event.status === "active" || event.status === "idle" || event.status === "unhosted" || event.status === "dead")
        && (event.activeFlags === undefined
          || (Array.isArray(event.activeFlags) && event.activeFlags.every(nonEmptyString)));
    default:
      return false;
  }
}

// A journal producer cursor can advance even on a delta. Group text and
// usage snapshots for up to 100 ms. Evidence brings the group forward.
const STREAM_SYNC_MS = 100;
const SYNC_TIMEOUT_MS = 30_000;

type SyncBatch = PromiseWithResolvers<void> & {
  fd: number;
  file: LedgerIdentity;
  first: number;
  due: number;
  timer?: ReturnType<typeof setTimeout>;
  complete?: boolean;
  failed?: boolean;
};

type LedgerSync = { active?: SyncBatch; pending?: SyncBatch };
const ledgerSyncs = eventStoreGlobals.__llvRuntimeEventSyncs ??= new Map<string, LedgerSync>();

function refusePending(queue: LedgerSync, error: unknown): void {
  const batch = queue.pending;
  if (!batch) return;
  queue.pending = undefined;
  clearTimeout(batch.timer);
  batch.failed = true;
  batch.reject(error);
  try { fs.closeSync(batch.fd); } catch { /* the batch already failed */ }
}

// Each batch owns one open descriptor until its callback. Reopening by name
// could sync a replacement. Only bytes written BEFORE submission get credit.
function startSync(filename: string, queue: LedgerSync): void {
  if (queue.active || !queue.pending) return;
  const batch = queue.pending;
  queue.pending = undefined;
  queue.active = batch;
  clearTimeout(batch.timer);
  const fail = (error: unknown) => {
    batch.failed = true;
    batch.reject(error);
    refusePending(queue, error);
  };
  // A stalled kernel operation cannot be cancelled by closing its fd.
  // Keep ownership until the callback and refuse acknowledgements meanwhile.
  batch.timer = setTimeout(() => fail(new Error("runtime event ledger sync timed out")), SYNC_TIMEOUT_MS);
  const finish = (error: unknown) => {
    clearTimeout(batch.timer);
    if (!error && !batch.failed) {
      try {
        // Appends may extend the submitted prefix. A shorter or displaced
        // ledger cannot back a cursor even when the descriptor synced.
        const current = fs.fstatSync(batch.fd);
        const onPath = fs.statSync(filename);
        const { dev, ino, size } = batch.file;
        if (current.dev !== dev || current.ino !== ino || current.size < size
          || onPath.dev !== dev || onPath.ino !== ino || onPath.size < size) {
          throw new Error("runtime event ledger changed during sync");
        }
      } catch (cause) { error = cause; }
    }
    try { fs.closeSync(batch.fd); } catch (closeError) { error ??= closeError; }
    if (error) fail(error);
    else if (!batch.failed) {
      batch.complete = true;
      batch.resolve();
    }
    queue.active = undefined;
    if (queue.pending) startSync(filename, queue);
    else ledgerSyncs.delete(filename);
  };
  try { fs.fsync(batch.fd, finish); }
  catch (error) { finish(error); }
}

function scheduleSync(filename: string, fd: number, file: LedgerIdentity, first: number, urgent: boolean): SyncBatch {
  const queue: LedgerSync = ledgerSyncs.get(filename) ?? {};
  ledgerSyncs.set(filename, queue);
  const previous = queue.pending?.file;
  if (previous && (previous.dev !== file.dev || previous.ino !== file.ino || previous.size > file.size)) {
    refusePending(queue, new Error("runtime event ledger changed before sync"));
  }
  const prior = queue.pending;
  if (prior) {
    fs.closeSync(fd);
    prior.file = file;
    prior.first = Math.min(first, prior.first);
  } else {
    const batch: SyncBatch = { ...Promise.withResolvers<void>(), fd, file, first, due: performance.now() + STREAM_SYNC_MS };
    queue.pending = batch;
    // The writer also observes this rejection through pendingSync.
    void batch.promise.catch(error => console.error("[runtime event ledger] sync failed", error));
    // A busy descriptor already has its successor queued. Its completion
    // starts that successor immediately, even after a slow successful sync.
    if (!queue.active && !urgent) batch.timer = setTimeout(() => startSync(filename, queue), STREAM_SYNC_MS);
  }
  const batch = queue.pending!;
  if (queue.active?.failed) refusePending(queue, new Error("runtime event ledger sync timed out"));
  // A continuous reduction can keep the timer from running.
  else if (urgent || performance.now() >= batch.due) startSync(filename, queue);
  return batch;
}

/** Release also joins recovery writes and hosts still finishing startup. */
export async function drainRuntimeEventSyncs(): Promise<void> {
  while (ledgerSyncs.size) {
    await Promise.all([...ledgerSyncs.values()].map(queue => (queue.pending ?? queue.active)!.promise));
  }
}

function requiresDiskSync(event: RuntimeEvent): boolean {
  return event.kind === "delta" ? event.codexSilence !== undefined : event.kind !== "limits";
}

/** Bytes per backwards step while looking for a record boundary. This bounds
    the read, never the record: the scan keeps stepping until it finds the
    newline, so a record larger than one step is found rather than missed. */
const EVENT_TAIL_STEP_BYTES = 64 * 1024;
/**
 * The largest final record this will reassemble to read its sequence. It exists
 * so a corrupt length cannot make the probe allocate the machine's memory, and
 * a record past it is reported as UNDETERMINED — the one thing a size limit
 * here must never do is answer "nothing pending" for a ledger it declined to
 * read. A single runtime event is kilobytes; the whole-ledger cache above caps
 * at 64 MiB, so nothing legitimate comes close.
 */
const EVENT_TAIL_MAX_RECORD_BYTES = 32 * 1024 * 1024;

/**
 * Byte offset of the last `\n` strictly before `end`, or -1 when there is none.
 *
 * Stepping backwards is what makes the probe independent of record size. The
 * fixed-window version of this (#747, round 3) read the last 64 KiB and gave up
 * when it held no complete line, so a well-formed ledger whose final record was
 * larger than the window answered "unknown" — and unknown is an input the
 * retirement predicate then has to refuse on, forever, for that ledger.
 */
function lastNewlineBefore(handle: number, end: number, buffer: Buffer): number {
  let position = end;
  while (position > 0) {
    const length = Math.min(buffer.byteLength, position);
    const start = position - length;
    const read = fs.readSync(handle, buffer, 0, length, start);
    if (read <= 0) return -1;
    const index = buffer.lastIndexOf(0x0a, read - 1);
    if (index >= 0) return start + index;
    position = start;
  }
  return -1;
}

/**
 * Last sequence a thread's ledger holds *on disk*, or a determined 0 when it
 * holds nothing.
 *
 * Undetermined is not zero: a caller deciding whether a host may be retired
 * (#747) must treat a ledger it could not read as "unknown", never as "nothing
 * pending". A final record without its terminating newline is a torn append, so
 * the durable tail is the last COMPLETE record before it — which is exactly
 * what {@link FileRuntimeEventStore.load} would replay.
 */
export function durableRuntimeEventTailSeq(
  threadId: string,
  directory: string = statePath("structured-host-events"),
): Determinable<number> {
  const filename = path.join(directory, `${encodeURIComponent(threadId)}.jsonl`);
  let handle: number;
  try {
    handle = fs.openSync(filename, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    /* A ledger that was never created holds nothing, and that is an answer. */
    return code === "ENOENT" ? determined(0) : undetermined(`the runtime event ledger could not be opened (${code ?? "unknown"})`);
  }
  try {
    const size = fs.fstatSync(handle).size;
    if (size === 0) return determined(0);
    const buffer = Buffer.allocUnsafe(Math.min(EVENT_TAIL_STEP_BYTES, size));
    const terminator = lastNewlineBefore(handle, size, buffer);
    /* No newline anywhere: the file holds one unterminated append and no
       complete record, so the durable tail really is nothing. */
    if (terminator < 0) return determined(0);
    const start = lastNewlineBefore(handle, terminator, buffer) + 1;
    const length = terminator - start;
    if (length === 0) return undetermined("the runtime event ledger ends with an empty record");
    if (length > EVENT_TAIL_MAX_RECORD_BYTES) {
      return undetermined(`the runtime event ledger's final record is ${length} bytes`);
    }
    const record = Buffer.allocUnsafe(length);
    const read = fs.readSync(handle, record, 0, length, start);
    if (read !== length) return undetermined("the runtime event ledger's final record could not be read whole");
    let parsed: unknown;
    try { parsed = JSON.parse(record.toString("utf8")); } catch { return undetermined("the runtime event ledger's final record is not JSON"); }
    const seq = (parsed as { seq?: unknown } | null)?.seq;
    return Number.isSafeInteger(seq) && (seq as number) > 0
      ? determined(seq as number)
      : undetermined("the runtime event ledger's final record carries no sequence");
  } catch (error) {
    return undetermined(`the runtime event ledger could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})`);
  } finally {
    fs.closeSync(handle);
  }
}

/** A transcript frame the Claude host recorded: the `uuid` is the one the CLI
    gives the same record in the transcript. */
export interface HostTurnFrame {
  uuid: string;
  type: "user" | "assistant";
  /** The turn the host had open when it recorded the frame, or null. */
  turnId: string | null;
  /** Native frame clock, retained when a large frame falls outside the tail. */
  timestamp?: string;
}

/**
 * What a host's own ledger says about its newest turn, for the restart cut
 * decision (docs/design/restart-cut-recognition.md).
 *
 * `turn` is the newest turn the host started and how the host closed it: a
 * `turn-ended` for it, or a `session-status` of `dead` or `unhosted`. The
 * frames are split at that boundary, the turn's start while it is open and
 * the closing event once it is closed, so a reader can tie the transcript to
 * the turn by identity. `identity` names the file as it was read.
 */
export type HostTurnRecord =
  | { state: "absent" }
  | { state: "unreadable"; reason: string }
  | {
    state: "read";
    identity: string;
    mtimeMs: number;
    /** Sequence/status evidence for current-writer liveness; older injected readings omit it. */
    lastSeq?: number;
    /** Newest activity other than status, limits or attention cleanup. */
    lastActivitySeq?: number;
    complete?: boolean;
    latestStatus?: { status: string; seq: number; activeFlags?: string[] } | null;
    turn: {
      turnId: string;
      closed: { by: "turn-ended" | "session-status"; status: "completed" | "interrupted" | "error" | null; seq?: number } | null;
    } | null;
    framesBefore: HostTurnFrame[];
    framesAfter: HostTurnFrame[];
  };

const HOST_TURN_RECORD_STEP_BYTES = 1024 * 1024;
/** Frames kept from before the boundary, newest first. The ledger records
    frames in the transcript's order, so the anchor is the newest of them the
    transcript tail holds; only frames that never reached the transcript stand
    between it and the boundary. */
const HOST_TURN_RECORD_FRAMES_BEFORE = 256;

function hostLedgerFilename(threadId: string, directory: string): string {
  return path.join(directory, `${encodeURIComponent(threadId)}.jsonl`);
}

function ledgerIdentityStamp(identity: LedgerIdentity): string {
  return `${identity.dev}:${identity.ino}:${identity.size}:${identity.mtimeMs}:${identity.ctimeMs}`;
}

/** The identity of a session's ledger file as it is now, without reading it. */
export function hostTurnRecordIdentity(
  threadId: string,
  directory: string = statePath("structured-host-events"),
): string {
  try {
    return ledgerIdentityStamp(ledgerIdentity(fs.statSync(hostLedgerFilename(threadId, directory))));
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unreadable";
  }
}

const CODEX_RETIREMENT_LEDGER_BYTES = 128 * 1024;

/** Corroborate a native terminal against the bounded, contiguous suffix of the
 * same host ledger cursor that published idle status and cleared its active ref. */
export async function readCodexRetirementTurnLedger(threadId: string, turnId: string, cursor: number,
  directory: string = statePath("structured-host-events")): Promise<{
  identity: string;
  mtimeMs: number;
  status: "completed" | "interrupted" | "error";
} | null> {
  const filename = hostLedgerFilename(threadId, directory);
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const stats = await handle.stat();
    if (!stats.isFile() || !Number.isSafeInteger(stats.size) || stats.size === 0) return null;
    const before = ledgerIdentity(stats);
    const bytes = Buffer.alloc(Math.min(before.size, CODEX_RETIREMENT_LEDGER_BYTES));
    const start = before.size - bytes.length;
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, start + offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    if (bytes.at(-1) !== 10) return null;
    const first = start === 0 ? 0 : bytes.indexOf(10) + 1;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let status: "completed" | "interrupted" | "error" | null = null;
    let idleCheckpoint = false;
    let newestStatus = true;
    let expected = cursor;
    let anchored = false;
    for (let end = bytes.length - 1; end >= first;) {
      const previous = end > 0 ? bytes.lastIndexOf(10, end - 1) : -1;
      const line = bytes.subarray(Math.max(first, previous + 1), end);
      end = previous;
      const event: unknown = JSON.parse(decoder.decode(line));
      if (!validEvent(event) || event.seq !== expected) return null;
      expected--;
      if (event.kind === "turn-started") {
        if (!status || !idleCheckpoint || event.turnId !== turnId) return null;
        anchored = true;
        break;
      }
      if (event.kind === "session-status") {
        // Codex can publish idle before turn completion, with the registry
        // cursor landing on turn-ended. The matching idle checkpoint may
        // therefore be on either side of the terminal in sequence order. An
        // active status older than the newest idle status belongs to the
        // settled turn; only the newest status can indicate current activity.
        if (newestStatus) {
          if (event.status !== "idle") return null;
          newestStatus = false;
          idleCheckpoint = true;
        } else if (status && (event.status === "active" || event.status === "idle")) {
          continue;
        } else {
          return null;
        }
        continue;
      }
      if (status) continue;
      if (event.kind === "turn-ended") {
        if (event.turnId !== turnId) return null;
        status = event.status;
      } else if (event.kind !== "limits" && event.kind !== "attention-resolved") return null;
    }
    // The idle checkpoint can precede or follow the terminal. A complete
    // ledger with no start is still ambiguous; only a truncated suffix with
    // the matching checkpoint can anchor it.
    if (!status || !idleCheckpoint || !(anchored || start > 0)) return null;
    const after = ledgerIdentity(await handle.stat());
    if (!sameLedgerIdentity(before, after) || !sameLedgerIdentity(after, ledgerIdentity(await stat(filename)))) return null;
    return { identity: ledgerIdentityStamp(before), mtimeMs: before.mtimeMs, status };
  } catch { return null; }
  finally { await handle?.close(); }
}

/** When a session's ledger file was last written, without reading it:
    `absent` when there is no file, `unknown` when it cannot be stat'ed. */
export function hostTurnRecordModifiedAt(
  threadId: string,
  directory: string = statePath("structured-host-events"),
): number | "absent" | "unknown" {
  try {
    return fs.statSync(hostLedgerFilename(threadId, directory)).mtimeMs;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : "unknown";
  }
}

/**
 * One stable read of a session's ledger: one descriptor, a stat before the
 * read and one after, and a stat of the path. A file that was appended to or
 * replaced under the read is `unreadable`, never an answer from its old
 * prefix, which is what {@link FileRuntimeEventStore.load} hands back. Every
 * record read is parsed and validated as that load validates it, newest first,
 * deltas included; a delta is then skipped by its kind. An unterminated final
 * line is a write the crash cut short.
 */
export function readHostTurnRecord(
  threadId: string,
  options: {
    directory?: string;
    /** False for an engine whose ledger holds no transcript frames (Codex):
        the read then stops at the newest turn's start. */
    frames?: boolean;
    /** Visit every validated event, newest first. Check the returned completeness and identity before using the observations. */
    visitNewestFirst?: (event: RuntimeEvent) => void;
    /** Runs between the read and the closing stats. */
    afterRead?: () => void;
  } = {},
): HostTurnRecord {
  const framesBefore = options.frames === false ? 0 : HOST_TURN_RECORD_FRAMES_BEFORE;
  const filename = hostLedgerFilename(threadId, options.directory ?? statePath("structured-host-events"));
  let handle: number;
  try {
    handle = fs.openSync(filename, "r");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" ? { state: "absent" } : { state: "unreadable", reason: `the host ledger could not be opened (${code ?? "unknown"})` };
  }
  try {
    const before = ledgerIdentity(fs.fstatSync(handle));
    type Boundary = { seq: number; kind: "turn-ended"; turnId: string; status: "completed" | "interrupted" | "error" }
      | { seq: number; kind: "session-status" };
    /* Newest first: what follows the newest turn's start, then the frames
       recorded before it. */
    const newer: Array<Boundary | { kind: "frame"; frame: HostTurnFrame }> = [];
    const olderFrames: HostTurnFrame[] = [];
    let started: string | null = null;
    let malformed: string | null = null;
    /* Every record read, skipped deltas included, carries the sequence one
       below the record after it. A gap or a repeat means a record is missing
       or doubled, and the missing one could be the turn's end. */
    let expectedSeq: number | null = null;
    let lastSeq = 0;
    let lastActivitySeq = 0;
    let latestStatus: { status: string; seq: number; activeFlags?: string[] } | null = null;
    let complete = true;
    const finished = () => !options.visitNewestFirst && started !== null && olderFrames.length >= framesBefore;
    const sequenced = (seq: unknown): boolean => {
      if (!Number.isSafeInteger(seq) || (seq as number) <= 0 || (expectedSeq !== null && seq !== expectedSeq)) {
        malformed = expectedSeq === null
          ? "the host ledger holds a record with no sequence"
          : `the host ledger's sequence breaks before ${expectedSeq + 1}`;
        return false;
      }
      if (lastSeq === 0) lastSeq = seq as number;
      expectedSeq = (seq as number) - 1;
      return true;
    };
    const visit = (line: string): void => {
      let event: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) event = parsed as Record<string, unknown>;
      } catch { /* reported below */ }
      if (!event) {
        malformed = "the host ledger holds a record that is not JSON";
        return;
      }
      if (!validEvent(event)) {
        malformed = "the host ledger holds an invalid event";
        return;
      }
      if (!sequenced(event.seq)) return;
      if (lastActivitySeq === 0 && event.kind !== "session-status" && event.kind !== "limits" && event.kind !== "attention-resolved") {
        lastActivitySeq = event.seq as number;
      }
      options.visitNewestFirst?.(event);
      if (event.kind === "delta") return;
      if (event.kind === "session-status" && latestStatus === null) {
        latestStatus = { status: event.status, seq: event.seq, ...(event.activeFlags && { activeFlags: event.activeFlags }) };
      }
      if (event.kind === "item") {
        if (options.visitNewestFirst && options.frames === false) return;
        const item = event.item as Record<string, unknown> | null;
        if (!item || typeof item !== "object" || typeof item.uuid !== "string") return;
        if (item.type !== "user" && item.type !== "assistant") return;
        const frame: HostTurnFrame = {
          uuid: item.uuid, type: item.type, turnId: typeof event.turnId === "string" ? event.turnId : null,
          ...(typeof item.timestamp === "string" ? { timestamp: item.timestamp } : {}),
        };
        if (started === null) newer.push({ kind: "frame", frame });
        else olderFrames.push(frame);
        return;
      }
      if (started !== null) return;
      if (event.kind === "turn-started") {
        if (typeof event.turnId !== "string" || !event.turnId) malformed = "the host ledger holds a turn start that names no turn";
        else started = event.turnId;
      } else if (event.kind === "turn-ended") {
        if (typeof event.turnId !== "string" || (event.status !== "completed" && event.status !== "interrupted" && event.status !== "error")) {
          malformed = "the host ledger holds a turn end it cannot name";
        } else newer.push({ kind: "turn-ended", turnId: event.turnId, status: event.status, seq: event.seq as number });
      } else if (event.kind === "session-status" && (event.status === "dead" || event.status === "unhosted")) {
        newer.push({ kind: "session-status", seq: event.seq as number });
      }
    };
    let position = before.size;
    let carry: Buffer = Buffer.alloc(0);
    let newest = true;
    while (position > 0 && malformed === null && !finished()) {
      const length = Math.min(HOST_TURN_RECORD_STEP_BYTES, position);
      const start = position - length;
      const chunk = Buffer.allocUnsafe(length);
      let offset = 0;
      while (offset < length) {
        const read = fs.readSync(handle, chunk, offset, length - offset, start + offset);
        if (read <= 0) return { state: "unreadable", reason: "the host ledger shrank under the read" };
        offset += read;
      }
      const data = carry.length > 0 ? Buffer.concat([chunk, carry]) : chunk;
      position = start;
      const firstNewline = start === 0 ? -1 : data.indexOf(0x0a);
      if (start > 0 && firstNewline < 0) {
        carry = data;
        continue;
      }
      const lines = data.subarray(firstNewline + 1).toString("utf8").split("\n");
      carry = start === 0 ? Buffer.alloc(0) : data.subarray(0, firstNewline + 1);
      /* The text after the last newline of the file is a torn append. */
      const torn = lines.pop();
      if (newest && torn) complete = false;
      if (!newest && torn) malformed = "the host ledger could not be split into records";
      newest = false;
      for (let index = lines.length - 1; index >= 0 && malformed === null; index -= 1) {
        if (!lines[index]) malformed = "the host ledger holds an empty record";
        else visit(lines[index]!);
        if (finished()) break;
      }
    }
    options.afterRead?.();
    const after = ledgerIdentity(fs.fstatSync(handle));
    let onPath: LedgerIdentity;
    try {
      onPath = ledgerIdentity(fs.statSync(filename));
    } catch {
      return { state: "unreadable", reason: "the host ledger was replaced under the read" };
    }
    if (!sameLedgerIdentity(before, after) || !sameLedgerIdentity(after, onPath)) {
      return { state: "unreadable", reason: "the host ledger moved under the read" };
    }
    if (malformed !== null) return { state: "unreadable", reason: malformed };
    if (options.visitNewestFirst && lastSeq > 0 && expectedSeq !== 0) complete = false;
    const identity = ledgerIdentityStamp(before);
    newer.reverse();
    olderFrames.reverse();
    const framesOf = (items: typeof newer) => items.flatMap((item) => item.kind === "frame" ? [item.frame] : []);
    if (started === null) {
      return { state: "read", identity, mtimeMs: before.mtimeMs, lastSeq, lastActivitySeq, latestStatus, complete, turn: null, framesBefore: framesOf(newer), framesAfter: [] };
    }
    const turnId: string = started;
    const closedAt = newer.findIndex((item) =>
      item.kind === "session-status" || (item.kind === "turn-ended" && item.turnId === turnId));
    const closing = closedAt < 0 ? null : newer[closedAt] as Boundary;
    return {
      state: "read",
      identity,
      mtimeMs: before.mtimeMs,
      lastSeq, lastActivitySeq, latestStatus, complete,
      turn: {
        turnId,
        closed: closing ? { by: closing.kind, status: closing.kind === "turn-ended" ? closing.status : null, seq: closing.seq } : null,
      },
      framesBefore: closedAt < 0 ? olderFrames : [...olderFrames, ...framesOf(newer.slice(0, closedAt))],
      framesAfter: closedAt < 0 ? framesOf(newer) : framesOf(newer.slice(closedAt + 1)),
    };
  } catch (error) {
    return { state: "unreadable", reason: `the host ledger could not be read (${(error as NodeJS.ErrnoException).code ?? "unknown"})` };
  } finally {
    fs.closeSync(handle);
  }
}

/** Both readers use the same event validator, sequence check and torn-tail rule. */
function parseLedgerEvent(line: string, partial: boolean, previous?: number): RuntimeEvent | null {
  if (!line) throw new Error("runtime event ledger contains an empty record");
  let parsed: unknown;
  try { parsed = JSON.parse(line); } catch {
    if (partial) return null;
    throw new Error("runtime event ledger contains malformed JSON");
  }
  if (!validEvent(parsed)) {
    if (partial) return null;
    throw new Error("runtime event ledger contains an invalid event");
  }
  if (previous !== undefined && parsed.seq !== previous + 1) {
    throw new Error(`runtime event ledger sequence gap after ${previous}`);
  }
  return parsed;
}

export interface RuntimeEventPosition {
  source: string;
  offset: number;
  edge: string;
  seq?: number;
  /** Bounded bytes from a small record whose line has not ended. */
  pending?: string;
  /** Bytes already skipped from an oversized record, with offset at its line start. */
  skip?: number;
}

export function normalizeRuntimeEventPosition(value: unknown): RuntimeEventPosition | undefined {
  const position = value as RuntimeEventPosition | null;
  if (!position || typeof position.source !== "string" || !/^\d+:\d+:\d+$/.test(position.source)
    || !Number.isSafeInteger(position.offset) || position.offset < 0
    || typeof position.edge !== "string" || !/^[a-f0-9]{64}$/.test(position.edge)
    || (position.seq !== undefined && (!Number.isSafeInteger(position.seq) || position.seq < 1))
    || (position.pending !== undefined && (typeof position.pending !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(position.pending)))
    || (position.skip !== undefined && (!Number.isSafeInteger(position.skip) || position.skip < 1))
    || position.skip !== undefined && position.pending !== undefined) return;
  // Older cursors retained every byte of a long partial record. Convert them
  // to a count so restored rows stop carrying that payload on their next tick.
  const legacyPending = position.pending ? Math.floor(position.pending.length * 3 / 4) - (position.pending.endsWith("==") ? 2 : position.pending.endsWith("=") ? 1 : 0) : 0;
  return { source: position.source, offset: position.offset, edge: position.edge,
    ...(position.seq === undefined ? {} : { seq: position.seq }),
    ...(position.skip !== undefined ? { skip: position.skip } : legacyPending > 0 ? { skip: legacyPending } : {}) };
}

const EVENT_PAGE_BYTES = 4 * 1024 * 1024;
// Keep writer-valid medium records inside the bounded page parse budget.
const EVENT_RECORD_BYTES = 512 * 1024;
const eventPageSource = (stats: fs.Stats) => `${stats.dev}:${stats.ino}:${Math.trunc(stats.birthtimeMs)}`;

async function readEventBytes(handle: Awaited<ReturnType<typeof open>>, start: number, length: number): Promise<Buffer> {
  const bytes = Buffer.allocUnsafe(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await handle.read(bytes, filled, length - filled, start + filled);
    if (bytesRead === 0) throw new Error("runtime event ledger shrank during page read");
    filled += bytesRead;
  }
  return bytes;
}

async function eventPositionEdge(handle: Awaited<ReturnType<typeof open>>, offset: number, allowStableEof = false): Promise<string | undefined> {
  const start = Math.max(0, offset - 256);
  const bytes = await readEventBytes(handle, start, offset - start);
  if (bytes.length === 0 || bytes.at(-1) === 10 || allowStableEof && offset === (await handle.stat()).size)
    return createHash("sha256").update(bytes).digest("hex");
}

async function verifyEventPageSource(handle: Awaited<ReturnType<typeof open>>, filename: string, before: fs.Stats): Promise<number> {
  const after = await handle.stat();
  const onPath = await stat(filename);
  const identity = ledgerIdentity(before);
  if (eventPageSource(onPath) !== eventPageSource(before) || after.size < before.size || onPath.size < before.size
    || (after.size === before.size && !sameLedgerIdentity(identity, ledgerIdentity(after)))
    || (onPath.size === before.size && !sameLedgerIdentity(identity, ledgerIdentity(onPath)))) {
    throw new Error("runtime event ledger changed during page read");
  }
  return onPath.size;
}

/** Capture a complete prefix before an input is admitted. Its response cannot
 * precede the boundary. A missing or torn ledger leaves the caller a cold scan. */
export async function captureRuntimeEventPosition(threadId: string, directory = statePath("structured-host-events")): Promise<RuntimeEventPosition | undefined> {
  const filename = hostLedgerFilename(threadId, directory);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
    const before = await handle.stat();
    if (!before.isFile() || !Number.isSafeInteger(before.size)) return;
    const edge = await eventPositionEdge(handle, before.size);
    if (!edge) return;
    await verifyEventPageSource(handle, filename, before);
    return { source: eventPageSource(before), offset: before.size, edge };
  } catch { return undefined; }
  finally { await handle?.close(); }
}

/** Read one bounded page from the append-only host ledger. Records larger
 * than the parse budget are skipped using a byte count across pages, so a
 * large delta never becomes a persisted cursor payload. */
export async function readRuntimeEventPage(threadId: string, position: RuntimeEventPosition | undefined,
  visit: (event: RuntimeEvent) => boolean | void, signal?: AbortSignal, directory = statePath("structured-host-events"),
): Promise<{ position: RuntimeEventPosition; state: "current" | "more" | "incomplete" } | null> {
  const filename = hostLedgerFilename(threadId, directory);
  const handle = await open(filename, fs.constants.O_RDONLY | fs.constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || !Number.isSafeInteger(before.size)) throw new Error("invalid runtime event ledger");
    const source = eventPageSource(before);
    const start = position?.offset ?? 0;
    const pending = position?.pending ? Buffer.from(position.pending, "base64") : Buffer.alloc(0);
    let skip = position?.skip ?? 0;
    if (position && (position.source !== source || start > before.size || start + skip + pending.length > before.size
      || (await eventPositionEdge(handle, start, start === before.size)) !== position.edge)) return null;
    signal?.throwIfAborted();
    const readStart = start + skip + pending.length;
    const added = await readEventBytes(handle, readStart, Math.min(EVENT_PAGE_BYTES, before.size - readStart));
    const bytes = pending.length ? Buffer.concat([pending, added]) : added;
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let consumed = 0;
    let stopped = false;
    let seq = position?.seq;
    let yieldedAt = performance.now();
    let skipOffset = start;
    if (skip) {
      const newline = added.indexOf(10);
      seq = undefined;
      if (newline < 0) skip += added.length;
      else { consumed = newline + 1; skip = 0; skipOffset = start + (position?.skip ?? 0) + consumed; }
    }
    for (let end = bytes.indexOf(10, consumed); !skip && end >= 0; end = bytes.indexOf(10, consumed)) {
      if (end - consumed > EVENT_RECORD_BYTES) { consumed = end + 1; seq = undefined; continue; }
      const event = parseLedgerEvent(decoder.decode(bytes.subarray(consumed, end)), false, seq)!;
      consumed = end + 1;
      seq = event.seq;
      if (visit(event)) { stopped = true; break; }
      if (performance.now() - yieldedAt >= 4) {
        await yieldToLoop(undefined, { signal });
        yieldedAt = performance.now();
      }
    }
    // A complete JSON value at stable EOF is accepted by load/scan as a
    // writer-valid terminal record even when the delimiter was lost. Malformed
    // or partial final bytes remain pending and do not advance the cursor.
    if (!stopped && !skip && consumed < bytes.length && readStart + added.length === before.size && bytes.at(-1) !== 10
      && bytes.length - consumed <= EVENT_RECORD_BYTES) {
      const final = parseLedgerEvent(decoder.decode(bytes.subarray(consumed)), true, seq);
      if (final) {
        seq = final.seq;
        consumed = bytes.length;
        stopped = visit(final) === true;
      }
    }
    signal?.throwIfAborted();
    const trailing = !stopped && !skip && consumed < bytes.length ? bytes.subarray(consumed) : Buffer.alloc(0);
    const incompleteLine = trailing.length > 0 && trailing.indexOf(10) < 0;
    const carry = incompleteLine && (readStart + added.length < before.size || trailing.length > EVENT_RECORD_BYTES)
      ? trailing : Buffer.alloc(0);
    if (carry.length > EVENT_RECORD_BYTES) {
      skip = carry.length;
      skipOffset = start + (position?.skip ?? 0) + consumed;
      seq = undefined;
    }
    const pendingBytes = carry.length > EVENT_RECORD_BYTES ? Buffer.alloc(0) : carry;
    const offset = skip ? skipOffset : start + (position?.skip ?? 0) + consumed;
    const edge = offset === start && position ? position.edge : await eventPositionEdge(handle, offset, offset === before.size);
    if (!edge) throw new Error("runtime event page ended off its line boundary");
    const size = await verifyEventPageSource(handle, filename, before);
    return { position: { source, offset, edge, ...(seq === undefined ? {} : { seq }),
      ...(skip ? { skip } : {}), ...(pendingBytes.length ? { pending: pendingBytes.toString("base64") } : {}) },
      state: incompleteLine && !pendingBytes.length && !skip ? "incomplete"
        : offset + skip + pendingBytes.length === size ? (incompleteLine ? "incomplete" : "current")
        : offset + skip + pendingBytes.length < size ? "more" : size > before.size ? "more" : "incomplete" };
  } finally { await handle.close(); }
}

/** What `loadPinned` fixed: the ledger's bytes, then only this store's own appends. */
type LedgerPin = {
  /** Sequence of the last pinned record; zero when the ledger held none. */
  tailSeq: number;
  /** Sequence of the last pinned or appended record. */
  lastSeq: number;
  prefixBytes: number;
  prefixDigest: string;
  /** Digest of the first and last bytes of the prefix: what an append reads back between full proofs. */
  prefixProbe: string;
  appendedBytes: number;
  /** Running digest of the lines appended since the pin; never finalized, only copied. */
  appended: Hash;
};

/** The durable tail this store owns for a ledger, under the file identity it was recorded at. */
type LedgerTail = {
  sync?: SyncBatch;
  lastSeq: number;
  bytes: number;
  identity: LedgerIdentity;
  /**
   * The identity was taken so soon after the file was last modified that a
   * same-size rewrite could share its timestamps, so it does not prove the
   * bytes before it unchanged. Only meaningful while the ledger is pinned.
   */
  racy?: boolean;
  /**
   * This store's own pinned append recorded the identity, starting from a prefix
   * that was proven. A later append then reads back the prefix's probe and the
   * size instead of digesting the whole prefix again; the digest is taken when
   * the pin is settled, and by any append that finds the identity changed.
   */
  own?: boolean;
};

/** A file modified this recently may share its timestamps with a later rewrite. */
const PINNED_RACY_MS = 100;
const DIGEST_CHUNK_BYTES = 1024 * 1024;
const PROBE_BYTES = 64 * 1024;
/* The pin detects a ledger another writer rewrote or extended, not a forged one: it hashes
   the whole prefix at the pin and again at the settle, and a startup reads a ledger that can
   hold hundreds of megabytes on the shared event loop. SHA-1 does that in a third of
   the time SHA-256 takes here, and collision resistance protects nothing in this proof. */
const pinHash = () => createHash("sha1");

/** The ranges an append reads back from a prefix: its first and its last bytes. */
function probeRanges(length: number): Array<[number, number]> {
  if (length <= 0) return [];
  const probe = Math.min(PROBE_BYTES, length);
  return length <= 2 * probe ? [[0, length]] : [[0, probe], [length - probe, probe]];
}

function probeOfBytes(bytes: Buffer): string {
  return probeRanges(bytes.length).map(([start, length]) => pinHash().update(bytes.subarray(start, start + length)).digest("hex")).join(":");
}

function probeOfFile(fd: number, length: number): string | null {
  const digests: string[] = [];
  for (const [start, size] of probeRanges(length)) {
    const digest = digestRange(fd, start, size);
    if (digest === null) return null;
    digests.push(digest);
  }
  return digests.join(":");
}

/** Digest of `length` bytes from `start`, or null when the file ends sooner. */
function digestRange(fd: number, start: number, length: number): string | null {
  const hash = pinHash();
  const chunk = Buffer.allocUnsafe(Math.max(1, Math.min(length, DIGEST_CHUNK_BYTES)));
  for (let done = 0; done < length;) {
    const read = fs.readSync(fd, chunk, 0, Math.min(chunk.length, length - done), start + done);
    if (read === 0) return null;
    hash.update(chunk.subarray(0, read));
    done += read;
  }
  return hash.digest("hex");
}

const pinnedRecordsLost = (pin: LedgerPin) => new Error(`runtime event ledger lost the records pinned through sequence ${pin.tailSeq}`);
const pinnedForeignRecords = () => new Error("runtime event ledger holds records this host did not append since it was pinned");

/** The records of a ledger file's text; a torn final record ends them. */
function parseLedgerContents(contents: string): RuntimeEvent[] {
  const events: RuntimeEvent[] = [];
  const lines = contents.split("\n");
  const hasTerminatingNewline = contents.endsWith("\n");
  for (const [index, line] of lines.entries()) {
    if (!line && index === lines.length - 1 && hasTerminatingNewline) continue;
    if (!line) throw new Error("runtime event ledger contains an empty record");
    const parsed = parseLedgerEvent(line, index === lines.length - 1 && !hasTerminatingNewline, events.at(-1)?.seq);
    if (!parsed) break;
    events.push(parsed);
  }
  return events;
}

export class FileRuntimeEventStore implements RuntimeEventStore {
  /* The structured host claim makes this store the single writer of its
     ledger, so the durable tail (last sequence and byte length) is owned in
     memory. Production #367: deriving the tail by replaying the whole file on
     every append made each streamed delta O(ledger) on the shared event loop,
     starving snapshot and concurrent admission for the length of a turn. */
  private readonly timingGaps = new Set<string>();
  private timingOverflow = false;
  private readonly tails = new Map<string, LedgerTail>();
  /** Ledgers fixed by `loadPinned`, until `unpin`. */
  private readonly pins = new Map<string, LedgerPin>();

  constructor(private readonly directory = statePath("structured-host-events")) {}

  ledgerPath(threadId: string): string {
    return this.filename(threadId);
  }

  invalidate(threadId: string): void {
    this.tails.delete(threadId);
    forgetLedger(this.filename(threadId));
  }

  /* Reads the file once, as bytes: the digest that fixes them is taken from the
     same buffer the records are parsed from, so no second pass over a long
     history is needed to prove it unchanged. The parsed records are returned and
     never cached. The append tail is kept under the file's stat identity, unless
     the file was modified so recently that a rewrite could share its timestamps. */
  loadPinned(threadId: string): RuntimeEvent[] {
    this.pins.delete(threadId);
    this.tails.delete(threadId);
    const filename = this.filename(threadId);
    forgetLedger(filename);
    const emptyPin = (): LedgerPin => ({ tailSeq: 0, lastSeq: 0, prefixBytes: 0, prefixDigest: pinHash().digest("hex"),
      prefixProbe: "", appendedBytes: 0, appended: pinHash() });
    for (let attempt = 0; attempt < 3; attempt++) {
      let identity: LedgerIdentity;
      let bytes: Buffer;
      let observedAt: number;
      try {
        const before = ledgerIdentity(fs.statSync(filename));
        bytes = fs.readFileSync(filename);
        identity = ledgerIdentity(fs.statSync(filename));
        observedAt = Date.now();
        // A writer touched the file while it was read: read it again.
        if (!sameLedgerIdentity(before, identity)) continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        this.pins.set(threadId, emptyPin());
        return [];
      }
      const events = parseLedgerContents(bytes.toString("utf8"));
      const tailSeq = events.at(-1)?.seq ?? 0;
      this.pins.set(threadId, { ...emptyPin(), tailSeq, lastSeq: tailSeq, prefixBytes: bytes.length,
        prefixDigest: pinHash().update(bytes).digest("hex"), prefixProbe: probeOfBytes(bytes) });
      const terminated = bytes.length > 0 && bytes[bytes.length - 1] === 0x0a;
      // An unterminated final record is repaired by the first append's replay.
      if (terminated && observedAt - identity.mtimeMs >= PINNED_RACY_MS) {
        this.tails.set(threadId, { lastSeq: tailSeq, bytes: bytes.length, identity, racy: false });
      }
      return events;
    }
    throw new Error("runtime event ledger kept changing while it was pinned");
  }

  verifyPinned(threadId: string): void {
    const pin = this.pins.get(threadId);
    if (!pin) return;
    const expected = pin.prefixBytes + pin.appendedBytes;
    let fd: number;
    try { fd = fs.openSync(this.filename(threadId), "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && expected === 0) return;
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw pinnedRecordsLost(pin);
      throw error;
    }
    try {
      const stats = fs.fstatSync(fd);
      if (stats.size < expected) throw pinnedRecordsLost(pin);
      if (stats.size > expected) throw pinnedForeignRecords();
      // What this store appended is small and always read back.
      if (pin.appendedBytes > 0 && digestRange(fd, pin.prefixBytes, pin.appendedBytes) !== pin.appended.copy().digest("hex")) {
        throw pinnedForeignRecords();
      }
      // The pinned bytes are proven by an unchanged stat identity that was taken
      // long enough after the file's last change to tell a rewrite apart, and
      // otherwise by their digest. An identity recorded right after an append
      // proves nothing about a rewrite in the same clock tick.
      const tail = this.tails.get(threadId);
      const identity = ledgerIdentity(stats);
      const unchanged = tail !== undefined && !tail.racy && tail.bytes === expected && sameLedgerIdentity(tail.identity, identity);
      if (!unchanged) {
        if (digestRange(fd, 0, pin.prefixBytes) !== pin.prefixDigest) throw pinnedRecordsLost(pin);
        // The proven tail stays for the notifications that follow, trusted once
        // the file has been quiet for longer than a timestamp can collide.
        if (tail && tail.bytes === expected && sameLedgerIdentity(tail.identity, identity)) tail.racy = Date.now() - identity.mtimeMs < PINNED_RACY_MS;
      }
    } finally {
      fs.closeSync(fd);
    }
  }

  unpin(threadId: string): void {
    this.pins.delete(threadId);
  }

  load(threadId: string): RuntimeEvent[] {
    const filename = this.filename(threadId);
    let before: fs.Stats;
    try { before = fs.statSync(filename); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        forgetLedger(filename);
        return [];
      }
      throw error;
    }
    const identity = ledgerIdentity(before);
    const cached = cachedLedger(filename, identity);
    if (cached) return cached;
    let contents: string;
    try { contents = fs.readFileSync(filename, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const events = parseLedgerContents(contents);
    try {
      const after = ledgerIdentity(fs.statSync(filename));
      if (sameLedgerIdentity(identity, after)) rememberLedger(filename, after, events);
    } catch { /* a concurrent replacement stays uncached */ }
    return events;
  }

  /** Read a fixed prefix from one descriptor. Memory is the retained window,
   * one record and a 64 KiB read buffer, independent of journal length. No
   * ledger cache or append-tail state is populated by this read-only path. */
  async scan(threadId: string, visit: (event: RuntimeEvent) => void): Promise<number> {
    return this.scanAfter(threadId, 0, event => { visit(event); });
  }

  /** Replay with backpressure. A terminal status often follows the last
   * journalled event. When the suffix contains the acknowledged boundary,
   * avoid parsing a long conversation just to skip that status. */
  async scanAfter(threadId: string, afterSeq: number, visit: (event: RuntimeEvent) => void | Promise<void>): Promise<number> {
    const filename = this.filename(threadId);
    let handle;
    try { handle = await open(filename, "r"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
      throw error;
    }
    const signal = AbortSignal.timeout(60_000);
    let stream: fs.ReadStream | undefined;
    try {
      const before = await handle.stat();
      if (!before.size) throw new Error("runtime event ledger contains an empty record");
      let offset = 0;
      const probe = 16 * 1024;
      if (afterSeq > 0 && before.size > probe) {
        const tail = await readEventBytes(handle, before.size - probe, probe);
        const start = tail.indexOf(10) + 1;
        const end = tail.indexOf(10, start);
        if (start && end >= 0 && parseLedgerEvent(tail.toString("utf8", start, end), false)!.seq <= afterSeq) {
          offset = before.size - probe + start;
        }
      }
      // Bun can emit an unhandled stream error during construction when the
      // signal already expired while stat was awaited.
      signal.throwIfAborted();
      stream = handle.createReadStream({ encoding: "utf8", highWaterMark: 64 * 1024,
        start: offset, end: before.size - 1, autoClose: false, signal });
      let pending = "";
      let previous: number | undefined;
      let yieldedAt = performance.now();
      const take = (line: string, partial = false) => {
        const event = parseLedgerEvent(line, partial, previous);
        if (event) {
          previous = event.seq;
          if (event.seq > afterSeq) return visit(event);
        }
      };
      for await (const chunk of stream) {
        pending += chunk;
        let start = 0;
        let newline: number;
        while ((newline = pending.indexOf("\n", start)) >= 0) {
          const writing = take(pending.slice(start, newline));
          if (writing) await writing;
          start = newline + 1;
          if (performance.now() - yieldedAt >= 4) {
            await yieldToLoop(undefined, { signal });
            yieldedAt = performance.now();
          }
        }
        pending = pending.slice(start);
      }
      if (pending) await take(pending, true);
      // Concurrent appends belong to the live window. Replacements, truncation
      // or edits of the prefix cannot publish a partially restored window.
      const after = await handle.stat();
      const onPath = await stat(filename);
      if (before.dev !== onPath.dev || before.ino !== onPath.ino || after.size < before.size
        || onPath.size < before.size || after.size === before.size && !sameLedgerIdentity(ledgerIdentity(before), ledgerIdentity(after))) {
        throw new Error("runtime event ledger changed during window refill");
      }
      return previous ?? 0;
    } catch (error) {
      if (signal.aborted) throw new Error("runtime event window refill exceeded its read deadline", { cause: error });
      throw error;
    } finally {
      stream?.destroy();
      await handle.close();
    }
  }

  async syncExisting(threadId: string): Promise<void> {
    const waiting = this.tails.get(threadId)?.sync;
    if (waiting && !waiting.complete) return waiting.promise;
    const filename = this.filename(threadId);
    const fd = fs.openSync(filename, "r+");
    try {
      return scheduleSync(filename, fd, ledgerIdentity(fs.fstatSync(fd)), 0, true).promise;
    } catch (error) {
      fs.closeSync(fd);
      throw error;
    }
  }

  pendingSync(threadId: string, seq = Infinity): Promise<void> | undefined {
    const queue = ledgerSyncs.get(this.filename(threadId));
    const own = this.tails.get(threadId)?.sync;
    if (own?.failed && seq >= own.first) return own.promise;
    const batch = queue?.pending && seq >= queue.pending.first ? queue.pending : queue?.active ?? own;
    return batch && !batch.complete && seq >= batch.first ? batch.promise : undefined;
  }

  /** A recovery writer can reuse a validated scan under the session operation lock. */
  append(threadId: string, event: RuntimeEvent, verifiedTail?: { identity: string; lastSeq: number }): void {
    this.appendRecords(threadId, [event], verifiedTail);
  }

  appendPinnedBatch(threadId: string, events: readonly RuntimeEvent[]): void {
    if (!this.pins.has(threadId)) throw new Error("runtime event ledger is no longer pinned");
    if (events.length) this.appendRecords(threadId, events);
  }

  private appendRecords(threadId: string, events: readonly RuntimeEvent[], verifiedTail?: { identity: string; lastSeq: number }): void {
    for (const event of events) if (!validEvent(event)) throw new Error("runtime event ledger append event is invalid");
    const pin = this.pins.get(threadId);
    const filename = this.filename(threadId);
    // A ledger pinned with records, or one a recovery writer scanned, must still exist at open time.
    const required = verifiedTail !== undefined || pin && pin.prefixBytes + pin.appendedBytes > 0;
    if (!required) fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    let fd: number;
    try { fd = fs.openSync(filename, required ? fs.constants.O_RDWR | fs.constants.O_APPEND : "a+", 0o600); }
    catch (error) {
      if (pin && required && (error as NodeJS.ErrnoException).code === "ENOENT") throw pinnedRecordsLost(pin);
      throw error;
    }
    let handedOff = false;
    try {
      const beforeStat = fs.fstatSync(fd);
      let beforeIdentity = ledgerIdentity(beforeStat);
      let tail = this.tails.get(threadId);
      if (verifiedTail) {
        if (ledgerIdentityStamp(beforeIdentity) !== verifiedTail.identity) throw new Error("runtime event ledger changed before recovery append");
        const trailingByte = Buffer.alloc(1);
        if (!beforeStat.size || fs.readSync(fd, trailingByte, 0, 1, beforeStat.size - 1) !== 1 || trailingByte[0] !== 0x0a) {
          throw new Error("runtime event ledger has a partial recovery tail");
        }
        tail = { lastSeq: verifiedTail.lastSeq, bytes: beforeStat.size, identity: beforeIdentity };
      }
      if (!tail || !sameLedgerIdentity(tail.identity, beforeIdentity) || pin && tail.racy && !this.ownTailHolds(fd, pin, tail, beforeStat)) {
        tail = pin ? this.reconcilePinnedTail(threadId, filename, fd, pin) : this.reconcileTail(threadId, filename, fd);
        beforeIdentity = tail.identity;
      }
      let lastSeq = tail.lastSeq;
      let lines = "";
      for (const event of events) {
        if (lastSeq > 0 && event.seq !== lastSeq + 1) throw new Error(`runtime event ledger sequence gap after ${lastSeq}`);
        lines += `${JSON.stringify(event)}\n`;
        lastSeq = event.seq;
      }
      if ((beforeStat.mode & 0o777) !== 0o600) fs.fchmodSync(fd, 0o600);
      const written = fs.writeSync(fd, lines);
      if (written !== Buffer.byteLength(lines)) throw new Error("runtime event ledger short write");
      const current = fs.fstatSync(fd);
      const nextIdentity = ledgerIdentity(current);
      const sync = scheduleSync(filename, fd, nextIdentity, events[0]!.seq, events.some(requiresDiskSync));
      handedOff = true;
      if (pin) { pin.appended.update(lines); pin.appendedBytes += written; pin.lastSeq = lastSeq; }
      for (const event of events) {
        if (!(event.kind === "turn-started" || event.kind === "turn-ended" || event.kind === "item") || !event.accountingAt) continue;
        try { recordNativeTiming(this.directory, threadId, event, this.timingOverflow || this.timingGaps.has(threadId), `${beforeStat.dev}:${beforeStat.ino}`); this.timingGaps.delete(threadId); }
        catch {
          if (this.timingGaps.size < 128) this.timingGaps.add(threadId); else this.timingOverflow = true;
          console.warn("[accounting] native timing observation unavailable");
        }
      }
      // The write itself cannot certify the prefix against a concurrent rewrite.
      const nextTail: LedgerTail = { sync, lastSeq, bytes: current.size, identity: nextIdentity, racy: !!pin, own: !!pin };
      this.tails.set(threadId, nextTail);
      const cached = ledgerCache().get(filename);
      if (cached && sameLedgerIdentity(cached.identity, beforeIdentity) && (cached.events.at(-1)?.seq ?? 0) === tail.lastSeq) {
        /* The cache owns its array and hands out copies, so an append extends
           it in place. Copying it twice per append made every streamed delta
           of a cached ledger cost O(ledger). */
        for (const event of events) cached.events.push(event);
        rememberLedger(filename, nextIdentity, cached.events, true);
      } else {
        forgetLedger(filename);
      }
    } finally {
      if (!handedOff) fs.closeSync(fd);
    }
  }

  /* First touch of a ledger, or any on-disk divergence from the owned tail
     (a torn crash tail, external replacement or truncation), replays the file
     once to re-establish the durable tail and repair an unterminated final record. */
  private reconcileTail(threadId: string, filename: string, fd: number): { lastSeq: number; bytes: number; identity: LedgerIdentity } {
    const initialStat = fs.fstatSync(fd);
    if (initialStat.size === 0) {
      const empty = { lastSeq: 0, bytes: 0, identity: ledgerIdentity(initialStat) };
      this.tails.set(threadId, empty);
      return empty;
    }
    const events = this.load(threadId);
    const size = fs.fstatSync(fd).size;
    const trailingByte = Buffer.allocUnsafe(1);
    const terminated = size > 0 && fs.readSync(fd, trailingByte, 0, 1, size - 1) === 1 && trailingByte[0] === 0x0a;
    if (!terminated) {
      const contents = fs.readFileSync(filename, "utf8");
      const boundary = contents.lastIndexOf("\n") + 1;
      const tailRecord = contents.slice(boundary);
      let parsed: unknown;
      try { parsed = JSON.parse(tailRecord); } catch { parsed = null; }
      if (validEvent(parsed)) fs.writeSync(fd, "\n");
      else fs.ftruncateSync(fd, Buffer.byteLength(contents.slice(0, boundary)));
    }
    const current = fs.fstatSync(fd);
    const identity = ledgerIdentity(current);
    const tail = { lastSeq: events.at(-1)?.seq ?? 0, bytes: current.size, identity };
    this.tails.set(threadId, tail);
    rememberLedger(filename, identity, events);
    return tail;
  }

  /* A pinned ledger whose file no longer matches the tail this store owns is
     proven from bytes before anything is written to it: the pinned prefix must
     hash to what was read, this store's own lines must still follow it, and
     nothing else may. A shortened, replaced or foreign-extended file is refused
     whatever its last sequence says. Only a torn final record of the pinned
     bytes is repaired, and the repaired file becomes the pinned prefix. */
  private reconcilePinnedTail(threadId: string, filename: string, fd: number, pin: LedgerPin): LedgerTail {
    const stats = fs.fstatSync(fd);
    const expected = pin.prefixBytes + pin.appendedBytes;
    if (stats.size < expected || digestRange(fd, 0, pin.prefixBytes) !== pin.prefixDigest) throw pinnedRecordsLost(pin);
    if (stats.size > expected
      || pin.appendedBytes > 0 && digestRange(fd, pin.prefixBytes, pin.appendedBytes) !== pin.appended.copy().digest("hex")) {
      throw pinnedForeignRecords();
    }
    const last = Buffer.allocUnsafe(1);
    const terminated = stats.size === 0 || fs.readSync(fd, last, 0, 1, stats.size - 1) === 1 && last[0] === 0x0a;
    if (!terminated) {
      const repaired = this.reconcileTail(threadId, filename, fd);
      forgetLedger(filename);
      const size = fs.fstatSync(fd).size;
      pin.prefixBytes = size;
      pin.prefixDigest = digestRange(fd, 0, size) ?? pin.prefixDigest;
      pin.prefixProbe = probeOfFile(fd, size) ?? pin.prefixProbe;
      pin.lastSeq = repaired.lastSeq;
      return repaired;
    }
    const tail: LedgerTail = { lastSeq: pin.lastSeq, bytes: stats.size, identity: ledgerIdentity(stats), racy: Date.now() - stats.mtimeMs < PINNED_RACY_MS };
    this.tails.set(threadId, tail);
    return tail;
  }

  /* An append that follows this store's own append finds the identity it left, but
     a rewrite within the same clock tick shares it. The size must still match and
     the first and last bytes of the prefix must still read back as pinned; the
     digest of everything between waits for the settle proof, so a startup that
     writes many times digests a long ledger twice, not once per write. */
  private ownTailHolds(fd: number, pin: LedgerPin, tail: LedgerTail, stats: fs.Stats): boolean {
    return tail.own === true && stats.size === pin.prefixBytes + pin.appendedBytes && probeOfFile(fd, pin.prefixBytes) === pin.prefixProbe;
  }

  private filename(threadId: string): string {
    return path.join(this.directory, `${encodeURIComponent(threadId)}.jsonl`);
  }
}
