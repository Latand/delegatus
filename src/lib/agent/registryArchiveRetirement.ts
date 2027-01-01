import type { Database } from "bun:sqlite";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { MIGRATION_DELIVERY_CANCELLATION_PREFIX } from "@/lib/accounts/migration/intentLiveness";
import { writeTextDurably } from "@/lib/state/durableJson";
import { databaseSwapInProgress, databaseFileIdentity } from "@/lib/state/currentDatabase";

export const RETIREMENT_GRACE_MS = 60 * 60_000;
export const RETIREMENT_OBSERVE_IDS = 2_000;
export const RETIREMENT_BATCH = 250;
export const RETIREMENT_CYCLE_BATCHES = 4;
/** Gap between the approval command's writer transactions. A waiting store
 * writer asks again about every 5 ms, so each gap has room for several. */
export const RETIREMENT_PAGE_PAUSE_MS = 25;

/** Retained: every reachable reservation, owner, receipt, custody/journal
 * receipt, unresolved switch, pending send, uncertain delivery, compatibility
 * copy and collection order high-water mark. No age expiry applies to them.
 * Any mapping (including a damaged identity) fences its archive version. */
const BELOW_HIGH_WATER = "a.row_order < (SELECT MAX(r.row_order) FROM registry_rows r WHERE r.collection=a.collection)";
const UNMAPPED_ARCHIVE = "a.id NOT IN (SELECT archive_id FROM registry_cold)";
export const SUPERSEDED_ARCHIVE = `NOT EXISTS (SELECT 1 FROM registry_cold c INDEXED BY registry_cold_archive WHERE c.archive_id=a.id)
  AND ${BELOW_HIGH_WATER}`;
