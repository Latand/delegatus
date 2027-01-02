// This module is also the first dependency of both test preloads. Only
// built-ins are safe here. The interpreter and export are pinned before exec.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type Environment = NodeJS.ProcessEnv;
const phases = ["record", "admission", "runner", "restart", "service", "guardian", "initial", "test"] as const;
type Phase = typeof phases[number];
const source = path.resolve(import.meta.dir, "..");
const proof = "LLV_ISOLATED_PROOF";
const phaseKey = "LLV_ISOLATED_PHASE";
const binding = "LLV_ISOLATED_SOURCE";
const internal = [proof, phaseKey, "LLV_ISOLATED_MACHINE_HOME", "LLV_ISOLATED_LAUNCH"];
const fixtureDrop = [...internal, binding, "LLV_ISOLATED_CONTEXT", "LLV_ISOLATED_LAYOUT"];
const testProof = ["LLV_CHECK_ENTRY_PID", "LLV_PORTABLE_TEST_RUNNER_PID", "LLV_OWNED_TEST_RUNNER_PID", "LLV_OWNED_TEST_RUN_CGROUP"];
const homeFields = ["HOME", "USERPROFILE", "XDG_CONFIG_HOME", "XDG_CACHE_HOME", "XDG_DATA_HOME", "LLV_CLAUDE_HOME",
  "LLV_CODEX_HOME", "COPILOT_HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GEMINI_CLI_HOME", "OPENCLAW_STATE_DIR", "CLAUDE_CODE_TMPDIR"];
const aliases = ["DELEGATUS_CLAUDE_HOME", "DELEGATUS_CODEX_HOME"];
const privateFields = [...homeFields, ...aliases, "TMPDIR", "LLV_STATE_DIR"];
const supervisor = ["LLV_GATE_SANDBOX_RECORD", "LLV_CHECK_BROKER", "LLV_GATE_TASK_WARNING_SHOWN", "LLV_PORTABLE_TEST_WARNING_SHOWN"];
const budget = ["LLV_CPU_WAIT_ROOTS", "LLV_GATE_SLOT_LEASE", "LLV_GATE_SLOT_BROKER", "LLV_OWNED_TEST_RUN_CGROUP", "INVOCATION_ID"];

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("isolated gate mismatch");
}
function guard<T>(label: string, operation: () => T): T {
  try {
    const result = operation();
    fs.writeSync(2, `isolated ${label} accepted\n`);
    return result;
  } catch {
    // Never print native exceptions, untrusted names, paths or values.
    fs.writeSync(2, `isolated ${label} refused\n`);
    process.exit(69);
  }
}
function directory(file: string, privateRoot = false): string {
  const stat = fs.lstatSync(file);
  check(stat.isDirectory() && fs.realpathSync.native(file) === file);
  if (privateRoot) check(stat.uid === process.getuid!() && !(stat.mode & 0o077));
  return `${stat.dev}:${stat.ino}`;
}
function same(actual: Environment, expected: Environment) {
  check(Object.keys(actual).length === Object.keys(expected).length);
  for (const key of Object.keys(actual)) check(Object.hasOwn(expected, key) && actual[key] === expected[key]);
}
function fromExec(): Environment {
  const result: Environment = Object.create(null);
  for (const row of fs.readFileSync("/proc/self/environ", "utf8").split("\0")) {
    if (!row) continue; // the supervisor pads a shortened cgroup with NULs
    const index = row.indexOf("="), key = row.slice(0, index);
    check(index > 0 && !Object.hasOwn(result, key));
    result[key] = row.slice(index + 1);
  }
  return result;
}
export function verifyTestSupervisor(env: Environment, pid: number, parent: number, membership: string) {
  check(parent > 1 && Number(env.LLV_CHECK_ENTRY_PID) === pid && Number(env.LLV_CHECK_ENTRY_SUPERVISOR) === parent);
  check(env.LLV_TEST_STARTUP_HOME === env.HOME && env.LLV_CHECK_BROKER);
  if (env.LLV_OWNED_TEST_RUNNER_PID !== undefined || env.LLV_OWNED_TEST_RUN_CGROUP !== undefined || env.INVOCATION_ID !== undefined) {
    check(env.LLV_PORTABLE_TEST_RUNNER_PID === "0".repeat(20));
    check(Number(env.LLV_OWNED_TEST_RUNNER_PID) === pid && env.INVOCATION_ID && env.LLV_OWNED_TEST_RUN_CGROUP);
    check(membership.split("\n").includes("0::" + env.LLV_OWNED_TEST_RUN_CGROUP));
  } else check(Number(env.LLV_PORTABLE_TEST_RUNNER_PID) === pid);
}

