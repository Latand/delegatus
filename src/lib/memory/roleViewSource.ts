import { createHash } from "node:crypto";
import type { Database, SQLQueryBindings } from "bun:sqlite";
import { statePath } from "@/lib/configDir";
import { databaseFileIdentity, openCurrentDatabase } from "@/lib/state/currentDatabase";
import { inRowOrder } from "@/lib/state/sqliteStateStore";
import { observeSqlite } from "@/lib/sqliteReadAttribution";
import { canonicalProject, projectAliasSnapshot } from "@/lib/projects/aliases";
import { pendingRoleViewQuery, roleViewQueries } from "./roleViewQueries";
import { canonicalScope, roleMemoryCollection, RoleMemoryRefusal } from "./roleStore";
import { isCrossProjectRoleScope, scopeProject, scopeRole } from "./roleScopes";
import type { RoleMemoryRow, RoleMemoryRule, RoleMemoryScopeRow, ScopeHistoryEntry } from "./roleTypes";
import { yieldToRuntime } from "@/lib/cooperative";
import { heldBack, legacyAcceptedRules, ruleExpired, scopeChars } from "./roleConsolidate";
import { performanceSpans } from "@/lib/performanceSpans";
import { leftRules, leftScope } from "./rolePanelSchema";
import { historyEntries, historyEntryIdentity, historyEntryKey, historyUndoKey, scopeWithEntries, type StoredHistoryEntry, type StoredHistoryUndo } from "./roleHistoryRows";

// One read-only connection across compiled Viewer bundles; changing state roots
// closes it. openCurrentDatabase reopens it after a restore at the same path.
const owner = globalThis as typeof globalThis & {
  __llvCurationVersionReader?: { file: string; db: Database; generation: number };
  __llvRoleViewReader?: { file: string; db: Database; generation: number };
  __llvProfileBasisReader?: { file: string; db: Database; generation: number };
  __llvPrivacyRevisionReader?: { file: string; db: Database; generation: number };
  __llvRoleViewGeneration?: number;
  __llvCurationRules?: { file: string; identity: string | null; bytes: number;
    rows: Map<string, { revision: number; row: CurationRuleInput | null; bytes: number }> };
  __llvCurationInputs?: { file: string; identity: string | null; bytes: number;
    rows: Map<string, { stamp: string; row: CurationScopeInput; calls: ScopeCalls; bytes: number }> };
  __llvScopeHistoryDigests?: { file: string; identity: string | null; bytes: number;
    rows: Map<string, { revision: number; digest: ScopeHistoryDigest; bytes: number }> };
  __llvActiveRuleTexts?: { file: string; identity: string | null; rows: Map<string, { clock: number; revision: number; row: StoredRuleText }> };
  __llvCurationScopeProjection?: { file: string; identity: string | null; bytes: number;
    rows: Map<string, { revision: number; row: RoleMemoryScopeRow; bytes: number }> };
};
type ReaderSlot = "__llvRoleViewReader" | "__llvCurationVersionReader" | "__llvProfileBasisReader" | "__llvPrivacyRevisionReader";
function reader(slot: ReaderSlot = "__llvRoleViewReader") {
  const file = statePath("state.sqlite");
  if (owner[slot]?.file === file) return owner[slot].db;
  owner[slot]?.db.close();
  owner[slot] = undefined;
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = openCurrentDatabase(file, () => {
    const opened = observeSqlite(new sqlite.Database(file, { readonly: true, strict: true }), slot === "__llvPrivacyRevisionReader" ? "memory.privacy.revision" : "memory.view");
    opened.exec("PRAGMA busy_timeout = 0");
    return opened;
  });
  const generation = owner.__llvRoleViewGeneration = (owner.__llvRoleViewGeneration ?? 0) + 1;
  owner[slot] = { file, db, generation };
  return db;
}

/** Rule rows include archived texts and reasons. Request and scope bookkeeping
 * cannot invalidate privacy work. This reader never shares a history snapshot. */
export function privacyRuleRevision(): string {
  const file = statePath("state.sqlite");
  const identity = databaseFileIdentity(file)!;
  const db = reader("__llvPrivacyRevisionReader");
  db.exec("BEGIN");
  try {
    const meta = db.query<{ imported_at: string }, []>(
      "SELECT imported_at FROM state_collections WHERE collection='role_memory'").get();
    if (!meta) return "";
    const clock = db.query<{ revision: string }, []>(
      "SELECT CAST(revision AS TEXT) AS revision FROM role_memory_privacy_revision WHERE singleton=1").get();
    return JSON.stringify([identity, meta.imported_at, clock?.revision ?? "0"]);
  } finally { db.exec("ROLLBACK"); }
}

/** Version tokens belong to the same shared connection as the memo's reads.
 * PRAGMA data_version is connection-relative: separate compiled bundles must
 * never compare tokens minted by independent connections or counters. */
export function roleViewVersion(): string { return readVersion("__llvRoleViewReader"); }
/** A version observer must not share a cooperative history cursor's SQLite
 * read snapshot, which can hide peer commits until that cursor closes. */
export function curationReadVersion(): string { return readVersion("__llvCurationVersionReader"); }
function readVersion(slot: "__llvRoleViewReader" | "__llvCurationVersionReader"): string {
  const file = statePath("state.sqlite");
  if (databaseFileIdentity(file) === null) return "missing";
  const db = reader(slot);
  const version = db.query<{ data_version: number }, []>("PRAGMA data_version").get()!.data_version;
  const schema = db.query<{ schema_version: number }, []>("PRAGMA schema_version").get()!.schema_version;
  return `${owner[slot]!.generation}:${databaseFileIdentity(file)}:${version}:${schema}`;
}
function keys(query: keyof typeof roleViewQueries, bindings: string[] = [], slot: ReaderSlot = "__llvRoleViewReader"): string[] {
  const db = reader(slot);
  const read = (sql: string) => db.query<{ row_key: string }, string[]>(sql).all(...bindings);
  let rows;
  try { rows = read(roleViewQueries[query]); }
  catch (error) { rows = read(pendingRoleViewQuery(query, error)); }
  return rows.map(row => row.row_key);
}

type HistoryRows = NonNullable<RoleMemoryScopeRow["historyRows"]>;
const SCOPE_CHANGED = "memory scope changed while being read";
/** The key range of a scope's stored history entries. A scope row names
 * `count` rows below sequence `next`; a reader that finds another number read
 * across a write and reads again. */
const historyRange = (rows: HistoryRows): [string, string] => [historyEntryKey(rows.token, 0), historyEntryKey(rows.token, rows.next)];
const HISTORY_ROWS_SQL = "FROM state_rows WHERE collection='role_memory_history' AND row_key >= ? AND row_key < ? ORDER BY row_key";

/** Find the receipt for one displaced wording, including drained history. */
export function hasCuratorRewrite(scope: RoleMemoryScopeRow, id: string, version: string, at: string): boolean {
  if (scope.history.some(entry => entry.by === "curator" && entry.at === at
    && entry.rewritten?.some(edit => edit.id === id && edit.version === version))) return true;
  if (!scope.historyRows) return false;
  return !!reader("__llvCurationVersionReader").query<{ found: number }, [string, string, string, string, string]>(`
    SELECT 1 AS found FROM state_rows h CROSS JOIN json_each(h.value_json, '$.entry.rewritten') edit
    WHERE h.collection='role_memory_history' AND h.row_key >= ? AND h.row_key < ?
      AND json_extract(h.value_json, '$.entry.by')='curator' AND json_extract(h.value_json, '$.entry.at')=?
      AND json_extract(edit.value, '$.id')=? AND json_extract(edit.value, '$.version')=? LIMIT 1
  `).get(...historyRange(scope.historyRows), at, id, version);
}

/** Each forward edit saved its receipt in the source scope, even when it moved
 * the rule. Index one scope's reverted edits for the version-chain walk. */
export function revertedCuratorRewrites(scope: RoleMemoryScopeRow, id: string, at: string): Map<string, string> {
  const passes = new Map<string, string>();
  for (const entry of scope.history) {
    if (entry.by !== "curator" || !entry.pass || entry.revertedAt !== at || entry.undoSkipped?.includes(id)) continue;
    for (const edit of entry.rewritten ?? []) if (edit.id === id) passes.set(edit.version, entry.pass);
  }
  if (scope.historyRows) {
    const rows = reader("__llvCurationVersionReader").query<{ pass: string; version: string }, [string, string, string, string, string]>(`
      SELECT json_extract(h.value_json, '$.entry.pass') AS pass, json_extract(edit.value, '$.version') AS version
      FROM state_rows h CROSS JOIN json_each(h.value_json, '$.entry.rewritten') edit
      WHERE h.collection='role_memory_history' AND h.row_key >= ? AND h.row_key < ?
        AND json_extract(h.value_json, '$.entry.by')='curator' AND json_extract(h.value_json, '$.entry.pass') IS NOT NULL
        AND json_extract(h.value_json, '$.entry.revertedAt')=? AND json_extract(edit.value, '$.id')=?
        AND NOT EXISTS (SELECT 1 FROM json_each(h.value_json, '$.entry.undoSkipped') WHERE value=?)
    `).all(...historyRange(scope.historyRows), at, id, id);
    for (const { pass, version } of rows) passes.set(version, pass);
  }
  return passes;
}

/** A stored scope row with the entries of its history rows ahead of the ones
 * it holds. Undo payloads are read only on request: they are nearly all of a
 * long-lived scope's bytes and nothing but an undo uses them. */
export function scopeRowWithHistory(row: RoleMemoryScopeRow, options: { undo?: boolean; droppedAt?: string } = {}): RoleMemoryScopeRow {
  if (!row.historyRows) return row;
  const db = reader("__llvCurationVersionReader");
  const entries = db.query<{ value_json: string }, [string, string]>(`SELECT value_json ${HISTORY_ROWS_SQL}`)
    .all(...historyRange(row.historyRows)).map(stored => JSON.parse(stored.value_json) as StoredHistoryEntry);
  if (entries.length !== row.historyRows.count) throw new Error(SCOPE_CHANGED);
  if (!options.undo) return scopeWithEntries(row, historyEntries(entries));
  const undo = new Map(db.query<{ value_json: string }, [string, string]>(`SELECT value_json ${HISTORY_ROWS_SQL}`)
    .all(historyUndoKey(row.historyRows.token, 0), historyUndoKey(row.historyRows.token, row.historyRows.next))
    .map(stored => { const held = JSON.parse(stored.value_json) as StoredHistoryUndo; return [held.seq, held.prior] as const; }));
  return scopeWithEntries(row, historyEntries(entries, undo), options.droppedAt);
}

/** A scope as a writer takes it to rewrite its whole history: every entry
 * with its undo payload in the row, and the record that releases the rows. */
export function scopeRowForRewrite(row: RoleMemoryScopeRow, at: string): RoleMemoryScopeRow {
  return scopeRowWithHistory(row, { undo: true, droppedAt: at });
}

/** One stored row; a scope comes with its whole history, without undo payloads. */
export function roleRowWithHistory(key: string): RoleMemoryRow | null {
  const held = roleMemoryCollection();
  for (let attempt = 0; held; attempt++) {
    const row = held.get(key);
    if (row?.kind !== "scope") return row;
    try { return scopeRowWithHistory(row); }
    catch (error) { if (attempt >= 2 || !(error instanceof Error) || error.message !== SCOPE_CHANGED) throw error; }
  }
  return null;
}

/** Every scope among these rows with its whole history, without undo payloads. */
export function rowsWithScopeHistory(rows: RoleMemoryRow[]): RoleMemoryRow[] {
  return rows.flatMap(row => {
    if (row.kind !== "scope" || !row.historyRows) return [row];
    const whole = roleRowWithHistory(`s:${row.scope}`);
    return whole ? [whole] : [];
  });
}

