import { materializeStructuredHostAccess } from "../src/lib/runtime/structuredSpawn";
import { readAttemptCheckTiming } from "../src/lib/runtime/attemptCheckTiming";
import { reportCpuWait, cpuInheritedWaitMs } from "../src/lib/runtime/cpuAdmissionBudget";
import { afterEach, expect, spyOn, test } from "bun:test";
import { z } from "zod";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { waitForGateCompletion, gateSnapshot, logTail, waitForGate, closedQueueSpans } from "./gate-wait";
import { bindGateCheckRoot, runGateCheckTool } from "../src/lib/runtime/gateCheckTool";
import { GATE_CHECK_LAUNCH_ROOT_ENV, GATE_CHECK_ROOT_ENV, GATE_CHECK_ROOT_IDENTITY_ENV, recorderGatePaths } from "../src/lib/runtime/gateCheckRecord";
import { cpuOwnerIdentity } from "../src/lib/runtime/signalSandboxContext";
import { checkEnvironment } from "./gate-cache";
import { isolatedEnvironment } from "./local-gate";
import { withoutInheritedGate } from "../src/lib/testing/inheritedGateEnv";
import { signalFixtureIdentity, stopFixtureIdentity, stopFixtureProcess } from "../src/lib/testing/fixtureProcess";
import { buildManifest, digest, writeEnvelope, readEnvelope, terminalSchema, descriptorSchema, reportSchema, physical } from "../src/lib/recordedChecks/wire";
import { GATE_TERMINAL_FILE, claimGatePhase, gateTerminalBinding, recordGateManagerFailure } from "../src/lib/runtime/gateTerminal";

const roots: string[] = [];
const children: ChildProcess[] = [];
afterEach(async () => {
  for (const child of children.splice(0)) await stopFixtureProcess(child);
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gate-wait-test-")); roots.push(root);
  const log = path.join(root, "check.log"), dir = `${log}.gate`;
  return { root, log, dir };
}
function ticket(f: ReturnType<typeof fixture>, text = "") {
  fs.mkdirSync(f.dir);
  fs.writeFileSync(f.log, text);
  fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify(cpuOwnerIdentity(process.pid)));
}
function complete(dir: string, code: number) {
  fs.writeFileSync(path.join(dir, "exit.tmp"), `${code}\n`);
  fs.renameSync(path.join(dir, "exit.tmp"), path.join(dir, "exit"));
}
const terminalRecord = (dir: string) => path.join(dir, GATE_TERMINAL_FILE, "record.json");
function writeTerminal(dir: string, value: unknown) {
  fs.mkdirSync(path.join(dir, GATE_TERMINAL_FILE), { recursive: true, mode: 0o700 });
  writeEnvelope(terminalRecord(dir), value);
}
const nativeReservationSchema = z.object({
  runId: z.string().regex(/^[a-f0-9]{64}$/), ticketDigest: z.string().regex(/^[a-f0-9]{64}$/),
  unit: z.string().regex(/^delegatus-gate-[a-f0-9-]{36}\.service$/),
}).strict();
const nativeInvocationSchema = nativeReservationSchema.extend({
  invocation: z.string().regex(/^[a-f0-9]{32}$/), cgroup: z.string().min(1),
}).strict();
function nativeGateUnit(serviceValue: unknown, invocationValue: unknown, expectedRunId: string): string | null {
  const service = nativeReservationSchema.safeParse(serviceValue);
  const invocation = nativeInvocationSchema.safeParse(invocationValue);
  if (!service.success || !invocation.success || service.data.runId !== expectedRunId
    || invocation.data.runId !== expectedRunId || invocation.data.unit !== service.data.unit
    || invocation.data.ticketDigest !== service.data.ticketDigest) return null;
  return service.data.unit;
}
function signalNativeGateMain(env: NodeJS.ProcessEnv, serviceValue: unknown, invocationValue: unknown,
  runId: string, signal: "SIGTERM" | "SIGINT") {
  const unit = nativeGateUnit(serviceValue, invocationValue, runId);
  if (!unit) throw new Error("native gate reservation does not match the recorded invocation");
  function systemctl(...args: string[]) {
    const result = spawnSync("systemctl", ["--user", ...args], { env, encoding: "utf8", timeout: 5000 });
    if (result.status !== 0) throw new Error(
      `systemctl --user ${args.join(" ")} failed (${result.status ?? result.signal}): ${result.error?.message ?? result.stderr.trim()}`);
    return result.stdout.trim();
  }
  const active = systemctl("show", "--property=InvocationID", "--value", unit);
  const expected = nativeInvocationSchema.parse(invocationValue).invocation;
  if (active !== expected) throw new Error(`systemctl reported invocation ${active} for ${unit}, expected ${expected}`);
  systemctl("kill", "--signal=" + signal, "--kill-whom=main", unit);
}
function killRecordedWrapper(identity: Parameters<typeof signalFixtureIdentity>[0]): boolean {
  return signalFixtureIdentity(identity, "SIGKILL");
}
const wrapper = path.join(import.meta.dir, "gate-slot.sh");
const cli = (log: string, seconds = "0", env = process.env) => spawnSync("/bin/bash", [wrapper, "--wait", log, seconds], {
  env: { ...env, LLV_GATE_BUN: process.execPath }, encoding: "utf8", timeout: 10_000,
});

test("finished gates return the persisted exit and tail in fresh waiter processes", () => {
  const f = fixture(); ticket(f, "test output\n"); complete(f.dir, 37);
  // A finished ticket stays readable after its recorder has exited.
  fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify({ pid: 1, startIdentity: "ended", bootEpoch: "old" }));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = cli(f.log);
    expect(result.status).toBe(37);
    expect(result.stdout).toBe('gate-slot: finished exit=37 | tail="test output"\n');
    expect(result.stderr).toBe("");
  }
});

test("queued deadline includes the latest position and reason; a later wait observes completion", async () => {
  const f = fixture();
  ticket(f, "gate-slot: Waiting for the CPU queue · 3rd · normal priority\ngate-slot: Waiting for measured CPU pressure · 2nd in CPU queue\n");
  const result = await waitForGate(f.log, 1);
  expect(result.state).toBe("queued position=2 reason=Waiting for measured CPU pressure · 2nd in CPU queue");
  expect(result.code).toBe(124);
  expect(fs.existsSync(path.join(f.dir, "exit"))).toBe(false);
  const resumed = waitForGate(f.log, 10_000);
  fs.writeFileSync(path.join(f.dir, "running"), "running\n");
  fs.appendFileSync(f.log, "done\n"); complete(f.dir, 0);
  expect(await resumed).toEqual({ state: "finished exit=0", code: 0, tail: `${result.tail}\ndone` });
});

test("a running deadline leaves the run intact and another process resumes the same wait", async () => {
  const f = fixture(); ticket(f, "working\n"); fs.writeFileSync(path.join(f.dir, "running"), "running\n");
  const result = cli(f.log, "0.001");
  expect(result.status).toBe(124);
  expect(result.stdout).toBe('gate-slot: running | tail="working"\n');
  expect(fs.existsSync(path.join(f.dir, "exit"))).toBe(false);
  const resumed = waitForGate(f.log, 10_000); complete(f.dir, 23);
  expect((await resumed).code).toBe(23);
});

test("unknown logs and lost or malformed records refuse with their cause", async () => {
  const f = fixture();
  const unknown = cli(f.log);
  expect(unknown.status).toBe(2); expect(unknown.stderr).toContain("unknown gate log");
  ticket(f);
  fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify({ pid: 1, startIdentity: "ended", bootEpoch: "old" }));
  await expect(waitForGate(f.log)).rejects.toThrow("ownership unavailable");
  fs.writeFileSync(path.join(f.dir, "exit"), "partial");
  await expect(waitForGate(f.log)).rejects.toThrow("invalid gate exit record");
});

test("completion before subscription and during a wait both settle", async () => {
  const f = fixture(); ticket(f);
  const waiting = waitForGate(f.log); complete(f.dir, 0);
  expect((await waiting).code).toBe(0);
  expect((await waitForGate(f.log)).code).toBe(0);
});

