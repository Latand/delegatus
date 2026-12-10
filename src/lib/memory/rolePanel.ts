import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { yieldToRuntime } from "@/lib/cooperative";
import { statePath } from "@/lib/configDir";
import { projectAliasKeys } from "@/lib/projects/aliases";
import { databaseFileIdentity, databaseSwapInProgress, openCurrentDatabase } from "@/lib/state/currentDatabase";
import { observeSqlite, parseSqliteJson } from "@/lib/sqliteReadAttribution";
import { withViewerOperation } from "@/lib/viewerLoopMonitor";
import { leftRules, leftScope, passClaimedAt, passProject, passRows, ruleChangedAt } from "./rolePanelSchema";
import { isCrossProjectRoleScope, MACHINE_SCOPE, scopeKind, scopeProject, scopeRole } from "./roleScopes";
import { ruleVersionView, ruleViewDetails } from "./roleStore";
import { ROLE_MEMORY_BOUND, type CuratorPassView, type RoleMemoryRule, type RuleView } from "./roleTypes";
import { roleMemoryEnabled, roleMemorySelectorEnabled, swarmRulesEnabled } from "./settings";
import { SWARM_ROLE_BOUND, SWARM_ROLE_IDS, swarmRulesForRole, swarmScope } from "./swarmPack";

export const ROLE_MEMORY_RULE_ID = /^r_(?:[0-9a-f]{16}|[0-9a-f]{8})$/;
export const ROLE_PANEL_BYTES = 768 * 1024;
const SCOPE_LIMIT = 128;
const PREVIEW_RULES = 192;
const RULE_LIMIT = 32;
const PASS_LIMIT = 50;
const MAX_PENDING = 32;
const PAGE_BYTES = ROLE_PANEL_BYTES - 4096;
type PanelKind = "overview" | "active" | "left" | "versions" | "passes" | "rule";
export type PanelQuery = { kind: PanelKind; target: string; cursor: string };
export type PanelRule = Omit<RuleView, "importSource"> & {
  versionCount: number; mergedCount: number;
  importSource?: Omit<NonNullable<RuleView["importSource"]>, "occurrences"> & { occurrenceCount: number };
};
export type PanelPage<T> = { items: T[]; next: string | null };
export type PanelScope = {
  scope: string; kind: ReturnType<typeof scopeKind>; roleId: string | null; revision: number; bound: number;
  active: PanelRule[]; activeCount: number; activeNext: string | null; hasLeft: boolean;
};
type PanelPass = Omit<CuratorPassView, "skipped"> & { skippedCount: number };
export type RoleMemoryPanelView = {
  project: string; enabled: boolean; pausedBy?: "memorySource"; revision?: number;
  scopes: PanelScope[]; scopeNext: string | null;
  curation: { lastAt: string | null; passes: PanelPass[]; next: string | null };
};

type ScopeHeader = { row_key: string; row_revision: number; revision: number; active_count: number };
type RuleDetails = {
  row: RoleMemoryRule; row_revision: number; version_count: number; merged_count: number; occurrence_count: number;
};
type HistoryKey = { row_key: string; sort_key: string };
type Position = string | number | [string, string];
type Cursor = ReturnType<typeof panelCursor>;
const shared = globalThis as typeof globalThis & {
  __llvRolePanelReader?: { file: string; db: Database };
  __llvRolePanelReads?: Map<string, Promise<string>>;
};
const reads = shared.__llvRolePanelReads ??= new Map();

export class RolePanelInputError extends Error {}

function panelDatabase(file: string) {
  if (databaseSwapInProgress(file)) throw new Error("Role memory database is being restored");
  if (databaseFileIdentity(file) === null) return null;
  if (shared.__llvRolePanelReader?.file === file) return shared.__llvRolePanelReader.db;
  shared.__llvRolePanelReader?.db.close();
  shared.__llvRolePanelReader = undefined;
  const { Database } = process.getBuiltinModule("bun:sqlite") as typeof import("bun:sqlite");
  const db = openCurrentDatabase(file, () => {
    const opened = observeSqlite(new Database(file, { readonly: true, strict: true }), "memory.panel");
    opened.exec("PRAGMA busy_timeout = 0");
    return opened;
  });
  shared.__llvRolePanelReader = { file, db };
  return db;
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url");
const binaryOrder = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

function panelCursor(identity: unknown, input = "") {
  const stamp = digest(identity);
  let position: unknown = null;
  if (input) {
    try {
      const decoded: unknown = JSON.parse(Buffer.from(input, "base64url").toString());
      if (!Array.isArray(decoded) || decoded.length !== 2 || decoded[0] !== stamp || decoded[1] === null) throw new Error();
      position = decoded[1];
    } catch {
      throw new RolePanelInputError("Invalid or outdated panel cursor");
    }
  }
  return {
    position,
    next: (position: Position) => Buffer.from(JSON.stringify([stamp, position])).toString("base64url"),
  };
}

function offset(cursor: Cursor) {
  const value = cursor.position;
  if (value === null) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new RolePanelInputError("Invalid member position");
  return value;
}

function historyBoundary(cursor: Cursor): [string, string] | null {
  const value = cursor.position;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length !== 2 || value.some(key => typeof key !== "string" || key.length > 256)) {
    throw new RolePanelInputError("Invalid history boundary");
  }
  return [value[0], value[1]];
}