/** What the history drain asks of the stored rows, by key and size only. */
export function scopeHistoryTail(rowKey: string): { entries: number; bytes: number } | null {
  return reader("__llvCurationVersionReader").query<{ entries: number | null; bytes: number }, [string]>(`
    SELECT json_array_length(value_json, '$.history') AS entries, length(CAST(value_json AS BLOB)) AS bytes
    FROM state_rows WHERE collection='role_memory' AND row_key=?
  `).get(rowKey) as { entries: number; bytes: number } | null;
}
/** The oldest stored entries of a scope that carry no curator pass. */
export function oldestOrdinaryHistoryKeys(rows: HistoryRows, limit: number): string[] {
  return reader("__llvCurationVersionReader").query<{ row_key: string }, [string, string, number]>(`
    SELECT row_key FROM state_rows WHERE collection='role_memory_history' AND row_key >= ? AND row_key < ?
      AND json_extract(value_json, '$.entry.pass') IS NULL ORDER BY row_key LIMIT ?
  `).all(...historyRange(rows), limit).map(row => row.row_key);
}
/** Scope rows that record history rows to release. */
export function scopeKeysWithDroppedHistory(): string[] {
  return reader("__llvCurationVersionReader").query<{ row_key: string }, []>(`
    SELECT row_key FROM state_rows WHERE collection='role_memory' AND row_key > 's:' AND row_key < 's;'
      AND json_array_length(value_json, '$.historyDropped') > 0 ORDER BY row_key
  `).all().map(row => row.row_key);
}
/** Keys of the stored rows under one token. */
export function historyKeysOfToken(token: string, limit: number): string[] {
  return reader("__llvCurationVersionReader").query<{ row_key: string }, [string, string, string, string, number]>(`
    SELECT row_key FROM state_rows WHERE collection='role_memory_history'
      AND (row_key >= ? AND row_key < ? OR row_key >= ? AND row_key < ?) LIMIT ?
  `).all(`h:${token}:`, `h:${token};`, `u:${token}:`, `u:${token};`, limit).map(row => row.row_key);
}
/** A scope row's stored revision, without its body. */
export function scopeRowRevision(rowKey: string): number | undefined {
  return reader("__llvCurationVersionReader").query<{ row_revision: number }, [string]>(
    "SELECT row_revision FROM state_rows WHERE collection='role_memory' AND row_key=?").get(rowKey)?.row_revision;
}
/** Every entry stored under one token, undo payloads included, in order. */
export function historyOfToken(token: string): ScopeHistoryEntry[] {
  const db = reader("__llvCurationVersionReader");
  const read = <T>(prefix: string) => db.query<{ value_json: string }, [string, string]>(`SELECT value_json ${HISTORY_ROWS_SQL}`)
    .all(`${prefix}:${token}:`, `${prefix}:${token};`).map(stored => JSON.parse(stored.value_json) as T);
  return historyEntries(read<StoredHistoryEntry>("h"), new Map(read<StoredHistoryUndo>("u").map(held => [held.seq, held.prior] as const)));
}
/** Which tokens the scope rows name, and which they record as released. */
export function historyTokenClaims(): { named: Set<string>; dropped: Set<string> } {
  const db = reader("__llvCurationVersionReader");
  const tokens = (sql: string) => new Set(db.query<{ token: string }, []>(sql).all().map(row => row.token));
  return {
    named: tokens(`SELECT json_extract(value_json, '$.historyRows.token') AS token FROM state_rows
      WHERE collection='role_memory' AND row_key > 's:' AND row_key < 's;' AND json_type(value_json, '$.historyRows') IS NOT NULL`),
    dropped: tokens(`SELECT json_extract(d.value, '$.token') AS token FROM state_rows s, json_each(s.value_json, '$.historyDropped') d
      WHERE s.collection='role_memory' AND s.row_key > 's:' AND s.row_key < 's;'`),
  };
}
/** The release records stored beside the rows. */
export function releasedHistoryTokens(): { token: string; at: string }[] {
  return reader("__llvCurationVersionReader").query<{ token: string; at: string }, []>(`
    SELECT json_extract(value_json, '$.token') AS token, json_extract(value_json, '$.at') AS at FROM state_rows
    WHERE collection='role_memory_history' AND row_key >= 'd:' AND row_key < 'd;' ORDER BY row_key
  `).all();
}
/** Tokens with stored rows that no scope row names and nothing records as
 * released, each with the scope its rows were written for. A writer that
 * predates history rows leaves them when it removes a scope row it joined
 * into another. */
export function unclaimedHistoryTokens(): { token: string; scope: string }[] {
  const db = reader("__llvCurationVersionReader");
  const { named, dropped } = historyTokenClaims();
  const released = new Set(releasedHistoryTokens().map(row => row.token));
  const scope = db.query<{ scope: string }, [string, string]>(
    "SELECT json_extract(value_json, '$.scope') AS scope FROM state_rows WHERE collection='role_memory_history' AND row_key >= ? AND row_key < ? LIMIT 1");
  return db.query<{ token: string }, []>(`SELECT DISTINCT substr(row_key, 3, 16) AS token FROM state_rows WHERE collection='role_memory_history'
      AND (row_key >= 'h:' AND row_key < 'h;' OR row_key >= 'u:' AND row_key < 'u;')`)
    .all().filter(row => !named.has(row.token) && !dropped.has(row.token) && !released.has(row.token))
    .map(row => ({ token: row.token, scope: scope.get(`h:${row.token}:`, `h:${row.token};`)?.scope ?? "" }));
}
/** The identities of every entry a stored scope row holds, rows and tail. */
export function scopeHistoryIdentities(row: RoleMemoryScopeRow): Set<string> {
  const seen = new Set(row.history.map(entry => historyEntryIdentity(entry, row.scope)));
  if (!row.historyRows) return seen;
  // The entry rows only: an identity leaves the undo payload out.
  const stored = reader("__llvCurationVersionReader").query<{ entry: string }, [string, string]>(
    `SELECT json_extract(value_json, '$.entry') AS entry ${HISTORY_ROWS_SQL}`).all(...historyRange(row.historyRows));
  if (stored.length !== row.historyRows.count) throw new Error(SCOPE_CHANGED);
  for (const item of stored) seen.add(historyEntryIdentity(JSON.parse(item.entry) as StoredHistoryEntry["entry"], row.scope));
  return seen;
}

/** Validate a cooperative view after peer writes without decoding scope
 * histories. Missing change history or a large batch refuses the view. */
export function projectViewUnaffectedByChanges(project: string, from: number | undefined, through: number | undefined,
  selected: readonly RoleMemoryRow[], curatorScope?: string | null): boolean {
  if (from === undefined || through === undefined || through < from) return false;
  // Preserve absent lookup dependencies too: a peer can insert a referenced
  // rule or scope after its lookup without changing any selected row.
  const dependencyKeys = new Set<string>();
  const ids = new Set<string>();
  const ruleDependency = (id: string) => { dependencyKeys.add(`r:${id}`); ids.add(id); };
  for (const row of selected) {
    if (row.kind === "rule") {
      ruleDependency(row.id);
      for (const id of [...(row.versions ?? []), ...(row.mergedFrom ?? []),
        ...(row.versionOf ? [row.versionOf] : []), ...(row.splitFrom ? [row.splitFrom] : [])]) ruleDependency(id);
      dependencyKeys.add(`s:${row.scope}`);
      dependencyKeys.add(`s:${canonicalScope(row.scope)}`);
    } else if (row.kind === "scope") {
      dependencyKeys.add(`s:${row.scope}`);
      for (const id of row.active) ruleDependency(id);
    } else dependencyKeys.add(`q:${row.pipelineId}:${row.stageId}:${row.attempt}`);
  }
  const relevantScope = (scope: unknown) => typeof scope === "string" && (curatorScope
    ? canonicalScope(scope) === curatorScope
    : scope === "machine" || isCrossProjectRoleScope(scope) || scopeProject(canonicalScope(scope)) === project);
  const db = reader();
  db.exec("BEGIN");
  try {
    const meta = db.query<{ revision: number; change_floor: number }, []>(
      "SELECT revision, change_floor FROM state_collections WHERE collection='role_memory'").get();
    if (!meta || meta.revision !== through || meta.change_floor > from) return false;
    const changed = db.query<{ row_key: string; inputs: string | null }, [number, number]>(`
      SELECT changes.row_key, CASE WHEN substr(changes.row_key,1,2)='s:' THEN NULL
        ELSE json_extract(row.value_json, '$.kind', '$.scope', '$.mergedInto',
          '$.versionOf', '$.splitFrom', '$.versions', '$.mergedFrom', '$.rewrote', '$.ruleIds') END AS inputs
      FROM (SELECT DISTINCT row_key FROM state_changes
        WHERE collection='role_memory' AND revision>? AND revision<=? LIMIT 257) changes
      LEFT JOIN state_rows row ON row.collection='role_memory' AND row.row_key=changes.row_key
    `).all(from, through);
    if (changed.length > 256 || through > from && !changed.length) return false;
    const sweepPending = curatorScope === undefined && !db.query<{ completed: string | null }, []>(`
      SELECT json_extract(value_json, '$.decisionArchiveSweepCompletedAt') AS completed
      FROM state_rows WHERE collection='role_memory_curation' AND row_key='machine'
    `).get()?.completed;
    for (const row of changed) {
      if (dependencyKeys.has(row.row_key)) return false;
      // Scope identity is in the key; parsing its JSON would also parse its
      // retained history even when only a few metadata fields are extracted.
      if (row.row_key.startsWith("s:")) {
        if (relevantScope(row.row_key.slice(2))) return false;
        continue;
      }
      // Before the one-time budget sweep finishes, even foreign rules affect
      // the machine-wide sweep eligibility shown by this project's status.
      if (sweepPending && row.row_key.startsWith("r:")) return false;
      if (row.inputs === null) continue;
      const [kind, scope, mergedInto, versionOf, splitFrom, versions, mergedFrom, rewrote, ruleIds] = JSON.parse(row.inputs) as unknown[];
      if (kind === "scope" || kind === "rule") {
        if (relevantScope(scope)) return false;
      } else if (kind !== "request") return false;
      const links = [mergedInto, versionOf, splitFrom, rewrote,
        ...(Array.isArray(versions) ? versions : []), ...(Array.isArray(mergedFrom) ? mergedFrom : []),
        ...(Array.isArray(ruleIds) ? ruleIds : [])];
      if (links.some(id => typeof id === "string" && ids.has(id))) return false;
    }
    return true;
  } finally { db.exec("ROLLBACK"); }
}

/** Inspect scope identities without decoding their potentially large histories. */
export function roleScopeKeys(): string[] {
  return roleMemoryCollection() ? keys("scopes").map(key => key.slice(2)) : [];
}

/** Profile reads cannot inherit a cooperative history cursor's old snapshot. */
export function profileScopeKeys(): string[] {
  return roleMemoryCollection() ? keys("scopes", [], "__llvProfileBasisReader").map(key => key.slice(2)) : [];
}

/** Curation selects one scope family in key order. This covered key lookup
 * avoids reading other projects or the row_order behind retained histories. */
export function roleScopeRowKeys(prefix: string): string[] {
  return reader("__llvCurationVersionReader").query<{ row_key: string }, [string, string]>(`
    SELECT row_key FROM state_rows WHERE collection='role_memory'
    AND row_key > ? AND row_key <= ? ORDER BY row_key
  `).all(prefix, `${prefix}\uffff`).map(row => row.row_key);
}