function entry() {
  const env = fromExec();
  same(process.env, env);
  const phase = env[phaseKey] as Phase;
  check(phases.includes(phase));
  const hash = createHash("sha256");
  for (const key of Object.keys(env).sort()) {
    if (key !== proof && !((phase === "initial" || phase === "test") && testProof.includes(key))) hash.update(`${key}=${env[key]}\0`);
  }
  check(hash.digest("hex") === env[proof]);
  check(process.platform === "linux" && process.cwd() === source && directory(source) === env[binding]);
  check(process.execPath === path.join(source, ".gate/bin/bun") && os.homedir() === env.HOME && os.tmpdir() === env.TMPDIR);
  const roots = new Map<string, string>();
  const box = path.dirname(source);
  const layout = ["", "home", "config", "cache", "data", "state", "tmp"].map(name => {
    const file = path.join(box, name);
    const identity = directory(file, true);
    roots.set(file, identity);
    return identity;
  });
  check(createHash("sha256").update(layout.join("\0")).digest("hex") === env.LLV_ISOLATED_LAYOUT);
  for (const key of privateFields) if (env[key]) roots.set(env[key]!, directory(env[key]!, true));
  for (const key of ["LLV_GATE_CHECK_ROOT", "LLV_ATTEMPT_TIMING_ROOT", "LLV_GATE_TIMING_DIRECTORY"]) {
    if (env[key]) {
      const identity = directory(env[key]!, true);
      check(identity === env[key + (key === "LLV_GATE_CHECK_ROOT" ? "_DIRECTORY_IDENTITY" : "_IDENTITY")]);
      roots.set(env[key]!, identity);
    }
  }
  if (phase === "initial" || phase === "restart" || phase === "test") {
    verifyTestSupervisor(env, process.pid, process.ppid, fs.readFileSync("/proc/self/cgroup", "utf8"));
  }
  // cpuAdmission.machineHome normally launches another Bun without HOME.
  // Seed the same per-process cache from the launcher's passwd lookup.
  check(env.LLV_ISOLATED_MACHINE_HOME && path.isAbsolute(env.LLV_ISOLATED_MACHINE_HOME));
  Reflect.set(globalThis, Symbol.for("delegatus.cpuAdmission.home"), env.LLV_ISOLATED_MACHINE_HOME);
  return { phase, env, roots };
}

// An explicit CLI preload also requires this binding unconditionally. Either
// Bun preload order is safe, including evaluation of the bunfig entry first.
function guardedInvocation() {
  if (fixtureDrop.some(key => process.env[key] !== undefined)) return true;
  // An absent marker must not silently enable ordinary mode when bunfig
  // runs first. The pinned invocation also identifies itself in kernel argv.
  if (process.platform !== "linux" || process.execPath !== path.join(source, ".gate/bin/bun")) return false;
  try {
    return fs.readFileSync("/proc/self/cmdline", "utf8").split("\0").includes(path.join(source, "scripts/isolated-entry.ts"));
  } catch { return true; }
}
const claimed = process.env[phaseKey] as Phase;
const initial = guardedInvocation()
  ? guard(phases.includes(claimed) ? claimed + " Bun entry" : "Bun entry", entry) : undefined;
export const isolated = Boolean(initial);
let ready: Environment | undefined;

function stable() {
  check(initial && process.cwd() === source && directory(source) === initial.env[binding]);
  for (const [file, identity] of initial.roots) check(directory(file, true) === identity);
}

export function requireIsolatedEntry() {
  guard("CLI preload", () => { stable(); same(process.env, ready ?? initial!.env); });
  return initial!.phase;
}

export function checkTestEntry(label: "admission preload" | "test preload" | "test imports") {
  if (initial) guard(label, () => {
    stable();
    check(initial.phase === "test" || initial.phase === "initial");
    same(process.env, ready ?? initial.env);
  });
}