function historyPage<T>(keys: HistoryKey[], read: (key: string) => T, cursor: Cursor, limit: number, maxBytes: number): PanelPage<T> {
  const items: T[] = [];
  let bytes = 0;
  for (const { row_key } of keys.slice(0, limit)) {
    const value = read(row_key);
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > maxBytes) break;
    items.push(value);
  }
  if (!items.length && keys.length) throw new Error("Role memory row exceeds the panel page budget");
  const through = keys[items.length - 1];
  return { items, next: items.length < keys.length && through ? cursor.next([through.sort_key, through.row_key]) : null };
}

function scopeFor(project: string, family: string[], raw: string): string | null {
  if (raw === MACHINE_SCOPE) return raw;
  if (/^role:.+:[^:]+$/u.test(raw)) {
    if (isCrossProjectRoleScope(raw)) return raw;
    if (family.includes(scopeProject(raw)!)) return `role:${project}:${scopeRole(raw)}`;
  }
  if (raw.startsWith("project:") && family.includes(scopeProject(raw)!)) return `project:${project}`;
  return null;
}

function scopeFamily(scope: string, family: string[]) {
  if (!scopeProject(scope)) return [scope];
  const role = scopeRole(scope);
  return role === null ? family.map(key => `project:${key}`) : family.filter(key => key !== "*").map(key => `role:${key}:${role}`);
}

function storedRule(db: Database, key: string): RuleDetails | null {
  // Histories and lineage arrays can outgrow the display fields by orders of
  // magnitude. Project them away before transferring the row from SQLite.
  const entry = db.query<Omit<RuleDetails, "row"> & { fields: string }, [string]>(`
    SELECT row_revision, coalesce(json_array_length(value_json, '$.versions'), 0) AS version_count,
      coalesce(json_array_length(value_json, '$.mergedFrom'), 0) AS merged_count,
      coalesce(json_array_length(value_json, '$.source.occurrences'), 0) AS occurrence_count,
      json_remove(value_json, '$.versions', '$.mergedFrom', '$.departures', '$.acceptedDecisionIds', '$.problem',
        '$.splitChildren', '$.source.occurrences', '$.revisedBy.source.occurrences', '$.wordingRevision.source.occurrences') AS fields
    FROM state_rows WHERE collection='role_memory' AND row_key=?`).get(key);
  if (!entry) return null;
  const { fields, ...counts } = entry;
  const row = parseSqliteJson(fields, db) as RoleMemoryRule;
  if (row.kind !== "rule" || `r:${row.id}` !== key) throw new Error("Invalid role memory rule");
  if (row.source.origin === "import") row.source.occurrences = [];
  return { row, ...counts };
}

function panelRule({ row, version_count, merged_count, occurrence_count }: RuleDetails, now: number): PanelRule {
  const { importSource, ...details } = ruleViewDetails(row, now);
  return {
    ...details, versionCount: version_count, mergedCount: merged_count,
    ...(importSource ? { importSource: {
      candidate: importSource.candidate, engine: importSource.engine, sha256: importSource.sha256,
      importId: importSource.importId, occurrenceCount: occurrence_count,
    } } : {}),
  };
}

function headers(db: Database, scopes: string[]) {
  const byKey = db.query<ScopeHeader, [string]>(`SELECT row_key, row_revision, revision, active_count
    FROM role_memory_panel_scopes WHERE row_key=?`);
  return scopes.flatMap(scope => {
    const row = byKey.get(`s:${scope}`);
    if (row && (!Number.isSafeInteger(row.revision) || !Number.isSafeInteger(row.active_count))) throw new Error("Invalid role memory scope");
    return row ? [row] : [];
  });
}

