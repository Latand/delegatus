import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { checkoutDeployments } from "@/lib/selfUpdate/deployments";
import { join } from "node:path";
import type { Database } from "bun:sqlite";

import { statePath } from "@/lib/configDir";

import type { RuntimeOperationReceipt, RuntimeStartupOperationCursor, ViewerDeploymentStatus } from "./contracts";
import type { NativeQueueBinding, NativeQueueRecord } from "./nativeQueueContracts";
import { activeStartupOperation, startupPendingOperationPage } from "./startupOperationLedger";

export type DeploymentLedgerRead<T> =
  | { state: "ok"; value: T }
  | { state: "unreadable"; error: string };

const UNREADABLE_LEDGER = "deployment ledger is unreadable";

/**
 * A read-only view of the durable deployment ledger (#790).
 *
 * `deployment_status` reads the ledger over Viewer control HTTP, whose handler
 * asks the runtime host for a snapshot. That is fine ordinarily and is the whole
 * point of #777 — the read must not depend on the calling process holding a
 * socket. It deadlocks in exactly one place: the post-promotion health probe.
 * There the runtime host is synchronously awaiting `verify-promoted`, the probe's
 * MCP asks the promoted web surface for deployments, and that handler waits on
 * the very host that is waiting for the probe. A real deploy sat there for the
 * full 90-second budget with no events and was rolled back.
 *
 * The runtime host writes this table; reading it is therefore reading the same
 * source of truth one step earlier, without asking the writer anything. Opening
 * strictly read-only means this can never block the host, never take a write
 * lock, and never create the table if it is absent.
 */

export function runtimeJournalPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.LLV_RUNTIME_JOURNAL?.trim() || statePath("runtime-events.sqlite");
}

function openLedger(env: NodeJS.ProcessEnv = process.env): Database | null {
  /* Resolved when a read happens, as the other SQLite stores do. A static
     `bun:sqlite` import makes every route that reaches this file fail to load
     while `next build` collects route configuration outside Bun, which is how
     the seat tick diagnostics route broke the build (#1672). Outside Bun there
     is no ledger to read, and the caller reports that as unreadable. */
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) return null;
  try {
    return observeSqlite(new sqlite.Database(runtimeJournalPath(env), { readonly: true, create: false }), "deployment-ledger");
  } catch {
    /* No journal on this host, or it is not readable from here. The caller
       reports that as unreadable rather than as an empty ledger. */
    return null;
  }
}

function openViewerLedger(directory: string): Database | null {
  return openLedger({
    NODE_ENV: process.env.NODE_ENV,
    LLV_RUNTIME_JOURNAL: process.env.LLV_RUNTIME_JOURNAL?.trim() || join(directory, "runtime-events.sqlite"),
  });
}

/** Fetch one observed identity, without paging unrelated queue payloads. */
export function startupQueueEntry(directory: string, entryId: string): DeploymentLedgerRead<NativeQueueRecord | null> {
  const db = openViewerLedger(directory);
  if (!db) return unreadable();
  try {
    const row = db.query<{ state_json: string }, [string]>(
      "SELECT state_json FROM native_queue_entries WHERE entry_id = ?").get(entryId);
    return { state: "ok", value: row ? parseSqliteJson(row.state_json, db) as NativeQueueRecord : null };
  } catch { return unreadable(); }
  finally { db.close(); }
}

/** A send can be discarded while a managed socket reconnects. Recheck the
    recipient's receipts immediately before starting the retained queue. */