test("a wrapper exit waits for its reserved service's delayed terminal receipt", async () => {
  const f = fixture(); ticket(f);
  const recorder = cpuOwnerIdentity(process.pid);
  const ticketRecord = { runId: "a".repeat(64), log: f.log, rootDirectoryIdentity: physical(f.root), recorder,
    directoryIdentity: physical(f.dir), deadlineUptimeMs: 60_000, terminalVersion: 1 as const };
  writeEnvelope(path.join(f.dir, "completion.json"), ticketRecord);
  const binding = gateTerminalBinding(f.dir, ticketRecord);
  const unit = `delegatus-gate-${crypto.randomUUID()}.service`;
  const reservation = { runId: ticketRecord.runId, ticketDigest: binding.ticketDigest, unit };
  const invocation = { ...reservation, invocation: "b".repeat(32), cgroup: `/delegatus-agents-work.slice/${unit}` };
  writeEnvelope(path.join(f.dir, "gate-service.json"), reservation);
  writeEnvelope(path.join(f.dir, "gate-invocation.json"), invocation);
  complete(f.dir, 0);

  expect(gateSnapshot(f.log)).toMatchObject({ state: "awaiting terminal receipt", outcome: "unknown" });
  const waiting = waitForGate(f.log, 5_000);
  setTimeout(() => writeTerminal(f.dir, {
    version: 1, runId: ticketRecord.runId, ticketDigest: binding.ticketDigest,
    service: { ...invocation, result: "exit-code", status: { exit: 37, signal: null } },
    command: { exit: 37, signal: null }, stop: null, cleanup: "confirmed", runnerExit: null, recorderLost: false,
  }), 25);
  await expect(waiting).resolves.toMatchObject({ state: "finished exit=37", code: 37,
    evidence: { command: { exit: 37, signal: null }, cleanup: "confirmed" } });
});

test("synthetic wrapper 124 preserves explicit unknown command status while a genuine 124 stays known", () => {
  for (const known of [false, true]) {
    const f = fixture(); ticket(f);
    const ticketRecord = { runId: (known ? "d" : "c").repeat(64), log: f.log, rootDirectoryIdentity: physical(f.root),
      recorder: cpuOwnerIdentity(process.pid), directoryIdentity: physical(f.dir), deadlineUptimeMs: 60_000, terminalVersion: 1 as const };
    writeEnvelope(path.join(f.dir, "completion.json"), ticketRecord);
    const binding = gateTerminalBinding(f.dir, ticketRecord);
    const unit = `delegatus-gate-${crypto.randomUUID()}.service`;
    const reservation = { runId: ticketRecord.runId, ticketDigest: binding.ticketDigest, unit };
    const invocation = { ...reservation, invocation: (known ? "e" : "f").repeat(32), cgroup: `/delegatus-agents-work.slice/${unit}` };
    writeEnvelope(path.join(f.dir, "gate-service.json"), reservation);
    writeEnvelope(path.join(f.dir, "gate-invocation.json"), invocation);
    writeTerminal(f.dir, { version: 1, runId: ticketRecord.runId, ticketDigest: binding.ticketDigest,
      service: { ...invocation, result: "exit-code", status: { exit: 124, signal: null } },
      command: { exit: known ? 124 : null, signal: null }, stop: null, cleanup: "confirmed", runnerExit: null, recorderLost: false });
    complete(f.dir, 124);
    const result = gateSnapshot(f.log);
    if (known) expect(result).toMatchObject({ state: "finished exit=124", code: 124 });
    else expect(result).toMatchObject({ state: "finished outcome=unknown", code: 124, outcome: "unknown",
      reason: "gate terminal status unknown (service result: exit-code)" });
  }
});

test("bundled wait tooling reads a completed run without source-tree imports", async () => {
  const f = fixture(); ticket(f, "bundled\n"); complete(f.dir, 0);
  const outdir = path.join(f.root, "packed");
  const bundle = await Bun.build({ entrypoints: [path.join(import.meta.dir, "gate-wait.ts")], target: "bun", format: "esm", outdir });
  expect(bundle.success).toBe(true);
  fs.copyFileSync(wrapper, path.join(outdir, "gate-slot.sh"));
  // The shipped build keeps the .ts name beside the shell wrapper.
  fs.renameSync(path.join(outdir, "gate-wait.js"), path.join(outdir, "gate-wait.ts"));
  const result = spawnSync("/bin/bash", [path.join(outdir, "gate-slot.sh"), "--wait", f.log], {
    env: { ...process.env, LLV_GATE_BUN: process.execPath }, encoding: "utf8", timeout: 10_000,
  });
  expect(result.status).toBe(0);
  expect(result.stdout).toBe('gate-slot: finished exit=0 | tail="bundled"\n');
  expect(result.stderr).toBe("");
});

test("tail reads are bounded by bytes and lines, and stay on one output line", () => {
  const f = fixture(); ticket(f, `${"x".repeat(50_000)}\n${Array.from({ length: 25 }, (_, i) => `line ${i}`).join("\n")}\n`);
  complete(f.dir, 0);
  expect(logTail(f.log)).toBe(Array.from({ length: 20 }, (_, i) => `line ${i + 5}`).join("\n"));
  expect(cli(f.log).stdout.trim().split("\n")).toHaveLength(1);
  fs.writeFileSync(f.log, "z".repeat(50_000));
  expect(Buffer.byteLength(logTail(f.log))).toBe(16_384);
});

test.each(["-1", "NaN", "Infinity", "2147484"])("invalid wait deadline %s refuses", seconds => {
  const f = fixture(); ticket(f); const result = cli(f.log, seconds);
  expect(result.status).toBe(2); expect(result.stderr).toContain("invalid wait deadline");
});

test.each(["540.001", "541", "600", "601"])("custom wait deadline %s above the engine-safe ceiling refuses on a live ticket", seconds => {
  const f = fixture(); ticket(f, "queued\n");
  const before = gateSnapshot(f.log);
  const result = cli(f.log, seconds);
  expect(result.error).toBeUndefined();
  expect(result.signal).toBeNull();
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("invalid wait deadline");
  expect(result.stdout).toBe("");
  expect(gateSnapshot(f.log)).toEqual(before);
});

test.each([-1, NaN, Infinity, 540_001, 541_000, 600_000, 601_000, 2_147_483_648])("the wait API rejects invalid deadline %i even for a finished ticket", async ms => {
  const f = fixture(); ticket(f); complete(f.dir, 0);
  await expect(waitForGate(f.log, ms)).rejects.toThrow("invalid wait deadline");
});

test("the nine-minute ceiling is inclusive through the CLI and wait API", async () => {
  const f = fixture(); ticket(f, "done\n"); complete(f.dir, 17);
  expect((await waitForGate(f.log, 540_000)).code).toBe(17);
  const result = cli(f.log, "540");
  expect(result.status).toBe(17);
  expect(result.stdout).toBe('gate-slot: finished exit=17 | tail="done"\n');
  expect(result.stderr).toBe("");
});

/** Register before observing, with an independent setup deadline. */
async function observe(root: string, ready: () => boolean) {
  await new Promise<void>((resolve, reject) => {
    const watcher = fs.watch(root, () => check());
    const timer = setTimeout(() => finish(new Error("fixture readiness deadline")), 10_000);
    const finish = (error?: Error) => { clearTimeout(timer); watcher.close(); if (error) reject(error); else resolve(); };
    const check = () => { if (ready()) finish(); };
    watcher.on("error", finish); check();
  });
}
function background(args: string[], env: NodeJS.ProcessEnv, cwd?: string) {
  const child = spawn("/bin/bash", [wrapper, ...args], { env, cwd, stdio: ["ignore", "pipe", "pipe"] }); children.push(child);
  let stdout = "", stderr = "";
  let started!: () => void;
  const ticketReady = new Promise<void>(resolve => { started = resolve; });
  child.stdout!.on("data", data => { stdout += data; if (stdout.includes("recording started")) started(); }); child.stderr!.on("data", data => { stderr += data; });
  const closed = new Promise<number | null>((resolve, reject) => { child.once("error", reject); child.once("close", resolve); });
  return { child, closed, ticketReady, output: () => ({ stdout, stderr }) };
}