function membershipPage<T>(db: Database, owners: { key: string; count: number }[], cursor: Cursor,
  limit: number, maxBytes: number, read: (key: string) => T | null, preview = false): PanelPage<T> {
  const count = owners.reduce((total, owner) => total + owner.count, 0);
  const after = offset(cursor);
  const members = db.query<{ position: number; member_id: string }, [string, number, number]>(`
    SELECT position, member_id FROM role_memory_panel_members
    WHERE owner_key=? AND position <= ? ORDER BY position DESC LIMIT ?`);
  const items: T[] = [];
  let bytes = 0;
  let through = after;
  let skip = after;
  for (const owner of owners) {
    if (skip >= owner.count) {
      skip -= owner.count;
      continue;
    }
    const first = owner.count - skip - 1;
    const start = through;
    const remaining = after + limit - start;
    for (const { position, member_id } of members.all(owner.key, first, remaining)) {
      // Holes (e.g. a legacy missing reference) still advance the cursor.
      const index = start + first - position;
      if (index - after >= limit) return { items, next: cursor.next(after + limit) };
      const value = read(`r:${member_id}`);
      if (value !== null) {
        bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
        if (bytes > maxBytes) {
          if (!preview && !items.length) throw new Error("Role memory rule exceeds the panel page budget");
          return { items, next: cursor.next(index) };
        }
        items.push(value);
      }
    }
    through = Math.min(after + limit, start + owner.count - skip);
    if (through === after + limit) break;
    skip = 0;
  }
  return { items, next: through < count ? cursor.next(through) : null };
}

const LEFT = { index: "role_memory_panel_left", rows: leftRules, identity: leftScope, date: ruleChangedAt };
const PASSES = { index: "role_memory_panel_pass", rows: passRows, identity: passProject, date: passClaimedAt };

function historyKeys(db: Database, source: typeof LEFT, family: string[], cursor: Cursor, limit: number) {
  const boundary = historyBoundary(cursor);
  const { index, rows, identity, date } = source;
  const from = `SELECT row_key, ${date} AS sort_key FROM state_rows INDEXED BY ${index} WHERE ${rows} AND ${identity}=?`;
  const ordered = `ORDER BY ${date} DESC, row_key DESC LIMIT ?`;
  const first = db.query<HistoryKey, [string, number]>(`${from} ${ordered}`);
  // Seek along each index range. Some SQLite versions scan an expression
  // index when the date and key are compared as a tuple.
  const sameDate = db.query<HistoryKey, [string, string, string, number]>(
    `${from} AND ${date}=? AND row_key<? ORDER BY row_key DESC LIMIT ?`);
  const earlier = db.query<HistoryKey, [string, string, number]>(`${from} AND ${date}<? ${ordered}`);
  let result: HistoryKey[] = [];
  for (const key of family) {
    const tied = boundary ? sameDate.all(key, ...boundary, limit) : [];
    const additional = !boundary ? first.all(key, limit) : tied.length < limit ? earlier.all(key, boundary[0], limit - tied.length) : [];
    result = [...result, ...tied, ...additional]
      .sort((a, b) => binaryOrder(b.sort_key, a.sort_key) || binaryOrder(b.row_key, a.row_key)).slice(0, limit);
  }
  return result;
}

function passes(db: Database, family: string[], cursor: Cursor) {
  const keys = historyKeys(db, PASSES, family, cursor, PASS_LIMIT + 1);
  const get = db.query<{ fields: string }, [string]>(`
    SELECT json_array(json_extract(value_json, '$.id'), json_extract(value_json, '$.state'),
      json_extract(value_json, '$.claimedAt'), json_extract(value_json, '$.endedAt'),
      substr(json_extract(value_json, '$.failure'), 1, 1024), json_extract(value_json, '$.counts'),
      json_extract(value_json, '$.revertedAt'), coalesce(json_array_length(value_json, '$.skipped'), 0)) AS fields
    FROM state_rows WHERE collection='role_memory_curation' AND row_key=?`);
  return historyPage(keys, key => {
    const [id, state, claimedAt, endedAt, failure, counts, revertedAt, skippedCount] =
      parseSqliteJson(get.get(key)!.fields, db) as [string, PanelPass["state"], string, string | null, string | null, PanelPass["counts"], string | null, number];
    return { id, state, claimedAt, endedAt, failure, counts, ...(revertedAt ? { revertedAt } : {}), skippedCount };
  }, cursor, PASS_LIMIT, 128 * 1024);
}

