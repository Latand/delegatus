/**
 * `bun test --preload` this file to run any suite on the minimum SQLite
 * (minimumSqlite.fixture.ts): every `bun:sqlite` import, require and
 * `process.getBuiltinModule("bun:sqlite")` in the process gets the FFI module.
 * Children need their own --preload to use this library.
 */
import "bun:sqlite";
import { mock } from "bun:test";
import { minimumSqliteLibrary, minimumSqliteModule } from "./minimumSqlite.fixture";

const sqlite = minimumSqliteModule(minimumSqliteLibrary());
// Standalone Bun can lazily load the native module over the mock. Prime both
// the static import above and the CommonJS cache before replacing it.
// eslint-disable-next-line @typescript-eslint/no-require-imports -- the CommonJS cache must be primed
require("bun:sqlite");
mock.module("bun:sqlite", () => sqlite);
const builtin = process.getBuiltinModule.bind(process);
process.getBuiltinModule = ((id: string) => id === "bun:sqlite" ? sqlite : builtin(id)) as typeof process.getBuiltinModule;