/** Version only the rows a curation summary consumed, including absent keys.
 * Unrelated lessons must not make polling decode retained scope histories. */
export function roleRowRevisionToken(rowKeys: readonly string[]): string { return revisionToken(rowKeys, "__llvRoleViewReader"); }
export type CurationRowObserver = (key: string, revision: number | undefined) => void;
/** Revision columns can sit beyond a large scope JSON value on overflow pages.
 * Small key batches keep this metadata-only validation cooperative too. */
export function* curationRowRevisionSteps(rowKeys: readonly string[], observe?: CurationRowObserver): Generator<null, string> {
  const file = statePath("state.sqlite"), keys = [...new Set(rowKeys)];
  if (databaseFileIdentity(file) === null) return "missing";
  for (let attempt = 0; attempt < 3; attempt++) {
    const identity = databaseFileIdentity(file), rows: { row_key: string; row_revision: number }[] = [];
    for (let start = 0; start < keys.length; start += 8) {
      const batch = keys.slice(start, start + 8);
      const selected = reader("__llvCurationVersionReader").query<{ row_key: string; row_revision: number }, [string]>(
        "SELECT row_key,row_revision FROM state_rows WHERE collection='role_memory' AND row_key IN (SELECT value FROM json_each(?))"
      ).all(JSON.stringify(batch));
      rows.push(...selected);
      if (observe) {
        const revisions = new Map(selected.map(row => [row.row_key, row.row_revision]));
        for (const key of batch) observe(key, revisions.get(key));
      }
      yield null;
    }
    if (databaseFileIdentity(file) === identity) {
      rows.sort((a, b) => a.row_key < b.row_key ? -1 : a.row_key > b.row_key ? 1 : 0);
      return JSON.stringify([identity, rows]);
    }
  }
  throw Error("memory database changed while reading summary revisions");
}
function revisionToken(rowKeys: readonly string[], slot: "__llvRoleViewReader" | "__llvCurationVersionReader"): string {
  const file = statePath("state.sqlite");
  if (databaseFileIdentity(file) === null) return "missing";
  const db = reader(slot);
  for (let attempt = 0; attempt < 3; attempt++) {
    const identity = databaseFileIdentity(file);
    const rows = db.query<{ row_key: string; row_revision: number }, [string]>(`
      SELECT row_key,row_revision FROM state_rows WHERE collection='role_memory'
      AND row_key IN (SELECT value FROM json_each(?)) ORDER BY row_key
    `).all(JSON.stringify(rowKeys));
    if (databaseFileIdentity(file) === identity) return JSON.stringify([identity, rows]);
  }
  throw new Error("memory database changed while reading summary revisions");
}

// Only a matching forward link makes a historical reverse edge live.
function decisionAncestrySql(root: "?" | "archived.row_key") {
  return `WITH RECURSIVE ancestry(key) AS (
  SELECT ${root}
  UNION
  SELECT child.row_key FROM ancestry
    CROSS JOIN state_rows parent ON parent.collection='role_memory' AND parent.row_key=ancestry.key
    CROSS JOIN json_each(parent.value_json, '$.mergedFrom') edge
    CROSS JOIN state_rows child ON child.collection='role_memory' AND child.row_key='r:' || edge.value
  WHERE json_extract(child.value_json, '$.state')='merged'
    AND json_extract(child.value_json, '$.versionOf') IS NULL
    AND 'r:' || json_extract(child.value_json, '$.mergedInto')=parent.row_key
)`;
}

const acceptedSourceSql = `((json_extract(src.value_json, '$.source.origin')='decision'
  AND json_extract(src.value_json, '$.source.reviewId') IS NOT NULL)
  OR json_type(src.value_json, '$.operatorWord') IS NOT NULL
  OR json_extract(src.value_json, '$.id') IN (SELECT value FROM json_each(?)))`;

/** A row that carries the operator's own word, as `acceptedAtSource` reads it:
 * a message decision counts too while no agent has changed its wording. The
 * one-time archive sweep stays limited to form decisions. */
const operatorSourceSql = `(${acceptedSourceSql} OR (json_extract(src.value_json, '$.source.origin')='decision'
  AND COALESCE(json_extract(src.value_json, '$.wordingRevision.by'), json_extract(src.value_json, '$.revisedBy.by'), '') <> 'agent'))`;

/** Called under the writer lease. Project only decision IDs from the committed
 * merge graph. Current writes carry their own inherited IDs on the survivor. */
export function recoverDecisionAncestry(rule: RoleMemoryRule): RoleMemoryRule {
  const edges = rule.mergedFrom?.length;
  if (!edges || rule.operatorAncestrySize === edges) return rule;
  const decisions = reader("__llvCurationVersionReader").query<{ id: string }, [string, string, string]>(`
    ${decisionAncestrySql("?")}
    , sources AS (
      SELECT src.value_json FROM ancestry CROSS JOIN state_rows src ON src.collection='role_memory' AND src.row_key=ancestry.key
      WHERE src.row_key <> ?
    )
    SELECT json_extract(src.value_json, '$.id') AS id FROM sources src WHERE ${operatorSourceSql}
    UNION SELECT value AS id FROM sources src, json_each(src.value_json, '$.acceptedDecisionIds')
    ORDER BY id
  `).all(`r:${rule.id}`, `r:${rule.id}`, JSON.stringify(legacyAcceptedRules));
  const ids = new Set(rule.acceptedDecisionIds);
  for (const { id } of decisions) ids.add(id);
  return { ...rule, operatorAncestrySize: edges, ...(ids.size ? { acceptedDecisionIds: [...ids] } : {}) };
}

/* When the operator gave each decision a curator adopted before rules stored
   that date. The evidence id is the rule id and the passes keep both; a new
   adoption stores the date on the rule, so this list never grows. Read once
   per database, in bounded slices, before the first launch or lesson. */
const DECISION_DATE_PAGE = 100;
const decisionDates = globalThis as typeof globalThis & { __llvDecisionWordDates?: { file: string; dates: Map<string, string> }; __llvDecisionWordDatesPending?: Promise<void> };
export function decisionWordDate(id: string): string | undefined {
  const held = decisionDates.__llvDecisionWordDates;
  return held?.file === statePath("state.sqlite") ? held.dates.get(id) : undefined;
}
export async function prepareDecisionWordDates(): Promise<void> {
  try {
    const file = statePath("state.sqlite");
    if (decisionDates.__llvDecisionWordDates?.file === file || !roleMemoryCollection()) return;
    await (decisionDates.__llvDecisionWordDatesPending ??= readDecisionWordDates(file).finally(() => { decisionDates.__llvDecisionWordDatesPending = undefined; }));
  } catch {
    // Neither a launch nor a write waits for a date; the next one reads again.
    console.warn("[role-memory] operator decision dates unavailable; adoption dates shown");
  }
}
async function readDecisionWordDates(file: string): Promise<void> {
  const dates = new Map<string, string>();
  const page = `WITH page AS MATERIALIZED (SELECT row_key, value_json FROM state_rows WHERE collection='role_memory_curation'
      AND row_key > ? AND row_key < 'r;' ORDER BY row_key LIMIT ${DECISION_DATE_PAGE})
    SELECT page.row_key AS key, json_extract(ref.value, '$.id') AS id, json_extract(ref.value, '$.at') AS at
    FROM page LEFT JOIN json_each(page.value_json, '$.decisionEvidence') ref ON 1 ORDER BY page.row_key`;
  for (let after = "r:"; ;) {
    const rows = reader("__llvCurationVersionReader").query<{ key: string; id: string | null; at: string | null }, [string]>(page).all(after);
    for (const row of rows) if (row.id && row.at) dates.set(row.id, row.at);
    if (!rows.length) break;
    after = rows.at(-1)!.key;
    await yieldToRuntime();
  }
  decisionDates.__llvDecisionWordDates = { file, dates };
}

/** Drive each keyed lookup from the recursive row. SQLite may otherwise put
 * the entire collection on the outside of both joins. UNION terminates cycles.
 * Only the terminal identity crosses into the editorial transaction. */
export function persistedMergeEndpoint(id: string): string | undefined {
  if (!roleMemoryCollection()) return;
  return reader("__llvCurationVersionReader").query<{ id: string }, [string]>(`
    WITH RECURSIVE chain(key) AS (
      SELECT ?
      UNION
      SELECT 'r:' || json_extract(r.value_json, '$.mergedInto')
      FROM chain CROSS JOIN state_rows r ON r.collection='role_memory' AND r.row_key=chain.key
      WHERE json_extract(r.value_json, '$.state')='merged' AND json_extract(r.value_json, '$.versionOf') IS NULL
    )
    SELECT json_extract(r.value_json, '$.id') AS id
    FROM chain CROSS JOIN state_rows r ON r.collection='role_memory' AND r.row_key=chain.key
    WHERE json_extract(r.value_json, '$.state') IN ('active','archived') AND json_extract(r.value_json, '$.versionOf') IS NULL
    LIMIT 1
  `).get(`r:${id}`)?.id;
}

/** The operator writer already holds the lease. Read the committed source
 * identities in one keyed projection and verify their current forward paths. */
export function holdsMergedProjectForm(target: RoleMemoryRule, projects: string[]): boolean {
  if (!target.acceptedDecisionIds?.length) return false;
  const forms = reader("__llvCurationVersionReader").query<{ id: string }, [string, string]>(`
    SELECT ids.value AS id FROM json_each(?) ids CROSS JOIN state_rows src
    ON src.collection='role_memory' AND src.row_key='r:' || ids.value
    WHERE json_extract(src.value_json,'$.kind')='rule' AND json_extract(src.value_json,'$.state')='merged'
      AND json_extract(src.value_json,'$.versionOf') IS NULL
      AND json_extract(src.value_json,'$.source.origin')='decision'
      AND json_extract(src.value_json,'$.source.reviewId') IS NOT NULL
      AND json_extract(src.value_json,'$.source.project') IN (SELECT value FROM json_each(?))
  `).all(JSON.stringify(target.acceptedDecisionIds), JSON.stringify(projects));
  return forms.some(({ id }) => persistedMergeEndpoint(id) === target.id);
}

/** Cold, one-time recovery inventory. Read only archive identities, never texts
 * or request histories. Versions and explicit operator removals stay excluded. */
export function budgetArchiveCandidates(limit?: number, decisionsOnly = false, scopes?: string[]): { id: string; scope: string }[] {
  if (!roleMemoryCollection()) return [];
  return reader("__llvCurationVersionReader").query<{ id: string; scope: string }, SQLQueryBindings[]>(`
    SELECT json_extract(value_json, '$.id') AS id, json_extract(value_json, '$.scope') AS scope
    FROM state_rows AS archived WHERE collection = 'role_memory' AND row_key > 'r:' AND row_key < 'r;'
      ${scopes ? "AND json_extract(value_json, '$.scope') IN (SELECT value FROM json_each(?))" : ""}
      AND json_extract(value_json, '$.state') = 'archived'
      AND json_extract(value_json, '$.versionOf') IS NULL
      AND ((? = 0 AND (json_extract(value_json, '$.sweepReviewedAt') IS NULL
          OR json_extract(value_json, '$.sweepReviewedAt') IS NOT json_extract(value_json, '$.changedAt'))
          AND (json_extract(value_json, '$.reason') = 'budget'
            OR COALESCE(trim(json_extract(value_json, '$.reason')), '') = ''))
        OR (json_extract(value_json, '$.reason') IN ('budget', 'task-specific')
          AND (json_extract(value_json, '$.keptByOperatorAt') IS NOT NULL OR EXISTS (
              ${decisionAncestrySql("archived.row_key")}
              SELECT 1 FROM ancestry CROSS JOIN state_rows src ON src.collection='role_memory' AND src.row_key=ancestry.key
              WHERE ${acceptedSourceSql} OR json_array_length(src.value_json, '$.acceptedDecisionIds') > 0
          ))))
    ORDER BY row_key LIMIT ?
  `).all(...(scopes ? [JSON.stringify(scopes)] : []), Number(decisionsOnly), JSON.stringify(legacyAcceptedRules), limit ?? -1).map(row => ({ ...row, scope: canonicalScope(row.scope) }));
}

