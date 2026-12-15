import type { MaterialReceipt } from "@/lib/artifact/materialWitness";
import { createHash } from "node:crypto";
import { validPictureFailures, mentionPattern, type PictureFailure } from "./mention";
import { sourceForDigest, type MaterialSource } from "@/lib/artifact/materialSource";
import fs from "node:fs";
import path from "node:path";

import { cacheEntryLocations, cacheEntryPath } from "@/lib/configDir";

/*
 * The read side of the report picture store: which copy stands for a path a
 * report wrote. Kept apart from the writer so the path routes can ask without
 * loading it.
 */

export const reportMediaRoot = () => cacheEntryPath("report-media");

/** One path a report named and the copy kept for it. */
export interface ReportMediaRow {
  /** The absolute path the report wrote. */
  path: string;
  mention?: string;
  taskPicture?: true;
  /** Failure receipts for this event's siblings, keyed by path digest. */
  failedSides?: Record<string, PictureFailure>;
  /** The copy's name in the store: the content hash and the picture's extension. */
  file: string;
  bytes: number;
  /** The picture's modification time when it was copied. */
  mtimeMs: number;
  /** When a report last named the path. */
  at: number;
  /** When the picture was first found gone from its own path, once its age
      made the store look. */
  goneAt?: number;
  /** The lane whose report named it; absent for a text that belongs to none. */
  lane?: string;
  /** The project the picture lay in; null where it lay in none. */
  project: string | null;
  /** Version 2: both source paths passed hidden-component and tool-home admission when
      these bytes were copied. Absent on legacy copies with unknown sources. */
  hiddenPathPolicy?: 1 | 2;
  /** Local descriptor identity. Only the bounded source crosses a read boundary. */
  stamp?: string;
  source?: MaterialSource;
  witness?: MaterialReceipt;
  /** A producer key was pinned for this path and event before witness lookup. */
  captureBinding?: string;
  /** A retained, readable observation alone cannot identify the original event. */
  identity?: "unavailable-unbound" | "addressed" | "bound";
}

export const REPORT_MEDIA_FILE = /^[a-f0-9]{64}\.(?:png|jpg|jpeg|gif|webp|avif|bmp)$/;
/** Paths the index holds; past it the ones named longest ago leave. */
export const REPORT_MEDIA_ROWS = 10_000;
/** A larger index than these rows can make is not this store's. */
export const INDEX_BYTES = 32 * 1024 * 1024;

export function pictureStamp(stat: fs.Stats): string {
  return createHash("sha256").update(JSON.stringify([stat.dev, stat.ino, stat.size, stat.birthtimeMs, stat.ctimeMs, stat.mtimeMs])).digest("hex");
}

function validRow(row: unknown): row is ReportMediaRow {
  if (!row || typeof row !== "object") return false;
  const { path: named, mention, taskPicture, file, bytes, mtimeMs, at, goneAt, lane, project, hiddenPathPolicy, stamp, source } = row as Record<string, unknown>;
  const failures = (row as ReportMediaRow).failedSides;
  if (failures !== undefined && !validPictureFailures(failures)) return false;
  return typeof named === "string" && path.isAbsolute(named) && typeof file === "string" && REPORT_MEDIA_FILE.test(file)
    && (taskPicture === undefined || (taskPicture === true && mention !== undefined))
    && (mention === undefined || (typeof mention === "string" && mentionPattern.test(mention)))
    && Number.isInteger(bytes) && (bytes as number) > 0 && Number.isFinite(mtimeMs) && Number.isFinite(at)
    && (goneAt === undefined || Number.isFinite(goneAt)) && (lane === undefined || typeof lane === "string")
    && (stamp === undefined || (typeof stamp === "string" && /^[a-f0-9]{64}$/.test(stamp)))
    && (source === undefined || (hiddenPathPolicy === 2 && stamp !== undefined && !!sourceForDigest(source, file.slice(0, 64))))
    && (project === null || typeof project === "string") && (hiddenPathPolicy === undefined || hiddenPathPolicy === 1 || hiddenPathPolicy === 2);
}

export const reportBinding = (mention: string, file: string, key: string) =>
  createHash("sha256").update(JSON.stringify([mention, file, key])).digest("hex");

export const rowKey = (file: string, mention?: string) => JSON.stringify([file, mention]);

/** Pre-selector reports have no mention. A selector with no positive record
 * of report intake is ambiguous even after the task drops its last link. */
export function requiresTask(row: ReportMediaRow): boolean {
  return !!row.taskPicture || (row.mention !== undefined && row.identity !== "addressed"
    && row.identity !== "bound" && row.identity !== "unavailable-unbound");
}

