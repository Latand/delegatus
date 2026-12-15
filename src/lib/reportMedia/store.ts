import { exportedDigest } from "@/lib/artifact/materialReceipts";
import { materialCapture } from "@/lib/artifact/materialGit";
import crypto from "node:crypto";
import { statePath } from "@/lib/configDir";
import { constants, renameSync, realpathSync, type promises as fsp } from "node:fs";
import fs from "node:fs/promises";
import { observePictures, REPORT_MEDIA_PER_RECORD, reportMediaTempRoots } from "./intake";
export { observePictures, REPORT_MEDIA_PER_RECORD, reportMediaTempRoots } from "./intake";
import path from "node:path";

import { admittedAs, hiddenPathAllowed, inFencedStore, lexicalAllowedRoots, openAdmitted, realAllowedRoots, realpathAdmitted, resolveLocal, underRoot, type AllowedRoots } from "@/lib/artifact/localFile";
import { isEvidenceImage } from "@/lib/artifact/evidenceFormats";
import { SNIFF_BYTES, sniffAgrees } from "@/lib/artifact/serve";
import { withFileTransactionAsync } from "@/lib/state/fileTransaction";

import { mentionPattern, type PictureFailure } from "./mention";
import { reportCacheRoots } from "./cacheFence";
import { keptReportRow, INDEX_BYTES, reportBinding, reportRecord, rowKey, pictureStamp, REPORT_MEDIA_FILE, REPORT_MEDIA_ROWS, reportMediaIndex, reportMediaRoot, type ReportMediaRow } from "./lookup";
import { pictureAddress } from "./address";
import { writtenPicturePaths } from "./paths";

/*
 * The report picture store. A stage report, a bridge report or a task names a
 * picture by the path it has in a lane checkout, a scratch directory or a
 * temp directory, and those are swept. When such a text is written, each
 * picture it names is copied here, and the path routes read the copy.
 *
 * What is copied is a raster under a root the path routes already serve, or
 * under one of the named temp roots: nothing an agent's text names elsewhere
 * is read. The bytes must agree with the extension.
 *
 * The store is small and temporary. One picture is at most `fileBytes`. A
 * copy named by a lane's report leaves `retentionMs` after that lane
 * finished. One that belongs to no lane is looked at once `retentionMs` have
 * passed since it was last named: while its picture still lies at its own
 * path it stays, and it leaves `retentionMs` after it was first found gone.
 * The whole store holds at most `totalBytes`, the pictures named longest ago
 * leaving first. A dropped picture is simply missing, and the text that
 * names it says so.
 */

const MIB = 1024 * 1024;
/** Bytes one written record may add. */
export const REPORT_MEDIA_BYTES_PER_RECORD = 64 * MIB;
/** A mention this recent needs no second write of the index. */
const FRESH_MENTION_MS = 3_600_000;
const STREAM_CHUNK = 256 * 1024;

const MIME: Record<string, string> = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif",
  ".webp": "image/webp", ".avif": "image/avif", ".bmp": "image/bmp",
};

export interface ReportMediaLimits {
  totalBytes: number;
  fileBytes: number;
  retentionMs: number;
}

/** When a lane finished; null while it has not; undefined when no such lane
    is recorded, and its pictures then age as those of no lane do. */
export type LaneFinishedAt = (lane: string) => number | null | undefined;

export interface KeepOptions {
  /** Delayed admission and replay accept only an address present at enqueue. */
  addressed?: boolean;
  signal?: AbortSignal;
  /** Chat captures never follow aliases outside their owned directories. */
  directOnly?: boolean;
  /** A bridge manager can relay an earlier export belonging to the
   * authenticated project, without becoming that export's producer. */
  journalProject?: string | null;
  mention?: string;
  taskPicture?: true;
  stillOwned?: () => boolean;
  /** The registry admits its writer asynchronously, then tests custody
   * and publishes the prepared index in one synchronous transaction. */
  commitAsOwner?: (publish: () => void) => Promise<void>;
  replay?: boolean;
  suppressSource?: boolean;
  /** Private producer input. Never populated from report text or receipt contents. */
  expectedKeys?: ReadonlyMap<string, string>;
  failures?: Map<string, PictureFailure>;
  published?: (saved: string[]) => void;
  observed?: ReadonlyMap<string, string>;
  digests?: ReadonlyMap<string, string>;
  receivedAt?: number;
  lane?: string;
  now?: number;
  limits?: ReportMediaLimits;
  laneFinishedAt?: LaneFinishedAt;
  /** The project a picture's directory belongs to. */
  projectOf?: (directory: string) => string | null;
}

