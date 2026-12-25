import type { Database } from "bun:sqlite";
import { openReport } from "./ruleFactsSchema";
import { MACHINE_SCOPE, scopeKind, scopeProject, scopeRole } from "./roleScopes";
import type { CheckSeen, RuleMark } from "./roleTypes";

/* "Worth a check" is decided in one place, for the window and for the curator
   alike: the triggers of ruleFactsSchema.ts keep it with each rule. Two things
   make a mark: the rule's wording may hold private data, or an agent reported
   that the rule misled it. The curator settles a mark; what came after its
   decision is a new one. Rules that left carry none. */

type MarkedRow = MarkFacts & { rule_id: string; scope: string; wording: string };
type MarkFacts = { private_at: string | null; misled: number; misled_at: string | null; marked: number };

/** The columns `ruleMark` reads, over a `role_memory_rule_facts` row named `f`. */
export const markColumns = "f.private_at, f.misled, f.misled_at, f.marked";

export function ruleMark({ marked, private_at, misled, misled_at }: MarkFacts): RuleMark | null {
  if (!marked) return null;
  return { reasons: [...(private_at ? ["private" as const] : []), ...(misled ? ["misled" as const] : [])],
    at: [private_at ?? "", misled ? misled_at ?? "" : ""].sort().at(-1)!, ...(misled ? { misled } : {}) };
}

/** A mark with exactly what a reader of it was shown. */
export type OpenMark = { id: string; scope: string; mark: RuleMark; seen: CheckSeen };
function openMarks(db: Database, rows: MarkedRow[]): OpenMark[] {
  const latest = db.query<{ row_key: string }, [string, string]>(`SELECT report.row_key FROM role_memory_rule_facts f CROSS JOIN role_memory_rule_usage report
    WHERE f.rule_id=? AND report.rule_id=f.rule_id AND report.misled=1 AND report.at=? AND ${openReport("f", "report")} ORDER BY report.row_key`);
  return rows.flatMap(row => {
    const mark = ruleMark(row);
    if (!mark) return [];
    const seen: CheckSeen = { wording: row.wording, ...(row.private_at ? { private: row.private_at } : {}),
      ...(row.misled ? { misled: row.misled, through: row.misled_at!, reports: latest.all(row.rule_id, row.misled_at!).map(report => report.row_key) } : {}) };
    return [{ id: row.rule_id, scope: row.scope, mark, seen }];
  });
}

/** The marks these rules carry now. */
export function ruleMarks(db: Database, ids: readonly string[]): Map<string, OpenMark> {
  const rows = ids.length ? db.query<MarkedRow, [string]>(`SELECT f.rule_id, f.scope, f.wording, ${markColumns}
    FROM json_each(?) wanted CROSS JOIN role_memory_rule_facts f WHERE f.rule_id=wanted.value AND f.marked=1`).all(JSON.stringify(ids)) : [];
  return new Map(openMarks(db, rows).map(row => [row.id, row]));
}

/** Every marked rule in use at these stored levels, each read along its own index range. */
export function markedRules(db: Database, scopes: readonly string[]): OpenMark[] {
  return openMarks(db, db.query<MarkedRow, [string]>(`SELECT f.rule_id, f.scope, f.wording, ${markColumns}
    FROM json_each(?) level CROSS JOIN role_memory_rule_facts f INDEXED BY role_memory_rule_facts_scope_marked WHERE f.scope=level.value AND f.marked=1`).all(JSON.stringify(scopes)));
}

/** The stored levels that a project's keys give one shown level. */
export function storedLevels(scope: string, keys: readonly string[]): string[] {
  if (!scopeProject(scope)) return [scope];
  const role = scopeRole(scope);
  return role === null ? keys.map(key => `project:${key}`) : keys.filter(key => key !== "*").map(key => `role:${key}:${role}`);
}
/** The family of a stored level, as the triggers name it. */
export const levelFamily = (scope: string) => scopeKind(scope) === "role" ? scope.slice(0, scope.lastIndexOf(":") + 1) : scope;
/** Every family a project reads: its own under each of its keys, and the two that all projects share. */
export const projectFamilies = (keys: readonly string[]) => [...keys.filter(key => key !== "*").map(key => `role:${key}:`), ...keys.map(key => `project:${key}`), "role:*:", MACHINE_SCOPE];

/** Rows of several ordered ranges as one ordered run. It counts every row it
 * asks the store for, those it reads ahead included, and ends with `cut` once
 * the next one would go past `most`: the caller goes on from the last row it
 * took. One row of every range is always read, so a read always moves on. */
export function mergedRows<T>(most: number, ranges: readonly ((after: T | null, limit: number) => T[])[], before: (a: T, b: T) => boolean) {
  let fetched = 0;
  const ask = (range: (after: T | null, limit: number) => T[], after: T | null, limit: number) => { const rows = range(after, limit); fetched += rows.length; return rows; };
  const first = Math.max(1, Math.min(16, Math.floor(most / (2 * Math.max(1, ranges.length)))));
  const streams = ranges.map(range => ({ range, rows: ask(range, null, first), index: 0, limit: first }));
  let last: (typeof streams)[number] | undefined, cut = false;
  return {
    get cut() { return cut; },
    get fetched() { return fetched; },
    next(): T | null {
      /* The range that gave the last row has to show its next one before any other row can follow. */
      if (last && last.index === last.rows.length && last.rows.length === last.limit) {
        const room = most - fetched;
        if (room <= 0) { cut = true; return null; }
        const after = last.rows.at(-1)!, limit = Math.min(last.limit * 2, 256, room);
        Object.assign(last, { rows: ask(last.range, after, limit), index: 0, limit });
      }
      last = undefined;
      for (const stream of streams) if (stream.index < stream.rows.length && (!last || before(stream.rows[stream.index]!, last.rows[last.index]!))) last = stream;
      return last ? last.rows[last.index++]! : null;
    },
  };
}
/** SQLite's order of two keys, which is that of their bytes. */
export const keyOrder = (a: string, b: string) => a === b ? 0 : /[\ud800-\udfff]/.test(a) || /[\ud800-\udfff]/.test(b) ? Buffer.compare(Buffer.from(a), Buffer.from(b)) : a < b ? -1 : 1;