/** Curator-only evidence, restricted to the requested rule ids. Usage is
 * attached to lesson requests even when that attempt left no new lesson. */
export function ruleUsageCounts(ids: readonly string[]): Record<string, { applied: number; misled: number }> {
  if (!ids.length || !roleMemoryCollection()) return {};
  const result: Record<string, { applied: number; misled: number }> = {};
  for (const field of ["applied", "misled"] as const) {
    const counts = reader().query<{ id: string; count: number }, [string]>(`
      SELECT u.value AS id, COUNT(*) AS count FROM state_rows s, json_each(s.value_json, '$.${field}') u
      WHERE s.collection='role_memory' AND s.row_key > 'q:' AND s.row_key < 'q;'
        AND u.value IN (SELECT value FROM json_each(?)) GROUP BY u.value
    `).all(JSON.stringify(ids));
    for (const row of counts) (result[row.id] ??= { applied: 0, misled: 0 })[field] = row.count;
  }
  return result;
}

/** Status retains membership, a counted lesson total and compact pass receipts.
 * Retained source history and Undo never enter the cache.
 * A claim changes the counting boundary; a rule edit leaves these inputs intact. */
export type CurationClaim = { lastClaimAt?: string | null; claimRevisions?: Record<string, number> };
type PassCounts = NonNullable<ScopeHistoryEntry["counts"]>;
type ScopeCalls = Map<string, Map<string, PassCounts>>;
export type CurationScopeInput = Pick<RoleMemoryScopeRow, "scope" | "revision" | "revisionScope" | "active"> & { reviewedRevision: number; newLessons: number; calls?: Map<string, PassCounts> };
function* passCalls(calls: ScopeCalls, pass?: string): Generator<null, Map<string, PassCounts> | undefined> {
  if (!pass) return undefined;
  const result = new Map<string, PassCounts>();
  for (const [at, counts] of calls.get(pass) ?? []) { result.set(at, { ...counts }); yield null; }
  return result;
}
type LessonFact = { revision: number; scope: string; at: string; count: number };

function* countLessons(facts: LessonFact[], curated: Map<string, number>, since: string, claim: CurationClaim): Generator<null, number> {
  let count = 0;
  for (const fact of facts) {
    const revision = claim.claimRevisions ? Math.max(claim.claimRevisions[fact.scope] ?? 0, curated.get(fact.scope) ?? 0) : null;
    if (revision === null ? fact.at > since : fact.revision > revision) count += fact.count;
    yield null;
  }
  return count;
}

/** Used also for the already projected project view, with identical boundaries. */
export function* curationScopeInputSteps(row: RoleMemoryScopeRow, claim: CurationClaim): Generator<null, CurationScopeInput> {
  const curated = new Map<string, number>(), facts: LessonFact[] = [];
  for (const h of row.history) {
    const scope = h.revisionScope ?? row.scope;
    if (h.by === "curator") curated.set(scope, Math.max(curated.get(scope) ?? 0, h.revision));
    if (h.by === "agent") facts.push({ revision: h.revision, scope, at: h.at, count: h.added.length + h.merged.length + (h.rewritten?.length ?? 0) });
    yield null;
  }
  const since = [row.curatedAt, claim.lastClaimAt].filter((at): at is string => !!at).sort().at(-1) ?? "";
  return { scope: row.scope, revision: row.revision, revisionScope: row.revisionScope, active: [...row.active], reviewedRevision: curated.get(row.revisionScope ?? row.scope) ?? 0, newLessons: yield* countLessons(facts, curated, since, claim) };
}

/** At most one cursor connection per active caller. It is closed before that
 * caller moves to another scope and on cancellation/error. Sharing a cursor's
 * connection would let an independent reader inherit its older WAL snapshot. */
function curationHistoryReader() {
  const sqlite = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  return openCurrentDatabase(statePath("state.sqlite"), () => {
    const db = observeSqlite(new sqlite.Database(statePath("state.sqlite"), { readonly: true, strict: true }), "memory.view");
    db.exec("PRAGMA busy_timeout = 0");
    return db;
  });
}

export function* curationScopeInputs(rowKeys: readonly string[], claim: CurationClaim, pass?: string, observe?: CurationRowObserver): Generator<null, CurationScopeInput[]> {
  const file = statePath("state.sqlite"), result: CurationScopeInput[] = [];
  const boundary = JSON.stringify([claim.lastClaimAt, claim.claimRevisions]);
  for (const rowKey of rowKeys) {
    let settled = false;
    for (let attempt = 0; attempt < 3 && !settled; attempt++) {
      const identity = databaseFileIdentity(file);
      const revision = () => reader("__llvCurationVersionReader").query<{ row_revision: number }, [string]>(
        "SELECT row_revision FROM state_rows WHERE collection='role_memory' AND row_key=?").get(rowKey)?.row_revision;
      const version = revision();
      observe?.(rowKey, version);
      if (databaseFileIdentity(file) !== identity) continue;
      let cache = owner.__llvCurationInputs;
      if (!cache || cache.file !== file || cache.identity !== identity) {
        cache = owner.__llvCurationInputs = { file, identity, bytes: 0, rows: new Map() };
      }
      const stamp = `${version}:${boundary}`, cached = cache.rows.get(rowKey);
      if (cached && cached.stamp !== stamp) { cache.rows.delete(rowKey); cache.bytes -= cached.bytes; }
      if (version === undefined) { settled = true; continue; }
      if (cached?.stamp === stamp) {
        cache.rows.delete(rowKey); cache.rows.set(rowKey, cached);
        result.push({ ...cached.row, active: [...cached.row.active], calls: yield* passCalls(cached.calls, pass) }); settled = true; yield null; continue;
      }
      const db = curationHistoryReader(), calls: ScopeCalls = new Map();
      let row: CurationScopeInput, read = version, callBytes = 0;
      try {
        // The header and the history rows come from one snapshot of this scope,
        // so writes that land while the caller yields cannot tear them apart.
        db.exec("BEGIN");
        // json_each parses the scope once. CASE never materializes the history
        // value; its type still validates the same persisted boundary.
        const headerRows = db.prepare<{ row_revision: number; key: string; type: string; value: string | number | null }, [string]>(
          "SELECT s.row_revision,h.key,h.type,CASE WHEN h.key='history' THEN NULL ELSE h.value END AS value " +
          "FROM state_rows s,json_each(s.value_json) h WHERE s.collection='role_memory' AND s.row_key=? " +
          "AND h.key IN ('kind','scope','revision','revisionScope','active','curatedAt','history','historyRows')"
        );
        let fields: ReturnType<typeof headerRows.all>;
        try { fields = headerRows.all(rowKey); } finally { headerRows.finalize(); }
        if (!fields.length) continue;
        read = fields[0]!.row_revision;
        const header = new Map(fields.map(field => [field.key, field]));
        const scope = header.get("scope")?.value as string;
        const activeField = header.get("active");
        if (header.get("kind")?.value !== "scope" || activeField?.type !== "array" || header.get("history")?.type !== "array") throw Error("invalid projected memory scope");
        const active = JSON.parse(activeField.value as string) as string[];
        const rev = header.get("revision")?.value as number;
        const revisionScope = header.get("revisionScope")?.value as string | null | undefined;
        const curatedAt = header.get("curatedAt")?.value as string | null | undefined;
        const stored = header.get("historyRows")?.type === "object" ? JSON.parse(header.get("historyRows")!.value as string) as HistoryRows : null;
        yield null;
        const curated = new Map<string, number>(), facts: LessonFact[] = [];
        let changed = false;
        const note = (fields: string | null) => {
          if (!fields) throw Error("invalid projected memory history");
          const [revision, revisionScope, at, by, added, merged, rewritten, passId, counts] = JSON.parse(fields);
          const source = revisionScope ?? scope;
          if (passId && counts) {
            const receipts = calls.get(passId) ?? new Map<string, PassCounts>();
            receipts.set(at, counts); calls.set(passId, receipts);
            // An upper bound also covers repeated receipts without serializing
            // the complete retained map at the end of the read.
            callBytes += Buffer.byteLength(passId + at + JSON.stringify(counts));
          }
          if (by === "curator") curated.set(source, Math.max(curated.get(source) ?? 0, revision));
          if (by === "agent") {
            if (added === null || merged === null) throw Error("invalid projected memory history");
            facts.push({ revision, scope: source, at, count: added.length + merged.length + (rewritten?.length ?? 0) });
          }
        };
        // The cooperative caller closes these cursors on cancellation, timeout
        // and retry. It never holds a write transaction across a yield.
        if (stored) {
          // Entries moved out of the scope row come first: they are the older ones.
          const rows = db.prepare<{ fields: string | null }, [string, string]>(`
            SELECT json_extract(value_json, '$.entry.revision', '$.entry.revisionScope', '$.entry.at', '$.entry.by', '$.entry.added',
              '$.entry.merged', '$.entry.rewritten', '$.entry.pass', '$.entry.counts') AS fields ${HISTORY_ROWS_SQL}
          `);
          let found = 0;
          try { for (const item of rows.iterate(...historyRange(stored))) { note(item.fields); found++; yield null; } }
          finally { rows.finalize(); }
          if (found !== stored.count) { changed = true; }
        }
        const history = db.prepare<{ fields: string }, [string]>(`
          SELECT json_extract(h.value, '$.revision', '$.revisionScope', '$.at', '$.by', '$.added', '$.merged', '$.rewritten', '$.pass', '$.counts') AS fields
          FROM state_rows s, json_each(s.value_json, '$.history') h
          WHERE s.collection='role_memory' AND s.row_key=?
        `);
        try {
          if (!changed) for (const item of history.iterate(rowKey)) { note(item.fields); yield null; }
        } finally { history.finalize(); }
        if (changed) continue;
        const since = [curatedAt, claim.lastClaimAt].filter((at): at is string => !!at).sort().at(-1) ?? "";
        row = { scope, revision: rev, ...(revisionScope == null ? {} : { revisionScope }), active,
          reviewedRevision: curated.get(revisionScope ?? scope) ?? 0, newLessons: yield* countLessons(facts, curated, since, claim) };
      } finally { db.close(); }
      // A caller that observes rows wants the scope as it is now. Without an
      // observer the snapshot is the answer, however often writers move on.
      if (databaseFileIdentity(file) !== identity || observe && revision() !== version) continue;
      const readStamp = `${read}:${boundary}`;
      result.push({ ...row, active: [...row.active], calls: yield* passCalls(calls, pass) }); settled = true;
      const bytes = Buffer.byteLength(rowKey + readStamp + JSON.stringify(row)) + callBytes;
      if (bytes <= 128 * 1024) {
        // Another independent reader may have completed while this one yielded.
        const previous = cache.rows.get(rowKey);
        if (previous) { cache.rows.delete(rowKey); cache.bytes -= previous.bytes; }
        cache.rows.set(rowKey, { stamp: readStamp, row, calls, bytes }); cache.bytes += bytes;
        while (cache.rows.size > 64 || cache.bytes > 1024 * 1024) {
          const oldest = cache.rows.keys().next().value!;
          cache.bytes -= cache.rows.get(oldest)!.bytes; cache.rows.delete(oldest);
        }
      }
    }
    if (!settled) throw Error("memory scope changed while being read");
  }
  return result;
}

