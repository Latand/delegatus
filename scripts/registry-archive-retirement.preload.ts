// Loaded exclusively by the disposable CLI test children.
import { Database } from "bun:sqlite";
import fs from "node:fs";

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

// SIGKILL on either side of the decision commit, as an interrupted command dies.
const kill = process.env.RETIREMENT_KILL;
if (kill === "after-marker") {
  const rename = fs.renameSync;
  fs.renameSync = (from,to) => {
    rename(from,to);
    if (String(to).endsWith("registry-archive-retirement.json")) process.kill(process.pid,"SIGKILL");
  };
} else if (kill === "after-commit") {
  console.log = () => process.kill(process.pid,"SIGKILL"); // The report is printed after the commit.
} else if (kill) throw new Error(`unknown kill point ${kill}`);
