import type { Database } from "bun:sqlite";
import { effectiveCurationSetting, readSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { IN_USE, REMOVED } from "./ruleFactsSchema";
import { keyOrder, markColumns, mergedRows, ruleMark, storedScopes } from "./ruleMarks";
import type { PanelCursor, PanelLocatedRule, PanelPage } from "./rolePanel";
import type { RuleMark } from "./roleTypes";

/* The learned rules window's reads over a whole project: its numbers, its
   rules by date, and search. They count, filter and order on the narrow rule
   facts (ruleFactsSchema.ts) and decode only the rules a page returns. */

/** What the page readers need from the panel's own read. */
export interface PanelContext {
  db: Database;
  /** The canonical project key, then its aliases. */
  family: string[];
  now: number;
  pageBytes: number;
  /** A stored scope key as this project shows it, or null when it belongs elsewhere. */
  scope: (raw: string) => string | null;
  rule: (id: string) => PanelLocatedRule | null;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LIST_LIMIT = 32;
/** Rules one read looks at before it hands back a continuation. */
export const RULE_LIST_ROWS = 1536;
export const RULE_SEARCH_CHARS = 200;

export type RuleListQuery = {
  list: "active" | "removed";
  /** By the day a rule was created; `left` puts the latest removal first. */
  order: "oldest" | "newest" | "left";
  only?: "new" | "reworded" | "marked";
  /** One level. Every level of the project without it. */
  scope?: string;
  search?: string;
};
export type PanelRuleList = PanelPage<PanelLocatedRule> & {
  /** For a search: the rules that match, from the cursor on, among those this read looked at. */
  matches?: number;
  /** The read reached the last rule, so `matches` is the whole number. */
  complete?: boolean;
};
/** How the rules of a project moved in the last seven days, and what stands to be checked. */
export type PanelNumbers = {
  since: string; added: number; reworded: number; removed: number; removedInAll: number; marked: number;
  /** The same for each level that has any of them, by its shown scope. */
  levels: Record<string, LevelNumbers>;
};
export type LevelNumbers = { added: number; reworded: number; marked: number };
export type PanelNextRun = { nextAt: string | null; running: boolean };
export type PanelRuleFacts = {
  /** How often agents said that they used the rule, or that it misled them, and when last. */
  applied?: { count: number; at: string }; misled?: { count: number; at: string };
  mark?: RuleMark;
  /** For a rule that left: when, and who took it out. `server` is room running out or a joined project. */
  removed?: { at: string; by: "operator" | "curator" | "server" };
};

/** The facts one drawn rule carries beside its row. */
export function ruleFactsReader(db: Database) {
  const usage = db.query<{ misled: number; count: number; at: string }, [string]>(
    "SELECT misled, count(*) AS count, max(at) AS at FROM role_memory_rule_usage WHERE rule_id=? GROUP BY misled");
  const facts = db.query<Parameters<typeof ruleMark>[0] & { gone: number; left_at: string }, [string]>(
    `SELECT f.gone, f.left_at, ${markColumns} FROM role_memory_rule_facts f WHERE f.rule_id=?`);
  return (rule: { id: string; reason?: string; curatedAt?: string }): PanelRuleFacts => {
    const held = facts.get(rule.id), mark = held?.gone === IN_USE ? ruleMark(held) : null, result: PanelRuleFacts = {};
    for (const { misled, count, at } of usage.all(rule.id)) result[misled ? "misled" : "applied"] = { count, at };
    if (mark) result.mark = mark;
    if (held?.gone === REMOVED) {
      const by = rule.reason === "deleted" || rule.reason === "undone" ? "operator" : rule.curatedAt === held.left_at ? "curator" : "server";
      result.removed = { at: held.left_at, by };
    }
    return result;
  };
}

const weekStart = (now: number) => new Date(now - WEEK_MS).toISOString();
const ownScopes = (context: PanelContext) => storedScopes(context.db, "role_memory_rule_facts").filter(raw => context.scope(raw) !== null);

/** The rules no longer in use, per stored level. A repeat merged on arrival and never was in use. */
export function leftCounts(context: PanelContext): Map<string, { removed: number; repeated: number }> {
  const rows = context.db.query<{ scope: string; gone: number; count: number }, [string]>(`SELECT kept.scope, kept.gone, kept.count
    FROM json_each(?) level CROSS JOIN role_memory_rule_counts kept WHERE kept.scope=level.value AND kept.gone>${IN_USE}`);
  const counts = new Map<string, { removed: number; repeated: number }>();
  for (const { scope, gone, count } of rows.all(JSON.stringify(ownScopes(context)))) {
    counts.set(scope, { removed: 0, repeated: 0, ...counts.get(scope), [gone === REMOVED ? "removed" : "repeated"]: count });
  }
  return counts;
}

export function panelNumbers(context: PanelContext, left: ReturnType<typeof leftCounts>): { active: number; numbers: PanelNumbers } {
  const since = weekStart(context.now), named = JSON.stringify(ownScopes(context));
  const numbers: PanelNumbers = { since, added: 0, reworded: 0, removed: 0, removedInAll: 0, marked: 0, levels: {} };
  const used = context.db.query<Parameters<typeof ruleMark>[0] & { scope: string; created_at: string }, [string]>(`SELECT f.scope, f.created_at, ${markColumns}
    FROM json_each(?) level CROSS JOIN role_memory_rule_facts f INDEXED BY role_memory_rule_facts_scope WHERE f.scope=level.value AND f.gone=${IN_USE}`).all(named);
  for (const row of used) {
    const moved = row.created_at >= since ? "added" : row.worded_at >= since ? "reworded" : null, marked = ruleMark(row);
    if (!moved && !marked) continue;
    const level = numbers.levels[context.scope(row.scope)!] ??= { added: 0, reworded: 0, marked: 0 };
    if (moved) { numbers[moved]++; level[moved]++; }
    if (marked) { numbers.marked++; level.marked++; }
  }
  numbers.removed = context.db.query<{ count: number }, [string, string]>(`SELECT count(*) AS count FROM json_each(?) level
    CROSS JOIN role_memory_rule_facts f INDEXED BY role_memory_rule_facts_left WHERE f.scope=level.value AND f.gone=${REMOVED} AND f.left_at>=?`).get(named, since)!.count;
  for (const { removed } of left.values()) numbers.removedInAll += removed;
  return { active: used.length, numbers };
}

/** When the curator reads the rules again at the latest: one interval after its
 * last run. A level over its size limit or an import can bring it forward; the
 * `schedule` read answers for those and walks the histories for it. */
export function panelNextRun({ db, family, now }: PanelContext, active: number): PanelNextRun {
  const project = db.query<{ last_at: string | null; claimed_at: string | null; current: string | null }, [string]>(`
    SELECT json_extract(value_json, '$.lastAt') AS last_at, json_extract(value_json, '$.lastClaimAt') AS claimed_at, json_extract(value_json, '$.current') AS current
    FROM state_rows WHERE collection='role_memory_curation' AND row_key=?`);
  const state = db.query<{ state: string }, [string]>(
    "SELECT json_extract(value_json, '$.state') AS state FROM state_rows WHERE collection='role_memory_curation' AND row_key=?");
  let last = "", running = false;
  for (const key of family) {
    const row = project.get(`p:${key}`);
    for (const at of [row?.last_at, row?.claimed_at]) if (at && at > last) last = at;
    if (row?.current && ["claimed", "launching", "running"].includes(state.get(`r:${row.current}`)?.state ?? "")) running = true;
  }
  let setting: ReturnType<typeof effectiveCurationSetting> | null = null;
  // The rules stay readable while the project's settings are not; the time is then unknown.
  try { setting = effectiveCurationSetting(readSeatTickSettings(family[0]!)); } catch { /* no time */ }
  if (!setting?.enabled || !active) return { nextAt: null, running };
  return { nextAt: new Date(last ? Math.max(now, Date.parse(last) + setting.intervalMs) : now).toISOString(), running };
}

const folded = (text: string) => text.normalize("NFKC").toLocaleLowerCase();

export function ruleListPage(context: PanelContext, query: RuleListQuery, cursor: PanelCursor): PanelRuleList {
  const { db } = context, since = weekStart(context.now);
  const words = folded(query.search ?? "").split(/\s+/u).filter(Boolean);
  const scopes = ownScopes(context).filter(raw => !query.scope || context.scope(raw) === query.scope);
  const column = query.order === "left" ? "left_at" : "created_at", descending = query.order !== "oldest";
  const [before, direction] = descending ? ["<", "DESC"] : [">", "ASC"];
  const after = cursor.pair();
  type Row = Parameters<typeof ruleMark>[0] & { rule_id: string; position: string; created_at: string };
  const select = `SELECT f.rule_id, f.${column} AS position, f.created_at, ${query.only ? markColumns : "f.worded_at"} FROM role_memory_rule_facts f WHERE f.scope=? AND f.gone=${query.list === "active" ? IN_USE : REMOVED}`;
  const ordered = `ORDER BY f.${column} ${direction}, f.rule_id ${direction} LIMIT ?`;
  const first = db.query<Row, [string, number]>(`${select} ${ordered}`);
  const tied = db.query<Row, [string, string, string, number]>(`${select} AND f.${column}=? AND f.rule_id${before}? ORDER BY f.rule_id ${direction} LIMIT ?`);
  const further = db.query<Row, [string, string, number]>(`${select} AND f.${column}${before}? ${ordered}`);
  const rows = mergedRows<Row>(scopes, (scope, row, limit) => {
    const from = row ? [row.position, row.rule_id] as const : after;
    if (!from) return first.all(scope, limit);
    const same = tied.all(scope, from[0], from[1], limit);
    return same.length < limit ? [...same, ...further.all(scope, from[0], limit - same.length)] : same;
  }, (a, b) => { const order = keyOrder(a.position, b.position) || keyOrder(a.rule_id, b.rule_id); return descending ? order > 0 : order < 0; });
  const texts = db.query<{ rule: string | null; why: string | null }, [string]>(`SELECT json_extract(value_json, '$.rule') AS rule, json_extract(value_json, '$.why') AS why
    FROM state_rows WHERE collection='role_memory' AND row_key=? AND json_valid(value_json)`);
  const matches = (row: Row) => {
    if (query.only === "new" && row.created_at < since || query.only === "reworded" && !(row.created_at < since && row.worded_at >= since)
      || query.only === "marked" && !ruleMark(row)) return false;
    if (!words.length) return true;
    const held = texts.get(`r:${row.rule_id}`), text = folded(`${held?.rule ?? ""}\n${held?.why ?? ""}\n${row.rule_id}`);
    return words.every(word => text.includes(word));
  };
  const items: PanelLocatedRule[] = [];
  let bytes = 0, looked = 0, found = 0, full = false, complete = true, through: Row | undefined;
  for (const row of rows) {
    if (looked++ === RULE_LIST_ROWS) { complete = false; break; }
    full ||= items.length === LIST_LIMIT;
    // A search goes on after its page is full, to say how much more there is.
    if (full && !words.length) break;
    if (matches(row)) {
      found++;
      const rule = full ? null : context.rule(row.rule_id);
      if (rule) {
        bytes += Buffer.byteLength(JSON.stringify(rule)) + 1;
        full = bytes > context.pageBytes;
        if (full && !items.length) throw new Error("Role memory rule exceeds the panel page budget");
        if (!full) items.push(rule);
      }
    }
    if (!full) through = row;
  }
  return { items, next: through && (full || !complete) ? cursor.next([through.position, through.rule_id]) : null,
    ...(words.length ? { matches: found, complete } : {}) };
}