export function hasOpenStartupOperation(
  directory: string, recipients: readonly string[], binding: NativeQueueBinding, operationId?: string, nativeHead?: string,
): DeploymentLedgerRead<boolean> {
  const db = openViewerLedger(directory);
  if (!db) return unreadable();
  try {
    // A direct add is already applied when the native queue accepts it.
    // A mapped send stays queued. Neither a later operation nor a prior
    // generation can authorize dispatch of the head actually observed.
    const ids = JSON.stringify(recipients);
    const queued = db.query<{ present: number }, [string, string, string | null, string | null]>(`
      SELECT 1 AS present FROM native_queue_entries AS q
      JOIN operations AS o ON o.operation_id = q.entry_id AND o.conversation_id = q.conversation_id
      WHERE q.conversation_id IN (SELECT value FROM json_each(?1))
        AND json_extract(q.state_json, '$.binding.threadId') = ?2
        AND json_type(q.state_json, '$.binding.accountId') IN ('null', 'text')
        AND json_extract(q.state_json, '$.binding.accountId') IS ?3
        AND json_extract(q.state_json, '$.proof') IS NULL
        AND ((?4 IS NULL AND json_extract(q.state_json, '$.mutationOperationId') IS NOT NULL
          AND json_extract(q.state_json, '$.state') IN ('admitted', 'uncertain', 'queued'))
        OR (json_extract(q.state_json, '$.state') = 'queued'
        AND json_extract(q.state_json, '$.mutationOperationId') IS NULL
        AND json_extract(q.state_json, '$.nativeSubmissionId') IS NOT NULL
        AND (?4 IS NULL OR json_extract(q.state_json, '$.nativeSubmissionId') = ?4)
        AND ((json_extract(o.request_json, '$.kind') = 'native-queue'
          AND json_extract(o.request_json, '$.action') = 'add'
          AND json_extract(o.receipt_json, '$.status') = 'applied')
          OR (json_extract(o.request_json, '$.kind') = 'send'
          AND json_extract(o.receipt_json, '$.status') = 'queued'))))
      LIMIT 1`).get(ids, binding.threadId, binding.accountId, nativeHead ?? null);
    if (nativeHead !== undefined || queued) return { state: "ok", value: !!queued };
    const row = db.query<{ present: number }, [string, string | null]>(`
      SELECT 1 AS present FROM operations
      WHERE conversation_id IN (SELECT value FROM json_each(?))
        AND (?2 IS NULL OR operation_id = ?2)
        AND ${activeStartupOperation()}
        AND json_extract(request_json, '$.kind') != 'kill'
        AND (json_extract(request_json, '$.kind') != 'reconfigure'
          OR json_extract(receipt_json, '$.status') = 'applying'
          OR json_extract(request_json, '$.accountId') IS NULL)
      LIMIT 1`).get(ids, operationId ?? null);
    return { state: "ok", value: !!row };
  } catch { return unreadable(); }
  finally { db.close(); }
}

/** A successor Viewer can read active operations while the preceding host
    still serves the session-evidence protocol without operation paging. */
export function readStartupPendingOperations(after: RuntimeStartupOperationCursor, env = process.env) {
  const db = openLedger(env);
  if (!db) throw new Error("runtime journal is unavailable for startup operation evidence");
  try { return startupPendingOperationPage(db, after); }
  finally { db.close(); }
}

/** Every active operation of a preceding host's journal, read in one SQLite
    read transaction so the pages describe one moment. The preceding host's
    effect revision does not move with operation receipts, so a caller proves
    the answer current by reading it again and comparing the two answers:
    unrelated session writes leave it alone. */
export function readStartupPendingOperationSet(env = process.env): RuntimeOperationReceipt[] {
  const db = openLedger(env);
  if (!db) throw new Error("runtime journal is unavailable for startup operation evidence");
  try {
    db.exec("BEGIN");
    try {
      const operations: RuntimeOperationReceipt[] = [];
      let after: RuntimeStartupOperationCursor = { eventSeq: 0, rowId: 0 };
      for (;;) {
        const page = startupPendingOperationPage(db, after);
        operations.push(...page.pendingOperations);
        const next = page.pendingOperationsNext;
        if (!next) return operations;
        if (next.eventSeq < after.eventSeq || next.eventSeq === after.eventSeq && next.rowId <= after.rowId) {
          throw new Error("structured startup operation cursor did not advance");
        }
        after = next;
      }
    } finally { db.exec("COMMIT"); }
  } finally { db.close(); }
}

/** The facts startup reads from an active operation receipt. */
export type StartupOperationEvidence = Pick<RuntimeOperationReceipt, "operationId" | "conversationId" | "kind" | "status">;

export function startupPendingOperationSetDigest(operations: readonly StartupOperationEvidence[]): string {
  return JSON.stringify(operations.map(receipt => [receipt.operationId, receipt.conversationId, receipt.kind, receipt.status]).sort());
}

function unreadable<T>(): DeploymentLedgerRead<T> {
  return { state: "unreadable", error: UNREADABLE_LEDGER };
}

