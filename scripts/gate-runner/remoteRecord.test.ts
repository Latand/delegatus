import { afterEach, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { publicationOwnerEnvironment } from "../privacy-publication-owner";
import { git, makeHarness, testFile, type Harness, type StubSettings } from "./harness.fixture";

const linux = process.platform === "linux";
const E2E_TIMEOUT = 240_000;
let harness: Harness | undefined;
afterEach(() => { harness?.cleanup(); harness = undefined; });

function fixture(settings: StubSettings = {}) {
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
  if (fs.existsSync("../manifest.json")) process.exit(17);
});`);
  function record(name: string, code: number, extra: Partial<NodeJS.ProcessEnv> = {}) {
    const log = path.join(env.TMPDIR!, name);
    const result = h.run(["--record", log, "bun", "test", file], { env: { ...env, ...extra } });
    expect(result.stdout, result.stderr).toContain("recording started");
    const output = fs.readFileSync(log, "utf8");
    expect(result.code, output).toBe(code);
    expect(fs.readFileSync(log + ".gate/running", "utf8")).toBe("running\n");
    expect(fs.readFileSync(log + ".gate/exit", "utf8")).toBe(`${code}\n`);
    // A new process resumes the original ticket after the recorder has exited.
    const resumed = h.run(["--wait", log], { env });
    expect(resumed.code, resumed.stderr).toBe(code);
    expect(resumed.stdout).toContain(`finished exit=${code}`);
    return { output, tail: resumed.stdout };
  }
  return { h, record };
}

test.if(linux)("a recorded test streams both channels and a fresh waiter reads its remote exit", () => {
  const { h, record } = fixture();
  const { output, tail } = record("remote.log", 17);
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
  const { output, tail } = record("lost.log", 75);
  expect(output).toContain("gate-runner: running on the gate runner");
  expect(tail).toContain("gate-runner: no verdict:");
  expect(output).not.toContain("running here:");
  expect(output).not.toContain(`ran in ${h.fixture}`);
  expect(h.calls().filter(call => call.command.includes("serve.ts run"))).toHaveLength(1);
}, E2E_TIMEOUT);

test.if(linux)("a recorded run's upload scan takes owner evidence from the launcher and never from the checkout's dotenv", () => {
  const { h, record } = fixture();
  const name = `Fixture ${Bun.hash("recorded owner").toString(16)}`;
  const address = ["4242+fixture-recorded", "users.noreply.github.com"].join("@");
  git(h.fixture, "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "--author", `${name} <${address}>`, "-m", "fixture ownership");
  const binding = publicationOwnerEnvironment({ name, address }).LLV_REPOSITORY_PUBLICATION_IDENTITY!;
  const state = path.join(h.root, "candidate-state");
  fs.mkdirSync(state);
  fs.writeFileSync(path.join(state, "forge-commit-account.json"), JSON.stringify({
    schemaVersion: 1, host: "github.com", id: 4242, login: "fixture-recorded", resolvedAt: 1, checkedAt: 1,
  }));
  git(h.fixture, "config", "user.name", name);
  const known = { LLV_GATE_STATE_DIR: undefined, LLV_PRIVACY_KNOWN_VALUES: name, LLV_PRIVACY_KNOWN_VALUES_FORMAT: "plain" };
  // Either kind of evidence, supplied by the checkout alone.
  for (const [index, line] of [`LLV_REPOSITORY_PUBLICATION_IDENTITY='${binding}'`, `LLV_GATE_STATE_DIR=${state}`].entries()) {
    fs.writeFileSync(path.join(h.fixture, ".env"), `${line}\n`);
    const { output } = record(`candidate-${index}.log`, 0, { ...known, LLV_REPOSITORY_PUBLICATION_IDENTITY: undefined });
    expect(output).toContain("the privacy scan refused the tree");
    expect(output).toContain(`ran in ${h.fixture}`);
  }
  const { output } = record("launcher.log", 17, { ...known, LLV_REPOSITORY_PUBLICATION_IDENTITY: binding });
  expect(output).toContain("gate-runner: running on the gate runner");
}, E2E_TIMEOUT);
