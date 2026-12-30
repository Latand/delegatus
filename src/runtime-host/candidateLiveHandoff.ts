import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { ViewerHealthEvidence, ViewerReleaseIdentity } from "@/lib/runtime/contracts";
import { sessionKeyId } from "@/lib/agent/sessionKey";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import { structuredClaimIdentity } from "@/lib/agent/structuredClaimIdentity";
import type { HotStateAuthority } from "@/lib/state/hotStateAuthority";
import { sameRecordedProcessIdentity, systemBootEpoch, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";
import { HANDOFF_BLOCKING_MARKERS, HANDOFF_PHASE_MAX_LENGTH } from "./deploymentHotState";

type HostRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "pendingManagedListenerEpoch"
  | "structuredHost" | "hostExitProcess" | "pendingHostExits" | "structuredTerminationSurvivors" | "paneAgent" | "structuredWriterRetired">;
export type CandidateHandoffCensus = Record<string, number>;

type HandoffRowSelection =
  | { purpose: "adoption"; pollKeys?: readonly string[]; markerKeys?: readonly string[] }
  | { purpose: "census"; includeCold?: readonly string[]; claimOwner?: string };

export function readCandidateHandoffRows(directory: string, sqlite: boolean, selection: HandoffRowSelection): Map<string, HostRow> {
  if (!sqlite) {
    const file = path.join(directory, "agent-registry.json");
    const registry = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: Record<string, HostRow> };
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) throw new Error("the registry's host rows are unreadable");
    return new Map(Object.entries(registry.entries));
  }
  const file = path.join(directory, "agent-registry.sqlite");
  if (!fs.statSync(file, { throwIfNoEntry: false })) throw new Error("the SQLite registry is missing");
  const db = new Database(file, { readonly: true });
  try {
    // The host-row SELECT must see claims released after schema discovery.
    const hot = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_hot_rows'").get();
    const table = hot ? "registry_hot_rows" : "registry_rows";
    return db.transaction(() => {
      // Decode every eligible hot row during verification. Only fence observations
      // may add obligations from other processes, handoff markers or cold rows.
      const additionalCensusRows = selection.purpose === "census" ? `OR json_type(value_json, '$.structuredHost.process')='object'
          OR json_extract(value_json, '$.pendingAction')='handoff'` : "";
      const owner = selection.purpose === "census" ? selection.claimOwner : undefined;
      const keys = selection.purpose === "adoption" ? selection.pollKeys : undefined;
      const markerKeys = selection.purpose === "adoption" ? selection.markerKeys : undefined;
      const rows = db.query<{ row_key: string; value_json: string }, string[]>(`
        SELECT row_key, value_json FROM ${table}
        WHERE collection='entries' ${keys ? "AND row_key IN (SELECT value FROM json_each(?))" : ""} AND (
          (json_type(value_json, '$.structuredHost')='object'
            AND (json_extract(value_json, '$.status') IN ('live', 'idle', 'starting', 'handoff')
              OR json_extract(value_json, '$.pendingAction')='handoff'))
          ${additionalCensusRows}
          ${owner ? "OR json_extract(value_json, '$.claimOwner')=?" : ""}
          ${markerKeys?.length ? "OR row_key IN (SELECT value FROM json_each(?))" : ""}
        )
      `).all(...(keys ? [JSON.stringify(keys)] : []), ...(owner ? [owner] : []),
        ...(markerKeys?.length ? [JSON.stringify(markerKeys)] : []));
      const result = new Map(rows.map(row => [row.row_key, JSON.parse(row.value_json) as HostRow]));
      const missing = (selection.purpose === "census" ? selection.includeCold : markerKeys)?.filter(key => !result.has(key));
      if (missing?.length && db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_records'").get()) {
        const read = db.query<{ value_json: string }, [string]>("SELECT value_json FROM registry_records WHERE collection='entries' AND row_key=?");
        for (const key of missing) {
          const row = read.get(key);
          if (row) result.set(key, JSON.parse(row.value_json));
        }
      }
      return result;
    })();
  } finally { db.close(); }
}