function deploymentStatus(raw: string, expectedId: string, db: Database): ViewerDeploymentStatus | null {
  try {
    const value = parseSqliteJson(raw, db) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return null;
    const status = value as Partial<ViewerDeploymentStatus>;
    if (
      status.deploymentId !== expectedId
      || typeof status.revision !== "string"
      || typeof status.phase !== "string"
    ) return null;
    return status as ViewerDeploymentStatus;
  } catch {
    return null;
  }
}

/** A failed restore can attest a recreation only when Docker's own
    creation receipt survived. Legacy recovery requires a completed rollback. */
export function rollbackAtCreation(directory: string, created: number, witnessedCreation = false): ViewerDeploymentStatus | null {
  const db = openViewerLedger(directory);
  if (!db) return null;
  try {
    const row = db.query<{ deployment_id: string; status_json: string }, [number]>(
      "SELECT deployment_id, status_json FROM viewer_deployments WHERE active = 0 AND updated_at >= ? ORDER BY updated_at ASC LIMIT 1",
    ).get(created);
    if (!row) return null;
    const status = deploymentStatus(row.status_json, row.deployment_id, db);
    return (status?.phase === "rolled-back" || (witnessedCreation && status?.phase === "failed")) && status.terminal === true
      && Date.parse(status.createdAt) <= created && created <= Date.parse(status.updatedAt) ? status : null;
  } finally { db.close(); }
}

export function activeLedgerDeployment(directory: string): DeploymentLedgerRead<ViewerDeploymentStatus | null> {
  const db = openViewerLedger(directory);
  if (!db) return unreadable();
  try {
    const row = db.query<{ deployment_id: string; status_json: string }, []>(
      "SELECT deployment_id, status_json FROM viewer_deployments WHERE active = 1",
    ).get();
    if (!row) return { state: "ok", value: null };
    const status = deploymentStatus(row.status_json, row.deployment_id, db);
    if (!status || status.terminal !== false) return unreadable();
    return { state: "ok", value: status };
  } catch { return unreadable(); }
  finally { db.close(); }
}

/** Only the active deployment can request listener adoption. The release
 * target, epoch and census also survive ordinary restarts after success. */
export function activePromotion(directory: string): DeploymentLedgerRead<ViewerDeploymentStatus | null> {
  const current = activeLedgerDeployment(directory);
  if (current.state !== "ok") return current;
  const status = current.value;
  return { state: "ok", value: status?.phase === "promoting" || status?.phase === "post-promotion-health" ? status : null };
}

/**
 * The newest `limit` deployments, newest first (#1845 defect C) — the order the
 * deployments route answers in. This used to mirror the runtime snapshot's id
 * ordering, which is a random UUID per deployment and so named an arbitrary
 * window rather than the latest deploys.
 */
export function ledgerDeployments(
  limit: number,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentLedgerRead<ViewerDeploymentStatus[]> {
  let checkout: ViewerDeploymentStatus[];
  try { checkout = checkoutDeployments(env.LLV_STATE_DIR ? join(env.LLV_STATE_DIR, "self-update") : statePath("self-update")); }
  catch { return unreadable(); }
  const db = openLedger(env);
  if (!db) return checkout.length ? { state: "ok", value: checkout.slice().reverse().slice(0, limit) } : unreadable();
  try {
    prepareDeploymentTimes(db);
    const rows = db.query<{ id: string; state_json: string }, [string, number]>(
      `SELECT id, state_json FROM entities WHERE kind = ?${NEWEST_DEPLOYMENT_FIRST} LIMIT ?`,
    ).all("deployment", Math.max(1, limit));
    const deployments: ViewerDeploymentStatus[] = [];
    for (const row of rows) {
      const status = deploymentStatus(row.state_json, row.id, db);
      if (!status) return unreadable();
      deployments.push(status);
    }
    return { state: "ok", value: [...deployments, ...checkout].sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)).slice(0, limit) };
  } catch {
    return unreadable();
  } finally {
    db.close();
  }
}

/** Rebuild a connection-local projection from authoritative time text. The
 * journal stays read-only, including journals written by older hosts. As with
 * the former expression sort, preparation visits deployment metadata only;
 * selected payloads alone are decoded and validated. SQLite never parses time.
 */
