import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { makeHarness, testFile, type Harness, type StubSettings } from "./harness.fixture";

const linux = process.platform === "linux";
const E2E_TIMEOUT = 240_000;
let harness: Harness | undefined;
afterEach(() => { harness?.cleanup(); harness = undefined; });

function fixture(settings: StubSettings = {}, remoteExit = 17) {
  const h = harness = makeHarness();
  // Publication containers have no user manager. Give only the fake SSH
  // session a synchronous launcher for serve.ts setup and exec. No units
  // outlive the session, and the inner gate uses its portable owned runner.
  const bin = path.join(h.runnerHome, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "systemctl"), `#!/bin/bash
[[ $0 == "$HOME/bin/systemctl" ]] || exit 1
case "$2" in
  show-environment|stop) exit 0 ;;
  is-active) echo inactive; exit 3 ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, "systemd-run"), `#!/bin/bash
while [[ $# -gt 0 && $1 != -- ]]; do shift; done
[[ $1 == -- ]] || exit 1
shift
exec "$@"
`, { mode: 0o755 });
  h.settings({ ...settings, remotePath: [bin] });
  // Model a lane that chooses the test runtime before starting the recorder.
  const env = h.env({ NODE_ENV: "test", LLV_TEST_STARTUP_HOME: undefined,
    LLV_GATE_CHECK_ROOT: undefined, LLV_GATE_CHECK_ROOT_DIRECTORY_IDENTITY: undefined,
    LLV_GATE_CHECK_LAUNCH_ROOT: undefined });
  const file = testFile(h, "record.test.ts", `
import fs from "node:fs";
test("location", () => {
  fs.writeSync(1, "ran in " + process.cwd() + "\\n");
  fs.writeSync(2, "runner setting " + process.env.LLV_GATE_RUNNER + "\\n");
  if (fs.existsSync("../manifest.json")) process.exit(${remoteExit});
});`);
  function record(name: string, code: number, extra: Partial<NodeJS.ProcessEnv> = {}, started = true) {
    const log = path.join(env.TMPDIR!, name);
    const result = h.run(["--record", log, "bun", "test", file], { env: { ...env, ...extra } });
    expect(result.stdout, result.stderr).toContain("recording started");
    const output = fs.readFileSync(log, "utf8");
    const decisions = path.join(h.cache, "runner-decisions.log");
    expect(result.code, output + (fs.existsSync(decisions) ? fs.readFileSync(decisions, "utf8") : "no client decision")).toBe(code);
    expect(fs.existsSync(log + ".gate/running")).toBe(started);
    if (started) expect(fs.readFileSync(log + ".gate/running", "utf8")).toBe("running\n");
    const runId = result.stdout.match(/runId=([a-f0-9]{64})/)?.[1];
    expect(runId).toHaveLength(64);
    const receipt = log + ".gate/gate-terminal.json/record.json";
    const original = fs.readFileSync(receipt, "utf8");
    const evidence = JSON.parse(original);
    expect(evidence.runId).toBe(runId);
    expect(fs.readFileSync(log + ".gate/exit", "utf8")).toBe(`${code}\n`);
    // A new process resumes the original ticket after the recorder has exited.
    const resumed = h.run(["--wait", log], { env });
    expect(resumed.code, resumed.stderr).toBe(code);
    expect(resumed.stdout).toContain(`finished exit=${code}`);
    expect(fs.readFileSync(receipt, "utf8")).toBe(original);
    return { output, tail: resumed.stdout, evidence };
  }
  return { h, record };
}

test.if(linux)("a recorded test streams both channels and a fresh waiter reads its remote exit", () => {
  const { h, record } = fixture();
  const { output, tail, evidence } = record("remote.log", 17);
  expect(evidence).toMatchObject({ command: { exit: 17 }, runnerExit: 17, cleanup: "confirmed" });
  expect(output).toContain("gate-runner: running on the gate runner");
  expect(output).toContain("runner setting off");
  expect(tail).toContain(`ran in ${h.runnerHome}/runs/`);
  expect(h.calls().filter(call => call.command.includes("serve.ts run"))).toHaveLength(1);
  expect(fs.readdirSync(path.join(h.runnerHome, "runs"))).toEqual([]);
}, E2E_TIMEOUT);

test.if(linux)("fixtures and explicit opt-outs stay local, and an unreachable runner falls back once", () => {
  const { h, record } = fixture({ failProbe: true });
  record("fixture.log", 0, { LLV_TEST_STARTUP_HOME: h.env().HOME });
  record("off.log", 0, { LLV_GATE_RUNNER: "off" });
  expect(h.calls()).toEqual([]);
  const { output } = record("fallback.log", 0);
  expect(output).toContain("gate-runner: running here: the runner is unavailable");
  expect(output).toContain("runner setting off");
  expect(output.match(/ran in /g)).toHaveLength(1);
  expect(output).toContain(`ran in ${h.fixture}`);
  expect(h.calls()).toHaveLength(1);
}, E2E_TIMEOUT);

test.if(linux)("losing a started recording's connection persists exit 75 without replay", () => {
  const { h, record } = fixture({ killOn: "ran in " });
  const { output, tail, evidence } = record("lost.log", 75);
  expect(evidence).toMatchObject({ command: { exit: null }, runnerExit: 75 });
  expect(output).toContain("gate-runner: running on the gate runner");
  expect(tail).toContain("gate-runner: no verdict:");
  expect(output).not.toContain("running here:");
  expect(output).not.toContain(`ran in ${h.fixture}`);
  expect(h.calls().filter(call => call.command.includes("serve.ts run"))).toHaveLength(1);
}, E2E_TIMEOUT);

test.if(linux)("a successful remote recording retains a confirmed command exit", () => {
  const { record } = fixture({}, 0);
  const { output, evidence } = record("success.log", 0);
  expect(output).toContain("gate-runner: running on the gate runner");
  expect(evidence).toMatchObject({ command: { exit: 0 }, runnerExit: 0, cleanup: "confirmed" });
}, E2E_TIMEOUT);

test.if(linux)("remoteOnly refuses a recorded test without starting it locally", () => {
  const { h, record } = fixture({ failProbe: true });
  fs.writeFileSync(h.env().LLV_GATE_RUNNER_CONFIG!, JSON.stringify({ ssh: "stub-runner", remoteOnly: true }));
  const { output, evidence } = record("refused.log", 75, {}, false);
  expect(output).toContain("remoteOnly keeps it off this machine");
  expect(output).not.toContain("ran in ");
  expect(h.calls()).toHaveLength(1);
  expect(evidence).toMatchObject({ command: { exit: null }, runnerExit: 75 });
}, E2E_TIMEOUT);