function portableEnvironment(f: ReturnType<typeof fixture>) {
  const env = withoutInheritedGate(isolatedEnvironment(f.root, checkEnvironment(process.env)));
  const bin = path.join(f.root, "bin"); fs.mkdirSync(bin);
  // The fixture owns its one slot and queue. No real systemd service or live state.
  for (const name of ["bash", "date", "mkdir", "flock", "sleep", "dirname", "mktemp", "ln", "touch", "rm", "which", "true"]) {
    fs.symlinkSync(`/usr/bin/${name}`, path.join(bin, name));
  }
  Object.assign(env, { TMPDIR: f.root, PATH: bin, LLV_GATE_BUN: process.execPath, LLV_GATE_LOCK_DIR: f.root,
    LLV_GATE_SLOTS: "1", LLV_GATE_POLL_SECONDS: "0.02", DELEGATUS_CPU_PRESSURE: "off", DELEGATUS_AGENT_CPU: "off" });
  env[GATE_CHECK_ROOT_ENV] = f.root;
  env[GATE_CHECK_LAUNCH_ROOT_ENV] = f.root;
  env[GATE_CHECK_ROOT_IDENTITY_ENV] = physical(f.root);
  return env;
}

test.skipIf(process.platform !== "linux")("demonstration: a real queued gate finishes in two wait calls, including a fresh waiter", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock); const lockClosed = once(lock, "close");
  await once(lock.stdout!, "data");
  const recording = background(["--record", f.log, "/bin/bash", "-c", 'printf "done\\n"; exit 17'], env);
  await once(recording.child.stdout!, "data");
  expect(recording.output().stdout).toStartWith("gate-slot: recording started\n");
  await observe(f.root, () => fs.readFileSync(f.log, "utf8").includes("gate-slot: Waiting"));
  // The recorder persists the reason even when unrelated diagnostics fill
  // the tail. Observe that checkpoint before adding the noise.
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, "queued")));
  fs.appendFileSync(f.log, "diagnostic\n".repeat(50));
  const first = cli(f.log, "0.001", env);
  expect(first.status).toBe(124); expect(first.stdout).toContain("gate-slot: queued position=1 reason=Waiting");
  expect(first.stdout).toMatch(/(?:\d+(?:st|nd|rd|th)|all 1 busy)/);
  const second = background(["--wait", f.log, "10"], env);
  lock.stdin!.end("release\n"); await lockClosed;
  expect(await second.closed).toBe(17);
  expect(await recording.closed).toBe(17);
  expect(second.output().stdout).toContain("gate-slot: finished exit=17");
  expect(gateSnapshot(f.log).tail).toContain("done");
  // A duplicate recording never overwrites either the result or log.
  const original = fs.readFileSync(f.log, "utf8");
  const duplicate = background(["--record", f.log, "/bin/true"], env);
  expect(await duplicate.closed).toBe(2); expect(fs.readFileSync(f.log, "utf8")).toBe(original);
}, 30_000);

test.skipIf(process.platform !== "linux")("one native completion hold spans queue, progress and nonzero exit without model polls", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock); const lockClosed = once(lock, "close");
  await once(lock.stdout!, "data");
  const recording = background(["--record", f.log, "/bin/bash", "-c", 'printf "done\\n"; exit 37'], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(runId).toHaveLength(64);
  let settled = false;
  const held = runGateCheckTool({ runId, log: path.join(f.root, "wrong/check.log"), reason: "queued recorded check" },
    bindGateCheckRoot(f.root), new AbortController().signal).then(result => { settled = true; return result; });
  for (let i = 0; i < 100; i++) fs.appendFileSync(f.log, `progress ${i}\n`);
  await Promise.resolve();
  expect(settled).toBe(false);
  lock.stdin!.end("release\n"); await lockClosed;
  expect(await recording.closed).toBe(37);
  const answer = await held;
  expect(answer.success).toBe(true);
  expect(JSON.parse(answer.contentItems[0].text)).toMatchObject({ terminal: true, code: 37, runId });
  // A second reader sees the durable result after its recorder exits.
  expect((await waitForGateCompletion(f.log)).code).toBe(37);
}, 30_000);

test("an unregistered gate cannot supply a completion result", async () => {
  const f = fixture(); ticket(f);
  await expect(waitForGateCompletion(f.log)).rejects.toThrow();
});

test.skipIf(process.platform !== "linux")("a real recorder's run id survives wrong and omitted paths in fresh readers", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const recording = background(["--record", f.log, "/bin/bash", "-c", "exit 37"], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(runId).toHaveLength(64);
  expect(await recording.closed).toBe(37);
  const reader = path.join(f.root, "reader.ts");
  fs.writeFileSync(reader, `import { bindGateCheckRoot, runGateCheckTool } from ${JSON.stringify(path.join(import.meta.dir, "../src/lib/runtime/gateCheckTool.ts"))};
const [root, runId, log] = process.argv.slice(2);
console.log(JSON.stringify(await runGateCheckTool({ runId, ...(log ? { log } : {}), reason: "persisted check" }, bindGateCheckRoot(root), new AbortController().signal)));`);
  for (const log of [f.log, path.join(f.root, "missing/check.log"), undefined]) {
    const result = spawnSync(process.execPath, [reader, f.root, runId!, ...(log ? [log] : [])], { env, encoding: "utf8", timeout: 10_000 });
    expect(result.status).toBe(0);
    const answer = JSON.parse(result.stdout);
    expect(answer.success).toBe(true);
    expect(JSON.parse(answer.contentItems[0].text)).toMatchObject({ terminal: true, code: 37, runId });
  }
  const foreign = fixture();
  expect((await runGateCheckTool({ runId, log: f.log, reason: "foreign run" }, bindGateCheckRoot(foreign.root), new AbortController().signal)).success).toBe(false);
}, 30_000);

test.skipIf(process.platform !== "linux")("nested check TMPDIR publishes its run under the native launch root", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const nestedTmp = path.join(f.root, "nested-tmp"); fs.mkdirSync(nestedTmp);
  env.TMPDIR = nestedTmp;
  env[GATE_CHECK_ROOT_ENV] = f.root;
  env[GATE_CHECK_ROOT_IDENTITY_ENV] = physical(f.root);
  const log = path.join(nestedTmp, "nested-check.log");
  const recording = background(["--record", log, "/bin/bash", "-c", "exit 37"], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(runId).toHaveLength(64);
  expect(await recording.closed).toBe(37);
  expect(fs.existsSync(path.join(f.root, ".gate-runs", `${runId}.json`))).toBe(true);
  expect(fs.existsSync(path.join(nestedTmp, ".gate-runs", `${runId}.json`))).toBe(false);

  const binding = bindGateCheckRoot(f.root);
  for (const logHint of [path.join(f.root, "wrong/check.log"), undefined]) {
    const result = await runGateCheckTool({ runId, ...(logHint ? { log: logHint } : {}), reason: "nested TMPDIR check" }, binding, new AbortController().signal);
    expect(result.success).toBe(true);
    expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: true, code: 37, runId });
  }
  const foreign = fixture();
  expect((await runGateCheckTool({ runId, reason: "foreign nested run" }, bindGateCheckRoot(foreign.root), new AbortController().signal)).success).toBe(false);
}, 30_000);