function positive(raw: string | undefined, fallback: number): number {
  const value = Number(raw);
  return raw !== undefined && raw.trim() !== "" && Number.isFinite(value) && value > 0 ? value : fallback;
}

/** 1 GiB in all, 16 MiB a picture, 7 days; each has its own variable. */
export function reportMediaLimits(env: Readonly<Record<string, string | undefined>> = process.env): ReportMediaLimits {
  return {
    totalBytes: Math.floor(positive(env.LLV_REPORT_MEDIA_MAX_BYTES, 1024 * MIB)),
    fileBytes: Math.floor(positive(env.LLV_REPORT_MEDIA_MAX_FILE_BYTES, 16 * MIB)),
    retentionMs: positive(env.LLV_REPORT_MEDIA_RETENTION_DAYS, 7) * 86_400_000,
  };
}

/** The lane record's own answer: closed, and nothing of it still running. */
async function recordedLaneFinish(): Promise<LaneFinishedAt> {
  const [{ findPipelineRecord }, { pipelineActivitySettled }] = await Promise.all([import("@/lib/pipelines/store"), import("@/lib/pipelines/types")]);
  return (lane) => {
    const pipeline = findPipelineRecord(lane);
    if (!pipeline) return undefined;
    const closedAt = pipeline.closedAt ? Date.parse(pipeline.closedAt) : Number.NaN;
    return Number.isFinite(closedAt) && pipelineActivitySettled(pipeline) ? closedAt : null;
  };
}

/** The absolute picture paths these texts name, each once, in the order written. */
export function reportPicturePaths(texts: readonly (string | null | undefined)[]): string[] {
  return [...new Set(writtenPicturePaths(texts).map(resolveLocal))];
}

/** An accepted mention can never be re-opened for intake, even if the
 * picture index is evicted or corrupt. The durable ledger contains only
 * opaque ids. Each of 4096 shards admits 4096 events, then refuses new
 * bindings with a diagnostic. The report writer lock serializes updates. */
