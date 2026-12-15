// Loaded exclusively by the disposable CLI test children.
import { Database } from "bun:sqlite";

if (process.env.RETIREMENT_REQUIRE_MINIMUM === "1") {
  const probe = new Database(":memory:");
  try {
    const version = probe.query<{ v:string },[]>("SELECT sqlite_version() AS v").get()!.v;
    if (!version.startsWith("3.39.")) throw new Error(`expected SQLite 3.39 in CLI, got ${version}`);
  } finally { probe.close(); }
}
const frozen = Number(process.env.RETIREMENT_FIXTURE_TIME);
if (!Number.isSafeInteger(frozen)) throw new Error("missing fixture clock");
Date.now = () => frozen;