export function isolatedExec(phase: "guardian" | "initial" | "test" | "restart" | "service") {
  return ["/usr/bin/python3", "-I", "-S", path.join(source, "scripts/isolated-exec.py"), phase];
}

// Only keys from this process's verified entry can survive unchanged. Each
// transition names its own writers. The exec boundary checks the resulting
// values again before starting the next Bun.
function project(env: Environment, changes: readonly string[], drop: readonly string[] = []) {
  stable();
  const result: Environment = Object.create(null);
  for (const [name, value] of Object.entries(initial!.env)) {
    if (!changes.includes(name)) check(env[name] === value);
    if (!internal.includes(name) && !drop.includes(name)) result[name] = value;
  }
  for (const key of Object.keys(env)) {
    if (changes.includes(key)) {
      if (!drop.includes(key) && env[key] !== undefined) result[key] = env[key];
    } else check(Object.hasOwn(initial!.env, key));
  }
  return result;
}

export function recorderEnvironment(dir: string, additions: Record<string, string | undefined>) {
  if (!initial) return { ...process.env, ...additions };
  // Let recordGate's ordinary failure path close its output and write a
  // nonzero terminal receipt if the environment changed while opening it.
  try {
    check(initial.phase === "record");
    const inherited = project(process.env, []);
    const root = inherited.LLV_GATE_CHECK_ROOT ?? inherited.TMPDIR;
    check(path.dirname(dir) === root && directory(dir, true) === additions.LLV_GATE_TIMING_DIRECTORY_IDENTITY);
    check(additions.LLV_GATE_TIMING_DIRECTORY === dir && additions.LLV_GATE_WAIT_STARTED === path.join(dir, "running"));
    check(additions.LLV_GATE_RECORD_WAIT_REQUEST === path.join(dir, "wait-only.json"));
    const parent = JSON.parse(additions.LLV_GATE_RECORD_WAIT_PARENT!);
    check(parent.pid === process.pid && parent.startIdentity && parent.bootEpoch);
    if (additions.LLV_RECORDED_CHECK_WAIT_ROOT) {
      check(additions.LLV_RECORDED_CHECK_WAIT_ROOT === path.join(dir, "queue-timing"));
      directory(additions.LLV_RECORDED_CHECK_WAIT_ROOT, true);
    }
    if (additions.LLV_RECORDED_CHECK_DIRECTORY !== undefined) {
      check(additions.LLV_RECORDED_CHECK_DIRECTORY === dir && /^[a-f0-9]{64}$/.test(additions.LLV_RECORDED_CHECK_ID!));
    }
    const result: Environment = { ...inherited, ...additions };
    result.LLV_OWNED_RUN_TIMEOUT_MS ??= "3600000";
    check(/^[1-9][0-9]{0,8}$/.test(result.LLV_OWNED_RUN_TIMEOUT_MS));
    // Bind even optional fields to this dispatch. A later hop may rotate the
    // startup homes and consume wait-only metadata, never a custody pair.
    const hash = createHash("sha256");
    const transient = ["HOME", "XDG_DATA_HOME", "XDG_CONFIG_HOME", "LLV_GATE_WAIT_STARTED",
      "LLV_GATE_RECORD_WAIT_REQUEST", "LLV_GATE_RECORD_WAIT_PARENT", "LLV_GATE_RECORD_WAIT_ONLY"];
    for (const name of Object.keys(result).sort()) {
      if (!transient.includes(name) && result[name] !== undefined) hash.update(`${name}=${result[name]}\0`);
    }
    result.LLV_ISOLATED_CONTEXT = hash.digest("hex");
    fs.writeSync(2, "isolated recorder forward accepted\n");
    return result;
  } catch {
    throw new Error("isolated recorder forward refused");
  }
}

export function testDispatch(command: string[], offset: number) {
  return guard("test dispatch", () => {
    check(initial?.phase === "runner");
    check(offset === 2 || (offset === 5 && command[0] === "/bin/bash"
      && command[1] === path.join(source, "scripts/gate-slot.sh") && command[2] === "--in-cpu-scope"));
    check(command[offset - 2] === process.execPath && command[offset - 1] === "test");
    return [...command.slice(0, offset - 2), ...isolatedExec("initial"), ...command.slice(offset - 2)];
  });
}