export type CurationRuleInput = { id: string; chars: number; uncurated: boolean };
/** Cache exact budget sizes by row revision, excluding provenance and text.
 * One owner, LRU eviction at 4096 rules / 1 MiB; replacement drops the cache. */
export function curationRuleInputs(ids: readonly string[], observe?: CurationRowObserver): CurationRuleInput[] {
  if (!ids.length) return [];
  const file = statePath("state.sqlite"), identity = databaseFileIdentity(file), db = reader("__llvCurationVersionReader");
  let cache = owner.__llvCurationRules;
  if (!cache || cache.file !== file || cache.identity !== identity) {
    cache = owner.__llvCurationRules = { file, identity, bytes: 0, rows: new Map() };
  }
  const revisions = db.query<{ row_key: string; row_revision: number }, [string]>(`
    SELECT row_key,row_revision FROM state_rows WHERE collection='role_memory'
    AND row_key IN (SELECT 'r:' || value FROM json_each(?))
  `).all(JSON.stringify(ids));
  if (observe) {
    const byKey = new Map(revisions.map(row => [row.row_key, row.row_revision]));
    for (const id of ids) observe("r:" + id, byKey.get("r:" + id));
  }
  const result: CurationRuleInput[] = [];
  for (const { row_key: key, row_revision: revision } of revisions) {
    const cached = cache.rows.get(key);
    if (cached?.revision === revision) {
      cache.rows.delete(key); cache.rows.set(key, cached);
      if (cached.row) result.push({ ...cached.row });
      continue;
    }
    const stored = db.query<{ fields: string; row_revision: number }, [string]>(`
      SELECT row_revision, json_extract(value_json, '$.kind', '$.id', '$.rule', '$.curatedAt', '$.state', '$.versionOf') AS fields
      FROM state_rows WHERE collection='role_memory' AND row_key=?
    `).get(key);
    observe?.(key, stored?.row_revision);
    if (!stored) continue;
    const [kind, id, rule, curatedAt, state, versionOf] = JSON.parse(stored.fields);
    if (kind !== "rule" || typeof id !== "string" || typeof rule !== "string") throw Error("invalid projected memory rule");
    const row = state === "active" && !versionOf ? { id, chars: scopeChars([{ id, rule, why: "" }]), uncurated: !curatedAt } : null;
    if (row) result.push({ ...row });
    if (databaseFileIdentity(file) !== identity) continue;
    const bytes = Buffer.byteLength(key + JSON.stringify(row)) + 16;
    if (cached) { cache.rows.delete(key); cache.bytes -= cached.bytes; }
    if (bytes <= 16 * 1024) {
      cache.rows.set(key, { revision: stored.row_revision, row, bytes }); cache.bytes += bytes;
      while (cache.rows.size > 4096 || cache.bytes > 1024 * 1024) {
        const oldest = cache.rows.keys().next().value!;
        cache.bytes -= cache.rows.get(oldest)!.bytes; cache.rows.delete(oldest);
      }
    }
  }
  return result;
}

function* projectedScopeRowSteps(rowKeys: readonly string[]): Generator<RoleMemoryScopeRow | null> {
  if (!rowKeys.length) return;
  const db = reader();
  const base = db.query<{ base_json: string; history_type: string | null }, [string]>(`SELECT json_extract(value_json,
    '$.kind', '$.scope', '$.revision', '$.revisionScope', '$.active', '$.curatedAt', '$.historyRows', '$.curationCheckpoint') AS base_json, json_type(value_json, '$.history') AS history_type
    FROM state_rows WHERE collection='role_memory' AND row_key=?`);
  const history = db.prepare<{ fields_json: string }, [string]>(`SELECT json_extract(h.value,
    '$.revision', '$.revisionScope', '$.at', '$.by', '$.pass', '$.counts',
    '$.revertedAt', '$.added', '$.merged', '$.rewritten', '$.archived', '$.before',
    '$.created', '$.restored', '$.moved', '$.split', '$.undoSkipped') AS fields_json
    FROM state_rows s, json_each(s.value_json, '$.history') h
    WHERE s.collection='role_memory' AND s.row_key=?`);
  const rows = db.prepare<{ fields_json: string }, [string, string]>(`SELECT json_extract(value_json,
    '$.entry.revision', '$.entry.revisionScope', '$.entry.at', '$.entry.by', '$.entry.pass', '$.entry.counts',
    '$.entry.revertedAt', '$.entry.added', '$.entry.merged', '$.entry.rewritten', '$.entry.archived', '$.entry.before',
    '$.entry.created', '$.entry.restored', '$.entry.moved', '$.entry.split', '$.entry.undoSkipped') AS fields_json ${HISTORY_ROWS_SQL}`);
  try {
    for (const rowKey of rowKeys) {
      const header = base.get(rowKey);
      const baseJson = header?.base_json;
      if (!baseJson) continue;
      const [kind, scope, revision, revisionScope, active, curatedAt, stored, checkpoint] = JSON.parse(baseJson) as [string, string, number, string | null, string[], string | null, HistoryRows | null, RoleMemoryScopeRow["curationCheckpoint"]];
      if (kind !== "scope") throw new Error("invalid projected memory scope");
      if (!Array.isArray(active) || header!.history_type !== "array") throw new Error("invalid projected memory scope");
      const changes: ScopeHistoryEntry[] = [];
      const change = (fields: string) => {
        const [changeRevision, changeScope, at, by, pass, counts, revertedAt, added, merged, rewritten, archived,
          before, created, restored, moved, split, undoSkipped] = JSON.parse(fields) as unknown[];
        changes.push({ revision: changeRevision as number, ...(changeScope === null ? {} : { revisionScope: changeScope as string }), at: at as string,
          by: by as ScopeHistoryEntry["by"], ...(pass === null ? {} : { pass: pass as string }), ...(counts === null ? {} : { counts: counts as ScopeHistoryEntry["counts"] }),
          ...(revertedAt === null ? {} : { revertedAt: revertedAt as string }), added: added as string[], merged: merged as ScopeHistoryEntry["merged"],
          ...(rewritten === null ? {} : { rewritten: rewritten as ScopeHistoryEntry["rewritten"] }), archived: archived as string[],
          ...(before === null ? {} : { before: before as string[] }), ...(created === null ? {} : { created: created as string[] }),
          ...(restored === null ? {} : { restored: restored as string[] }), ...(moved === null ? {} : { moved: moved as ScopeHistoryEntry["moved"] }),
          ...(split === null ? {} : { split: split as ScopeHistoryEntry["split"] }),
          ...(undoSkipped === null ? {} : { undoSkipped: undoSkipped as string[] }) });
      };
      // Entries moved out of the scope row come first: they are the older ones.
      if (stored) {
        for (const item of rows.iterate(...historyRange(stored))) { change(item.fields_json); yield null; }
        if (changes.length !== stored.count) throw new Error(SCOPE_CHANGED);
      }
      for (const item of history.iterate(rowKey)) { change(item.fields_json); yield null; }
      if (kind === "scope" && Array.isArray(active)) yield { kind, scope, revision, ...(revisionScope === null ? {} : { revisionScope }), active,
        history: changes, ...(checkpoint ? { curationCheckpoint: checkpoint } : {}), ...(curatedAt === null ? {} : { curatedAt }) };
    }
  } finally { history.finalize(); rows.finalize(); }

}

/** Read-only curation needs history counters, not the retained undo payloads.
 * Writers continue to use complete scope rows from the collection. */
export function projectedScopeRows(rowKeys: readonly string[]): RoleMemoryScopeRow[] {
  if (!rowKeys.length) return [];
  const file = statePath("state.sqlite"), db = reader();
  const readRevision = (rowKey: string) => db.query<{ row_revision: number }, [string]>(
    "SELECT row_revision FROM state_rows WHERE collection='role_memory' AND row_key=?").get(rowKey)?.row_revision;
  const rows: RoleMemoryScopeRow[] = [];
  for (const rowKey of rowKeys) {
    let settled = false;
    for (let attempt = 0; attempt < 3 && !settled; attempt++) {
      const identity = databaseFileIdentity(file);
      let cache = owner.__llvCurationScopeProjection;
      if (!cache || cache.file !== file || cache.identity !== identity) {
        cache = owner.__llvCurationScopeProjection = { file, identity, bytes: 0, rows: new Map() };
      }
      const version = readRevision(rowKey);
      // The guarded connection can reopen between the file-identity read and
      // the revision query. A reused revision must not hit the old file's memo.
      if (databaseFileIdentity(file) !== identity) continue;
      const held = cache.rows.get(rowKey);
      if (held && held.revision !== version) { cache.rows.delete(rowKey); cache.bytes -= held.bytes; }
      if (version === undefined) { settled = true; continue; }
      let row: RoleMemoryScopeRow | undefined, failure: unknown, failed = false;
      try {
        if (held?.revision === version) row = structuredClone(held.row);
        else for (const projected of projectedScopeRowSteps([rowKey])) if (projected) row = projected;
      } catch (error) { failure = error; failed = true; }
      // Base fields and history use separate SQL reads. Retry the entire row
      // when a writer intervenes; neither the caller nor the memo gets a hybrid.
      if (readRevision(rowKey) !== version || databaseFileIdentity(file) !== identity) continue;
      if (failed) throw failure;
      settled = true;
      if (!row) continue;
      rows.push(row);
      if (held?.revision === version) {
        cache.rows.delete(rowKey); cache.rows.set(rowKey, held);
      } else {
        const bytes = Buffer.byteLength(rowKey) + Buffer.byteLength(JSON.stringify(row));
        if (bytes <= 512 * 1024) {
          cache.rows.set(rowKey, { revision: version, row: structuredClone(row), bytes }); cache.bytes += bytes;
          while (cache.rows.size > 64 || cache.bytes > 8 * 1024 * 1024) {
            const oldest = cache.rows.keys().next().value!;
            cache.bytes -= cache.rows.get(oldest)!.bytes; cache.rows.delete(oldest);
          }
        }
      }
    }
    if (!settled) throw new Error("memory scope changed while being read");
  }
  return rows;
}

async function projectedScopeRowsCooperatively(rowKeys: readonly string[], signal?: AbortSignal, turnSteps = 16): Promise<RoleMemoryScopeRow[]> {
  const rows: RoleMemoryScopeRow[] = [];
  const iterator = projectedScopeRowSteps(rowKeys);
  let done = false;
  try {
    while (!done) {
      signal?.throwIfAborted();
      let steps = 0;
      const started = performance.now();
      performanceSpans.sync("memory.project-view", () => {
        while (steps < turnSteps && performance.now() - started < 12) {
          const next = iterator.next();
          if (next.done) { done = true; break; }
          if (next.value) rows.push(next.value);
          steps++;
        }
      });
      if (!done) await yieldToRuntime(signal);
    }
  } finally { iterator.return(undefined); }
  return rows;
}

type ScopeReadMetadata = { revision: number; curatedAt: string | null; hasPass: boolean; departuresSince: string };
/** What curation asks of a scope's retained history, without the history:
 * which passes wrote to it and when each last did. */
type ScopeHistoryDigest = { revision: number; curatedAt: string | null; stored: boolean;
  /** The row's own kind and active membership, as stored. */
  kind: unknown; active: string[];
  /** Latest entry time of every pass, as Math.max over Date.parse leaves it. */
  passAt: Map<string, number>;
  /** Latest curator entry per pass; `unnamed` holds curator entries without one. */
  curatorAt: Map<string, string>; unnamed: string | null };

