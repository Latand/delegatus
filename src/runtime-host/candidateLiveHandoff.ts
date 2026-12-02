import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import type { ProcessIdentity, ProcessIdentityStatus } from "@/lib/processIdentity";

type HostRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "structuredHost" | "hostExitProcess">;
export type CandidateHandoffCensus = Record<string, number>;

type HandoffRowSelection =
  | { purpose: "adoption" }
  | { purpose: "census"; includeCold?: readonly string[] };

export function readCandidateHandoffRows(directory: string, sqlite: boolean, selection: HandoffRowSelection): Map<string, HostRow> {
  if (!sqlite) {
    const file = path.join(directory, "agent-registry.json");
    if (!fs.statSync(file, { throwIfNoEntry: false })) return new Map();
    const registry = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: Record<string, HostRow> };
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) throw new Error("the registry's host rows are unreadable");
    return new Map(Object.entries(registry.entries));
  }
  const file = path.join(directory, "agent-registry.sqlite");
  if (!fs.statSync(file, { throwIfNoEntry: false })) {
    if (fs.statSync(path.join(directory, "agent-registry.json"), { throwIfNoEntry: false })) throw new Error("the SQLite registry is missing");
    return new Map();
  }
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
      const rows = db.query<{ row_key: string; value_json: string }, []>(`
        SELECT row_key, value_json FROM ${table}
        WHERE collection='entries' AND (
          (json_type(value_json, '$.structuredHost')='object'
            AND (json_extract(value_json, '$.status') IN ('live', 'idle', 'starting', 'handoff')
              OR json_extract(value_json, '$.pendingAction')='handoff'))
          ${additionalCensusRows}
        )
      `).all();
      const result = new Map(rows.map(row => [row.row_key, JSON.parse(row.value_json) as HostRow]));
      if (selection.purpose === "adoption") return result;
      const missing = selection.includeCold?.filter(key => !result.has(key));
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

export function candidateHandoffCensus(
  rows: ReadonlyMap<string, HostRow>, status: ProcessStatus,
): CandidateHandoffCensus {
  const census: CandidateHandoffCensus = Object.create(null);
  for (const [key, row] of rows) {
    const host = row.structuredHost;
    const process = host?.process ?? (row.pendingAction === "handoff" ? host?.exitProcess ?? row.hostExitProcess : null);
    if (!process) continue;
    if (!Number.isSafeInteger(process.pid) || process.pid <= 0) throw new Error("an incumbent host has no verifiable process identity");
    const disposition = status(process);
    if (disposition === "dead") continue;
    if (disposition !== "alive" || !Number.isSafeInteger(row.claimEpoch) || row.claimEpoch < 0) {
      throw new Error("an incumbent host's process or writer epoch could not be verified");
    }
    census[key] = row.claimEpoch;
  }
  return census;
}

/** Keep every initial obligation and demotion marker, including a marker whose
 * native process exited. A later observation can only raise the required epoch. */
export function candidateHandoffAtFence(
  before: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>, status: ProcessStatus,
): CandidateHandoffCensus {
  const census: CandidateHandoffCensus = Object.assign(Object.create(null), before);
  for (const [key, epoch] of Object.entries(candidateHandoffCensus(rows, status))) {
    census[key] = Math.max(census[key] ?? 0, epoch);
  }
  for (const [key, row] of rows) {
    if (row.pendingAction !== "handoff") continue;
    // Legacy handoffs only recorded the row epoch.
    const epoch = row.structuredHost?.releaseHandoffClaimEpoch ?? row.claimEpoch;
    if (typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
      throw new Error("an incumbent handoff marker has no verifiable writer epoch");
    }
    census[key] = Math.max(census[key] ?? 0, epoch);
  }
  return census;
}

export function candidateHandoffAdopted(
  expected: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
  owns: (claimOwner: string, process: ProcessIdentity) => boolean,
): { total: number; completed: number } {
  const entries = Object.entries(expected);
  const completed = entries.filter(([key, epoch]) => {
    const row = rows.get(key);
    const host = row?.structuredHost;
    return row?.claimOwner && (row.status === "live" || row.status === "idle")
      && row.pendingAction !== "handoff" && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch > epoch
      && host?.writerClaimEpoch === row.claimEpoch && host.process && owns(row.claimOwner, host.process);
  }).length;
  return { total: entries.length, completed };
}
