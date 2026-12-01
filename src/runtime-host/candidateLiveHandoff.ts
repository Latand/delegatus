import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import { bootEpochProvesExit, sameRecordedProcessIdentity, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";

export type CandidateHandoffRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "structuredHost">
  & Partial<Pick<AgentRegistryEntry, "hostExitProcess" | "pendingHostExits" | "structuredTerminationSurvivors" | "structuredWriterRetired" | "updatedAt">>;
type HostRow = CandidateHandoffRow;
interface CensusHost {
  epoch: number;
  process: ProcessIdentity;
  claimOwner: string | null;
  quiet: boolean;
  eventCursor?: number;
  activeTurn?: { id: string; cursor: number };
}
export type CandidateSettlementRow = CandidateHandoffRow & {
  requiredCursor: number;
  fencedTurn?: CensusHost["activeTurn"];
};
// An in-flight deployment may have saved the older, epoch-only census.
export type CandidateHandoffCensus = Record<string, number | CensusHost>;

type ProcessStatus = (process: ProcessIdentity) => ProcessIdentityStatus;
type ClaimInFence = (claimOwner: string) => boolean;
interface SettlementEvidence {
  processStatus: ProcessStatus;
  withoutOutstandingWork: (rows: ReadonlyMap<string, CandidateSettlementRow>) => ReadonlySet<string>;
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
      && (host.claimOwner === null || typeof host.claimOwner === "string") && typeof host.quiet === "boolean"
      && (host.eventCursor === undefined || validEpoch(host.eventCursor))
      && (host.activeTurn === undefined || (typeof host.activeTurn?.id === "string" && host.activeTurn.id.length > 0
        && validEpoch(host.activeTurn.cursor) && validEpoch(host.eventCursor) && host.activeTurn.cursor <= host.eventCursor))));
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
        AND (json_type(value_json, '$.structuredHost.process')='object'
          OR (json_extract(value_json, '$.pendingAction')='handoff' AND json_type(value_json, '$.structuredHost')='object'))
    `).all();
    return new Map(rows.map(row => [row.row_key, JSON.parse(row.value_json) as HostRow]));
  } finally { db.close(); }
}

function hostQuiet(host: HostRow["structuredHost"], exceptOpenTurn = false): boolean {
  return !!host && (exceptOpenTurn || host.activeTurnRef === null) && Array.isArray(host.pendingAttention)
    && host.pendingAttention.length === 0 && Array.isArray(host.activeFlags) && blockingHostActivityFlags(host.activeFlags).length === 0
    && host.attentionVerified !== false && !host.agentStateAttention?.unverified && !host.agentStateAttention?.pending?.length
    && !host.pendingPermissions?.length && !host.pendingQuestions?.length && !host.pendingToolUses?.length
    && !host.providerRetry;
}

/** Missing claim fields cannot establish a different owner. */
export function mayBeIncumbentClaim(claimant: ProcessIdentity | null, owner: ProcessIdentity): boolean {
  return !claimant || (claimant.pid === owner.pid
    && (!claimant.startIdentity || !owner.startIdentity || claimant.startIdentity === owner.startIdentity)
    && !bootEpochProvesExit(claimant.bootEpoch, owner.bootEpoch));
}

function censusProcess(row: HostRow): ProcessIdentity | null {
  const host = row.structuredHost;
  if (!host || host.process || row.pendingAction !== "handoff") return host?.process ?? null;
  const retained = host.exitProcess ?? row.hostExitProcess;
  if (!retained) throw new Error("an incumbent handoff marker has no verifiable process identity");
  return retained;
}

function recordLiveHost(row: HostRow, process: ProcessIdentity, status: ProcessStatus, claimOwner: string | null): CensusHost | null {
  const disposition = status(process);
  if (disposition === "dead") return null;
  if (disposition !== "alive" || !recordedProcess(process)) throw new Error("an incumbent host's process identity could not be verified at the fence");
  if (!validEpoch(row.claimEpoch)) throw new Error("an incumbent host has no verifiable writer epoch");
  return { epoch: row.claimEpoch, claimOwner, process, ...fencedWork(row.structuredHost) };
}

function fencedWork(host: HostRow["structuredHost"], previous?: CensusHost): Pick<CensusHost, "quiet" | "activeTurn" | "eventCursor"> {
  const quiet = hostQuiet(host);
  const cursor = host?.eventCursor;
  if (!validEpoch(cursor)) return { quiet };
  // Until a captured turn's end is durable, a later idle checkpoint alone
  // cannot discharge it. Other unexplained activity still needs live columns.
  const activeTurn = quiet ? previous?.activeTurn
    : host?.activeTurnRef && hostQuiet(host, true) ? { id: host.activeTurnRef, cursor } : undefined;
  return { quiet: quiet && !activeTurn, eventCursor: Math.max(previous?.eventCursor ?? 0, cursor), activeTurn };
}

export function candidateHandoffCensus(
  rows: ReadonlyMap<string, HostRow>, live: (process: ProcessIdentity) => boolean, claimInFence: ClaimInFence = () => true,
): CandidateHandoffCensus {
  return candidateHandoffAtFence({}, rows, process => live(process) ? "alive" : "dead", claimInFence);
}

/** Both observations include ownerless listeners. Exact writer release during
 * demotion leaves the native process and writer epoch, even on incumbents
 * that never wrote a handoff marker. Only known foreign claims can be skipped. */
export function candidateHandoffAtFence(
  before: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  status: ProcessStatus, claimInFence: ClaimInFence = () => true,
): CandidateHandoffCensus {
  const census: CandidateHandoffCensus = Object.assign(Object.create(null), before);
  for (const [key, row] of rows) {
    const previous = census[key];
    if (previous !== undefined && row.claimEpoch <= (typeof previous === "number" ? previous : previous.epoch)) {
      const host = row.structuredHost;
      if (typeof previous !== "number" && row.claimEpoch === previous.epoch && host?.writerClaimEpoch === previous.epoch
        && validEpoch(host.eventCursor)) {
        const process = censusProcess(row);
        if (process && sameRecordedProcessIdentity(process, previous.process)) {
          census[key] = { ...previous, ...fencedWork(host, previous) };
        }
      }
      continue;
    }
    const host = row.structuredHost;
    const release = host?.releasedWriter;
    const releasedOwner = release && typeof release.owner === "string" && release.owner.length > 0
      && release.epoch === row.claimEpoch && host?.writerClaimEpoch === release.epoch
      && recordedProcess(release.process) && host.process && sameRecordedProcessIdentity(host.process, release.process)
      ? release.owner : null;
    const owner = row.claimOwner ?? releasedOwner;
    if (owner !== null && !claimInFence(owner)) continue;
    const process = censusProcess(row);
    if (!process) continue;
    const captured = recordLiveHost(row, process, status, owner);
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
  const disposition = status(subject.process);
  if (disposition === "unverified") return false;
  if (host ? !hostQuiet(host) : !subject.quiet && !subject.activeTurn) return false;
  return disposition === "dead" || (!!host?.process && subject.claimOwner !== null && row.claimOwner === null);
}

export function candidateHandoffAdopted(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean,
  settlement?: SettlementEvidence,
): { total: number; completed: number } {
  const entries = Object.entries(expected);
  const awaitingWorkCheck = new Map<string, CandidateSettlementRow>();
  let completed = entries.filter(([key, subject]) => {
    const row = rows.get(key);
    if (!row) return false;
    const host = row.structuredHost;
    const epoch = typeof subject === "number" ? subject : subject.epoch;
    if (row.claimOwner && (row.status === "live" || row.status === "idle")
      && row.pendingAction !== "handoff" && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch > epoch
      && host?.writerClaimEpoch === row.claimEpoch && host.process && owns(row.claimOwner, host.process)) return true;
    if (settlement && typeof subject !== "number" && settled(row, subject, settlement.processStatus)) {
      const cursor = host?.eventCursor ?? subject.eventCursor;
      if (validEpoch(cursor)) awaitingWorkCheck.set(key, {
        ...row, requiredCursor: Math.max(cursor, subject.eventCursor ?? 0), fencedTurn: subject.activeTurn,
      });
    }
    return false;
  }).length;
  if (settlement && awaitingWorkCheck.size > 0) {
    const clear = settlement.withoutOutstandingWork(awaitingWorkCheck);
    for (const key of awaitingWorkCheck.keys()) if (clear.has(key)) completed++;
  }
  return { total: entries.length, completed };
}
