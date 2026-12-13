import type { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";

export const RETIREMENT_GRACE_MS = 60 * 60_000;
export const RETIREMENT_OBSERVE_IDS = 2_000;
export const RETIREMENT_BATCH = 250;
export const RETIREMENT_CYCLE_BATCHES = 4;

/** Retained: every reachable reservation, owner, receipt, custody/journal
 * receipt, unresolved switch, pending send, uncertain delivery, compatibility
 * copy and collection order high-water mark. No age expiry applies to them.
 * Any mapping (including a damaged identity) fences its archive version. */
const BELOW_HIGH_WATER = "a.row_order < (SELECT MAX(r.row_order) FROM registry_rows r WHERE r.collection=a.collection)";
const UNMAPPED_ARCHIVE = "a.id NOT IN (SELECT archive_id FROM registry_cold)";
export const SUPERSEDED_ARCHIVE = `NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.archive_id=a.id)
  AND ${BELOW_HIGH_WATER}`;
export const GUARDED_ARCHIVE_DELETE = `CREATE TRIGGER registry_archive_immutable_delete BEFORE DELETE ON registry_archive
  WHEN NOT EXISTS (SELECT 1 FROM registry_archive_retirements l WHERE l.id=OLD.id)
    OR EXISTS (SELECT 1 FROM registry_cold c WHERE c.archive_id=OLD.id)
    OR NOT COALESCE(OLD.row_order < (SELECT MAX(r.row_order) FROM registry_rows r WHERE r.collection=OLD.collection),0)
  BEGIN SELECT RAISE(ABORT,'registry archive version is retained'); END`;

/** Called inside the store's fenced startup transaction. The new objects make
 * the name-based installed-schema check request this upgrade once. */
export function installArchiveRetirement(db: Database) {
  db.run(`CREATE INDEX IF NOT EXISTS registry_cold_archive ON registry_cold(archive_id)`);
  db.run(`CREATE TABLE IF NOT EXISTS registry_archive_retirements (
    id INTEGER PRIMARY KEY, collection TEXT NOT NULL, bytes INTEGER NOT NULL, observed_at INTEGER NOT NULL)`);
  db.run(`CREATE INDEX IF NOT EXISTS registry_archive_retirements_due ON registry_archive_retirements(observed_at,id)`);
  db.run(`CREATE TABLE IF NOT EXISTS registry_archive_retirement_state (key TEXT PRIMARY KEY,value INTEGER NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS registry_archive_retirement_totals (collection TEXT PRIMARY KEY,retired INTEGER NOT NULL,bytes INTEGER NOT NULL)`);
  const installed = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_delete'").get();
  if (installed?.sql !== GUARDED_ARCHIVE_DELETE) {
    db.run("DROP TRIGGER IF EXISTS registry_archive_immutable_delete");
    db.run(GUARDED_ARCHIVE_DELETE);
  }
}

type IdRange = [first: number, last: number];

function includesVersion(ranges: IdRange[], id: number): boolean {
  if (!Number.isSafeInteger(id)) return false;
  let low = 0, high = ranges.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    const [first,last] = ranges[mid]!;
    if (id < first) high = mid;
    else if (id > last) low = mid + 1;
    else return true;
  }
  return false;
}

function reportDigest(identity: string | null, report: object) {
  return crypto.createHash("sha256").update(JSON.stringify([identity,report])).digest("hex");
}

