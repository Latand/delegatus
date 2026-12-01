import fs from "node:fs";
import { createHash } from "node:crypto";
import { writeJsonDurably } from "@/lib/state/durableJson";
import path from "node:path";
import { hostWorkCheckpoint } from "@/lib/runtime/hostWorkCheckpoint";
import { blockingHostActivityFlags } from "@/lib/runtime/hostActivityFlags";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import { bootEpochProvesExit, sameRecordedProcessIdentity, type ProcessIdentity, type ProcessIdentityStatus } from "@/lib/processIdentity";

export type CandidateHandoffRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "structuredHost">
  & Partial<Pick<AgentRegistryEntry, "hostExitProcess" | "hostExitCheckpoint" | "pendingHostExits" | "structuredTerminationSurvivors" | "structuredWriterRetired" | "updatedAt">>;
type HostRow = CandidateHandoffRow;
interface FencedRef { id: string; cursor: number }
export interface FencedWork {
  quiet: boolean;
  eventCursor?: number;
  activeTurn?: FencedRef; // Earlier censuses recorded one turn.
  turns?: FencedRef[];
  attention?: FencedRef[];
  activityCursor?: number;
  unidentifiedWork?: boolean;
}
interface CensusHost extends FencedWork {
  epoch: number;
  process: ProcessIdentity;
  claimOwner: string | null;
}
export type CandidateSettlementRow = CandidateHandoffRow & { work: FencedWork };
// An in-flight deployment may have saved the older, epoch-only census.
export type CandidateHandoffCensus = Record<string, number | CensusHost>;

type ProcessStatus = (process: ProcessIdentity) => ProcessIdentityStatus;
type ClaimInFence = (claimOwner: string) => boolean;
interface SettlementEvidence {
  processStatus: ProcessStatus;
  veto: { has(key: string): boolean; record(key: string): void };
  withoutOutstandingWork: (rows: ReadonlyMap<string, CandidateSettlementRow>) => ReadonlySet<string>;
}

/** Each fence has one durable veto per census row. Concurrent verifiers only
 * add files, so a restart or another row's refusal cannot erase a decision. */
export function handoffSettlementVeto(directory: string, fence: string) {
  const filename = (key: string) => path.join(directory, createHash("sha256").update(JSON.stringify([fence, key])).digest("hex"));
  return {
    has: (key: string) => fs.statSync(filename(key), { throwIfNoEntry: false }) !== undefined,
    record: (key: string) => writeJsonDurably(filename(key), false),
  };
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
      && (host.unidentifiedWork === undefined || typeof host.unidentifiedWork === "boolean")
      && (host.activityCursor === undefined || (validEpoch(host.activityCursor) && validEpoch(host.eventCursor) && host.activityCursor <= host.eventCursor))
      && (host.activeTurn === undefined || validRef(host.activeTurn, host.eventCursor))
      && [host.turns, host.attention].every(refs => refs === undefined || (Array.isArray(refs)
        && refs.every(ref => validRef(ref, host.eventCursor))))));
}

function validRef(value: unknown, cursor: unknown): boolean {
  const ref = value as Partial<FencedRef> | null;
  return !!ref && typeof ref.id === "string" && ref.id.length > 0
    && validEpoch(ref.cursor) && validEpoch(cursor) && ref.cursor <= cursor;
}

export function openHandoffDatabase(filename: string) {
  const sqlite = process.getBuiltinModule?.("bun:sqlite") as typeof import("bun:sqlite") | undefined;
  if (!sqlite) throw new Error("SQLite handoff evidence is unavailable");
  return new sqlite.Database(filename, { readonly: true });
}

