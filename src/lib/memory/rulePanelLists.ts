import type { Database } from "bun:sqlite";
import { effectiveCurationSetting, readSeatTickSettings } from "@/lib/monitor/seatTickSettings";
import { IN_USE, latestReport, REMOVED } from "./ruleFactsSchema";
import { keyOrder, levelFamily, markColumns, mergedRows, ruleMark, storedLevels } from "./ruleMarks";
import type { PanelCursor, PanelLocatedRule, PanelPage, PanelPass } from "./rolePanel";
import type { RoleMemoryRule, RuleMark, RuleRevision } from "./roleTypes";
import { ruleSays, searchWords } from "./ruleSearch";

/* The learned rules window's reads over a whole project: its numbers, its
   rules by date, and search. They count, filter and order on the narrow rule
   facts (ruleFactsSchema.ts) and decode only the rules a page returns. */

/** What the page readers need from the panel's own read. */
export interface PanelContext {
  db: Database;
  /** The canonical project key, then its aliases. */
  family: string[];
  /** The ranges of the narrow rows that this project reads (ruleMarks.ts). */
  families: string[];
  now: number;
  pageBytes: number;
  /** A stored scope key as this project shows it, or null when it belongs elsewhere. */
  scope: (raw: string) => string | null;
  rule: (id: string) => PanelLocatedRule | null;
  /** A curator run by its stored key. */
  pass: (key: string) => PanelPass | null;
}

const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const LIST_LIMIT = 32;
/** Rules one read takes from the store before it hands back a continuation. */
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
  since: string; removed: number; removedInAll: number;
} & LevelNumbers;
export type LevelNumbers = { added: number; reworded: number; marked: number };
export type PanelNextRun = { nextAt: string | null; running: boolean };
export type PanelRuleFacts = {
  /** How often agents said that they used the rule, or that it misled them, and when last. */
  applied?: { count: number; at: string }; misled?: { count: number; at: string };
  mark?: RuleMark;
  /** For a rule that left: when, and who took it out. `server` is room running out or a joined project. */
  removed?: { at: string; by: "operator" | "curator" | "server" };
  /** When its present wording replaced another, and who wrote it where that is
      known. A rule that was moved or put back keeps the date of its words. */
  worded?: { at: string; by?: "agent" | "operator" | "curator"; roleId?: string | null };
};

/** Who gave a rule the words it had from `at` on. A later move or a new rank
 * signs the rule too, so only a signature of that very time says it; the
 * history that names the wording displaced then says it where none is left. */
export function wordingAuthor(db: Database) {
  const told = db.query<{ by: RuleRevision["by"] }, [string]>("SELECT by FROM role_memory_rule_changes WHERE version=? LIMIT 1");
  return (rule: Pick<RoleMemoryRule, "revisedBy" | "wordingRevision">, at: string, displaced: string): NonNullable<PanelRuleFacts["worded"]> => {
    const signed = [rule.wordingRevision, rule.revisedBy].find(revision => revision?.at === at), by = signed?.by ?? told.get(displaced)?.by;
    return { at, ...(by ? { by } : {}), ...(signed?.source ? { roleId: signed.source.roleId } : {}) };
  };
}

/** The facts one drawn rule carries beside its row. */
export function ruleFactsReader(db: Database) {
  /* The writer counts the reports: a shared rule can have one from every stage there ever was. */
  const usage = db.query<{ applied: number; misled: number; applied_at: string; misled_at: string }, [string]>(
    `SELECT applied, misled, ${latestReport("uses.rule_id", 0)} AS applied_at, ${latestReport("uses.rule_id", 1)} AS misled_at FROM role_memory_rule_uses uses WHERE uses.rule_id=?`);
  const author = wordingAuthor(db);
  const facts = db.query<Parameters<typeof ruleMark>[0] & { gone: number; left_at: string; created_at: string; worded_at: string; wording: string }, [string]>(
    `SELECT f.gone, f.left_at, f.created_at, f.worded_at, f.wording, ${markColumns} FROM role_memory_rule_facts f WHERE f.rule_id=?`);
  return (rule: Pick<RoleMemoryRule, "id" | "reason" | "curatedAt" | "revisedBy" | "wordingRevision">): PanelRuleFacts => {
    const held = facts.get(rule.id), mark = held ? ruleMark(held) : null, result: PanelRuleFacts = {};
    const uses = usage.get(rule.id);
    if (uses?.applied) result.applied = { count: uses.applied, at: uses.applied_at };
    if (uses?.misled) result.misled = { count: uses.misled, at: uses.misled_at };
    if (mark) result.mark = mark;
    if (held && held.worded_at > held.created_at) {
      result.worded = author(rule, held.worded_at, held.wording);
    }
    if (held?.gone === REMOVED) {
      const by = rule.reason === "deleted" || rule.reason === "undone" ? "operator" : rule.curatedAt === held.left_at ? "curator" : "server";
      result.removed = { at: held.left_at, by };
    }
    return result;
  };
}

const weekStart = (now: number) => new Date(now - WEEK_MS).toISOString();
/** The most rules one number counts. No week of a project comes near it; past it the number stands still. */
const COUNT_MOST = 10_000;
type Range = "scope" | "family";

/** Numbers over ranges of the narrow rows, each a few steps along an index and
 * no longer than what it counts. */
