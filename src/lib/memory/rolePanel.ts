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
import { pendingCorrection, scopeChars } from "./roleConsolidate";
import { ruleVersionView, ruleViewDetails } from "./roleStore";
import { ruleWordingHash } from "./roleViewSource";
import { ROLE_MEMORY_BOUND, ROLE_READ_WAIT_MS, type CuratorPassView, type RoleMemoryRule, type RuleView, type StoredChangeKind } from "./roleTypes";
import { projectFamilies, storedLevels } from "./ruleMarks";
import { changesPage, runPage, type ChangeFilter } from "./ruleChanges";
import { levelNumbersReader, panelNextRun, panelNumbers, ruleFactsReader, ruleListPage, wordingAuthor, type LevelNumbers, type PanelContext, type PanelNextRun, type PanelNumbers, type PanelRuleFacts, type RuleListQuery } from "./rulePanelLists";
import { roleMemoryEnabled, roleMemorySelectorEnabled, swarmRulesEnabled } from "./settings";
import { SWARM_ROLE_BOUND, SWARM_ROLE_IDS, swarmRulesForRole, swarmScope } from "./swarmPack";

export const ROLE_MEMORY_RULE_ID = /^r_(?:[0-9a-f]{16}|[0-9a-f]{8})$/;
export const ROLE_PANEL_BYTES = 768 * 1024;
const SCOPE_LIMIT = 128;
const RULE_LIMIT = 32;
const PASS_LIMIT = 50;
const MAX_PENDING = 32;
const PAGE_BYTES = ROLE_PANEL_BYTES - 4096;
/** Rule rows one read may visit for task counts, about 0.02 ms each. */
const LINEAGE_ROWS = 1536;
/** How many rules one `rule` read answers. */
export const ROLE_PANEL_RULE_IDS = 24;
type PanelKind = "overview" | "active" | "left" | "versions" | "passes" | "rule" | "rules" | "changes" | "run";
/** For `rules` the target is the encoded RuleListQuery, for `changes` its filter, for `run` the run's id. */
export type PanelQuery = { kind: PanelKind; target: string; cursor: string };
export type PanelRule = Omit<RuleView, "importSource" | "versions" | "mergedFrom" | "operatorAccepted" | "movedFrom"> & PanelRuleFacts & {
  /** The level it was moved from; null when that one belongs to another project. */
  movedFrom?: string | null;
  /** Earlier texts that differ from the one in force. */
  versionCount: number; mergedCount: number;
  /** For a rule that left: the active rule it yielded to. */
  counterpart?: { id: string; rule: string };
  importSource?: Omit<NonNullable<RuleView["importSource"]>, "occurrences"> & { occurrenceCount: number };
};
export type PanelPage<T> = { items: T[]; next: string | null };
/** One level's active rules. The first page carries the level's size. */
export type PanelActivePage = PanelPage<PanelRule> & { count: number; revision: number; chars?: number };
export type PanelLocatedRule = { scope: string; rule: PanelRule };
/** `worded` is left out for a rule's first wording and for an imported text. */
export type PanelVersion = NonNullable<RuleView["versions"]>[number] & Pick<PanelRuleFacts, "worded">;
export type PanelScope = {
  scope: string; kind: ReturnType<typeof scopeKind>; roleId: string | null; revision: number; bound: number;
  activeCount: number; leftCount: number;
  /** Rules added and reworded in the last seven days, and those that wait for a check. */
  week: LevelNumbers;
  /** Goes up whenever agents report on a rule of this level, which moves no revision. */
  used: number;
};
export type PanelPass = Omit<CuratorPassView, "skipped"> & { skippedCount: number;
  /** It left something here that the feed tells and an undo takes back. */
  told?: true };
export type RoleMemoryPanelView = {
  project: string; enabled: boolean; pausedBy?: "memorySource"; revision?: number;
  scopes: PanelScope[]; scopeNext: string | null;
  /** `nextAt` is the latest time of the next run; `running` says that one is at work. */
  curation: { lastAt: string | null; passes: PanelPass[]; next: string | null } & Partial<PanelNextRun>;
  /** The project's rules in numbers, on the first page. */
  numbers?: PanelNumbers;
};

