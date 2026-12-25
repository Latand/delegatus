import { afterAll, afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { canonicalProject, persistProjectAliases } from "@/lib/projects/aliases";
import { coalescedStateStamp, STATE_STAMP_REUSE_MS } from "./stateStamp";

const root = fs.mkdtempSync(path.join(os.tmpdir(), "state-stamp-"));
const previousState = process.env.LLV_STATE_DIR;
process.env.LLV_STATE_DIR = root;
afterAll(() => {
  if (previousState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = previousState;
  fs.rmSync(root, { recursive: true, force: true });
});
let clock = 0;
let frozen: ReturnType<typeof spyOn<Performance, "now">>;
beforeEach(() => { frozen = spyOn(performance, "now").mockImplementation(() => clock); });
afterEach(() => { frozen.mockRestore(); });
const alias = (source: string, target: string) => persistProjectAliases([{ source, target, displayName: "Project" }]);

test("a synchronous pass over many rows looks at the database files once", async () => {
  alias("dir-first", "repo-one");
  canonicalProject("dir-first"); // Opens the shared read connection.
  await Promise.resolve();
  const stats = spyOn(fs, "statSync");
  try {
    for (let row = 0; row < 200; row++) expect(canonicalProject("dir-first")).toBe("repo-one");
    expect(stats.mock.calls.length).toBe(2);
  } finally { stats.mockRestore(); }
});

test("this process sees its own commit within the same pass", () => {
  expect(canonicalProject("dir-second")).toBe("dir-second");
  expect(alias("dir-second", "repo-two")).toBe(true);
  expect(canonicalProject("dir-second")).toBe("repo-two");
});

test("another connection's commit is seen as soon as the running code yields", async () => {
  const database = path.join(root, "state.sqlite");
  const before = coalescedStateStamp(database);
  const other = new Database(database);
  try {
    other.exec("CREATE TABLE elsewhere(value TEXT); INSERT INTO elsewhere VALUES('row')");
    expect(coalescedStateStamp(database)).toBe(before);
    await Promise.resolve();
    expect(coalescedStateStamp(database)!.stamp).not.toBe(before!.stamp);
  } finally { other.close(); }
});

test("a synchronous pass that waits for other work looks again after the reuse window", () => {
  const database = path.join(root, "state.sqlite");
  const before = coalescedStateStamp(database)!;
  const other = new Database(database);
  try { other.exec("CREATE TABLE blocked(value TEXT)"); } finally { other.close(); }
  clock += STATE_STAMP_REUSE_MS - 1;
  expect(coalescedStateStamp(database)).toBe(before);
  clock += 1;
  expect(coalescedStateStamp(database)!.stamp).not.toBe(before.stamp);
});

test("a missing database is never remembered as missing", () => {
  const database = path.join(root, "later.sqlite");
  expect(coalescedStateStamp(database)).toBeNull();
  fs.writeFileSync(database, "");
  expect(coalescedStateStamp(database)).not.toBeNull();
});
