import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { checkSource, isViewerBuild } from "./check-source";
import { ISOLATED_DIRECTORY_KEYS, isolatedEnvironment } from "./local-gate";
import { fixtureGitEnv } from "./local-gate.fixture";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "../src/lib/processIdentity";
import { signalFixtureIdentity, stopFixtureIdentity } from "../src/lib/testing/fixtureProcess";
import { procBackend } from "../src/lib/proc";
import { signalSandboxContext } from "../src/lib/runtime/signalSandboxContext";

const roots: string[] = [], children: Bun.Subprocess[] = [];

/** Evaluated inside a command the owned runner started. The portable runner's
 * own child guardian outlives a supervisor that dies while the command runs,
 * because it then ends what that supervisor left. The command walks up past
 * its entry wrapper to the nearest owned runner and names that runner's
 * guardians, so the test can await them before the file's teardown. */
const RUNNER_GUARDIANS = `(() => {
  const read = require('node:fs');
  const field = (pid, name) => { try { return read.readFileSync('/proc/' + pid + '/' + name, 'utf8'); } catch { return ''; } };
  // Whole arguments only: a wrapper's command line can carry this script's own text.
  const runs = (pid, script) => field(pid, 'cmdline').split(String.fromCharCode(0)).some(arg => arg.endsWith('/' + script));
  const parentOf = pid => { const stat = field(pid, 'stat'); return Number(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[1]) || 0; };
  let runner = process.ppid;
  for (let depth = 0; runner > 1 && depth < 4 && !runs(runner, 'owned-runner.ts'); depth++) runner = parentOf(runner);
  if (!runs(runner, 'owned-runner.ts')) return [];
  let tasks = [];
  try { tasks = read.readdirSync('/proc/' + runner + '/task'); } catch { return []; }
  return tasks.flatMap(task => field(runner, 'task/' + task + '/children').trim().split(' ').filter(Boolean).map(Number))
    .filter(pid => runs(pid, 'test-child-guardian.ts'));
})()`;

/** The probe the owned runner itself uses to choose its documented portable
 * cleanup fallback: Linux with no reachable user systemd manager, outside an
 * agent signal sandbox. There each runner's own guardian ends what its
 * supervisor left running instead of a systemd unit keeping it. */
