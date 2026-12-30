#!/usr/bin/env bun
/** Private inventory for a possible downgrade. Read one consistent snapshot.
 * No service imports, live discovery, global settings or launch operations. */
import { Database } from "bun:sqlite";
import { readMemoryRollout, ROLLOUT_FILE } from "../src/lib/memory/rollout";
import { dirname, isAbsolute, join } from "node:path";
import { statSync } from "node:fs";
import type { RoleMemoryRule } from "../src/lib/memory/roleTypes";
import type { RoleMemorySelection } from "../src/lib/memory/roleSelection";

// Pin the previous reader's limit even if future selectors change it.
export const LEGACY_BLOCK_BYTES = 24_000;
type Saved = Pick<RoleMemorySelection, "pipelineId" | "stageId" | "attempt" | "block">;
type Key = Omit<Saved, "block">;
type Row = { row_key: string; value_json: string };
function requireField(ok: boolean): asserts ok { if (!ok) throw Error("unexpected memory inventory"); }
const identifier = (s: unknown) => typeof s === "string" && s.length > 0 && s.length <= 512 && !Array.from(s).some(c => c.charCodeAt(0) < 32);
const ids = (list: string[] | undefined) => {
  if (list === undefined) return [];
  requireField(Array.isArray(list) && list.every(identifier));
  return list;
};

export function inspectMemoryCopy(filename: string, now = Date.now(), settings = join(dirname(filename), ROLLOUT_FILE)) {
  if (!isAbsolute(settings)) throw Error("expected an absolute path to the settings");
  if (!isAbsolute(filename) || !statSync(filename).isFile()) throw Error("expected an absolute path to the backup");
  const db = new Database(filename, { readonly: true, strict: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    const collections = db.query<{ collection: string; schema_version: number }, []>(
      "SELECT collection,schema_version FROM state_collections WHERE collection IN ('role_memory','role_memory_selection')",
    ).all();
    requireField(collections.length === 2 && collections.every(c => c.schema_version === 1));
    const overrides: { id: string; until: string; expired: boolean; covers: string[] }[] = [];
    const conflicts: { id: string; holdsOver: string[]; conflictsWith: string[] }[] = [];
    const live = new Set<string>(), newerEvidence = new Set<string>(), merged = new Map<string, string>();
    let active = 0;
    const rules = db.query<Row, []>("SELECT row_key,value_json FROM state_rows WHERE collection='role_memory' AND row_key>'r:' AND row_key<'r;' ORDER BY row_key");
    for (const row of rules.iterate()) {
      const r = JSON.parse(row.value_json) as RoleMemoryRule;
      requireField(r.kind === "rule" && identifier(r.id) && row.row_key === "r:" + r.id && ["active", "archived", "merged"].includes(r.state));
      // The older build understands accepted forms. It can change an
      // unedited message decision or the active rule it was folded into.
      if (r.versionOf) continue;
      if (r.state === "merged") {
        requireField(identifier(r.mergedInto));
        merged.set(r.id, r.mergedInto!);
      }
      if (r.operatorWord !== undefined) {
        requireField(typeof r.operatorWord?.at === "string" && Number.isFinite(Date.parse(r.operatorWord.at)));
        newerEvidence.add(r.id);
      }
      if (r.source?.origin === "decision" && r.source.reviewId === undefined
        && (r.wordingRevision ?? r.revisedBy)?.by !== "agent") newerEvidence.add(r.id);
      if (r.state !== "active") continue;
      active++;
      live.add(r.id);
      const covers = ids(r.covers), conflictsWith = ids(r.conflictsWith), holdsOver = ids(r.holdsOver);
      if (r.expiresAt !== undefined || covers.length) {
        requireField(typeof r.expiresAt === "string" && Number.isFinite(Date.parse(r.expiresAt)));
        overrides.push({ id: r.id, until: r.expiresAt, expired: Date.parse(r.expiresAt) <= now, covers });
      }
      if (holdsOver.length || conflictsWith.length) conflicts.push({ id: r.id, holdsOver, conflictsWith });
    }

    // Each merge edge is followed at most once, including malformed cycles.
    for (const id of newerEvidence) {
      const successor = merged.get(id);
      if (successor) newerEvidence.add(successor);
    }
    const operatorWords = [...live].filter(id => newerEvidence.has(id));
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
    const rollout = readMemoryRollout(settings);
    return { rollout, inspectedAt: new Date(now).toISOString(), legacyBytes: LEGACY_BLOCK_BYTES, active, selections,
      overrides, conflicts, operatorWords, oversized,
      needsReview: !!(overrides.length || conflicts.length || operatorWords.length || oversized.length || ["unreadable", "invalid"].includes(rollout.source)) };
  } finally { db.close(); }
}

if (import.meta.main) {
  try {
    if (process.argv.length < 3 || process.argv.length > 4) throw Error("expected a database and optional settings path");
    const inventory = inspectMemoryCopy(process.argv[2], Date.now(), process.argv[3]);
    console.log(JSON.stringify(inventory, null, 2));
    if (inventory.needsReview) process.exitCode = 2;
  } catch {
    // Database and parse diagnostics can contain rule text.
    console.error("Memory preflight unavailable. Supply one readable, consistent state.sqlite backup by absolute path. Verify its schema and integrity before proceeding.");
    process.exitCode = 1;
  }
}
