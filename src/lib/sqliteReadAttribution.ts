import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import { emptyReadTotals, readAttribution, type ReadTotals } from "./readAttribution";
import path from "node:path";
import { classifySchemaStatementError } from "./state/schemaCompatibility";
import { trackSqliteMemory } from "./sqliteMemoryDiagnostics";

type Connection = { id: number; reader: string; counters: ReadTotals };
type Shared = { next: number; connections: WeakMap<object, () => Connection | undefined>; observed: WeakSet<object> };
const global = globalThis as typeof globalThis & { __delegatusSqliteReaders?: Shared };
const shared = global.__delegatusSqliteReaders ??= { next: 0, connections: new WeakMap(), observed: new WeakSet() };
// Only fixed collection names may enter diagnostics. SQL, bindings, filenames
// and decoded values are never retained by the recorder.
const collections = new Set(["pipelines", "pipelines_archive", "deliveryOperationOwners", "tasks", "flows", "workflows",
  "entries", "receipts", "conversations", "deliveries", "launches", "memberships", "attention", "board", "accounts"]);

// displayName is a hint only. For native calls use a method's intrinsic
// name (preserved by SWC) and bound callbacks with no extra script frame.
function sqliteInstrumentationFrame<Work extends (...args: never[]) => unknown>(work: Work): Work {
  return Object.assign(work, { displayName: "delegatusSqliteInstrumentation" });
}

/** On an observed statement's iterator: the next rows, read under one measurement. */
export const SQLITE_ROW_BATCH = Symbol("sqliteRowBatch");

/** The next rows of an iterator, at most `limit`. An observed iterator reads
 * them under one measurement. An optional bound can stop a batch after a row;
 * callers using it read again until the iterator returns an empty batch. */
export function nextSqliteRows<Row>(rows: Iterator<Row>, limit: number, stopAfter?: (row: Row) => boolean): Row[] {
  const batch = (rows as { [SQLITE_ROW_BATCH]?: (limit: number, stopAfter?: (row: Row) => boolean) => Row[] })[SQLITE_ROW_BATCH];
  if (batch) return batch(limit, stopAfter);
  const read: Row[] = [];
  while (read.length < limit) {
    const next = rows.next();
    if (next.done) break;
    read.push(next.value);
    if (stopAfter?.(next.value)) break;
  }
  return read;
}
sqliteInstrumentationFrame(nextSqliteRows);

export function bindSqliteReadIdentity(handle: object, current: () => object): void {
  shared.connections.set(handle, () => shared.connections.get(current())?.());
}

/** Decorate the real instance, keeping Bun native receivers, statement cache,
 * transaction helpers, and caller-owned connection lifetime intact. */