test.each(["outside", "indirect", "linked-file", "dangling-link", "missing-parent", "standalone", "index-link"])("a recorder refuses %s before starting the command", async fault => {
  const f = fixture(), other = fixture(), env = portableEnvironment(f);
  const marker = path.join(f.root, "command-started");
  let log = f.log;
  if (fault === "outside" || fault === "standalone") log = other.log;
  if (fault === "missing-parent") log = path.join(other.root, "absent/check.log");
  if (fault === "indirect") { fs.symlinkSync(other.root, path.join(f.root, "indirect"), "dir"); log = path.join(f.root, "indirect/check.log"); }
  if (fault === "linked-file" || fault === "dangling-link") {
    const nested = path.join(f.root, "nested"); fs.mkdirSync(nested);
    if (fault === "linked-file") fs.writeFileSync(other.log, "existing external target\n");
    log = path.join(nested, "check.log"); fs.symlinkSync(other.log, log);
  }
  if (fault === "index-link") fs.symlinkSync(other.root, path.join(f.root, ".gate-runs"), "dir");
  if (fault === "standalone" || fault === "dangling-link") {
    const alias = path.join(other.root, "allowed");
    fs.symlinkSync(f.root, alias, "dir");
    env.TMPDIR = alias;
    env[GATE_CHECK_ROOT_ENV] = env[GATE_CHECK_LAUNCH_ROOT_ENV] = env[GATE_CHECK_ROOT_IDENTITY_ENV] = undefined;
  }
  const recording = background(["--record", log, "/usr/bin/touch", marker], env);
  expect(await recording.closed).toBe(2);
  expect(recording.output().stdout).not.toContain("recording started");
  expect(fs.existsSync(marker)).toBe(false);
  if (fault !== "index-link") {
    expect(recording.output().stderr).toContain(`resolvedRoot=${JSON.stringify(fs.realpathSync(f.root))}`);
    for (const entry of [`${log}.gate`, path.join(f.root, ".gate-runs"), path.join(other.root, ".gate-runs")]) {
      expect(fs.existsSync(entry)).toBe(false);
    }
    if (fault === "linked-file" || fault === "dangling-link") expect(fs.readlinkSync(log)).toBe(other.log);
    if (fault === "dangling-link") expect(fs.existsSync(other.log)).toBe(false);
  }
});

test("recorder path validation accepts a log symlink to a file within its root", () => {
  const f = fixture(), log = path.join(f.root, "linked.log");
  fs.writeFileSync(f.log, "existing in-root target\n");
  fs.symlinkSync(f.log, log);
  const root = fs.realpathSync(f.root);
  expect(recorderGatePaths(log, f.root, {})).toEqual({ root, log: path.join(root, "linked.log") });
});

test.skipIf(process.platform !== "linux")("a moved launch root replaced by its old-path symlink refuses before dispatch", () => {
  const f = fixture(), env = portableEnvironment(f);
  env.LLV_GATE_RUNNER = "off";
  const retained = `${f.root}.retained`, marker = `${f.root}.marker`;
  roots.push(retained, marker);
  fs.renameSync(f.root, retained);
  fs.symlinkSync(retained, f.root, "dir");

  const result = spawnSync("/bin/bash", [wrapper, "--record", path.join(f.root, "check.log"),
    "/bin/bash", "-c", 'touch "$1"; exit 37', "fixture", marker], {
    env: { ...env, MARKER: marker }, encoding: "utf8", timeout: 10_000,
  });
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("gate launch root identity changed");
  expect(result.stdout).not.toContain("recording started");
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(path.join(retained, "check.log"))).toBe(false);
  expect(fs.existsSync(path.join(retained, "check.log.gate"))).toBe(false);
});

test.skipIf(process.platform !== "linux")("a running record forwards cancellation and publishes only after gate cleanup", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const ready = path.join(f.root, "ready"), cleaned = path.join(f.root, "cleaned");
  const command = 'const fs = require("node:fs"); process.on("SIGTERM", () => { fs.writeFileSync(process.argv[2], "clean"); process.exit(0); }); fs.writeFileSync(process.argv[1], "ready"); setInterval(() => {}, 1000);';
  const recording = background(["--record", f.log, process.execPath, "-e", command, ready, cleaned], env);
  await observe(f.root, () => fs.existsSync(ready));
  const first = cli(f.log, "0.001", env);
  expect(first.status).toBe(124); expect(first.stdout).toContain("gate-slot: running");
  const waiting = background(["--wait", f.log, "10"], env);
  recording.child.kill("SIGTERM");
  expect(await waiting.closed).toBe(143);
  expect(waiting.output().stdout).toContain("finished exit=143");
  expect(await recording.closed).toBe(143);
  expect(fs.readFileSync(cleaned, "utf8")).toBe("clean");
}, 30_000);

test("recording refuses an existing caller log without leaving a ticket", async () => {
  const f = fixture(); fs.writeFileSync(f.log, "keep\n");
  const result = background(["--record", f.log, "/bin/true"], {
    ...checkEnvironment(process.env), TMPDIR: f.root, LLV_GATE_BUN: process.execPath,
    [GATE_CHECK_ROOT_ENV]: undefined, [GATE_CHECK_LAUNCH_ROOT_ENV]: undefined, [GATE_CHECK_ROOT_IDENTITY_ENV]: undefined,
  });
  expect(await result.closed).toBe(2);
  expect(result.output().stderr).toContain("EEXIST");
  expect(fs.readFileSync(f.log, "utf8")).toBe("keep\n");
  expect(fs.existsSync(f.dir)).toBe(false);
});

test("a gate refused before admission still publishes its exit for later waits", async () => {
  const f = fixture();
  const result = background(["--record", f.log, "/bin/true"], { ...portableEnvironment(f), LLV_GATE_SLOTS: "0" });
  expect(await result.closed).toBe(2);
  expect(gateSnapshot(f.log)).toMatchObject({ state: "finished exit=2", code: 2, tail: "LLV_GATE_SLOTS must be a positive integer",
    evidence: { command: { exit: null, signal: null }, cleanup: "confirmed", runnerExit: 2 } });
  expect(fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE))).toBe(true);
  expect(cli(f.log).status).toBe(2);
});

test("manager absence and transport loss retain unknown evidence through the production settlement helper", () => {
  const f = fixture(); ticket(f);
  const ticketRecord = { runId: "b".repeat(64), log: f.log, rootDirectoryIdentity: physical(f.root), recorder: cpuOwnerIdentity(process.pid),
    directoryIdentity: physical(f.dir), deadlineUptimeMs: 60_000, terminalVersion: 1 as const };
  writeEnvelope(path.join(f.dir, "completion.json"), ticketRecord);
  const binding = gateTerminalBinding(f.dir, ticketRecord);
  const unit = `delegatus-gate-${crypto.randomUUID()}.service`;
  writeEnvelope(path.join(f.dir, "gate-service.json"), { runId: ticketRecord.runId, ticketDigest: binding.ticketDigest, unit });
  expect(recordGateManagerFailure(binding, 2, "present")).toBe(false);
  expect(fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE))).toBe(false);
  expect(recordGateManagerFailure(binding, 2, "absent")).toBe(true);
  complete(f.dir, 2);
  const result = cli(f.log);
  expect(result.status).toBe(124);
  expect(result.stdout).toContain("finished outcome=unknown");
  expect(gateSnapshot(f.log)).toMatchObject({ state: "finished outcome=unknown", code: 124, outcome: "unknown",
    evidence: { admission: "unknown", managerState: "absent", service: null,
      command: { exit: null, signal: null }, cleanup: "unknown", runnerExit: 2 } });
  expect(fs.statSync(terminalRecord(f.dir)).nlink).toBe(1);

  const lost = fixture(); ticket(lost);
  const lostTicket = { ...ticketRecord, runId: "c".repeat(64), log: lost.log,
    rootDirectoryIdentity: physical(lost.root), directoryIdentity: physical(lost.dir) };
  writeEnvelope(path.join(lost.dir, "completion.json"), lostTicket);
  const lostBinding = gateTerminalBinding(lost.dir, lostTicket);
  writeEnvelope(path.join(lost.dir, "gate-service.json"), { runId: lostTicket.runId, ticketDigest: lostBinding.ticketDigest, unit });
  expect(recordGateManagerFailure(lostBinding, 137, "unknown")).toBe(true);
  complete(lost.dir, 137);
  expect(gateSnapshot(lost.log)).toMatchObject({ state: "finished outcome=unknown",
    evidence: { admission: "unknown", managerState: "unknown", runnerExit: 137, cleanup: "unknown" } });
});

