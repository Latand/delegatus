import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import { sameRecordedProcessIdentity, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";

export type CandidateHandoffRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "structuredHost">
  & Partial<Pick<AgentRegistryEntry, "hostExitProcess" | "pendingHostExits" | "structuredTerminationSurvivors" | "structuredWriterRetired" | "updatedAt">>;
type HostRow = CandidateHandoffRow;
type CensusHost = { epoch: number; process: ProcessIdentity; claimOwner: string | null; quiet: boolean };
// An in-flight deployment may have saved the older, epoch-only census.
export type CandidateHandoffCensus = Record<string, number | CensusHost>;

type ProcessStatus = (process: ProcessIdentity) => ProcessIdentityStatus;
type ClaimInFence = (claimOwner: string) => boolean;
interface SettlementEvidence {
  processStatus: ProcessStatus;
  withoutOutstandingWork: (rows: ReadonlyMap<string, HostRow>) => ReadonlySet<string>;
}

function validEpoch(epoch: unknown): epoch is number {
  return typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0;
}

function recordedProcess(value: unknown): value is ProcessIdentity {
  if (!value || typeof value !== "object") return false;
  const process = value as Partial<ProcessIdentity>;
  return typeof process.pid === "number" && Number.isSafeInteger(process.pid) && process.pid > 0
    && typeof process.startIdentity === "string" && process.startIdentity.length > 0
    && typeof process.bootEpoch === "string" && process.bootEpoch.length > 0;
}

export function isCandidateHandoffCensus(value: unknown): value is CandidateHandoffCensus {
  return !!value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every(host => validEpoch(host)
    || (!!host && typeof host === "object" && validEpoch(host.epoch) && recordedProcess(host.process)
      && (host.claimOwner === null || typeof host.claimOwner === "string") && typeof host.quiet === "boolean"));
}

export function readCandidateHandoffRows(directory: string, sqlite: boolean, keys?: readonly string[]): Map<string, HostRow> {
  if (!sqlite) {
    const file = path.join(directory, "agent-registry.json");
    if (!fs.statSync(file, { throwIfNoEntry: false })) return new Map();
    const registry = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: Record<string, HostRow> };
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) throw new Error("the registry's host rows are unreadable");
    return new Map(keys
      ? keys.flatMap(key => Object.hasOwn(registry.entries!, key) ? [[key, registry.entries![key]!] as const] : [])
      : Object.entries(registry.entries));
  }
  const file = path.join(directory, "agent-registry.sqlite");
  if (!fs.statSync(file, { throwIfNoEntry: false })) {
    if (fs.statSync(path.join(directory, "agent-registry.json"), { throwIfNoEntry: false })) throw new Error("the SQLite registry is missing");
    return new Map();
  }
  const db = new Database(file, { readonly: true });
  try {
    if (keys) {
      // An exit may have moved the exact row into cold storage.
      const table = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_records'").get() ? "registry_records"
        : db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_hot_rows'").get() ? "registry_hot_rows" : "registry_rows";
      const read = db.query<{ value_json: string }, [string]>(`SELECT value_json FROM ${table} WHERE collection='entries' AND row_key=?`);
      return db.transaction(() => new Map(keys.flatMap(key => {
        const row = read.get(key);
        return row ? [[key, JSON.parse(row.value_json) as HostRow] as const] : [];
      })))();
    }
    const table = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_hot_rows'").get() ? "registry_hot_rows" : "registry_rows";
    const rows = db.query<{ row_key: string; value_json: string }, []>(`
      SELECT row_key, value_json FROM ${table}
      WHERE collection='entries'
        AND json_type(value_json, '$.structuredHost')='object'
        AND (json_extract(value_json, '$.status') IN ('live', 'idle', 'starting', 'handoff')
          OR json_extract(value_json, '$.pendingAction')='handoff')
    `).all();
    return new Map(rows.map(row => [row.row_key, JSON.parse(row.value_json) as HostRow]));
  } finally { db.close(); }
}

function hostQuiet(host: HostRow["structuredHost"]): boolean {
  return !!host && host.activeTurnRef === null && Array.isArray(host.pendingAttention)
    && host.pendingAttention.length === 0 && Array.isArray(host.activeFlags) && host.activeFlags.length === 0
    && host.attentionVerified !== false && !host.agentStateAttention?.unverified && !host.agentStateAttention?.pending?.length
    && !host.pendingPermissions?.length && !host.pendingQuestions?.length && !host.pendingToolUses?.length
    && !host.providerRetry;
}