export function readServiceLaunch(file: string): unknown {
  if (!initial) return JSON.parse(fs.readFileSync(file, "utf8"));
  return guard("service launch", () => {
    stable();
    check(initial.phase === "service" && fs.realpathSync.native(file) === file);
    const data = fs.readFileSync(file);
    check(createHash("sha256").update(data).digest("hex") === initial.env.LLV_ISOLATED_LAUNCH);
    const launch = JSON.parse(data.toString("utf8"));
    same(launch.env, project(initial.env, [], ["NOTIFY_SOCKET", "INVOCATION_ID"]));
    return launch;
  });
}

function checkHomes(env: Environment, root: string, cache: string) {
  check(path.dirname(root) === initial!.env.TMPDIR && /^llv-test-run-[a-zA-Z0-9]+$/.test(path.basename(root)));
  directory(root, true);
  for (const key of homeFields) {
    check(env[key] === (key === "XDG_CACHE_HOME" ? cache : path.join(root, key.toLowerCase())));
    directory(env[key]!, true);
  }
  for (const key of aliases) check(env[key] === env[key.replace("DELEGATUS_", "LLV_")]);
  check(env.LLV_TEST_STARTUP_HOME === env.HOME);
}

export function runnerEnvironment(env: Environment, target: "launch" | "guardian" | "command", broker: string) {
  if (!initial) return env;
  return guard("runner " + target, () => {
    check(["runner", "service"].includes(initial.phase));
    const service = initial.phase === "service";
    const changes = [...supervisor, ...(initial.phase === "runner" ? [...homeFields, ...aliases, "LLV_TEST_STARTUP_HOME"] : []),
      ...(target === "launch" ? [] : budget)];
    const candidate: Environment = service ? { ...env } : env;
    if (service) {
      check(target === "command" && env.INVOCATION_ID === initial.env.INVOCATION_ID);
      for (const key of [...internal, "NOTIFY_SOCKET"]) {
        check(!Object.hasOwn(env, key));
        candidate[key] = initial.env[key];
      }
    }
    const result = project(candidate, changes, ["NOTIFY_SOCKET"]);
    checkHomes(result, path.dirname(result.HOME!), initial.env.XDG_CACHE_HOME!);
    check(result.LLV_CHECK_BROKER === broker && result.LLV_GATE_SANDBOX_RECORD === process.env.LLV_GATE_SANDBOX_RECORD);
    const journal = result.LLV_GATE_SANDBOX_RECORD!;
    check(path.dirname(path.dirname(journal)) === result.TMPDIR && path.basename(journal) === "sandboxes.ndjson");
    check(path.basename(path.dirname(journal)).startsWith("delegatus-gate-record-"));
    directory(path.dirname(journal), true);
    check(fs.realpathSync.native(journal) === journal && fs.lstatSync(journal).isFile());
    if (target !== "launch") {
      const waits: string[] = JSON.parse(result.LLV_CPU_WAIT_ROOTS!);
      const inherited: string[] = JSON.parse(initial.env.LLV_CPU_WAIT_ROOTS ?? "[]");
      check(Array.isArray(waits) && waits.length === inherited.length + 1
        && inherited.every((parent, i) => parent === waits[i]));
      for (const wait of waits) {
        check(path.dirname(wait) === path.join(initial.env.LLV_ISOLATED_MACHINE_HOME!, ".cache/delegatus-cpu")
          && path.basename(wait).startsWith("budget-"));
        directory(wait, true);
      }
      if (result.LLV_GATE_SLOT_LEASE || result.LLV_GATE_SLOT_BROKER) {
        const lease = JSON.parse(result.LLV_GATE_SLOT_LEASE!);
        check(/^\/var\/tmp\/llv-heavy-gate\.slot[1-9]\d*\.lock$/.test(lease.slot) && fs.realpathSync.native(lease.slot) === lease.slot);
        check(result.LLV_GATE_SLOT_BROKER === broker || (result.LLV_GATE_SLOT_BROKER === initial.env.LLV_GATE_SLOT_BROKER
          && result.LLV_GATE_SLOT_LEASE === initial.env.LLV_GATE_SLOT_LEASE));
      }
      if (service) {
        check(result.LLV_OWNED_TEST_RUN_CGROUP && fs.readFileSync("/proc/self/cgroup", "utf8").split("\n")
          .includes("0::" + result.LLV_OWNED_TEST_RUN_CGROUP));
      } else check(!result.INVOCATION_ID && !result.LLV_OWNED_TEST_RUN_CGROUP);
    }
    return result;
  });
}

