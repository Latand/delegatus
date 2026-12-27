import { Database, type SQLQueryBindings, type Statement } from "bun:sqlite";
import path from "node:path";

export interface RecordedStatement {
  database: string;
  sql: string;
  args: string;
  rows: number;
  /** Lines of the query plan that walk a table or an index from end to end. */
  scans: string[];
}

/**
 * Records every statement the process executes while `measure` runs, with the
 * rows each one returned and its query plan. Installed before the stores open,
 * so a statement a store prepared once and kept is recorded too.
 */
export function installStatementRecorder(): { measure<T>(work: () => Promise<T>): Promise<{ result: T; statements: RecordedStatement[] }>; restore(): void } {
  const prototype = Database.prototype as unknown as Record<"query" | "prepare", (sql: string) => Statement>;
  const original = { query: prototype.query, prepare: prototype.prepare };
  const wrapped = new WeakSet<object>();
  const plans = new Map<string, string[]>();
  let active: RecordedStatement[] | null = null;
  const plan = (db: Database, sql: string, statement: Statement): string[] => {
    const key = `${db.filename}\0${sql}`;
    const held = plans.get(key);
    if (held) return held;
    let scans: string[] = [];
    if (/^\s*(select|with|update|delete|insert)/i.test(sql)) {
      const explained = original.prepare.call(db, `EXPLAIN QUERY PLAN ${sql}`);
      const rows = explained.all(...Array<SQLQueryBindings>(statement.paramsCount).fill(null)) as { detail: string }[];
      scans = rows.map(row => row.detail).filter(detail => /^SCAN (?!json_each|CONSTANT|\d+ CONSTANT|\()/.test(detail));
      explained.finalize();
    }
    plans.set(key, scans);
    return scans;
  };
  const wrap = (db: Database, sql: string, statement: Statement): Statement => {
    if (wrapped.has(statement)) return statement;
    wrapped.add(statement);
    const own = statement as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ["all", "get", "values", "run"]) {
      const execute = own[method]!;
      own[method] = (...args: unknown[]) => {
        const answer = execute.apply(statement, args);
        active?.push({ database: path.basename(db.filename), sql, args: JSON.stringify(args),
          rows: Array.isArray(answer) ? answer.length : method === "get" && answer != null ? 1 : 0, scans: plan(db, sql, statement) });
        return answer;
      };
    }
    return statement;
  };
  for (const method of ["query", "prepare"] as const) {
    prototype[method] = function (this: Database, sql: string) { return wrap(this, sql, original[method].call(this, sql)); };
  }
  return {
    async measure(work) {
      const statements: RecordedStatement[] = [];
      active = statements;
      try { return { result: await work(), statements }; } finally { active = null; }
    },
    restore: () => Object.assign(prototype, original),
  };
}
