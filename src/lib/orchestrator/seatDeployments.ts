import { runtimeHostClient } from "@/lib/runtime/client";
import type { ViewerDeploymentStatus } from "@/lib/runtime/contracts";
import { statePath } from "@/lib/configDir";
import { readJsonCache, writeJsonDurably } from "@/lib/state/durableJson";
import { withFileTransaction } from "@/lib/state/fileTransaction";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { DEPLOYER_GRANT_TTL_MS, deployerLauncherFrom, type DeployerLauncher } from "./deployerGrant";

/**
 * Which seat started which deployment (#2063).
 *
 * The deployment ledger records what was deployed and how it went, and nothing
 * about who asked. A seat that calls `deploy_exact_sha` ends its turn, because
 * the promotion replaces the host its turn runs on, and the seat tick then had
 * no way to tell that deploy from anyone else's: the deploy settled in five
 * minutes and the seat sat idle for thirty, with the lanes it had paused for
 * the deploy still paused.
 *
 * The binding persists the original request before dispatch and attaches its
 * deployment id after acceptance. The tick recovers lost replies by that key
 * and joins accepted records to the ledger. A deploy nobody recorded
 * here (the operator's, an HTTP caller's) wakes nobody, as before.
 */

export interface SeatDeploymentRecord {
  deploymentId: string;
  /** The conversation whose `deploy_exact_sha` call started or joined it. */
  conversationId: string;
  /** The caller's project, null when a legacy seat record names none. */
  project: string | null;
  revision: string;
  requestedAt: string;
  idempotencyKey?: string;
  launchId?: string;
  grantedBy?: DeployerLauncher;
  /** Every request key for this caller that joined the deployment. */
  idempotencyKeys?: string[];
}

export interface PendingSeatDeployment extends Omit<SeatDeploymentRecord, "deploymentId"> {
  idempotencyKey: string;
}

interface SeatDeploymentFile {
  schemaVersion: 1;
  deployments: SeatDeploymentRecord[];
  pending?: PendingSeatDeployment[];
}

/** Newest-last bound. A seat deploys a few times a day; the tick only ever
    needs the ones that have not settled or not been announced yet. It stays
    below the 64 announcements the tick remembers, so a record still here is
    never one the tick has forgotten announcing. */
export const SEAT_DEPLOYMENTS_LIMIT = 50;

export function seatDeploymentsFile(): string {
  return statePath("seat-deployments.json");
}

function seatDeploymentTransaction<T>(filePath: string, busyMessage: string, operation: () => T): Promise<T> {
  return withViewerOperation("orchestrator.deploy-attribution", () => withFileTransaction(filePath, busyMessage,
    () => withViewerOperation("orchestrator.deploy-attribution.write", operation)));
}

function isRecord(value: unknown): value is SeatDeploymentRecord {
  if (!value || typeof value !== "object") return false;
  const row = value as Partial<SeatDeploymentRecord>;
  return typeof row.deploymentId === "string" && row.deploymentId.length > 0
    && typeof row.conversationId === "string" && row.conversationId.length > 0
    && (row.project === null || typeof row.project === "string")
    && typeof row.revision === "string"
    && typeof row.requestedAt === "string"
    && (row.launchId === undefined
      ? row.grantedBy === undefined
      : typeof row.launchId === "string" && row.launchId.length > 0 && deployerLauncherFrom(row.grantedBy) !== null)
    && (row.idempotencyKeys === undefined || Array.isArray(row.idempotencyKeys)
      && row.idempotencyKeys.every(key => typeof key === "string" && key.length > 0));
}

function readRecords(filePath: string): SeatDeploymentRecord[] {
  const raw = readJsonCache(filePath) as Partial<SeatDeploymentFile> | undefined;
  return Array.isArray(raw?.deployments) ? raw.deployments.filter(isRecord) : [];
}

/** Record one accepted deployment. A replayed request names the same
    deployment and leaves one row. */
