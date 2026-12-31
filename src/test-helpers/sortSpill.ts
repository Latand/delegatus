import type { Database, SQLQueryBindings } from "bun:sqlite";
import fs from "node:fs";

/** Largest temporary write a statement may cause on a store of the live shape. */
export const SPILL_LIMIT_BYTES = 10_000_000;

/** Bytes this thread has passed to `write`. SQLite unlinks its sorter files as
 * it opens them, so the only trace a spill leaves is the counter it moved.
 * Null where the platform keeps no such counter. */
function threadWrites(): number | null {
  try { return Number(/^wchar: (\d+)$/m.exec(fs.readFileSync("/proc/thread-self/io", "utf8"))![1]); }
  catch { return null; }
}

/** Run a read and report what it wrote. Reads of a settled database write
 * nothing but temporary files. */
export function measureSpill<T>(read: () => T): { value: T; bytes: number | null } {
  const before = threadWrites();
  const value = read();
  const after = threadWrites();
  return { value, bytes: before === null || after === null ? null : after - before };
}

/** The steps of a plan that sort whole rows in a temporary B-tree. */
export function sortSteps(db: Database, sql: string, ...bindings: SQLQueryBindings[]): string[] {
  return db.query<{ detail: string }, SQLQueryBindings[]>(`EXPLAIN QUERY PLAN ${sql}`).all(...bindings)
    .map(row => row.detail).filter(detail => detail.startsWith("USE TEMP B-TREE FOR"));
}
