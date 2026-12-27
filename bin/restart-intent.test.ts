import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { consumeRestartIntent, restartIntentFile, withdrawRestartIntent, writeRestartIntent } from "./restart-intent.mjs";

const NOW = Date.parse("2026-12-19T10:00:00.000Z");
const launcher = { pid: 4_242, startIdentity: "987654", bootEpoch: "linux:boot-a:pidns:pid:[1]" };

const roots: string[] = [];
afterAll(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const directory = fs.mkdtempSync(path.join(process.env.TMPDIR ?? os.tmpdir(), "restart-intent-"));
  roots.push(directory);
  return { directory, file: restartIntentFile(path.join(directory, "launcher-cccccccccccccccc.json")) };
}

test("the intent sits beside the launcher record of the same install", () => {
  expect(path.basename(restartIntentFile("/state/self-update/launcher-cccccccccccccccc.json"))).toBe("restart-intent-cccccccccccccccc.json");
  expect(path.basename(restartIntentFile("/state/self-update/launcher.json"))).toBe("restart-intent.json");
  expect(() => restartIntentFile("/state/self-update/request-c.json")).toThrow();
});

test("the launcher it names consumes it once, before it expires", () => {
  const { file } = fixture();
  const written = writeRestartIntent(file, { ...launcher, state: "healthy" }, "deploy-relocation", 60_000, NOW);
  expect(written.launcher).toEqual(launcher);
  expect(fs.statSync(file).mode & 0o777).toBe(0o600);
  expect(consumeRestartIntent(file, launcher, NOW + 59_999)).toMatchObject({ reason: "deploy-relocation", requestId: written.requestId });
  expect(fs.existsSync(file)).toBe(false);
  expect(consumeRestartIntent(file, launcher, NOW + 1)).toBeNull();
});

test("an intent for another launcher, a reused pid, another boot or past its expiry leaves the stop full", () => {
  const { file } = fixture();
  writeRestartIntent(file, launcher, "deploy-relocation", 60_000, NOW);
  for (const other of [
    { ...launcher, pid: 4_243 },
    { ...launcher, startIdentity: "987655" },
    { ...launcher, bootEpoch: "linux:boot-b:pidns:pid:[1]" },
    { pid: launcher.pid, startIdentity: launcher.startIdentity },
    { pid: launcher.pid, startIdentity: null },
  ]) expect(consumeRestartIntent(file, other, NOW)).toBeNull();
  expect(consumeRestartIntent(file, launcher, NOW + 60_000)).toBeNull();
  // Refusals leave the file to its issuer.
  expect(fs.existsSync(file)).toBe(true);
});

test("a malformed or foreign file is no intent", () => {
  const { file } = fixture();
  for (const body of ["not json", JSON.stringify({ kind: "other", launcher, expiresAt: new Date(NOW + 60_000).toISOString() })]) {
    fs.writeFileSync(file, body);
    expect(consumeRestartIntent(file, launcher, NOW)).toBeNull();
  }
});

test("a launcher without a verifiable identity cannot be declared restarting", () => {
  const { file } = fixture();
  expect(() => writeRestartIntent(file, { pid: 4_242, startIdentity: null }, "rollback-recovery", 60_000, NOW)).toThrow();
  expect(fs.existsSync(file)).toBe(false);
});

test("the issuer withdraws only its own request", () => {
  const { file } = fixture();
  const first = writeRestartIntent(file, launcher, "deploy-relocation", 60_000, NOW);
  const second = writeRestartIntent(file, launcher, "rollback-recovery", 60_000, NOW);
  withdrawRestartIntent(file, first.requestId);
  expect(fs.existsSync(file)).toBe(true);
  withdrawRestartIntent(file, second.requestId);
  expect(fs.existsSync(file)).toBe(false);
});

test.each(["timeout", "refused"])("rollback restart keeps the matching intent until a delayed TERM after %s", async outcome => {
  const { recoverPlannedService } = await import("./launcher-relaunch.mjs");
  const { currentBootEpoch, readStartIdentity } = await import("./self-update-supervisor.mjs");
  const { directory, file } = fixture();
  const owner = { pid: process.pid, startIdentity: readStartIdentity(process.pid), bootEpoch: currentBootEpoch() };
  const shared = { requestId: "rollback-fixture", target: "fixture-release", rollbackPointer: null };
  fs.writeFileSync(path.join(directory, "launcher-cccccccccccccccc.json"), JSON.stringify({ launcher: owner }));
  fs.writeFileSync(path.join(directory, "apply.json"), JSON.stringify({ ...shared, state: "switching", externalRestart: true,
    trigger: "operator", launcherPid: owner.pid, launcherIdentity: owner.startIdentity, releasePointer: path.join(directory, "release"),
    rollbackWebRevision: "prior", rollbackHostRevision: "prior" }));
  fs.writeFileSync(path.join(directory, "trial-cccccccccccccccc.json"), JSON.stringify({ ...shared, state: "rolled-back" }));
  const plan = { ...shared, requestFile: path.join(directory, "request-cccccccccccccccc.json"), unit: "fixture.service", root: directory };
  let queued = false;
  await expect(recoverPlannedService(plan, () => true, () => {
    queued = fs.existsSync(file);
    return outcome === "timeout" ? { status: null, error: Object.assign(new Error("timeout"), { code: "ETIMEDOUT" }) }
      : { status: 1 };
  })).rejects.toThrow();
  expect(queued).toBeTrue();
  if (outcome === "timeout") expect(consumeRestartIntent(file, owner)?.reason).toBe("rollback-recovery");
  expect(consumeRestartIntent(file, owner)).toBeNull();
});