test("the queued custodian and dispatcher have one atomic phase winner", () => {
  for (const [first, second] of [["closed", "dispatch"], ["dispatch", "closed"]] as const) {
    const f = fixture(); ticket(f);
    const owner = readEnvelope(path.join(f.dir, "owner.json"));
    const completion = { runId: "a".repeat(64), log: f.log, rootDirectoryIdentity: physical(f.root), recorder: owner,
      directoryIdentity: physical(f.dir), deadlineUptimeMs: 60_000, terminalVersion: 1 as const };
    writeEnvelope(path.join(f.dir, "completion.json"), completion);
    const binding = gateTerminalBinding(f.dir, completion);
    expect(claimGatePhase(binding, first)).toBe(true);
    expect(claimGatePhase(binding, second)).toBe(false);
    expect(fs.readFileSync(path.join(f.dir, "gate-phase"), "utf8")).toBe(first + "\n");
  }
});

test("fixture signaling rejects zero, mismatched and stale process identities", () => {
  let delivered = 0;
  const send = () => { delivered++; return true as const; };
  const current = cpuOwnerIdentity(process.pid);
  expect(signalFixtureIdentity({ ...current, pid: 0 }, "SIGTERM", send)).toBe(false);
  expect(signalFixtureIdentity({ ...current, startIdentity: "mismatched" }, "SIGTERM", send)).toBe(false);
  expect(signalFixtureIdentity({ ...current, bootEpoch: "stale-boot" }, "SIGINT", send)).toBe(false);
  expect(delivered).toBe(0);
});

test.skipIf(process.platform !== "linux")("a detached custodian records queued owner loss once without dispatch", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock); await once(lock.stdout!, "data");
  const command = path.join(f.root, "executions");
  const recording = background(["--record", f.log, "/bin/bash", "-c", `echo run >> ${command}`], env);
  await recording.ticketReady;
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, "queued")));
  const waitOnly = readEnvelope(path.join(f.dir, "wait-only.json")) as { wrapper: Parameters<typeof stopFixtureIdentity>[0] };
  expect(killRecordedWrapper(waitOnly.wrapper)).toBe(true);
  recording.child.kill("SIGKILL");
  await recording.closed;
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE)));
  const receipt = fs.readFileSync(terminalRecord(f.dir));
  const result = await waitForGate(f.log, 1000);
  expect(result).toMatchObject({ state: "finished exit=137", outcome: "interrupted", reason: "managed stop: owner",
    evidence: { service: null, command: { exit: null, signal: null }, cleanup: "confirmed", recorderLost: true } });
  expect(fs.existsSync(path.join(f.dir, "gate-dispatched"))).toBe(false);
  expect(fs.existsSync(command)).toBe(false);
  expect(fs.readFileSync(terminalRecord(f.dir))).toEqual(receipt);
  lock.stdin!.end("release\n");
}, 30_000);

async function declaredRecording(f: ReturnType<typeof fixture>, env: NodeJS.ProcessEnv, deadlineMs: number, wallShift = 0) {
  const script = path.join(f.root, "command.ts"), declaration = path.join(f.root, "manifest.json");
  fs.writeFileSync(script, 'import fs from "node:fs";fs.appendFileSync(import.meta.dir+"/executions","run\\n");fs.writeFileSync(import.meta.dir+"/started","ready");await new Promise(()=>{fs.watch(import.meta.dir,()=>{})});');
  const manifest = await buildManifest({ executionEnvironment: {}, cwd: f.root, deadline: Date.now() + deadlineMs,
    executionMs: 60_000, selection: ["blocked-command"], configurationDigest: digest({ fixture: true }),
    roots: [{ directory: f.root, purpose: "evidence" }], inputs: [{ root: f.root, file: "command.ts" }],
    outputs: [{ root: f.root, file: "late.patch" }], completion: { root: f.root, file: "complete.json" } });
  writeEnvelope(declaration, manifest);
  if (wallShift) {
    const preload = path.join(f.root, "wall-clock.ts"), binary = path.join(f.root, "shifted-bun");
    fs.writeFileSync(preload, `const now = Date.now.bind(Date); Date.now = () => now() + ${wallShift};`);
    const quote = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    fs.writeFileSync(binary, `#!/bin/bash\nexec ${quote(process.execPath)} --preload ${quote(preload)} "$@"\n`, { mode: 0o700 });
    env = { ...env, LLV_GATE_BUN: binary };
  }
  return background(["--record", f.log, "--manifest", declaration, "--", process.execPath, script], env, f.root);
}

test.skipIf(process.platform !== "linux")("a declared queued cancellation retains the original deadline and no command exit", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock); await once(lock.stdout!, "data");
  const recording = await declaredRecording(f, env, 30_000);
  await observe(f.root, () => fs.existsSync(f.dir));
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, "queued")));
  recording.child.kill("SIGTERM");
  expect(await recording.closed, JSON.stringify(recording.output())).toBe(143);
  const terminal = terminalSchema.parse(readEnvelope(path.join(f.dir, "result.json")));
  expect(terminal.cancellation?.reason).toBe("SIGTERM");
  expect(terminal.report).toBeNull();
  expect(fs.existsSync(path.join(f.root, "executions"))).toBeFalse();
  expect(fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE))).toBeTrue();
  expect(fs.existsSync(path.join(f.dir, "gate-dispatched"))).toBeFalse();
  expect(gateSnapshot(f.log)).toMatchObject({ state: "finished exit=143", outcome: "interrupted", reason: "managed stop: SIGTERM",
    evidence: { command: { exit: null, signal: null }, cleanup: "confirmed" } });
}, 45_000);

test.skipIf(process.platform !== "linux")("the original custody deadline expires a queued record without dispatching its command", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock); await once(lock.stdout!, "data");
  const recording = await declaredRecording(f, env, 3000);
  await observe(f.root, () => fs.existsSync(f.dir));
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, "queued")));
  const descriptor = descriptorSchema.parse(readEnvelope(path.join(f.dir, "descriptor.json")));
  expect([124, 143]).toContain(await recording.closed ?? -1);
  const terminal = terminalSchema.parse(readEnvelope(path.join(f.dir, "result.json")));
  expect(terminal.cancellation?.reason).toBe("deadline");
  expect(terminal.descriptorDigest).toBe(descriptor.descriptorDigest);
  expect(terminal.report).toBeNull();
  expect(fs.existsSync(path.join(f.root, "executions"))).toBeFalse();
}, 45_000);

for (const shift of [-86_400_000, 86_400_000]) test.skipIf(process.platform !== "linux")(`a recorder wall-clock shift of ${shift} cannot renew or prematurely expire its original deadline`, async () => {
  const f = fixture(), env = portableEnvironment(f);
  const recording = await declaredRecording(f, env, 3000, shift);
  await observe(f.root, () => fs.existsSync(path.join(f.root, "started")));
  expect([124, 143]).toContain(await recording.closed ?? -1);
  const terminal = terminalSchema.parse(readEnvelope(path.join(f.dir, "result.json")));
  expect(terminal.cancellation?.reason).toBe("deadline");
  expect(terminal.report?.cleanup).toBe("confirmed");
  expect(fs.readFileSync(path.join(f.root, "executions"), "utf8")).toBe("run\n");
}, 45_000);

test.skipIf(process.platform !== "linux")("the original absolute deadline closes a running recorder with real command and cleanup evidence", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const recording = await declaredRecording(f, env, 3000);
  await observe(f.root, () => fs.existsSync(path.join(f.root, "started")));
  expect([124, 143]).toContain(await recording.closed ?? -1);
  const terminal = terminalSchema.parse(readEnvelope(path.join(f.dir, "result.json")));
  expect(terminal.cancellation?.reason).toBe("deadline");
  expect(terminal.report?.phase).toBe("close");
  expect(terminal.report?.commandExit).toBeNull();
  expect(terminal.report?.commandSignal).toBe("SIGTERM");
  expect(terminal.report?.cleanup).toBe("confirmed");
  expect(fs.readFileSync(path.join(f.root, "executions"), "utf8")).toBe("run\n");
}, 45_000);