type ScopeHeader = { row_key: string; row_revision: number; revision: number; active_count: number };
type RuleDetails = {
  row: RoleMemoryRule; row_revision: number; version_count: number; merged_count: number; occurrence_count: number;
  /** Retained versions whose text is the one in force; returning to them changes nothing. */
  same_count?: number;
};
type HistoryKey = { row_key: string; sort_key: string };
type Position = string | number | [string, string];
export type PanelCursor = ReturnType<typeof panelCursor>;
type Cursor = PanelCursor;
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
    offset: () => offset({ position }),
    pair: () => historyBoundary({ position }),
    next: (position: Position) => Buffer.from(JSON.stringify([stamp, position])).toString("base64url"),
  };
}

function offset(cursor: { position: unknown }) {
  const value = cursor.position;
  if (value === null) return 0;
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new RolePanelInputError("Invalid member position");
  return value;
}

function historyBoundary(cursor: { position: unknown }): [string, string] | null {
  const value = cursor.position;
  if (value === null) return null;
  if (!Array.isArray(value) || value.length !== 2 || value.some(key => typeof key !== "string" || key.length > 1024)) {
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
  if (raw === MACHINE_SCOPE || (scopeKind(raw) === "swarm" && swarmRulesEnabled())) return raw;
  if (/^role:.+:[^:]+$/u.test(raw)) {
    if (isCrossProjectRoleScope(raw)) return raw;
    if (family.includes(scopeProject(raw)!)) return `role:${project}:${scopeRole(raw)}`;
  }
  if (raw.startsWith("project:") && family.includes(scopeProject(raw)!)) return `project:${project}`;
  return null;
}

/** The level a rule was moved from, as this project names it. */
const cameFrom = (family: string[], { movedFrom }: RoleMemoryRule) => movedFrom ? { movedFrom: scopeFor(family[0]!, family, movedFrom) } : {};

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
  const same_count = counts.version_count ? db.query<{ count: number }, [string, string, string]>(`
    SELECT count(*) AS count FROM state_rows INDEXED BY role_memory_snapshot_wording
    WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.versionOf') IS NOT NULL
      AND json_extract(value_json,'$.versionOf')=? AND json_extract(value_json,'$.snapshotHash')=? AND json_extract(value_json,'$.why')=?`)
    .get(row.id, ruleWordingHash(row.rule), row.why)!.count : 0;
  return { row, ...counts, same_count };
}

type Lineage = {
  versionOf: string | null; splitFrom: string | null; splitAt: string | null; mergedAt: string | null; mergedFrom: string[] | null;
  changedAt: string; createdAt: string; corrects: unknown; reason: string | null; taskId: string | null; pipelineId: string | null;
};
const LINEAGE = ["versionOf", "splitFrom", "splitAt", "mergedAt", "mergedFrom", "changedAt", "createdAt", "operatorCorrection", "reason",
  "source.taskId", "source.pipelineId"].map(field => `'$.${field}'`).join(", ");

/** The history-derived facts of an active rule, read through indexes: how many
 * distinct tasks stand behind it, over its merges and splits, and when an
 * agent's repeat of it last merged in. One reader serves one panel read and
 * stops at LINEAGE_ROWS; a count it could not finish stays unknown. */