export const GUARDED_ARCHIVE_DELETE = `CREATE TRIGGER registry_archive_immutable_delete BEFORE DELETE ON registry_archive
  WHEN NOT EXISTS (SELECT 1 FROM registry_archive_decision d JOIN registry_archive_members m
    ON m.generation=d.generation WHERE d.singleton=1 AND m.id=OLD.id AND m.observed_at=-1)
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
  db.run(`CREATE TABLE IF NOT EXISTS registry_archive_decision (
    singleton INTEGER PRIMARY KEY CHECK(singleton=1),generation TEXT NOT NULL,marker TEXT NOT NULL)`);
  db.run(`CREATE TABLE IF NOT EXISTS registry_archive_members (
    generation TEXT NOT NULL,id INTEGER NOT NULL,fingerprint TEXT NOT NULL,bytes INTEGER NOT NULL,
    observed_at INTEGER,PRIMARY KEY(generation,id)) WITHOUT ROWID`);
  db.run(`CREATE INDEX IF NOT EXISTS registry_archive_members_due ON registry_archive_members(generation,observed_at,id)`);
  const installed = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_delete'").get();
  if (installed?.sql !== GUARDED_ARCHIVE_DELETE) {
    db.run("DROP TRIGGER IF EXISTS registry_archive_immutable_delete");
    db.run(GUARDED_ARCHIVE_DELETE);
  }
}

type IdRange = [first: number, last: number];
type Member = { id: number; fingerprint: string; bytes: number };
type Version = { version: string; collection: Uint8Array; keyBytes: Uint8Array; position: string; payload: Uint8Array };
const fields = `CAST(a.id AS TEXT) AS version, CAST(a.collection AS BLOB) AS collection,
  CAST(a.row_key AS BLOB) AS keyBytes, CAST(a.row_order AS TEXT) AS position, CAST(a.value_json AS BLOB) AS payload`;

function member(row: Version): Member {
  const id = Number(row.version);
  if (!Number.isSafeInteger(id) || id <= 0) throw new Error("unsupported archive version");
  const hash = crypto.createHash("sha256").update(JSON.stringify([row.version,row.position]));
  for (const bytes of [row.collection,row.keyBytes,row.payload]) hash.update(String(bytes.length)+":").update(bytes);
  return { id, fingerprint: hash.digest("hex"), bytes: row.payload.length };
}

function sha256Json(value: unknown) {
  return crypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Exactly what an approval authorises. Live measurements stay in the printed
 * report: a serving registry changes them between any two readings, so binding
 * one would refuse every approval. */
type ApprovalTerms = {
  databaseIdentity: string | null; category: string; scope: string; ranges: IdRange[];
  /** Digest of every eligible record's fingerprint, in ID order. */
  catchUpDigest: string;
  predecessor: string | null; batchSize: number; graceMs: number;
};

function approvalDigest({ databaseIdentity,category,scope,ranges,catchUpDigest,predecessor,batchSize,graceMs }: ApprovalTerms) {
  return sha256Json({ databaseIdentity,category,scope,ranges,catchUpDigest,predecessor,batchSize,graceMs });
}

export const retirementApprovalFile = (filename: string) => path.join(path.dirname(filename), "registry-archive-retirement.json");
type Decision = { generation: string; marker: string };
export type RetirementApproval = { generation: string; digest: string; batchSize: number; databaseIdentity: string; active: boolean };

function markerText(filename: string) {
  let fd: number | undefined;
  try {
    fd = fs.openSync(retirementApprovalFile(filename),"r");
    if (fs.fstatSync(fd).size > 1024) return "oversized legacy approval";
    return fs.readFileSync(fd,"utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function decision(db: Database) {
  return db.query<Decision, []>("SELECT generation,marker FROM registry_archive_decision WHERE singleton=1").get();
}

function predecessor(db: Database) {
  return sha256Json([decision(db),markerText(db.filename)]);
}

/** Only a matching pair is usable. A crash between rename and commit or a
 * restore of an earlier SQLite image leaves retirement disabled. */
export function retirementApproval(db: Database): RetirementApproval | null {
  const text = markerText(db.filename);
  if (!text || text.length > 1024) return null;
  let grant: RetirementApproval;
  try { grant = JSON.parse(text); } catch { return null; }
  if (!grant || grant.active !== true || typeof grant.generation !== "string" || !grant.generation
    || !/^[a-f0-9]{64}$/.test(grant.digest) || !Number.isInteger(grant.batchSize)
    || grant.batchSize < 1 || grant.batchSize > RETIREMENT_BATCH
    || grant.databaseIdentity !== databaseFileIdentity(db.filename)) return null;
  const current = decision(db);
  return current && current.marker === text && current.generation === grant.generation ? grant : null;
}

/** Stage unreachable rows in short transactions. Only the final compare and
 * swap can expose them. An interrupted or losing command cannot resume itself.
 * Runs in the command's own process: it sleeps synchronously between pages. */
export function publishRetirement(db: Database, reviewed: string | null, now = Date.now(), batchSize = RETIREMENT_BATCH,
  identity = databaseFileIdentity(db.filename)) {
  return prepareRetirementDecision(db,reviewed,now,batchSize,identity)();
}

export function prepareRetirementDecision(db: Database, reviewed: string | null, now: number, batchSize = RETIREMENT_BATCH,
  identity = databaseFileIdentity(db.filename)) {
  if (db.inTransaction) throw new Error("decision requires a separate transaction");
  if (!identity || databaseFileIdentity(db.filename) !== identity || databaseSwapInProgress(db.filename)) throw new Error("registry unavailable");
  if (!db.query("SELECT 1 FROM sqlite_master WHERE name='registry_archive_decision'").get()) {
    throw new Error("retirement schema upgrade required; request a fresh dry run after upgrade");
  }
  const before = predecessor(db);
  const generation = crypto.randomUUID();
  const members: Member[] = [];
  const report = reviewed === null ? null : archiveRetirementReport(db,identity,now,batchSize,members);
  if (report && report.digest !== reviewed) throw new Error("report digest changed; request a fresh dry run and approval");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > RETIREMENT_BATCH) throw new Error("invalid batch size");
  const check = () => {
    if (databaseFileIdentity(db.filename) !== identity || databaseSwapInProgress(db.filename)
      || predecessor(db) !== before || (report && report.predecessor !== before)) throw new Error("registry decision changed; request a fresh dry run");
  };
  const stage = db.transaction((start: number) => {
    check();
    const insert = db.query("INSERT INTO registry_archive_members(generation,id,fingerprint,bytes) VALUES (?,?,?,?)");
    for (const row of members.slice(start,start+RETIREMENT_BATCH)) insert.run(generation,row.id,row.fingerprint,row.bytes);
  });
  // Without a gap the next page retakes the writer lock at once, and the
  // serving process waits through many pages for its turn.
  for (let start=0;start<members.length;start+=RETIREMENT_BATCH) {
    stage.immediate(start);
    Bun.sleepSync(RETIREMENT_PAGE_PAUSE_MS);
  }
  const grant: RetirementApproval = { generation,digest: reviewed ?? "",batchSize,databaseIdentity: identity,active: report !== null };
  // Capture only generations already present before the CAS. A successful
  // decision fences all of their producers. Never sweep a later publisher's
  // staging rows, even if it starts immediately after we release the lock.
  const next = db.query<{ generation:string },[string]>(
    "SELECT generation FROM registry_archive_members WHERE generation>? ORDER BY generation LIMIT 1",
  );
  const obsolete: string[] = [];
  for (let row = next.get(""); row; row = next.get(row.generation)) {
    if (row.generation !== generation) obsolete.push(row.generation);
  }
  const commit = db.transaction(() => {
    check();
    db.query("INSERT OR REPLACE INTO registry_archive_decision VALUES (1,?,?)").run(generation,JSON.stringify(grant));
    writeTextDurably(retirementApprovalFile(db.filename),JSON.stringify(grant));
    return report;
  });
  return () => {
    if (db.inTransaction) throw new Error("decision requires a separate transaction");
    const result = commit.immediate();
    try {
      const prune = db.transaction((old: string) => {
        if (databaseFileIdentity(db.filename) !== identity || databaseSwapInProgress(db.filename)
          || decision(db)?.generation !== generation) return 0;
        const page = db.query<{ id:number },[string,number]>(
          "SELECT id FROM registry_archive_members WHERE generation=? ORDER BY id LIMIT ?",
        ).all(old,RETIREMENT_BATCH);
        const remove = db.query("DELETE FROM registry_archive_members WHERE generation=? AND id=?");
        for (const { id } of page) remove.run(old,id);
        return page.length;
      });
      for (const old of obsolete) {
        do Bun.sleepSync(RETIREMENT_PAGE_PAUSE_MS);
        while (prune.immediate(old) === RETIREMENT_BATCH);
      }
    } catch (error) {
      // The decision is durable. Interrupted bookkeeping is unreachable and
      // will be collected by a later successful decision.
      console.warn("retirement decision committed, inactive membership cleanup deferred",error);
    }
    return result;
  };
}

export interface RetirementObservation {
  generation: string;
  rows: Member[];
}

const queue = "registry_archive_members INDEXED BY registry_archive_members_due";
export function retirementDue(db: Database, generation: string, now: number) {
  return Boolean(db.query(`SELECT 1 FROM ${queue} WHERE generation=? AND observed_at BETWEEN 0 AND ? LIMIT 1`)
    .get(generation,now-RETIREMENT_GRACE_MS));
}

export function observeSupersededArchive(db: Database, approval: RetirementApproval): RetirementObservation | undefined {
  const rows = db.query<Member,[string,number]>(`SELECT id,fingerprint,bytes FROM ${queue}
    WHERE generation=? AND observed_at IS NULL ORDER BY id LIMIT ?`).all(approval.generation,RETIREMENT_OBSERVE_IDS);
  if (!rows.length && !db.query(`SELECT 1 FROM ${queue} WHERE generation=? AND observed_at>=0 LIMIT 1`).get(approval.generation)) return;
  return { generation: approval.generation,rows };
}

/** The immutable digest travels with the observation. No timestamp from
 * another generation, including the old ID-only ledger, can authorize work. */
export function retireSupersededArchiveBatch(db: Database, approval: RetirementApproval, now: number, observation?: RetirementObservation, work = { observed:0,due:0 }): number {
  if (!db.inTransaction || !Number.isSafeInteger(now) || now<0) throw new Error("invalid retirement transaction or observation time");
  const trigger = db.query<{ sql: string }, []>("SELECT sql FROM sqlite_master WHERE name='registry_archive_immutable_delete'").get();
  if (trigger?.sql !== GUARDED_ARCHIVE_DELETE) throw new Error("registry archive retirement guard is not installed");
  const { generation } = approval;
  if (observation && generation !== observation.generation) return 0;
  const current = db.query<Version,[number]>(`SELECT ${fields} FROM registry_archive a WHERE a.id=? AND ${SUPERSEDED_ARCHIVE}`);
  const matches = (row: Member) => {
    const version = current.get(row.id);
    return version && member(version).fingerprint === row.fingerprint;
  };
  const discard = db.query("DELETE FROM registry_archive_members WHERE generation=? AND id=?");
  const observe = db.query("UPDATE registry_archive_members SET observed_at=? WHERE generation=? AND id=? AND fingerprint=? AND observed_at IS NULL");
  for (const row of observation?.rows.slice(0,RETIREMENT_OBSERVE_IDS) ?? []) {
    work.observed++;
    if (!observe.run(now,generation,row.id,row.fingerprint).changes) continue;
    if (!matches(row)) discard.run(generation,row.id);
  }
  const due = db.query<Member,[string,number,number]>(`SELECT id,fingerprint,bytes FROM ${queue}
    WHERE generation=? AND observed_at BETWEEN 0 AND ? ORDER BY observed_at,id LIMIT ?`).all(generation,now-RETIREMENT_GRACE_MS,approval.batchSize);
  let retired = 0;
  for (const row of due) {
    work.due++;
    if (matches(row)) {
      db.query("UPDATE registry_archive_members SET observed_at=-1 WHERE generation=? AND id=?").run(generation,row.id);
      const removed = db.query<{ collection: string; bytes: number }, [number]>(`DELETE FROM registry_archive AS a
        WHERE a.id=? AND ${SUPERSEDED_ARCHIVE} RETURNING collection,length(CAST(value_json AS BLOB)) AS bytes`).get(row.id);
      if (!removed) throw new Error("archive retirement refused");
      db.query(`INSERT INTO registry_archive_retirement_totals(collection,retired,bytes) VALUES (?,1,?)
        ON CONFLICT(collection) DO UPDATE SET retired=retired+1,bytes=bytes+excluded.bytes`).run(removed.collection,removed.bytes);
      retired++;
    }
    discard.run(generation,row.id);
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
export function archiveRetirementReport(db: Database, databaseIdentity: string | null, now = Date.now(), batchSize = RETIREMENT_BATCH, members?: Member[]) {
  return db.transaction(() => {
    const tables = new Set(db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name));
    const totals = tables.has("registry_archive_retirement_totals")
      ? db.query<{collection:string;retired:number;bytes:number},[]>(
        "SELECT collection,retired,bytes FROM registry_archive_retirement_totals ORDER BY collection").all() : [];
    const upgraded = tables.has("registry_archive_decision") && tables.has("registry_archive_members");
    const previous = upgraded ? predecessor(db) : null;
    const active = upgraded ? retirementApproval(db) : null;
    const observed = active ? db.query(`SELECT COUNT(*) AS rows,COALESCE(SUM(bytes),0) AS bytes
      FROM registry_archive_members WHERE generation=? AND observed_at>=0`).get(active.generation) : { rows: 0,bytes: 0 };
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
    const ranges: IdRange[] = [];
    const catchUp = crypto.createHash("sha256");
    for (const row of db.query<Version, []>(`SELECT ${fields}
      FROM registry_archive a WHERE ${UNMAPPED_ARCHIVE} AND ${BELOW_HIGH_WATER} ORDER BY a.id`).iterate()) {
      const entry = member(row);
      members?.push(entry);
      const version = entry.id;
      const tail = ranges.at(-1);
      if (tail && tail[1] + 1 === version) tail[1] = version;
      else ranges.push([version,version]);
      catchUp.update(entry.fingerprint).update("\n");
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
    const report = { predecessor: previous, category: "A", scope: "listed-versions", ranges, graceMs: RETIREMENT_GRACE_MS, batchSize, cycleBatches: RETIREMENT_CYCLE_BATCHES,
      activeDigest: active?.digest ?? null, collections, observed, retired: totals, B1, B2, catchUpDigest: catchUp.digest("hex"),
      pages: { pageSize: pragma("page_size"), allocated: pragma("page_count"), free: pragma("freelist_count") },
      backup: "Hourly backup is a full VACUUM INTO; no incremental backup is implemented. Payload bytes are not backup write bytes." };
    return { ...report, digest: approvalDigest({ databaseIdentity,...report }) };
  })();
}

type RetirementSample = { sequence: number; waitMs: number; transactionMs: number; failed: boolean; observed: number; due: number; retired: number };
const samples: RetirementSample[] = [];
let sequence = 0;
export function recordRetirementSample(sample: Omit<RetirementSample,"sequence">) {
  const index = sequence % 1024;
  samples[index] = { sequence: ++sequence,...sample };
}

export function retirementDiagnostics(since = 0) {
  const records = samples.filter(row => row.sequence > since).sort((a,b) => a.sequence-b.sequence);
  const durations = records.map(row => row.transactionMs).sort((a,b) => a-b);
  return { sequence, records, dropped: Math.max(0,sequence-since-records.length),
    p99Ms: durations[Math.ceil(durations.length*0.99)-1] ?? null };
}

export function retirementSampleSequence() { return sequence; }