function counter(db: Database, range: Range) {
  const name = `role_memory_rule_facts_${range}`;
  const most = (from: string) => db.query<{ count: number }, string[]>(`SELECT count(*) AS count FROM (SELECT 1 FROM role_memory_rule_facts INDEXED BY ${from} LIMIT ${COUNT_MOST})`);
  const added = most(`${name} WHERE ${range}=? AND gone=${IN_USE} AND created_at>=?`);
  const reworded = most(`${name}_worded WHERE ${range}=? AND gone=${IN_USE} AND worded_at>=? AND created_at<?`);
  const marked = most(`${name}_marked WHERE ${range}=? AND marked=1`);
  const removed = most(`${name}_left WHERE ${range}=? AND gone=${REMOVED} AND left_at>=?`);
  const sum = (count: (key: string) => number) => (keys: readonly string[]) => keys.reduce((total, key) => total + count(key), 0);
  return (since: string) => {
    const of = { added: sum(key => added.get(key, since)!.count), reworded: sum(key => reworded.get(key, since, since)!.count), marked: sum(key => marked.get(key)!.count) };
    return { week: (keys: readonly string[]): LevelNumbers => ({ added: of.added(keys), reworded: of.reworded(keys), marked: of.marked(keys) }),
      removed: sum(key => removed.get(key, since)!.count) };
  };
}

/** What the header of one level says beside its scope row. */
export function levelNumbersReader({ db, now }: PanelContext) {
  const count = counter(db, "scope")(weekStart(now));
  const left = db.query<{ count: number }, [string, string]>(`SELECT coalesce(sum(count), 0) AS count FROM role_memory_rule_counts WHERE family=? AND scope=? AND gone>${IN_USE}`);
  const used = db.query<{ used: number }, [string]>("SELECT used FROM role_memory_rule_signals WHERE scope=?");
  return (levels: readonly string[]) => ({
    /** A repeat merged on arrival left as well. */
    leftCount: levels.reduce((sum, scope) => sum + left.get(levelFamily(scope), scope)!.count, 0),
    used: levels.reduce((sum, scope) => sum + (used.get(scope)?.used ?? 0), 0),
    week: count.week(levels),
  });
}

/** The project's numbers and how many of its rules are in use. */
export function panelNumbers({ db, now, families }: PanelContext): { active: number; numbers: PanelNumbers } {
  const since = weekStart(now), count = counter(db, "family")(since);
  const total = db.query<{ count: number }, [string, number]>("SELECT count FROM role_memory_rule_counts WHERE family=? AND scope='' AND gone=?");
  const all = (gone: number) => families.reduce((sum, range) => sum + (total.get(range, gone)?.count ?? 0), 0);
  return { active: all(IN_USE), numbers: { since, ...count.week(families), removed: count.removed(families), removedInAll: all(REMOVED) } };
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

export function ruleListPage(context: PanelContext, query: RuleListQuery, cursor: PanelCursor): PanelRuleList {
  const { db } = context, since = weekStart(context.now);
  const words = searchWords(query.search ?? "");
  /* One level is read along its own range and the whole project along its families. Marked rules have a range of their own. */
  const range: Range = query.scope ? "scope" : "family", keys = query.scope ? storedLevels(query.scope, context.family) : context.families;
  const marked = query.only === "marked", column = query.order === "left" ? "left_at" : "created_at", descending = query.order !== "oldest";
  const [before, direction] = descending ? ["<", "DESC"] : [">", "ASC"];
  const start = cursor.pair();
  type Row = Parameters<typeof ruleMark>[0] & { rule_id: string; position: string; created_at: string; worded_at: string };
  const select = `SELECT f.rule_id, f.${column} AS position, f.created_at, f.worded_at, ${markColumns} FROM role_memory_rule_facts f
    INDEXED BY role_memory_rule_facts_${range}${marked ? "_marked" : column === "left_at" ? "_left" : ""}
    WHERE f.${range}=? AND ${marked ? "f.marked=1" : `f.gone=${query.list === "active" ? IN_USE : REMOVED}`}${query.only === "new" ? " AND f.created_at>=?" : ""}`;
  const bound = (key: string) => query.only === "new" ? [key, since] : [key];
  const ordered = `ORDER BY f.${column} ${direction}, f.rule_id ${direction} LIMIT ?`;
  const first = db.query<Row, (string | number)[]>(`${select} ${ordered}`);
  const tied = db.query<Row, (string | number)[]>(`${select} AND f.${column}=? AND f.rule_id${before}? ORDER BY f.rule_id ${direction} LIMIT ?`);
  const further = db.query<Row, (string | number)[]>(`${select} AND f.${column}${before}? ${ordered}`);
  const rows = mergedRows<Row>(RULE_LIST_ROWS, keys.map(key => (row: Row | null, limit: number) => {
    const from = row ? [row.position, row.rule_id] as const : start;
    if (!from) return first.all(...bound(key), limit);
    const same = tied.all(...bound(key), from[0], from[1], limit);
    return same.length < limit ? [...same, ...further.all(...bound(key), from[0], limit - same.length)] : same;
  }), (a, b) => { const order = keyOrder(a.position, b.position) || keyOrder(a.rule_id, b.rule_id); return descending ? order > 0 : order < 0; });
  const texts = db.query<{ rule: string | null; why: string | null }, [string]>(`SELECT json_extract(value_json, '$.rule') AS rule, json_extract(value_json, '$.why') AS why
    FROM state_rows WHERE collection='role_memory' AND row_key=? AND json_valid(value_json)`);
  const matches = (row: Row) => {
    if (query.only === "reworded" && !(row.created_at < since && row.worded_at >= since)) return false;
    return !words.length || ruleSays({ ...texts.get(`r:${row.rule_id}`), id: row.rule_id }, words);
  };
  const items: PanelLocatedRule[] = [];
  let bytes = 0, found = 0, full = false, through: Row | undefined;
  for (let row; (row = rows.next());) {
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
  return { items, next: full || rows.cut ? cursor.next(through ? [through.position, through.rule_id] : start!) : null,
    ...(words.length ? { matches: found, complete: !rows.cut } : {}) };
}
