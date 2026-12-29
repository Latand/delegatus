import type { Database } from "bun:sqlite";
import { installArchiveRetirement } from "./registryArchiveRetirement";
import { installRegistryEndings } from "./registryEndings";

/* Identity comes from the indexed cold mapping, and the archive version must
   carry the same identity. The equalities let a field lookup start from the
   archive's expression indexes (`registry_archive_operation` and the rest) and
   confirm each hit through the mapping's full primary key; without them an
   operation-id lookup walked every cold row of its collection (#2761). */
export const RECORDS_VIEW = `CREATE VIEW registry_records AS
  SELECT collection,row_key,value_json,row_order FROM registry_hot_rows
  UNION ALL SELECT c.collection,c.row_key,a.value_json,a.row_order
  FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id AND a.collection=c.collection AND a.row_key=c.row_key`;

/* The conserving form for a mapping whose archive version names another row.
   Only damage produces one; it stays readable under the identity its mapping
   gives it, at the cost of collection-wide field lookups. */
const MAPPED_RECORDS_VIEW = `CREATE VIEW registry_records AS
  SELECT collection,row_key,value_json,row_order FROM registry_hot_rows
  UNION ALL SELECT c.collection,c.row_key,a.value_json,a.row_order
  FROM registry_cold c JOIN registry_archive a ON a.id=c.archive_id`;

/** Every row of one collection (`?1`) with its payload, in collection order.
 * `ORDER BY` over the view sorts its union as a whole, so SQLite wrote every
 * payload to a temporary file twice: 139 MB for each read of 38,000
 * conversations. As one compound statement each half streams from its own order
 * index and SQLite merges the two. The archive is walked in order and most of
 * its versions are superseded, so the mapping is looked up by version id, which
 * the order index already carries; unary `+` keeps the two identity checks from
 * choosing the primary key, which would read every superseded payload.
 * A damaged mapping keeps the conserving view, and its sort. */
export function orderedRecordsSql(source: string, view: string | undefined): string {
  if (source !== "registry_records" || view !== RECORDS_VIEW)
    return `SELECT row_key,value_json,row_order FROM ${source} WHERE collection=?1 ORDER BY row_order`;
  return `SELECT row_key,value_json,row_order FROM registry_hot_rows WHERE collection=?1
    UNION ALL SELECT c.row_key,a.value_json,a.row_order FROM registry_archive a CROSS JOIN registry_cold c
    ON c.archive_id=a.id AND +c.collection=a.collection AND +c.row_key=a.row_key
    WHERE a.collection=?1 ORDER BY row_order`;
}

/** An exhaustive handoff read requires every cold row to be reachable by
 * its indexed identity, including mappings installed after the last open. */
export function registryHandoffViewComplete(db: Database): boolean {
  const read = db.query<{ sql: string }, [string]>("SELECT sql FROM sqlite_schema WHERE name=?");
  if (read.get("registry_records")?.sql !== RECORDS_VIEW) return false;
  return !db.query(`SELECT 1 FROM registry_cold c LEFT JOIN registry_archive a ON a.id=c.archive_id
    WHERE a.id IS NULL OR a.collection IS NOT c.collection OR a.row_key IS NOT c.row_key LIMIT 1`).get();
}

/** Cold mappings whose archive version carries another identity. The indexed
    view would drop them, so their presence keeps the conserving view. */
export function malformedRegistryColdMappings(db: Database): number {
  return db.query<{ count: number }, []>(`SELECT COUNT(*) AS count FROM registry_cold c
    JOIN registry_archive a ON a.id=c.archive_id WHERE a.collection IS NOT c.collection OR a.row_key IS NOT c.row_key`).get()!.count;
}

/** Cold rows share the registry's transaction and backup boundary. registry_rows
 * keeps a compatibility copy for older processes during release handover;
 * current readers enumerate registry_hot_rows and fetch cold versions on demand.
 * Versions are immutable, so an already-held view can read that exact row.
 * Neither history nor launch idempotency has a time-based expiry. */