const portableRunner = process.platform === "linux" && !signalSandboxContext()
  && (!Bun.which("systemd-run") || spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore", timeout: 5_000 }).status !== 0);

/** Wait for the runner's guardians to finish on their own; they belong to the
 * runner under test and are never signalled while they work. One that outlives
 * the bound is stopped by its recorded identity and fails the test. */
async function awaitRunnerGuardians(guardians: ProcessIdentity[], timeoutMs = 10_000) {
  const runs = (identity: ProcessIdentity) => processIdentityStatus(identity) === "alive" && !procBackend.processExited(identity.pid);
  const deadline = Date.now() + timeoutMs;
  while (guardians.some(runs) && Date.now() < deadline) await Bun.sleep(20);
  const left = guardians.filter(runs);
  for (const identity of left) await stopFixtureIdentity(identity);
  if (left.length) throw new Error(`the owned runner's guardian outlived its bound: ${left.map(identity => identity.pid).join(", ")}`);
}
afterEach(async () => {
  for (const child of children.splice(0)) if (child.exitCode === null && !child.signalCode) { child.kill(); await child.exited; }
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

test.each([0, 1])("a source check removes its export immediately after command exit %s", async code => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-fixture-")); roots.push(root);
  const source = path.join(root, "source"), observed = path.join(root, "observed.json"); fs.mkdirSync(source);
  execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  fs.writeFileSync(path.join(source, "input.txt"), "current input");
  fs.mkdirSync(path.join(source, "node_modules"));
  fs.writeFileSync(path.join(source, "node_modules", "dependency.txt"), "shared dependency");
  fs.writeFileSync(path.join(source, ".gitignore"), "node_modules/\n");
  const command = [process.execPath, "-e", `
    const fs = require('node:fs');
    if (fs.readFileSync('input.txt', 'utf8') !== 'current input') throw new Error('missing input');
    if (fs.readFileSync('node_modules/dependency.txt', 'utf8') !== 'shared dependency') throw new Error('missing dependency');
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ cwd: process.cwd(), env: Object.fromEntries(["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "LLV_STATE_DIR", "TMPDIR", "LLV_STATE_OWNER", "LLV_OWNED_RUN_COMPLETION_RECEIPT", "LLV_OWNED_RUN_COMPLETION_TOKEN", "NODE_ENV", "LLV_VIEWER_CONTROL_URL"].map(key => [key, process.env[key]])) }));
    process.exitCode = ${code};
  `];
  if (code) await expect(checkSource(source, command)).rejects.toThrow("failed (1)");
  else await checkSource(source, command);
  const result = JSON.parse(fs.readFileSync(observed, "utf8"));
  expect(fs.existsSync(result.cwd)).toBeFalse();
  expect(fs.readFileSync(path.join(source, "node_modules", "dependency.txt"), "utf8")).toBe("shared dependency");
  for (const key of ["HOME", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "LLV_STATE_DIR", "TMPDIR"])
    expect(result.env[key]).toStartWith(path.dirname(result.cwd) + path.sep);
  expect(result.env.LLV_STATE_OWNER).toBeUndefined(); expect(result.env.NODE_ENV).toBe("test");
  expect(result.env.LLV_OWNED_RUN_COMPLETION_RECEIPT).toBeUndefined(); expect(result.env.LLV_OWNED_RUN_COMPLETION_TOKEN).toBeUndefined();
  expect(result.env.LLV_VIEWER_CONTROL_URL).toBe("http://127.0.0.1:1");
}, 30_000);

test("only a Viewer build is recognised as one", () => {
  for (const line of ["next build --webpack", "node_modules/.bin/next build", "bun --bun node_modules/.bin/next build --webpack", "bunx next build",
    "bun run build", "/opt/bun/bin/bun run --silent build", "npm run build", "env NEXT_DIST_DIR=out bun run build"])
    expect(isViewerBuild(line.split(" ")), line).toBeTrue();
  for (const line of ["bun test ./scripts/next build", "bun run test", "bun run build:mcp", "bun build ./entry.ts", "next dev", "bun scripts/build-mcp.ts", "bun"])
    expect(isViewerBuild(line.split(" ")), line).toBeFalse();
  expect(isViewerBuild(["bash", "-c", "bun run build"])).toBeFalse();
});

test.each(["build", "test"])("a source check runs the %s script in its own environment and isolates both", async script => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-mode-")); roots.push(root);
  const source = path.join(root, "source"), observed = path.join(root, "observed.json");
  fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  const keys = [...ISOLATED_DIRECTORY_KEYS, "NODE_ENV", "NEXT_PUBLIC_RUNTIME_UI", "LLV_STATE_OWNER", "LLV_VIEWER_CONTROL_URL"];
  fs.writeFileSync(path.join(source, "record.cjs"), `require("node:fs").writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ cwd: process.cwd(), env: Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key]])) }));`);
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ scripts: { build: "bun record.cjs", test: "bun record.cjs" } }));
  const inherited = process.env.NEXT_PUBLIC_RUNTIME_UI;
  delete process.env.NEXT_PUBLIC_RUNTIME_UI;
  try { await checkSource(source, [process.execPath, "run", script]); }
  finally { if (inherited !== undefined) process.env.NEXT_PUBLIC_RUNTIME_UI = inherited; }
  const { cwd, env } = JSON.parse(fs.readFileSync(observed, "utf8"));
  expect(env.NODE_ENV).toBe(script === "build" ? "production" : "test");
  expect(env.NEXT_PUBLIC_RUNTIME_UI).toBe(script === "build" ? "1" : undefined);
  for (const key of ISOLATED_DIRECTORY_KEYS) expect(env[key], key).toStartWith(path.dirname(cwd) + path.sep);
  expect(env.LLV_STATE_OWNER).toBeUndefined();
  expect(env.LLV_VIEWER_CONTROL_URL).toBe("http://127.0.0.1:1");
}, 30_000);