function prepareDeploymentTimes(db: Database): void {
  db.exec("BEGIN");
  db.exec("CREATE TEMP TABLE deployment_times(id TEXT PRIMARY KEY, started_ms INTEGER)");
  const insert = db.query("INSERT INTO deployment_times VALUES (?,?)");
  const instant = (value: unknown) => {
    const ms = typeof value === "string" ? Date.parse(value) : NaN;
    return Number.isFinite(ms) ? ms : null;
  };
  for (const row of db.query<{ id: string; created: string | null; updated: string | null }, []>(`
    SELECT id,json_extract(state_json,'$.createdAt') AS created,json_extract(state_json,'$.updatedAt') AS updated
    FROM entities WHERE kind='deployment'`).iterate()) {
    insert.run(row.id, instant(row.created) ?? instant(row.updated));
  }
}

const NEWEST_DEPLOYMENT_FIRST = `
  ORDER BY (SELECT started_ms FROM deployment_times WHERE deployment_times.id=entities.id) DESC,
    COALESCE(updated_at, 0) DESC,
    id DESC
`;

/**
 * The most recently STARTED deployment, or null when the ledger has none.
 *
 * {@link ledgerDeployments} used to mirror the runtime snapshot's ordering —
 * entity id — which is a random UUID per deployment and therefore says nothing
 * about time; reading the last element of a "tail" sliced from it answered with
 * an arbitrary deployment. A caller that reported the last deployment's outcome
 * from it told an orchestrator that production had rolled back while the four
 * newest deploys had all succeeded (#1262), which invites a rollback hunt
 * against a healthy production. Both reads now order by
 * {@link NEWEST_DEPLOYMENT_FIRST}. The tick also needs a small projection
 * window from this same read. A corrupt older status cannot invalidate the
 * newest one, and callers asking only for the latest still decode one row.
 */
export function latestLedgerDeployment(
  env: NodeJS.ProcessEnv = process.env,
  includeRecent = false,
): DeploymentLedgerRead<ViewerDeploymentStatus | null> & { recent?: ViewerDeploymentStatus[] } {
  const limit = includeRecent ? 20 : 1;
  let checkout: ViewerDeploymentStatus[];
  try { checkout = checkoutDeployments(env.LLV_STATE_DIR ? join(env.LLV_STATE_DIR, "self-update") : statePath("self-update")).slice(-limit).reverse(); }
  catch { return unreadable(); }
  const last = checkout[0] ?? null;
  const db = openLedger(env);
  if (!db) return last ? { state: "ok", value: last, ...(includeRecent ? { recent: checkout } : {}) } : unreadable();
  try {
    prepareDeploymentTimes(db);
    const rows = db.query<{ id: string; state_json: string }, [string, number]>(
      `SELECT id, state_json FROM entities WHERE kind = ?${NEWEST_DEPLOYMENT_FIRST} LIMIT ?`,
    ).all("deployment", limit);
    const statuses = rows.map(row => deploymentStatus(row.state_json, row.id, db));
    const newest = statuses[0];
    if (newest === null) return unreadable();
    const value = !newest || (last && Date.parse(last.createdAt) > Date.parse(newest.createdAt)) ? last : newest;
    return { state: "ok", value, ...(includeRecent ? { recent: [...checkout, ...statuses.filter(row => row !== null)] } : {}) };
  } catch {
    return unreadable();
  } finally {
    db.close();
  }
}

/**
 * One deployment by id. A readable miss is represented by `undefined`;
 * malformed state and storage failures remain an explicit unreadable plane.
 */
export function ledgerDeployment(
  deploymentId: string,
  env: NodeJS.ProcessEnv = process.env,
): DeploymentLedgerRead<ViewerDeploymentStatus | undefined> {
  if (deploymentId.startsWith("checkout-")) {
    try { return { state: "ok", value: checkoutDeployments(env.LLV_STATE_DIR ? join(env.LLV_STATE_DIR, "self-update") : statePath("self-update")).find(row => row.deploymentId === deploymentId) }; }
    catch { return unreadable(); }
  }
  const db = openLedger(env);
  if (!db) return unreadable();
  try {
    const row = db.query<{ state_json: string }, [string, string]>(
      "SELECT state_json FROM entities WHERE kind = ? AND id = ?",
    ).get("deployment", deploymentId);
    if (!row) return { state: "ok", value: undefined };
    const status = deploymentStatus(row.state_json, deploymentId, db);
    return status ? { state: "ok", value: status } : unreadable();
  } catch {
    return unreadable();
  } finally {
    db.close();
  }
}
