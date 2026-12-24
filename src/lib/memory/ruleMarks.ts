import type { Database } from "bun:sqlite";
import { IN_USE } from "./ruleFactsSchema";
import type { RuleMark } from "./roleTypes";

/* "Worth a check" is decided here and nowhere else, for the window and for the
   curator alike. Two things make a mark: the rule's wording may hold private
   data, or an agent reported that the rule misled it. The curator settles a
   mark; what came after its decision is a new one. Rules that left carry none. */

type MarkFacts = { hinted: number; worded_at: string; checked_at: string | null; misled: number; misled_at: string | null };

/** The columns `ruleMark` reads, over a `role_memory_rule_facts` row named `f`. */
export const markColumns = `f.hinted, f.worded_at, f.checked_at,
  (SELECT count(*) FROM role_memory_rule_usage u WHERE u.rule_id=f.rule_id AND u.misled=1 AND u.at > coalesce(f.covered_at, '')) AS misled,
  (SELECT max(u.at) FROM role_memory_rule_usage u WHERE u.rule_id=f.rule_id AND u.misled=1 AND u.at > coalesce(f.covered_at, '')) AS misled_at`;

export function ruleMark(facts: MarkFacts): RuleMark | null {
  const reasons: RuleMark["reasons"] = [];
  let at = "";
  /* The hint belongs to a wording, so a decision holds until the next wording. */
  if (facts.hinted && facts.worded_at > (facts.checked_at ?? "")) { reasons.push("private"); at = facts.worded_at; }
  if (facts.misled && facts.misled_at !== null) { reasons.push("misled"); if (facts.misled_at > at) at = facts.misled_at; }
  return reasons.length ? { reasons, at, ...(facts.misled ? { misled: facts.misled } : {}) } : null;
}

/** The marks these rules carry now. */
export function ruleMarks(db: Database, ids: readonly string[]): Map<string, RuleMark> {
  const rows = ids.length ? db.query<MarkFacts & { rule_id: string }, [string, number]>(`SELECT f.rule_id, ${markColumns}
    FROM json_each(?) wanted CROSS JOIN role_memory_rule_facts f WHERE f.rule_id=wanted.value AND f.gone=?`).all(JSON.stringify(ids), IN_USE) : [];
  return new Map(rows.flatMap(row => { const mark = ruleMark(row); return mark ? [[row.rule_id, mark] as const] : []; }));
}

/** Every marked rule in use under these stored scope keys. */
export function markedRules(db: Database, scopes: readonly string[]): { id: string; scope: string; mark: RuleMark }[] {
  if (!scopes.length) return [];
  return db.query<MarkFacts & { rule_id: string; scope: string }, [string, number]>(`SELECT f.rule_id, f.scope, ${markColumns}
    FROM role_memory_rule_facts f WHERE f.scope IN (SELECT value FROM json_each(?)) AND f.gone=?`).all(JSON.stringify(scopes), IN_USE)
    .flatMap(row => { const mark = ruleMark(row); return mark ? [{ id: row.rule_id, scope: row.scope, mark }] : []; });
}

const STREAM_ROWS = 16, STREAM_MOST = 256;
/** One ordered run over many levels, each read along its own index in growing
 * steps, so a page costs what it looks at and no more. `before` orders two rows. */
export function* mergedRows<T>(scopes: readonly string[], read: (scope: string, after: T | null, limit: number) => T[], before: (a: T, b: T) => boolean): Generator<T, void> {
  const streams = scopes.map(scope => ({ scope, rows: read(scope, null, STREAM_ROWS), index: 0, limit: STREAM_ROWS }));
  for (;;) {
    let first: (typeof streams)[number] | undefined;
    for (const stream of streams) if (stream.index < stream.rows.length && (!first || before(stream.rows[stream.index]!, first.rows[first.index]!))) first = stream;
    if (!first) return;
    const row = first.rows[first.index++]!;
    yield row;
    if (first.index === first.rows.length && first.rows.length === first.limit) {
      first.limit = Math.min(first.limit * 2, STREAM_MOST);
      first.rows = read(first.scope, row, first.limit); first.index = 0;
    }
  }
}
/** SQLite's order of two keys, which is that of their bytes. */
export const keyOrder = (a: string, b: string) => a === b ? 0 : /[\ud800-\udfff]/.test(a) || /[\ud800-\udfff]/.test(b) ? Buffer.compare(Buffer.from(a), Buffer.from(b)) : a < b ? -1 : 1;

/** The stored scope keys of a narrow table: one index step per key, however many rows a scope has. */
export function storedScopes(db: Database, table: "role_memory_rule_facts" | "role_memory_rule_changes"): string[] {
  return db.query<{ scope: string }, []>(`WITH RECURSIVE held(scope) AS (SELECT min(scope) FROM ${table}
    UNION ALL SELECT (SELECT min(next.scope) FROM ${table} next WHERE next.scope > held.scope) FROM held WHERE held.scope IS NOT NULL)
    SELECT scope FROM held WHERE scope IS NOT NULL`).all().map(row => row.scope);
}