test.each([0, 7])("the documented source-check CLI passes arguments and cleans up after exit %s", async code => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-cli-")); roots.push(root);
  const source = path.join(root, "source"), observed = path.join(root, "observed.json");
  fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  fs.writeFileSync(path.join(source, "input.txt"), "CLI input");
  const args = ["with spaces", "--option=value", "український аргумент"];
  const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "check-source.ts"), "--", process.execPath, "-e", `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(1), input: fs.readFileSync('input.txt', 'utf8') }));
    process.exitCode = ${code};
  `, ...args], { cwd: source, env: isolatedEnvironment(path.join(root, "environment"), process.env), stdout: "pipe", stderr: "pipe" });
  children.push(child);
  const [out, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ out, error }).toMatchObject({ error: expect.not.stringContaining("usage:") });
  expect(fs.existsSync(observed)).toBeTrue();
  const result = JSON.parse(fs.readFileSync(observed, "utf8"));
  expect(result.args).toEqual(args);
  expect(result.input).toBe("CLI input");
  expect(exit).toBe(code === 0 ? 0 : 1);
  if (code) expect(error).toContain(`failed (${code})`);
  expect(fs.existsSync(path.dirname(result.cwd))).toBeFalse();
}, 30_000);

test("source exports and test startup homes exclude an inherited OpenCode store", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-opencode-"));
  roots.push(root);
  const source = path.join(root, "source");
  fs.mkdirSync(source);
  execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  const outside = path.join(root, "outside.db");
  const scanner = path.join(import.meta.dir, "../src/lib/scanner");
  {
    using db = new Database(outside);
    db.exec(fs.readFileSync(path.join(scanner, "fixtures/opencode-v2.4.5.sql"), "utf8"));
    db.query("INSERT INTO project VALUES ('global', ?, NULL)").run(root);
    db.query("INSERT INTO session_v2 VALUES ('ses_outer', 'global', 'outer', ?, NULL, 'Fictional outer session', '2.4.5', 1, 1)").run(root);
    db.exec(`INSERT INTO session_message VALUES ('msg_outer', 'ses_outer', 'user', 1, 1, 1, '{"text":"Fictional fixture note."}')`);
  }
  const command = [process.execPath, "-e", `
    import assert from "node:assert/strict";
    import fs from "node:fs";
    import path from "node:path";
    import { openCodeDatabasePath, readOpenCodeInventory, readOpenCodeNativeSession } from ${JSON.stringify(path.join(scanner, "opencodeNative.ts"))};
    assert.equal(process.env.OPENCODE_DB, undefined);
    assert.deepEqual(readOpenCodeInventory()?.sessions, []);
    const local = path.join(process.env.XDG_DATA_HOME, "fixture.db");
    fs.copyFileSync(process.argv[1], local);
    process.env.OPENCODE_DB = local;
    assert.equal(openCodeDatabasePath(), local);
    assert.equal(readOpenCodeInventory()?.sessions[0]?.id, "ses_outer");
    assert.match(readOpenCodeNativeSession(local, "ses_outer", () => true)?.value?.toString(), /Fictional fixture note/);
  `, outside];
  const inherited: NodeJS.ProcessEnv = { ...isolatedEnvironment(path.join(root, "environment"), process.env), OPENCODE_DB: outside };
  delete inherited.LLV_TEST_STARTUP_HOME;
  const exported = Bun.spawn([process.execPath, path.join(import.meta.dir, "check-source.ts"), "--", ...command], {
    cwd: source, env: inherited, stdout: "pipe", stderr: "pipe",
  });
  children.push(exported);
  const [error, exit] = await Promise.all([new Response(exported.stderr).text(), exported.exited]);
  expect(exit, error).toBe(0);

  const startup = Bun.spawnSync([process.execPath, "-e", `
    import { prepareTestHome } from ${JSON.stringify(path.join(import.meta.dir, "check-test-home.ts"))};
    const prepared = prepareTestHome();
    if (!prepared) throw new Error("test home did not prepare");
    try {
      const child = Bun.spawnSync(${JSON.stringify(command)}, { env: prepared.env, stdout: "inherit", stderr: "inherit" });
      process.exitCode = child.exitCode;
    } finally { prepared.release(); }
  `], { cwd: source, env: inherited });
  expect(startup.exitCode, startup.stderr.toString()).toBe(0);
}, 30_000);