test.skipIf(process.platform !== "linux")("a surviving portable supervisor records the original command's interruption after recorder death", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const recording = await declaredRecording(f, env, 30_000);
  await observe(f.root, () => fs.existsSync(path.join(f.root, "started")));
  const descriptor = descriptorSchema.parse(readEnvelope(path.join(f.dir, "descriptor.json")));
  try {
    recording.child.kill("SIGKILL"); await recording.closed;
    await observe(f.dir, () => {
      try { return reportSchema.parse(readEnvelope(path.join(f.dir, "portable.json"))).phase === "close"; }
      catch { return false; }
    });
    const report = reportSchema.parse(readEnvelope(path.join(f.dir, "portable.json")));
    expect(report.commandSignal).toBe("SIGTERM");
    expect(report.cleanup).toBe("confirmed");
    expect(report.cancellation?.reason).toBe("owner");
    expect(fs.existsSync(path.join(f.dir, "result.json"))).toBeFalse();
    expect(fs.existsSync(path.join(f.dir, "exit"))).toBeFalse();
    const result = await waitForGate(f.log, 5000);
    expect(result).toMatchObject({ state: "finished exit=137", outcome: "interrupted", reason: "managed stop: owner",
      evidence: { service: null, recorderLost: true, command: { exit: null, signal: "SIGTERM" }, cleanup: "confirmed" } });
    expect(fs.readFileSync(path.join(f.root, "executions"), "utf8")).toBe("run\n");
  } finally { if (descriptor.wrapper) await stopFixtureIdentity(descriptor.wrapper, 5000); }
}, 45_000);

test.skipIf(process.platform !== "linux")("wrapper loss cannot publish an unknown placeholder ahead of its live runner", async () => {
  const f = fixture(), env = portableEnvironment(f), work = path.join(f.root, "work.ts");
  fs.writeFileSync(work, `import fs from "node:fs";
const root=import.meta.dir; fs.writeFileSync(root+"/started","yes");
await new Promise(resolve=>{const check=()=>{if(fs.existsSync(root+"/release")){watcher.close();resolve();}};const watcher=fs.watch(root,check);check();});
process.exit(37);`);
  const recording = background(["--record", f.log, process.execPath, work], env, f.root);
  await observe(f.root, () => fs.existsSync(path.join(f.root, "started")));
  const waitOnly = readEnvelope(path.join(f.dir, "wait-only.json")) as { wrapper: Parameters<typeof stopFixtureIdentity>[0] };
  expect(killRecordedWrapper(waitOnly.wrapper)).toBe(true);
  await recording.closed;
  expect(fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE))).toBe(false);
  fs.writeFileSync(path.join(f.root, "release"), "release");
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, GATE_TERMINAL_FILE)));
  const receipt = fs.readFileSync(terminalRecord(f.dir));
  expect(await waitForGate(f.log, 1000)).toMatchObject({ state: "finished exit=37", code: 37,
    evidence: { command: { exit: 37, signal: null }, cleanup: "confirmed" } });
  expect(fs.readFileSync(terminalRecord(f.dir))).toEqual(receipt);
}, 45_000);

const nativeTools = ["systemctl", "systemd-run", "systemd-notify"] as const;
const userBus = process.env.DBUS_SESSION_BUS_ADDRESS
  ?? (process.env.XDG_RUNTIME_DIR ? `unix:path=${path.join(process.env.XDG_RUNTIME_DIR, "bus")}` : undefined);
const nativeGate = process.platform === "linux" && Boolean(process.env.LLV_OWNED_TEST_RUN_CGROUP)
  && Boolean(userBus) && nativeTools.every(tool => Bun.which(tool));

for (const mode of ["exit", "signal", "install-owner-loss", "main-term", "main-int"] as const) {
  test.skipIf(!nativeGate)(`native recorded gate retains one terminal receipt after ${mode}`, async () => {
    const f = fixture(), env = portableEnvironment(f);
    for (const tool of nativeTools) fs.symlinkSync(Bun.which(tool)!, path.join(env.PATH!, tool));
    env.PATH = [env.PATH, path.dirname(process.execPath), "/usr/bin", "/bin"].join(path.delimiter);
    env.DBUS_SESSION_BUS_ADDRESS = userBus;
    env.LLV_SIGNAL_SANDBOX = process.env.LLV_SIGNAL_SANDBOX;
    env.LLV_GATE_RUNNER = "off";
    env.LLV_OWNED_RUN_TIMEOUT_MS = "20000";
    // The local fixture's install phase stays open until explicitly released.
    // It writes a durable start marker before the recorder is eligible to die.
    const work = path.join(f.root, "install.ts");
    fs.writeFileSync(work, `import fs from "node:fs";
const root = import.meta.dir;
fs.appendFileSync(root + "/phases", "install\\n");
${mode === "install-owner-loss" ? 'process.on("SIGTERM", () => { fs.appendFileSync(root + "/phases", "shutdown\\n"); process.exit(29); });' : ""}
await new Promise(resolve => {
  const check = () => { if (fs.existsSync(root + "/release")) { watcher.close(); resolve(); } };
  const watcher = fs.watch(root, check); check();
});
fs.appendFileSync(root + "/phases", "command\\n");
${mode === "signal" ? 'process.kill(process.pid, "SIGKILL");' : 'process.exit(37);'}
`);
    const read = path.join(f.root, "read.ts");
    fs.writeFileSync(read, `import { bindGateCheckRoot, runGateCheckTool } from ${JSON.stringify(path.join(import.meta.dir, "../src/lib/runtime/gateCheckTool.ts"))};
const [root, log, runId] = process.argv.slice(2);
const held = runGateCheckTool({ reason: "fixture check", ...(runId ? { runId } : { log }) }, bindGateCheckRoot(root), new AbortController().signal);
console.log("reader waiting");
console.log(JSON.stringify(await held));
`);
    const reader = (runId?: string) => {
      const child = spawn(process.execPath, [read, f.root, f.log, ...(runId ? [runId] : [])], { env, stdio: ["ignore", "pipe", "pipe"] });
      children.push(child);
      let output = "", diagnostic = "";
      let waiting!: () => void;
      const ready = new Promise<void>(resolve => { waiting = resolve; });
      child.stdout!.on("data", chunk => { output += chunk; if (output.includes("reader waiting")) waiting(); });
      child.stderr!.on("data", chunk => { diagnostic += chunk; });
      const closed = new Promise<number | null>(resolve => { child.once("close", resolve); child.once("error", () => resolve(-1)); });
      const result = async () => {
        expect(await closed, diagnostic).toBe(0);
        const answer: { success: boolean; contentItems: { text: string }[] } = JSON.parse(output.trim().split("\n").at(-1)!);
        expect(answer.success, answer.contentItems[0].text).toBe(true);
        return JSON.parse(answer.contentItems[0].text);
      };
      return { child, ready, closed, result };
    };

    const recording = background(["--record", f.log, process.execPath, work], env, f.root);
    const closed = recording.closed.then(code => code, () => -1);
    const receipt = terminalRecord(f.dir);
    try {
      await observe(f.root, () => fs.existsSync(path.join(f.root, "phases")));
      await recording.ticketReady;
      const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
      expect(runId).toHaveLength(64);
      if (!runId) throw new Error("recorded gate run id is unavailable");
      const service = nativeReservationSchema.parse(readEnvelope(path.join(f.dir, "gate-service.json")));
      const invocation = nativeInvocationSchema.parse(readEnvelope(path.join(f.dir, "gate-invocation.json")));
      // Keep the parsed records intact for the signal guard and receipt comparison.
      expect(nativeGateUnit(service, invocation, runId)).toBe(service.unit);
      expect(fs.existsSync(receipt)).toBe(false);
      if (mode === "install-owner-loss") {
        const first = reader();
        await Promise.race([first.ready, first.closed.then(() => { throw new Error("reader exited before starting its wait"); })]);
        first.child.kill("SIGKILL");
        await first.closed;
        recording.child.kill("SIGKILL");
        expect(await closed).toBeNull();
        await observe(f.dir, () => fs.existsSync(receipt));
        expect(fs.existsSync(path.join(f.dir, "exit"))).toBe(false);
      } else if (mode === "main-term" || mode === "main-int") {
        expect(nativeGateUnit({ ...service, unit: "delegatus-gate-invalid.service" }, invocation, runId)).toBeNull();
        expect(nativeGateUnit(service, invocation, "0".repeat(64))).toBeNull();
        expect(nativeGateUnit(service, { ...invocation, unit: `delegatus-gate-${crypto.randomUUID()}.service` }, runId)).toBeNull();
        signalNativeGateMain(env, service, invocation, runId, mode === "main-term" ? "SIGTERM" : "SIGINT");
        expect(await closed).toBe(mode === "main-term" ? 143 : 130);
      } else {
        fs.writeFileSync(path.join(f.root, "release"), "release");
        expect(await closed).toBe(mode === "signal" ? 137 : 37);
      }
      const original = fs.readFileSync(receipt);
      const byLog = await reader().result();
      const byId = await reader(runId).result();
      expect(byLog).toEqual(byId);
      const expectedCode = mode === "exit" ? 37 : mode === "main-term" ? 143 : mode === "main-int" ? 130 : 137;
      const expectedStop = mode === "install-owner-loss" ? "owner" : mode === "main-term" ? "SIGTERM" : mode === "main-int" ? "SIGINT" : null;
      expect(byId).toMatchObject({ runId, terminal: true, code: expectedCode, evidence: {
        runId, service: { ...(invocation as object), result: "exit-code", status: { exit: expectedCode, signal: null } },
        command: mode === "exit" || mode === "install-owner-loss" ? { exit: mode === "exit" ? 37 : 29, signal: null }
          : mode === "main-term" || mode === "main-int" ? { exit: null, signal: "SIGTERM" } : { exit: null, signal: "SIGKILL" },
        stop: expectedStop, recorderLost: mode === "install-owner-loss", cleanup: "confirmed",
      } });
      if (mode === "install-owner-loss") expect(byId).toMatchObject({ outcome: "interrupted", reason: "managed stop: owner" });
      expect(fs.readFileSync(receipt)).toEqual(original);
      expect(fs.readFileSync(path.join(f.root, "phases"), "utf8"))
        .toBe(mode === "install-owner-loss" ? "install\nshutdown\n"
          : mode === "main-term" || mode === "main-int" ? "install\n" : "install\ncommand\n");
    } finally {
      fs.writeFileSync(path.join(f.root, "release"), "release");
      await stopFixtureProcess(recording.child);
      await closed;
      if (fs.existsSync(path.join(f.dir, "gate-invocation.json"))) await observe(f.dir, () => fs.existsSync(receipt));
    }
  }, 50_000);
}