/** Retention updates at/goneAt and sibling failures independently. */
export function reportSideKey(row: ReportMediaRow): string {
  return createHash("sha256").update(JSON.stringify([row.path, row.mention, row.taskPicture, row.project,
    row.hiddenPathPolicy, row.file, row.bytes, row.stamp, row.mtimeMs, row.identity, row.lane,
    row.source, row.witness, row.captureBinding])).digest("hex");
}

let held: { stamp: string; rows: ReportMediaRow[] | null; boundPaths: Set<string>; byRecord: Map<string, ReportMediaRow> } | null = null;

/** The store's rows: none while there is no index, and null when the index
    is there and cannot be read as one. */
export function reportMediaIndex(): ReportMediaRow[] | null {
  const index = path.join(reportMediaRoot(), "index.json");
  let stat: fs.Stats;
  try {
    stat = fs.statSync(index);
  } catch (error) {
    held = null;
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? [] : null;
  }
  const stamp = `${index}:${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
  if (held?.stamp === stamp) return held.rows;
  let rows: ReportMediaRow[] | null = null;
  try {
    const parsed: unknown = stat.size > INDEX_BYTES ? null : JSON.parse(fs.readFileSync(index, "utf8"));
    if (Array.isArray(parsed) && parsed.length <= REPORT_MEDIA_ROWS) {
      // The earlier intake-only shape cannot prove when bytes were produced.
      // Keep its legacy copy readable without a version claim.
      for (const row of parsed) {
        if (row?.source?.kind === "checkout" && (!row.witness || !row.captureBinding || row.identity !== "bound"
          || typeof row.file !== "string" || !sourceForDigest(row.source, row.file.slice(0, 64)))) {
          delete row.source;
          delete row.witness;
        }
      }
      if (parsed.every(validRow)) rows = parsed;
    }
  } catch {
    rows = null;
  }
  held = { stamp, rows,
    boundPaths: new Set(rows?.map(row => row.path)),
    byRecord: new Map(rows?.map(row => [rowKey(row.path, row.mention), row] as const)) };
  return rows;
}

/** The rows a reader may use; an unreadable index answers with none. */
export function reportMediaRows(): ReportMediaRow[] {
  return reportMediaIndex() ?? [];
}

export function reportRecord(abs: string, mention?: string): ReportMediaRow | undefined {
  return reportMediaIndex()?.length ? held?.byRecord.get(rowKey(abs, mention)) : undefined;
}

export function reportRow(abs: string, mention?: string): ReportMediaRow | undefined {
  return reportRecord(abs, mention);
}

/** A path-only link cannot pick one of the recorded events by recency. */
export function hasBoundPicture(abs: string): boolean {
  const index = reportMediaIndex();
  return index === null || (index.length > 0 && !!held?.boundPaths.has(abs));
}

/** Raw metadata, including legacy rows. Callers must admit the copy before reading it. */
export function keptReportRow(abs: string, mention?: string): { row: ReportMediaRow; copy: string } | null {
  const row = reportRow(abs, mention);
  if (!row) return null;
  const copy = path.join(reportMediaRoot(), row.file);
  try {
    const stat = fs.lstatSync(copy);
    return stat.isFile() && stat.size === row.bytes ? { row, copy } : null;
  } catch {
    return null;
  }
}

/** The kept copy of a picture a report named by this path, or null. */
export function keptReportPicture(abs: string): string | null {
  const kept = keptReportRow(abs);
  return kept?.row.hiddenPathPolicy === 2 ? kept.copy : null;
}

/** Resolve once with the other roots for this operation. An unreadable
 * store cannot safely be excluded from a broader evidence root. */
export function reportStores() {
  const active = path.resolve(reportMediaRoot());
  const stores = new Map<string, boolean>();
  for (const root of cacheEntryLocations("report-media")) {
    stores.set(root, root === active || !!stores.get(root));
    try {
      const real = fs.realpathSync(root);
      stores.set(real, root === active || !!stores.get(real));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return null;
    }
  }
  return stores;
}

/** A cache path cannot identify a side. Only a selected, admitted row
 * may open its own file in the active store. */
export function reportMediaCopyAllowed(candidate: string, selectedFile?: string, stores = reportStores()): boolean {
  if (!stores) return false;
  let selected = false;
  for (const [store, active] of stores) {
    if (candidate !== store && !candidate.startsWith(store + path.sep)) continue;
    if (!selectedFile || !active || !REPORT_MEDIA_FILE.test(selectedFile) || path.relative(store, candidate) !== selectedFile) return false;
    selected = true;
  }
  return selectedFile === undefined || selected;
}
