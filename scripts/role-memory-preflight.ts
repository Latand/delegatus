#!/usr/bin/env bun
/** Private inventory for a possible downgrade. Read one consistent snapshot.
 * No service imports, live discovery, global settings or launch operations. */
import { constants, Database } from "bun:sqlite";
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { existsSync, statSync } from "node:fs";
import type { RoleMemorySelection } from "../src/lib/memory/roleSelection";

// Pin the previous reader's limit even if future selectors change it.
export const LEGACY_BLOCK_BYTES = 24_000;
type Saved = Pick<RoleMemorySelection, "pipelineId" | "stageId" | "attempt" | "block">;
type Key = Omit<Saved, "block">;
type Row = { row_key: string; value_json: string };
function requireField(ok: boolean): asserts ok { if (!ok) throw Error("unexpected memory inventory"); }
const identifier = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 512 && !Array.from(s).some(c => c.charCodeAt(0) < 32);
export function inspectMemoryCopy(filename: string) {
  if (!isAbsolute(filename) || !statSync(filename).isFile()) throw Error("expected an absolute path to the backup");
  // Immutable reads ignore uncheckpointed pages. Require a standalone backup.
  if (["-wal", "-shm", "-journal"].some(suffix => existsSync(filename + suffix))) throw Error("expected a standalone backup");
  const uri = pathToFileURL(filename);
  uri.search = "mode=ro&immutable=1";
  const db = new Database(uri.href, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI | constants.SQLITE_OPEN_NOFOLLOW);
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const collections = db.query<{ collection: string; schema_version: number }, []>(
      "SELECT collection,schema_version FROM state_collections WHERE collection IN ('role_memory','role_memory_selection')",
    ).all();
    requireField(collections.length === 2 && collections.every(c => c.schema_version === 1));
    const active = db.query<{ n: number }, []>(`
      SELECT count(*) AS n FROM state_rows WHERE collection='role_memory'
        AND row_key > 'r:' AND row_key < 'r;' AND json_extract(value_json,'$.state')='active'
        AND json_extract(value_json,'$.versionOf') IS NULL`).get()!.n;
    // Inventory all oversized selections. A terminal flag alone cannot prove
    // that nobody will resume a conversation. Include orphaned rows, too.
    const oversized: Array<Key & { bytes: number; pipeline: string; stage: string }> = [];
    const states = db.query<{ lane: string; stage: string | null }, [string, string, number]>(`
      SELECT json_extract(p.value_json,'$.state') AS lane,
        (SELECT json_extract(a.value,'$.state') FROM json_each(p.value_json,'$.runs') AS r,
          json_each(r.value,'$.attempts') AS a WHERE json_extract(r.value,'$.stageId')=?2 AND json_extract(a.value,'$.n')=?3 LIMIT 1) AS stage
      FROM state_rows AS p WHERE p.collection IN ('pipelines','pipelines_archive') AND p.row_key=?1
      ORDER BY p.collection LIMIT 1`);
    let selections = 0;
    const saved = db.query<Row, []>("SELECT row_key,value_json FROM state_rows WHERE collection='role_memory_selection' ORDER BY row_key");
    for (const row of saved.iterate()) {
      const { pipelineId, stageId, attempt, block } = JSON.parse(row.value_json) as Saved;
      requireField(identifier(pipelineId) && identifier(stageId) && Number.isSafeInteger(attempt) && attempt > 0
        && typeof block === "string" && row.row_key === JSON.stringify([pipelineId, stageId, attempt]));
      selections++;
      const bytes = Buffer.byteLength(block);
      if (bytes <= LEGACY_BLOCK_BYTES) continue;
      const state = states.get(pipelineId, stageId, attempt);
      oversized.push({ pipelineId, stageId, attempt, bytes, pipeline: state?.lane ?? "unknown", stage: state?.stage ?? "unknown" });
    }
    return { legacyBytes: LEGACY_BLOCK_BYTES, active, selections, oversized, needsReview: oversized.length > 0,
      claudeResume: "A resumed Claude conversation can keep its original rules, including a limited selection from before the update, even when memory is switched off. Start a new conversation to use the current rules. The effect of compaction is unverified." };
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    if (process.argv.length !== 3) throw Error("expected a database path");
    const inventory = inspectMemoryCopy(process.argv[2]);
    console.log(JSON.stringify(inventory, null, 2));
    if (inventory.needsReview) process.exitCode = 2;
  } catch {
    // Database and parse diagnostics can contain rule text.
    console.error("Memory preflight unavailable. Supply one readable, consistent state.sqlite backup by absolute path. Verify its schema and integrity before proceeding.");
    process.exitCode = 1;
  }
}
