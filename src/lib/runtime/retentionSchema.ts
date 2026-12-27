import path from "node:path";
import type { Database } from "bun:sqlite";
import { mayRunStateStartupMutation, stateOwner } from "../stateOwnership";

export const ATTEMPT_PROTECTION_INDEXES = "CREATE INDEX IF NOT EXISTS pending ON directories(file) WHERE version IS NULL";
export const TEMPORARY_DATA_INDEXES = `CREATE INDEX IF NOT EXISTS candidates_due ON candidates(checkedAt,directory);
  CREATE INDEX IF NOT EXISTS namespaces_due ON namespaces(checkedAt,directory)`;

/** The sweep helper creates these databases lazily. Test for an empty schema
 * in the same SQLite transaction that installs it, so a concurrent opener
 * cannot turn first creation into repair of an existing store. */
export function initializeRetentionSchema(db: Database, tables: string, indexes: string) {
  db.transaction(() => {
    const creating = stateOwner() === "tool" && !db.query("SELECT 1 FROM sqlite_master LIMIT 1").get();
    db.exec(tables);
    if (creating || mayRunStateStartupMutation(path.dirname(db.filename))) db.exec(indexes);
  })();
}
