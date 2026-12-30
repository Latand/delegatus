import type { Database } from "bun:sqlite";

/** Physical archive moves can lag behind settlement. Until then the row
 * stays in registry_rows, where a writer can still replace or remove it.
 * Only the first subsequent change matters to a reader holding an older cut.
 * The existing change journal owns the lifetime of those before-images. */
export const deliveryCollections = ["heldDeliveries", "deliveryOperationOwners", "receipts"] as const;
export type DeliveryCollection = typeof deliveryCollections[number];

export function deliveryCollection(name: string): name is DeliveryCollection {
  return deliveryCollections.some(collection => collection === name);
}

const kinds = deliveryCollections.map(name => `'${name}'`).join(",");

export function installDeliveryVersions(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS registry_delivery_before (
    collection TEXT NOT NULL, row_key TEXT NOT NULL, seq INTEGER NOT NULL, value_json TEXT NOT NULL,
    PRIMARY KEY(collection,row_key,seq))`);
  db.run("CREATE INDEX IF NOT EXISTS registry_delivery_before_seq ON registry_delivery_before(seq)");
  // INSERT OR REPLACE need not fire a DELETE trigger. Capture the old row
  // before conflict handling too. An UPSERT can reach both triggers.
  for (const event of ["INSERT", "UPDATE", "DELETE"]) {
    const row = event === "INSERT" ? "NEW" : "OLD";
    db.run(`CREATE TRIGGER IF NOT EXISTS registry_delivery_before_${event.toLowerCase()}
      BEFORE ${event} ON registry_rows WHEN ${row}.collection IN (${kinds})
      BEGIN
        INSERT INTO registry_delivery_before(collection,row_key,seq,value_json)
          SELECT collection,row_key,1+COALESCE((SELECT seq FROM sqlite_sequence WHERE name='registry_changes'),0),value_json
          FROM registry_rows WHERE collection=${row}.collection AND row_key=${row}.row_key
            AND CASE collection WHEN 'deliveryOperationOwners' THEN 1
              WHEN 'heldDeliveries' THEN json_extract(value_json,'$.state') IN ('delivered','failed','cancelled','superseded')
              ELSE json_extract(value_json,'$.state') IN ('completed','failed','conflicted') END
          ON CONFLICT DO NOTHING;
      END`);
  }
  db.run(`CREATE TRIGGER IF NOT EXISTS registry_delivery_before_expire AFTER DELETE ON registry_changes
    BEGIN DELETE FROM registry_delivery_before WHERE seq=OLD.seq; END`);
}

export const deliveryVersionObjects = ["registry_delivery_before", "registry_delivery_before_seq",
  "registry_delivery_before_insert", "registry_delivery_before_update", "registry_delivery_before_delete", "registry_delivery_before_expire"];

// Both branches are indexed seeks in one SQLite statement. A trimmed journal
// cannot prove an old cut, so require a fresh view as for a retired archive id.
export const deliveryVersionSql = `SELECT COALESCE(
  (SELECT value_json FROM registry_delivery_before WHERE collection=?1 AND row_key=?2 AND seq>?3 ORDER BY seq LIMIT 1),
  (SELECT value_json FROM registry_rows WHERE collection=?1 AND row_key=?2)) AS value_json
  WHERE COALESCE((SELECT MIN(seq) FROM registry_changes),0)<=?3+1
    AND COALESCE((SELECT MAX(seq) FROM registry_changes),0)>=?3`;

// Read flags with -> so that booleans inside and outside objects survive
// SQLite's JSON projection. Never include the request, error or launch plan.
function receiptFields(fields: string[]): string {
  return fields.map(field => `'${field}',value_json->'$.${field}'`).join(",");
}

export const receiptAdmissionSql = `json_object(${receiptFields([
  "launchId", "conversationId", "state", "artifactPath", "admissionOwner", "verifiedHost", "pane", "hostSetup", "purpose",
])})`;

export const receiptGrantSql = `json_object(${receiptFields([
  "launchId", "conversationId", "agentRole", "delegationDepth", "parentConversationId", "telegramSeatGrant",
  "key", "artifactPath", "cwd",
])},'launchProfile',json_object(
  'mcpServers',value_json->'$.launchProfile.mcpServers',
  'workspace',value_json->'$.launchProfile.workspace'
))`;

// A matching reservation takes precedence even if it reopened. Older owners
// sometimes carried only the settled reservation inside their own record.
const settledOwner = `coalesce((
    SELECT coalesce(json_extract(d.value_json,'$.state') IN ('delivered','failed'),0)
    FROM registry_rows d WHERE d.collection='heldDeliveries' AND d.row_key=json_extract(r.value_json,'$.deliveryId')
      AND CASE WHEN coalesce(json_extract(d.value_json,'$.command.operationId'),'') IN ('',0)
        THEN json_extract(d.value_json,'$.id') ELSE json_extract(d.value_json,'$.command.operationId') END=r.row_key
      AND json_extract(d.value_json,'$.requestDigest')=json_extract(r.value_json,'$.requestDigest')
  ),(
    json_extract(r.value_json,'$.terminalState') IN ('delivered','failed')
    OR (json_extract(r.value_json,'$.settledDelivery.id')=json_extract(r.value_json,'$.deliveryId')
      AND CASE WHEN coalesce(json_extract(r.value_json,'$.settledDelivery.command.operationId'),'') IN ('',0)
        THEN json_extract(r.value_json,'$.settledDelivery.id') ELSE json_extract(r.value_json,'$.settledDelivery.command.operationId') END=r.row_key
      AND json_extract(r.value_json,'$.settledDelivery.requestDigest')=json_extract(r.value_json,'$.requestDigest')
      AND json_extract(r.value_json,'$.settledDelivery.state') IN ('delivered','failed'))
  ))`;

/** Read the narrow dependencies of a settled row, leaving the payload in SQLite. */
export function deliveryHeaderSql(collection: DeliveryCollection, keyed: boolean): string {
  const predicate = collection === "deliveryOperationOwners"
    ? settledOwner
    : collection === "heldDeliveries"
      ? "json_extract(value_json,'$.state') IN ('delivered','failed','cancelled','superseded')"
      : "json_extract(value_json,'$.state') IN ('completed','failed','conflicted')";
  const operation = collection === "heldDeliveries"
    ? `CASE WHEN (json_type(value_json,'$.requestDigest')='text' AND json_extract(value_json,'$.requestDigest')!='')
        OR (json_type(value_json,'$.requestDigest') IS NOT 'text' AND json_type(value_json,'$.text')='text' AND json_extract(value_json,'$.text')!='')
        THEN CASE WHEN COALESCE(json_extract(value_json,'$.command.operationId'),'') IN ('',0)
          THEN json_extract(value_json,'$.id') ELSE json_extract(value_json,'$.command.operationId') END END` : "NULL";
  const claims = collection === "receipts"
    ? "CASE WHEN json_type(value_json,'$.launchProfile.mcpServers')='array' THEN json_extract(value_json,'$.launchProfile.mcpServers') END"
    : "NULL";
  // Capture the stored predicate before normalization can discard a legacy
  // pane. An empty session still permits a match by structured operation id.
  const host = collection === "receipts" ? `
    r.rowid AS host_order,
    CASE WHEN c.archive_id IS NULL AND json_extract(value_json,'$.state') IS NULL
      AND json_extract(value_json,'$.admissionOwner') IS NULL
      AND json_extract(value_json,'$.queuedPinnedSpawn') IS NULL THEN 1 ELSE 0 END AS legacy_unprojected,
    CASE WHEN c.archive_id IS NULL AND (json_extract(value_json,'$.verifiedHost.agent') IS NOT NULL
      OR json_extract(value_json,'$.pane.panePid') IS NOT NULL)
      THEN coalesce(json_extract(value_json,'$.key.engine')||':'||json_extract(value_json,'$.key.sessionId'),'')
    END AS host_session,` : "";
  // Visit compatibility keys too. Filtering them in WHERE could spend a
  // whole slice walking a long archived run before returning one live row.
  return `SELECT r.row_key,r.row_order,c.archive_id,${host}
    CASE WHEN c.archive_id IS NULL AND NOT coalesce((${predicate}),0) THEN value_json END AS value_json,
    CASE WHEN c.archive_id IS NULL THEN ${operation} END AS operation_id,
    CASE WHEN c.archive_id IS NULL THEN ${claims} END AS servers,
    CASE WHEN c.archive_id IS NULL THEN ${collection === "receipts" ? receiptAdmissionSql : "NULL"} END AS admission
    FROM registry_rows r LEFT JOIN registry_cold c ON c.collection=r.collection AND c.row_key=r.row_key
    WHERE r.collection='${collection}' ${keyed ? "AND r.row_key=?" : "ORDER BY r.row_order"}`;
}