export async function recordSeatDeployment(record: SeatDeploymentRecord, assertCaller?: () => void): Promise<void> {
  const filePath = seatDeploymentsFile();
  await seatDeploymentTransaction(filePath, "the seat deployment record is busy", () => {
    assertCaller?.();
    writeRecord(filePath, record);
  });
}

/** The caller holds this file's transaction. */
function writeRecord(filePath: string, record: SeatDeploymentRecord): void {
  const previous = readRecords(filePath);
  const existing = previous.find(row => row.deploymentId === record.deploymentId && row.launchId === record.launchId);
  if (existing && existing.conversationId !== record.conversationId) {
    throw new Error(record.launchId ? "deployment is attributed to another launch caller" : "deployment is attributed to another seat");
  }
  const requestKeys = new Set([
    ...(existing?.idempotencyKeys ?? (existing?.idempotencyKey ? [existing.idempotencyKey] : [])),
    ...(record.idempotencyKeys ?? []),
    ...(record.idempotencyKey ? [record.idempotencyKey] : []),
  ]);
  const rows = previous.filter(row => row !== existing);
  rows.push({ ...existing, ...record, idempotencyKeys: [...requestKeys] });
  const pending = readPending(filePath).filter(row => row.idempotencyKey !== record.idempotencyKey);
  const file: SeatDeploymentFile = { schemaVersion: 1, deployments: rows.slice(-SEAT_DEPLOYMENTS_LIMIT), pending };
  writeJsonDurably(filePath, file);
}

/** Attach the seat at the HTTP admission boundary, even if its control caller
    has disconnected. Reads only the bounded attribution file, never history.
    The original pending key and revision supply the authority; an HTTP caller
    without that prior binding cannot invent a seat or subscribe another SHA. */
export async function recordSeatDeploymentAdmission(idempotencyKey: string, receipt: {
  state: string; deploymentId?: string; revision?: string;
}): Promise<void> {
  const { state, deploymentId, revision } = receipt;
  if ((state !== "accepted" && state !== "busy") || !deploymentId || !revision || !/^[0-9a-f]{40}$/i.test(revision)) return;
  const filePath = seatDeploymentsFile();
  await seatDeploymentTransaction(filePath, "the seat deployment admission is busy", () => {
    const pending = readPending(filePath).find(row => row.idempotencyKey === idempotencyKey);
    if (!pending || !revision.toLowerCase().startsWith(pending.revision.toLowerCase())) return;
    if (state === "busy" && pending.revision.length !== revision.length) return;
    writeRecord(filePath, { ...pending, deploymentId, revision: revision.toLowerCase() });
  });
}

/** Deployment attribution for a seat, or for a specific deployer launch. */
export function seatDeploymentsFor(conversationId: string, launchId?: string): SeatDeploymentRecord[] {
  return readRecords(seatDeploymentsFile()).filter(row => row.conversationId === conversationId && row.launchId === launchId);
}

/** Resolve a request key already attached to an admitted deployment. */
export function seatDeploymentForRequestKey(idempotencyKey: string): SeatDeploymentRecord | null {
  return readRecords(seatDeploymentsFile()).find(row => row.idempotencyKey === idempotencyKey
    || row.idempotencyKeys?.includes(idempotencyKey)) ?? null;
}

/** The request a seat made under this key: admitted once it names its
    deployment, otherwise still waiting for the ledger's answer. */
export function seatDeploymentRequest(idempotencyKey: string): PendingSeatDeployment & { deploymentId?: string } | null {
  const admitted = seatDeploymentForRequestKey(idempotencyKey);
  return admitted ? { ...admitted, idempotencyKey } : readPending(seatDeploymentsFile()).find(row => row.idempotencyKey === idempotencyKey) ?? null;
}

function readPending(filePath: string): PendingSeatDeployment[] {
  const raw = readJsonCache(filePath) as Partial<SeatDeploymentFile> | undefined;
  return Array.isArray(raw?.pending) ? raw.pending.filter(row => row
    && typeof row.idempotencyKey === "string" && row.idempotencyKey.length > 0
    && isRecord({ ...row, deploymentId: "pending" })) : [];
}

