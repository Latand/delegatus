import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { installHandoffWriteClock, readHandoffClock, type HandoffClock } from "@/lib/runtime/handoffWriteClock";
import type { RegistryFile } from "./registry";

/** A keyed reader uses its own registry transaction, including optimistic
 * release attempts that are subsequently retried under the write lock. */
const readers = new WeakMap<RegistryFile, (scopes: string[]) => HandoffClock>();
export function bindRegistryHandoffClock(file: RegistryFile, db: Database) {
  readers.set(file, scopes => readHandoffClock(db, scopes));
}
export function registryHandoffClock(file: RegistryFile, scopes: string[]) {
  const read = readers.get(file);
  const clock = read ? read(scopes) : file._handoffClock;
  if (!clock) throw new Error("missing registry handoff write history");
  return clock;
}

const deliveries = ["heldDeliveries", "deliveryOperationOwners"];
const bookkeeping = ["version", "_sqliteRevision", "_jsonStoreId", "_handoffClock"];
type JsonRow = Record<string, unknown>;
function rowScopes(collection: string, key: string, row: JsonRow): string[] {
  if (collection === "entries") return registryEntryScopes(key, row as unknown as RegistryFile["entries"][string]);
  if (collection === "conversations") {
    const conversation = row as unknown as RegistryFile["conversations"][string];
    const scopes = ["conversation:" + key];
    const generation = conversation.generations?.[0];
    if (generation) scopes.push("session:" + conversation.engine + ":" + generation.id, "path:" + generation.path);
    if (conversation.generations?.length !== 1 || generation?.host || conversation.migration) scopes.push("*");
    return scopes;
  }
  if (deliveries.includes(collection)) {
    const ids = [row.conversationId, row.runtimeConversationId].filter(id => typeof id === "string");
    const scopes = ids.map(id => "conversation:" + id);
    if (!scopes.length || row.origin || (row.command as JsonRow | undefined)?.origin) scopes.push("*");
    return scopes;
  }
  return ["*"];
}

export function registryEntryScopes(key: string, entry: RegistryFile["entries"][string]): string[] {
  const host = entry.structuredHost;
  const scopes = ["session:" + key];
  if (entry.artifactPath) scopes.push("path:" + entry.artifactPath);
  for (const process of [host?.process, host?.exitProcess, entry.hostExitProcess]) {
    if (process?.pid) scopes.push("pid:" + process.pid);
  }
  if (entry.host || entry.pendingHostExits?.length || entry.structuredTerminationSurvivors?.length || entry.previousHostExit) scopes.push("*");
  return scopes;
}

/** JSON commits the clock in the same rename as the payload. A predecessor
 * which drops this field loses the lineage; the next import starts a new one. */
export function advanceJsonRegistryClock(beforePayload: string | null, payload: string): string {
  const after = JSON.parse(payload);
  // Most JSON mutations have no outstanding release. Renew the lineage in
  // constant bookkeeping space until a writer actually installs one.
  if (!Object.values(after.entries as RegistryFile["entries"]).some(entry => entry.structuredHost?.releasedWriter?.settlement)) {
    after._handoffClock = { lineage: randomBytes(16).toString("hex"), ticks: {} };
    return JSON.stringify(after) + "\n";
  }
  const before = JSON.parse(beforePayload ?? "{}");
  const clock: HandoffClock = before._handoffClock ?? { lineage: randomBytes(16).toString("hex"), ticks: {} };
  const advance = (scopes: Iterable<string>) => {
    for (const scope of new Set(scopes)) clock.ticks[scope] = (clock.ticks[scope] ?? 0) + 1;
  };
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    if (bookkeeping.includes(name) || isDeepStrictEqual(before[name], after[name])) continue;
    if (!["entries", "conversations", ...deliveries].includes(name)) { advance(["*"]); continue; }
    const oldRows = before[name] ?? {};
    const newRows = after[name] ?? {};
    for (const key of new Set([...Object.keys(oldRows), ...Object.keys(newRows)])) {
      if (isDeepStrictEqual(oldRows[key], newRows[key])) continue;
      advance([oldRows[key], newRows[key]].flatMap(row => row ? rowScopes(name, key, row) : []));
    }
  }
  after._handoffClock = clock;
  return JSON.stringify(after) + "\n";
}

export function installRegistryHandoffClock(db: Database) {
  const rows = (r: string) => {
    const collection = r + ".collection";
    const field = (key: string) => `json_extract(${r}.value_json,'$.${key}')`;
    return [
      `CASE ${collection} WHEN 'entries' THEN 'session:' || ${r}.row_key WHEN 'conversations' THEN 'conversation:' || ${r}.row_key
        WHEN 'heldDeliveries' THEN 'conversation:' || ${field("conversationId")} WHEN 'deliveryOperationOwners' THEN 'conversation:' || ${field("conversationId")}
        ELSE '*' END`,
      `CASE WHEN ${collection}='entries' THEN 'path:' || ${field("artifactPath")} END`,
      `CASE WHEN ${collection}='conversations' THEN 'session:' || ${field("engine")} || ':' || ${field("generations[0].id")} END`,
      `CASE WHEN ${collection}='conversations' THEN 'path:' || ${field("generations[0].path")} END`,
      `CASE WHEN ${collection}='conversations' AND (json_array_length(${r}.value_json,'$.generations') IS NOT 1
        OR ${field("generations[0].host")} IS NOT NULL OR ${field("migration")} IS NOT NULL) THEN '*' END`,
      ...["structuredHost.process.pid", "structuredHost.exitProcess.pid", "hostExitProcess.pid"].map(key =>
        `CASE WHEN ${collection}='entries' THEN 'pid:' || ${field(key)} END`),
      `CASE WHEN ${collection}='entries' AND (${field("host")} IS NOT NULL OR json_array_length(${r}.value_json,'$.pendingHostExits')>0
        OR json_array_length(${r}.value_json,'$.structuredTerminationSurvivors')>0 OR ${field("previousHostExit")} IS NOT NULL) THEN '*' END`,
      `CASE WHEN ${collection} IN ('heldDeliveries','deliveryOperationOwners') AND
        (${field("origin")} IS NOT NULL OR ${field("command.origin")} IS NOT NULL OR ${field("conversationId")} IS NULL) THEN '*' END`,
      `CASE WHEN ${collection} IN ('heldDeliveries','deliveryOperationOwners') THEN 'conversation:' || ${field("runtimeConversationId")} END`,
    ];
  };
  installHandoffWriteClock(db, {
    registry_rows: rows, registry_archive: () => ["'*'"], registry_cold: () => ["'*'"],
    registry_meta: r => [`CASE WHEN ${r}.key <> 'revision' THEN '*' END`],
    registry_antigravity_agent_states: () => ["'*'"],
  });
}