async function sealFor(mention: string) {
  const root = statePath("material-events");
  const file = path.join(root, mention.slice(0, 3));
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(error => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  let content = "";
  if (handle) {
    try {
      const stat = await handle.stat();
      if (!stat.isFile() || stat.nlink !== 1 || stat.size > 4096 * 65) throw new Error("invalid material event ledger");
      const buffer = Buffer.alloc(stat.size + 1);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
      if (bytesRead !== stat.size) throw new Error("incomplete material event ledger");
      content = buffer.toString("utf8", 0, bytesRead);
    } finally { await handle.close(); }
  }
  if (content.length > 4096 * 65 || content.length % 65 || (content.length && !content.endsWith("\n")) || content.split("\n").slice(0, -1).some(key => !mentionPattern.test(key)))
    throw new Error("invalid material event ledger");
  if (content.includes(mention + "\n")) return null;
  if (content.length >= 4096 * 65) throw new Error("material event ledger is full");
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const next = file + ".next";
  await fs.rm(next, { force: true });
  await fs.writeFile(next, content + mention + "\n", { flag: "wx", mode: 0o600, flush: true });
  return { next, file };
}

async function saveRows(rows: ReportMediaRow[], options: KeepOptions, seal: Awaited<ReturnType<typeof sealFor>>, committed: () => void): Promise<void> {
  const next = path.join(reportMediaRoot(), "index.next");
  const target = path.join(reportMediaRoot(), "index.json");
  await fs.rm(next, { force: true });
  const content = JSON.stringify(rows);
  if (Buffer.byteLength(content) > INDEX_BYTES) throw new Error("report media index exceeds its byte limit");
  await fs.writeFile(next, content, { flag: "wx", mode: 0o600, flush: true });
  const publish = () => {
    options.signal?.throwIfAborted();
    if (options.stillOwned && !options.stillOwned()) throw new Error("chat picture owner changed");
    // All reads, encoding, fsync and lock waits have completed. A crash
    // between renames leaves an unavailable event, never a reusable key.
    if (seal) renameSync(seal.next, seal.file);
    renameSync(next, target);
    committed();
  };
  if (options.commitAsOwner) await options.commitAsOwner(publish);
  else if (seal || options.stillOwned) publish();
  else { await fs.rename(next, target); committed(); }
}

async function present(file: string): Promise<boolean> {
  try {
    return (await fs.stat(file)).isFile();
  } catch {
    return false;
  }
}

function real(directory: string): string | null {
  try {
    return realpathSync(directory);
  } catch {
    return null;
  }
}

/** The rows the limits keep. */
async function retained(rows: ReportMediaRow[], limits: ReportMediaLimits, now: number, laneFinishedAt: LaneFinishedAt): Promise<ReportMediaRow[]> {
  const kept: ReportMediaRow[] = [];
  const finishes = new Map<string, number | null | undefined>();
  for (const row of rows) {
    if (row.lane !== undefined && !finishes.has(row.lane)) finishes.set(row.lane, laneFinishedAt(row.lane));
    const finished = row.lane === undefined ? undefined : finishes.get(row.lane);
    if (finished === null) { kept.push(row); continue; }
    if (finished !== undefined) { if (now - finished <= limits.retentionMs) kept.push(row); continue; }
    if (now - row.at <= limits.retentionMs) { kept.push(row); continue; }
    /* With no lane to finish, the clock runs from the moment the picture is
       found gone from its own path. */
    if (row.goneAt === undefined) {
      if (await present(row.path)) kept.push(row);
      else kept.push({ ...row, goneAt: now });
    } else if (now - row.goneAt <= limits.retentionMs) kept.push(row);
  }
  kept.sort((left, right) => left.at - right.at || left.path.localeCompare(right.path));
  if (kept.length > REPORT_MEDIA_ROWS) kept.splice(0, kept.length - REPORT_MEDIA_ROWS);
  const sizes = new Map<string, { bytes: number; rows: number }>();
  let total = 0;
  for (const row of kept) {
    const size = sizes.get(row.file);
    if (size) size.rows += 1;
    else { sizes.set(row.file, { bytes: row.bytes, rows: 1 }); total += row.bytes; }
  }
  let from = 0;
  for (; from < kept.length && total > limits.totalBytes; from++) {
    const size = sizes.get(kept[from]!.file)!;
    if (--size.rows === 0) total -= size.bytes;
  }
  return from > 0 ? kept.slice(from) : kept;
}

/** Removes the copies no row names any more. A copy no row names that is
    younger than the retention stays: after an unreadable index it may be the
    only thing left of a picture, and a later write names it again. */
async function sweepFiles(rows: readonly ReportMediaRow[], limits: ReportMediaLimits, now: number, dropped: ReadonlySet<string>): Promise<void> {
  const named = new Set(rows.map((row) => row.file));
  for (const name of await fs.readdir(reportMediaRoot())) {
    const file = path.join(reportMediaRoot(), name);
    if (name.startsWith(".copy-")) { await fs.rm(file, { force: true }); continue; }
    if (!REPORT_MEDIA_FILE.test(name) || named.has(name)) continue;
    const aged = dropped.has(name) || await fs.stat(file).then((stat) => now - stat.mtimeMs > limits.retentionMs, () => false);
    if (aged) await fs.rm(file, { force: true });
  }
}

interface Admitted { stat: import("node:fs").Stats; stamp: string; handle: fsp.FileHandle; resolved: string; bytes: number; mtimeMs: number }

/**
 * Opens one named picture when it may be copied: it lies, as written and
 * with its links resolved, under a root the path routes serve or under a
 * named temp root, outside every fenced store; it is a regular raster file
 * of an allowed size. The caller reads and closes the descriptor.
 */
async function admitPicture(abs: string, lexical: AllowedRoots, realRoots: () => Promise<AllowedRoots>, temp: readonly string[], limits: ReportMediaLimits): Promise<Admitted | null> {
  if (!MIME[path.extname(abs).toLowerCase()] || underRoot(abs, reportMediaRoot())) return null;
  if (!hiddenPathAllowed(abs, lexical, temp)) return null;
  const served = admittedAs(abs, lexical);
  const inTemp = !inFencedStore(abs, lexical.fenced) && temp.some((root) => underRoot(abs, root));
  if (!served && !inTemp) return null;
  let handle: fsp.FileHandle | undefined;
  try {
    const resolved = await fs.realpath(abs);
    const roots = await realRoots();
    const realTemp = temp.map(real).filter((root): root is string => root !== null);
    if (!hiddenPathAllowed(resolved, roots, realTemp)) return null;
    const reachable = (served !== null && realpathAdmitted(served, resolved, roots))
      || (inTemp && !inFencedStore(resolved, roots.fenced)
        && (admittedAs(resolved, roots) !== null || realTemp.some(root => underRoot(resolved, root))));
    const excluded = await reportCacheRoots();
    if (!reachable || !isEvidenceImage(resolved) || inFencedStore(abs, excluded) || inFencedStore(resolved, excluded)) return null;
    handle = await openAdmitted(resolved);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > limits.fileBytes) return null;
    const admitted = { stat, stamp: pictureStamp(stat), handle, resolved, bytes: stat.size, mtimeMs: stat.mtimeMs };
    handle = undefined;
    return admitted;
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function hashDescriptor(handle: fsp.FileHandle, bytes: number, signal: AbortSignal) {
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.alloc(Math.min(STREAM_CHUNK, bytes));
  let size = 0;
  while (size < bytes) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, bytes - size), size);
    if (!bytesRead) return;
    hash.update(chunk.subarray(0, bytesRead));
    size += bytesRead;
  }
  return hash.digest("hex");
}