export function installRegistryArchive(db: Database): void {
  for (const statement of [
    `CREATE TABLE IF NOT EXISTS registry_archive (
      id INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL,
      row_key TEXT NOT NULL, value_json TEXT NOT NULL, row_order INTEGER NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS registry_cold (
      collection TEXT NOT NULL, row_key TEXT NOT NULL, archive_id INTEGER NOT NULL,
      PRIMARY KEY(collection, row_key), FOREIGN KEY(archive_id) REFERENCES registry_archive(id)
    )`,
    `CREATE VIEW IF NOT EXISTS registry_hot_rows AS SELECT r.* FROM registry_rows r
      WHERE NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection=r.collection AND c.row_key=r.row_key)`,
    `CREATE TABLE IF NOT EXISTS registry_changes (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, collection TEXT NOT NULL, row_key TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS registry_changes_collection_seq ON registry_changes(collection,seq)`,
    ...["registry_rows", "registry_cold"].flatMap(table => ["INSERT", "UPDATE", "DELETE"].map(event => {
      const row = event === "DELETE" ? "OLD" : "NEW";
      return `CREATE TRIGGER IF NOT EXISTS ${table}_changes_${event.toLowerCase()} AFTER ${event} ON ${table}
        BEGIN INSERT INTO registry_changes(collection,row_key) VALUES (${row}.collection,${row}.row_key); END`;
    })),
    ...["INSERT", "UPDATE", "DELETE"].map(event => {
      const row = event === "DELETE" ? "OLD" : "NEW";
      return `CREATE TRIGGER IF NOT EXISTS registry_meta_changes_${event.toLowerCase()} AFTER ${event} ON registry_meta
        BEGIN INSERT INTO registry_changes(collection,row_key) VALUES ('meta',${row}.key); END`;
    }),
    ...["INSERT","UPDATE","DELETE"].map(event => {
      const row = event === "DELETE" ? "OLD" : "NEW";
      return `CREATE TRIGGER IF NOT EXISTS registry_promote_cold_${event.toLowerCase()} AFTER ${event} ON registry_rows
        BEGIN DELETE FROM registry_cold WHERE collection=${row}.collection AND row_key=${row}.row_key; END`;
    }),
    `CREATE INDEX IF NOT EXISTS registry_archive_order ON registry_archive(collection,row_order)`,
    `CREATE INDEX IF NOT EXISTS registry_archive_key ON registry_archive(collection,row_key)`,
    // One immutable admission decision per MCP attempt. Keep just the
    // attested identities through archival, never a second launch payload.
    `CREATE TABLE IF NOT EXISTS registry_spawn_admissions (
      attempt TEXT PRIMARY KEY, dispatch TEXT, launch TEXT, conversation TEXT,
      CHECK ((launch IS NULL) = (conversation IS NULL))
    )`,
    `CREATE TRIGGER IF NOT EXISTS registry_spawn_admission AFTER INSERT ON registry_rows
      WHEN NEW.collection='receipts' AND json_extract(NEW.value_json,'$.clientAttemptId') GLOB 'mcp_spawn_*'
      BEGIN
        SELECT RAISE(ABORT,'spawn admission already closed') WHERE EXISTS (
          SELECT 1 FROM registry_spawn_admissions WHERE attempt=json_extract(NEW.value_json,'$.clientAttemptId')
            AND launch IS NOT NEW.row_key);
        INSERT INTO registry_spawn_admissions(attempt,dispatch,launch,conversation)
          VALUES(json_extract(NEW.value_json,'$.clientAttemptId'),json_extract(NEW.value_json,'$.mcpDispatchId'),
            NEW.row_key,json_extract(NEW.value_json,'$.conversationId'))
          ON CONFLICT(attempt) DO NOTHING;
      END`,
    ...["conversationId", "artifactPath", "clientAttemptId", "spawnCapabilityDigest", "parentConversationId", "state"].map(field =>
      `CREATE INDEX IF NOT EXISTS registry_archive_${field} ON registry_archive(collection,json_extract(value_json,'$.${field}'),row_order)`),
    `CREATE INDEX IF NOT EXISTS registry_archive_operation ON registry_archive(collection,json_extract(value_json,'$.command.operationId'),row_order)`,
    `CREATE INDEX IF NOT EXISTS registry_archive_launch ON registry_archive(collection,json_extract(value_json,'$.evidence.launchId'),row_order)`,
    `CREATE INDEX IF NOT EXISTS registry_archive_session ON registry_archive(collection,json_extract(value_json,'$.key.sessionId'),row_order)`,
    `CREATE INDEX IF NOT EXISTS registry_archive_status ON registry_archive(collection,json_extract(value_json,'$.status'),row_order)`,
    `CREATE INDEX IF NOT EXISTS registry_archive_retired_host_cut
      ON registry_archive(json_extract(value_json,'$.updatedAt'),row_order)
      WHERE collection='entries' AND json_extract(value_json,'$.hostExitProcess.pid') IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS registry_hot_retired_host_cut
      ON registry_rows(json_extract(value_json,'$.updatedAt'),row_order)
      WHERE collection='entries' AND json_extract(value_json,'$.hostExitProcess.pid') IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS registry_hot_operation ON registry_rows(collection,json_extract(value_json,'$.structuredHostOperationId'))`,
    `CREATE TRIGGER IF NOT EXISTS registry_archive_immutable_update BEFORE UPDATE ON registry_archive
      BEGIN SELECT RAISE(ABORT,'registry archive versions are immutable'); END`,
    `CREATE TRIGGER IF NOT EXISTS registry_archive_immutable_delete BEFORE DELETE ON registry_archive
      BEGIN SELECT RAISE(ABORT,'registry archive versions have no expiry'); END`,
    ...["INSERT", "UPDATE", "DELETE"].map(event => {
      const row = event === "DELETE" ? "OLD" : "NEW";
      return `CREATE TRIGGER IF NOT EXISTS registry_cold_grant_${event.toLowerCase()} AFTER ${event} ON registry_cold
        WHEN ${row}.collection IN ('entries','receipts','conversations','lineageEdges')
        BEGIN INSERT INTO registry_grant_changes(collection,row_key) VALUES (${row}.collection,${row}.row_key); END`;
    }),
  ]) db.run(statement);
  // Select identity from the indexed cold mapping. Selecting it from the archive
  // makes SQLite scan every cold row for each keyed read, including misses.
  // Upgrade existing installations atomically; no stored payload is rewritten.
  db.transaction(() => {
    const installed = db.query<{ sql: string }, []>(
      "SELECT sql FROM sqlite_master WHERE type='view' AND name='registry_records'",
    ).get();
    /* Archive passes only write well-formed mappings, so an installed indexed
       view stays. Any other view is checked, and rechecked on every boot while
       damage keeps the conserving form. */
    if (installed?.sql === RECORDS_VIEW) return;
    const malformed = malformedRegistryColdMappings(db);
    const wanted = malformed ? MAPPED_RECORDS_VIEW : RECORDS_VIEW;
    if (malformed) console.warn(`[registry] ${malformed} cold mapping(s) name an archive version of another row; keyed field lookups stay collection-wide`);
    if (installed?.sql === wanted) return;
    db.run("DROP VIEW IF EXISTS registry_records");
    db.run(wanted);
  }).immediate();
  installRegistryEndings(db);
  installArchiveRetirement(db);
}