export function readCandidateHandoffRows(directory: string, sqlite: boolean, selection?: readonly string[] | { include: readonly string[] }): Map<string, HostRow> {
  const only = selection && !("include" in selection) ? selection : undefined;
  if (!sqlite) {
    const file = path.join(directory, "agent-registry.json");
    if (!fs.statSync(file, { throwIfNoEntry: false })) return new Map();
    const registry = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: Record<string, HostRow> };
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) throw new Error("the registry's host rows are unreadable");
    return new Map(only
      ? only.flatMap(key => Object.hasOwn(registry.entries!, key) ? [[key, registry.entries![key]!] as const] : [])
      : Object.entries(registry.entries));
  }
  const file = path.join(directory, "agent-registry.sqlite");
  if (!fs.statSync(file, { throwIfNoEntry: false })) {
    if (fs.statSync(path.join(directory, "agent-registry.json"), { throwIfNoEntry: false })) throw new Error("the SQLite registry is missing");
    return new Map();
  }
  const db = openHandoffDatabase(file);
  try {
    return db.transaction(() => {
      const hot = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_hot_rows'").get() ? "registry_hot_rows" : "registry_rows";
      const result = new Map<string, HostRow>();
      if (!only) {
        const rows = db.query<{ row_key: string; value_json: string }, []>(`
          SELECT row_key, value_json FROM ${hot} WHERE collection='entries'
            AND (json_type(value_json, '$.structuredHost.process')='object'
              OR (json_extract(value_json, '$.pendingAction')='handoff' AND json_type(value_json, '$.structuredHost')='object'))
        `).all();
        for (const row of rows) result.set(row.row_key, JSON.parse(row.value_json));
      }
      // Refresh previously captured keys even if the terminal checkpoint moved them to cold storage.
      const keys = only ?? (selection && "include" in selection ? selection.include : []);
      if (keys.length) {
        const all = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_records'").get() ? "registry_records" : hot;
        const read = db.query<{ value_json: string }, [string]>(`SELECT value_json FROM ${all} WHERE collection='entries' AND row_key=?`);
        for (const key of keys) {
          if (result.has(key)) continue;
          const row = read.get(key);
          if (row) result.set(key, JSON.parse(row.value_json));
        }
      }
      return result;
    })();
  } finally { db.close(); }
}

type WorkCheckpoint = ReturnType<typeof hostWorkCheckpoint>;

function workIdentified(work: WorkCheckpoint): boolean {
  return (work.activeTurnRef === null || (typeof work.activeTurnRef === "string" && work.activeTurnRef.length > 0))
    && Array.isArray(work.pendingAttention) && work.pendingAttention.every(id => typeof id === "string" && id.length > 0)
    && Array.isArray(work.activeFlags) && work.attentionVerified === true;
}