/** Verify just the retained sides of this event. Never open a live path
 * during recovery, including after an interrupted first copy. */
async function replayCopies(paths: string[], mention: string, signal = AbortSignal.timeout(10_000),
  failures?: Map<string, PictureFailure>) {
  const saved: string[] = [];
  let budget = REPORT_MEDIA_BYTES_PER_RECORD;
  for (const name of paths.slice(0, REPORT_MEDIA_PER_RECORD)) {
    signal.throwIfAborted();
    const held = keptReportRow(name, mention);
    const reasons = held?.row.failedSides;
    if (reasons && failures) for (const file of paths.slice(0, REPORT_MEDIA_PER_RECORD)) {
      const reason = reasons[crypto.createHash("sha256").update(file).digest("hex")];
      if (reason) failures.set(file, reason);
    }
    if (!held || held.row.hiddenPathPolicy !== 2 || held.row.bytes > budget) continue;
    budget -= held.row.bytes;
    let handle: fsp.FileHandle | undefined;
    try {
      handle = await openAdmitted(path.join(await fs.realpath(reportMediaRoot()), held.row.file));
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size !== held.row.bytes || stat.nlink !== 1) continue;
      const digest = await hashDescriptor(handle, stat.size, signal);
      const current = keptReportRow(name, mention);
      if (current?.row.file !== held.row.file || current.row.hiddenPathPolicy !== 2 || digest !== held.row.file.slice(0, 64)) continue;
      if (pictureStamp(await fs.lstat(current.copy)) === pictureStamp(stat)) saved.push(name);
    } catch { signal.throwIfAborted(); }
    finally { await handle?.close().catch(() => {}); }
  }
  return saved;
}

/** Freeze the bytes before waiting for a writer. Read only the original
 * directly admitted descriptor, in the same bounded order as publication.
 * A short read, failed side or changed descriptor never enters the map. */
export async function pictureDigests(paths: readonly string[], observed: ReadonlyMap<string, string>,
  directOnly: boolean, signal: AbortSignal, limits = reportMediaLimits()) {
  const lexical = lexicalAllowedRoots();
  const temp = directOnly ? [] : reportMediaTempRoots();
  const out = new Map<string, string>();
  let roots: Promise<AllowedRoots> | undefined;
  const realRoots = () => (roots ??= realAllowedRoots());
  let budget = REPORT_MEDIA_BYTES_PER_RECORD;
  for (const file of [...new Set(paths.map(resolveLocal))].slice(0, REPORT_MEDIA_PER_RECORD)) {
    signal.throwIfAborted();
    if (!observed.has(file)) continue;
    const admitted = await admitPicture(file, lexical, realRoots, temp, limits);
    if (!admitted) continue;
    try {
      if (admitted.resolved !== file || admitted.stat.nlink !== 1 || observed.get(file) !== admitted.stamp || admitted.bytes > budget) continue;
      budget -= admitted.bytes;
      const digest = await hashDescriptor(admitted.handle, admitted.bytes, signal);
      const address = pictureAddress(file);
      if (digest && (!address || address === digest) && pictureStamp(await admitted.handle.stat()) === admitted.stamp)
        out.set(file, digest);
    } catch { signal.throwIfAborted(); }
    finally { await admitted.handle.close().catch(() => {}); }
  }
  return out;
}