export function observeSqlite<T extends Database>(db: T, reader: string): T {
  if (shared.connections.has(db)) return db;
  const identity = { id: ++shared.next, reader, counters: emptyReadTotals() };
  shared.connections.set(db, () => identity);
  const closed = trackSqliteMemory(db);
  const { delegatusSqliteInstrumentation: measure } = {
    delegatusSqliteInstrumentation<R>(name: string, work: () => R) {
      return readAttribution.sync(name, work, identity.id, 0, true, identity.counters);
    },
  };
  const nativeCall = (method: "query" | "prepare" | "exec" | "run" | "serialize" | "close") => {
    const original = db[method], own = Object.hasOwn(db, method), prototype = Object.getPrototypeOf(db);
    // Keep instance adapters and late prototype guards in the call path.
    // Capturing a bound prototype function would bypass an installed guard.
    const { delegatusSqliteInstrumentation: call } = {
      delegatusSqliteInstrumentation(...args: unknown[]) {
        try { return Reflect.apply(own ? original : Reflect.get(prototype, method, db), db, args); }
        catch (error) { throw classifySchemaStatementError(error, args[0], path.basename(db.filename)); }
      },
    };
    return call;
  };
  const observeStatement = (statement: Statement, sql: string) => {
    if (shared.observed.has(statement)) return statement;
    shared.observed.add(statement);
    // A mixed IN list or a later bind slot cannot name one collection.
    const selector = /\bcollection\s*(?:=\s*\?(?:1)?(?!\d)|IN\s*\(\s*\?(?:1)?\s*\))/i.exec(sql);
    const boundCollection = !!selector && selector.index + selector[0].indexOf("?") === sql.indexOf("?");
    const literalCollections = [...collections].filter(name => sql.includes(`'${name}'`));
    const literalCollection = literalCollections.length === 1 ? literalCollections[0] : undefined;
    const name = (args: SQLQueryBindings[]) => {
      const bound = boundCollection && typeof args[0] === "string" && collections.has(args[0]) ? args[0] : literalCollection;
      return `${reader}${bound ? `.${bound}` : ""}`;
    };
    for (const method of ["all", "get", "run", "values"] as const) {
      const original = statement[method];
      const { delegatusSqliteInstrumentation: call } = {
        delegatusSqliteInstrumentation(...args: SQLQueryBindings[]) {
          return measure(`${name(args)}.${method}`, original.bind(statement, ...args));
        },
      };
      Object.defineProperty(statement, method, { configurable: true, writable: true, value: call });
    }
    const iterate = statement.iterate.bind(statement);
    Object.defineProperty(statement, "iterate", { configurable: true, writable: true, value: sqliteInstrumentationFrame((...args: SQLQueryBindings[]) => {
      const iterator = iterate(...args);
      const label = `${name(args)}.iterate`;
      return new Proxy(iterator, { get: sqliteInstrumentationFrame((target: typeof iterator, property: string | symbol) => {
        if (property === Symbol.iterator) return function (this: unknown) { return this; };
        // One measurement for a run of rows: a row measured alone costs more
        // in its measurement than in SQLite.
        if (property === SQLITE_ROW_BATCH) return (limit: number, stopAfter?: (row: unknown) => boolean) => measure(label, sqliteInstrumentationFrame(() => {
          const rows: unknown[] = [];
          while (rows.length < limit) {
            const next = target.next();
            if (next.done) break;
            rows.push(next.value);
            if (stopAfter?.(next.value)) break;
          }
          return rows;
        }));
        const value = Reflect.get(target, property, target);
        if (typeof value !== "function") return value;
        // The bound call has no script frame. Keep the intrinsic name of the
        // remaining wrapper even when the engine inlines it.
        const { delegatusSqliteInstrumentation: invoke } = {
          delegatusSqliteInstrumentation(...values: unknown[]) {
            return measure(label, value.bind(target, ...values));
          },
        };
        return invoke;
      }) });
    }) });
    return statement;
  };
  for (const method of ["query", "prepare"] as const) {
    const original = nativeCall(method);
    Object.defineProperty(db, method, { configurable: true, writable: true, value: sqliteInstrumentationFrame((sql: string, ...args: unknown[]) =>
      observeStatement(measure(`${reader}.prepare`, () => original(sql, ...args)) as Statement, sql)) });
  }
  for (const method of ["exec", "run", "serialize", "close"] as const) {
    const original = nativeCall(method);
    const invoke = method === "close" ? {
      delegatusSqliteInstrumentation(...args: unknown[]) {
        const result = original(...args);
        closed();
        return result;
      },
    }.delegatusSqliteInstrumentation : original;
    const { delegatusSqliteInstrumentation: call } = {
      delegatusSqliteInstrumentation(...args: unknown[]) {
        return measure(`${reader}.${method}`, invoke.bind(undefined, ...args));
      },
    };
    Object.defineProperty(db, method, { configurable: true, writable: true, value: call });
  }
  const dispose = db[Symbol.dispose];
  if (typeof dispose === "function") {
    Object.defineProperty(db, Symbol.dispose, { configurable: true, writable: true, value: sqliteInstrumentationFrame(() => {
      const result = Reflect.apply(dispose, db, []);
      closed();
      return result;
    }) });
  }
  return db;
}

export const { delegatusSqliteInstrumentation: parseSqliteJson } = {
  delegatusSqliteInstrumentation(value: string, db?: object, fallback = "sqlite") {
    const identity = db && shared.connections.get(db)?.();
    // The bound native call adds no JavaScript frame to a sampled stack.
    return readAttribution.sync(`${identity?.reader ?? fallback}.json`, JSON.parse.bind(JSON, value), identity?.id ?? 0, Buffer.byteLength(value), false, identity?.counters);
  },
};

export function sqliteReadCounters(db: object) {
  const identity = shared.connections.get(db)?.();
  return identity ? { connection: identity.id, reader: identity.reader, ...identity.counters } : null;
}