/** One digest per stored scope row and database file. The statement below
 * parses the whole scope row, retained history included, on the serving loop:
 * tens of megabytes for a long-lived scope. Every curator page, every pass and
 * every apply over an unchanged row then reads only its revision column. */
function scopeHistoryDigest(scope: string, slot: ReaderSlot = "__llvRoleViewReader"): ScopeHistoryDigest {
  const file = statePath("state.sqlite"), rowKey = `s:${scope}`;
  const db = reader(slot);
  const stored = () => db.query<{ row_revision: number }, [string]>(
    "SELECT row_revision FROM state_rows WHERE collection='role_memory' AND row_key=?").get(rowKey)?.row_revision;
  const identity = databaseFileIdentity(file), version = stored();
  let cache = owner.__llvScopeHistoryDigests;
  if (!cache || cache.file !== file || cache.identity !== identity) {
    cache = owner.__llvScopeHistoryDigests = { file, identity, bytes: 0, rows: new Map() };
  }
  const held = cache.rows.get(rowKey);
  if (held && version !== undefined && held.revision === version) {
    cache.rows.delete(rowKey); cache.rows.set(rowKey, held);
    return held.digest;
  }
  if (held) { cache.rows.delete(rowKey); cache.bytes -= held.bytes; }
  for (let attempt = 0, read = version; ; attempt++, read = stored()) {
    const digest: ScopeHistoryDigest = { revision: 0, curatedAt: null, stored: false, kind: null, active: [], passAt: new Map(), curatorAt: new Map(), unnamed: null };
    if (read === undefined) return digest;
    let bytes = rowKey.length * 2 + 128, rows: HistoryRows | null = null;
    const note = (entry: { pass: unknown; by: unknown; at: unknown }) => {
      const pass = typeof entry.pass === "string" ? entry.pass : null;
      if (pass !== null) {
        const at = Date.parse(entry.at as string);
        if (!digest.passAt.has(pass)) bytes += pass.length * 2 + 32;
        digest.passAt.set(pass, digest.passAt.has(pass) ? Math.max(digest.passAt.get(pass)!, at) : at);
      }
      if (entry.by !== "curator" || typeof entry.at !== "string") return;
      if (pass === null) { if (digest.unnamed === null || entry.at > digest.unnamed) digest.unnamed = entry.at; }
      else {
        const last = digest.curatorAt.get(pass);
        if (last === undefined) bytes += pass.length * 2 + 64;
        if (last === undefined || entry.at > last) digest.curatorAt.set(pass, entry.at);
      }
    };
    // Each stored value is selected by an uncorrelated subquery, which SQLite
    // evaluates once per statement. A column of the scope row named beside
    // json_each is loaded again for every history entry, and a row larger than
    // the page cache then costs entries times its size in file reads.
    const entries = db.query<{ header: string | null; entry: number | null; pass: unknown; by: unknown; at: unknown }, [string, string]>(`
      SELECT CASE WHEN h.key IS NULL OR h.key=0 THEN (SELECT json_extract(value_json, '$.revision', '$.curatedAt', '$.kind', '$.active', '$.historyRows')
          FROM state_rows WHERE collection='role_memory' AND row_key=?) END AS header, h.key AS entry,
        json_extract(h.value, '$.pass') AS pass, json_extract(h.value, '$.by') AS by, json_extract(h.value, '$.at') AS at
      FROM (SELECT 1) LEFT JOIN json_each((SELECT value_json FROM state_rows WHERE collection='role_memory' AND row_key=?), '$.history') h
    `).all(rowKey, rowKey);
    for (const entry of entries) {
      if (entry.header !== null) {
        const [revision, curatedAt, kind, active, historyRows] = JSON.parse(entry.header) as [number | null, string | null, unknown, unknown, HistoryRows | null];
        digest.stored = true; digest.revision = revision ?? 0; digest.curatedAt = curatedAt; digest.kind = kind; rows = historyRows;
        if (Array.isArray(active)) { digest.active = active.filter((id): id is string => typeof id === "string"); bytes += JSON.stringify(digest.active).length * 2; }
      }
      if (entry.entry !== null) note(entry);
    }
    // The entries moved out of the scope row: one small row each, read
    // without the undo payloads stored beside them.
    const moved = !rows ? [] : db.query<{ fields: string }, [string, string]>(
      `SELECT json_extract(value_json, '$.entry.pass', '$.entry.by', '$.entry.at') AS fields ${HISTORY_ROWS_SQL}`).all(...historyRange(rows));
    for (const row of moved) { const [pass, by, at] = JSON.parse(row.fields) as unknown[]; note({ pass, by, at }); }
    // Keep the digest only when the row and the file stayed the same across
    // the read; the scope row and its history rows are separate statements,
    // so an answer read across a write is read again.
    const sameFile = databaseFileIdentity(file) === identity;
    const settled = stored() === read && moved.length === (rows?.count ?? 0);
    if (!settled && sameFile) { if (attempt >= 2) throw new Error(SCOPE_CHANGED); continue; }
    if (settled && sameFile && digest.stored && bytes <= 1024 * 1024) {
      cache.rows.set(rowKey, { revision: read, digest, bytes }); cache.bytes += bytes;
      while (cache.rows.size > 256 || cache.bytes > 8 * 1024 * 1024) {
        const oldest = cache.rows.keys().next().value!;
        cache.bytes -= cache.rows.get(oldest)!.bytes; cache.rows.delete(oldest);
      }
    }
    return digest;
  }
}

export function roleScopeReadMetadata(scope: string, pass: string): ScopeReadMetadata {
  const digest = scopeHistoryDigest(scope);
  let departuresSince = digest.unnamed ?? "";
  for (const [other, at] of digest.curatorAt) if (other !== pass && at > departuresSince) departuresSince = at;
  return { revision: digest.revision, curatedAt: digest.curatedAt, hasPass: digest.passAt.has(pass), departuresSince };
}

/** Time of the latest entry one pass left in a scope's history, in epoch
 * milliseconds; null when the pass never wrote there. A curator apply orders
 * itself by this answer inside its write transaction, so it reads through the
 * connection that never holds a history cursor: a suspended cooperative view
 * read pins the view connection to the commit it started on and would hide an
 * earlier call's write. The digest memo is keyed by the row revision each
 * connection itself sees, so both connections share it safely. */
export function roleScopePassLastAt(scope: string, pass: string): number | null {
  return scopeHistoryDigest(scope, "__llvCurationVersionReader").passAt.get(pass) ?? null;
}

/** Decode the displayed scopes and their rule/task lineage, excluding unrelated
 * rule payloads before decoding. The collection remains the validation boundary.
 * Requests can belong to another project after a move, merge or split. */
export function projectViewRows(project: string): RoleMemoryRow[] {
  const held = roleMemoryCollection();
  if (!held) return [];
  const canonical = canonicalProject(project);
  const scopes = roleScopeKeys().filter(scope => scopeProject(scope) === canonical || isCrossProjectRoleScope(scope));
  scopes.push(`project:${canonical}`, "machine");
  const rawScopes = new Set(scopes);
  for (const alias of Object.keys(projectAliasSnapshot().aliases)) if (canonicalProject(alias) === canonical) {
    for (const scope of scopes) if (scopeProject(scope) === canonical) rawScopes.add(scope.replace(`:${canonical}`, `:${alias}`));
  }
  const selected = new Map<string, RoleMemoryRow>();
  const take = (key: string) => {
    if (selected.has(key)) return;
    const row = key.startsWith("s:") ? roleRowWithHistory(key) : held.get(key);
    if (row) selected.set(key, row);
  };
  for (const scope of scopes) take(`s:${scope}`);
  for (const row of [...selected.values()]) if (row.kind === "scope") for (const id of row.active) take(`r:${id}`);
  for (const key of keys("rules", [JSON.stringify([...rawScopes])])) take(key);
  let frontier = [...selected.values()].flatMap(row => row.kind === "rule" ? [row] : []);
  while (frontier.length) {
    const before = new Set(selected.keys());
    for (const row of frontier) {
      for (const id of [...(row.versions ?? []), ...(row.mergedFrom ?? []), ...(row.versionOf ? [row.versionOf] : []), ...(row.splitFrom ? [row.splitFrom] : [])]) take(`r:${id}`);
      take(`s:${row.scope}`);
      take(`s:${canonicalScope(row.scope)}`);
    }
    for (const key of keys("parents", [JSON.stringify(frontier.map(row => row.id))])) take(key);
    frontier = [...selected].flatMap(([key, row]) => !before.has(key) && row.kind === "rule" ? [row] : []);
  }
  const ids = JSON.stringify([...selected.values()].flatMap(row => row.kind === "rule" ? [row.id] : []));
  for (const key of keys("requests", [ids])) take(key);
  return [...selected.values()];
}

/** Asynchronous counterpart for HTTP and MCP reads. Large scope histories are
 * decoded in bounded slices so a cold or revised view does not monopolize the
 * event loop while preserving the same final answer. */
export async function projectViewRowsCooperatively(project: string, scope?: string | null, signal?: AbortSignal): Promise<RoleMemoryRow[]> {
  signal?.throwIfAborted();
  const held = roleMemoryCollection();
  if (!held) return [];
  const canonical = canonicalProject(project);
  const scopes = scope ? [scope] : [...roleScopeKeys().filter(key => scopeProject(key) === canonical || isCrossProjectRoleScope(key)), `project:${canonical}`, "machine"];
  const rawScopes = new Set(scopes);
  for (const alias of Object.keys(projectAliasSnapshot().aliases)) if (canonicalProject(alias) === canonical) {
    for (const scope of [...scopes]) if (scopeProject(scope) === canonical) rawScopes.add(scope.replace(`:${canonical}`, `:${alias}`));
  }
  const selected = new Map<string, RoleMemoryRow>();
  // One step is one history entry. A curator's scope read waits behind the
  // Viewer's other work on every yield, so its turns end by time alone.
  const turnSteps = scope ? Infinity : undefined;
  const projected = await projectedScopeRowsCooperatively(scopes.map(scope => `s:${scope}`), signal, turnSteps);
  for (const row of projected) selected.set(`s:${row.scope}`, row);
  let sliceStarted = performance.now(), sliceRows = 0;
  const take = (key: string) => {
    if (selected.has(key)) return;
    const row = key.startsWith("s:") ? roleRowWithHistory(key) : held.get(key); if (row) selected.set(key, row);
  };
  for (const row of projected) for (const id of row.active) {
    take(`r:${id}`); sliceRows++;
    if (sliceRows >= 32 || performance.now() - sliceStarted >= 12) { await yieldToRuntime(signal); sliceRows = 0; sliceStarted = performance.now(); }
  }
  const ruleKeys = keys(scope === null ? "inventory" : "rules", [JSON.stringify([...rawScopes])]);
  for (const key of ruleKeys) {
    take(key); sliceRows++;
    if (sliceRows >= 32 || performance.now() - sliceStarted >= 12) { await yieldToRuntime(signal); sliceRows = 0; sliceStarted = performance.now(); }
  }
  // Inventory needs membership, archive counts and correction priority.
  // Version bodies, merge ancestry and lesson requests supply page detail.
  if (scope === null) return [...selected.values()];
  let frontier = [...selected.values()].flatMap(row => row.kind === "rule" ? [row] : []);
  while (frontier.length) {
    const before = new Set(selected.keys());
    for (const row of frontier) {
      for (const id of [...(row.versions ?? []), ...(row.mergedFrom ?? []), ...(row.versionOf ? [row.versionOf] : []), ...(row.splitFrom ? [row.splitFrom] : [])]) take(`r:${id}`);
      take(`s:${row.scope}`); take(`s:${canonicalScope(row.scope)}`);
    }
    const parents = keys("parents", [JSON.stringify(frontier.map(row => row.id))]);
    for (const key of parents) { take(key); sliceRows++; if (sliceRows >= 32) { await yieldToRuntime(signal); sliceRows = 0; } }
    frontier = [...selected].flatMap(([key, row]) => !before.has(key) && row.kind === "rule" ? [row] : []);
  }
  const lineageScopeKeys = [...selected.values()].flatMap(row => row.kind === "rule" ? [`s:${row.scope}`, `s:${canonicalScope(row.scope)}`] : []);
  for (const row of await projectedScopeRowsCooperatively([...new Set(lineageScopeKeys)].filter(key => !selected.has(key)), signal, turnSteps)) selected.set(`s:${row.scope}`, row);
  const ids = JSON.stringify([...selected.values()].flatMap(row => row.kind === "rule" ? [row.id] : []));
  const requestKeys = keys("requests", [ids]);
  for (const key of requestKeys) { take(key); sliceRows++; if (sliceRows >= 32) { await yieldToRuntime(signal); sliceRows = 0; } }
  signal?.throwIfAborted();
  return [...selected.values()];
}