/* Each archivable collection's own test, in the order the pass reads them.
   `intentOwned` says whether a hot conversation still names the intent in `r`. */
const archiveCandidateBranches = (intentOwned: string) => [
  `(collection='entries' AND json_extract(value_json,'$.status')='dead'
    AND json_extract(value_json,'$.host') IS NULL
    AND json_extract(value_json,'$.structuredHost.process') IS NULL
    AND json_extract(value_json,'$.claimOwner') IS NULL
    AND json_extract(value_json,'$.pendingAction') IS NULL
    AND COALESCE(json_array_length(value_json,'$.structuredTerminationSurvivors'),0)=0)`,
  `(collection='receipts' AND json_extract(value_json,'$.state') IN ('completed','failed','conflicted')
    AND json_extract(value_json,'$.queuedPinnedSpawn') IS NULL
    AND NOT EXISTS (SELECT 1 FROM registry_hot_rows e WHERE e.collection='entries'
      AND json_extract(e.value_json,'$.structuredHostOperationId')=+r.row_key
      AND (json_extract(e.value_json,'$.status')!='dead' OR json_extract(e.value_json,'$.structuredHost.process') IS NOT NULL
        OR json_extract(e.value_json,'$.host') IS NOT NULL OR json_extract(e.value_json,'$.claimOwner') IS NOT NULL
        OR json_extract(e.value_json,'$.pendingAction') IS NOT NULL))
    AND NOT EXISTS (SELECT 1 FROM registry_hot_rows e WHERE e.collection='entries'
      AND e.row_key=json_extract(r.value_json,'$.key.engine')||':'||json_extract(r.value_json,'$.key.sessionId')
      AND (json_extract(e.value_json,'$.status')!='dead' OR json_extract(e.value_json,'$.structuredHost.process') IS NOT NULL
        OR json_extract(e.value_json,'$.host') IS NOT NULL OR json_extract(e.value_json,'$.claimOwner') IS NOT NULL
        OR json_extract(e.value_json,'$.pendingAction') IS NOT NULL)))`,
  `(collection='conversations'
    AND json_extract(value_json,'$.migration') IS NULL
    AND json_extract(value_json,'$.reconfigure') IS NULL
    AND json_extract(value_json,'$.switchHold') IS NULL
    AND COALESCE(json_extract(value_json,'$.turn.state'),'unknown') IN ('unknown','idle','terminal')
    AND NOT EXISTS (SELECT 1 FROM json_each(r.value_json,'$.generations') g
      CROSS JOIN registry_hot_rows e ON e.collection='entries'
        AND e.row_key=json_extract(r.value_json,'$.engine')||':'||json_extract(g.value,'$.id'))
    AND NOT EXISTS (SELECT 1 FROM registry_hot_rows d WHERE d.collection='heldDeliveries'
      AND json_extract(d.value_json,'$.conversationId')=+r.row_key
      AND json_extract(d.value_json,'$.state') NOT IN ('delivered','failed','cancelled','superseded'))
    AND NOT EXISTS (SELECT 1 FROM registry_hot_rows s WHERE s.collection='receipts'
      AND json_extract(s.value_json,'$.conversationId')=+r.row_key
      AND json_extract(s.value_json,'$.state') NOT IN ('completed','failed','conflicted')))`,
  `(collection IN ('lineageEdges','memberships') AND EXISTS (
    SELECT 1 FROM registry_cold c WHERE c.collection='conversations' AND c.row_key=r.row_key))`,
  /* A stopped intent whose sweep still has opt-outs to write stays hot: the
     sweep and the readers that honour its decision find it by enumeration. */
  `(collection='migrationIntents' AND json_extract(value_json,'$.state') IN ('complete','stopped')
    AND json_extract(value_json,'$.stopSweep') IS NULL
    AND NOT ${intentOwned})`,
  `(collection='heldDeliveries' AND json_extract(value_json,'$.state') IN ('delivered','failed','cancelled','superseded'))`,
  `(collection='deliveryOperationOwners' AND json_extract(value_json,'$.terminalState') IN ('delivered','failed'))`,
] as const;