function lastPassAt(db: Database, family: string[]) {
  const get = db.query<{ last_at: string | null }, [string]>(`
    SELECT json_extract(value_json, '$.lastAt') AS last_at FROM state_rows
    WHERE collection='role_memory_curation' AND row_key=?`);
  let latest: string | null = null;
  for (const key of family) {
    const at = get.get(`p:${key}`)?.last_at;
    if (at && (!latest || at > latest)) latest = at;
  }
  return latest;
}

function overviewScopes(db: Database, family: string[], after: string) {
  const get = db.query<{ row_key: string }, [string, string, number]>(`
    SELECT row_key FROM role_memory_panel_scopes
    WHERE role_prefix=? AND row_key>? ORDER BY row_key LIMIT ?`);
  let roles: string[] = [];
  for (const key of family.filter(key => key !== "*")) {
    const prefix = `s:role:${key}:`;
    roles = [...new Set([...roles, ...get.all(prefix, prefix + after, SCOPE_LIMIT + 1).map(row => row.row_key.slice(prefix.length))])]
      .sort(binaryOrder).slice(0, SCOPE_LIMIT + 1);
  }
  const local = new Set(roles);
  const globalPrefix = "s:role:*:";
  const global = new Set(get.all(globalPrefix, globalPrefix + after, SCOPE_LIMIT + 1).map(row => row.row_key.slice(globalPrefix.length)));
  roles = [...new Set([...local, ...global])].sort(binaryOrder);
  const visible = roles.slice(0, SCOPE_LIMIT);
  return {
    scopes: visible.flatMap(role => [
      ...(local.has(role) ? [`role:${family[0]}:${role}`] : []),
      ...(global.has(role) ? [`role:*:${role}`] : []),
    ]),
    next: roles.length > SCOPE_LIMIT ? visible.at(-1)! : null,
  };
}

function activePage(db: Database, family: string[], scope: string, basis: unknown, input: string,
  now: number, limit: number, maxBytes: number, preview = false) {
  const raw = scopeFamily(scope, family);
  const held = headers(db, raw);
  const cursor = panelCursor([basis, "active", scope, held], input);
  const active = membershipPage(db, held.map(row => ({ key: row.row_key, count: row.active_count })), cursor,
    limit, maxBytes, key => {
      const rule = storedRule(db, key);
      return rule?.row.state === "active" && !rule.row.versionOf && scopeFor(family[0]!, family, rule.row.scope) === scope
        ? panelRule(rule, now) : null;
    }, preview);
  return { ...active, count: held.reduce((sum, row) => sum + row.active_count, 0), revision: Math.max(0, ...held.map(row => row.revision)) };
}

function overview(db: Database | null, family: string[], basis: unknown, input: string, now: number): RoleMemoryPanelView {
  const cursor = panelCursor([basis, "overview"], input);
  const after = cursor.position;
  if (after !== null && (typeof after !== "string" || !after || after.length > 256)) throw new RolePanelInputError("Invalid role boundary");
  const project = family[0]!;
  const { scopes: wanted, next } = db ? overviewScopes(db, family, after ?? "") : { scopes: [], next: null };
  if (!after) wanted.push(`project:${project}`, MACHINE_SCOPE);
  const limit = Math.max(1, Math.floor(PREVIEW_RULES / Math.max(1, wanted.length)));
  const hasLeft = db?.query<{ present: number }, [string]>(`SELECT 1 AS present FROM state_rows INDEXED BY role_memory_panel_left
    WHERE ${leftRules} AND ${leftScope}=? LIMIT 1`);
  const scopes: PanelScope[] = wanted.map(scope => {
    const active = db ? activePage(db, family, scope, basis, "", now, limit, Math.floor(384 * 1024 / wanted.length), true)
      : { items: [], next: null, count: 0, revision: 0 };
    return { scope, kind: scopeKind(scope), roleId: scopeRole(scope), revision: active.revision, bound: ROLE_MEMORY_BOUND,
      active: active.items, activeCount: active.count, activeNext: active.next,
      hasLeft: scopeFamily(scope, family).some(key => !!hasLeft?.get(key)) };
  });
  if (!after && swarmRulesEnabled(project)) for (const role of SWARM_ROLE_IDS) {
    const active = swarmRulesForRole(role);
    scopes.push({ scope: swarmScope(role), kind: "swarm", roleId: role, revision: 0, bound: SWARM_ROLE_BOUND,
      active: active.map(row => ({
        ...panelRule({ row, row_revision: 0, version_count: 0, merged_count: 0, occurrence_count: 0 }, now),
        fresh: false, awaitingCuration: false,
      })),
      activeCount: active.length, activeNext: null, hasLeft: false });
  }
  const saved = db && !after ? passes(db, family, panelCursor([basis, "passes", ""])) : { items: [], next: null };
  const enabled = roleMemoryEnabled(project);
  return { project, enabled, ...(!enabled && roleMemorySelectorEnabled() ? { pausedBy: "memorySource" as const } : {}),
    scopes, scopeNext: next ? cursor.next(next) : null,
    curation: { lastAt: db && !after ? lastPassAt(db, family) : null, passes: saved.items, next: saved.next } };
}