/** The curator's read-only comparisons use the active rows of this role's other
 * project scopes, in original collection order, without a collection snapshot. */
export function otherProjectRoleRules(scope: string): RoleMemoryRule[] {
  const held = roleMemoryCollection(), role = scopeRole(scope);
  if (!held || !role || isCrossProjectRoleScope(scope)) return [];
  return keys("active", [role]).flatMap(key => {
    const row = held.get(key);
    return row?.kind === "rule" && scopeRole(row.scope) === role && canonicalScope(row.scope) !== scope && !isCrossProjectRoleScope(row.scope) ? [row] : [];
  });
}


/** Forward merge records are authoritative even when their target has no backlink. */
export function mergedRulePredecessors(target: string, limit: number): string[] {
  const children = reader("__llvCurationVersionReader").query<{ row_key: string }, [string, number]>(`SELECT row_key FROM state_rows INDEXED BY role_memory_merge_target
    WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.state')='merged' AND json_extract(value_json,'$.versionOf') IS NULL
      AND json_extract(value_json,'$.mergedInto')=? ORDER BY row_key LIMIT ?`);
  const lineage = new Set([target]);
  for (const id of lineage) {
    for (const row of children.all(id, limit - lineage.size)) lineage.add(row.row_key.slice(2));
    if (lineage.size >= limit) break;
  }
  return [...lineage];
}

/** A curator may change a standing rule without submitting the scope its
 * exception moved to. Read only current members and only decode holders.
 * This read precedes writer admission and is guarded by the rule revision. */
export function activeRuleHolders(): RoleMemoryRule[] {
  const rows = reader("__llvCurationVersionReader").query<{ value_json: string }, []>(`
    SELECT r.value_json FROM state_rows s CROSS JOIN json_each(s.value_json,'$.active') a CROSS JOIN state_rows r
    WHERE s.collection='role_memory' AND s.row_key >= 's:' AND s.row_key < 's;'
      AND r.collection='role_memory' AND r.row_key='r:' || a.value
      AND (instr(r.value_json,'"covers":') > 0 OR instr(r.value_json,'"holdsOver":') > 0)`).all();
  return rows.map(row => JSON.parse(row.value_json) as RoleMemoryRule)
    .filter(rule => rule.kind === "rule" && rule.state === "active" && !rule.versionOf);
}

/** For each target, the rules that left the list for it and still name it:
 * replaced by it or its duplicate, or merged into it, also through a rule
 * merged into it. A repeated text was saved as merged and was never a rule of
 * its own. Archives are read once for all targets; no index holds `against`. */
export function rulesLeftFor(targets: readonly string[], limit: number): Map<string, RoleMemoryRule[]> {
  // A suspended history iterator can pin the ordinary view reader to an
  // earlier generation. Keep all three lookups on the cursor-free reader.
  const incomplete = () => new RoleMemoryRefusal("CURATE_BOUND", "the complete replacement history exceeds this call's limit; keep the standing rule and add a separate exception");
  let room = limit;
  const lineages = new Map(targets.map(id => {
    const predecessors = mergedRulePredecessors(id, room + 1);
    room -= predecessors.length;
    if (room < 0) throw incomplete();
    return [id, predecessors] as const;
  }));
  const against = reader("__llvCurationVersionReader").query<{ id: string; against: string }, [string, number]>(`SELECT substr(row_key, 3) AS id, json_extract(value_json,'$.against') AS against
    FROM state_rows WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND instr(value_json, '"against":') > 0
      AND json_extract(value_json,'$.versionOf') IS NULL AND json_extract(value_json,'$.state')='archived'
      AND json_extract(value_json,'$.reason') IN ('contradicted','duplicate')
      AND json_extract(value_json,'$.against') IN (SELECT value FROM json_each(?)) ORDER BY row_key LIMIT ?`).all(JSON.stringify([...lineages.values()].flat()), room + 1);
  if (against.length > room) throw incomplete();
  const stored = launchRuleRows([...lineages.values()].flat().concat(against.map(row => row.id)));
  return new Map([...lineages].map(([target, lineage]) => [target, [...lineage.slice(1), ...against.filter(row => lineage.includes(row.against)).map(row => row.id)].flatMap(id => {
    const row = stored.get(id);
    if (!row) throw incomplete();
    return row.state === "merged" && row.mergedAt === row.createdAt ? [] : [row];
  })]));
}

/** Verify the receipt against the owner's wording or one of its retained snapshots. */
export function retainedRuleWording(owner: RoleMemoryRule, hash: string): string | undefined {
  if (ruleWordingHash(owner.rule) === hash) return owner.rule;
  if (!owner.versions?.length) return;
  const matches = reader().prepare<{ id: string; wording: string }, [string, string]>(`SELECT substr(row_key,3) AS id, json_extract(value_json,'$.rule') AS wording
    FROM state_rows INDEXED BY role_memory_snapshot_wording WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.versionOf')=?
      AND json_extract(value_json,'$.snapshotHash')=?`);
  try {
    for (const row of matches.iterate(owner.id, hash)) {
      if (owner.versions.includes(row.id) && ruleWordingHash(row.wording) === hash) return row.wording;
    }
  } finally { matches.finalize(); }
}

export const ruleWordingHash = (text: string) => createHash("sha256").update(text).digest("hex");

/** Active rules no start delivers now: ended ones, and those another rule holds
 * back. Only rows that carry an end or a hold are decoded. */
function rulesOutOfForce(ids: readonly string[], now = new Date().toISOString()): Set<string> {
  const store = roleMemoryCollection();
  const rules = reader().query<{ id: string }, [string]>(`SELECT a.value AS id FROM json_each(?) a CROSS JOIN state_rows r
    WHERE r.collection='role_memory' AND r.row_key='r:' || a.value
      AND (instr(r.value_json, '"expiresAt":') > 0 OR instr(r.value_json, '"holdsOver":') > 0)`)
    .all(JSON.stringify(ids)).flatMap(({ id }) => { const row = store?.get(`r:${id}`); return row?.kind === "rule" && row.state === "active" ? [row] : []; });
  return new Set(rules.flatMap(rule => ruleExpired(rule, now) ? [rule.id] : heldBack(rule, now, key => store?.get(`r:${key}`))));
}

type ActiveRuleRow = Pick<RoleMemoryRule, "id" | "scope" | "rule" | "changedAt">;
type StoredRuleText = ActiveRuleRow & { active: boolean; /** Its id and lowercase text. */ words: string };
/** Searches rank whole rule texts, so the decoded ones stay in memory. Triggers
 * advance the rule clock with every rule write: at the same clock a held text
 * is current, after it moved the row revision tells. Past this many the longest
 * unused texts leave. */
const RULE_TEXTS_KEPT = 6_000;
function searchableRuleTexts(ids: readonly string[]): StoredRuleText[] {
  const file = statePath("state.sqlite"), db = reader(), identity = databaseFileIdentity(file);
  let held = owner.__llvActiveRuleTexts;
  if (!held || held.file !== file || held.identity !== identity) held = owner.__llvActiveRuleTexts = { file, identity, rows: new Map() };
  const { rows } = held;
  const wanted = [...new Set(ids)];
  // Read before the rows: a write in between leaves an older clock, and the next search checks again.
  const clock = db.query<{ revision: number }, []>("SELECT revision FROM role_memory_privacy_revision WHERE singleton=1").get()?.revision ?? 0;
  const unsure = wanted.filter(id => rows.get(id)?.clock !== clock);
  if (unsure.length) {
    const stored = new Map(db.query<{ id: string; revision: number }, [string]>(`SELECT a.value AS id, r.row_revision AS revision
      FROM json_each(?) a CROSS JOIN state_rows r WHERE r.collection='role_memory' AND r.row_key='r:' || a.value`).all(JSON.stringify(unsure)).map(row => [row.id, row.revision]));
    const changed: string[] = [];
    for (const id of unsure) {
      const entry = rows.get(id), revision = stored.get(id);
      if (entry && entry.revision === revision) { entry.clock = clock; continue; }
      rows.delete(id);
      if (revision !== undefined) changed.push(id);
    }
    if (changed.length) for (const { key, revision, active, ...row } of db.query<Omit<StoredRuleText, "active" | "words"> & { key: string; revision: number; active: number }, [string]>(`
      SELECT a.value AS key, r.row_revision AS revision, json_extract(r.value_json, '$.id') AS id,
        json_extract(r.value_json, '$.scope') AS scope, json_extract(r.value_json, '$.rule') AS rule, json_extract(r.value_json, '$.changedAt') AS changedAt,
        json_extract(r.value_json, '$.kind')='rule' AND json_extract(r.value_json, '$.state')='active' AND json_extract(r.value_json, '$.versionOf') IS NULL AS active
      FROM json_each(?) a CROSS JOIN state_rows r WHERE r.collection='role_memory' AND r.row_key='r:' || a.value
    `).all(JSON.stringify(changed))) rows.set(key, { clock, revision, row: { ...row, active: active === 1, words: `${row.id} ${row.rule?.toLowerCase()}` } });
  }
  const found = wanted.flatMap(id => {
    const entry = rows.get(id);
    if (!entry) return [];
    rows.delete(id); rows.set(id, entry);
    return [entry.row];
  });
  for (const key of rows.keys()) { if (rows.size <= RULE_TEXTS_KEPT) break; rows.delete(key); }
  return found;
}

/** Search only active membership: scopes name the active ids, and only those
 * rows are read. Histories and versions stay out of recall. `terms` keeps the
 * rules that hold any of them, for the caller to rank; `readable` counts the
 * rules they were picked from. */