function recordLiveHost(row: HostRow, status: ProcessStatus): CensusHost | null {
  const process = row.structuredHost?.process;
  if (!process || !validEpoch(row.claimEpoch)) return null;
  const disposition = status(process);
  if (disposition === "dead") return null;
  if (disposition !== "alive" || !recordedProcess(process)) throw new Error("an incumbent host's process identity could not be verified at the fence");
  return { epoch: row.claimEpoch, claimOwner: row.claimOwner, process, quiet: hostQuiet(row.structuredHost) };
}

export function candidateHandoffCensus(
  rows: ReadonlyMap<string, HostRow>, live: (process: ProcessIdentity) => boolean, claimInFence: ClaimInFence = () => true,
): CandidateHandoffCensus {
  return Object.fromEntries([...rows].flatMap(([key, row]) => {
    const host = row.claimOwner && claimInFence(row.claimOwner) && ["live", "idle", "starting", "handoff"].includes(row.status)
      ? recordLiveHost(row, process => live(process) ? "alive" : "dead") : null;
    return host ? [[key, host] as const] : [];
  }));
}

/** Retain hosts alive entering the fence, including those released or exited
 * during demotion. Late hosts must still belong to the incumbent or have a
 * same-epoch release marker written since this census began. */
export function candidateHandoffAtFence(
  before: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  status: ProcessStatus, claimInFence: ClaimInFence = () => true, startedAt?: string,
): CandidateHandoffCensus {
  const census: CandidateHandoffCensus = Object.assign(Object.create(null), before);
  for (const [key, row] of rows) {
    const previous = census[key];
    if (previous !== undefined && row.claimEpoch <= (typeof previous === "number" ? previous : previous.epoch)) continue;
    const claimed = row.claimOwner && claimInFence(row.claimOwner);
    const host = row.structuredHost;
    // Old, interrupted promotions have no start time. Retain a possible live
    // transfer when that record cannot establish when its marker was written.
    const releasedHere = row.claimOwner === null && row.pendingAction === "handoff"
      && host && host.releaseHandoffClaimEpoch === row.claimEpoch && host.writerClaimEpoch === row.claimEpoch
      && (startedAt === undefined || (row.updatedAt !== undefined && row.updatedAt >= startedAt));
    if ((!claimed && !releasedHere) || !["live", "idle", "starting", "handoff"].includes(row.status)) continue;
    const captured = recordLiveHost(row, status);
    if (captured) census[key] = captured;
  }
  return census;
}

function settled(row: HostRow, subject: CensusHost, status: ProcessStatus): boolean {
  if (row.claimEpoch !== subject.epoch || (row.claimOwner !== null && row.claimOwner !== subject.claimOwner)
    || row.pendingAction !== null || row.structuredWriterRetired || row.structuredTerminationSurvivors?.length
    || row.pendingHostExits?.length) return false;
  const host = row.structuredHost;
  const process = host?.process ?? host?.exitProcess ?? row.hostExitProcess;
  if (!process || !sameRecordedProcessIdentity(process, subject.process)
    || (host && host.writerClaimEpoch !== subject.epoch)) return false;
  if (host?.process && hostQuiet(host) && row.claimOwner === null && (row.status === "idle" || row.status === "live")) return true;
  return status(subject.process) === "dead" && (host ? hostQuiet(host) : subject.quiet)
    && (row.status === "idle" || row.status === "live" || row.status === "dead" || row.status === "unhosted");
}

export function candidateHandoffAdopted(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean,
  settlement?: SettlementEvidence,
): { total: number; completed: number } {
  const entries = Object.entries(expected);
  const awaitingWorkCheck = new Map<string, HostRow>();
  let completed = entries.filter(([key, subject]) => {
    const row = rows.get(key);
    if (!row) return false;
    const host = row.structuredHost;
    const epoch = typeof subject === "number" ? subject : subject.epoch;
    if (row.claimOwner && (row.status === "live" || row.status === "idle")
      && row.pendingAction !== "handoff" && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch > epoch
      && host?.writerClaimEpoch === row.claimEpoch && host.process && owns(row.claimOwner, host.process)) return true;
    if (settlement && typeof subject !== "number" && settled(row, subject, settlement.processStatus)) awaitingWorkCheck.set(key, row);
    return false;
  }).length;
  if (settlement && awaitingWorkCheck.size > 0) {
    const clear = settlement.withoutOutstandingWork(awaitingWorkCheck);
    for (const key of awaitingWorkCheck.keys()) if (clear.has(key)) completed++;
  }
  return { total: entries.length, completed };
}