/** Streams the open picture into the store under its content hash, a chunk
    at a time; null when its bytes are no picture of its extension or changed
    size on the way. */
async function copyPicture(admitted: Admitted, extension: string, created: Set<string>, expected?: string, signal?: AbortSignal): Promise<string | null> {
  const staged = path.join(reportMediaRoot(), `.copy-${crypto.randomUUID()}`);
  const out = await fs.open(staged, "wx", 0o600);
  const hash = crypto.createHash("sha256");
  const chunk = Buffer.alloc(STREAM_CHUNK);
  let position = 0;
  let agrees = false;
  try {
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await admitted.handle.read(chunk, 0, STREAM_CHUNK, position);
      if (bytesRead <= 0) break;
      if (position === 0) agrees = sniffAgrees(MIME[extension]!, chunk.subarray(0, Math.min(bytesRead, SNIFF_BYTES)));
      if (!agrees || position + bytesRead > admitted.bytes) break;
      hash.update(chunk.subarray(0, bytesRead));
      let offset = 0;
      while (offset < bytesRead) {
        const { bytesWritten } = await out.write(chunk, offset, bytesRead - offset);
        if (!bytesWritten) throw new Error("report media copy stopped");
        offset += bytesWritten;
      }
      position += bytesRead;
    }
    if (!agrees || position !== admitted.bytes || pictureStamp(await admitted.handle.stat()) !== admitted.stamp) return null;
    const digest = hash.digest("hex");
    if (expected && digest !== expected) return null;
    await out.sync();
    signal?.throwIfAborted();
    const file = `${digest}${extension}`;
    const target = path.join(reportMediaRoot(), file);
    /* A legacy file at this hash has no source proof. Publish the bytes just
       read, even when a copy already exists, before certifying this row. */
    // The store writer lock covers creation through index commit. Only
    // remove a newly created name on rollback. A repaired copy may still
    // be referenced by an earlier record.
    const absent = await fs.lstat(target).then(() => false, error => error.code === "ENOENT");
    await fs.rename(staged, target);
    if (absent) created.add(file);
    return file;
  } finally {
    await out.close().catch(() => {});
    await fs.rm(staged, { force: true }).catch(() => console.warn("[report-media] staging cleanup failed"));
  }
}

/** Copies the pictures these texts name; see `keepWrittenPictures`. */
export function keepReportPictures(texts: readonly (string | null | undefined)[], options: KeepOptions = {}): Promise<string[]> {
  return keepWrittenPictures(writtenPicturePaths(texts), options);
}

/**
 * Copies the named pictures into the store, one at a time, and applies the
 * limits. A path that names no picture that may be copied is skipped, and so
 * is one whose copy is already of the same file. Returns the paths now kept.
 */