type ProcessStatus = (identity: ProcessIdentity) => ProcessIdentityStatus;

/** A PID lookup in another Linux namespace can miss a live process or observe
 * an unrelated process that reused its number. Only use the ordinary PID and
 * start-token verdict when both identities are in the same namespace. */
export function handoffProcessStatus(
  identity: ProcessIdentity,
  status: ProcessStatus,
  observerBootEpoch = systemBootEpoch(),
): ProcessIdentityStatus {
  const recorded = typeof identity.bootEpoch === "string" ? /^linux:([^:]+):pidns:(.+)$/.exec(identity.bootEpoch) : null;
  const observer = typeof observerBootEpoch === "string" ? /^linux:([^:]+):pidns:(.+)$/.exec(observerBootEpoch) : null;
  if (recorded) {
    if (!observer) return "unverified";
    if (recorded[1] !== observer[1]) return "dead";
    if (recorded[2] !== observer[2]) return "unverified";
  }
  return status(identity);
}

/** Registry JSON predates the complete process identity. Never pass a partial
 * record to processIdentityStatus: a missing start token can look like a PID
 * mismatch and falsely prove that a live marker is dead. */
function recordedIdentity(value: unknown): ProcessIdentity | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const identity = value as Partial<ProcessIdentity>;
  if (!Number.isSafeInteger(identity.pid) || identity.pid! < 1
    || typeof identity.startIdentity !== "string" || !identity.startIdentity
    || typeof identity.bootEpoch !== "string" || !identity.bootEpoch) return null;
  return { pid: identity.pid!, startIdentity: identity.startIdentity, bootEpoch: identity.bootEpoch };
}

export interface HistoricalMarkerIdentity {
  claimEpoch: number;
  markerEpoch: number;
  process: ProcessIdentity;
}

/** A missing PID does not date a death. Keep the exact, already ended
 * identity while the predecessor still has ordinary writer authority. */
export function historicalMarkerIdentity(row: HostRow, status: ProcessStatus): HistoricalMarkerIdentity | null {
  const host = row.structuredHost;
  const process = host?.exitProcess ?? row.hostExitProcess;
  const markerEpoch = host?.releaseHandoffClaimEpoch;
  if (row.claimOwner !== null || row.pendingAction !== "handoff" || row.status !== "dead"
    || typeof markerEpoch !== "number" || !Number.isSafeInteger(markerEpoch) || markerEpoch < 0 || !Number.isSafeInteger(row.claimEpoch)
    || row.claimEpoch !== markerEpoch || !process || !Number.isSafeInteger(process.pid) || process.pid < 1
    || typeof process.startIdentity !== "string" || !process.startIdentity || typeof process.bootEpoch !== "string" || !process.bootEpoch
    || host?.writerClaimEpoch !== markerEpoch || row.pendingHostExits?.length || row.structuredTerminationSurvivors?.length
    || row.paneAgent || row.structuredWriterRetired || host?.scope || host?.signalDomain || host?.process
    || (row.hostExitProcess && !sameRecordedProcessIdentity(row.hostExitProcess, process)) || handoffProcessStatus(process, status) !== "dead") return null;
  return { claimEpoch: row.claimEpoch, markerEpoch, process: { pid: process.pid, startIdentity: process.startIdentity, bootEpoch: process.bootEpoch } };
}

function orphanedHandoffMarker(row: HostRow, status: ProcessStatus): boolean {
  if (row.status !== "dead" || row.pendingAction !== "handoff") return false;
  if (row.claimOwner != null) {
    const owner = typeof row.claimOwner === "string" ? recordedIdentity(structuredClaimIdentity(row.claimOwner)) : null;
    if (!owner || handoffProcessStatus(owner, status) !== "dead") return false;
  }
  const host = row.structuredHost;
  const processes = [host?.process, host?.exitProcess, row.hostExitProcess, row.paneAgent, host?.signalDomain?.native];
  if (processes.some(process => {
    if (!process) return false;
    const identity = recordedIdentity(process);
    return !identity || handoffProcessStatus(identity, status) !== "dead";
  })) return false;
  return !row.pendingHostExits?.length && !row.structuredTerminationSurvivors?.length;
}

