import { afterAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { consumeRestartIntent, managerOutcomeUnknown, restartIntentFile, SERVICE_STOP, stopKeepsAgents, withdrawRestartIntent, writeRestartIntent } from "./restart-intent.mjs";

import { launchdOwned, serviceCommand, systemdTermination } from "./service-manager.mjs";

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

test("an intent decides a TERM before the service manager's job does", () => {
  const { file } = fixture();
  const verdict = (launchd: boolean, job: "restart" | "stop" | "unknown" | null) =>
    stopKeepsAgents(file, launcher, { launchd: () => launchd, systemd: () => job }).keep;
  writeRestartIntent(file, launcher, "configuration", 60_000);
  expect(verdict(false, "stop")).toBe(true);
  // launchd reports nothing: an unmarked TERM is its restart, a declared stop is a stop.
  expect(verdict(true, null)).toBe(true);
  writeRestartIntent(file, launcher, SERVICE_STOP, 60_000);
  expect(verdict(true, null)).toBe(false);
  expect(verdict(false, "restart")).toBe(true);
  expect(verdict(false, "unknown")).toBe(true);
  expect(verdict(false, "stop")).toBe(false);
  expect(verdict(false, null)).toBe(false);
});

test("launchd owns only the job it started itself", () => {
  const job = { platform: "darwin" as const, env: { XPC_SERVICE_NAME: "org.delegatus.server" }, ppid: 1 };
  expect(launchdOwned(job)).toBe(true);
  expect(launchdOwned({ ...job, ppid: 400 })).toBe(false);
  expect(launchdOwned({ ...job, env: { XPC_SERVICE_NAME: "application.terminal" } })).toBe(false);
  expect(launchdOwned({ ...job, platform: "linux" })).toBe(false);
});

test.if(process.platform === "linux")("the systemd job that concerns the launcher's own unit names the reason for TERM", () => {
  const { directory } = fixture();
  const bin = path.join(directory, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/sh
[ "$1" = --user ] || exit 1
case "$2" in
  list-jobs) cat '${directory}/jobs' ;;
  show) cat '${directory}/units' ;;
esac
`, { mode: 0o700 });
  const ask = (type: string | null, overrides: Record<string, string | undefined> = {}, ids = { pid: 700, ppid: 600 }) => {
    fs.writeFileSync(path.join(directory, "jobs"), `11 other.service stop running\n${type ? `12 fixture.service ${type} running\n` : ""}`);
    fs.writeFileSync(path.join(directory, "units"), `MainPID=5\nId=other.service\n\nMainPID=${type ? 700 : 0}\nId=fixture.service\n`);
    return systemdTermination({ env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, INVOCATION_ID: "a", MANAGERPID: "9", SYSTEMD_EXEC_PID: "700", ...overrides }, ...ids });
  };
  expect(ask("restart")).toBe("restart");
  expect(ask("stop")).toBe("stop");
  // A bootstrap forwards the signal of its unit to the launcher it started.
  expect(ask("restart", {}, { pid: 701, ppid: 700 })).toBe("restart");
  // Another unit's job, or none, says nothing about this launcher.
  expect(ask("restart", {}, { pid: 702, ppid: 650 })).toBeNull();
  expect(ask(null)).toBeNull();
  // A shell below a service inherits its variables: only the process systemd started may assume a restart.
  fs.rmSync(path.join(bin, "systemctl"));
  fs.writeFileSync(path.join(bin, "systemctl"), "#!/bin/sh\nexit 1\n", { mode: 0o700 });
  expect(ask("stop")).toBe("unknown");
  expect(ask("stop", { SYSTEMD_EXEC_PID: "9" })).toBeNull();
  expect(ask("stop", { INVOCATION_ID: undefined })).toBeNull();
});

test("a manager client that died, or whose reply was cut, leaves the outcome unknown; an exit code is an answer", async () => {
  const run = (script: string) => serviceCommand("/bin/sh", ["-c", script]).then(result => result.code, error => managerOutcomeUnknown(error));
  expect(await run("echo submitted; kill -TERM $$")).toBe(true);
  expect(await run("head -c 70000 /dev/zero")).toBe(true);
  expect(await run("exit 4")).toBe(4);
  expect(await serviceCommand("/nonexistent/manager", []).catch(managerOutcomeUnknown)).toBe(false);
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