export async function keepWrittenPictures(written: readonly string[], options: KeepOptions = {}): Promise<string[]> {
  const { mention, stillOwned } = options;
  // No caller can replace a pending expectation while admission is awaiting IO.
  const expectedKeys = options.expectedKeys && new Map(written.slice(0, REPORT_MEDIA_PER_RECORD).map(name => {
    const file = resolveLocal(name);
    return [file, options.expectedKeys!.get(file)] as const;
  }));
  if (mention !== undefined && !mentionPattern.test(mention)) return [];
  const now = options.now ?? Date.now();
  const limits = options.limits ?? reportMediaLimits();
  const paths = [...new Set(written.map(resolveLocal))].filter(file => !options.addressed || pictureAddress(file));
  options.signal?.throwIfAborted();
  if (paths.length === 0) return [];
  if (mention && (options.replay || paths.some(file => reportRecord(file, mention))))
    return replayCopies(paths, mention, options.signal, options.failures);
  const observed = mention ? options.observed ?? await observePictures(paths, options.directOnly, options.receivedAt) : undefined;
  const digests = observed ? options.digests ?? await pictureDigests(paths, observed, !!options.directOnly,
    options.signal ?? AbortSignal.timeout(10_000), limits) : undefined;
  const lexical = lexicalAllowedRoots();
  const temp = options.directOnly ? [] : reportMediaTempRoots();
  let roots: Promise<AllowedRoots> | undefined;
  const realRoots = () => (roots ??= realAllowedRoots());
  /* Before the lock: which of the paths may be copied at all, and which the
     store already holds as they are. */
  const candidates: string[] = [];
  const changed = (file: string) => options.failures?.set(file, "unavailable-changed");
  const stamps = new Map<string, string>();
  let pending = false;
  for (const named of paths) {
    options.signal?.throwIfAborted();
    if (candidates.length >= REPORT_MEDIA_PER_RECORD) break;
    // A replay of this record cannot replace the original binding.
    const row = reportRecord(named, mention);
    if (mention && row) return replayCopies(paths, mention, options.signal, options.failures);
    if (observed && (!observed.has(named) || !digests?.has(named))) continue;
    const admitted = await admitPicture(named, lexical, realRoots, temp, limits);
    if (!admitted) { changed(named); continue; }
    await admitted.handle.close().catch(() => {});
    if ((options.directOnly || options.addressed) && (admitted.resolved !== named || admitted.stat.nlink !== 1)) continue;
    if (observed && (admitted.resolved !== named || observed.get(named) !== admitted.stamp)) { changed(named); continue; }
    candidates.push(named);
    stamps.set(named, admitted.stamp);
    pending ||= !!options.addressed || !row || row.hiddenPathPolicy !== 2 || row.stamp !== admitted.stamp || now - row.at > FRESH_MENTION_MS
      || (options.lane !== undefined && row.lane !== options.lane) || row.goneAt !== undefined;
  }
  if (!pending && (!mention || candidates.length)) return candidates;
  const capture = await materialCapture(options.lane, options.receivedAt);
  const relayed = new Map<string, { lane: string; capture: typeof capture }>();
  const refused = new Set<string>();
  if (options.journalProject) {
    const { findPipelineRecord } = await import("@/lib/pipelines/store");
    for (const file of candidates) {
      const id = path.basename(path.dirname(path.dirname(file)));
      if (!exportedDigest(id, file)) continue;
      const owner = findPipelineRecord(id);
      if (!owner || owner.project !== options.journalProject) { refused.add(file); continue; }
      relayed.set(file, { lane: id, capture: await materialCapture(id, options.receivedAt) });
    }
  }
  const laneFinishedAt = options.laneFinishedAt ?? await recordedLaneFinish();
  const observedLane = options.lane && !options.projectOf ? (await import("@/lib/pipelines/store")).findPipelineRecord(options.lane) : null;
  const projectOf = options.projectOf ?? (await import("@/lib/scanner/describe")).projectForCwd;
  await fs.mkdir(reportMediaRoot(), { recursive: true, mode: 0o700 });
  let published: string[] | undefined;
  const result = await withFileTransactionAsync(path.join(reportMediaRoot(), "owner"), "report media is busy", async () => {
    options.signal?.throwIfAborted();
    if (stillOwned && !stillOwned()) throw new Error("chat picture owner changed");
    const index = reportMediaIndex();
    const seal = mention ? await sealFor(mention) : null;
    if (mention && !seal) return null;
    /* An index that cannot be read is set aside and rebuilt from the writes
       that follow; the copies stay. */
    if (index === null) await fs.rename(path.join(reportMediaRoot(), "index.json"), path.join(reportMediaRoot(), "index.unreadable")).catch(() => {});
    const rows = new Map((index ?? []).map((row) => [rowKey(row.path, row.mention), row] as const));
    const files = new Set([...rows.values()].map((row) => row.file));
    const created = new Set<string>();
    let committed = false;
    try {
      let budget = REPORT_MEDIA_BYTES_PER_RECORD;
      for (const named of candidates) {
        options.signal?.throwIfAborted();
        const key = rowKey(named, mention);
        if (refused.has(named) || (mention && rows.has(key))) continue;
        const admitted = await admitPicture(named, lexical, realRoots, temp, limits);
        if (!admitted) { changed(named); continue; }
        try {
          if ((options.directOnly || options.addressed) && (admitted.resolved !== named || admitted.stat.nlink !== 1)) continue;
          if ((mention || options.addressed) && stamps.get(named) !== admitted.stamp) { changed(named); continue; }
          const held = rows.get(key);
          const unchanged = !options.addressed && held?.hiddenPathPolicy === 2 && held.stamp === admitted.stamp;
          const relay = relayed.get(named);
          const lane = relay?.lane ?? options.lane ?? (unchanged ? held.lane : undefined);
          let file: string | null = unchanged
            && await present(path.join(reportMediaRoot(), held.file)) ? held.file : null;
          if (file === null) {
            if (admitted.bytes > budget) continue;
            budget -= admitted.bytes;
            try {
              file = await copyPicture(admitted, path.extname(named).toLowerCase(), created,
                mention ? digests?.get(named) : options.addressed ? pictureAddress(named) : undefined, options.signal);
            } catch (error) {
              options.signal?.throwIfAborted();
              if (!mention) throw error;
              options.failures?.set(named, "unavailable-write");
              console.warn("[report-media] side unavailable-write");
              continue;
            }
            if (file === null) { changed(named); continue; }
          }
          // Repeating a mention cannot re-date the same capture. A path
          // replacement, even with identical size and mtime, needs new proof.
          const earlier = unchanged && lane === held.lane && held.file === file ? held.source : undefined;
          let witness = earlier ? held?.witness : undefined;
          const expectedKey = expectedKeys?.get(named);
          const captureBinding = mention && expectedKey ? reportBinding(mention, named, expectedKey) : undefined;
          let matched = expectedKey === undefined;
          const source = options.suppressSource ? { kind: "unknown" as const } : earlier ?? await (relay?.capture ?? capture)(
            admitted.resolved, admitted.stat, file.slice(0, 64), receipt => { witness = receipt; }, key => {
              if (!captureBinding || key !== expectedKey) return false;
              matched = true;
              return true;
            });
          if (!matched) { changed(named); continue; }
          const expected = lane && exportedDigest(lane, named);
          if (expected && expected !== file.slice(0, 64)) continue;
          rows.set(key, { path: named, ...(options.taskPicture && mention ? { taskPicture: true } : {}), ...(mention ? { mention } : {}), file, bytes: admitted.bytes, mtimeMs: admitted.mtimeMs, at: now,
            stamp: admitted.stamp, source, ...(witness ? { witness } : {}),
            ...(mention ? { identity: witness && captureBinding ? "bound" : pictureAddress(named) ? "addressed" : "unavailable-unbound",
              ...(witness && captureBinding ? { captureBinding } : {}) } : {}),
            ...(lane ? { lane } : {}), project: relay ? options.journalProject! : observedLane && underRoot(admitted.resolved, statePath("evidence", observedLane.id))
              ? observedLane.project : projectOf(path.dirname(admitted.resolved)) ?? null, hiddenPathPolicy: 2 });
        } finally {
          await admitted.handle.close().catch(() => {});
        }
      }
      const kept = await retained([...rows.values()], limits, now, laneFinishedAt);
      if (stillOwned && !stillOwned()) throw new Error("chat picture owner changed");
      const held = new Set(kept.map((row) => rowKey(row.path, row.mention)));
      const saved = candidates.filter((path) => held.has(rowKey(path, mention)));
      // Recovery may precede the first journal acknowledgement. Retain the
      // exact refusals on one surviving sibling in the same index publication.
      if (mention && saved.length && options.failures?.size) {
        const first = rows.get(rowKey(saved[0]!, mention))!;
        const failedSides: Record<string, PictureFailure> = {};
        for (const file of paths.slice(0, REPORT_MEDIA_PER_RECORD)) {
          const reason = options.failures.get(file);
          if (reason && !saved.includes(file)) failedSides[crypto.createHash("sha256").update(file).digest("hex")] = reason;
        }
        if (Object.keys(failedSides).length) first.failedSides = failedSides;
      }
      await saveRows(kept, options, seal, () => {
        committed = true;
        published = saved;
        options.published?.(saved);
      });
      for (const file of created) files.add(file);
      const named = new Set(kept.map((row) => row.file));
      const dropped = new Set([...files].filter((file) => !named.has(file)));
      /* The directory is listed only when a copy left or the index was rebuilt. */
      if (dropped.size > 0 || index === null) await sweepFiles(kept, limits, now, dropped);
      return saved;
    } finally {
      if (!committed) for (const file of created) {
        if (!files.has(file)) await fs.rm(path.join(reportMediaRoot(), file), { force: true });
      }
    }
  }, { signal: options.signal, waitMs: 2000, label: "media.chat" }).catch(error => {
    if (!published) throw error;
    console.warn("[report-media] cleanup failed after publication");
    return published;
  });
  // Release the writer before streaming a competing publication's copy.
  return result ?? replayCopies(paths, mention!, options.signal, options.failures);
}