export function activeRoleRules(input: { project?: string; reader?: "legatus"; terms?: string[]; id?: string; limit: number }): { rows: ActiveRuleRow[]; readable: number } {
  if (!roleMemoryCollection()) return { rows: [], readable: 0 };
  const project = input.project ? canonicalProject(input.project) : null;
  const scopes = roleScopeKeys().filter(scope => {
    const resolved = canonicalScope(scope);
    if (input.reader && scopeRole(resolved) && scopeRole(resolved) !== input.reader) return false;
    return !project || resolved === "machine" || isCrossProjectRoleScope(resolved) || scopeProject(resolved) === project;
  });
  if (!scopes.length) return { rows: [], readable: 0 };
  // Succession can leave a rule's original scope on the row after its active
  // membership has joined the canonical scope. Admit that recorded alias family.
  const ruleScopes = new Set(scopes.flatMap(scope => [scope, canonicalScope(scope)]));
  const aliases = Object.keys(projectAliasSnapshot().aliases);
  for (const scope of [...ruleScopes]) {
    const owner = scopeProject(scope);
    if (owner) for (const alias of aliases) if (canonicalProject(alias) === canonicalProject(owner)) ruleScopes.add(scope.replace(`:${owner}`, `:${alias}`));
  }
  // Active membership comes from each scope's per-row digest. Joining the
  // scope rows here parsed every retained history on each search.
  const members = scopes.flatMap(scope => { const digest = scopeHistoryDigest(scope); return digest.kind === "scope" ? digest.active.filter((id): id is string => typeof id === "string") : []; });
  const out = rulesOutOfForce(members);
  const active = out.size ? members.filter(id => !out.has(id)) : members;
  const terms = input.terms?.map(term => term.toLowerCase());
  const readable = searchableRuleTexts(input.id ? active.filter(id => id === input.id) : active)
    .filter(row => row.active && ruleScopes.has(row.scope));
  const rows = readable.filter(row => !terms || terms.some(term => row.words.includes(term)))
    .sort((a, b) => (a.changedAt < b.changedAt ? 1 : a.changedAt > b.changedAt ? -1 : a.id < b.id ? -1 : 1))
    .slice(0, input.limit).map(({ id, scope, rule, changedAt }) => ({ id, scope, rule, changedAt }));
  return { rows, readable: readable.length };
}
export const activeRoleRuleRows = (input: Parameters<typeof activeRoleRules>[0]) => activeRoleRules(input).rows;


export type ProfileRule = Pick<RoleMemoryRule, "id" | "changedAt" | "rule" | "why">;
/** The saved profile needs active membership, revision stamps and the texts a
 * new summary is written from.
 * Preserve each scope's active order without decoding histories or provenance. */
export function activeProfileBasis(scopes: readonly string[]): Map<string, Array<ProfileRule>> {
  const basis = new Map(scopes.map(scope => [scope, [] as Array<ProfileRule>]));
  if (!scopes.length || !roleMemoryCollection()) return basis;
  const rows = reader("__llvProfileBasisReader").query<{ scope: string } & ProfileRule, [string]>(`
    SELECT wanted.value AS scope, json_extract(r.value_json, '$.id') AS id,
      json_extract(r.value_json, '$.changedAt') AS changedAt,
      json_extract(r.value_json, '$.rule') AS rule, json_extract(r.value_json, '$.why') AS why
    FROM json_each(?) wanted CROSS JOIN state_rows s
    CROSS JOIN json_each(s.value_json, '$.active') a CROSS JOIN state_rows r
    WHERE s.collection='role_memory' AND s.row_key='s:' || wanted.value
      AND json_extract(s.value_json, '$.kind')='scope'
      AND r.collection='role_memory' AND r.row_key='r:' || a.value
      AND json_extract(r.value_json, '$.kind')='rule'
    ORDER BY CAST(wanted.key AS INTEGER), CAST(a.key AS INTEGER)
  `).all(JSON.stringify(scopes));
  for (const { scope, ...rule } of rows) basis.get(scope)!.push(rule);
  return basis;
}

/* Reads that need rules, requests or scope membership take only those rows.
   A whole-collection read decodes and clones every scope row with the
   history it retains, hundreds of megabytes for a long-lived store, to
   reach rule rows that are a few percent of it. */

/** The text of every stored rule, from the rule rows alone and without
 * decoding a row. A rule row that cannot be read fails the whole read: the
 * privacy check it feeds refuses when it cannot name every lesson. */
export function storedRuleTexts(): { rule: string; why: unknown }[] {
  return inRowOrder(reader("__llvCurationVersionReader").query<{ fields: string | null; row_order: number }, []>(`
    SELECT json_extract(value_json, '$.kind', '$.id', '$.rule', '$.why') AS fields, row_order FROM state_rows
    WHERE collection='role_memory' AND row_key > 'r:' AND row_key < 'r;' ORDER BY row_key
  `).all()).map(row => {
    const [kind, id, rule, why] = JSON.parse(row.fields ?? "[]") as unknown[];
    // The same shape the collection's decoder requires of a rule row.
    if (kind !== "rule" || typeof id !== "string" || typeof rule !== "string") throw new Error("role_memory SQLite row is malformed");
    return { rule, why };
  });
}
/** The decoded rows under one key prefix (`r:` rules, `q:` lesson requests), in key order. */
export function roleRowsWithPrefix(prefix: "r:" | "q:"): RoleMemoryRow[] {
  const held = roleMemoryCollection();
  if (!held) return [];
  const rows: RoleMemoryRow[] = [];
  for (let after = prefix; ;) {
    const page = held.keyRangeEntries(after, `${prefix}\uffff`, 512);
    for (const entry of page) {
      if (entry.value === null) throw new Error("role_memory SQLite row is malformed");
      rows.push(entry.value);
    }
    if (page.length < 512) return rows;
    after = page.at(-1)!.key as typeof prefix;
  }
}
/** Only the requested scopes' membership and revision counters, in stored
 * order. CROSS JOIN makes each wanted key an indexed lookup, before JSON. */
export function scopeMembershipRows(scopes: readonly string[]): Pick<RoleMemoryScopeRow, "scope" | "revision" | "revisionScope" | "active" | "curationCheckpoint">[] {
  if (!scopes.length || !roleMemoryCollection()) return [];
  return reader("__llvCurationVersionReader").query<{ fields: string | null }, [string]>(`
    SELECT json_extract(s.value_json, '$.kind', '$.scope', '$.revision', '$.revisionScope', '$.active', '$.curationCheckpoint') AS fields
    FROM json_each(?) wanted CROSS JOIN state_rows s
    WHERE s.collection='role_memory' AND s.row_key='s:' || wanted.value ORDER BY s.row_order, s.row_key
  `).all(JSON.stringify([...new Set(scopes)])).map(row => {
    const [kind, scope, revision, revisionScope, active, checkpoint] = JSON.parse(row.fields ?? "[]") as [unknown, string, number, string | null, string[], RoleMemoryScopeRow["curationCheckpoint"]];
    if (kind !== "scope" || typeof scope !== "string" || !Array.isArray(active)) throw new Error("role_memory SQLite row is malformed");
    return { scope, revision, ...(revisionScope === null ? {} : { revisionScope }), active, ...(checkpoint ? { curationCheckpoint: checkpoint } : {}) };
  });
}
/** One indexed lookup per requested id inside a single SQLite read. Full
 * launches need hundreds of rows, never an inventory of other projects. */
export function launchRuleRows(ids: readonly string[]): Map<string, RoleMemoryRule> {
  const result = new Map<string, RoleMemoryRule>();
  if (!ids.length || !roleMemoryCollection()) return result;
  const rows = reader("__llvCurationVersionReader").query<{ id: string; value_json: string }, [string]>(`
    SELECT wanted.value AS id, r.value_json FROM json_each(?) wanted CROSS JOIN state_rows r
    WHERE r.collection='role_memory' AND r.row_key='r:' || wanted.value
  `).all(JSON.stringify([...new Set(ids)]));
  for (const { id, value_json } of rows) {
    const rule = JSON.parse(value_json) as RoleMemoryRule;
    if (rule?.kind !== "rule" || rule.id !== id || typeof rule.rule !== "string") throw new Error("role_memory SQLite row is malformed");
    result.set(id, rule);
  }
  return result;
}

/** Keys of the rule and request rows that carry a reported problem. */
export function roleProblemRowKeys(): string[] {
  if (!roleMemoryCollection()) return [];
  return keys("problems", [], "__llvCurationVersionReader");
}

export interface ScopeInventory {
  revision: number;
  curationCheckpoint?: RoleMemoryScopeRow["curationCheckpoint"];
  active: RoleMemoryRule[];
  /** Archived and merged rules, versions excluded. */
  left: number;
  /** Rules archived for room, and the operator corrections among them. */
  budget: number;
  corrections: RoleMemoryRule[];
  /** Every entry, undo payloads excluded; empty when `asks` named no rule. */
  history: ScopeHistoryEntry[];
}
/** What the curator's scope list needs of one scope, at one instant. History
 * is read only when `asks` names one of its rules, by key range and without undo
 * payloads: every other fact is in the scope row and its rules. */
export function scopeInventory(scope: string, asks: (rule: RoleMemoryRule) => boolean): ScopeInventory | null {
  if (!roleMemoryCollection()) return null;
  const project = scopeProject(scope);
  const physical = [scope, ...(project === null ? [] : Object.keys(projectAliasSnapshot().aliases)
    .filter(alias => canonicalProject(alias) === project).map(alias => scope.replace(`:${project}`, `:${alias}`)))];
  const db = reader("__llvCurationVersionReader");
  const rules = (rows: { value_json: string }[]) => rows.map(row => JSON.parse(row.value_json) as RoleMemoryRule);
  db.exec("BEGIN");
  try {
    const row = scopeMembershipRows([scope])[0];
    const active = row ? rules(db.query<{ value_json: string }, [string]>(`SELECT s.value_json FROM json_each(?) wanted
      CROSS JOIN state_rows s WHERE s.collection='role_memory' AND s.row_key='r:' || wanted.value ORDER BY wanted.key`)
      .all(JSON.stringify(row.active))) : [];
    let left = 0, budget = 0;
    const corrections: RoleMemoryRule[] = [];
    // Named: the planner otherwise walks every rule of the machine per scope.
    const leftRows = "state_rows INDEXED BY role_memory_panel_left";
    for (const key of new Set(physical)) {
      left += db.query<{ count: number }, [string]>(`SELECT COUNT(*) AS count FROM ${leftRows} WHERE ${leftRules} AND ${leftScope}=?`).get(key)!.count;
      const held = db.query<{ correction: string | null }, [string]>(`
        SELECT CASE WHEN json_extract(value_json, '$.operatorCorrection') THEN value_json END AS correction
        FROM ${leftRows} WHERE ${leftRules} AND ${leftScope}=? AND json_extract(value_json, '$.reason')='budget'`).all(key);
      budget += held.length;
      for (const { correction } of held) if (correction) corrections.push(JSON.parse(correction) as RoleMemoryRule);
    }
    const history: ScopeHistoryEntry[] = [];
    if (row && [...active, ...corrections].some(asks)) {
      const stored = db.query<{ rows: string | null }, [string]>(
        "SELECT json_extract(value_json, '$.historyRows') AS rows FROM state_rows WHERE collection='role_memory' AND row_key=?").get(`s:${scope}`)?.rows;
      if (stored) for (const { entry } of db.query<{ entry: string }, [string, string]>(`
        SELECT json_remove(json_extract(value_json, '$.entry'), '$.prior') AS entry FROM state_rows
        WHERE collection='role_memory_history' AND row_key >= ? AND row_key < ? ORDER BY row_key`)
        .all(...historyRange(JSON.parse(stored) as HistoryRows))) history.push(JSON.parse(entry) as ScopeHistoryEntry);
      // The newest entries stay in the scope row, after the stored ones.
      for (const { entry } of db.query<{ entry: string }, [string]>(`
        SELECT json_remove(h.value, '$.prior') AS entry FROM state_rows s, json_each(s.value_json, '$.history') h
        WHERE s.collection='role_memory' AND s.row_key=? ORDER BY h.key`)
        .all(`s:${scope}`)) history.push(JSON.parse(entry) as ScopeHistoryEntry);
    }
    return { revision: row?.revision ?? 0, ...(row?.curationCheckpoint ? { curationCheckpoint: row.curationCheckpoint } : {}),
      active, left, budget, corrections, history };
  } finally { db.exec("ROLLBACK"); }
}