export interface MarkerDeathObservation {
  predecessor: ViewerReleaseIdentity;
  candidate: ViewerReleaseIdentity;
  predecessorEpoch: number;
  activationOwner: ProcessIdentity;
  markers: Record<string, HistoricalMarkerIdentity>;
}

export function observeHistoricalDeaths(rows: ReadonlyMap<string, HostRow>, authority: HotStateAuthority | null, status: ProcessStatus,
  predecessor: ViewerReleaseIdentity, candidate: ViewerReleaseIdentity) {
  if (authority?.mode !== "sqlite" || authority.releaseRevision !== predecessor.revision || !authority.activationOwner?.startIdentity || !authority.activationOwner.bootEpoch) return undefined;
  const markers: Record<string, HistoricalMarkerIdentity> = Object.create(null);
  for (const [key, row] of rows) {
    const identity = historicalMarkerIdentity(row, status);
    if (identity) markers[key] = identity;
  }
  return Object.keys(markers).length ? { predecessor, candidate, predecessorEpoch: authority.epoch, activationOwner: authority.activationOwner, markers } : undefined;
}

export function candidateHandoffCensus(
  rows: ReadonlyMap<string, HostRow>, status: ProcessStatus,
): CandidateHandoffCensus {
  const census: CandidateHandoffCensus = Object.create(null);
  for (const [key, row] of rows) {
    const host = row.structuredHost;
    const rawProcess = host?.process ?? (row.pendingAction === "handoff" ? host?.exitProcess ?? row.hostExitProcess : null);
    if (!rawProcess) continue;
    // Dead markers with unverifiable processes stay in the marker census.
    const deadMarker = row.status === "dead" && row.pendingAction === "handoff";
    const process = recordedIdentity(rawProcess);
    if (deadMarker && !process) continue;
    if (!process) throw new Error("an incumbent host has no verifiable process identity");
    const disposition = handoffProcessStatus(process, status);
    if (disposition === "dead") continue;
    if (deadMarker && disposition === "unverified") continue;
    if (disposition !== "alive" || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < 0) {
      throw new Error("an incumbent host's process or writer epoch could not be verified");
    }
    census[key] = row.claimEpoch;
  }
  return census;
}

/** A retirement inventory is positive evidence about this exact release. Its
 * delivery and launch lists cannot certify that any other host owes no work. */
