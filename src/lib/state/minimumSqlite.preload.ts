/**
 * `bun test --preload` this file to run any suite on the minimum SQLite
 * (minimumSqlite.fixture.ts): every `bun:sqlite` import, require and
 * `process.getBuiltinModule("bun:sqlite")` in the process gets the FFI module.
 * Children need their own --preload to use this library. So does a worker
 * thread: on Bun's own SQLite it puts two SQLite libraries in one process, and
 * POSIX locks never conflict within a process, so it reads straight past a lock
 * the main thread holds. SHARED_LOCK_WORKERS names the workers whose tests hold
 * such a lock; they get this file. Every other worker keeps Bun's SQLite: with
 * this file in all of them, the MCP HTTP suite sometimes left a process behind.
 */
import "bun:sqlite";
import { mock } from "bun:test";
import * as threads from "node:worker_threads";
import { minimumSqliteLibrary, minimumSqliteModule } from "./minimumSqlite.fixture";

const sqlite = minimumSqliteModule(minimumSqliteLibrary());
// Standalone Bun can lazily load the native module over the mock. Prime both
// the static import above and the CommonJS cache before replacing it.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the CommonJS cache must be primed
require("bun:sqlite");
mock.module("bun:sqlite", () => sqlite);
const builtin = process.getBuiltinModule.bind(process);
process.getBuiltinModule = ((id: string) => id === "bun:sqlite" ? sqlite : builtin(id)) as typeof process.getBuiltinModule;

const SHARED_LOCK_WORKERS = new Set(["claude-delivery"]);
const NativeWorker = threads.Worker;
class MinimumWorker extends NativeWorker {
  constructor(source: ConstructorParameters<typeof NativeWorker>[0], options: ConstructorParameters<typeof NativeWorker>[1] = {}) {
    // `preload` is Bun's own Worker option; the Node types do not list it.
    super(source, SHARED_LOCK_WORKERS.has(options.name ?? "")
      ? { ...options, preload: [import.meta.path] } as typeof options : options);
  }
}
const workerThreads = { ...threads, Worker: MinimumWorker, default: { ...threads, Worker: MinimumWorker } };
mock.module("node:worker_threads", () => workerThreads);
mock.module("worker_threads", () => workerThreads);
