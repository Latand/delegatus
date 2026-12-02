import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Database } from "bun:sqlite";
import { installHandoffWriteClock, readHandoffClock, type HandoffClock } from "@/lib/runtime/handoffWriteClock";
import type { RegistryFile } from "./registry";

/** A keyed reader uses its own registry transaction, including optimistic
 * release attempts that are subsequently retried under the write lock. */
const readers = new WeakMap<RegistryFile, (scopes: string[]) => HandoffClock>();
export function bindRegistryHandoffClock(file: RegistryFile, db: Database) {
  readers.set(file, scopes => readHandoffClock(db, scopes, ["registry_rows_releases"]));
}
export function registryHandoffClock(file: RegistryFile, scopes: string[]) {
  const read = readers.get(file);
  const clock = read ? read(scopes) : file._handoffClock;
  if (!clock) throw new Error("missing registry handoff write history");
  return clock;
}

/** A second release in one epoch cannot replace the first writer's verdict. */
export function freshReleaseEpoch(file: RegistryFile, key: string, epoch: number): boolean {
  if (!readers.has(file) && file._handoffClock?.tracksReleaseEpochs !== true) return false;
  const scope = "released:" + key;
  const stored = registryHandoffClock(file, [scope]).ticks[scope];
  const floor = stored === undefined ? 0 : stored;
  return Number.isSafeInteger(floor) && floor >= 0 && floor <= epoch;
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
  const before = JSON.parse(beforePayload ?? "{}");
  const clock: HandoffClock = before._handoffClock ?? { lineage: randomBytes(16).toString("hex"), ticks: {} };
  let attested = false;
  // An epoch floor survives clearing the last release, row deletion and
  // compaction. One integer per session also covers releases without proof.
  for (const snapshot of [before, after]) {
    for (const [key, entry] of Object.entries((snapshot.entries ?? {}) as RegistryFile["entries"])) {
      const released = entry.structuredHost?.releasedWriter;
      // A predecessor can drop or reinitialize JSON bookkeeping. It cannot
      // certify that an epoch already present in its snapshot never released.
      const epoch = snapshot === before && before._handoffClock?.tracksReleaseEpochs !== true
        ? entry.claimEpoch : released?.epoch;
      if (epoch !== undefined && Number.isSafeInteger(epoch)) {
        const scope = "released:" + key;
        clock.ticks[scope] = Math.max(clock.ticks[scope] ?? 0, epoch + 1);
      }
      if (snapshot === after && released?.settlement) attested = true;
    }
  }
  if (!attested) {
    after._handoffClock = { lineage: randomBytes(16).toString("hex"), tracksReleaseEpochs: true,
      ticks: Object.fromEntries(Object.entries(clock.ticks).filter(([scope]) => scope.startsWith("released:"))) };
    return JSON.stringify(after) + "\n";
  }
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
  after._handoffClock = { ...clock, tracksReleaseEpochs: true };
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
  const epoch = (row: string) => `json_extract(${row}.value_json,'$.structuredHost.releasedWriter.epoch')`;
  installHandoffWriteClock(db, {
    registry_rows: row => [`CASE WHEN ${row}.collection='entries' THEN 'released:' || ${row}.row_key END`],
  }, { group: "_releases", filter: row => `${row}.collection='entries' AND ${epoch(row)} IS NOT NULL`,
    floor: row => `${epoch(row)} + 1` });
}
