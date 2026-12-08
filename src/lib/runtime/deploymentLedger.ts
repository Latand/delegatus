import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { checkoutDeployments } from "@/lib/selfUpdate/deployments";
import { join } from "node:path";
import type { SessionKey } from "@/lib/agent/sessionKey";
import type { Database } from "bun:sqlite";

import { journalIdleWitness, journalSession, idleContinuationCurrent, retirementBlocked } from "./journalIdleEvidence";
import { statePath } from "@/lib/configDir";

import { runtimeIdleFence, type RuntimeIdleKillFence } from "./contracts";
import { runtimeControlFacts } from "@/lib/agentState/control";
import type { RuntimeOperationReceipt, RuntimeStartupOperationCursor, ViewerDeploymentStatus } from "./contracts";
import { startupPendingOperationPage } from "./startupOperationLedger";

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

/** One read transaction at the synchronous native write or signal boundary. */
export function readIdleJournalSession(conversationId: string, continuationId?: string, env = process.env) {
  const db = openLedger(env);
  if (!db) return null;
  try {
    db.exec("PRAGMA busy_timeout=0");
    return db.transaction(() => {
      const session = journalSession(db, conversationId);
      if (!session?.sessionKey || session.conversationId !== conversationId) return null;
      return { ...session, ...journalIdleWitness(session), retirementBlocked: retirementBlocked(db, conversationId),
        idleContinuationCurrent: continuationId !== undefined && idleContinuationCurrent(db, session, continuationId) };
    })();
  } catch { return null; }
  finally { db.close(); }
}

/** One reader lives for a single gesture or bounded sweep. Every signal must
 * still match the idle boundary at the first successful observation. */
export function journalHostWorkReader() {
  const fences = new Map<string, RuntimeIdleKillFence>();
  return (conversationId: string, key: SessionKey, allowProvenAbandonedTurn = false): boolean | null => {
    const session = readIdleJournalSession(conversationId);
    if (!session || session.sessionKey.engine !== key.engine || session.sessionKey.sessionId !== key.sessionId) return null;
    if (!Array.isArray(session.nativeTurnClaims)) return null;
    const released = session.writerClaim === null;
    const fence = fences.get(conversationId) ?? runtimeIdleFence(session,
      session.writerClaim ?? "released-session", released);
    const currentWitness = fence.witness === undefined
      ? session.revision === fence.revision
      : session.idleSubject === fence.subject
        && (session.idleWitnessHead === session.revision ? session.idleWitness : session.revision) === fence.witness;
    const expectedWriter = fence.releasedSession === true ? null : fence.writerClaim;
    if (session.pendingReconfigure || session.writerClaim !== expectedWriter || !currentWitness
      || !Array.isArray(session.nativeTurnClaims) || session.nativeTurnClaims.length > 0
      || session.turn === "running" && !allowProvenAbandonedTurn
      || session.retirementBlocked === true
      || runtimeControlFacts(session).attentionPending) return true;
    fences.set(conversationId, fence);
    return false;
  };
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
export function startupPendingOperationSetDigest(operations: readonly RuntimeOperationReceipt[]): string {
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
 * {@link NEWEST_DEPLOYMENT_FIRST}; this one asks the store for exactly one
 * record, so only that record has to be readable: a corrupt row further down
 * the ledger is not this answer.
 */
export function latestLedgerDeployment(
  env: NodeJS.ProcessEnv = process.env,
): DeploymentLedgerRead<ViewerDeploymentStatus | null> {
  let checkout: ViewerDeploymentStatus | null;
  try { checkout = checkoutDeployments(env.LLV_STATE_DIR ? join(env.LLV_STATE_DIR, "self-update") : statePath("self-update")).at(-1) ?? null; }
  catch { return unreadable(); }
  const db = openLedger(env);
  if (!db) return checkout ? { state: "ok", value: checkout } : unreadable();
  try {
    prepareDeploymentTimes(db);
    const row = db.query<{ id: string; state_json: string }, [string]>(
      `SELECT id, state_json FROM entities WHERE kind = ?${NEWEST_DEPLOYMENT_FIRST} LIMIT 1`,
    ).get("deployment");
    if (!row) return { state: "ok", value: checkout };
    const status = deploymentStatus(row.state_json, row.id, db);
    return status ? { state: "ok", value: checkout && Date.parse(checkout.createdAt) > Date.parse(status.createdAt) ? checkout : status } : unreadable();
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