/* The confirmation of one preselected row, under the lock. */
const ARCHIVE_CANDIDATE_BRANCHES = archiveCandidateBranches(`EXISTS (SELECT 1 FROM registry_hot_rows c WHERE c.collection='conversations'
      AND json_extract(c.value_json,'$.migration.intentId')=+r.row_key)`);

export type ArchiveCandidate = { collection: string; row_key: string };

// Unary + removes the outer TEXT affinity without changing its value. SQLite
// can then use the JSON expression indexes for the correlated identity reads.
// CROSS JOIN keeps each generation ahead of its primary-key entry lookup.
/* One pass per collection, each over the hot rows alone. A single predicate
   over every row kept SQLite from using the collection indexes across the
   disjunction; it parsed every payload, holding the write lock for 0.7 s per
   reaper cycle whether or not anything moved (#2761). The collections are
   disjoint, so the union selects exactly what the disjunction did.

   `registry_rows` keeps a copy of every archived row, and a branch that
   started from a field index visited those copies before it asked whether a
   row is hot: a search that found nothing still read the payload of the whole
   archive on every reaper cycle. The hot keys are found first, from the two
   primary keys, and each branch reads only those rows. A settled intent that
   a live conversation still names stays hot for as long as that conversation
   does; the intents hot conversations name are read once for the same reason,
   where each such intent searched every conversation's copy. */