/** Persist attribution before any transport can admit the request. */
export async function beginSeatDeployment(record: PendingSeatDeployment, assertCaller?: () => void): Promise<void> {
  const filePath = seatDeploymentsFile();
  await seatDeploymentTransaction(filePath, "the seat deployment record is busy", () => {
    assertCaller?.();
    const deployments = readRecords(filePath);
    const now = Date.now();
    const storedPending = readPending(filePath);
    const pending = storedPending.filter(row => row.launchId === undefined
      || Number.isFinite(Date.parse(row.requestedAt)) && now - Date.parse(row.requestedAt) < DEPLOYER_GRANT_TTL_MS);
    if (pending.length !== storedPending.length) {
      writeJsonDurably(filePath, { schemaVersion: 1, deployments, pending });
    }
    const previous = [...deployments, ...pending].find(row => row.idempotencyKey === record.idempotencyKey
      || "idempotencyKeys" in row && row.idempotencyKeys?.includes(record.idempotencyKey));
    if (previous) {
      const sameRevision = previous.revision === record.revision
        || "deploymentId" in previous && previous.revision.startsWith(record.revision);
      if (previous.conversationId !== record.conversationId || previous.launchId !== record.launchId
        || !sameRevision || previous.project !== record.project) throw new Error("deployment request key is already attributed to another request");
      return;
    }
    const pendingForCaller = pending.filter(row => (row.launchId !== undefined) === (record.launchId !== undefined)).length;
    if (pendingForCaller >= SEAT_DEPLOYMENTS_LIMIT) {
      throw new Error(record.launchId === undefined
        ? "pending seat deployment attribution is full"
        : "pending deployer deployment attribution is full");
    }
    pending.push(record);
    writeJsonDurably(filePath, { schemaVersion: 1, deployments, pending });
  });
}

/** Remove a request after definite refusal or durable accepted attribution. */
export async function forgetSeatDeploymentRequest(idempotencyKey: string, conversationId: string): Promise<void> {
  const filePath = seatDeploymentsFile();
  await seatDeploymentTransaction(filePath, "the seat deployment record is busy", () => {
    writeJsonDurably(filePath, { schemaVersion: 1, deployments: readRecords(filePath),
      pending: readPending(filePath).filter(row => row.idempotencyKey !== idempotencyKey || row.conversationId !== conversationId) });
  });
}

export async function findSeatDeploymentByKey(idempotencyKey: string): Promise<ViewerDeploymentStatus | null> {
  const client = runtimeHostClient();
  if (!client?.findViewerDeploymentByIdempotencyKey) throw new Error("deployment lookup is unavailable");
  return client.findViewerDeploymentByIdempotencyKey(idempotencyKey);
}

/** Recover the original admission after a lost reply or process restart.
    Unknown keys and unavailable reads stay pending; this never submits work. */
export async function recoverSeatDeploymentRequests(
  conversationId: string,
  lookup: (key: string) => Promise<ViewerDeploymentStatus | null> = findSeatDeploymentByKey,
  record: (row: SeatDeploymentRecord) => void | Promise<void> = recordSeatDeployment,
): Promise<void> {
  for (const pending of readPending(seatDeploymentsFile()).filter(row => row.conversationId === conversationId && row.launchId === undefined)) {
    try {
      const status = await lookup(pending.idempotencyKey);
      if (!status || !status.deploymentId || status.idempotencyKey !== pending.idempotencyKey
        || status.requestedRevision.toLowerCase() !== pending.revision.toLowerCase()) continue;
      await record({ ...pending, deploymentId: status.deploymentId, revision: status.revision });
      await forgetSeatDeploymentRequest(pending.idempotencyKey, pending.conversationId);
    } catch {
      // Attribution remains durable for the next controller check.
    }
  }
}