export interface RetirementApproval {
  scope: "listed-versions";
  ranges: IdRange[];
  category: "A";
  digest: string;
  databaseIdentity: string;
  graceMs: number;
  batchSize: number;
  cycleBatches: number;
}
export const retirementApprovalFile = (filename: string) => path.join(path.dirname(filename), "registry-archive-retirement.json");
export function retirementApproval(filename: string): RetirementApproval | null {
  try {
    const a = JSON.parse(fs.readFileSync(retirementApprovalFile(filename), "utf8")) as RetirementApproval;
    if (!a || typeof a !== "object") return null;
    const { databaseIdentity, digest, ...report } = a;
    if (typeof databaseIdentity !== "string" || a.scope !== "listed-versions" || !Array.isArray(a.ranges)
      || typeof digest !== "string" || digest !== reportDigest(databaseIdentity,report)) return null;
    let end = 0;
    for (const range of a.ranges) {
      if (!Array.isArray(range) || range.length !== 2 || !range.every(Number.isSafeInteger)
        || range[0] <= end || range[1] < range[0]) return null;
      end = range[1];
    }
    return a.category === "A"
      && a.databaseIdentity === databaseFileIdentity(filename)
      && Number.isSafeInteger(a.graceMs) && a.graceMs >= RETIREMENT_GRACE_MS
      && Number.isSafeInteger(a.batchSize) && a.batchSize >= 1 && a.batchSize <= RETIREMENT_BATCH
      && Number.isSafeInteger(a.cycleBatches) && a.cycleBatches >= 1 && a.cycleBatches <= RETIREMENT_CYCLE_BATCHES ? a : null;
  } catch (error) {
    if (error instanceof SyntaxError || (error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

const cursor = (db: Database) => db.query<{ value: number }, []>("SELECT value FROM registry_archive_retirement_state WHERE key='cursor'").get()?.value ?? 0;
export interface RetirementObservation {
  cursor: number;
  nextCursor: number;
  rows: { id: number; collection: string; bytes: number }[];
}
/** Bounded page of existing primary keys, including retained rows. Read before
 * writer admission. A concurrent observer is fenced by the cursor at commit. */
export function observeSupersededArchive(db: Database, approval: RetirementApproval): RetirementObservation {
  return db.transaction(() => {
    const start = cursor(db);
    const examined = db.query<{ id: number }, [number, number]>(`SELECT id FROM registry_archive
      WHERE id>? ORDER BY id LIMIT ?`).all(start, RETIREMENT_OBSERVE_IDS);
    const last = examined.at(-1)?.id;
    const nextCursor = last === undefined || examined.length < RETIREMENT_OBSERVE_IDS ? 0 : last;
    if (last === undefined) return { cursor: start, nextCursor: 0, rows: [] };
    const rows = db.query<RetirementObservation["rows"][number], [number, number]>(`SELECT a.id,a.collection,length(CAST(a.value_json AS BLOB)) AS bytes
      FROM registry_archive a WHERE a.id>? AND a.id<=? AND ${SUPERSEDED_ARCHIVE}`).all(start, last);
    return { cursor: start, nextCursor, rows: rows.filter(row => includesVersion(approval.ranges,row.id)) };
  })();
}

/** One admitted transaction; its caller commits the ledger, totals and deletes
 * together. No registry change journal or logical revision is written. */
export function retireSupersededArchiveBatch(db: Database, approval: RetirementApproval, now: number, observation?: RetirementObservation): number {
  const trigger = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_delete'").get();
  if (trigger?.sql !== GUARDED_ARCHIVE_DELETE) throw new Error("registry archive retirement guard is not installed");
  if (observation && cursor(db) === observation.cursor) {
    const insert = db.query(`INSERT OR IGNORE INTO registry_archive_retirements(id,collection,bytes,observed_at)
      SELECT a.id,a.collection,length(CAST(a.value_json AS BLOB)),? FROM registry_archive a WHERE a.id=? AND ${SUPERSEDED_ARCHIVE}`);
    for (const row of observation.rows) {
      if (includesVersion(approval.ranges,row.id)) insert.run(now,row.id);
    }
    db.query("INSERT OR REPLACE INTO registry_archive_retirement_state(key,value) VALUES ('cursor',?)").run(observation.nextCursor);
  }
  const due = db.query<{ id: number }, [number, number]>(`SELECT id FROM registry_archive_retirements
    WHERE observed_at<=? ORDER BY observed_at,id LIMIT ?`).all(now-approval.graceMs,approval.batchSize);
  let retired = 0;
  for (const { id } of due) {
    // Previous grants can leave due observations. Discard out-of-scope
    // bookkeeping so it cannot starve the next bounded page.
    const removed = includesVersion(approval.ranges,id) && db.query<{ collection: string; bytes: number }, [number]>(`DELETE FROM registry_archive AS a
      WHERE a.id=? AND ${SUPERSEDED_ARCHIVE} RETURNING collection,length(CAST(value_json AS BLOB)) AS bytes`).get(id);
    if (removed) {
      db.query(`INSERT INTO registry_archive_retirement_totals(collection,retired,bytes) VALUES (?,1,?)
        ON CONFLICT(collection) DO UPDATE SET retired=retired+1,bytes=bytes+excluded.bytes`).run(removed.collection,removed.bytes);
      retired++;
    }
    db.query("DELETE FROM registry_archive_retirements WHERE id=?").run(id);
  }
  return retired;
}

export interface ArchiveCollectionMeasurement {
  collection: string;
  logicalRows: number;
  coldRows: number;
  hotBytes: number;
  compatibilityBytes: number;
  liveArchiveBytes: number;
  supersededRows: number;
  supersededBytes: number;
  eligibleRows: number;
  eligibleBytes: number;
  highWaterRows: number;
}

/** Read-only, including before the upgrade is installed. Payload bytes count a
 * logical cold row once; compatibility bytes describe a separate physical copy. */
export function archiveRetirementReport(db: Database, databaseIdentity: string | null, now = Date.now(), batchSize = RETIREMENT_BATCH) {
  return db.transaction(() => {
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const totals = tables.has("registry_archive_retirement_totals")
      ? db.query("SELECT collection,retired,bytes FROM registry_archive_retirement_totals ORDER BY collection").all() : [];
    const observed = tables.has("registry_archive_retirements")
      ? db.query("SELECT COUNT(*) AS rows,COALESCE(SUM(bytes),0) AS bytes FROM registry_archive_retirements").get() : { rows: 0,bytes: 0 };
    const collections = db.query<ArchiveCollectionMeasurement, []>(`WITH
      names AS (SELECT collection FROM registry_rows UNION SELECT collection FROM registry_archive),
      archive AS (
        SELECT a.collection,
          COALESCE(SUM(length(CAST(a.value_json AS BLOB))) FILTER (WHERE NOT (${UNMAPPED_ARCHIVE})),0) AS liveArchiveBytes,
          COUNT(*) FILTER (WHERE ${UNMAPPED_ARCHIVE}) AS supersededRows,
          COALESCE(SUM(length(CAST(a.value_json AS BLOB))) FILTER (WHERE ${UNMAPPED_ARCHIVE}),0) AS supersededBytes,
          COUNT(*) FILTER (WHERE ${UNMAPPED_ARCHIVE} AND ${BELOW_HIGH_WATER}) AS eligibleRows,
          COALESCE(SUM(length(CAST(a.value_json AS BLOB))) FILTER (WHERE ${UNMAPPED_ARCHIVE} AND ${BELOW_HIGH_WATER}),0) AS eligibleBytes
        FROM registry_archive a GROUP BY a.collection
      )
      SELECT n.collection,
        (SELECT COUNT(*) FROM registry_rows r WHERE r.collection=n.collection) AS logicalRows,
        (SELECT COUNT(*) FROM registry_cold c WHERE c.collection=n.collection) AS coldRows,
        (SELECT COALESCE(SUM(length(CAST(r.value_json AS BLOB))),0) FROM registry_hot_rows r WHERE r.collection=n.collection) AS hotBytes,
        (SELECT COALESCE(SUM(length(CAST(r.value_json AS BLOB))),0) FROM registry_rows r JOIN registry_cold c USING(collection,row_key) WHERE r.collection=n.collection) AS compatibilityBytes,
        COALESCE(a.liveArchiveBytes,0) AS liveArchiveBytes,
        COALESCE(a.supersededRows,0) AS supersededRows,
        COALESCE(a.supersededBytes,0) AS supersededBytes,
        COALESCE(a.eligibleRows,0) AS eligibleRows,
        COALESCE(a.eligibleBytes,0) AS eligibleBytes,
        COALESCE(a.supersededRows-a.eligibleRows,0) AS highWaterRows
      FROM names n LEFT JOIN archive a USING(collection) ORDER BY n.collection`).all();
    // Archive IDs identify immutable versions within this file. Hash the
    // reviewed catch-up set in order without materializing its rows in memory.
    // Compress consecutive IDs only. Gaps include protected versions.
    const ranges: IdRange[] = [];
    const catchUp = crypto.createHash("sha256");
    for (const { id } of db.query<{ id: string }, []>(`SELECT CAST(a.id AS TEXT) AS id
      FROM registry_archive a WHERE ${UNMAPPED_ARCHIVE} AND ${BELOW_HIGH_WATER} ORDER BY a.id`).iterate()) {
      const version = Number(id);
      if (!Number.isSafeInteger(version) || version <= 0) throw new Error("unsupported archive version");
      const tail = ranges.at(-1);
      if (tail && tail[1] + 1 === version) tail[1] = version;
      else ranges.push([version,version]);
      catchUp.update(id).update("\n");
    }
    const cutoff = new Date(now - 7*24*60*60_000).toISOString();
    const B1 = db.query(`SELECT COUNT(*) AS rows,COALESCE(SUM(length(CAST(value_json AS BLOB))),0) AS bytes
      FROM registry_records WHERE collection='heldDeliveries'
      AND (json_extract(value_json,'$.state')='delivered' OR (json_extract(value_json,'$.state')='failed'
        AND substr(COALESCE(json_extract(value_json,'$.error'),''),1,?) != ?))
      AND julianday(COALESCE(json_extract(value_json,'$.deliveredAt'),json_extract(value_json,'$.createdAt')))<julianday(?)`).get(MIGRATION_DELIVERY_CANCELLATION_PREFIX.length,MIGRATION_DELIVERY_CANCELLATION_PREFIX,cutoff);
    const B2 = db.query(`SELECT COUNT(*) AS rows,COALESCE(SUM(length(CAST(json_extract(value_json,'$.evidenceText') AS BLOB))),0) AS bytes
      FROM registry_records WHERE collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState')='delivered'
      AND julianday(json_extract(value_json,'$.settledAt'))<julianday(?)`).get(cutoff);
    const pragma = (name: string) => Object.values(db.query(`PRAGMA ${name}`).get() as Record<string,number>)[0]!;
    const report = { category: "A", scope: "listed-versions", ranges, graceMs: RETIREMENT_GRACE_MS, batchSize, cycleBatches: RETIREMENT_CYCLE_BATCHES,
      collections, observed, retired: totals, B1, B2, catchUpDigest: catchUp.digest("hex"),
      pages: { pageSize: pragma("page_size"), allocated: pragma("page_count"), free: pragma("freelist_count") },
      backup: "Hourly backup is a full VACUUM INTO; no incremental backup is implemented. Payload bytes are not backup write bytes." };
    return { ...report, digest: reportDigest(databaseIdentity,report) };
  })();
}