export function retiredHandoffHosts(directory: string, fence: HotStateAuthority): CandidateHandoffCensus {
  if (fence.mode !== "fencing" || !fence.checkpoint) throw new Error("the host retirement fence is incomplete");
  const file = path.join(directory, "deployments", `retirement-${fence.epoch}.json`);
  let raw: string;
  try { raw = fs.readFileSync(file, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const report = JSON.parse(raw);
  const owner = fence.activationOwner;
  if (report.version !== 1 || report.epoch !== fence.epoch || report.revision !== fence.releaseRevision
    || !owner?.startIdentity || !owner.bootEpoch || !report.activationOwner
    || !sameRecordedProcessIdentity(report.activationOwner, owner) || !Array.isArray(report.hosts)) {
    throw new Error("host retirement evidence differs from the promotion fence");
  }
  const hosts: CandidateHandoffCensus = Object.create(null);
  for (const host of report.hosts) {
    if (host.claimOwner !== `structured-host:${JSON.stringify(report.activationOwner)}`
      || typeof host.key?.engine !== "string" || !host.key.engine || typeof host.key.sessionId !== "string" || !host.key.sessionId
      || !Number.isSafeInteger(host.claimEpoch) || host.claimEpoch < 0) throw new Error("invalid host retirement evidence");
    const key = sessionKeyId(host.key);
    hosts[key] = Math.max(hosts[key] ?? 0, host.claimEpoch);
  }
  return hosts;
}

export interface CandidateHandoffFence {
  hosts: CandidateHandoffCensus;
  pendingMarkers: CandidateHandoffCensus;
  /** Orphans settled at the fence, retained so promoted verification can recheck them. */
  settledMarkers?: CandidateHandoffCensus;
  /** Keys merged into host adoption counts, retained for blocker diagnostics. */
  markerKeys?: CandidateHandoffCensus;
}

export function isHandoffEpochMap(value: unknown): value is CandidateHandoffCensus {
  return !!value && typeof value === "object" && !Array.isArray(value)
    && Object.values(value).every(epoch => Number.isSafeInteger(epoch) && epoch >= 0);
}

/** Keep verified live hosts and markers that can still carry handoff work. */
export function candidateHandoffAtFence(
  before: CandidateHandoffFence, rows: ReadonlyMap<string, HostRow>, status: ProcessStatus,
  retired: CandidateHandoffCensus = {}, claimOwner?: string,
): CandidateHandoffFence {
  const hosts: CandidateHandoffCensus = Object.assign(Object.create(null), before.hosts);
  const pendingMarkers: CandidateHandoffCensus = Object.assign(Object.create(null), before.pendingMarkers);
  const settledMarkers: CandidateHandoffCensus = Object.assign(Object.create(null), before.settledMarkers ?? {});
  const markerKeys: CandidateHandoffCensus = Object.assign(Object.create(null), before.markerKeys ?? {});
  for (const observed of [retired, candidateHandoffCensus(rows, status)]) {
    for (const [key, epoch] of Object.entries(observed)) hosts[key] = Math.max(hosts[key] ?? 0, epoch);
  }
  for (const [key, row] of rows) {
    const knownHost = Object.hasOwn(hosts, key);
    if (!knownHost && orphanedHandoffMarker(row, status)) {
      const epoch = row.structuredHost?.releaseHandoffClaimEpoch ?? row.claimEpoch;
      if (!Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < 0) {
        throw new Error("an incumbent handoff has no verifiable writer epoch");
      }
      delete pendingMarkers[key];
      settledMarkers[key] = Math.max(settledMarkers[key] ?? 0, epoch, row.claimEpoch);
      continue;
    }
    delete settledMarkers[key];
    const bound = knownHost || (claimOwner !== undefined && row.claimOwner === claimOwner);
    const marked = row.pendingAction === "handoff";
    if (!bound && !marked && !Object.hasOwn(pendingMarkers, key)) continue;
    const epoch = marked ? row.structuredHost?.releaseHandoffClaimEpoch ?? row.claimEpoch : row.claimEpoch;
    if (!Number.isSafeInteger(epoch) || epoch < 0 || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < 0) {
      throw new Error("an incumbent handoff has no verifiable writer epoch");
    }
    const required = bound ? hosts : pendingMarkers;
    required[key] = Math.max(required[key] ?? 0, epoch, row.claimEpoch);
    if (marked && bound) markerKeys[key] = Math.max(markerKeys[key] ?? 0, epoch, row.claimEpoch);
  }
  for (const [key, epoch] of Object.entries(pendingMarkers)) {
    if (Object.hasOwn(hosts, key)) {
      hosts[key] = Math.max(hosts[key]!, epoch);
      markerKeys[key] = Math.max(markerKeys[key] ?? 0, epoch);
      delete pendingMarkers[key];
    }
  }
  return {
    hosts, pendingMarkers,
    ...(Object.keys(settledMarkers).length ? { settledMarkers } : {}),
    ...(Object.keys(markerKeys).length ? { markerKeys } : {}),
  };
}

export function candidateHandoffAdopted(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean,
): { total: number; completed: number } {
  const entries = Object.entries(expected);
  const completed = entries.filter(([key, epoch]) => hasAdoptedHandoff(rows.get(key), epoch, owns)).length;
  return { total: entries.length, completed };
}

export function candidateHandoffBlockingHosts(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean,
): string[] {
  return Object.entries(expected).flatMap(([key, epoch]) => hasAdoptedHandoff(rows.get(key), epoch, owns) ? [] : [key]);
}

function hasAdoptedHandoff(row: HostRow | undefined, epoch: number, owns: (owner: string, process: ProcessIdentity) => boolean) {
  const host = row?.structuredHost;
  return row?.claimOwner && (row.status === "live" || row.status === "idle")
    && row.pendingManagedListenerEpoch !== row.claimEpoch
    && row.pendingAction !== "handoff" && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch > epoch
    && host?.writerClaimEpoch === row.claimEpoch && host.process && owns(row.claimOwner, host.process);
}

export function candidateHandoffMarkers(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean, status: ProcessStatus,
  witnessed: ReadonlySet<string>, guarded?: Readonly<Record<string, unknown>>,
) {
  const entries = Object.entries(expected);
  const blockingKeys = entries.flatMap(([key, epoch]) => {
    const row = rows.get(key);
    // Older saved censuses can already bind a marker to a delivery witness.
    // Revalidate that witness even if the registry row loses its owner.
    return witnessed.has(key) || (row && !(guarded && Object.hasOwn(guarded, key)) && orphanedHandoffMarker(row, status))
      || hasAdoptedHandoff(row, epoch, owns)
      ? [] : [key];
  });
  return { total: entries.length, completed: entries.length - blockingKeys.length, blockingKeys };
}

export function readyActivation(authority: HotStateAuthority | null, revision: string, status: ProcessStatus): string | null {
  if (authority?.mode !== "sqlite" || authority.releaseRevision !== revision || !authority.releaseReadyAt
    || !authority.activationOwner?.startIdentity || status(authority.activationOwner) !== "alive") return null;
  const { pid, startIdentity, bootEpoch } = authority.activationOwner;
  return JSON.stringify([authority.epoch, pid, startIdentity, bootEpoch, authority.releaseReadyAt]);
}

/** The adapter process is owned by the host's single progress timer and
 * absolute ceiling. Only a new high-water count reports further progress. */
export async function awaitPromotedHandoff(
  ready: () => Promise<ViewerHealthEvidence>,
  observe: (poll: boolean) => {
    hosts: { completed: number; total: number };
    markers: { completed: number; total: number; blockingKeys?: readonly string[] };
    activation?: string | null;
  },
  phase: (message: string) => void,
  sleep: () => Promise<void>,
  activation?: () => string | null,
): Promise<ViewerHealthEvidence> {
  let probeOwner = activation?.();
  let health = await ready();
  let waited = false;
  let highWater = -1;
  let progress = "";
  let lastPhase = "";
  while (health.ok) {
    let result: ReturnType<typeof observe>;
    try { result = observe(waited); }
    catch (error) {
      const detail = `live-work handoff refused: ${error instanceof Error ? error.message : "evidence unavailable"}`;
      return { ...health, ok: false, detail, localChecks: { ...health.localChecks, handoff: { completed: null, total: null, ok: false, detail } } };
    }
    const { hosts, markers } = result;
    if (hosts.completed === hosts.total && markers.completed === markers.total) {
      if (waited || (activation && (!probeOwner || result.activation !== probeOwner))) {
        if (!waited) await sleep();
        probeOwner = activation?.();
        health = await ready();
        waited = false;
        continue; // Only the full read after fresh web and MCP probes can pass.
      }
      return { ...health, localChecks: { ...health.localChecks, handoff: { ...hosts, ok: true } } };
    }
    const adopted = hosts.completed + markers.completed;
    if (adopted > highWater) {
      highWater = adopted;
      progress = `waiting for live-work handoff - adopted ${hosts.completed} of ${hosts.total} - resolved ${markers.completed} of ${markers.total} prior markers`;
    }
    const keys = [...(markers.blockingKeys ?? [])].sort();
    let message = progress;
    if (keys.length) {
      message += HANDOFF_BLOCKING_MARKERS;
      for (const [index, key] of keys.entries()) {
        const safe = key.replace(/[^A-Za-z0-9:_-]/g, "-").slice(0, 100);
        if (message.length + safe.length + 20 >= HANDOFF_PHASE_MAX_LENGTH) {
          message += ` and ${keys.length - index} more`;
          break;
        }
        message += index === 0 ? safe : ` ${safe}`;
      }
    }
    if (message !== lastPhase) {
      lastPhase = message;
      phase(message);
    }
    await sleep();
    waited = true;
  }
  return health;
}