function readPanel(file: string, family: string[], query: PanelQuery) {
  const { kind, target, cursor: input } = query;
  const db = panelDatabase(file);
  const now = Date.now();
  const read = () => {
    const collection = db?.query<{ revision: number; imported_at: string }, []>(
      "SELECT revision, imported_at FROM state_collections WHERE collection='role_memory'").get();
    const basis = [databaseFileIdentity(file), collection?.imported_at, family];
    if (kind === "overview") return { ...overview(db, family, basis, input, now), revision: collection?.revision };
    const cursor = panelCursor([basis, kind, target], kind === "active" || kind === "versions" ? "" : input);
    if (kind === "passes") return db ? passes(db, family, cursor) : { items: [], next: null };
    if (!db) return { items: [], next: null };
    if (kind === "active") return activePage(db, family, target, basis, input, now, RULE_LIMIT, PAGE_BYTES);
    if (kind === "left") {
      const keys = historyKeys(db, LEFT, scopeFamily(target, family), cursor, RULE_LIMIT + 1);
      return historyPage(keys, key => panelRule(storedRule(db, key)!, now), cursor, RULE_LIMIT, PAGE_BYTES);
    }
    const key = `r:${target}`;
    const found = storedRule(db, key);
    if (!found || found.row.versionOf) return { items: [], next: null };
    const scope = scopeFor(family[0]!, family, found.row.scope);
    if (scope === null) return { items: [], next: null };
    if (kind === "rule") return { items: found.row.state === "active" ? [{ scope, rule: panelRule(found, now) }] : [], next: null };
    const versionCursor = panelCursor([basis, "versions", target, found.row_revision, found.version_count], input);
    return membershipPage(db, [{ key, count: found.version_count }], versionCursor, RULE_LIMIT, PAGE_BYTES, key => {
      const prior = storedRule(db, key)?.row;
      return prior?.versionOf === target && (prior.rule !== found.row.rule || prior.why !== found.row.why) ? ruleVersionView(prior) : null;
    });
  };
  if (!db) return read();
  // No asynchronous cursor is kept on this connection, including while the
  // full history reader yields. Commit via exec to verify the file identity.
  db.exec("BEGIN");
  try {
    const value = read();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

/** Share only pending reads of the same state root, canonical scope and page.
 * Remove the entry in the same turn as the snapshot so a post-write GET
 * cannot join an already constructed answer. */
export async function readRoleMemoryPanel(project: string, query: PanelQuery): Promise<string> {
  const file = statePath("state.sqlite");
  const family = projectAliasKeys(project);
  const scoped = query.kind === "active" || query.kind === "left";
  const target = scoped ? scopeFor(family[0]!, family, query.target) : query.target;
  if (target === null) throw new RolePanelInputError("Scope is outside the project");
  const familyStamp = digest(family);
  const key = JSON.stringify([file, familyStamp, query.kind, target, query.cursor]);
  const pending = reads.get(key);
  if (pending) return pending;
  if (reads.size >= MAX_PENDING) throw new Error("Role memory panel is busy");
  const work = async () => {
    try {
      await yieldToRuntime(AbortSignal.timeout(5000));
      if (statePath("state.sqlite") !== file || digest(projectAliasKeys(project)) !== familyStamp) {
        throw new Error("Role memory project identity changed during admission");
      }
      return withViewerOperation("role-memory.panel", () => {
        const answer = JSON.stringify(readPanel(file, family, { ...query, target }));
        if (Buffer.byteLength(answer) > ROLE_PANEL_BYTES) throw new Error("Role memory response exceeds the page budget");
        return answer;
      });
    } finally {
      reads.delete(key);
    }
  };
  const answer = work();
  reads.set(key, answer);
  return answer;
}
