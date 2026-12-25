import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import type { PhoneOpenReport } from "./phoneOpen";
import { createPhoneOpenLog, PHONE_OPENS_KEPT } from "./phoneOpenLog";

let dir = "";
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "phone-open-log-")); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

const file = () => path.join(dir, "state", "phone-opens.jsonl");
const report = (ms: number): PhoneOpenReport => ({ schemaVersion: 1, saved: false, ms, hidden: false });
const kept = () => fs.readFileSync(file(), "utf8").trim().split("\n").map((line) => (JSON.parse(line) as { ms: number }).ms);

test("the file keeps the newest rows only, and a restarted process keeps the same bound", async () => {
  fs.mkdirSync(path.dirname(file()), { recursive: true });
  fs.writeFileSync(file(), Array.from({ length: PHONE_OPENS_KEPT }, (_, ms) => `${JSON.stringify({ at: 1, owner: true, saved: true, ms, hidden: false })}\n`).join(""));
  // Another process: a script of its own, with nothing kept in memory.
  const child = Bun.spawnSync([process.execPath, "-e", `
    const { createPhoneOpenLog } = await import(${JSON.stringify(path.join(import.meta.dir, "phoneOpenLog.ts"))});
    await createPhoneOpenLog(() => ${JSON.stringify(file())}).record(${JSON.stringify(report(1_001))}, true);`]);
  expect(child.exitCode).toBe(0);
  await createPhoneOpenLog(file).record(report(1_002), true);
  const rows = kept();
  expect(rows).toHaveLength(PHONE_OPENS_KEPT);
  expect(rows[0]).toBe(2);
  expect(rows.slice(-2)).toEqual([1_001, 1_002]);
  expect(fs.statSync(file()).size).toBeLessThan(64 * 1024);
});

test("opens reported together are all kept, in order", async () => {
  const log = createPhoneOpenLog(file);
  await Promise.all([1, 2, 3, 4].map((ms) => log.record(report(ms), true)));
  expect(kept()).toEqual([1, 2, 3, 4]);
});

test("a burst loses no open: all 31 are kept, and of 501 exactly the newest 500, in a few writes", async () => {
  for (const opens of [31, PHONE_OPENS_KEPT + 1]) {
    fs.rmSync(path.dirname(file()), { recursive: true, force: true });
    let reads = 0;
    // One moment for all of them: nothing here waits for a minute to pass.
    const log = createPhoneOpenLog(() => { reads += 1; return file(); }, () => 1_900_000_000_000);
    await Promise.all(Array.from({ length: opens }, (_, ms) => log.record(report(ms), ms % 2 === 0)));
    expect(kept()).toEqual(Array.from({ length: opens }, (_, ms) => ms).slice(-PHONE_OPENS_KEPT));
    expect(reads).toBeLessThanOrEqual(2);
  }
});

test("opens reported while the file is being written follow it, and each is told when it is there", async () => {
  const log = createPhoneOpenLog(file);
  const first = log.record(report(1), true).then(() => kept());
  await Promise.resolve();
  await Promise.resolve();
  const later = [2, 3].map((ms) => log.record(report(ms), false).then(() => kept()));
  expect((await first)[0]).toBe(1);
  expect(await Promise.all(later)).toEqual([[1, 2, 3], [1, 2, 3]]);
});

test("a row that cannot be written fails alone", async () => {
  fs.mkdirSync(file(), { recursive: true });
  const log = createPhoneOpenLog(file);
  await expect(log.record(report(1), true)).rejects.toThrow();
  fs.rmdirSync(file());
  await log.record(report(2), true);
  expect(kept()).toEqual([2]);
});