function lineageReader(db: Database) {
  const row = db.query<{ fields: string }, [string]>(`SELECT json_extract(value_json, ${LINEAGE}) AS fields
    FROM state_rows WHERE collection='role_memory' AND row_key=?`);
  const requests = db.query<{ task_key: string; at: string }, [string]>("SELECT task_key, at FROM role_memory_panel_requests WHERE rule_id=?");
  const mergedInto = db.query<{ id: string }, [string]>(`SELECT substr(row_key, 3) AS id FROM state_rows INDEXED BY role_memory_merge_target
    WHERE collection='role_memory' AND row_key >= 'r:' AND row_key < 'r;' AND json_valid(value_json)
      AND json_extract(value_json,'$.state')='merged' AND json_extract(value_json,'$.versionOf') IS NULL
      AND json_extract(value_json,'$.mergedInto')=?`);
  const held = new Map<string, Lineage | null>();
  let visits = 0;
  const read = (id: string) => {
    if (held.has(id)) return held.get(id)!;
    visits++;
    const found = row.get(`r:${id}`);
    let value: Lineage | null = null;
    if (found) {
      const [versionOf, splitFrom, splitAt, mergedAt, mergedFrom, changedAt, createdAt, corrects, reason, taskId, pipelineId] = parseSqliteJson(found.fields, db) as
        [string | null, string | null, string | null, string | null, string[] | null, string, string, unknown, string | null, string | null, string | null];
      value = { versionOf, splitFrom, splitAt, mergedAt, mergedFrom, changedAt, createdAt, corrects, reason, taskId, pipelineId };
    }
    held.set(id, value);
    return value;
  };
  return (rule: RoleMemoryRule): { tasks?: number; repeatedAt: string } => {
    let repeatedAt = "";
    const seen = new Set<string>(), tasks = new Set<string>();
    const pending: { id: string; through?: string }[] = [{ id: rule.id }];
    while (pending.length) {
      if (visits > LINEAGE_ROWS) return { repeatedAt };
      const { id, through } = pending.pop()!;
      const visit = `${id}\0${through ?? ""}`;
      if (seen.has(visit)) continue;
      seen.add(visit);
      const node = read(id);
      if (!node) continue;
      const answered = requests.all(id);
      // A correction left outside a lesson request counts for the stage that carried it.
      if (!answered.length && node.corrects && !node.versionOf && node.pipelineId) {
        answered.push({ task_key: node.taskId ?? `pipeline:${node.pipelineId}`, at: node.createdAt });
      }
      for (const request of answered) if (!through || request.at <= through) tasks.add(request.task_key);
      for (const from of new Set([...mergedInto.all(id).map(merge => merge.id), ...(node.mergedFrom ?? [])])) {
        const parent = read(from);
        const at = parent?.mergedAt ?? parent?.changedAt ?? "";
        if (id === rule.id && parent?.reason === "duplicate" && at === parent.createdAt && at > repeatedAt
          && (parent.corrects || !rule.operatorCorrection)) repeatedAt = at;
        if (!through || at <= through) pending.push({ id: from, through });
      }
      if (node.versionOf) pending.push({ id: node.versionOf, through });
      if (node.splitFrom) pending.push({ id: node.splitFrom, through: !through || (node.splitAt && node.splitAt < through) ? node.splitAt ?? undefined : through });
    }
    return { tasks: tasks.size, repeatedAt };
  };
}

/** The release's own rules for one role; they have no history and stay as shipped. */
function swarmRules(role: string, now: number): PanelRule[] {
  return swarmRulesForRole(role).reverse().map(row => ({
    ...panelRule({ row, row_revision: 0, version_count: 0, merged_count: 0, occurrence_count: 0 }, now), fresh: false, awaitingCuration: false,
  }));
}

/** An active rule as the window draws it. `reviewedAt` is its scope's last curator pass. */
function activeRule(db: Database, details: RuleDetails, now: number, lineage: ReturnType<typeof lineageReader>, reviewedAt: string): PanelRule {
  const { row } = details;
  const { tasks, repeatedAt } = lineage(row);
  const revisedAt = row.revisedBy?.by === "agent" ? row.revisedBy.at : "";
  const reviewed = [row.curatedAt ?? "", reviewedAt].sort().at(-1)!;
  return { ...panelRule(details, now), ...ruleFactsReader(db)(row), ...(tasks === undefined ? {} : { tasks }),
    awaitingCuration: !row.curatedAt || pendingCorrection(row) || revisedAt > reviewed || repeatedAt > reviewed };
}

function reviewedAt(db: Database, rowKeys: string[]) {
  const get = db.query<{ at: string }, [string]>("SELECT curated_at AS at FROM role_memory_rule_levels WHERE scope=?");
  return rowKeys.map(key => get.get(key.slice(2))?.at ?? "").sort().at(-1) ?? "";
}