// Keep the admitted PID under the original broker, deadline and guardian.
// Only the initial preload requests a restart. No mismatch grants a retry.
// The restarted owned runner replaces itself before opening another broker.
export function restartIsolatedTest() {
  if (!initial || initial.phase === "test") return;
  guard("restart forward", () => {
    const first = initial.phase === "initial";
    check(first || initial.phase === "restart");
    const argv = fs.readFileSync("/proc/self/cmdline", "utf8").split("\0").slice(0, -1);
    const runner = path.join(source, "scripts/owned-runner.ts");
    const flags = ["--no-env-file", "--preload", path.join(source, "scripts/isolated-entry.ts")];
    const head = first ? [process.execPath, "test", ...flags] : [process.execPath, ...flags, runner];
    check(head.every((value, i) => argv[i] === value));
    const tail = argv.slice(head.length);
    const command = first ? [runner, process.execPath, "test", ...tail] : tail;
    const prefix = isolatedExec(first ? "restart" : "test");
    const env = project(process.env, []);
    check(process.execve);
    process.execve(prefix[0]!, [...prefix, ...command], env);
  });
}

export function prepareFixtures(root: string) {
  if (!initial) return;
  return guard("fixture environment", () => {
    check(initial.phase === "test");
    checkHomes(process.env, root, path.join(root, "xdg_cache_home"));
    check(process.env.TMPDIR === root && process.env.GIT_CONFIG_GLOBAL === path.join(root, "home/.gitconfig")
      && process.env.GIT_TEMPLATE_DIR === path.join(root, "git-template") && process.env.GIT_CONFIG_NOSYSTEM === "1"
      && process.env.LLV_GATE_EXECUTION === "local");
    directory(process.env.GIT_TEMPLATE_DIR!, true);
    const candidate: Environment = { ...process.env };
    if (ready) {
      for (const key of fixtureDrop) {
        check(!Object.hasOwn(candidate, key));
        if (initial.env[key]) candidate[key] = initial.env[key];
      }
      for (const key of ["LLV_AGENT_CPU", "LLV_CPU_PRESSURE"]) {
        check(candidate[key] === "off");
        delete candidate[key];
      }
    }
    project(candidate, [...homeFields, ...aliases, "LLV_TEST_STARTUP_HOME", "TMPDIR",
      "GIT_CONFIG_GLOBAL", "GIT_TEMPLATE_DIR", "GIT_CONFIG_NOSYSTEM", "LLV_GATE_EXECUTION"]);
    ready = { ...process.env };
    if (initial.env.LLV_OWNED_TEST_RUN_CGROUP) return;
    // The portable ledger guardian needs the checked startup environment,
    // never a reusable PID grant or a partially initialized fixture home.
    return { prefix: isolatedExec("guardian"),
      env: project(initial.env, [], [...testProof, "LLV_CHECK_ENTRY_SUPERVISOR"]) };
  });
}

export function finishFixtures(cpuDisabled = false) {
  if (!initial) return;
  guard("test ready", () => {
    check(ready);
    const expected = { ...ready };
    const owner = JSON.parse(process.env.LLV_FIXTURE_PARENT_IDENTITY!);
    check(owner.pid === process.pid && owner.startIdentity && owner.bootEpoch);
    expected.LLV_FIXTURE_PARENT_IDENTITY = process.env.LLV_FIXTURE_PARENT_IDENTITY;
    if (cpuDisabled) Object.assign(expected, { LLV_AGENT_CPU: "off", LLV_CPU_PRESSURE: "off" });
    same(process.env, expected);
    for (const key of fixtureDrop) delete process.env[key];
    ready = { ...process.env };
  });
}