// Review regression: the admission worker reports a signalled command as the
// kernel signal. A completed signal is still completion evidence, so the
// export is removed and the status is the shell's 128+N.
for (const [signal, status] of [[15, 143], [34, 162]] as const) test.skipIf(process.platform !== "linux")(`a source check removes its export after the command dies of signal ${signal}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-signal-")); roots.push(root);
  const source = path.join(root, "source"), observed = path.join(root, "cwd");
  fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  fs.writeFileSync(path.join(source, "input.txt"), "signal input");
  const command = ["python3", "-I", "-c", `import os,signal,sys
open(sys.argv[1],"w").write(os.getcwd())
signal.signal(${signal},signal.SIG_DFL)
os.kill(os.getpid(),${signal})`, observed];
  const error = await checkSource(source, command).then(() => null, failure => String(failure));
  expect(error).toContain(`failed (${status})`);
  expect(error).not.toContain("completion is unconfirmed");
  const cwd = fs.readFileSync(observed, "utf8");
  expect(cwd).toStartWith(os.tmpdir());
  expect(fs.existsSync(cwd)).toBeFalse();
}, 30_000);

for (const loss of ["exit 1", "SIGKILL"] as const) test.skipIf(process.platform === "win32")(
  `the external owned runner retains a live command's input after nested supervisor ${loss}`, async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-external-owner-")); roots.push(root);
    const source = path.join(root, "source"), ready = path.join(root, "ready.json"), finished = path.join(root, "finished.json");
    const release = path.join(root, "release"), preload = path.join(root, "supervisor-loss.cjs"), parent = path.join(root, "parent.ts");
    fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
    fs.writeFileSync(path.join(source, "input.txt"), "active consumer input");
    fs.writeFileSync(preload, `
      const fs = require('node:fs');
      if (process.env.LLV_OWNED_RUN_COMPLETION_RECEIPT && process.argv.some(a => a.endsWith('/owned-runner.ts'))
        && !process.argv.includes('--service') && !process.argv.includes('--namespace-guardian')) {
        const timer = setInterval(() => {
          if (!fs.existsSync(${JSON.stringify(ready)})) return;
          clearInterval(timer);
          ${loss === "exit 1" ? "process.exit(1);" : "process.kill(process.pid, 'SIGKILL');"}
        }, 2);
      }
    `);
    const command = [process.execPath, "-e", `
      const fs = require('node:fs'), path = require('node:path');
      const cwd = process.cwd(), input = path.join(cwd, 'input.txt');
      fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ cwd, pid: process.pid, guardians: ${RUNNER_GUARDIANS} }));
      const timer = setInterval(() => {
        try {
          const value = fs.readFileSync(input, 'utf8');
          if (!fs.existsSync(${JSON.stringify(release)})) return;
          fs.writeFileSync(${JSON.stringify(finished)}, JSON.stringify({ exportExists: fs.existsSync(cwd), input: value }));
        } catch (error) {
          fs.writeFileSync(${JSON.stringify(finished)}, JSON.stringify({ exportExists: fs.existsSync(cwd), error: error.code }));
          if (!fs.existsSync(${JSON.stringify(release)})) return;
        }
        clearInterval(timer);
      }, 2);
    `];
    fs.writeFileSync(parent, `
      import { checkSource } from ${JSON.stringify(path.join(import.meta.dir, "check-source.ts"))};
      try { await checkSource(process.cwd(), ${JSON.stringify(command)}); }
      catch (error) { console.error(String(error)); process.exitCode = 1; }
    `);
    const env = isolatedEnvironment(path.join(root, "environment"), process.env);
    // The external production runner must own its own cleanup journal.
    for (const key of ["LLV_GATE_SANDBOX_RECORD", "LLV_RECORDED_CHECK_DIRECTORY", "LLV_RECORDED_CHECK", "LLV_OWNED_RUN_COMPLETION_RECEIPT", "LLV_OWNED_RUN_COMPLETION_TOKEN"]) delete env[key];
    env.BUN_OPTIONS = [env.BUN_OPTIONS, `--preload=${preload}`].filter(Boolean).join(" ");
    const log = path.join(root, "runner.log"), descriptor = fs.openSync(log, "w");
    const child = Bun.spawn([process.execPath, path.join(import.meta.dir, "owned-runner.ts"), process.execPath, parent],
      { cwd: source, env, stdin: "ignore", stdout: descriptor, stderr: descriptor });
    fs.closeSync(descriptor);
    children.push(child);
    const waitFor = async (file: string) => {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(file) && Date.now() < deadline) await Bun.sleep(20);
      expect(fs.existsSync(file)).toBeTrue();
      return JSON.parse(fs.readFileSync(file, "utf8"));
    };
    let commandIdentity: ProcessIdentity | undefined;
    let guardians: ProcessIdentity[] = [];
    try {
      const started = await waitFor(ready);
      commandIdentity = captureProcessIdentity(started.pid);
      guardians = started.guardians.map((pid: number) => captureProcessIdentity(pid));
      roots.push(path.dirname(started.cwd));
      const code = await child.exited, error = fs.readFileSync(log, "utf8");
      expect(code).toBe(1);
      expect(error).toContain("completion is unconfirmed");
      if (portableRunner) {
        // The portable fallback keeps no command alive past its supervisor: the
        // nested runner's own guardian ends it, so no input is left to read.
        await awaitRunnerGuardians(guardians);
        expect(processIdentityStatus(commandIdentity) === "dead" || procBackend.processExited(commandIdentity.pid)).toBeTrue();
        expect(fs.existsSync(finished)).toBeFalse();
        return;
      }
      expect(processIdentityStatus(commandIdentity)).toBe("alive");
      // Read only after every external cleanup owner has exited.
      fs.writeFileSync(release, "read after owner exit");
      expect(await waitFor(finished)).toEqual({ exportExists: true, input: "active consumer input" });
      expect(fs.existsSync(started.cwd)).toBeTrue();
    } finally {
      if (commandIdentity) await stopFixtureIdentity(commandIdentity);
      await awaitRunnerGuardians(guardians);
    }
  }, 30_000);

