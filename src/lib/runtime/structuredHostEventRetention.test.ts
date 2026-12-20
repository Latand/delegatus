import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test } from "bun:test";
import { retainStructuredHostEvents, runStructuredHostEventRetention } from "./structuredHostEventRetention";

const DAY = 86_400_000;
const NOW = Date.parse("2030-01-31T00:00:00Z");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

function journals(files: Record<string, { ageDays: number; bytes: number }>) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-event-journals-"));
  roots.push(directory);
  for (const [name, { ageDays, bytes }] of Object.entries(files)) {
    const file = path.join(directory, name);
    fs.writeFileSync(file, "x".repeat(bytes));
    const at = new Date(NOW - ageDays * DAY);
    fs.utimesSync(file, at, at);
  }
  return directory;
}
const left = (directory: string) => fs.readdirSync(directory).sort();
const options = { now: NOW, held: () => false, budgetBytes: 1000 };

test("a journal unwritten for thirty days is removed and a younger one under budget stays", () => {
  const directory = journals({ "old.jsonl": { ageDays: 31, bytes: 10 }, "recent.jsonl": { ageDays: 29, bytes: 10 }, "timing.sqlite": { ageDays: 90, bytes: 10 } });
  fs.symlinkSync(path.join(directory, "recent.jsonl"), path.join(directory, "alias.jsonl"));
  const report = retainStructuredHostEvents(directory, { ...options, mode: "on" });
  expect(report).toEqual({ files: 2, bytes: 20, removed: 1, removedBytes: 10, wouldRemove: 0, held: 0, errors: 0 });
  expect(left(directory)).toEqual(["alias.jsonl", "recent.jsonl", "timing.sqlite"]);
});

test("over budget, the oldest journals go first and one written within seven days is never evicted", () => {
  const directory = journals({
    "a.jsonl": { ageDays: 20, bytes: 400 }, "b.jsonl": { ageDays: 10, bytes: 400 },
    "c.jsonl": { ageDays: 8, bytes: 400 }, "d.jsonl": { ageDays: 6, bytes: 900 }, "e.jsonl": { ageDays: 1, bytes: 900 },
  });
  const report = retainStructuredHostEvents(directory, { ...options, mode: "on" });
  // 3000 bytes against a 1000-byte budget: every unprotected journal goes, the
  // protected two stay even though they alone exceed the budget.
  expect(report).toMatchObject({ removed: 3, removedBytes: 1200, errors: 0 });
  expect(left(directory)).toEqual(["d.jsonl", "e.jsonl"]);
});

test("eviction stops once the directory is within budget", () => {
  const directory = journals({ "a.jsonl": { ageDays: 20, bytes: 600 }, "b.jsonl": { ageDays: 10, bytes: 600 }, "c.jsonl": { ageDays: 8, bytes: 300 } });
  expect(retainStructuredHostEvents(directory, { ...options, mode: "on" })).toMatchObject({ removed: 1, removedBytes: 600 });
  expect(left(directory)).toEqual(["b.jsonl", "c.jsonl"]);
});

test("a held journal is kept and counted, and dry-run removes nothing", () => {
  const directory = journals({ "open.jsonl": { ageDays: 40, bytes: 10 }, "closed.jsonl": { ageDays: 40, bytes: 10 } });
  const open = path.join(directory, "open.jsonl");
  expect(retainStructuredHostEvents(directory, { ...options, mode: "dry-run", held: file => file === open }))
    .toMatchObject({ removed: 0, wouldRemove: 1, held: 1 });
  expect(left(directory)).toEqual(["closed.jsonl", "open.jsonl"]);
  expect(retainStructuredHostEvents(directory, { ...options, mode: "on", held: file => file === open }))
    .toMatchObject({ removed: 1, held: 1 });
  expect(left(directory)).toEqual(["open.jsonl"]);
});

test("a journal appended after the listing is kept", () => {
  const directory = journals({ "busy.jsonl": { ageDays: 40, bytes: 10 } });
  const file = path.join(directory, "busy.jsonl");
  const report = retainStructuredHostEvents(directory, { ...options, mode: "on", held: () => {
    fs.appendFileSync(file, "\n{}");
    return false;
  } });
  expect(report).toMatchObject({ removed: 0, errors: 0 });
  expect(left(directory)).toEqual(["busy.jsonl"]);
});

test("a missing directory reports nothing and a passed deadline removes nothing", () => {
  expect(retainStructuredHostEvents(path.join(os.tmpdir(), "llv-event-journals-absent-" + process.pid), { ...options, mode: "on" }))
    .toEqual({ files: 0, bytes: 0, removed: 0, removedBytes: 0, wouldRemove: 0, held: 0, errors: 0 });
  const directory = journals({ "old.jsonl": { ageDays: 40, bytes: 10 } });
  expect(retainStructuredHostEvents(directory, { ...options, mode: "on", deadline: 0 })).toMatchObject({ files: 1, removed: 0 });
  expect(left(directory)).toEqual(["old.jsonl"]);
});

test("the maintenance entry holds a journal a process has open, and every journal when the scan is incomplete", () => {
  const directory = journals({ "open.jsonl": { ageDays: 400, bytes: 10 }, "closed.jsonl": { ageDays: 400, bytes: 10 } });
  const open = path.join(directory, "open.jsonl");
  const scanned: string[][] = [];
  const unverified = runStructuredHostEventRetention(directory, "on", Number.MAX_SAFE_INTEGER, directories => {
    scanned.push(directories);
    return { ownNamespace: null, processes: [], unverified: true };
  }, NOW);
  expect(unverified).toMatchObject({ removed: 0, held: 2 });
  expect(scanned).toEqual([[directory]]);
  const report = runStructuredHostEventRetention(directory, "on", Number.MAX_SAFE_INTEGER, () =>
    ({ ownNamespace: null, processes: [{ pid: 7, namespace: null, stamped: false, paths: [open] }] }), NOW);
  expect(report).toMatchObject({ removed: 1, held: 1 });
  expect(left(directory)).toEqual(["open.jsonl"]);
});