// Review regression: Bun's node:child_process reports neither a code nor a
// signal for an unnamed real-time signal. The portable supervisor keeps the
// kernel status, and the receipt tells the signal apart from an explicit 162.
for (const [shape, body, commandExit, commandSignal] of [
  ["real-time signal 34", "process.kill(process.pid, 34);", null, "SIG34"],
  ["explicit exit 162", "process.exit(162);", 162, null],
] as const) test.skipIf(process.platform !== "linux")(`a recorded portable command's ${shape} closes with status 162 and a confirmed receipt`, async () => {
  const f = fixture(), env = portableEnvironment(f);
  const script = path.join(f.root, "command.ts"), declaration = path.join(f.root, "manifest.json");
  fs.writeFileSync(script, `import fs from "node:fs";fs.appendFileSync(import.meta.dir+"/executions","run\\n");${body}`);
  writeEnvelope(declaration, await buildManifest({ executionEnvironment: {}, cwd: f.root, deadline: Date.now() + 30_000,
    executionMs: 30_000, selection: ["signalled-command"], configurationDigest: digest({ fixture: shape }),
    roots: [{ directory: f.root, purpose: "evidence" }], inputs: [{ root: f.root, file: "command.ts" }],
    outputs: [{ root: f.root, file: "late.patch" }], completion: { root: f.root, file: "complete.json" } }));
  const recording = background(["--record", f.log, "--manifest", declaration, "--", process.execPath, script], env, f.root);
  expect(await recording.closed, JSON.stringify(recording.output())).toBe(162);
  const terminal = terminalSchema.parse(readEnvelope(path.join(f.dir, "result.json")));
  expect(terminal.report).toMatchObject({ kind: "portable", phase: "close", commandExit, commandSignal, cleanup: "confirmed" });
  expect(fs.readFileSync(path.join(f.root, "executions"), "utf8")).toBe("run\n");
}, 45_000);

test("closed queue observations round-trip independently of execution budgets", () => {
  const f = fixture();
  const env = { NODE_ENV: "test" as const, LLV_CPU_WAIT_ROOTS: "[]", LLV_RECORDED_CHECK_WAIT_ROOT: f.root };
  const clock = spyOn(Date, "now").mockReturnValue(1000);
  let end: (() => void) | undefined;
  try {
    end = reportCpuWait(env);
    expect(closedQueueSpans(f.root)).toEqual([]);
    clock.mockReturnValue(1500); end(); end = undefined;
    expect(closedQueueSpans(f.root)).toEqual([{ start: 1000, end: 1500 }]);
    expect(cpuInheritedWaitMs(env)).toBe(0);
    fs.writeFileSync(path.join(f.root, "invalid.json"), "not JSON");
    fs.writeFileSync(path.join(f.root, "open.json"), JSON.stringify({ start: 1500, end: 2000, closed: false }));
    expect(closedQueueSpans(f.root)).toEqual([{ start: 1000, end: 1500 }]);
    expect(closedQueueSpans(path.join(f.root, "missing"))).toBeUndefined();
  } finally { end?.(); clock.mockRestore(); }
});


test.skipIf(process.platform !== "linux")("a plain recorded foreground gate supplies controller timing without a custody manifest", async () => {
  const parent = fixture();
  const access = materializeStructuredHostAccess(false, process.env, null, parent.root,
    { pipelineId: "foreground-lane", launchId: "foreground-launch", retainUntilClose: false });
  if (!access.scratchDirectory) throw new Error("expected an owned scratch root");
  const log = path.join(access.env.TMPDIR!, "plain.log");
  const f = { root: access.scratchDirectory, log, dir: log + ".gate" };
  const env = portableEnvironment(f);
  for (const key of ["LLV_ATTEMPT_TIMING_ROOT", "LLV_ATTEMPT_TIMING_ROOT_IDENTITY", "TMPDIR"]) env[key] = access.env[key];
  const go = path.join(f.root, "go");
  const command = `import fs from "node:fs"; import path from "node:path"; const go=process.argv[1]; fs.writeFileSync(go+".ready","ready"); await new Promise(resolve=>{ const watcher=fs.watch(path.dirname(go),()=>{ if(fs.existsSync(go)){watcher.close();resolve();} }); if(fs.existsSync(go)){watcher.close();resolve();} });`;
  try {
    const recording = background(["--record", log, process.execPath, "-e", command, go], env);
    await recording.ticketReady;
    await observe(f.root, () => fs.existsSync(go + ".ready"));
    fs.writeFileSync(go, "continue");
    expect(await recording.closed).toBe(0);
    expect(fs.existsSync(path.join(f.dir, "descriptor.json"))).toBe(false);
    const spans = readAttemptCheckTiming("foreground-launch", "foreground-lane");
    expect(spans.some(span => span.kind === "checkRunner")).toBe(true);
    expect(spans.some(span => span.kind === "checkQueue")).toBe(true);
    expect(spans.every(span => Number.isFinite(span.start) && span.end >= span.start)).toBe(true);
  } finally { access.cleanup(); }
}, 30_000);