test.skipIf(process.platform === "win32")("keeps a source export until its active consumer finishes after supervisor loss", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-supervisor-fixture-")); roots.push(root);
  const source = path.join(root, "source"), ready = path.join(root, "ready.json"), finished = path.join(root, "finished.json");
  fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  fs.writeFileSync(path.join(source, "input.txt"), "source retained until command exit");
  const command = [process.execPath, "-e", `
    require('node:fs').writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ supervisor: process.ppid, pid: process.pid, cwd: process.cwd(), guardians: ${RUNNER_GUARDIANS} }));
    setTimeout(() => {}, 30_000);
  `];
  const consumer = Bun.spawn([process.execPath, "-e", `
    const fs = require('node:fs'), path = require('node:path');
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    const started = JSON.parse(fs.readFileSync(${JSON.stringify(ready)}, 'utf8'));
    setTimeout(() => fs.writeFileSync(${JSON.stringify(finished)}, JSON.stringify({
      exportExists: fs.existsSync(started.cwd), input: fs.readFileSync(path.join(started.cwd, 'input.txt'), 'utf8')
    })), 1200);
  `], { stdout: "ignore", stderr: "pipe" });
  children.push(consumer);
  const checking = checkSource(source, command);
  const waitFor = async (file: string) => {
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(file) && Date.now() < deadline) await Bun.sleep(20);
    expect(fs.existsSync(file)).toBeTrue();
    return JSON.parse(fs.readFileSync(file, "utf8"));
  };
  const started = await waitFor(ready);
  roots.push(path.dirname(started.cwd));
  // Supervisor loss can leave the command running; the test records and stops it.
  const commandIdentity = captureProcessIdentity(started.pid);
  const guardians: ProcessIdentity[] = started.guardians.map((pid: number) => captureProcessIdentity(pid));
  try {
    // The supervisor is alive while its command waits; it is signalled only as the recorded process.
    expect(signalFixtureIdentity(captureProcessIdentity(started.supervisor), "SIGKILL")).toBe(true);
    await expect(checking).rejects.toThrow("completion is unconfirmed");
    expect(fs.existsSync(started.cwd)).toBeTrue();
    const result = await waitFor(finished);
    expect(result).toEqual({ exportExists: true, input: "source retained until command exit" });
    expect(await consumer.exited).toBe(0);
    // A systemd-owned check unit may already have ended the command with its
    // supervisor; the portable runner leaves it running. Either way it ends here.
    await stopFixtureIdentity(commandIdentity);
    expect(processIdentityStatus(commandIdentity)).toBe("dead");
  } finally {
    await stopFixtureIdentity(commandIdentity);
    await awaitRunnerGuardians(guardians);
  }
}, 30_000);