export const ARCHIVE_CANDIDATES = `WITH hot(hot_collection,hot_key) AS MATERIALIZED (
    SELECT x.collection,x.row_key FROM registry_rows x
    WHERE NOT EXISTS (SELECT 1 FROM registry_cold c WHERE c.collection=x.collection AND c.row_key=x.row_key)),
  owned(intent_id) AS MATERIALIZED (
    SELECT DISTINCT json_extract(o.value_json,'$.migration.intentId') FROM hot CROSS JOIN registry_rows o
      ON o.collection=hot_collection AND o.row_key=hot_key
    WHERE hot_collection='conversations' AND json_extract(o.value_json,'$.migration.intentId') IS NOT NULL)
  SELECT collection,row_key FROM (${archiveCandidateBranches("EXISTS (SELECT 1 FROM owned WHERE intent_id=+r.row_key)").map(branch =>
  `SELECT r.collection,r.row_key,r.row_order FROM hot CROSS JOIN registry_rows r
      ON r.collection=hot_collection AND r.row_key=hot_key WHERE ${branch}`).join("\n    UNION ALL ")})
    ORDER BY row_order LIMIT ?`;

/**
 * The rows the next pass would move, read without the write lock. Finding
 * them scans the hot rows of every archivable collection, a tenth of a second
 * over a long-lived registry and several times that on a loaded machine; run
 * inside the pass it held the write lock that long, and every writer of the
 * registry waited synchronously behind it (#2761). The pass confirms each
 * under the lock, by key.
 */
export function archiveCandidates(db: Database, limit: number): ArchiveCandidate[] {
  return db.query<ArchiveCandidate, [number]>(ARCHIVE_CANDIDATES).all(limit);
}

/** Cap the candidates from each disjoint collection before the final merge.
 * The maintenance sidecar cannot keep a temporary index of all hot keys. */
export function boundedArchiveCandidates(db: Database, limit: number): ArchiveCandidate[] {
  const branches = ARCHIVE_CANDIDATE_BRANCHES.map(predicate => `
    SELECT * FROM (SELECT collection,row_key,row_order FROM registry_hot_rows r
      WHERE ${predicate} ORDER BY row_order,row_key LIMIT ?1)`);
  return db.query<ArchiveCandidate, [number]>(`SELECT collection,row_key FROM (
    ${branches.join(" UNION ALL ")}
  ) ORDER BY row_order,collection,row_key LIMIT ?1`).all(limit);
}

/** Move only terminal evidence. Unknown or outstanding work stays hot; keyed
 * readers still see every row through registry_records. The pass is bounded
 * and is invoked by the existing hygiene owner, never by opening a reader.
 *
 * `preselected` are candidates read before the lock was taken: each is moved
 * only if it is still archivable now, so a row another writer revived in
 * between stays hot. Without it the pass selects under the lock.
 */
export function archiveInactiveRegistryRows(db: Database, limit: number, preselected?: readonly ArchiveCandidate[]): number {
  db.run(`CREATE TEMP TABLE IF NOT EXISTS registry_archive_candidates (
    collection TEXT NOT NULL,row_key TEXT NOT NULL,PRIMARY KEY(collection,row_key))`);
  db.run("DELETE FROM registry_archive_candidates");
  if (preselected) {
    const confirm = db.query(`INSERT OR IGNORE INTO registry_archive_candidates
      SELECT collection,row_key FROM registry_hot_rows r WHERE r.collection=?1 AND r.row_key=?2
        AND (${ARCHIVE_CANDIDATE_BRANCHES.join("\n        OR ")})`);
    for (const row of preselected.slice(0,limit)) confirm.run(row.collection,row.row_key);
  } else db.run(`INSERT INTO registry_archive_candidates ${ARCHIVE_CANDIDATES}`, [limit]);
  const rows = db.query<{ collection: string; row_key: string }, []>(
    "SELECT collection,row_key FROM registry_archive_candidates").all();
  for (const row of rows) {
    const archived = db.query<{ id: number }, [string,string]>(
      "INSERT INTO registry_archive(collection,row_key,value_json,row_order) SELECT collection,row_key,value_json,row_order FROM registry_rows WHERE collection=? AND row_key=? RETURNING id")
      .get(row.collection,row.row_key)!;
    db.query("INSERT INTO registry_cold(collection,row_key,archive_id) VALUES (?,?,?)")
      .run(row.collection,row.row_key,archived.id);
  }
  return rows.length;
}
