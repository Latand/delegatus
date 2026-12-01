import fs from "node:fs";
import path from "node:path";
import { Database } from "bun:sqlite";
import type { AgentRegistryEntry } from "@/lib/agent/registry";
import type { ProcessIdentity } from "@/lib/processIdentity";

type HostRow = Pick<AgentRegistryEntry, "status" | "claimEpoch" | "claimOwner" | "pendingAction" | "structuredHost">;
export type CandidateHandoffCensus = Record<string, number>;

export function readCandidateHandoffRows(directory: string, sqlite: boolean): Map<string, HostRow> {
  if (!sqlite) {
    const file = path.join(directory, "agent-registry.json");
    if (!fs.existsSync(file)) return new Map();
    const registry = JSON.parse(fs.readFileSync(file, "utf8")) as { entries?: Record<string, HostRow> };
    if (!registry.entries || typeof registry.entries !== "object" || Array.isArray(registry.entries)) throw new Error("the registry's host rows are unreadable");
    return new Map(Object.entries(registry.entries));
  }
  const file = path.join(directory, "agent-registry.sqlite");
  if (!fs.existsSync(file)) {
    if (fs.existsSync(path.join(directory, "agent-registry.json"))) throw new Error("the SQLite registry is missing");
    return new Map();
  }
  const db = new Database(file, { readonly: true });
  try {
    const hot = db.query("SELECT 1 FROM sqlite_schema WHERE name='registry_hot_rows'").get();
    const table = hot ? "registry_hot_rows" : "registry_rows";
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

export function candidateHandoffCensus(
  rows: ReadonlyMap<string, HostRow>, live: (process: ProcessIdentity) => boolean,
): CandidateHandoffCensus {
  return Object.fromEntries([...rows].flatMap(([key, row]) => {
    const process = row.structuredHost?.process;
    return row.claimOwner && process && ["live", "idle", "starting", "handoff"].includes(row.status) && live(process)
      && Number.isSafeInteger(row.claimEpoch) && row.claimEpoch >= 0 ? [[key, row.claimEpoch] as const] : [];
  }));
}

/** The frozen predecessor can name an additional release that completed
 * between the first read and the fence. The durable marker identifies it. */
export function candidateHandoffAtFence(
  before: CandidateHandoffCensus, rows: ReadonlyMap<string, HostRow>,
): CandidateHandoffCensus {
  const marked = [...rows].flatMap(([key, row]) => {
    const epoch = row.structuredHost?.releaseHandoffClaimEpoch;
    return row.pendingAction === "handoff" && typeof epoch === "number" && Number.isSafeInteger(epoch) && epoch >= 0
      ? [[key, Math.max(epoch, Object.hasOwn(before, key) ? before[key]! : 0)] as const] : [];
  });
  return { ...before, ...Object.fromEntries(marked) };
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
