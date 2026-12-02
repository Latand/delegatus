import type { Database } from "bun:sqlite";
import path from "node:path";
import { databaseFileIdentity } from "@/lib/state/currentDatabase";
import { assertStateStartupMutation } from "@/lib/stateOwnership";

/** Each authority owns its part of the release vector. The trigger runs even
 * for a predecessor writer. Deleting or moving a row advances its old scope. */
export type WriteScopes = (row: "OLD" | "NEW") => string[];

const table = "handoff_write_clock";

interface ClockOptions {
  filter?: (row: "OLD" | "NEW") => string;
  group?: string;
  /** Keep the highest committed release epoch even if the registry row is removed. */
  floor?: (row: "OLD" | "NEW") => string;
}
export function installHandoffWriteClock(db: Database, sources: Record<string, WriteScopes>, options: ClockOptions = {}): void {
  const { filter, group = "", floor } = options;
  const objects = new Set(db.query<{ name: string }, []>(
    "SELECT name FROM sqlite_master WHERE name GLOB 'handoff_write_*'").all().map(row => row.name));
  const statements: string[] = [];
  if (!objects.has(table)) {
    statements.push(`CREATE TABLE IF NOT EXISTS ${table} (scope TEXT PRIMARY KEY, tick INTEGER NOT NULL) WITHOUT ROWID`);
  }
  for (const [source, scopes] of Object.entries(sources)) {
    for (const action of ["INSERT", "UPDATE", "DELETE"] as const) {
      const name = `handoff_write_${source}${group}_${action.toLowerCase()}`;
      if (objects.has(name)) continue;
      const sides: ("OLD" | "NEW")[] = action === "UPDATE" ? ["OLD", "NEW"] : [action === "DELETE" ? "OLD" : "NEW"];
      const selected = sides.flatMap(row => scopes(row).map(expression =>
        `SELECT ${expression} AS scope, ${floor ? floor(row) : "1"} AS mark`)).join(" UNION ");
      const when = filter ? " WHEN " + sides.map(filter).join(" OR ") : "";
      statements.push(`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${action} ON ${source}${when} BEGIN
        INSERT INTO ${table}(scope, tick) SELECT scope, mark FROM (${selected}) WHERE scope IS NOT NULL AND mark IS NOT NULL
        ON CONFLICT(scope) DO UPDATE SET tick=${floor ? "max(tick, excluded.tick)" : "tick+1"};
      END`);
    }
  }
  if (!statements.length) return;
  assertStateStartupMutation(path.dirname(db.filename), "handoff write tracking");
  const install = () => {
    for (const sql of statements) db.exec(sql);
    // Repair cannot certify the interval during which a trigger was missing.
    db.exec(`DELETE FROM ${table} WHERE scope GLOB 'lineage:*'`);
    db.exec(`INSERT INTO ${table} VALUES ('lineage:' || hex(randomblob(16)), 0)`);
  };
  if (db.inTransaction) install();
  else db.transaction(install).immediate();
}

export interface HandoffClock {
  lineage: string;
  tracksReleaseEpochs?: true;
  ticks: Record<string, number>;
}

export function readHandoffClock(db: Database, scopes: readonly string[], requiredSources: readonly string[] = []): HandoffClock {
  // A previous release can have the clock table but only a subset of its triggers.
  if (requiredSources.length) {
    const names = requiredSources.flatMap(source => ["insert", "update", "delete"].map(action => `handoff_write_${source}_${action}`));
    const count = db.query<{ n: number }, [string]>(
      "SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name IN (SELECT value FROM json_each(?))"
    ).get(JSON.stringify(names))?.n;
    if (count !== names.length) throw new Error("incomplete handoff write history");
  }
  const lineage = db.query<{ scope: string }, []>(`SELECT scope FROM ${table} WHERE scope GLOB 'lineage:*' LIMIT 1`).get()?.scope;
  if (!lineage) throw new Error("handoff write history unavailable");
  const rows = db.query<{ scope: string; tick: number }, [string]>(
    `SELECT scope,tick FROM ${table} WHERE scope IN (SELECT value FROM json_each(?))`).all(JSON.stringify(scopes));
  const incarnation = databaseFileIdentity(db.filename);
  const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get();
  if (!incarnation || !schema) throw new Error("unverified handoff write history");
  return { lineage: JSON.stringify([lineage, incarnation, schema.schema_version]), ticks: Object.fromEntries(rows.map(row => [row.scope, row.tick])) };
}

export function handoffVersion(clock: HandoffClock, scopes: Iterable<string>, advancing: ReadonlySet<string> = new Set()) {
  if (!clock?.lineage || !clock.ticks) throw new Error("handoff write history unavailable");
  return [clock.lineage, ...Array.from(new Set(scopes)).sort().map(scope => {
    const tick = (clock.ticks[scope] ?? 0) + Number(advancing.has(scope));
    if (!Number.isSafeInteger(tick) || tick < 0) throw new Error("invalid handoff write history");
    return [scope, tick];
  })];
}

export const conversationScope = (sql: string) => `'conversation:' || ${sql}`;
export const sessionScope = (sql: string) => `'session:' || ${sql}`;