test.skipIf(process.platform === "win32")("keeps a source export when its supervisor exits 1 before the command settles", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "source-check-exit1-fixture-")); roots.push(root);
  const source = path.join(root, "source"), ready = path.join(root, "ready.json"), finished = path.join(root, "finished.json");
  const releaseConsumer = path.join(root, "release-consumer");
  fs.mkdirSync(source); execFileSync("git", ["init", "-q"], { cwd: source, env: fixtureGitEnv() });
  fs.writeFileSync(path.join(source, "input.txt"), "source retained until command exit");
  const preload = path.join(root, "supervisor-exit.cjs");
  fs.writeFileSync(preload, `
    const fs = require('node:fs');
    if (process.argv.some(value => value.endsWith('/owned-runner.ts')) && !process.argv.includes('--service')) {
      const timer = setInterval(() => {
        if (fs.existsSync(${JSON.stringify(ready)})) { clearInterval(timer); process.exit(1); }
      }, 10);
    }
  `);
  const consumer = Bun.spawn([process.execPath, "-e", `
    const fs = require('node:fs'), path = require('node:path');
    const deadline = Date.now() + 10_000;
    while (!fs.existsSync(${JSON.stringify(ready)}) && Date.now() < deadline) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    const started = JSON.parse(fs.readFileSync(${JSON.stringify(ready)}, 'utf8'));
    const timer = setInterval(() => {
      if (!fs.existsSync(${JSON.stringify(releaseConsumer)})) return;
      clearInterval(timer);
      try {
        fs.writeFileSync(${JSON.stringify(finished)}, JSON.stringify({
          exportExists: fs.existsSync(started.cwd), input: fs.readFileSync(path.join(started.cwd, 'input.txt'), 'utf8')
        }));
      } catch (error) { fs.writeFileSync(${JSON.stringify(finished)}, JSON.stringify({ error: error.code })); }
    }, 10);
  `], { stdout: "ignore", stderr: "pipe" });
  children.push(consumer);
  const originalOptions = process.env.BUN_OPTIONS;
  let commandIdentity: ProcessIdentity | undefined;
  let guardians: ProcessIdentity[] = [];
  process.env.BUN_OPTIONS = [originalOptions, `--preload=${preload}`].filter(Boolean).join(" ");
  try {
    const command = [process.execPath, "-e", `
      require('node:fs').writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ cwd: process.cwd(), pid: process.pid, guardians: ${RUNNER_GUARDIANS} }));
      setTimeout(() => {}, 30_000);
    `];
    const checking = checkSource(source, command).then(() => null, error => error);
    const waitFor = async (file: string) => {
      const deadline = Date.now() + 10_000;
      while (!fs.existsSync(file) && Date.now() < deadline) await Bun.sleep(20);
      expect(fs.existsSync(file)).toBeTrue();
      return JSON.parse(fs.readFileSync(file, "utf8"));
    };
    const started = await waitFor(ready);
    guardians = started.guardians.map((pid: number) => captureProcessIdentity(pid));
    roots.push(path.dirname(started.cwd));
    expect(String(await checking)).toContain("completion is unconfirmed");
    expect(fs.existsSync(started.cwd)).toBeTrue();
    expect(consumer.exitCode).toBeNull();
    commandIdentity = captureProcessIdentity(started.pid);
    expect(processIdentityStatus(commandIdentity)).toBe("alive");
    fs.writeFileSync(releaseConsumer, "read now");
    expect(await waitFor(finished)).toEqual({ exportExists: true, input: "source retained until command exit" });
    expect(await consumer.exited).toBe(0);
    await stopFixtureIdentity(commandIdentity);
    expect(processIdentityStatus(commandIdentity)).toBe("dead");
  } finally {
    if (originalOptions === undefined) delete process.env.BUN_OPTIONS;
    else process.env.BUN_OPTIONS = originalOptions;
    if (commandIdentity) await stopFixtureIdentity(commandIdentity);
    await awaitRunnerGuardians(guardians);
  }
}, 30_000);
