import { expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureProcessIdentity, processIdentityStatus, type ProcessIdentity } from "../src/lib/processIdentity";
import { signalFixtureIdentity, stopFixtureProcess } from "../src/lib/testing/fixtureProcess";
import { withoutInheritedGate } from "../src/lib/testing/inheritedGateEnv";
import { ownedTestCleanupRefusal } from "./touched-test-output";

for (const nested of [false, true]) test.skipIf(process.platform !== "linux")(`portable command receives its own PID and caller options nested=${nested}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-command-pid-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) {
    env[key] = path.join(root, key); fs.mkdirSync(env[key]!, { recursive: true });
  }
  Object.assign(env, { LLV_CHECK_ADMISSION_FILE: path.join(root, "checks.sqlite"),
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_OWNED_RUN_TIMEOUT_MS: "10000",
    BUN_OPTIONS: "--smol", NODE_OPTIONS: "--max-old-space-size=1024" });
  const runner = path.join(import.meta.dir, "owned-runner.ts");
  const source = `if (Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) !== process.pid) throw new Error("command PID mismatch");
    if (process.env.BUN_OPTIONS !== "--smol" || process.env.NODE_OPTIONS !== "--max-old-space-size=1024") throw new Error("caller options changed");
    console.log("command identity verified");`;
  const command = [process.execPath, "-e", source];
  const child = spawn(process.execPath, [runner, "--portable", ...(nested ? [process.execPath, runner, "--portable"] : []), ...command], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", data => stdout += data); child.stderr!.on("data", data => stderr += data);
  const closed = once(child, "close");
  try {
    expect(await closed, stderr).toEqual([0, null]);
    expect(stdout).toBe("command identity verified\n");
  } finally { await stopFixtureProcess(child); fs.rmSync(root, { recursive: true, force: true }); }
}, 30000);

for (const publication of [false, true]) test(`an owned command retains its private admission pool through publication=${publication} and check isolation`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-private-pool-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) { env[key] = path.join(root, key.toLowerCase()); fs.mkdirSync(env[key]!); }
  const file = path.join(root, "checks.sqlite");
  Object.assign(env, { LLV_CHECK_ADMISSION_FILE: file, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_OWNED_RUN_TIMEOUT_MS: "20000" });
  const source = `import { checkEnvironment } from ${JSON.stringify(path.join(import.meta.dir, "gate-cache.ts"))};
    import { pipelinePublicationHookEnv } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/pipelines/git.ts"))};
    import { checkAdmissionFile, CheckAdmission } from ${JSON.stringify(path.join(import.meta.dir, "check-admission.ts"))};
    const env = { ...process.env, ...(${publication} ? pipelinePublicationHookEnv() : {}) };
    const selected = checkAdmissionFile(checkEnvironment(env));
    // Refuse before opening anything when selection is lost, including on the red control.
    if (selected !== ${JSON.stringify(file)}) throw new Error("private admission selection lost");
    new CheckAdmission(selected).close(); process.stdout.write(selected);`;
  const child = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e", source], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = ""; child.stdout!.on("data", value => stdout += value); child.stderr!.on("data", value => stderr += value);
  const closed = once(child, "close");
  try { expect(await closed, stderr).toEqual([0, null]); expect(stdout).toBe(file); expect(fs.existsSync(file)).toBe(true); }
  finally { await stopFixtureProcess(child); fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

// Exercise the runner as a separate process: a printed Bun summary does not
// prove that the supervisor can emit its verdict and exit on the native OS.
for (const code of [0, 7]) test(`portable runner returns command exit ${code} after native stdio closes`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-verdict-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const [key, leaf] of Object.entries({ HOME: "home", USERPROFILE: "home", XDG_CONFIG_HOME: "config", LLV_STATE_DIR: "state", TMPDIR: "tmp", TMP: "tmp", TEMP: "tmp" })) {
    env[key] = path.join(root, leaf);
    fs.mkdirSync(env[key]!, { recursive: true });
  }
  env.LLV_OWNED_RUN_TIMEOUT_MS = "10000";
  env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
  const child = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e",
    `process.stdout.write("command finished\\n"); process.exit(${code});`], { env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout!.on("data", chunk => { stdout += String(chunk); });
  child.stderr!.on("data", chunk => { stderr += String(chunk); });
  const closed = once(child, "close");
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      closed,
      new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new Error(`portable verdict stalled after command completion: ${stdout} ${stderr}`)), 20000); }),
    ]);
    expect({ result, stderr }).toEqual({ result: [code, null], stderr: expect.any(String) });
    expect(stdout).toBe("command finished\n");
  } finally {
    clearTimeout(timeout);
    await stopFixtureProcess(child);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30000);


for (const cache of ["explicit", "default"] as const) test(`direct test preloads receive private startup homes and retain ${cache} selected caches before admission`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-legacy-home-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const [key, leaf] of Object.entries({ HOME: "home", USERPROFILE: "home", XDG_CONFIG_HOME: "config", LLV_STATE_DIR: "state", TMPDIR: "tmp" })) {
    env[key] = path.join(root, leaf); fs.mkdirSync(env[key]!, { recursive: true });
  }
  env.LLV_CHECK_ADMISSION_FILE = path.join(root, "checks.sqlite");
  env.LLV_VIEWER_CONTROL_URL = "http://127.0.0.1:1";
  delete env.LLV_TEST_STARTUP_HOME;
  const selectedCache = cache === "explicit" ? path.join(root, "cache") : path.join(env.HOME!, ".cache");
  if (cache === "explicit") env.XDG_CACHE_HOME = selectedCache;
  else delete env.XDG_CACHE_HOME;
  fs.mkdirSync(selectedCache, { recursive: true });
  fs.writeFileSync(path.join(selectedCache, "selected-tool"), "pinned");
  fs.writeFileSync(path.join(root, "bunfig.toml"), '[test]\npreload = ["./legacy-preload.ts"]\n');
  fs.writeFileSync(path.join(root, "legacy-preload.ts"), `import os from "node:os"; import fs from "node:fs";
    if (process.env.LLV_TEST_STARTUP_HOME !== os.homedir()) {
      fs.writeFileSync(${JSON.stringify(path.join(root, "old-runner-requested"))}, "reentry"); process.exit(79);
    }`);
  fs.writeFileSync(path.join(root, "worker.test.ts"), `import { test, expect } from "bun:test"; import os from "node:os"; import fs from "node:fs";
    test("private startup", () => {
      expect(process.env.LLV_TEST_STARTUP_HOME).toBe(os.homedir());
      expect(os.homedir()).not.toBe(${JSON.stringify(env.HOME)});
      expect(process.env.DELEGATUS_CLAUDE_HOME).toBe(process.env.LLV_CLAUDE_HOME);
      expect(process.env.DELEGATUS_CODEX_HOME).toBe(process.env.LLV_CODEX_HOME);
      expect(process.env.XDG_CACHE_HOME).toBe(${JSON.stringify(selectedCache)});
      expect(fs.readFileSync(${JSON.stringify(path.join(selectedCache, "selected-tool"))}, "utf8")).toBe("pinned");
    });`);
  const report = path.join(root, "junit.xml");
  const command = [process.execPath, "test", "./worker.test.ts", "--reporter=junit", `--reporter-outfile=${report}`];
  const invoked = command;
  const child = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", ...invoked], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  let stderr = ""; child.stderr!.on("data", data => { stderr += String(data); }); child.stdout!.resume();
  const closed = once(child, "close");
  try {
    expect(await closed, stderr).toEqual([0, null]);
    expect(fs.existsSync(path.join(root, "old-runner-requested"))).toBe(false);
    expect(fs.readFileSync(report, "utf8")).toContain('name="private startup"');
  } finally {
    await stopFixtureProcess(child); fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

// Review regression: every command signal keeps its own 128+N status through
// the admission worker, distinct from SIGKILL, and an explicit numeric exit or
// the budget's own deadline is never rewritten.
test.skipIf(process.platform !== "linux")("budget and portable runners return 128+N for each command signal and keep numeric exits and the budget deadline", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "owned-runner-signal-status-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) { env[key] = path.join(root, key.toLowerCase()); fs.mkdirSync(env[key]!); }
  Object.assign(env, { LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_OWNED_RUN_TIMEOUT_MS: "20000", LLV_GATE_RUNNER: "off" });
  const runner = path.join(import.meta.dir, "owned-runner.ts");
  const terminate = (signal: number) => ["python3", "-I", "-c", `import os,signal\nsignal.signal(${signal},signal.SIG_DFL)\nos.kill(os.getpid(),${signal})`];
  const status = (mode: string[], command: string[]) => Bun.spawnSync([process.execPath, runner, ...mode, ...command], { env, stdout: "ignore", stderr: "pipe", timeout: 30_000 }).exitCode;
  try {
    const observed: Record<string, number | null> = {};
    for (const [mode, args] of [["budget", ["--budget", "10000"]], ["portable", ["--portable"]]] as const) {
      for (const signal of [2, 10, 15, 34]) observed[`${mode} signal ${signal}`] = status([...args], terminate(signal));
      observed[`${mode} exit 162`] = status([...args], ["python3", "-I", "-c", "raise SystemExit(162)"]);
    }
    observed["budget deadline"] = status(["--budget", "500"], ["sleep", "30"]);
    expect(observed).toEqual({
      "budget signal 2": 130, "budget signal 10": 138, "budget signal 15": 143, "budget signal 34": 162, "budget exit 162": 162,
      "portable signal 2": 130, "portable signal 10": 138, "portable signal 15": 143, "portable signal 34": 162, "portable exit 162": 162,
      "budget deadline": 124,
    });
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 120_000);

// A detached grandchild that is still leaving when its command finishes is
// drained, as the publication runners see under load; one that would run on
// is still reported, fails the run and is ended. The command waits until the
// guardian has had several polls to record the grandchild by its parent.
for (const grandchild of ["leaving", "leaked"] as const) test.skipIf(process.platform !== "linux")(`a portable run drains a ${grandchild} grandchild${grandchild === "leaked" ? " and still refuses it" : ""}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-drain-"));
  const env = withoutInheritedGate({ ...process.env });
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR", "LLV_STATE_DIR"]) { env[key] = path.join(root, key.toLowerCase()); fs.mkdirSync(env[key]!); }
  Object.assign(env, { LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_OWNED_RUN_TIMEOUT_MS: "20000", LLV_GATE_RUNNER: "off" });
  const pidFile = path.join(root, "grandchild.pid");
  const lifetime = grandchild === "leaving" ? "2.5" : "300";
  const command = `const { spawn } = require("node:child_process"); const fs = require("node:fs");
    const child = spawn("sleep", [${JSON.stringify(lifetime)}], { detached: true, stdio: "ignore" }); child.unref();
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
    setTimeout(() => process.exit(0), 1_500);`;
  const child = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e", command], { env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; child.stderr!.on("data", data => { stderr += String(data); });
  const closed = once(child, "close");
  let leaked: ProcessIdentity | undefined;
  try {
    const deadline = performance.now() + 10_000;
    while (!fs.existsSync(pidFile) || !fs.readFileSync(pidFile, "utf8")) {
      if (performance.now() > deadline) throw new Error(`the command never started its grandchild: ${stderr}`);
      await Bun.sleep(10);
    }
    leaked = captureProcessIdentity(Number(fs.readFileSync(pidFile, "utf8")));
    expect(leaked.startIdentity).toBeTruthy();
    const [code] = await closed;
    if (grandchild === "leaving") {
      expect(code, stderr).toBe(0);
      expect(stderr).not.toContain("surviving owned processes");
    } else {
      expect(code, stderr).not.toBe(0);
      // On Linux the worker entry adopts the orphan and reports it first;
      // the guardian reports what an entry cannot hold.
      expect(stderr).toMatch(new RegExp(`(?:owned runner|owned test child guardian): surviving owned processes: ${leaked.pid}\\b`));
    }
    expect(processIdentityStatus(leaked)).toBe("dead");
  } finally {
    await stopFixtureProcess(child);
    if (leaked) signalFixtureIdentity(leaked, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

// A test file stopped at its deadline still has its helpers running: they
// outlived nothing. The same helper left behind by a file that finished is a
// leak. Both runs go through the real preload and its own guardian.
for (const outcome of ["reaches its deadline", "finishes"] as const) test.skipIf(process.platform !== "linux")(`a portable test file that ${outcome} with a live child is ${outcome === "finishes" ? "refused as a leak" : "reported as a deadline"}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "portable-file-deadline-"));
  const repo = path.resolve(import.meta.dir, "..");
  const env = withoutInheritedGate({ ...process.env });
  for (const key of ["HOME", "XDG_CONFIG_HOME", "TMPDIR"]) { env[key] = path.join(root, key.toLowerCase()); fs.mkdirSync(env[key]!); }
  const record = path.join(root, "child.json");
  const limit = outcome === "finishes" ? 60_000 : 12_000;
  Object.assign(env, { LLV_STATE_DIR: undefined, LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_OWNED_RUN_TIMEOUT_MS: String(limit), LLV_GATE_RUNNER: "off" });
  fs.writeFileSync(path.join(root, "bunfig.toml"), `[test]\npreload = [${JSON.stringify(path.join(repo, "test-preload.ts"))}]\n`);
  fs.writeFileSync(path.join(root, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": [path.join(repo, "src/*")] } } }));
  fs.writeFileSync(path.join(root, "example.test.ts"), `import { test } from "bun:test";
import { spawn } from "node:child_process"; import fs from "node:fs";
import { captureProcessIdentity } from ${JSON.stringify(path.join(repo, "src/lib/processIdentity.ts"))};
test("holds a child", async () => {
  const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(captureProcessIdentity(child.pid)));
  ${outcome === "finishes" ? "" : "await new Promise(() => {});"}
}, 300_000);`);
  const bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const other = captureProcessIdentity(bystander.pid!);
  const run = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "test", "./example.test.ts"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
  let stderr = ""; run.stderr!.on("data", data => { stderr += String(data); });
  const closed = once(run, "close");
  let child: ProcessIdentity | undefined;
  try {
    const [code] = await closed;
    child = JSON.parse(fs.readFileSync(record, "utf8")) as ProcessIdentity;
    if (outcome === "finishes") {
      expect(code, stderr).toBe(1);
      expect(stderr).toContain(`owned test children survived teardown: ${child.pid}`);
      // The refusal has PIDs only; this line says what the child was.
      expect(stderr).toMatch(new RegExp(`owned process still running: ${child.pid}: sleep 300; `));
    } else {
      expect(code, stderr).toBe(124);
      expect(stderr).toContain("owned runner: deadline expired");
      expect(ownedTestCleanupRefusal(stderr), stderr).toBeUndefined();
    }
    expect(processIdentityStatus(child)).toBe("dead");
    expect(processIdentityStatus(other)).toBe("alive");
  } finally {
    await stopFixtureProcess(run); await stopFixtureProcess(bystander);
    if (child) signalFixtureIdentity(child, "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60_000);