function exitCheckpoint(row: HostRow, subject: CensusHost) {
  const exit = row.hostExitCheckpoint;
  if (exit?.writerClaimEpoch === subject.epoch && recordedProcess(exit.process)
    && sameRecordedProcessIdentity(exit.process, subject.process) && validEpoch(exit.eventCursor)) return exit;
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

function recordLiveHost(row: HostRow, process: ProcessIdentity, status: ProcessStatus, claimOwner: string | null, previous?: CensusHost): CensusHost | null {
  const disposition = status(process);
  if (disposition === "dead") return null;
  if (disposition !== "alive" || !recordedProcess(process)) throw new Error("an incumbent host's process identity could not be verified at the fence");
  if (!validEpoch(row.claimEpoch)) throw new Error("an incumbent host has no verifiable writer epoch");
  return { epoch: row.claimEpoch, claimOwner, process, ...fencedWork(row.structuredHost && hostWorkCheckpoint(row.structuredHost), previous) };
}

function capturedTurns(subject?: FencedWork): FencedRef[] {
  return subject?.turns ?? (subject?.activeTurn ? [subject.activeTurn] : []);
}

function capturedWorkKnown(work: FencedWork): boolean {
  return !work.unidentifiedWork && (work.quiet || capturedTurns(work).length > 0
    || (work.attention?.length ?? 0) > 0 || work.activityCursor !== undefined);
}

function refreshRefs(previous: FencedRef[], ids: string[], cursor: number): FencedRef[] {
  const refs = new Map(previous.map(ref => [ref.id, ref.cursor]));
  for (const id of ids) refs.set(id, Math.max(cursor, refs.get(id) ?? 0));
  return Array.from(refs, ([id, cursor]) => ({ id, cursor }));
}

export function fencedWork(host: (WorkCheckpoint & { beforeTerminal?: WorkCheckpoint }) | null | undefined, previous?: FencedWork): FencedWork {
  if (host?.beforeTerminal) previous = captureWork(host.beforeTerminal, previous);
  return captureWork(host, previous);
}

function captureWork(host: WorkCheckpoint | null | undefined, previous?: FencedWork): FencedWork {
  const cursor = host?.eventCursor;
  if (!host || !validEpoch(cursor)) return { quiet: false };
  const turns = refreshRefs(capturedTurns(previous), host.activeTurnRef ? [host.activeTurnRef] : [], cursor);
  const attention = refreshRefs(previous?.attention ?? [], host.pendingAttention ?? [], cursor);
  const identified = (!previous || capturedWorkKnown(previous)) && workIdentified(host);
  const activityCursor = Array.isArray(host.activeFlags) && blockingHostActivityFlags(host.activeFlags).length
    ? Math.max(cursor, previous?.activityCursor ?? 0) : previous?.activityCursor;
  return {
    quiet: identified && !turns.length && !attention.length && activityCursor === undefined,
    eventCursor: Math.max(previous?.eventCursor ?? 0, cursor),
    ...(turns.length > 0 && { turns }), ...(attention.length > 0 && { attention }),
    ...(activityCursor !== undefined && { activityCursor }),
    ...(!identified && { unidentifiedWork: true }),
  };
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
      if (typeof previous !== "number" && row.claimEpoch === previous.epoch) {
        const process = host?.process ?? host?.exitProcess ?? row.hostExitProcess;
        const work = host && !host.signalDomain?.retired && host.writerClaimEpoch === previous.epoch
          ? hostWorkCheckpoint(host) : exitCheckpoint(row, previous);
        if (work && validEpoch(work.eventCursor) && process && sameRecordedProcessIdentity(process, previous.process)) {
          census[key] = { epoch: previous.epoch, process, claimOwner: previous.claimOwner, ...fencedWork(work, previous) };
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
    // A reclaim can advance the writer while the native session stays open.
    // Keep the original fence for ambiguous replacements; adoption can still prove succession.
    if (previous !== undefined && (typeof previous === "number" || !sameRecordedProcessIdentity(process, previous.process)
      || !validEpoch(previous.eventCursor) || previous.unidentifiedWork || !validEpoch(host?.eventCursor)
      || host?.writerClaimEpoch !== row.claimEpoch)) continue;
    const captured = recordLiveHost(row, process, status, owner, previous);
    if (captured) census[key] = captured;
  }
  return census;
}

function settlementWork(row: HostRow, subject: CensusHost, status: ProcessStatus) {
  const host = row.structuredHost;
  const release = host?.releasedWriter;
  if (!host || !release || typeof release.settlement !== "string"
    || !/^[a-f0-9]{64}$/.test(release.settlement) || release.owner !== subject.claimOwner
    || release.epoch !== subject.epoch || row.claimEpoch !== subject.epoch || host.writerClaimEpoch !== subject.epoch
    || !recordedProcess(release.process) || !sameRecordedProcessIdentity(release.process, subject.process)
    || !host.process || !sameRecordedProcessIdentity(host.process, subject.process)
    || row.claimOwner !== null || row.status !== "idle" || row.pendingAction !== null || row.structuredWriterRetired
    || row.structuredTerminationSurvivors?.length || row.pendingHostExits?.length
    || host.signalDomain?.retired || status(subject.process) === "unverified") return;
  const current = fencedWork(hostWorkCheckpoint(host));
  if (current.quiet && !subject.unidentifiedWork && validEpoch(subject.eventCursor)
    && current.eventCursor! >= subject.eventCursor) return current;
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
    if (!row) {
      if (settlement && typeof subject !== "number" && !settlement.veto.has(key)) settlement.veto.record(key);
      return false;
    }
    const host = row.structuredHost;
    const epoch = typeof subject === "number" ? subject : subject.epoch;
    if (row.claimOwner && (row.status === "live" || row.status === "idle")
      && row.pendingAction !== "handoff" && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch > epoch
      && host?.writerClaimEpoch === row.claimEpoch && host.process && owns(row.claimOwner, host.process)) return true;
    if (settlement && typeof subject !== "number" && row.claimOwner === null && !settlement.veto.has(key)) {
      const work = settlementWork(row, subject, settlement.processStatus);
      if (work) awaitingWorkCheck.set(key, { ...row, work });
      else if (host?.releasedWriter?.settlement) settlement.veto.record(key);
    }
    return false;
  }).length;
  if (settlement && awaitingWorkCheck.size > 0) {
    let clear: ReadonlySet<string>;
    try { clear = settlement.withoutOutstandingWork(awaitingWorkCheck); }
    catch (error) {
      for (const key of awaitingWorkCheck.keys()) settlement.veto.record(key);
      throw error;
    }
    for (const key of awaitingWorkCheck.keys()) {
      if (clear.has(key) && !settlement.veto.has(key)) completed++;
      else settlement.veto.record(key);
    }
  }
  return { total: entries.length, completed };
}
