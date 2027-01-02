import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { installationKey, soloBrowserSession, verifySoloBrowserSession } from "./operatorSession";

let root: string;
const saved = process.env.LLV_STATE_DIR;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "installation-key-")); process.env.LLV_STATE_DIR = root; });
afterEach(() => { if (saved === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = saved; fs.rmSync(root, { recursive: true, force: true }); });

test("a derived key is the installation's: the same for its label every time, another for another label, and never the key on disk", () => {
  const key = installationKey("one"), onDisk = fs.readFileSync(path.join(root, "operator-session-key"));
  expect(key).toHaveLength(32);
  expect(installationKey("one")).toEqual(key);
  expect(installationKey("two")).not.toEqual(key);
  expect(onDisk.equals(key)).toBe(false);
  expect(fs.statSync(path.join(root, "operator-session-key")).mode & 0o777).toBe(0o600);
  // A browser session signed with the same file is unaffected.
  expect(verifySoloBrowserSession(soloBrowserSession())).toBe(true);
  expect(fs.readFileSync(path.join(root, "operator-session-key"))).toEqual(onDisk);
  fs.rmSync(path.join(root, "operator-session-key"));
  expect(installationKey("one")).not.toEqual(key);
});