function panelRule({ row, version_count, merged_count, occurrence_count, same_count = 0 }: RuleDetails, now: number): PanelRule {
  const { importSource, versions: _versions, mergedFrom: _merged, operatorAccepted: _accepted, movedFrom: _movedFrom, ...details } = ruleViewDetails(row, now);
  return {
    ...details, versionCount: Math.max(0, version_count - same_count), mergedCount: merged_count,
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
  read: (key: string, position: number) => T | null): PanelPage<T> {
  const limit = RULE_LIMIT;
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
      const value = read(`r:${member_id}`, position);
      if (value !== null) {
        bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
        if (bytes > PAGE_BYTES) {
          if (!items.length) throw new Error("Role memory rule exceeds the panel page budget");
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

function passReader(db: Database, families: string[]) {
  const told = db.query<{ pass: string }, [string, string]>("SELECT run.pass FROM json_each(?) range CROSS JOIN role_memory_rule_runs run WHERE run.pass=? AND run.family=range.value LIMIT 1");
  const get = db.query<{ fields: string }, [string]>(`
    SELECT json_array(json_extract(value_json, '$.id'), json_extract(value_json, '$.state'),
      json_extract(value_json, '$.claimedAt'), json_extract(value_json, '$.endedAt'),
      substr(json_extract(value_json, '$.failure'), 1, 1024), json_extract(value_json, '$.counts'),
      json_extract(value_json, '$.revertedAt'), coalesce(json_array_length(value_json, '$.skipped'), 0)) AS fields
    FROM state_rows WHERE collection='role_memory_curation' AND row_key=?`);
  return (key: string): PanelPass => {
    const [id, state, claimedAt, endedAt, failure, counts, revertedAt, skippedCount] =
      parseSqliteJson(get.get(key)!.fields, db) as [string, PanelPass["state"], string, string | null, string | null, PanelPass["counts"], string | null, number];
    return { id, state, claimedAt, endedAt, failure, counts, ...(revertedAt ? { revertedAt } : {}), skippedCount, ...(told.get(JSON.stringify(families), id) ? { told: true as const } : {}) };
  };
}
const passes = (db: Database, family: string[], cursor: Cursor) =>
  historyPage(historyKeys(db, PASSES, family, cursor, PASS_LIMIT + 1), passReader(db, projectFamilies(family)), cursor, PASS_LIMIT, 128 * 1024);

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
  now: number): PanelActivePage {
  const raw = storedLevels(scope, family);
  const held = headers(db, raw);
  const cursor = panelCursor([basis, "active", scope, held], input);
  const lineage = lineageReader(db), reviewed = reviewedAt(db, held.map(row => row.row_key));
  const active = membershipPage(db, held.map(row => ({ key: row.row_key, count: row.active_count })), cursor,
    key => {
      const rule = storedRule(db, key);
      return rule?.row.state === "active" && !rule.row.versionOf && scopeFor(family[0]!, family, rule.row.scope) === scope
        ? { ...activeRule(db, rule, now, lineage, reviewed), ...cameFrom(family, rule.row) } : null;
    });
  return { ...active, ...(input ? {} : { chars: levelChars(db, held.map(row => row.row_key)) }), count: held.reduce((sum, row) => sum + row.active_count, 0), revision: Math.max(0, ...held.map(row => row.revision)) };
}

/** The size the level's rules take in a launch, read from their texts alone. */
function levelChars(db: Database, rowKeys: string[]) {
  const texts = db.query<{ id: string; rule: string }, [string]>(`SELECT m.member_id AS id, json_extract(r.value_json, '$.rule') AS rule
    FROM role_memory_panel_members m CROSS JOIN state_rows r
    WHERE m.owner_key=? AND r.collection='role_memory' AND r.row_key='r:' || m.member_id ORDER BY m.position`);
  return scopeChars(rowKeys.flatMap(key => texts.all(key)).map(row => ({ ...row, why: "" })));
}

function overview(db: Database | null, family: string[], basis: unknown, input: string, context: PanelContext | null): RoleMemoryPanelView {
  const cursor = panelCursor([basis, "overview"], input);
  const after = cursor.position;
  if (after !== null && (typeof after !== "string" || !after || after.length > 256)) throw new RolePanelInputError("Invalid role boundary");
  const project = family[0]!;
  const { scopes: wanted, next } = db ? overviewScopes(db, family, after ?? "") : { scopes: [], next: null };
  if (!after) wanted.push(`project:${project}`, MACHINE_SCOPE);
  const byKey = db && headers(db, wanted.flatMap(scope => storedLevels(scope, family)));
  const numbersOf = context && levelNumbersReader(context), none = { leftCount: 0, used: 0, week: { added: 0, reworded: 0, marked: 0 } };
  const scopes: PanelScope[] = wanted.map(scope => {
    const stored = storedLevels(scope, family), held = byKey?.filter(row => stored.includes(row.row_key.slice(2))) ?? [];
    return { scope, kind: scopeKind(scope), roleId: scopeRole(scope), bound: ROLE_MEMORY_BOUND,
      revision: Math.max(0, ...held.map(row => row.revision)),
      activeCount: held.reduce((sum, row) => sum + row.active_count, 0), ...(numbersOf?.(stored) ?? none) };
  });
  if (!after && swarmRulesEnabled()) for (const role of SWARM_ROLE_IDS) {
    scopes.push({ scope: swarmScope(role), kind: "swarm", roleId: role, revision: 0, bound: SWARM_ROLE_BOUND,
      activeCount: swarmRulesForRole(role).length, ...none });
  }
  const saved = db && !after ? passes(db, family, panelCursor([basis, "passes", ""])) : { items: [], next: null };
  const enabled = roleMemoryEnabled();
  const counted = context && !after ? panelNumbers(context) : null;
  return { project, enabled, ...(!enabled && roleMemorySelectorEnabled() ? { pausedBy: "memorySource" as const } : {}),
    scopes, scopeNext: next ? cursor.next(next) : null,
    curation: { lastAt: db && !after ? lastPassAt(db, family) : null, passes: saved.items, next: saved.next,
      ...(counted ? panelNextRun(context!, counted.active) : {}) },
    ...(counted ? { numbers: counted.numbers } : {}) };
}

/** A rule that left, with the active rule of this project that stands in its place. */
function leftRule(db: Database, family: string[], details: RuleDetails, now: number): PanelRule {
  const { row } = details;
  const other = row.against ?? row.mergedInto;
  const found = other ? storedRule(db, `r:${other}`)?.row : undefined;
  return { ...panelRule(details, now), ...cameFrom(family, row), ...ruleFactsReader(db)(row), ...(found?.state === "active" && !found.versionOf && scopeFor(family[0]!, family, found.scope) !== null
    ? { counterpart: { id: found.id, rule: found.rule } } : {}) };
}

/** An earlier text of a rule with the day it came and who wrote it. A saved
 * text carries the rule's last signature, which can be of a move, so its place
 * says when it began: with the end of the one before it. */
function versionReader(db: Database, owner: string, imported: number) {
  const before = db.query<{ id: string; at: string }, [string, number]>(`SELECT m.member_id AS id, json_extract(r.value_json, '$.changedAt') AS at
    FROM role_memory_panel_members m CROSS JOIN state_rows r WHERE m.owner_key=? AND m.position=? AND r.collection='role_memory' AND r.row_key='r:' || m.member_id`);
  const author = wordingAuthor(db);
  return (row: RoleMemoryRule, position: number): PanelVersion => {
    const { revisedBy, decisionAuthor, ...view } = ruleVersionView(row);
    if (position < imported) return { ...view, imported: { at: row.changedAt } };
    const prior = position > imported ? before.get(owner, position - 1) : null;
    const began = prior?.at ?? row.createdAt, signed = revisedBy?.at === began;
    if (!prior && !signed) return { ...view, ...(decisionAuthor ? { decisionAuthor } : {}) };
    const worded = author(row, began, prior?.id ?? "");
    return { ...view, worded, ...(signed ? { revisedBy } : {}), ...(decisionAuthor && worded.by !== "agent" && worded.by !== "curator" ? { decisionAuthor } : {}) };
  };
}

function readPanel(file: string, family: string[], query: PanelQuery) {
  const { kind, target, cursor: input } = query;
  const db = panelDatabase(file);
  const now = Date.now();
  const read = () => {
    const collection = db?.query<{ revision: number; imported_at: string }, []>(
      "SELECT revision, imported_at FROM state_collections WHERE collection='role_memory'").get();
    const basis = [databaseFileIdentity(file), collection?.imported_at, family];
    const scope = (raw: string) => scopeFor(family[0]!, family, raw);
    const lineage = db && lineageReader(db), reviewed = new Map<string, string>();
    const reviewedScope = (scope: string) => {
      if (!reviewed.has(scope)) reviewed.set(scope, reviewedAt(db!, storedLevels(scope, family).map(key => `s:${key}`)));
      return reviewed.get(scope)!;
    };
    const rule = (id: string): PanelLocatedRule | null => {
      const found = db && storedRule(db, `r:${id}`), shown = found && !found.row.versionOf ? scope(found.row.scope) : null;
      if (!db || !found || shown === null) return null;
      return { scope: shown, rule: found.row.state === "active" ? { ...activeRule(db, found, now, lineage!, reviewedScope(shown)), ...cameFrom(family, found.row) } : leftRule(db, family, found, now) };
    };
    const context: PanelContext | null = db && { db, family, families: projectFamilies(family), now, pageBytes: PAGE_BYTES, scope, rule, pass: passReader(db, projectFamilies(family)) };
    if (kind === "overview") return { ...overview(db, family, basis, input, context), revision: collection?.revision };
    const cursor = panelCursor([basis, kind, target], kind === "active" || kind === "versions" ? "" : input);
    if (kind === "passes") return db ? passes(db, family, cursor) : { items: [], next: null };
    if (kind === "active" && scopeKind(target) === "swarm") {
      const items = swarmRules(scopeRole(target)!, now);
      return { items, next: null, count: items.length, revision: 0, chars: scopeChars(items) };
    }
    if (kind === "active") return db ? activePage(db, family, target, basis, input, now) : { items: [], next: null, count: 0, revision: 0, chars: 0 };
    if (kind === "rule") {
      const swarm = swarmRulesEnabled() ? SWARM_ROLE_IDS.flatMap(role => swarmRules(role, now).map(rule => ({ scope: swarmScope(role), rule }))) : [];
      return { items: target.split(",").flatMap((id): PanelLocatedRule[] => {
        const found = rule(id);
        return found ? [found] : swarm.filter(entry => entry.rule.id === id);
      }), next: null };
    }
    if (kind === "rules") {
      const wanted = JSON.parse(target) as RuleListQuery;
      const level = wanted.scope === undefined ? undefined : scope(wanted.scope);
      if (level === null) throw new RolePanelInputError("Scope is outside the project");
      return context ? ruleListPage(context, { ...wanted, scope: level }, cursor) : { items: [], next: null };
    }
    if (kind === "run") {
      const [pass, only] = target.split(" ") as [string, StoredChangeKind?];
      return context ? runPage(context, pass, only, cursor) : { items: [], next: null, count: 0 };
    }
    if (!db) return { items: [], next: null };
    if (kind === "changes") return changesPage(context!, target ? target as ChangeFilter : undefined, cursor);
    if (kind === "left") {
      const keys = historyKeys(db, LEFT, storedLevels(target, family), cursor, RULE_LIMIT + 1);
      return historyPage(keys, key => leftRule(db, family, storedRule(db, key)!, now), cursor, RULE_LIMIT, PAGE_BYTES);
    }
    const key = `r:${target}`;
    const found = storedRule(db, key);
    if (!found || found.row.versionOf) return { items: [], next: null };
    if (scopeFor(family[0]!, family, found.row.scope) === null) return { items: [], next: null };
    const versionCursor = panelCursor([basis, "versions", target, found.row_revision, found.version_count], input);
    const versionView = versionReader(db, key, found.row.importedVersions ?? 0);
    return membershipPage(db, [{ key, count: found.version_count }], versionCursor, (key, position) => {
      const prior = storedRule(db, key)?.row;
      return prior?.versionOf === target && (prior.rule !== found.row.rule || prior.why !== found.row.why) ? versionView(prior, position) : null;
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
      // One turn admits the read. After a stall an expired timer runs before
      // that turn, so a short limit would cancel reads that are ready to go.
      await yieldToRuntime(AbortSignal.timeout(ROLE_READ_WAIT_MS));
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