test.each(["unchanged", "nested", "retargeted"])("review: launch TMPDIR alias %s agrees at dispatch and wait", async shape => {
  const f = fixture(), aliases = fixture(), foreign = fixture();
  const link = path.join(aliases.root, "launch-tmp");
  fs.symlinkSync(f.root, link, "dir");
  const binding = bindGateCheckRoot(link);
  const env = portableEnvironment(f);
  env.TMPDIR = link;
  env[GATE_CHECK_LAUNCH_ROOT_ENV] = link;
  env[GATE_CHECK_ROOT_ENV] = fs.realpathSync(link);
  env[GATE_CHECK_ROOT_IDENTITY_ENV] = physical(fs.realpathSync(link));
  env.LLV_GATE_RUNNER = "off";
  if (shape === "nested") {
    env.TMPDIR = path.join(f.root, "nested-tmp");
    fs.mkdirSync(env.TMPDIR);
  }
  if (shape === "retargeted") {
    fs.unlinkSync(link);
    fs.symlinkSync(foreign.root, link, "dir");
  }
  const marker = path.join(f.root, "command-started");
  const recording = background(["--record", f.log, "/bin/bash", "-c", 'touch "$1"; exit 37', "fixture", marker], env);
  const code = await recording.closed;
  const started = recording.output().stdout.includes("recording started");
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  const answer = runId ? await runGateCheckTool({ runId, reason: "launch alias binding" }, binding, new AbortController().signal) : null;
  console.log(JSON.stringify({ shape, code, started, marker: fs.existsSync(marker), waitSuccess: answer?.success,
    waiterRefusedRoot: answer?.contentItems[0].text.includes("stage temporary root identity changed") }));
  if (shape !== "retargeted") {
    expect(code).toBe(37);
    expect(started).toBe(true);
    expect(fs.existsSync(marker)).toBe(true);
    expect(answer?.success).toBe(true);
    for (const log of [f.log, path.join(foreign.root, "absent/check.log"), undefined]) {
      const result = await runGateCheckTool({ runId, log, reason: "launch alias log hint" }, binding, new AbortController().signal);
      expect(result.success).toBe(true);
      expect(JSON.parse(result.contentItems[0].text)).toMatchObject({ terminal: true, code: 37, runId });
    }
    for (const owner of [bindGateCheckRoot(foreign.root), null]) {
      expect((await runGateCheckTool({ runId, reason: "unverified alias run" }, owner, new AbortController().signal)).success).toBe(false);
    }
  } else {
    expect(code).toBe(2);
    expect(recording.output().stderr).toContain("gate launch root identity changed");
    expect(started).toBe(false);
    expect(fs.existsSync(marker)).toBe(false);
    for (const entry of [f.log, f.dir, path.join(f.root, ".gate-runs")]) expect(fs.existsSync(entry)).toBe(false);
  }
}, 30_000);

// Review remarks left on the closed recorded-check recovery change, checked
// against the code that main actually ships.
const lockHolder = (f: ReturnType<typeof fixture>) => {
  const lock = spawn("/bin/bash", ["-c", 'exec 9>"$1"; /usr/bin/flock 9; echo ready; read -r release', "holder", path.join(f.root, "llv-heavy-gate.slot1.lock")], { stdio: ["pipe", "pipe", "ignore"] });
  children.push(lock);
  return { lock, closed: once(lock, "close"), ready: once(lock.stdout!, "data") };
};
const waitAnswer = async (args: { runId?: string; log?: string }, binding: ReturnType<typeof bindGateCheckRoot>) =>
  runGateCheckTool({ ...args, reason: "recorded check" }, binding, new AbortController().signal);

test.skipIf(process.platform !== "linux")("a queued run whose log is deleted still returns its published exit through both wait forms", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const holder = lockHolder(f); await holder.ready;
  const recording = background(["--record", f.log, "/bin/bash", "-c", 'printf "done\\n"; exit 37'], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(runId).toHaveLength(64);
  await observe(f.dir, () => fs.existsSync(path.join(f.dir, "queued")));
  // One wait is held through CPU admission; the log disappears before the
  // verdict is published, which must not turn that verdict into unknown.
  const held = waitAnswer({ runId }, bindGateCheckRoot(f.root));
  fs.unlinkSync(f.log);
  holder.lock.stdin!.end("release\n"); await holder.closed;
  expect(await recording.closed).toBe(37);
  const answers = [await held, await waitAnswer({ runId }, bindGateCheckRoot(f.root)), await waitAnswer({ log: f.log }, bindGateCheckRoot(f.root))];
  for (const answer of answers) {
    expect(answer.success).toBe(true);
    expect(JSON.parse(answer.contentItems[0].text)).toMatchObject({ terminal: true, code: 37, state: "finished exit=37", tail: "" });
  }
  const resumed = cli(f.log, "0", env);
  expect(resumed.status).toBe(37);
  expect(resumed.stdout).toBe('gate-slot: finished exit=37 | tail=""\n');
}, 30_000);

test("a missing log never invents a verdict, and a replaced log is still refused", async () => {
  const f = fixture(); ticket(f, "output\n");
  fs.writeFileSync(path.join(f.dir, "owner.json"), JSON.stringify({ pid: 1, startIdentity: "ended", bootEpoch: "old" }));
  fs.unlinkSync(f.log);
  await expect(waitForGate(f.log)).rejects.toThrow("ownership unavailable");
  const live = fixture(); ticket(live, "gate-slot: Waiting for a heavy command slot\n");
  fs.unlinkSync(live.log);
  expect(await waitForGate(live.log, 1)).toEqual({ state: "queued position=pending reason=admission starting", code: 124, tail: "" });
  const other = path.join(f.root, "other.log"); fs.writeFileSync(other, "foreign\n");
  fs.symlinkSync(other, f.log); complete(f.dir, 0);
  await expect(waitForGate(f.log)).rejects.toThrow();
  fs.unlinkSync(f.log); fs.linkSync(other, f.log);
  await expect(waitForGate(f.log)).rejects.toThrow("invalid gate log");
});

test.skipIf(process.platform !== "linux")("an absolute-log wait needs no run index, so a recording without one keeps its verdict", async () => {
  const f = fixture(), env = portableEnvironment(f);
  const recording = background(["--record", f.log, "/bin/bash", "-c", "exit 37"], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(await recording.closed).toBe(37);
  // A recording from before the index existed, or one whose index is gone.
  fs.rmSync(path.join(f.root, ".gate-runs"), { recursive: true });
  const byLog = await waitAnswer({ log: f.log }, bindGateCheckRoot(f.root));
  expect(byLog.success).toBe(true);
  expect(JSON.parse(byLog.contentItems[0].text)).toMatchObject({ terminal: true, code: 37 });
  // The id form has nothing to resolve and refuses without a verdict.
  const byId = await waitAnswer({ runId }, bindGateCheckRoot(f.root));
  expect(byId.success).toBe(false);
  expect(byId.contentItems[0].text).toStartWith("Check result unknown");
}, 30_000);

test.each(["alias", "plain"])("removed scratch under a %s launch root refuses both wait forms with the same root cause", async shape => {
  if (process.platform !== "linux") return;
  const f = fixture(), aliases = fixture();
  const link = path.join(aliases.root, "launch-tmp");
  fs.symlinkSync(f.root, link, "dir");
  const launchRoot = shape === "alias" ? link : f.root;
  const binding = bindGateCheckRoot(launchRoot);
  const env = portableEnvironment(f);
  Object.assign(env, { TMPDIR: launchRoot, LLV_GATE_RUNNER: "off" });
  env[GATE_CHECK_LAUNCH_ROOT_ENV] = launchRoot;
  const recording = background(["--record", f.log, "/bin/bash", "-c", "exit 37"], env);
  await recording.ticketReady;
  const runId = recording.output().stdout.match(/runId=([a-f0-9]{64})/)?.[1];
  expect(await recording.closed).toBe(37);
  // The ticket, exit and index all live in the scratch root and leave with it.
  fs.rmSync(f.root, { recursive: true });
  for (const args of [{ runId }, { log: f.log }, { log: path.join(link, "check.log") }]) {
    const answer = await waitAnswer(args, binding);
    expect(answer.success).toBe(false);
    expect(answer.contentItems[0].text).toContain("stage temporary root identity changed");
    expect(answer.contentItems[0].text).not.toContain("exit=");
  }
}, 30_000);
