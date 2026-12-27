import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { ownFixtureTree, signalFixtureIdentity, stopFixtureTree } from "@/lib/testing/fixtureProcess";
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { stopWorktreeSweepWorker } from "@/lib/pipelines/worktreeSweepWorker";
import { emptyAgentStateMetrics } from "@/lib/agentState/model";
import { validAgentStateMetricsBeforeAntigravity } from "@/lib/agentState/legacyMetricsFixture";

import { spawn, spawnSync } from "node:child_process";
import { createInterface } from "node:readline";
import { chmodSync, closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { procBackend } from "@/lib/proc";
import { shellQuote } from "@/lib/agent/cli";
import { createResourceDiagnosticTail, RESOURCE_FAILURE_STDERR_MAX_BYTES } from "@/lib/resourceCollector";
import type { FileEntry, ResourcesPayload } from "@/lib/types";

import { allowedStructuredHostTarget, applyResourceTargets, buildResourceSnapshot, consumeKillTarget, createResourcesReader, lastResourceBuildDiagnostic, lastResourceTargetRefs, noteSessionTargets, parsePersistedResourceObservation, parseResourcesFixture, readPressureWithDeadline, resetResourcesForTests, resolveResourceWorkerLaunch, resourceDiagnosticHeader, resourcePlatformUsesBoundedPressure, resourceWorkerFileSnapshot, serializeResourceObservationForStorage, RESOURCE_OBSERVATION_MAX_BYTES, RESOURCE_WORKER_OUTPUT_MAX_BYTES, type StructuredHostKillRef, type StructuredHostRecord } from "./resources";
import { RESOURCE_WORKER_PID_NAMESPACE_ENTRYPOINT } from "./resources";

afterEach(async () => { await stopWorktreeSweepWorker(); });

const NODE_BIN = process.env.LLV_TEST_NODE_BIN || Bun.which("node");
if (!NODE_BIN) throw new Error("resource tests require Node on PATH");
const NODE_SHELL = shellQuote(NODE_BIN);

// Exercise the same kernel operation as the collector. An installed unshare
// alone says nothing about whether this runner can create the namespace.
const unshare = ["/usr/bin/unshare", "/bin/unshare"].find(existsSync);
function canCreatePidNamespace(mountProc = false): boolean {
  if (process.platform !== "linux" || !unshare) return false;
  const result = spawnSync(unshare, ["-Urpf", ...(mountProc ? ["--mount-proc"] : []), "/bin/true"],
    { encoding: "utf8", timeout: 5_000 });
  if (result.error) throw result.error;
  if (result.status === 1) return false;
  if (result.status !== 0) throw new Error(`PID namespace probe failed: ${result.stderr}`);
  return true;
}
const pidNamespaces = canCreatePidNamespace();
const namespaceTest = test.skipIf(!pidNamespaces);

namespaceTest.each([
  { label: "matching", acknowledge: true }, { label: "wrong", acknowledge: false },
  { label: "closed-input", acknowledge: null },
])("[requires a private PID namespace] a namespace worker requires a matching ownership acknowledgment ($label)", async ({ acknowledge }) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "resource-namespace-ack-"));
  const marker = path.join(directory, "started");
  const token = "fixture-containment";
  const request = JSON.stringify({ input: "fixture" });
  if (!unshare) throw new Error("resource namespace tests require unshare");
  const child = ownFixtureTree(spawn(unshare, ["--user", "--map-root-user", "--pid", "--fork",
    "/bin/sh", "-c", RESOURCE_WORKER_PID_NAMESPACE_ENTRYPOINT, "fixture", token,
    "/bin/sh", "-c", String.raw`printf started > "$1"; IFS= read -r payload; printf '%s\n' "$payload"`, "fixture-worker", marker,
  ], { stdio: ["pipe", "pipe", "pipe"] }));
  let diagnostics = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { diagnostics = (diagnostics + chunk).slice(-4096); });
  const output = createInterface({ input: child.stdout });
  const lines = output[Symbol.asyncIterator]();
  try {
    const first = await lines.next();
    expect(first.done, diagnostics).toBe(false);
    const [observedToken, rawPid, namespaceId] = first.value!.split(" ");
    expect(observedToken).toBe(token);
    const root = captureProcessIdentity(Number(rawPid));
    expect(processIdentityStatus(root)).toBe("alive");
    expect(readlinkSync(`/proc/${root.pid}/ns/pid`)).toBe(namespaceId!);
    expect(readFileSync(`/proc/${root.pid}/status`, "utf8").match(/^NSpid:\s+.*\b1$/m)).not.toBeNull();
    if (acknowledge === null) child.stdin.end();
    else child.stdin.end(`${acknowledge ? token : "wrong-acknowledgment"}\n${request}\n`);
    const received: string[] = [];
    for (let line = await lines.next(); !line.done; line = await lines.next()) received.push(line.value);
    const code = child.exitCode ?? await new Promise<number | null>(resolve => child.once("exit", resolve));
    expect(code, diagnostics).toBe(acknowledge ? 0 : 125);
    expect(existsSync(marker)).toBe(acknowledge === true);
    expect(received).toEqual(acknowledge ? [request] : []);
  } finally {
    output.close();
    await stopFixtureTree(child);
    rmSync(directory, { recursive: true, force: true });
  }
});

const SESSION_ID = ["019f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
const SECOND_SESSION_ID = ["029f4906", "3f67", "7b72", "9fbc", "9ec3b5ad1326"].join("-");
const AUTHORIZATION_LABEL = ["Authori", "zation"].join("");
const PASSWORD_LABEL = ["PASS", "WORD"].join("");
const API_TOKEN_LABEL = ["API", "TOKEN"].join("_");
const PATHNAME = `/home/user/.codex/sessions/2026/07/10/rollout-2026-07-10-${SESSION_ID}.jsonl`;
const EMPTY_WORKER_MESSAGE = JSON.stringify({
  type: "observation",
  payload: { system: null, sessions: [] },
  diagnostic: {
    fresh: false,
    status: "complete",
    durationMs: 0,
    phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
  },
  targets: [],
});
const EMPTY_FRESH_WORKER_MESSAGE = EMPTY_WORKER_MESSAGE.replace('"fresh":false', '"fresh":true');
const FAILED_FRESH_WORKER_MESSAGE = EMPTY_FRESH_WORKER_MESSAGE.replace('"status":"complete"', '"status":"failed"');
const UNBOUND_TARGET_WORKER_MESSAGE = JSON.stringify({
  ...JSON.parse(EMPTY_FRESH_WORKER_MESSAGE),
  targets: [{ target: "agents:9.0", ref: ref(900, 999, "%9") }],
});
const OVERSIZED_WORKER_MESSAGE = JSON.stringify({
  type: "observation",
  payload: { system: null, sessions: [{
    target: "agents:1.0",
    panePid: 100,
    path: null,
    engine: "codex",
    hostConflict: false,
    title: "x".repeat(2_048),
    project: null,
    activity: null,
    lastActiveAt: null,
    cwd: "/repo",
    rssBytes: 1,
    swapBytes: 0,
    procCount: 1,
  }] },
  diagnostic: {
    fresh: true,
    status: "complete",
    durationMs: 0,
    phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
  },
  targets: [],
});

const entry: FileEntry = {
  path: PATHNAME,
  root: "codex-sessions",
  name: PATHNAME,
  project: "live-log-viewer-next",
  title: "Issue 31",
  engine: "codex",
  kind: "session",
  fmt: "codex",
  parent: null,
  mtime: 1,
  size: 1,
  activity: "live",
  proc: "running",
  pid: 200,
  model: "gpt-5.6-terra",
  pendingQuestion: null,
  waitingInput: null,
};

const STRUCTURED_TARGET = `structured:codex:${SESSION_ID}`;

const structuredRecord: StructuredHostRecord = {
  id: `codex:${SESSION_ID}`,
  engine: "codex",
  sessionId: SESSION_ID,
  pid: 100,
  startIdentity: "100:one",
  bootEpoch: "boot-one",
  cwd: "/repo",
  path: PATHNAME,
  conversationId: null,
  title: null,
  role: null,
  model: null,
  stage: null,
  seat: false,
  turnBusy: false,
  owned: true,
};

/** A structured host's kill reference; the allowlist tests name hosts by pid. */
function ref(_group: number, pid: number, sessionId: string): StructuredHostKillRef {
  return {
    kind: "structured", pid, startIdentity: `${pid}:one`, bootEpoch: null, engine: "codex", sessionId,
    conversationId: null, seat: false, turnBusy: false, owned: true, lastActiveAt: null,
  };
}

function processExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function fileHasText(filename: string): boolean {
  try {
    return readFileSync(filename, "utf8").trim().length > 0;
  } catch {
    return false;
  }
}

/** Holds the caller until a fixture process has written a file. The wait is
    synchronous on purpose: it stands inside a signal the collector is sending,
    so the collector's own timers cannot run past the fixture. */
function waitForFixtureText(filename: string, timeoutMs = 1_000): boolean {
  const deadline = Date.now() + timeoutMs;
  const pause = new Int32Array(new SharedArrayBuffer(4));
  while (!fileHasText(filename)) {
    if (Date.now() >= deadline) return false;
    Atomics.wait(pause, 0, 0, 1);
  }
  return true;
}

interface FixtureProcessGroup {
  pgid: number;
  authorizerPid: number;
  authorizerIdentity: string;
}

function processGroupId(pid: number): number | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).trim().split(/\s+/);
    const pgid = Number(fields[2]);
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

function pidNamespaceMembers(namespaceId: string): number[] {
  return pidNamespaceMembership([namespaceId]).get(namespaceId)!;
}

function pidNamespaceMembership(namespaceIds: string[]): Map<string, number[]> {
  const members = new Map(namespaceIds.map((namespaceId) => [namespaceId, [] as number[]]));
  for (const name of readdirSync("/proc")) {
    const pid = Number(name);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const identity = procBackend.processIdentity(pid);
    if (identity === null) continue;
    try {
      const namespaceId = readlinkSync(`/proc/${pid}/ns/pid`);
      if (members.has(namespaceId)
        && procBackend.processIdentity(pid) === identity
        && readlinkSync(`/proc/${pid}/ns/pid`) === namespaceId) members.get(namespaceId)!.push(pid);
    } catch {}
  }
  return members;
}

function retainedPidNamespaceReferences(namespaceId: string): number {
  let references = 0;
  for (const name of readdirSync(`/proc/${process.pid}/fd`)) {
    try {
      if (readlinkSync(`/proc/${process.pid}/fd/${name}`) === namespaceId) references += 1;
    } catch {}
  }
  return references;
}

function retainPidNamespaceReference(pid: number, namespaceId: string): number {
  const fd = openSync(`/proc/${pid}/ns/pid`, "r");
  const actualNamespaceId = readlinkSync(`/proc/self/fd/${fd}`);
  if (actualNamespaceId === namespaceId) return fd;
  closeSync(fd);
  throw new Error(`PID ${pid} changed namespace from ${namespaceId} to ${actualNamespaceId} before the test reference was retained`);
}

async function expectFloodWorkerAbsent(directory: string, workerPid: number, namespaceId: string) {
  expect(processExists(workerPid), "worker identity").toBeFalse();
  expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")), "worker groups").toEqual([]);
  // The shared host namespace contains the runner itself. Only a
  // private namespace can be empty after the worker exits.
  expect(namespaceId === readlinkSync("/proc/self/ns/pid")).toBe(!pidNamespaces);
  if (pidNamespaces) expect(pidNamespaceMembers(namespaceId), "PID namespace members").toEqual([]);
  expect(retainedPidNamespaceReferences(namespaceId), "production namespace references").toBe(1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(processExists(workerPid), "sustained worker identity").toBeFalse();
  if (pidNamespaces) expect(pidNamespaceMembers(namespaceId), "sustained PID namespace members").toEqual([]);
  else expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")), "sustained worker groups").toEqual([]);
}

function confirmedFixtureProcessGroups(executable: string): FixtureProcessGroup[] {
  const fixtureRoot = path.dirname(executable) + path.sep;
  const processes = procBackend.listProcesses().flatMap((process) => {
    const pgid = processGroupId(process.pid);
    const identity = procBackend.processIdentity(process.pid);
    return pgid === null || identity === null ? [] : [{ ...process, pgid, identity, ppid: procBackend.readPpid(process.pid) }];
  });
  const byPid = new Map(processes.map((process) => [process.pid, process]));
  const fixtureProcesses = processes.filter((process) => process.argv.some(
    (argument) => argument === executable || argument.startsWith(fixtureRoot),
  ));
  const pgids = new Set(fixtureProcesses.map((process) => process.pgid));

  const confirmed: FixtureProcessGroup[] = [];
  for (const pgid of pgids) {
    const members = processes.filter((process) => process.pgid === pgid);
    const fixturePids = new Set(fixtureProcesses.filter((process) => process.pgid === pgid).map((process) => process.pid));
    const contained = members.every((member) => {
      let current: typeof member | undefined = member;
      const visited = new Set<number>();
      while (current && !visited.has(current.pid)) {
        if (fixturePids.has(current.pid)) return true;
        visited.add(current.pid);
        current = current.ppid === null ? undefined : byPid.get(current.ppid);
      }
      return false;
    });
    if (!contained) continue;
    const authorizer = fixtureProcesses.find((process) => process.pgid === pgid);
    if (!authorizer || procBackend.processIdentity(authorizer.pid) !== authorizer.identity) continue;
    if (!procBackend.readArgv(authorizer.pid).some(
      (argument) => argument === executable || argument.startsWith(fixtureRoot),
    )) continue;
    confirmed.push({ pgid, authorizerPid: authorizer.pid, authorizerIdentity: authorizer.identity });
  }
  return confirmed;
}

async function fixtureProcessGroupsAfterQuietInterval(executable: string): Promise<FixtureProcessGroup[]> {
  let groups: FixtureProcessGroup[] = [];
  for (let attempt = 0; attempt < 20; attempt += 1) {
    groups = confirmedFixtureProcessGroups(executable);
    if (groups.length === 0) return [];
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return groups;
}

function killConfirmedFixtureProcessGroups(executable: string, groups: FixtureProcessGroup[]): void {
  for (const group of groups) {
    const current = confirmedFixtureProcessGroups(executable).find((candidate) => (
      candidate.pgid === group.pgid
      && candidate.authorizerPid === group.authorizerPid
      && candidate.authorizerIdentity === group.authorizerIdentity
    ));
    if (!current) continue;
    // A command line only selects candidates. The admitted test service is
    // the ownership authority; never signal a historical group number which
    // may contain another run's processes.
    const cgroup = process.env.LLV_OWNED_TEST_RUN_CGROUP;
    const portable = process.env.LLV_PORTABLE_TEST_RUNNER_PID;
    const parent = process.env.LLV_FIXTURE_PARENT_IDENTITY;
    if (!cgroup && (!parent || Number(portable) !== process.pid)) continue;
    for (const process of procBackend.listProcesses()) {
      if (processGroupId(process.pid) !== group.pgid) continue;
      const identity = captureProcessIdentity(process.pid);
      if (cgroup) {
        try {
          if (!readFileSync(`/proc/${process.pid}/cgroup`, "utf8").split("\n").includes(`0::${cgroup}`)) continue;
        } catch { continue; }
      } else {
        // A nested portable runner sets its own admission PID. Require both
        // our admission and the binding to this test process on each member.
        if (procBackend.readEnvVar(process.pid, "LLV_PORTABLE_TEST_RUNNER_PID") !== portable
          || procBackend.readEnvVar(process.pid, "LLV_FIXTURE_PARENT_IDENTITY") !== parent) continue;
      }
      signalFixtureIdentity(identity, "SIGKILL");
    }
  }
}

function directorySnapshot(root: string): Array<readonly [string, "directory" | "file", number, string?]> {
  const snapshot: Array<readonly [string, "directory" | "file", number, string?]> = [];
  const visit = (directory: string, relative: string) => {
    const stat = lstatSync(directory);
    snapshot.push([relative || ".", "directory", stat.mode & 0o777]);
    for (const name of readdirSync(directory).sort()) {
      const pathname = path.join(directory, name);
      const childRelative = relative ? path.join(relative, name) : name;
      const child = lstatSync(pathname);
      if (child.isDirectory()) visit(pathname, childRelative);
      else snapshot.push([childRelative, "file", child.mode & 0o777, readFileSync(pathname).toString("base64")]);
    }
  };
  visit(root, "");
  return snapshot;
}

async function expectProcessAbsentAfterQuietInterval(pid: number, label: string): Promise<void> {
  for (let attempt = 0; attempt < 20 && processExists(pid); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const leaked = processExists(pid);
  // A historical PID is observation only. The fixture-service recovery below
  // admits current members by ownership and start/boot identity.
  expect(leaked, label).toBeFalse();
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(processExists(pid), label).toBeFalse();
}

test("a historical resource PID never authorizes teardown of a same-argv bystander", async () => {
  const child = Bun.spawn(["/bin/sleep", "30"], { stdout: "ignore", stderr: "ignore" });
  const identity = captureProcessIdentity(child.pid);
  try {
    // The historical observation can be stale. A live process at that number
    // makes the assertion fail, and must receive no recovery signal.
    await expect(expectProcessAbsentAfterQuietInterval(child.pid, "historical PID")).rejects.toThrow();
    expect(processIdentityStatus(identity)).toBe("alive");
  } finally { child.kill("SIGKILL"); await child.exited; }
}, 3_000);

test.skipIf(!pidNamespaces || !canCreatePidNamespace(true))("[requires a private PID namespace with mounted proc] resource absence recovery preserves an actually recycled same-argv PID", () => {
  const program = `
import { spawn } from "node:child_process";
import fs from "node:fs";
import { ownFixtureTree, stopFixtureProcess } from ${JSON.stringify(path.resolve("src/lib/testing/fixtureProcess.ts"))};
const expect = (value, label) => ({ toBeFalse() { if (value) throw new Error(label); } });
${processExists.toString()}
${expectProcessAbsentAfterQuietInterval.toString()}
const old = spawn("/bin/sleep", ["30"], { stdio: "ignore" });
await stopFixtureProcess(old);
await Bun.sleep(30);
fs.writeFileSync("/proc/sys/kernel/ns_last_pid", String(old.pid - 1));
const bystander = ownFixtureTree(spawn("/bin/sleep", ["30"], { stdio: "ignore" }));
try {
  if (bystander.pid !== old.pid) throw new Error("PID was not recycled");
  let refused = false;
  try { await expectProcessAbsentAfterQuietInterval(old.pid, "historical PID"); } catch { refused = true; }
  if (!refused || !processExists(bystander.pid)) throw new Error("resource recovery killed a recycled bystander");
  console.log("resource recycled-PID bystander survived");
} finally { await stopFixtureProcess(bystander); }
if (processExists(bystander.pid)) throw new Error("resource reuse probe left a survivor");
`;
  const result = spawnSync(unshare!, ["-Urpf", "--mount-proc", process.execPath, "-e", program], { encoding: "utf8", timeout: 5_000 });
  expect(result.status, result.stderr).toBe(0);
  expect(result.stdout).toContain("resource recycled-PID bystander survived");
}, 7_000);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const CLEANUP_DEADLINE = Symbol("cleanup-deadline");
/** How long a test waits for a read that the collector's own cleanup deadline
    has to end. It elapses only when the collector never settles. What a
    passing run takes is the worker starting plus the collector's limits, and
    the first of those belongs to the machine. */
const SETTLEMENT_STALL_MS = 1_000;

async function settleWithin<T>(promise: Promise<T>, timeoutMs: number): Promise<T | typeof CLEANUP_DEADLINE> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<typeof CLEANUP_DEADLINE>((resolve) => {
        timer = setTimeout(() => resolve(CLEANUP_DEADLINE), timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Run the collector in an owned child so its event loop cannot delay the
    test parent's settlement timer. The worker acknowledges startup while held
    before output; the parent starts the original budget when it releases it. */
async function readMalformedWithin(directory: string, bootstrapMs: number) {
  const entrypoint = path.join(directory, "collector.ts");
  writeFileSync(entrypoint, `
    import { existsSync, writeFileSync } from "node:fs";
    import { createResourcesReader } from ${JSON.stringify(path.join(import.meta.dir, "resources.ts"))};
    const payload = { system: null, sessions: [] };
    const diagnostic = { fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } };
    const reader = createResourcesReader(async () => payload, () => null, Date.now, () => diagnostic, {
      readFiles: async () => [],
      initial: {
        generation: 1, startedAt: 1, completedAt: 2, collectorId: "durable",
        value: { payload, diagnostic, hostCount: 0, treeCount: 0, targets: [] },
      },
    });
    const read = reader.read(true);
    while (!existsSync(${JSON.stringify(path.join(directory, "ready"))})) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    // Acknowledge from the collector's event loop as well as the producer.
    // The parent cannot release output while the collector is still in setup.
    await new Promise((resolve) => setImmediate(resolve));
    writeFileSync(${JSON.stringify(path.join(directory, "collector-ready"))}, "ready");
    process.stdout.write(JSON.stringify(await read) + "\\n");
  `);
  const began = performance.now();
  const collector = ownFixtureTree(spawn(process.execPath, [entrypoint], { stdio: ["ignore", "pipe", "pipe"] }));
  let stdout = "";
  let stderr = "";
  collector.stdout.setEncoding("utf8");
  collector.stderr.setEncoding("utf8");
  collector.stdout.on("data", (chunk: string) => { stdout += chunk; });
  collector.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const response = deferred<void>();
  const lines = createInterface({ input: collector.stdout });
  lines.once("line", () => response.resolve());
  const exited = new Promise<number | null>((resolve) => {
    collector.once("error", () => resolve(null));
    collector.once("close", resolve);
  });
  try {
    await awaitWorkerReady(directory, "collector-ready");
    console.info("resource malformed-output startup", { bootstrapMs, startupMs: performance.now() - began });
    const released = performance.now();
    const settlement = settleWithin(response.promise, 250);
    writeFileSync(path.join(directory, "release"), "release");
    const settled = await settlement;
    const elapsedMs = performance.now() - released;
    console.info("resource independent settlement", {
      withinBudget: settled !== CLEANUP_DEADLINE, budgetMs: 250, elapsedMs,
    });
    expect(settled === CLEANUP_DEADLINE, "collector did not settle within 250ms after release").toBeFalse();
    expect(elapsedMs, "settlement observed after the independent deadline").toBeLessThanOrEqual(250);
    // Runtime exit follows the response; it has its own bounded cleanup check.
    const exitBegan = performance.now();
    const exit = await settleWithin(exited, SETTLEMENT_STALL_MS);
    console.info("resource collector exit", { exitMs: performance.now() - exitBegan });
    expect(exit, stderr).toBe(0);
    return JSON.parse(stdout) as Awaited<ReturnType<ReturnType<typeof workerTestReader>["read"]>>;
  } finally {
    lines.close();
    await stopFixtureTree(collector);
  }
}

async function awaitWorkerReady(directory: string, marker = "ready"): Promise<void> {
  const ready = path.join(directory, marker);
  // The independent collector adds a cold module load (about 500ms locally)
  // before worker bootstrap. This startup guard is outside both phase budgets.
  const deadline = performance.now() + 5_000;
  while (!existsSync(ready) && performance.now() < deadline) await Bun.sleep(5);
  expect(existsSync(ready), "worker never acknowledged the pre-effect barrier").toBeTrue();
}

function errno(code: string): NodeJS.ErrnoException {
  const error = new Error(code) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function referencedHandles(): Set<unknown> {
  const active = (process as NodeJS.Process & { _getActiveHandles(): unknown[] })._getActiveHandles();
  return new Set(active.filter((handle) => {
    const ref = (handle as { hasRef?: () => boolean }).hasRef;
    return typeof ref !== "function" || ref.call(handle);
  }));
}

function newReferencedHandleCount(baseline: Set<unknown>): number {
  return [...referencedHandles()].filter((handle) => !baseline.has(handle)).length;
}

async function withResourceWorkerScript<T>(
  lines: string[] | ((directory: string) => string[]),
  task: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "llv-resource-worker-"));
  const executable = path.join(directory, "fixture-worker");
  const body = typeof lines === "function" ? lines(directory) : lines;
  writeFileSync(executable, ["#!/bin/sh", ...body, ""].join("\n"));
  chmodSync(executable, 0o700);
  const previousExecutable = process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
  process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = executable;
  try {
    return await task(directory);
  } finally {
    if (previousExecutable === undefined) delete process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
    else process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = previousExecutable;
    const leakedGroups = await fixtureProcessGroupsAfterQuietInterval(executable);
    killConfirmedFixtureProcessGroups(executable, leakedGroups);
    const survivingGroups = await fixtureProcessGroupsAfterQuietInterval(executable);
    rmSync(directory, { recursive: true, force: true });
    expect(survivingGroups, `fixture process groups still present after cleanup: ${leakedGroups.map((group) => group.pgid).join(",")}`).toEqual([]);
    expect(leakedGroups, "fixture process groups present after test settlement").toEqual([]);
  }
}

async function withResourceWorkerChunks<T>(
  chunks: Buffer[],
  task: (directory: string) => Promise<T>,
): Promise<T> {
  const directory = mkdtempSync(path.join(os.tmpdir(), "llv-resource-worker-chunks-"));
  const executable = path.join(directory, "fixture-worker");
  const pidFile = path.join(directory, "pid");
  const encodedChunks = JSON.stringify(chunks.map((chunk) => chunk.toString("base64")));
  writeFileSync(executable, [
    `#!${NODE_BIN}`,
    'const { readFileSync, writeFileSync } = require("node:fs");',
    `writeFileSync(${JSON.stringify(pidFile)}, readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0]);`,
    `const chunks = ${encodedChunks}.map((chunk) => Buffer.from(chunk, "base64"));`,
    "let index = 0;",
    "const writeNext = () => {",
    "  if (index === chunks.length) { process.exitCode = 7; return; }",
    "  process.stderr.write(chunks[index], () => { index += 1; setTimeout(writeNext, 20); });",
    "};",
    "writeNext();",
    "",
  ].join("\n"));
  chmodSync(executable, 0o700);
  const previousExecutable = process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
  process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = executable;
  try {
    return await task(directory);
  } finally {
    if (previousExecutable === undefined) delete process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
    else process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = previousExecutable;
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A payload as a read serves it: the table stamped with its own capture. */
function stamped(payload: ResourcesPayload, capturedAt: number, stale: boolean): ResourcesPayload {
  return { ...payload, sessionsCapturedAt: new Date(capturedAt).toISOString(), sessionsStale: stale };
}

function gatedInProcessReader() {
  const payload: ResourcesPayload = { system: null, sessions: [] };
  const diagnostic = { fresh: false, status: "complete" as const, durationMs: 0, phases: {
    systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
  } };
  let builds = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const reader = createResourcesReader(async () => {
    builds += 1;
    await gate;
    return payload;
  }, () => null, Date.now, () => diagnostic, { inProcess: true, collectorId: "pending-fixture", initial: null, persist: () => true });
  return { reader, release, builds: () => builds };
}

test("a bounded ordinary read reports a first collection as pending and the next read serves it", async () => {
  const { reader, release, builds } = gatedInProcessReader();

  const pending = await reader.read(false, { waitMs: 5 });
  expect(pending.diagnostic).toMatchObject({ status: "pending", cache: { status: "miss" } });
  expect(pending.diagnostic).not.toHaveProperty("degradedReason");
  expect(pending.payload).toMatchObject({ sessions: [], sessionsCapturedAt: null, sessionsStale: true });

  /* The wait ended; the collection did not. A second caller joins it. */
  const again = await reader.read(false, { waitMs: 5 });
  expect(again.diagnostic.status).toBe("pending");
  expect(builds()).toBe(1);

  release();
  await new Promise<void>((resolve) => setTimeout(resolve, 5));
  const served = await reader.read(false, { waitMs: 5 });
  expect(served.diagnostic).toMatchObject({ status: "complete", cache: { status: "memory" } });
  expect(served.payload.sessionsStale).toBe(false);
  expect(builds()).toBe(1);
});

test("a fresh read waits for its observation whatever the ordinary budget", async () => {
  const { reader, release } = gatedInProcessReader();
  let settled = false;
  const fresh = reader.read(true, { waitMs: 1 }).then((read) => { settled = true; return read; });

  await new Promise<void>((resolve) => setTimeout(resolve, 20));
  expect(settled).toBe(false);
  release();
  expect((await fresh).diagnostic).toMatchObject({ status: "complete", fresh: true });
});

function workerTestReader(options: Parameters<typeof createResourcesReader>[4] = {}) {
  const payload: ResourcesPayload = { system: null, sessions: [] };
  const diagnostic = { fresh: true, status: "complete" as const, durationMs: 0, phases: {
    systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
  } };
  return createResourcesReader(async () => payload, () => null, Date.now, () => diagnostic, {
    readFiles: async () => [],
    initial: {
      generation: 1,
      startedAt: 1,
      completedAt: 2,
      collectorId: "durable",
      value: { payload, diagnostic, hostCount: 0, treeCount: 0, targets: [] },
    },
    ...options,
  });
}

describe("resource observation", () => {
  const preAntigravityMetrics = {
    ...emptyAgentStateMetrics(), at: 1, stuckTurns: 2,
    stuckByEngine: { codex: 2, claude: 0, copilot: 0 },
  };
  const completeMetrics = { ...preAntigravityMetrics, stuckByEngine: { ...preAntigravityMetrics.stuckByEngine, antigravity: 0 } };

  test("durable pre-Antigravity resource metrics are normalized and malformed buckets are rejected", () => {
    const message = JSON.parse(EMPTY_WORKER_MESSAGE);
    const serialize = (agentState: unknown) => JSON.stringify({ version: 1, observation: {
      generation: 1, startedAt: 1, completedAt: 2, collectorId: "worker:fixture",
      value: { payload: { ...message.payload, agentState }, diagnostic: message.diagnostic, hostCount: 0, treeCount: 0, targets: [] },
    } });
    expect(parsePersistedResourceObservation(serialize(preAntigravityMetrics))?.value.payload.agentState).toEqual(completeMetrics);
    expect(parsePersistedResourceObservation(serialize({ ...preAntigravityMetrics, stuckByEngine: { codex: null } }))).toBeNull();
  });

  test("a durable observation carries the load average, and a half-written pair is rejected", () => {
    const message = JSON.parse(EMPTY_WORKER_MESSAGE);
    const base = { ramTotal: 10, ramAvailable: 5, swapTotal: 0, swapUsed: 0, capturedAt: "2100-01-02T12:00:00.000Z" };
    const serialize = (system: unknown) => JSON.stringify({ version: 1, observation: {
      generation: 1, startedAt: 1, completedAt: 2, collectorId: "worker:fixture",
      value: { payload: { ...message.payload, system }, diagnostic: message.diagnostic, hostCount: 0, treeCount: 0, targets: [] },
    } });
    const system = (raw: unknown) => parsePersistedResourceObservation(serialize(raw))?.value.payload.system;
    expect(system({ ...base, loadAverage: 5.8, cpuCores: 24 })).toEqual({ ...base, loadAverage: 5.8, cpuCores: 24 });
    /* Payloads written before the load average existed still load. */
    expect(system(base)).toEqual(base);
    expect(parsePersistedResourceObservation(serialize({ ...base, loadAverage: 5.8 }))).toBeNull();
    expect(parsePersistedResourceObservation(serialize({ ...base, cpuCores: 24 }))).toBeNull();
    expect(parsePersistedResourceObservation(serialize({ ...base, loadAverage: -1, cpuCores: 24 }))).toBeNull();
    expect(parsePersistedResourceObservation(serialize({ ...base, loadAverage: 1, cpuCores: 0 }))).toBeNull();
    expect(parsePersistedResourceObservation(serialize({ ...base, loadAverage: 1, cpuCores: 2.5 }))).toBeNull();
  });

  test("resource observation writes retain the rollback-compatible metrics shape", () => {
    const metrics = { ...emptyAgentStateMetrics(), stuckByEngine: { codex: 1, claude: 0, copilot: 0, antigravity: 4 } };
    const diagnostic = { fresh: true, status: "complete" as const, durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } };
    const serialized = serializeResourceObservationForStorage({ generation: 1, startedAt: 1, completedAt: 2, collectorId: "legacy-shape-fixture",
      value: { payload: { system: null, sessions: [], agentState: metrics }, diagnostic, hostCount: 0, treeCount: 0, targets: [] } });
    const persisted = JSON.parse(serialized).observation.value.payload.agentState;
    expect(validAgentStateMetricsBeforeAntigravity(persisted)).toBe(true);
    expect(persisted.stuckByEngine).toEqual({ codex: 1, claude: 0, copilot: 0 });
    expect(parsePersistedResourceObservation(serialized)?.value.payload.agentState?.stuckByEngine.antigravity).toBe(0);
  });

  test("resource observation writes keep the system reading in the shape earlier releases read", () => {
    const diagnostic = { fresh: true, status: "complete" as const, durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } };
    const memory = { ramTotal: 32, ramAvailable: 9, swapTotal: 8, swapUsed: 1, capturedAt: "2100-01-02T12:00:00.000Z" };
    const live = { ...memory, loadAverage: 5.8, cpuCores: 24 };
    const observation = { generation: 1, startedAt: 1, completedAt: 2, collectorId: "load-shape-fixture",
      value: { payload: { system: live, sessions: [] }, diagnostic, hostCount: 0, treeCount: 0, targets: [] } };
    const serialized = serializeResourceObservationForStorage(observation);
    const stored = JSON.parse(serialized).observation.value.payload.system;
    /* The five keys the strict reader before the load average accepted, and no others. */
    expect(Object.keys(stored).sort()).toEqual(["capturedAt", "ramAvailable", "ramTotal", "swapTotal", "swapUsed"]);
    expect(stored).toEqual(memory);
    expect(parsePersistedResourceObservation(serialized)?.value.payload.system).toEqual(memory);
    /* The live payload the footer reads keeps the pair. */
    expect(observation.value.payload.system).toEqual(live);
    const empty = serializeResourceObservationForStorage({ ...observation, value: { ...observation.value, payload: { system: null, sessions: [] } } });
    expect(JSON.parse(empty).observation.value.payload.system).toBeNull();
  });

  test("worker pre-Antigravity resource metrics are normalized and malformed buckets are rejected", async () => {
    const message = JSON.parse(EMPTY_FRESH_WORKER_MESSAGE);
    for (const agentState of [preAntigravityMetrics, { ...preAntigravityMetrics, stuckByEngine: { codex: null } }]) {
      const frame = JSON.stringify({ ...message, payload: { ...message.payload, agentState } });
      await withResourceWorkerScript([`printf '%s\\n' ${shellQuote(frame)}`], async () => {
        const outcome = await workerTestReader().read(true);
        if (agentState === preAntigravityMetrics) {
          expect(outcome.diagnostic.status).toBe("complete");
          expect(outcome.payload.agentState).toEqual(completeMetrics);
        } else {
          expect(outcome.payload.agentState).toBeUndefined();
          expect(outcome.diagnostic.failure?.cause).toBe("worker-output-invalid");
        }
      });
    }
  });

  test("the packaged worker leaves writable and read-only homes and state trees byte-identical", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "llv-resource-package-purity-"));
    const bundleName = "packaged-resource-worker.mjs";
    try {
      const built = await Bun.build({
        entrypoints: [path.join(import.meta.dir, "resourceCollector.worker.ts")],
        outdir: directory,
        target: "node",
        format: "esm",
        naming: bundleName,
      });
      expect(built.success).toBeTrue();

      for (const writable of [true, false]) {
        const caseDirectory = path.join(directory, writable ? "writable" : "read-only");
        const home = path.join(caseDirectory, "home");
        const state = path.join(caseDirectory, "state");
        mkdirSync(home, { recursive: true });
        mkdirSync(state, { recursive: true });
        writeFileSync(path.join(state, "sentinel"), "state-bytes\n");
        if (!writable) chmodSync(home, 0o500);
        const homeBefore = directorySnapshot(home);
        const stateBefore = directorySnapshot(state);
        const env: Record<string, string | undefined> = {
          ...process.env,
          HOME: home,
          LLV_STATE_DIR: state,
          PATH: "/usr/bin:/bin",
        };
        /* The default backend: a worker that opened the registry would create
           the SQLite store here (#1870). */
        delete env.LLV_AGENT_REGISTRY_SQLITE;
        delete env.XDG_CONFIG_HOME;
        delete env.XDG_CACHE_HOME;
        delete env.LLV_RESOURCE_COLLECTOR_IN_PROCESS;
        delete env.LLV_RESOURCE_OBSERVATION_WORKER;
        const child = Bun.spawn([NODE_BIN, path.join(directory, bundleName)], {
          cwd: process.cwd(),
          env,
          stdin: new Blob(["{\"type\":\"collect\",\"fresh\":false,\"identityEpoch\":null,\"files\":[],\"hosts\":[]}\n"]),
          stdout: "pipe",
          stderr: "pipe",
        });
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);

        expect(exit, writable ? "writable home" : "read-only home").toBe(0);
        expect(stderr, writable ? "writable home" : "read-only home").toBe("");
        expect(JSON.parse(stdout), writable ? "writable home" : "read-only home").toMatchObject({
          type: "observation",
          diagnostic: { status: "complete", fresh: false },
        });
        expect(directorySnapshot(home), writable ? "writable home" : "read-only home").toEqual(homeBefore);
        expect(directorySnapshot(state), writable ? "writable state" : "read-only state").toEqual(stateBefore);
        if (!writable) chmodSync(home, 0o700);
      }
    } finally {
      const readOnlyHome = path.join(directory, "read-only", "home");
      if (existsSync(readOnlyHome)) chmodSync(readOnlyHome, 0o700);
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the collector child leaves shared state byte-identical", async () => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "llv-resource-purity-"));
    const home = path.join(directory, "home");
    const state = path.join(directory, "state");
    mkdirSync(home, { recursive: true });
    mkdirSync(state, { recursive: true });
    const staleTempId = ["00000000", "0000", "4000", "8000", "000000000000"].join("-");
    const staleRegistryTemp = path.join(state, `agent-registry.json.99999999.${staleTempId}.tmp`);
    const scanSentinel = path.join(state, "files-scan-snapshot.json");
    writeFileSync(staleRegistryTemp, "stale-temp-sentinel\n");
    writeFileSync(scanSentinel, "scan-byte-sentinel\n");
    const before = readFileSync(scanSentinel);
    const env: Record<string, string | undefined> = { ...process.env, HOME: home, LLV_STATE_DIR: state };
    delete env.LLV_AGENT_REGISTRY_SQLITE;
    delete env.LLV_RESOURCE_COLLECTOR_IN_PROCESS;
    const child = Bun.spawn([process.execPath, path.join(process.cwd(), "src/lib/resourceCollector.worker.ts")], {
      cwd: process.cwd(),
      env,
      stdin: new Blob(["{\"type\":\"collect\",\"fresh\":false,\"identityEpoch\":null,\"files\":[],\"hosts\":[]}\n"]),
      stdout: "pipe",
      stderr: "pipe",
    });
    try {
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGKILL");
      }, 5_000);
      const [exit, stdout, stderr] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      clearTimeout(timer);
      expect(timedOut).toBeFalse();
      expect(exit).toBe(0);
      expect(stderr).toBe("");
      expect(JSON.parse(stdout)).toMatchObject({
        type: "observation",
        diagnostic: { status: "complete", fresh: false },
      });
      expect(existsSync(staleRegistryTemp)).toBeTrue();
      expect(readFileSync(scanSentinel)).toEqual(before);
      expect(readdirSync(state).sort()).toEqual([path.basename(staleRegistryTemp), path.basename(scanSentinel)].sort());
    } finally {
      child.kill("SIGKILL");
      await child.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  test("the collector child creates nothing in a state directory that holds only a registry, as the Viewer's own owner too", async () => {
    /* #2117: the worker loaded the scanner, whose graph reaches the Claude
       login supervisor (accounts/claudeLogin.ts) — a module-scope singleton
       that creates the account stores and the SQLite file while it loads. The
       worker inherits the Viewer's environment in production, so the
       Viewer's owner token is part of the condition, not an extra. */
    for (const owner of [undefined, "viewer"]) {
      const directory = mkdtempSync(path.join(os.tmpdir(), "llv-resource-state-purity-"));
      const home = path.join(directory, "home");
      const state = path.join(directory, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(state, { recursive: true });
      writeFileSync(path.join(state, "agent-registry.json"), "{}\n");
      const before = directorySnapshot(state);
      const env: Record<string, string | undefined> = { ...process.env, HOME: home, LLV_STATE_DIR: state, LLV_STATE_OWNER: owner };
      delete env.LLV_AGENT_REGISTRY_SQLITE;
      delete env.LLV_RESOURCE_COLLECTOR_IN_PROCESS;
      delete env.LLV_RESOURCE_OBSERVATION_WORKER;
      const child = Bun.spawn([process.execPath, path.join(process.cwd(), "src/lib/resourceCollector.worker.ts")], {
        cwd: process.cwd(),
        env,
        stdin: new Blob(["{\"type\":\"collect\",\"fresh\":false,\"identityEpoch\":null,\"files\":[],\"hosts\":[]}\n"]),
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
      try {
        const [exit, stdout, stderr] = await Promise.all([
          child.exited,
          new Response(child.stdout).text(),
          new Response(child.stderr).text(),
        ]);
        expect(exit, `owner ${owner ?? "none"}: ${stderr}`).toBe(0);
        expect(JSON.parse(stdout), `owner ${owner ?? "none"}`).toMatchObject({ type: "observation", diagnostic: { status: "complete" } });
        expect(readdirSync(state), `owner ${owner ?? "none"}`).toEqual(["agent-registry.json"]);
        expect(directorySnapshot(state), `owner ${owner ?? "none"}`).toEqual(before);
      } finally {
        clearTimeout(timer);
        child.kill("SIGKILL");
        await child.exited;
        rmSync(directory, { recursive: true, force: true });
      }
    }
  });

  test("builds host ownership and metadata from one shared transcript generation", async () => {
    let scans = 0;
    let processTableReads = 0;
    let hostFresh: boolean | null = null;
    const files = [entry];
    const payload = await buildResourceSnapshot(true, {
      readFiles: async () => {
        scans += 1;
        return files;
      },
      readStructuredHosts: async (fresh) => {
        hostFresh = fresh;
        return [structuredRecord];
      },
      processIdentity: (pid) => `${pid}:one`,
      directoryExists: () => true,
      bootEpoch: () => "boot-one",
      listAgentProcesses: () => [],
      proc: {
        systemMemory: () => ({ ramTotal: 1_000, ramAvailable: 750, swapTotal: 100, swapUsed: 25 }),
        ppidMap: () => {
          processTableReads += 1;
          return new Map([[200, 100], [300, 200]]);
        },
        processMemory: () => new Map([
          [100, { rssBytes: 10, swapBytes: 1 }],
          [200, { rssBytes: 20, swapBytes: 2 }],
          [300, { rssBytes: 30, swapBytes: 3 }],
        ]),
      },
    });

    expect(scans).toBe(1);
    expect(processTableReads).toBe(1);
    expect(hostFresh).toBeTrue();
    /* The load average rides on the memory stamp of the same poll. */
    if (process.platform === "win32") expect(payload.system).not.toHaveProperty("loadAverage");
    else expect(payload.system).toMatchObject({ loadAverage: expect.any(Number), cpuCores: expect.any(Number) });
    expect(payload.sessions).toMatchObject([{
      target: STRUCTURED_TARGET,
      panePid: 100,
      kind: "structured",
      path: PATHNAME,
      engine: "codex",
      title: "Issue 31",
      project: "live-log-viewer-next",
      activity: "live",
      lastActiveAt: "1970-01-01T00:00:01.000Z",
      cwd: "/repo",
      rssBytes: 60,
      swapBytes: 6,
      procCount: 3,
    }]);
    expect(lastResourceTargetRefs()).toMatchObject([{ target: STRUCTURED_TARGET, ref: { kind: "structured", pid: 100, startIdentity: "100:one" } }]);
    expect(lastResourceBuildDiagnostic()).toEqual(expect.objectContaining({
      fresh: true,
      status: "complete",
      phases: expect.objectContaining({
        readFiles: expect.any(Number),
        readHosts: expect.any(Number),
        ppidMap: expect.any(Number),
        processMemory: expect.any(Number),
        attach: expect.any(Number),
        serialization: expect.any(Number),
      }),
    }));
  });

  test("accepts a deterministic resource fixture", () => {
    const fixture = {
      system: {
        ramTotal: 34_359_738_368,
        ramAvailable: 21_474_836_480,
        swapTotal: 8_589_934_592,
        swapUsed: 1_073_741_824,
        capturedAt: "2100-01-02T12:00:00.000Z",
      },
      sessions: [],
    };

    expect(parseResourcesFixture(JSON.stringify(fixture))).toEqual(fixture);
    const withLoad = { ...fixture, system: { ...fixture.system, loadAverage: 5.8, cpuCores: 24 } };
    expect(parseResourcesFixture(JSON.stringify(withLoad))).toEqual(withLoad);
    expect(() => parseResourcesFixture(JSON.stringify({ ...fixture, system: { ...fixture.system, loadAverage: 5.8 } }))).toThrow("invalid resources fixture");
    expect(() => parseResourcesFixture(JSON.stringify({ ...fixture, system: { ...fixture.system, loadAverage: -1, cpuCores: 24 } }))).toThrow("invalid resources fixture");
    expect(() => parseResourcesFixture('{"system":{"ramTotal":-1},"sessions":[]}')).toThrow("invalid resources fixture");
  });

  test("durable and worker framing bounds align at the exact declared limit", () => {
    const session = {
      target: "agents:1.0",
      panePid: 100,
      path: null,
      engine: "codex" as const,
      hostConflict: false,
      title: "",
      project: null,
      activity: null,
      lastActiveAt: null,
      cwd: "/repo",
      rssBytes: 1,
      swapBytes: 0,
      procCount: 1,
    };
    const diagnostic = {
      fresh: false,
      status: "complete" as const,
      durationMs: 0,
      phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
    };
    const observation = {
      generation: 1,
      startedAt: 1,
      completedAt: 2,
      collectorId: "worker:1",
      value: { payload: { system: null, sessions: [session] }, diagnostic, hostCount: 1, treeCount: 1, targets: [] },
    };
    const base = JSON.stringify({ version: 1, observation }) + "\n";
    session.title = "x".repeat(RESOURCE_OBSERVATION_MAX_BYTES - Buffer.byteLength(base));
    const boundary = JSON.stringify({ version: 1, observation }) + "\n";
    const workerFrame = JSON.stringify({ type: "observation", payload: observation.value.payload, diagnostic, targets: [] }) + "\n";

    expect(Buffer.byteLength(boundary)).toBe(RESOURCE_OBSERVATION_MAX_BYTES);
    expect(parsePersistedResourceObservation(boundary)).toMatchObject({ generation: 1 });
    expect(Buffer.byteLength(workerFrame) <= RESOURCE_WORKER_OUTPUT_MAX_BYTES).toBeTrue();

    session.title += "x";
    const overLimit = JSON.stringify({ version: 1, observation }) + "\n";
    expect(Buffer.byteLength(overLimit)).toBe(RESOURCE_OBSERVATION_MAX_BYTES + 1);
    expect(parsePersistedResourceObservation(overLimit)).toBeNull();
  });

  test("the exact durable boundary publishes once and one extra byte fails before publication", async () => {
    const collectorId = "worker:boundary";
    const diagnostic = {
      fresh: true,
      status: "complete" as const,
      durationMs: 0,
      phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
    };
    const session = {
      target: "agents:1.0", panePid: 100, path: null, engine: "codex" as const, hostConflict: false,
      title: "", project: null, activity: null, lastActiveAt: null, cwd: "/repo", rssBytes: 1, swapBytes: 0, procCount: 1,
    };
    const value = {
      payload: { system: null, sessions: [session] },
      diagnostic,
      hostCount: 1,
      treeCount: 1,
      targets: [],
      targetEpoch: 0,
    };
    const observation = { generation: 1, startedAt: 1, completedAt: 1, collectorId, value };
    const emptyEnvelope = JSON.stringify({ version: 1, observation }) + "\n";
    session.title = "x".repeat(RESOURCE_OBSERVATION_MAX_BYTES - Buffer.byteLength(emptyEnvelope));
    const workerMessage = () => JSON.stringify({
      type: "observation",
      payload: value.payload,
      diagnostic,
      targets: [],
    });

    const persisted: string[] = [];
    await withResourceWorkerScript((directory) => {
      writeFileSync(path.join(directory, "message"), workerMessage() + "\n");
      return [`cat "${path.join(directory, "message")}"`];
    }, async () => {
      const reader = createResourcesReader(async () => value.payload, () => null, () => 1, () => diagnostic, {
        collectorId,
        readFiles: async () => [],
        persist: (candidate) => {
          persisted.push(JSON.stringify({ version: 1, observation: candidate }) + "\n");
          return true;
        },
      });
      expect((await reader.read(true)).payload.sessions).toHaveLength(1);
      await reader.read();
    });
    expect(persisted).toHaveLength(1);
    expect(Buffer.byteLength(persisted[0]!)).toBe(RESOURCE_OBSERVATION_MAX_BYTES);

    session.title += "x";
    let overLimitPersistAttempts = 0;
    await withResourceWorkerScript((directory) => {
      writeFileSync(path.join(directory, "message"), workerMessage() + "\n");
      return [
        `printf x >> "${path.join(directory, "workers")}"`,
        `cat "${path.join(directory, "message")}"`,
      ];
    }, async (directory) => {
      const reader = createResourcesReader(async () => value.payload, () => null, () => 1, () => diagnostic, {
        collectorId,
        readFiles: async () => [],
        persist: () => {
          overLimitPersistAttempts += 1;
          return false;
        },
      });
      expect((await reader.read(true)).payload.sessions).toHaveLength(0);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
    });
    expect(overLimitPersistAttempts).toBe(0);
  });

  test("worker launch selection pairs existing workers with source, standalone, and prepack runtimes", () => {
    const sourceCwd = "/checkout";
    const standaloneCwd = "/checkout/.next/standalone";
    const prepackCwd = "/extracted/dist/standalone";
    const sourceWorker = `${sourceCwd}/src/lib/resourceCollector.worker.ts`;
    const sourceBundle = `${sourceCwd}/.next/server/resource-collector-worker.js`;
    const standaloneBundle = `${standaloneCwd}/.next/server/resource-collector-worker.js`;
    const prepackBundle = `${prepackCwd}/.next/server/resource-collector-worker.js`;
    const bunContainer = "/usr/local/bin/bun-container";
    const resolve = (cwd: string, present: string[], env: NodeJS.ProcessEnv = {
      NODE_ENV: "test",
      LLV_BUN_EXECUTABLE: "/usr/bin/bun",
    }) => resolveResourceWorkerLaunch({
      cwd,
      env,
      execPath: "/usr/bin/node",
      exists: (pathname) => present.includes(pathname),
      versions: {},
    });

    expect(resolve(sourceCwd, [sourceWorker, sourceBundle, bunContainer])).toEqual({ executable: bunContainer, workerPath: sourceWorker });
    expect(resolve(sourceCwd, [sourceWorker, sourceBundle])).toEqual({ executable: "/usr/bin/bun", workerPath: sourceBundle });
    expect(resolve(sourceCwd, [sourceWorker])).toEqual({ executable: "bun", workerPath: sourceWorker });
    expect(resolve(sourceCwd, [sourceWorker], {
      NODE_ENV: "test",
      LLV_RESOURCE_COLLECTOR_EXECUTABLE: "/fixture/worker",
    })).toEqual({ executable: "/fixture/worker", workerPath: sourceWorker });
    expect(resolve(sourceCwd, [sourceWorker, sourceBundle], {
      NODE_ENV: "test",
      LLV_RESOURCE_COLLECTOR_EXECUTABLE: "/usr/bin/node",
    })).toEqual({ executable: "/usr/bin/node", workerPath: sourceBundle });

    for (const [layout, cwd, bundle] of [
      ["standalone", standaloneCwd, standaloneBundle],
      ["prepack", prepackCwd, prepackBundle],
    ] as const) {
      expect(resolve(cwd, [bundle, bunContainer]), `${layout} with bun-container`).toEqual({
        executable: "/usr/bin/bun",
        workerPath: bundle,
      });
      expect(resolve(cwd, [bundle]), `${layout} without bun-container`).toEqual({
        executable: "/usr/bin/bun",
        workerPath: bundle,
      });
      expect(resolve(cwd, [bundle], {
        NODE_ENV: "test",
        LLV_RESOURCE_COLLECTOR_EXECUTABLE: "/fixture/worker",
      }), `${layout} executable override`).toEqual({ executable: "/fixture/worker", workerPath: bundle });
    }
  });
});

describe("kill-target allowlist", () => {
  test("durable display hydration grants no kill capability until a current observation", async () => {
    const targetRef = ref(900, 111, "%11");
    const session = {
      target: "agents:1.0",
      kind: "structured" as const,
      panePid: 111,
      path: null,
      engine: "codex" as const,
      hostConflict: false,
      title: null,
      project: null,
      activity: null,
      lastActiveAt: null,
      cwd: "/repo",
      rssBytes: 1,
      swapBytes: 0,
      procCount: 1,
    };
    const diagnostic = {
      fresh: true,
      status: "complete" as const,
      durationMs: 0,
      phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
    };
    const message = JSON.stringify({
      type: "observation",
      payload: { system: null, sessions: [session] },
      diagnostic,
      targets: [{ target: session.target, ref: targetRef }],
    });

    await withResourceWorkerScript([`printf '%s\\n' '${message}'`], async () => {
      resetResourcesForTests();
      const reader = workerTestReader({
        initial: {
          generation: 7,
          startedAt: 1,
          completedAt: 2,
          collectorId: "prior-runtime",
          value: {
            payload: { system: null, sessions: [session] },
            diagnostic,
            hostCount: 1,
            treeCount: 1,
            targets: [{ target: session.target, ref: targetRef }],
          },
        },
      });

      expect((await reader.read()).payload.sessions).toHaveLength(1);
      expect(allowedStructuredHostTarget(session.target)).toBeNull();
      await reader.read(true);
      expect(allowedStructuredHostTarget(session.target)).toEqual(targetRef);
    });
  });

  test("a worker collection started before target consumption cannot restore it", async () => {
    const targetRef = ref(900, 111, "%11");
    const session = {
      target: "agents:1.0", kind: "structured" as const, panePid: 111, path: null, engine: "codex" as const, hostConflict: false,
      title: null, project: null, activity: null, lastActiveAt: null, cwd: "/repo", rssBytes: 1, swapBytes: 0, procCount: 1,
    };
    const message = JSON.stringify({
      type: "observation",
      payload: { system: null, sessions: [session] },
      diagnostic: {
        fresh: true, status: "complete", durationMs: 0,
        phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
      },
      targets: [{ target: session.target, ref: targetRef }],
    });

    await withResourceWorkerScript([`printf '%s\\n' '${message}'`], async () => {
      resetResourcesForTests();
      noteSessionTargets([{ target: session.target, ref: targetRef }]);
      const started = deferred<void>();
      const release = deferred<never[]>();
      let handoffs = 0;
      const reader = workerTestReader({
        readFiles: async () => {
          handoffs += 1;
          if (handoffs === 1) {
            started.resolve();
            return release.promise;
          }
          return [];
        },
      });

      const stale = reader.read(true);
      await started.promise;
      consumeKillTarget(session.target);
      release.resolve([]);
      await stale;
      expect(allowedStructuredHostTarget(session.target)).toBeNull();

      await reader.read(true);
      expect(allowedStructuredHostTarget(session.target)).toEqual(targetRef);
    });
  });

  test("an in-process collection started before target consumption cannot restore it", async () => {
    resetResourcesForTests();
    noteSessionTargets([{
      target: STRUCTURED_TARGET,
      ref: {
        kind: "structured", pid: 100, startIdentity: "100:one", bootEpoch: "boot-one", engine: "codex", sessionId: SESSION_ID,
        conversationId: null, seat: false, turnBusy: false, owned: true, lastActiveAt: null,
      },
    }]);
    const started = deferred<void>();
    const release = deferred<void>();
    let builds = 0;
    const reader = createResourcesReader((fresh) => buildResourceSnapshot(fresh, {
      readFiles: async () => {
        builds += 1;
        if (builds === 1) {
          started.resolve();
          await release.promise;
        }
        return [entry];
      },
      readStructuredHosts: async () => [structuredRecord],
      processIdentity: (pid) => `${pid}:one`,
      directoryExists: () => true,
      bootEpoch: () => "boot-one",
      listAgentProcesses: () => [],
      proc: {
        systemMemory: () => null,
        ppidMap: () => new Map([[200, 100]]),
        processMemory: () => new Map([[100, { rssBytes: 1, swapBytes: 0 }], [200, { rssBytes: 1, swapBytes: 0 }]]),
      },
    }), () => null, Date.now, lastResourceBuildDiagnostic, { inProcess: true });

    const stale = reader.read(true);
    await started.promise;
    consumeKillTarget(STRUCTURED_TARGET);
    release.resolve();
    await stale;
    expect(allowedStructuredHostTarget(STRUCTURED_TARGET)).toBeNull();

    await reader.read(true);
    expect(allowedStructuredHostTarget(STRUCTURED_TARGET)).toMatchObject({ kind: "structured", pid: 100, startIdentity: "100:one" });
  });

  test("nothing is killable before a snapshot exists", () => {
    noteSessionTargets([]);
    expect(allowedStructuredHostTarget("agents:1.0")).toBeNull();
    expect(allowedStructuredHostTarget("")).toBeNull();
  });

  test("only targets from the last snapshot pass, each with its pane id and pid", () => {
    noteSessionTargets([
      { target: "agents:1.0", ref: ref(900, 111, "%11") },
      { target: "agents:2.0", ref: ref(900, 222, "%22") },
    ]);
    expect(allowedStructuredHostTarget("agents:1.0")).toEqual(ref(900, 111, "%11"));
    expect(allowedStructuredHostTarget("agents:2.0")).toEqual(ref(900, 222, "%22"));
    expect(allowedStructuredHostTarget("agents:3.0")).toBeNull();
    expect(allowedStructuredHostTarget("main:0.0")).toBeNull();
  });

  test("a new snapshot fully replaces the allowlist", () => {
    noteSessionTargets([{ target: "agents:1.0", ref: ref(900, 111, "%11") }]);
    noteSessionTargets([{ target: "agents:2.0", ref: ref(900, 222, "%22") }]);
    expect(allowedStructuredHostTarget("agents:1.0")).toBeNull();
    expect(allowedStructuredHostTarget("agents:2.0")).toEqual(ref(900, 222, "%22"));
  });

  test("a consumed target no longer passes — tmux may reuse its coordinates", () => {
    noteSessionTargets([
      { target: "agents:1.0", ref: ref(900, 111, "%11") },
      { target: "agents:2.0", ref: ref(900, 222, "%22") },
    ]);
    consumeKillTarget("agents:1.0");
    expect(allowedStructuredHostTarget("agents:1.0")).toBeNull();
    expect(allowedStructuredHostTarget("agents:2.0")).toEqual(ref(900, 222, "%22"));
  });

  test("an older observation cannot re-arm a concurrently consumed target", () => {
    applyResourceTargets(2, [{ target: "agents:1.0", ref: ref(900, 111, "%11") }]);
    consumeKillTarget("agents:1.0");
    applyResourceTargets(1, [{ target: "agents:1.0", ref: ref(900, 111, "%11") }]);
    expect(allowedStructuredHostTarget("agents:1.0")).toBeNull();
  });

  test("a reset drops the global reader, diagnostics, and allowlist", () => {
    noteSessionTargets([{ target: "agents:1.0", ref: ref(900, 111, "%11") }]);
    resetResourcesForTests();
    expect(allowedStructuredHostTarget("agents:1.0")).toBeNull();
    expect(lastResourceBuildDiagnostic()).toBeNull();
  });
});

describe("resource recurring reads", () => {
  test.skipIf(process.platform === "win32").each([
    { backend: "portable", probe: "vm_stat", fallback: false, serving: false },
    { backend: "portable", probe: "vm.swapusage", fallback: false, serving: false },
    { backend: "portable", probe: "ps", fallback: false, serving: false },
    { backend: "portable", probe: "lsof", fallback: false, serving: false },
    { backend: "portable", probe: "rss", fallback: false, serving: false },
    { backend: "portable", probe: "kern.boottime", fallback: false, serving: false },
    { backend: "windows", probe: "powershell.exe", fallback: false, serving: false },
    { backend: "portable", probe: "ps", fallback: true, serving: false },
    { backend: "portable", probe: "lsof", fallback: true, serving: false },
    { backend: "windows", probe: "powershell.exe", fallback: true, serving: false },
    { backend: "portable", probe: "lsof-scoped", fallback: true, serving: true },
    { backend: "portable", probe: "lsof-transcript", fallback: true, serving: true },
    { backend: "portable", probe: "vm_stat", fallback: false, serving: true },
  ])("$backend production read keeps a held $probe probe off the event loop (scanner fallback: $fallback, serving: $serving)", async ({ backend, probe, fallback, serving }) => {
    const directory = mkdtempSync(path.join(os.tmpdir(), "resource-held-probe-"));
    const fixture = path.join(import.meta.dir, "resources.heldProbe.fixture.ts");
    const isolatedHome = path.join(directory, "home");
    const isolatedTemp = path.join(directory, "tmp");
    mkdirSync(isolatedHome, { recursive: true });
    mkdirSync(isolatedTemp, { recursive: true });
    const heldFile = path.join(isolatedTemp, `claude-${process.getuid?.() ?? 0}`, "project", "session", "tasks", "held.output");
    const claudeHome = path.join(isolatedHome, "claude");
    const heldTranscript = path.join(claudeHome, "projects", "held-project", "session.jsonl");
    if (fallback) mkdirSync(path.dirname(heldFile), { recursive: true });
    if (fallback) writeFileSync(heldFile, "fixture output");
    if (fallback) {
      mkdirSync(path.dirname(heldTranscript), { recursive: true });
      writeFileSync(heldTranscript, [
        { type: "session_meta", payload: { cwd: "/fixture/project" } },
        { type: "event_msg", payload: { type: "task_started" } },
      ].map(record => JSON.stringify(record)).join("\n") + "\n");
    }
    for (const command of ["vm_stat", "sysctl", "ps", "lsof", "powershell.exe"]) {
      writeFileSync(path.join(directory, command),
        `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(fixture)} command ${command} "$@"\n`, { mode: 0o755 });
    }
    const child = Bun.spawn([process.execPath, fixture], {
      env: {
        ...process.env,
        HOME: isolatedHome,
        TMPDIR: isolatedTemp,
        CLAUDE_CODE_TMPDIR: isolatedTemp,
        PATH: `${directory}${path.delimiter}${process.env.PATH ?? ""}`,
        LLV_STATE_DIR: path.join(directory, "state"),
        LLV_STATE_OWNER: "viewer",
        LLV_RESOURCE_COLLECTOR_IN_PROCESS: undefined,
        VIEWER_PROC_BACKEND: backend,
        PORT: "1",
        LLV_TEST_PROBE_DIR: directory,
        LLV_TEST_HELD_PROBE: probe,
        LLV_TEST_REAL_FILE_SCAN: fallback ? "1" : undefined,
        LLV_TEST_HELD_FILE_PATH: heldFile,
        LLV_TEST_HELD_TRANSCRIPT_PATH: heldTranscript,
        LLV_CLAUDE_HOME: claudeHome,
        DELEGATUS_CLAUDE_HOME: claudeHome,
        LLV_TEST_SERVING_RELEASE: serving ? "1" : undefined,
        LLV_FILE_SCANNER_WORKER_DISABLED: fallback ? "1" : undefined,
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const deadline = setTimeout(() => child.kill(), 8_000);
    try {
      const [exit, output, errors] = await Promise.all([
        child.exited,
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
      ]);
      expect(exit, errors || output).toBe(0);
      console.info(output.trim());
    } finally {
      clearTimeout(deadline);
      if (child.exitCode === null) child.kill();
      await child.exited;
      rmSync(directory, { recursive: true, force: true });
    }
  }, 10_000);

  test("disk pressure deadline fallback is limited to macOS and Windows", () => {
    expect(resourcePlatformUsesBoundedPressure("darwin")).toBe(true);
    expect(resourcePlatformUsesBoundedPressure("win32")).toBe(true);
    expect(resourcePlatformUsesBoundedPressure("linux")).toBe(false);
  });

  test("Linux pressure reads preserve the primary response when it outlives the deadline", async () => {
    const primary = deferred<string>();
    let fallbackCalls = 0;
    let settled = false;
    const read = readPressureWithDeadline("linux", performance.now() - 1, () => primary.promise, async () => {
      fallbackCalls++;
      return "persisted fallback";
    }).then(value => { settled = true; return value; });
    await Bun.sleep(20);
    expect(settled).toBe(false);
    expect(fallbackCalls).toBe(0);
    primary.resolve("primary report");
    await expect(read).resolves.toBe("primary report");
    expect(fallbackCalls).toBe(0);
  });

  test.each([
    { platform: "darwin", collector: "in-process", status: "complete" },
    { platform: "win32", collector: "in-process", status: "complete" },
    { platform: "linux", collector: "worker", status: "failed" },
  ])("$platform defaults to the $collector resource collector", async ({ platform, collector, status }) => {
    const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
    const previousOverride = process.env.LLV_RESOURCE_COLLECTOR_IN_PROCESS;
    const payload: ResourcesPayload = { system: null, sessions: [] };
    const diagnostic = { fresh: true, status: "complete" as const, durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } };
    let reader: ReturnType<typeof createResourcesReader>;
    Object.defineProperty(process, "platform", { ...platformDescriptor, value: platform });
    delete process.env.LLV_RESOURCE_COLLECTOR_IN_PROCESS;
    try {
      reader = createResourcesReader(async () => payload, () => null, () => 1, () => diagnostic, {
        readFiles: async () => { throw new Error("fixture worker file handoff"); },
        readHostRecords: async () => [],
      });
    } finally {
      Object.defineProperty(process, "platform", platformDescriptor);
      if (previousOverride !== undefined) process.env.LLV_RESOURCE_COLLECTOR_IN_PROCESS = previousOverride;
    }

    const read = await reader.read(true);
    expect(read.diagnostic.collectorId).toStartWith(`${collector}:`);
    expect(read.diagnostic.status).toBe(status);
    if (collector === "worker") {
      expect(read.diagnostic.failure?.causes).toContain("fixture worker file handoff");
    } else {
      expect(read.diagnostic.failure).toBeUndefined();
      expect(read.payload).toEqual(stamped(payload, 1, false));
    }
  });

  test("the full scaled deadline settles after maximum handoff and TERM-resistant group cleanup", async () => {
    const scale = 0.04;
    const observeTimeoutMs = 30_000 * scale;
    const inputTimeoutMs = 500 * scale;
    const timeoutMs = 29_500 * scale;
    const closeTimeoutMs = 1_000 * scale;
    const headroomMs = 500 * scale;
    // Native cleanup measured 76ms; the derived 70ms reserve cannot contain
    // it. Reserve cleanup inside the same 1,200ms overall observation bound.
    const cleanupTimeoutMs = 250;

    await withResourceWorkerScript((directory) => {
      const descendantPid = path.join(directory, "deadline-descendant-pid");
      const ready = path.join(directory, "deadline-descendant-ready");
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        "trap 'exit 0' TERM INT",
        `sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; : > "$2"; while :; do sleep 1; done' sh "${descendantPid}" "${ready}" &`,
        `while [ ! -e "${ready}" ]; do sleep 0.01; done`,
        "while :; do sleep 0.01; done",
      ];
    }, async (directory) => {
      const began = performance.now();
      const outcome = await workerTestReader({
        // This fixture has no hosts; keep unrelated cold registry imports
        // outside the scaled worker/cleanup budget.
        readHostRecords: async () => [],
        readFiles: async () => {
          await new Promise((resolve) => setTimeout(resolve, inputTimeoutMs));
          return [];
        },
        workerLimits: { observeTimeoutMs, inputTimeoutMs, timeoutMs, closeTimeoutMs, cleanupTimeoutMs, headroomMs },
      }).read(true);
      console.info("resource scaled deadline", { elapsedMs: performance.now() - began, observeTimeoutMs, cleanupTimeoutMs });
      const workerPid = Number(readFileSync(path.join(directory, "pid"), "utf8"));
      const descendantPid = Number(readFileSync(path.join(directory, "deadline-descendant-pid"), "utf8"));

      /* Settled inside the observation deadline: had the collector's own
         observation timer fired first, the cause would read
         observation-timeout, not the worker's. */
      expect(outcome).toMatchObject({ diagnostic: {
        degradedReason: "timeout",
        failure: { cause: "worker-timeout" },
      } });
      expect(processExists(workerPid)).toBeFalse();
      expect(processExists(descendantPid)).toBeFalse();
      expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"))).toEqual([]);
    });
  });

  test("an exited leader cleans up a TERM-resistant descendant that holds both output pipes", async () => {
    await withResourceWorkerScript((directory) => {
      const descendantPid = path.join(directory, "descendant-pid");
      const ready = path.join(directory, "descendant-ready");
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        `sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; : > "$2"; while :; do sleep 1; done' sh "${descendantPid}" "${ready}" &`,
        `while [ ! -e "${ready}" ]; do sleep 0.01; done`,
        "exit 0",
      ];
    }, async (directory) => {
      const outcome = await workerTestReader({ workerLimits: { timeoutMs: 500, closeTimeoutMs: 25 } }).read(true);
      const workerPid = Number(readFileSync(path.join(directory, "pid"), "utf8"));
      const descendantPid = Number(readFileSync(path.join(directory, "descendant-pid"), "utf8"));

      expect(outcome).toMatchObject({ diagnostic: {
        degradedReason: "collector-crash",
        failure: { cause: "worker-exit" },
      } });
      /* Settled on the leader's exit: the pipes the descendant holds never
         close on their own, and waiting on them would have ended as a
         worker-timeout at the 500 ms bound instead of this worker-exit. */
      expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"))).toEqual([]);
      expect(processExists(descendantPid)).toBeFalse();
      await expectProcessAbsentAfterQuietInterval(workerPid, "exited leader");
      await expectProcessAbsentAfterQuietInterval(descendantPid, "pipe-holding descendant");
    });
  });

  test("a complete observation arriving from inherited stdout after leader exit still wins before close", async () => {
    await withResourceWorkerScript((directory) => {
      const writerPid = path.join(directory, "late-writer-pid");
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        `sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; sleep 0.02; printf "%s\\n" "$2"' sh "${writerPid}" '${EMPTY_FRESH_WORKER_MESSAGE}' &`,
        "exit 0",
      ];
    }, async (directory) => {
      const outcome = await settleWithin(workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 400, inputTimeoutMs: 10, timeoutMs: 200, closeTimeoutMs: 100, headroomMs: 100 },
      }).read(true), 300);
      const writerPid = Number(readFileSync(path.join(directory, "late-writer-pid"), "utf8"));

      expect(outcome === CLEANUP_DEADLINE).toBeFalse();
      if (outcome === CLEANUP_DEADLINE) return;
      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(outcome.diagnostic.status).toBe("complete");
      expect(processExists(writerPid)).toBeFalse();
    });
  });

  test("a delayed post-observation stdout flood overrides provisional success with zero residue", async () => {
    await withResourceWorkerScript((directory) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      `readlink /proc/self/ns/pid > "${path.join(directory, "namespace")}"`,
      "trap '' TERM INT",
      `while [ ! -e "${path.join(directory, "release")}" ]; do sleep 0.005; done`,
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "sleep 0.03",
      "printf '%2048s' ''",
      "while :; do sleep 0.01; done",
    ], async (directory) => {
      const baseline = referencedHandles();
      const read = workerTestReader({
        initial: null,
        workerLimits: {
          observeTimeoutMs: 1_000,
          inputTimeoutMs: 10,
          timeoutMs: 500,
          closeTimeoutMs: 150,
          cleanupTimeoutMs: 350,
          headroomMs: 500,
          outputMaxBytes: 1_024,
        },
      }).read(true);
      const pidFile = path.join(directory, "pid");
      const namespaceFile = path.join(directory, "namespace");
      for (let attempt = 0; attempt < 100
        && (!fileHasText(pidFile) || !fileHasText(namespaceFile)); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const workerPid = Number(readFileSync(pidFile, "utf8"));
      const namespaceId = readFileSync(namespaceFile, "utf8").trim();
      const namespaceReference = retainPidNamespaceReference(workerPid, namespaceId);
      writeFileSync(path.join(directory, "release"), "release");
      try {
        const outcome = await read;

        expect(outcome.diagnostic).toMatchObject({
          degradedReason: "collector-crash",
          failure: { cause: "worker-output-limit" },
        });
        expect(Buffer.byteLength(outcome.diagnostic.failure?.stderr ?? "")).toBeLessThanOrEqual(
          RESOURCE_FAILURE_STDERR_MAX_BYTES,
        );
        await expectFloodWorkerAbsent(directory, workerPid, namespaceId);
      } finally {
        closeSync(namespaceReference);
      }
      expect(retainedPidNamespaceReferences(namespaceId), "namespace references").toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(newReferencedHandleCount(baseline), "referenced handles").toBe(0);
    });
  });

  test("a delayed post-observation stderr flood overrides provisional success with bounded diagnostics", async () => {
    await withResourceWorkerScript((directory) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      `readlink /proc/self/ns/pid > "${path.join(directory, "namespace")}"`,
      "trap '' TERM INT",
      `while [ ! -e "${path.join(directory, "release")}" ]; do sleep 0.005; done`,
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "sleep 0.03",
      "printf '%2048s' '' >&2",
      `printf '\n${PASSWORD_LABEL}=post-frame-secret\nsafe post-frame suffix\n' >&2`,
      "while :; do sleep 0.01; done",
    ], async (directory) => {
      const baseline = referencedHandles();
      const read = workerTestReader({
        initial: null,
        workerLimits: {
          observeTimeoutMs: 1_000,
          inputTimeoutMs: 10,
          timeoutMs: 500,
          closeTimeoutMs: 150,
          cleanupTimeoutMs: 350,
          headroomMs: 500,
          outputMaxBytes: 1_024,
        },
      }).read(true);
      const pidFile = path.join(directory, "pid");
      const namespaceFile = path.join(directory, "namespace");
      for (let attempt = 0; attempt < 100
        && (!fileHasText(pidFile) || !fileHasText(namespaceFile)); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const workerPid = Number(readFileSync(pidFile, "utf8"));
      const namespaceId = readFileSync(namespaceFile, "utf8").trim();
      const namespaceReference = retainPidNamespaceReference(workerPid, namespaceId);
      writeFileSync(path.join(directory, "release"), "release");
      try {
        const outcome = await read;
        const stderr = outcome.diagnostic.failure?.stderr ?? "";

        expect(outcome.diagnostic).toMatchObject({
          degradedReason: "collector-crash",
          failure: { cause: "worker-output-limit" },
        });
        expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(RESOURCE_FAILURE_STDERR_MAX_BYTES);
        expect(stderr).toContain("PASSWORD=<redacted>");
        expect(stderr).toContain("safe post-frame suffix");
        expect(stderr).not.toContain("post-frame-secret");
        await expectFloodWorkerAbsent(directory, workerPid, namespaceId);
      } finally {
        closeSync(namespaceReference);
      }
      expect(retainedPidNamespaceReferences(namespaceId), "namespace references").toBe(0);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(newReferencedHandleCount(baseline), "referenced handles").toBe(0);
    });
  });

  test("a successful read settles after a TERM-resistant redirected process group is absent", async () => {
    await withResourceWorkerScript((directory) => {
      const descendantPid = path.join(directory, "redirected-descendant-pid");
      const ready = path.join(directory, "redirected-descendant-ready");
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        "trap 'exit 0' TERM INT",
        `sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; : > "$2"; while :; do sleep 1; done' sh "${descendantPid}" "${ready}" </dev/null >/dev/null 2>&1 &`,
        `while [ ! -e "${ready}" ]; do sleep 0.01; done`,
        `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        "while :; do sleep 0.01; done",
      ];
    }, async (directory) => {
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { timeoutMs: 500, closeTimeoutMs: 150 },
      }).read(true);
      const descendantPid = Number(readFileSync(path.join(directory, "redirected-descendant-pid"), "utf8"));
      const fixtureGroups = confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"));
      const groupPresentAtSettlement = fixtureGroups.length > 0;

      killConfirmedFixtureProcessGroups(path.join(directory, "fixture-worker"), fixtureGroups);
      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(groupPresentAtSettlement).toBeFalse();
      await expectProcessAbsentAfterQuietInterval(descendantPid, "redirected descendant");
    });
  });

  test("success, failure, and timeout settle after redirected and inherited process groups are absent", async () => {
    const fixtures = [
      { name: "success", output: `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`, expected: { fresh: true, status: "complete" } },
      { name: "failure", output: "printf '{invalid}\\n'", expected: { degradedReason: "collector-crash", failure: { cause: "worker-output-invalid" } } },
      { name: "timeout", output: "", expected: { degradedReason: "timeout", failure: { cause: "worker-timeout" } } },
    ] as const;

    for (const pipes of ["redirected", "inherited"] as const) {
      for (const fixture of fixtures) {
        await withResourceWorkerScript((directory) => {
          const descendantPid = path.join(directory, "matrix-descendant-pid");
          const ready = path.join(directory, "matrix-descendant-ready");
          const redirect = pipes === "redirected" ? " </dev/null >/dev/null 2>&1" : "";
          return [
            `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
            "trap 'exit 0' TERM INT",
            `sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; : > "$2"; while :; do sleep 1; done' sh "${descendantPid}" "${ready}"${redirect} &`,
            `while [ ! -e "${ready}" ]; do sleep 0.01; done`,
            fixture.output,
            "while :; do sleep 0.01; done",
          ];
        }, async (directory) => {
          const outcome = await workerTestReader({
            initial: null,
            workerLimits: { timeoutMs: 50, closeTimeoutMs: 50 },
          }).read(true);
          const descendantPid = Number(readFileSync(path.join(directory, "matrix-descendant-pid"), "utf8"));
          const label = `${pipes} ${fixture.name}`;
          const fixtureGroups = confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"));
          const groupPresentAtSettlement = fixtureGroups.length > 0;

          killConfirmedFixtureProcessGroups(path.join(directory, "fixture-worker"), fixtureGroups);
          expect(outcome.diagnostic, label).toMatchObject(fixture.expected);
          expect(groupPresentAtSettlement, label).toBeFalse();
          expect(processExists(descendantPid), label).toBeFalse();
        });
      }
    }
  });

  test("cleanup has a terminal deadline and preserves every primary failure through persistent EPERM", async () => {
    const fixtures = [
      {
        name: "parse",
        lines: ["printf 'parse-trace\\n' >&2", "printf '{invalid}\\n'", "while :; do sleep 0.01; done"],
        expectedCause: "worker-output-invalid",
        expectedStderr: "parse-trace",
        limits: { timeoutMs: 80, outputMaxBytes: 256 },
      },
      {
        name: "crash",
        lines: ["printf 'crash-trace\\n' >&2", "exit 7"],
        expectedCause: "worker-exit",
        expectedStderr: "crash-trace",
        limits: { timeoutMs: 80, outputMaxBytes: 256 },
      },
      {
        name: "output",
        lines: ["printf 'output-trace\\n' >&2", "printf 'xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx\\n'", "while :; do sleep 0.01; done"],
        expectedCause: "worker-output-limit",
        expectedStderr: "output-trace",
        limits: { timeoutMs: 80, outputMaxBytes: 24 },
      },
      {
        name: "timeout",
        lines: ["printf 'timeout-trace\\n' >&2", "while :; do sleep 0.01; done"],
        expectedCause: "worker-timeout",
        expectedStderr: "timeout-trace",
        limits: { timeoutMs: 20, outputMaxBytes: 256 },
      },
    ] as const;

    for (const fixture of fixtures) {
      await withResourceWorkerScript((directory) => [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        "trap 'exit 0' TERM INT",
        ...fixture.lines,
      ], async (directory) => {
        const realKill = process.kill.bind(process);
        const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
          if (pid < 0) throw errno("EPERM");
          return realKill(pid, signal as NodeJS.Signals | number | undefined);
        }) as typeof process.kill);
        const baseline = referencedHandles();
        const read = workerTestReader({
          initial: null,
          workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, closeTimeoutMs: 10, headroomMs: 40, ...fixture.limits },
        }).read(true);
        let initial: Awaited<typeof read> | typeof CLEANUP_DEADLINE;
        try {
          initial = await settleWithin(read, SETTLEMENT_STALL_MS);
        } finally {
          kill.mockRestore();
        }
        killConfirmedFixtureProcessGroups(
          path.join(directory, "fixture-worker"),
          confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")),
        );
        const final = await settleWithin(read, 300);
        await new Promise<void>((resolve) => setImmediate(resolve));
        const handles = newReferencedHandleCount(baseline);

        expect(initial === CLEANUP_DEADLINE, fixture.name).toBeFalse();
        if (initial === CLEANUP_DEADLINE) return;
        expect(initial.diagnostic.failure, fixture.name).toMatchObject({
          cause: fixture.expectedCause,
          stderr: expect.stringContaining(fixture.expectedStderr),
          causes: expect.arrayContaining(["resource collector worker cleanup deadline expired"]),
        });
        expect(final === CLEANUP_DEADLINE, `${fixture.name} final settlement`).toBeFalse();
        expect(handles, `${fixture.name} referenced handles`).toBe(0);
      });
    }
  });

  test("ineffective TERM and SIGKILL settle once with cleanup failure and zero referenced handles", async () => {
    await withResourceWorkerScript((directory) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      "trap '' TERM INT",
      "printf 'ineffective-signal-trace\\n' >&2",
      `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "while :; do sleep 0.01; done",
    ], async (directory) => {
      const realKill = process.kill.bind(process);
      const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
        if (pid !== process.pid) return true;
        return realKill(pid, signal as NodeJS.Signals | number | undefined);
      }) as typeof process.kill);
      const baseline = referencedHandles();
      const read = workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 10, headroomMs: 40 },
      }).read(true);
      let initial: Awaited<typeof read> | typeof CLEANUP_DEADLINE;
      let handles = -1;
      try {
        initial = await settleWithin(read, SETTLEMENT_STALL_MS);
        if (initial !== CLEANUP_DEADLINE) {
          await new Promise<void>((resolve) => setImmediate(resolve));
          handles = newReferencedHandleCount(baseline);
        }
      } finally {
        kill.mockRestore();
      }
      /* No signal reached the worker, so it is still running. A read that
         settled over it was ended by the cleanup deadline and by nothing
         else, whatever the machine's speed. */
      const survivors = confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"));
      killConfirmedFixtureProcessGroups(path.join(directory, "fixture-worker"), survivors);
      await settleWithin(read, 300);

      expect(initial === CLEANUP_DEADLINE).toBeFalse();
      if (initial === CLEANUP_DEADLINE) return;
      expect(survivors.length).toBeGreaterThan(0);
      expect(initial.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: {
          cause: "worker-cleanup",
          stderr: expect.stringContaining("ineffective-signal-trace"),
          causes: expect.arrayContaining(["resource collector worker cleanup deadline expired"]),
        },
      });
      expect(handles).toBe(0);
    });
  });

  test("ESRCH cleanup settles without a secondary failure or referenced handles", async () => {
    await withResourceWorkerScript((directory) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      "read -r _",
      `printf ready > ${shellQuote(path.join(directory, "ready"))}`,
      `while [ ! -e ${shellQuote(path.join(directory, "release"))} ]; do sleep 0.005; done`,
      `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "exit 0",
    ], async (directory) => {
      const realKill = process.kill.bind(process);
      const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
        if (pid < 0) throw errno("ESRCH");
        return realKill(pid, signal as NodeJS.Signals | number | undefined);
      }) as typeof process.kill);
      const baseline = referencedHandles();
      let outcome: Awaited<ReturnType<ReturnType<typeof workerTestReader>["read"]>> | typeof CLEANUP_DEADLINE;
      try {
        const read = workerTestReader({ initial: null }).read(true);
        await awaitWorkerReady(directory);
        const began = performance.now();
        const settlement = settleWithin(read, 200);
        writeFileSync(path.join(directory, "release"), "release");
        outcome = await settlement;
        console.info("resource ESRCH cleanup", { elapsedMs: performance.now() - began });
      } finally {
        kill.mockRestore();
      }
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(outcome === CLEANUP_DEADLINE).toBeFalse();
      if (outcome === CLEANUP_DEADLINE) return;
      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(newReferencedHandleCount(baseline)).toBe(0);
    });
  });

  test("a portable runtime without kernel containment fails closed after bounded cleanup", async () => {
    await withResourceWorkerScript([
      "trap 'exit 0' TERM INT",
      `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "while :; do sleep 0.01; done",
    ], async (directory) => {
      const baseline = referencedHandles();
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 10, headroomMs: 40 },
        workerProcessRuntime: {
          kernelContainment: "unavailable",
          pidAlive: processExists,
          processIdentity: (pid) => procBackend.processIdentity(pid),
          descendants: (pid) => [pid],
          processGroupId,
          processGroupMembers: (groupId) => [groupId],
          signal: (pid, signal) => process.kill(pid, signal),
        },
      }).read(true);
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: {
          cause: "worker-cleanup",
          causes: expect.arrayContaining(["resource collector kernel containment is unavailable"]),
        },
      });
      expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"))).toEqual([]);
      expect(newReferencedHandleCount(baseline)).toBe(0);
    });
  });

  test("an owned escaped descendant retaining inherited pipes is supervised to bounded completion", async () => {
    await withResourceWorkerScript((directory) => {
      const descendantPid = path.join(directory, "escaped-descendant-pid");
      const ready = path.join(directory, "escaped-descendant-ready");
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        `setsid sh -c 'trap "" TERM INT; read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; : > "$2"; while :; do sleep 1; done' sh "${descendantPid}" "${ready}" &`,
        `while [ ! -e "${ready}" ]; do sleep 0.01; done`,
        `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        "exit 0",
      ];
    }, async (directory) => {
      const baseline = referencedHandles();
      const read = workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 400, inputTimeoutMs: 10, timeoutMs: 100, closeTimeoutMs: 30, headroomMs: 80 },
      }).read(true);
      const initial = await settleWithin(read, 250);
      const descendantPid = Number(readFileSync(path.join(directory, "escaped-descendant-pid"), "utf8"));
      if (initial === CLEANUP_DEADLINE) {
        killConfirmedFixtureProcessGroups(
          path.join(directory, "fixture-worker"),
          confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")),
        );
        await settleWithin(read, 300);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      const handles = newReferencedHandleCount(baseline);

      expect(initial === CLEANUP_DEADLINE).toBeFalse();
      if (initial === CLEANUP_DEADLINE) return;
      expect(initial.diagnostic.degradedReason).toBeUndefined();
      expect(processExists(descendantPid)).toBeFalse();
      expect(handles).toBe(0);
    });
  });

  describe("TERM-handler escaped descendants are absent before every worker outcome settles", () => {
    const fixtures = [
      {
        name: "success",
        output: `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        expected: { fresh: true, status: "complete" },
        denyEscaped: false,
        escapedAtSettlement: false,
      },
      {
        name: "malformed output",
        output: "printf '{invalid}\\n'",
        expected: { degradedReason: "collector-crash", failure: { cause: "worker-output-invalid" } },
        denyEscaped: false,
        escapedAtSettlement: false,
      },
      {
        name: "crash",
        output: "",
        expected: { degradedReason: "collector-crash", failure: { cause: "worker-exit" } },
        denyEscaped: false,
        escapedAtSettlement: false,
      },
      {
        name: "timeout",
        output: ":",
        expected: { degradedReason: "timeout", failure: { cause: "worker-timeout" } },
        denyEscaped: false,
        escapedAtSettlement: false,
      },
      {
        name: "denied success cleanup",
        output: `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        expected: { fresh: true, status: "complete" },
        denyEscaped: true,
        escapedAtSettlement: false,
      },
      {
        name: "denied malformed cleanup",
        output: "printf '{invalid}\\n'",
        expected: {
          degradedReason: "collector-crash",
          failure: {
            cause: "worker-output-invalid",
          },
        },
        denyEscaped: true,
        escapedAtSettlement: false,
      },
    ] as const;

    /* One worker lifecycle per test. Twelve in one test shared a single
       5 s test budget, which a busy machine spent before the last of them. */
    for (const pipes of ["inherited", "redirected"] as const) {
      for (const fixture of fixtures) {
        // With individual signals denied, only the death of PID 1 can
        // reap the detached child. Exercise all other cases on both paths.
        const run = fixture.denyEscaped ? namespaceTest : test;
        const requirement = fixture.denyEscaped ? "[requires a private PID namespace] " : "";
        run(`${requirement}${pipes} ${fixture.name}`, () => checkEscape(pipes, fixture));
      }
    }

    async function checkEscape(pipes: "inherited" | "redirected", fixture: typeof fixtures[number]) {
      await withResourceWorkerScript((directory) => {
        const escapedScript = path.join(directory, "escaped-child.cjs");
        const memberScript = path.join(directory, "term-member.cjs");
        const escapedPid = path.join(directory, "term-escaped-pid");
        const escapedReady = path.join(directory, "term-escaped-ready");
        const memberReady = path.join(directory, "term-member-ready");
        writeFileSync(escapedScript, [
          `#!${NODE_BIN}`,
          'const fs = require("node:fs");',
          'const [readyFile] = process.argv.slice(2);',
          'process.on("SIGTERM", () => {});',
          'process.on("SIGINT", () => {});',
          'fs.writeFileSync(readyFile, "ready");',
          'setInterval(() => {}, 1_000);',
          '',
        ].join("\n"));
        writeFileSync(memberScript, [
          `#!${NODE_BIN}`,
          'const fs = require("node:fs");',
          'const { spawn } = require("node:child_process");',
          'const [escapedScript, escapedPid, escapedReady, memberReady, pipes] = process.argv.slice(2);',
          'let handled = false;',
          'process.on("SIGTERM", () => {',
          '  if (handled) return;',
          '  handled = true;',
          '  const stdio = pipes === "inherited" ? ["ignore", "inherit", "inherit"] : "ignore";',
          '  const child = spawn(process.execPath, [escapedScript, escapedReady], { detached: true, stdio });',
          // /proc is mounted in the host PID namespace. The spawning thread
          // has exactly one child, whose host PID is available immediately;
          // the child's Node bootstrap must not race the cleanup deadline.
          '  const hostPid = fs.readFileSync("/proc/thread-self/children", "utf8").trim();',
          '  if (!/^\\d+$/.test(hostPid)) throw new Error("expected one escaped child");',
          '  fs.writeFileSync(escapedPid, hostPid);',
          '  child.unref();',
          // Keep the owner present while cleanup verifies its identity. The
          // later SIGKILL removes it and the escaped child together.
          '  setInterval(() => {}, 1_000);',
          '});',
          // The handler is installed by now; the host PID names this member
          // to the test, which holds cleanup until the handler has run.
          'fs.writeFileSync(memberReady, fs.readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0]);',
          'setInterval(() => {}, 1_000);',
          '',
        ].join("\n"));
        return [
          `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
          `trap 'exit 0' TERM INT`,
          `${NODE_SHELL} "${memberScript}" "${escapedScript}" "${escapedPid}" "${escapedReady}" "${memberReady}" "${pipes}" &`,
          "member_pid=$!",
          `while [ ! -e "${memberReady}" ]; do sleep 0.005; done`,
          "sleep 0.08",
          fixture.name === "crash"
            ? `kill -TERM "$member_pid"; while [ ! -e "${escapedReady}" ]; do sleep 0.005; done; exit 7`
            : fixture.name === "timeout"
              ? `kill -TERM "$member_pid"; while [ ! -e "${escapedReady}" ]; do sleep 0.005; done`
            : fixture.output,
          // Avoid short-lived sleep children racing namespace ownership
          // verification; one blocking child keeps the process tree stable.
          "tail -f /dev/null & wait",
        ];
      }, async (directory) => {
        const baseline = referencedHandles();
        const escapedPidFile = path.join(directory, "term-escaped-pid");
        const memberReadyFile = path.join(directory, "term-member-ready");
        const realKill = process.kill.bind(process);
        let injectedDenial = false;
        let memberTermDelivered = false;
        /* Cleanup gives a member closeTimeoutMs between its SIGTERM and the
           SIGKILL behind it, and the timeout fixture's worker budget can end
           before the member has installed its handler. A member killed before
           its handler runs never escapes anything, and the escape is what
           this test is about. So the first SIGTERM cleanup sends waits for the
           handler to be installed, and the member's own SIGTERM returns once
           the handler has run. No series on this host lost that window by
           itself; a member whose handler is delayed past it shows the loss. */
        const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
          if (fixture.denyEscaped && pid > 0 && signal !== 0 && existsSync(escapedPidFile)
            && pid === Number(readFileSync(escapedPidFile, "utf8"))) {
            injectedDenial = true;
            throw errno("EPERM");
          }
          if (memberTermDelivered || pid <= 0 || signal !== "SIGTERM") {
            return realKill(pid, signal as NodeJS.Signals | number | undefined);
          }
          if (!waitForFixtureText(memberReadyFile)
            || pid !== Number(readFileSync(memberReadyFile, "utf8"))) return realKill(pid, signal);
          memberTermDelivered = true;
          const delivered = realKill(pid, signal);
          waitForFixtureText(escapedPidFile);
          return delivered;
        }) as typeof process.kill);
        let escapedPid = 0;
        let leaked = false;
        let outcome: Awaited<ReturnType<ReturnType<typeof workerTestReader>["read"]>>;
        try {
          /* Only the timeout fixture's worker budget and the SIGTERM to
             SIGKILL window elapse here. The other limits bound a stalled
             fixture: the worker budget covers a member starting on a busy
             machine, cleanup covers both holds above, and the whole
             observation stays inside the default test timeout. */
          outcome = await workerTestReader({
            initial: null,
            workerLimits: {
              observeTimeoutMs: 4_600,
              inputTimeoutMs: 10,
              timeoutMs: fixture.name === "timeout" ? 180 : 2_000,
              closeTimeoutMs: 40,
              cleanupTimeoutMs: 2_250,
              headroomMs: 250,
            },
          }).read(true);
          // Read the completed receipt and sample liveness at settlement;
          // waiting here would allow a late cleanup to hide a leak.
          escapedPid = Number(readFileSync(escapedPidFile, "utf8"));
          expect(escapedPid, `${pipes} ${fixture.name} escaped PID`).toBeGreaterThan(0);
          leaked = processExists(escapedPid);
        } finally {
          kill.mockRestore();
          if (leaked) {
            const executable = path.join(directory, "fixture-worker");
            killConfirmedFixtureProcessGroups(executable, confirmedFixtureProcessGroups(executable));
          }
        }
        await new Promise<void>((resolve) => setImmediate(resolve));
        const label = `${pipes} ${fixture.name}`;

        expect(leaked, `${label} escaped descendant`).toBe(fixture.escapedAtSettlement);
        expect(newReferencedHandleCount(baseline), `${label} referenced handles`).toBe(0);
        if (fixture.denyEscaped) expect(injectedDenial, `${label} injected denial`).toBeTrue();
        expect(outcome.diagnostic, label).toMatchObject(fixture.expected);
      });
    }
  });

  namespaceTest("[requires a private PID namespace] pre-armed owner-mutating TERM descendants observe member-before-root cleanup", async () => {
    const fixtures = [
      {
        name: "success",
        output: `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        timeoutMs: 1_200,
        expected: { status: "complete" },
      },
      {
        name: "malformed output",
        output: "printf '{invalid}\\n'",
        timeoutMs: 1_200,
        expected: { degradedReason: "collector-crash", failure: { cause: "worker-output-invalid" } },
      },
      {
        name: "crash",
        output: "exit 7",
        timeoutMs: 1_200,
        expected: { degradedReason: "collector-crash", failure: { cause: "worker-exit" } },
      },
      {
        name: "timeout",
        output: ":",
        timeoutMs: 650,
        expected: { degradedReason: "timeout", failure: { cause: "worker-timeout" } },
      },
    ] as const;
    const results: Array<{
      owner: "deleted" | "changed";
      outcome: string;
      diagnostic: Awaited<ReturnType<ReturnType<typeof workerTestReader>["read"]>>["diagnostic"];
      descendantAliveAtSettlement: boolean;
    }> = [];

    for (const owner of ["deleted", "changed"] as const) {
      for (const fixture of fixtures) {
        await withResourceWorkerScript((directory) => {
          const escapedScript = path.join(directory, "owner-escaped-child.cjs");
          const memberScript = path.join(directory, "owner-term-member.cjs");
          const escapedPid = path.join(directory, "owner-escaped-pid");
          const escapedNamespace = path.join(directory, "owner-escaped-namespace");
          const escapedReady = path.join(directory, "owner-escaped-ready");
          const memberReady = path.join(directory, "owner-member-ready");
          const transitionArmed = path.join(directory, "owner-transition-armed");
          const transitionOrder = path.join(directory, "owner-transition-order");
          writeFileSync(escapedScript, [
            `#!${NODE_BIN}`,
            'const fs = require("node:fs");',
            'const [pidFile, namespaceFile, readyFile] = process.argv.slice(2);',
            'process.on("SIGTERM", () => {});',
            'process.on("SIGINT", () => {});',
            'const hostPid = fs.readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0];',
            'fs.writeFileSync(pidFile, hostPid);',
            'fs.writeFileSync(namespaceFile, fs.readlinkSync("/proc/self/ns/pid"));',
            'fs.writeFileSync(readyFile, "ready");',
            'setInterval(() => {}, 1_000);',
            '',
          ].join("\n"));
          writeFileSync(memberScript, [
            `#!${NODE_BIN}`,
            'const fs = require("node:fs");',
            'const { spawn } = require("node:child_process");',
            'const [escapedScript, escapedPid, escapedNamespace, escapedReady, memberReady, ownerMode, transitionOrder] = process.argv.slice(2);',
            'let handled = false;',
            'process.on("SIGTERM", () => {',
            '  if (handled) return;',
            '  handled = true;',
            '  fs.appendFileSync(transitionOrder, "member\\n");',
            '  const env = { ...process.env };',
            '  if (ownerMode === "deleted") delete env.LLV_RESOURCE_COLLECTOR_OWNER;',
            '  else env.LLV_RESOURCE_COLLECTOR_OWNER = "changed-owner";',
            '  const child = spawn(process.execPath, [escapedScript, escapedPid, escapedNamespace, escapedReady], {',
            '    detached: true, stdio: "ignore", env,',
            '  });',
            '  child.unref();',
            '  process.exit(0);',
            '});',
            'fs.writeFileSync(memberReady, "ready");',
            'setInterval(() => {}, 1_000);',
            '',
          ].join("\n"));
          return [
            `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
            `readlink /proc/self/ns/pid > "${path.join(directory, "root-namespace")}"`,
            `trap 'printf "root\\n" >> "${transitionOrder}"; exit 0' TERM INT`,
            `${NODE_SHELL} "${memberScript}" "${escapedScript}" "${escapedPid}" "${escapedNamespace}" "${escapedReady}" "${memberReady}" "${owner}" "${transitionOrder}" &`,
            "member_pid=$!",
            `while [ ! -e "${memberReady}" ]; do sleep 0.005; done`,
            `: > "${transitionArmed}"`,
            `while [ ! -e "${path.join(directory, "release")}" ]; do sleep 0.005; done`,
            "sleep 0.08",
            fixture.name === "crash"
              ? `kill -TERM "$member_pid"; while [ ! -e "${escapedReady}" ]; do sleep 0.005; done; exit 7`
              : fixture.output,
            "while :; do sleep 0.01; done",
          ];
        }, async (directory) => {
          const escapedPidFile = path.join(directory, "owner-escaped-pid");
          const escapedNamespaceFile = path.join(directory, "owner-escaped-namespace");
          const read = workerTestReader({
            initial: null,
            workerLimits: {
              observeTimeoutMs: 3_000,
              inputTimeoutMs: 10,
              timeoutMs: fixture.timeoutMs,
              closeTimeoutMs: 250,
              cleanupTimeoutMs: 600,
              headroomMs: 900,
            },
          }).read(true);
          const rootPidFile = path.join(directory, "pid");
          const rootNamespaceFile = path.join(directory, "root-namespace");
          const transitionArmedFile = path.join(directory, "owner-transition-armed");
          const transitionOrderFile = path.join(directory, "owner-transition-order");
          for (let attempt = 0; attempt < 100
            && (!fileHasText(rootPidFile) || !fileHasText(rootNamespaceFile)
              || !existsSync(transitionArmedFile)); attempt += 1) {
            await new Promise((resolve) => setTimeout(resolve, 5));
          }
          expect(existsSync(transitionArmedFile), `${owner} ${fixture.name} owner transition armed`).toBeTrue();
          const rootPid = Number(readFileSync(rootPidFile, "utf8"));
          const rootNamespaceId = readFileSync(rootNamespaceFile, "utf8").trim();
          const namespaceReference = retainPidNamespaceReference(rootPid, rootNamespaceId);
          writeFileSync(path.join(directory, "release"), "release");
          let namespaceId = rootNamespaceId;
          try {
            const diagnostic = (await read).diagnostic;
            for (let attempt = 0; attempt < 40
              && (!fileHasText(escapedPidFile) || !fileHasText(escapedNamespaceFile)); attempt += 1) {
              await new Promise((resolve) => setTimeout(resolve, 5));
            }
            expect(fileHasText(escapedPidFile) && fileHasText(escapedNamespaceFile),
              `${owner} ${fixture.name} spawn: ${JSON.stringify(diagnostic)}`).toBeTrue();
            expect(readFileSync(transitionOrderFile, "utf8").trim().split("\n"),
              `${owner} ${fixture.name} transition order`).toEqual(
              fixture.name === "crash" ? ["member"] : ["member", "root"],
            );
            const escapedPid = Number(readFileSync(escapedPidFile, "utf8"));
            namespaceId = readFileSync(escapedNamespaceFile, "utf8").trim();
            const descendantAliveAtSettlement = processExists(escapedPid);
            results.push({ owner, outcome: fixture.name, diagnostic, descendantAliveAtSettlement });
            if (descendantAliveAtSettlement) killConfirmedFixtureProcessGroups(
              path.join(directory, "fixture-worker"), confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")),
            );
            await expectProcessAbsentAfterQuietInterval(escapedPid, `${owner} ${fixture.name} RED cleanup`);

            expect(namespaceId, `${owner} ${fixture.name} namespace identity`).toBe(rootNamespaceId);
            expect(diagnostic, `${owner} ${fixture.name} primary outcome`).toMatchObject(fixture.expected);
            expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")), `${owner} ${fixture.name} groups`).toEqual([]);
            expect(pidNamespaceMembers(namespaceId), `${owner} ${fixture.name} namespace`).toEqual([]);
            expect(retainedPidNamespaceReferences(namespaceId), `${owner} ${fixture.name} production namespace references`).toBe(1);
            await new Promise((resolve) => setTimeout(resolve, 30));
            expect(processExists(escapedPid), `${owner} ${fixture.name} sustained identity`).toBeFalse();
            expect(pidNamespaceMembers(namespaceId), `${owner} ${fixture.name} sustained namespace`).toEqual([]);
          } finally {
            closeSync(namespaceReference);
          }
          expect(retainedPidNamespaceReferences(namespaceId), `${owner} ${fixture.name} namespace references`).toBe(0);
        });
      }
    }

    const healthySuccesses = results.filter((result) => (
      result.outcome === "success"
      && result.diagnostic.status === "complete"
      && result.diagnostic.degradedReason === undefined
    ));
    expect(healthySuccesses).toHaveLength(2);
    expect(results.filter((result) => (
      result.descendantAliveAtSettlement
      && result.diagnostic.failure?.cause !== "worker-cleanup"
    )), `uncontained outcomes: ${JSON.stringify(results)}`).toEqual([]);
  }, 15_000);

  namespaceTest("[requires a private PID namespace] retains PID namespace membership authority through init disappearance", async () => {
    await withResourceWorkerScript((directory) => {
      const escapedScript = path.join(directory, "retained-namespace-child.cjs");
      const memberScript = path.join(directory, "retained-namespace-member.cjs");
      writeFileSync(escapedScript, [
        `#!${NODE_BIN}`,
        'const fs = require("node:fs");',
        'const [pidFile, namespaceFile, readyFile] = process.argv.slice(2);',
        'process.on("SIGTERM", () => {});',
        'process.on("SIGINT", () => {});',
        'fs.writeFileSync(pidFile, fs.readFileSync("/proc/self/stat", "utf8").split(" ", 1)[0]);',
        'fs.writeFileSync(namespaceFile, fs.readlinkSync("/proc/self/ns/pid"));',
        'fs.writeFileSync(readyFile, "ready");',
        'setInterval(() => {}, 1_000);',
        '',
      ].join("\n"));
      writeFileSync(memberScript, [
        `#!${NODE_BIN}`,
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const [escapedScript, pidFile, namespaceFile, readyFile, memberReady] = process.argv.slice(2);',
        'process.once("SIGTERM", () => {',
        '  const env = { ...process.env };',
        '  delete env.LLV_RESOURCE_COLLECTOR_OWNER;',
        '  const child = spawn(process.execPath, [escapedScript, pidFile, namespaceFile, readyFile], {',
        '    detached: true, stdio: "ignore", env,',
        '  });',
        '  child.unref();',
        '  process.exit(0);',
        '});',
        'fs.writeFileSync(memberReady, "ready");',
        'setInterval(() => {}, 1_000);',
        '',
      ].join("\n"));
      return [
        `readlink /proc/self/ns/pid > "${path.join(directory, "root-namespace")}"`,
        "trap 'exit 0' TERM INT",
        `${NODE_SHELL} "${memberScript}" "${escapedScript}" "${path.join(directory, "escaped-pid")}" "${path.join(directory, "escaped-namespace")}" "${path.join(directory, "escaped-ready")}" "${path.join(directory, "member-ready")}" &`,
        `while [ ! -e "${path.join(directory, "member-ready")}" ]; do sleep 0.005; done`,
        `while [ ! -e "${path.join(directory, "release")}" ]; do sleep 0.005; done`,
        `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        "while :; do sleep 0.01; done",
      ];
    }, async (directory) => {
      const baseline = referencedHandles();
      const read = workerTestReader({
        initial: null,
        workerLimits: {
          observeTimeoutMs: 2_000,
          inputTimeoutMs: 10,
          timeoutMs: 1_200,
          closeTimeoutMs: 250,
          cleanupTimeoutMs: 600,
          headroomMs: 700,
        },
      }).read(true);
      const rootNamespaceFile = path.join(directory, "root-namespace");
      for (let attempt = 0; attempt < 100 && !fileHasText(rootNamespaceFile); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      expect(fileHasText(rootNamespaceFile)).toBeTrue();
      const namespaceId = readFileSync(rootNamespaceFile, "utf8").trim();
      const retainedReferences = retainedPidNamespaceReferences(namespaceId);
      writeFileSync(path.join(directory, "release"), "release");
      const outcome = await read;
      const escapedPidFile = path.join(directory, "escaped-pid");
      const escapedNamespaceFile = path.join(directory, "escaped-namespace");
      for (let attempt = 0; attempt < 40
        && (!fileHasText(escapedPidFile) || !fileHasText(escapedNamespaceFile)); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      const escapedPid = fileHasText(escapedPidFile) ? Number(readFileSync(escapedPidFile, "utf8")) : 0;
      const escapedAliveAtSettlement = escapedPid > 0 && processExists(escapedPid);
      const namespaceMembersAtSettlement = pidNamespaceMembers(namespaceId);
      const referencesAtSettlement = retainedPidNamespaceReferences(namespaceId);
      if (escapedAliveAtSettlement) killConfirmedFixtureProcessGroups(
        path.join(directory, "fixture-worker"), confirmedFixtureProcessGroups(path.join(directory, "fixture-worker")),
      );
      await new Promise((resolve) => setTimeout(resolve, 30));
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(retainedReferences).toBeGreaterThan(0);
      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(escapedPid).toBeGreaterThan(0);
      expect(escapedAliveAtSettlement).toBeFalse();
      expect(namespaceMembersAtSettlement).toEqual([]);
      expect(referencesAtSettlement).toBe(0);
      expect(newReferencedHandleCount(baseline)).toBe(0);
    });
  });

  namespaceTest("[requires a private PID namespace] six pre-armed concurrent containment cleanups stay healthy and reach exact zero", async () => {
    await withResourceWorkerScript((directory) => {
      const memberScript = path.join(directory, "concurrent-term-member.cjs");
      writeFileSync(memberScript, [
        `#!${NODE_BIN}`,
        'const fs = require("node:fs");',
        'const { spawn } = require("node:child_process");',
        'const [directory, key] = process.argv.slice(2);',
        'let handled = false;',
        'process.on("SIGTERM", () => {',
        '  if (handled) return;',
        '  handled = true;',
        '  const env = { ...process.env };',
        '  delete env.LLV_RESOURCE_COLLECTOR_OWNER;',
        '  const script = [',
        '    "trap \\\"\\\" TERM INT",',
        '    "read host_pid _ < /proc/self/stat",',
        '    `printf \'%s\' \\\"$host_pid\\\" > \\\"$1/${key}.pid\\\"`,',
        '    `readlink /proc/self/ns/pid > \\\"$1/${key}.namespace\\\"`,',
        '    `: > \\\"$1/${key}.ready\\\"`,',
        '    "while :; do sleep 1; done",',
        '  ].join("; ");',
        '  const child = spawn("/bin/sh", ["-c", script, "sh", directory], { detached: true, stdio: "ignore", env });',
        '  child.unref();',
        '  process.exit(0);',
        '});',
        'fs.writeFileSync(`${directory}/${key}.member`, "ready");',
        'setInterval(() => {}, 1_000);',
        '',
      ].join("\n"));
      return [
        "read host_pid _ < /proc/self/stat",
        `printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        `readlink /proc/self/ns/pid > "${directory}/$host_pid.root-namespace"`,
        "trap 'exit 0' TERM INT",
        `${NODE_SHELL} "${memberScript}" "${directory}" "$host_pid" &`,
        `while [ ! -e "${directory}/$host_pid.member" ]; do sleep 0.005; done`,
        `while [ ! -e "${directory}/$host_pid.release" ]; do sleep 0.005; done`,
        `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        "while :; do sleep 0.01; done",
      ];
    }, async (directory) => {
      const baseline = referencedHandles();
      // The fixture deliberately withholds responses at an all-six barrier.
      // Start its observation clocks at release; cleanup keeps real timers and
      // its original limits, including the member-before-root TERM grace.
      const realSetTimeout = globalThis.setTimeout;
      const observationTimers: Array<ReturnType<typeof setTimeout>> = [];
      let preparing = true;
      const timers = spyOn(globalThis, "setTimeout").mockImplementation(((
        callback: (...args: unknown[]) => void, delay?: number, ...args: unknown[]
      ) => {
        if (delay !== 1_200 && delay !== 3_000) return realSetTimeout(callback, delay, ...args);
        const timer = realSetTimeout(() => { if (!preparing) callback(...args); }, delay);
        observationTimers.push(timer);
        return timer;
      }) as typeof setTimeout);
      const namespaceReferences: Array<{ key: string; namespaceId: string; fd: number }> = [];
      const reads: ReturnType<ReturnType<typeof workerTestReader>["read"]>[] = [];
      try {
        for (let i = 0; i < 6; i++) reads.push(workerTestReader({
          initial: null,
          workerLimits: {
            observeTimeoutMs: 3_000,
            inputTimeoutMs: 10,
            timeoutMs: 1_200,
            closeTimeoutMs: 250,
            cleanupTimeoutMs: 600,
            headroomMs: 900,
          },
        }).read(true));
        for (let attempt = 0; attempt < 200
          && readdirSync(directory).filter((name) => /^\d+\.root-namespace$/.test(name)
            && fileHasText(path.join(directory, name))
            && fileHasText(path.join(directory, name.replace(".root-namespace", ".member")))).length < 6; attempt += 1) {
          await new Promise((resolve) => realSetTimeout(resolve, 5));
        }
        const rootNamespaceFiles = readdirSync(directory).filter((name) => /^\d+\.root-namespace$/.test(name)
          && fileHasText(path.join(directory, name))
          && fileHasText(path.join(directory, name.replace(".root-namespace", ".member"))));
        expect(rootNamespaceFiles).toHaveLength(6);
        for (const filename of rootNamespaceFiles) {
          const key = filename.slice(0, -".root-namespace".length);
          const namespaceId = readFileSync(path.join(directory, filename), "utf8").trim();
          namespaceReferences.push({ key, namespaceId, fd: retainPidNamespaceReference(Number(key), namespaceId) });
        }
        expect(new Set(namespaceReferences.map(({ namespaceId }) => namespaceId)).size).toBe(6);
        let settledCount = 0;
        const completed = Promise.all(reads.map(async (read) => {
          const outcome = await read;
          settledCount += 1;
          return outcome;
        }));
        expect(settledCount).toBe(0);
        expect(observationTimers).toHaveLength(12);
        preparing = false;
        for (const timer of observationTimers) timer.refresh();
        timers.mockRestore();
        for (const { key } of namespaceReferences) writeFileSync(path.join(directory, `${key}.release`), "release");
        const outcomes = await completed;
        expect(settledCount).toBe(6);
        const pidFiles = readdirSync(directory).filter((name) => /^\d+\.pid$/.test(name));
        expect(outcomes).toHaveLength(6);
        expect(outcomes.every((outcome) => (
          outcome.diagnostic.status === "complete" && outcome.diagnostic.degradedReason === undefined
        )), JSON.stringify(outcomes.map((outcome) => outcome.diagnostic))).toBeTrue();
        expect(pidFiles).toHaveLength(6);
        // One census covers all six namespaces at each observation boundary.
        const namespaceIds = namespaceReferences.map(({ namespaceId }) => namespaceId);
        const membersAtSettlement = pidNamespaceMembership(namespaceIds);
        for (const pidFile of pidFiles) {
          const key = pidFile.slice(0, -4);
          const escapedPid = Number(readFileSync(path.join(directory, pidFile), "utf8"));
          const namespaceId = readFileSync(path.join(directory, `${key}.namespace`), "utf8").trim();
          expect(namespaceId, `${key} namespace identity`).toBe(
            namespaceReferences.find((item) => item.key === key)?.namespaceId ?? "missing namespace reference",
          );
          expect(processExists(escapedPid), `${key} identity`).toBeFalse();
          expect(membersAtSettlement.get(namespaceId), `${key} namespace`).toEqual([]);
          expect(retainedPidNamespaceReferences(namespaceId), `${key} production namespace references`).toBe(1);
        }
        expect(confirmedFixtureProcessGroups(path.join(directory, "fixture-worker"))).toEqual([]);
        await new Promise((resolve) => setTimeout(resolve, 30));
        const membersAfterQuietInterval = pidNamespaceMembership(namespaceIds);
        for (const pidFile of pidFiles) {
          const key = pidFile.slice(0, -4);
          const escapedPid = Number(readFileSync(path.join(directory, pidFile), "utf8"));
          const namespaceId = readFileSync(path.join(directory, `${key}.namespace`), "utf8").trim();
          expect(processExists(escapedPid), `${key} sustained identity`).toBeFalse();
          expect(membersAfterQuietInterval.get(namespaceId), `${key} sustained namespace`).toEqual([]);
        }
      } finally {
        timers.mockRestore();
        // An assertion at the barrier must also restart the worker deadlines.
        // Clearing the held timers first would strand every pending read.
        if (preparing) {
          preparing = false;
          for (const timer of observationTimers) timer.refresh();
        }
        await Promise.allSettled(reads);
        for (const timer of observationTimers) clearTimeout(timer);
        for (const reference of namespaceReferences) closeSync(reference.fd);
      }
      for (const { key, namespaceId } of namespaceReferences) {
        expect(retainedPidNamespaceReferences(namespaceId), `${key} namespace references`).toBe(0);
      }
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(newReferencedHandleCount(baseline)).toBe(0);
    });
  }, 15_000);

  namespaceTest("[requires a private PID namespace] a contained member that exits while cleanup verifies it leaves the observation healthy", async () => {
    await withResourceWorkerScript((directory) => {
      const holder = (name: string) => `sh -c 'read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; exec tail -f /dev/null' sh "${path.join(directory, name)}" &`;
      return [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        "trap 'exit 0' TERM INT",
        holder("holder-a"),
        holder("holder-b"),
        `while [ ! -s "${path.join(directory, "holder-a")}" ] || [ ! -s "${path.join(directory, "holder-b")}" ]; do sleep 0.005; done`,
        `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
        "wait",
      ];
    }, async (directory) => {
      const realKill = process.kill.bind(process);
      const realIdentity = procBackend.processIdentity.bind(procBackend);
      const holders = () => ["holder-a", "holder-b"].map((name) => Number(readFileSync(path.join(directory, name), "utf8")));
      let victim = 0;
      let exitedDuringVerification = false;
      /* Cleanup verifies a member and then signals it, one member at a time.
         The first signalled holder names the other as the next one verified;
         that one is gone by the time its first identity read returns. */
      const kill = spyOn(process, "kill").mockImplementation(((pid: number, signal?: string | number) => {
        if (victim === 0 && signal === "SIGTERM" && holders().includes(pid)) {
          victim = holders().find((holder) => holder !== pid)!;
        }
        return realKill(pid, signal as NodeJS.Signals | number | undefined);
      }) as typeof process.kill);
      const processIdentity = spyOn(procBackend, "processIdentity").mockImplementation((pid) => {
        const identity = realIdentity(pid);
        if (pid !== victim || exitedDuringVerification || identity === null) return identity;
        exitedDuringVerification = true;
        realKill(victim, "SIGKILL");
        const deadline = Date.now() + 5_000;
        while (realIdentity(victim) !== null && Date.now() < deadline) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 1);
        }
        return identity;
      });
      let outcome: Awaited<ReturnType<ReturnType<typeof workerTestReader>["read"]>>;
      try {
        outcome = await workerTestReader({
          initial: null,
          workerLimits: {
            observeTimeoutMs: 20_000,
            inputTimeoutMs: 10,
            timeoutMs: 10_000,
            closeTimeoutMs: 250,
            cleanupTimeoutMs: 6_000,
            headroomMs: 900,
          },
        }).read(true);
      } finally {
        kill.mockRestore();
        processIdentity.mockRestore();
      }

      expect(exitedDuringVerification).toBeTrue();
      expect(realIdentity(victim)).toBeNull();
      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(outcome.diagnostic).toMatchObject({ fresh: true, status: "complete" });
    });
  }, 30_000);

  test("leader-first cleanup sends no signals to recycled or null-identity groups", async () => {
    for (const identity of ["recycled", "null"] as const) {
      await withResourceWorkerScript((directory) => [
        `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
        "read -r _",
        `printf ready > ${shellQuote(path.join(directory, "ready"))}`,
        `while [ ! -e ${shellQuote(path.join(directory, "release"))} ]; do sleep 0.005; done`,
        "exit 0",
      ], async (directory) => {
        const realKill = process.kill.bind(process);
        let cleanupPhase = false;
        let cleanupIdentityReads = 0;
        const signals: Array<string | number | undefined> = [];
        const individualSignals: NodeJS.Signals[] = [];
        const read = workerTestReader({
          initial: null,
          // The old 300ms observation budget raced cold startup and cleanup.
          // Allow startup separately from the cleanup/supervisor reserves;
          // the released cleanup phase retains the original 150ms check.
          workerLimits: { observeTimeoutMs: 10_000, inputTimeoutMs: 10, timeoutMs: 5_000, closeTimeoutMs: 10, headroomMs: 40 },
          workerProcessRuntime: {
            pidAlive: (pid) => procBackend.pidAlive(pid),
            processIdentity: (pid) => {
              if (!cleanupPhase) return `${pid}:owned`;
              cleanupIdentityReads += 1;
              return identity === "null" ? null : `${pid}:recycled`;
            },
            descendants: (pid) => [pid],
            processGroupId: (pid) => pid,
            processGroupMembers: () => [],
            signal: (pid, signal) => {
              // A present group requires an ownership check before signalling.
              // No real group signal is sent even when that check is broken.
              if (pid < 0) {
                if (signal !== 0 && signal !== undefined) signals.push(signal);
                return;
              }
              if (signal !== 0) individualSignals.push(signal as NodeJS.Signals);
              realKill(pid, signal);
            },
          },
        }).read(true);
        await awaitWorkerReady(directory);
        cleanupPhase = true;
        const began = performance.now();
        const settlement = settleWithin(read, 150);
        writeFileSync(path.join(directory, "release"), "release");
        const outcome = await settlement;
        const cleanupMs = performance.now() - began;
        console.info("resource leader-first cleanup", { identity, cleanupMs });

        expect(outcome === CLEANUP_DEADLINE, identity).toBeFalse();
        expect(cleanupMs, identity).toBeLessThanOrEqual(150);
        expect(cleanupIdentityReads, identity).toBeGreaterThan(0);
        expect(signals, identity).toEqual([]);
        expect(individualSignals, identity).toEqual([]);
      });
    }
  });

  test("cleanup never adopts a recycled process group after the original leader exits", async () => {
    await withResourceWorkerScript([
      // Consume the request before exiting so this exercises exit cleanup,
      // rather than racing the input write and reporting EPIPE.
      "cat > /dev/null",
      "exit 0",
    ], async () => {
      let leaderPid = 0;
      let leaderIdentityReads = 0;
      let groupPresent = true;
      let unrelatedPresent = true;
      const groupSignals: NodeJS.Signals[] = [];
      const individualSignals: NodeJS.Signals[] = [];
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 5, headroomMs: 30 },
        workerProcessRuntime: {
          pidAlive: (pid) => pid === leaderPid ? false : unrelatedPresent,
          processIdentity: (pid) => {
            if (leaderPid === 0) leaderPid = pid;
            if (pid === leaderPid) {
              leaderIdentityReads += 1;
              return leaderIdentityReads <= 2 ? `${pid}:owned` : null;
            }
            return unrelatedPresent ? `${pid}:unrelated` : null;
          },
          descendants: (pid) => [pid],
          processGroupId: () => leaderPid,
          processGroupMembers: () => [leaderPid + 1],
          signal: (pid, signal) => {
            if (pid < 0 && signal === 0) {
              if (!groupPresent) throw errno("ESRCH");
              return;
            }
            if (pid < 0) {
              groupSignals.push(signal as NodeJS.Signals);
              groupPresent = false;
              return;
            }
            individualSignals.push(signal as NodeJS.Signals);
            unrelatedPresent = false;
          },
        },
      }).read(true);

      expect(groupSignals).toEqual([]);
      expect(individualSignals).toEqual([]);
      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: {
          cause: "worker-exit",
          causes: expect.arrayContaining(["resource collector worker cleanup deadline expired"]),
        },
      });
    });
  });

  test("a previously absent process group never becomes cleanup authority", async () => {
    await withResourceWorkerScript([
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "while :; do sleep 0.01; done",
    ], async () => {
      const realKill = process.kill.bind(process);
      let leaderPid = 0;
      let active = true;
      let groupPresent = true;
      const groupSignals: NodeJS.Signals[] = [];
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 5, headroomMs: 30 },
        workerProcessRuntime: {
          pidAlive: () => active,
          processIdentity: (pid) => {
            if (leaderPid === 0) leaderPid = pid;
            return active ? `${pid}:owned` : null;
          },
          descendants: (pid) => [pid],
          processGroupId: () => leaderPid,
          processGroupMembers: () => [],
          signal: (pid, signal) => {
            if (pid < 0 && signal === 0) {
              if (!groupPresent) throw errno("ESRCH");
              return;
            }
            if (pid < 0) groupSignals.push(signal as NodeJS.Signals);
            realKill(pid, signal as NodeJS.Signals);
            active = false;
            groupPresent = false;
          },
        },
      }).read(true);

      expect(groupSignals).toEqual([]);
      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: { cause: "worker-cleanup" },
      });
    });
  });

  test("group cleanup revalidates an authorizing identity after processGroupId", async () => {
    await withResourceWorkerScript([
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "exit 0",
    ], async () => {
      let leaderPid = 0;
      let groupIdReads = 0;
      let identityChanged = false;
      let groupPresent = true;
      const groupSignals: NodeJS.Signals[] = [];
      const individualSignals: NodeJS.Signals[] = [];
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 5, headroomMs: 30 },
        workerProcessRuntime: {
          pidAlive: () => groupPresent,
          processIdentity: (pid) => {
            if (leaderPid === 0) leaderPid = pid;
            return `${pid}:${identityChanged ? "recycled" : "owned"}`;
          },
          descendants: (pid) => [pid],
          processGroupId: () => {
            groupIdReads += 1;
            if (groupIdReads > 1) identityChanged = true;
            return leaderPid;
          },
          processGroupMembers: () => [leaderPid],
          signal: (pid, signal) => {
            if (pid < 0 && signal === 0) {
              if (!groupPresent) throw errno("ESRCH");
              return;
            }
            if (pid < 0) {
              groupSignals.push(signal as NodeJS.Signals);
              groupPresent = false;
              return;
            }
            individualSignals.push(signal as NodeJS.Signals);
          },
        },
      }).read(true);

      expect(groupSignals).toEqual([]);
      expect(individualSignals).toEqual([]);
      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: {
          cause: "worker-cleanup",
          causes: expect.arrayContaining(["resource collector worker cleanup deadline expired"]),
        },
      });
    });
  });

  test("continuously owned process groups retain bounded TERM and KILL cleanup", async () => {
    await withResourceWorkerScript([
      "trap '' TERM INT",
      "while :; do sleep 0.01; done",
    ], async () => {
      const realKill = process.kill.bind(process);
      let leaderPid = 0;
      let owned = true;
      let groupPresent = true;
      const groupSignals: NodeJS.Signals[] = [];
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 20, closeTimeoutMs: 10, headroomMs: 60 },
        workerProcessRuntime: {
          pidAlive: () => owned,
          processIdentity: (pid) => {
            if (leaderPid === 0) leaderPid = pid;
            return owned ? `${pid}:owned` : null;
          },
          descendants: (pid) => [pid],
          processGroupId: () => leaderPid,
          processGroupMembers: () => owned ? [leaderPid] : [],
          signal: (pid, signal) => {
            if (pid < 0 && signal === 0) {
              if (!groupPresent) throw errno("ESRCH");
              return;
            }
            if (pid < 0) {
              groupSignals.push(signal as NodeJS.Signals);
              realKill(pid, signal as NodeJS.Signals);
              if (signal === "SIGKILL") {
                owned = false;
                groupPresent = false;
              }
              return;
            }
            if (owned) realKill(pid, signal as NodeJS.Signals);
          },
        },
      }).read(true);

      expect(groupSignals).toEqual(["SIGTERM", "SIGKILL"]);
      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "timeout",
        failure: { cause: "worker-timeout" },
      });
    });
  });

  test("individual cleanup revalidates identity after a verified group signal", async () => {
    await withResourceWorkerScript([
      "read -r _",
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
      "exit 0",
    ], async () => {
      let leaderPid = 0;
      let recycled = false;
      const groupSignals: NodeJS.Signals[] = [];
      const individualSignals: NodeJS.Signals[] = [];
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { observeTimeoutMs: 300, inputTimeoutMs: 10, timeoutMs: 80, closeTimeoutMs: 10, headroomMs: 40 },
        workerProcessRuntime: {
          pidAlive: () => !recycled,
          processIdentity: (pid) => {
            if (leaderPid === 0) leaderPid = pid;
            return `${pid}:${recycled ? "recycled" : "owned"}`;
          },
          descendants: (pid) => [pid],
          processGroupId: (pid) => pid,
          processGroupMembers: () => [leaderPid],
          signal: (pid, signal) => {
            if (pid < 0 && signal === 0) {
              if (recycled) throw errno("ESRCH");
              return;
            }
            if (pid < 0) {
              groupSignals.push(signal as NodeJS.Signals);
              recycled = true;
              return;
            }
            individualSignals.push(signal as NodeJS.Signals);
          },
        },
      }).read(true);

      expect(outcome.diagnostic.degradedReason).toBeUndefined();
      expect(groupSignals).toEqual(["SIGTERM"]);
      expect(individualSignals).toEqual([]);
    });
  });

  test("a near-limit handoff to an immediately exiting worker keeps the parent alive and releases the worker", async () => {
    await withResourceWorkerScript((directory) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      "exit 0",
    ], async (directory) => {
      const entrypoint = path.join(directory, "node-parent.ts");
      const bundle = path.join(directory, "node-parent.mjs");
      writeFileSync(entrypoint, `
        import { createResourcesReader } from ${JSON.stringify(path.join(import.meta.dir, "resources.ts"))};
        const diagnostic = { fresh: true, status: "complete", durationMs: 0, phases: {
          systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
        } };
        const reader = createResourcesReader(async () => ({ system: null, sessions: [] }), () => null, Date.now, () => diagnostic, {
          readFiles: async () => [{
            path: "/sessions/large-handoff.jsonl", parent: null, title: "x".repeat(15 * 1024 * 1024), project: "project",
            activity: "live", mtime: 1, engine: "codex", pid: 200, proc: "running", conversationId: null,
          }],
          initial: {
            generation: 1, startedAt: 1, completedAt: 2, collectorId: "durable",
            value: { payload: { system: null, sessions: [] }, diagnostic, hostCount: 0, treeCount: 0, targets: [] },
          },
        });
        const result = await reader.read(true);
        process.stdout.write(JSON.stringify(result.diagnostic) + "\\n");
      `);
      const built = await Bun.build({ entrypoints: [entrypoint], outdir: directory, target: "node", format: "esm", naming: path.basename(bundle) });
      expect(built.success).toBeTrue();
      const child = Bun.spawn([NODE_BIN, bundle], {
        cwd: process.cwd(),
        env: { ...process.env, LLV_RESOURCE_COLLECTOR_EXECUTABLE: path.join(directory, "fixture-worker"), PATH: "/usr/bin:/bin" },
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exit, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);

      expect(exit).toBe(0);
      expect(JSON.parse(stdout)).toMatchObject({ degradedReason: "collector-crash" });
      const pid = Number(readFileSync(path.join(directory, "pid"), "utf8"));
      expect(() => process.kill(pid, 0)).toThrow();
    });
  });

  test.each([
    { title: "an incomplete observation message settles promptly with a degraded response", bootstrapMs: 300,
      message: { type: "observation" } },
    { title: "an observation with invalid nested types settles promptly with a degraded response", bootstrapMs: 0,
      message: { type: "observation", payload: { system: null, sessions: "invalid" }, diagnostic: {}, targets: [] } },
  ])("$title", async ({ message, bootstrapMs }) => {
    await withResourceWorkerScript((directory) => [
      "trap 'exit 0' TERM INT",
      "read -r _",
      `sleep ${bootstrapMs / 1000}`,
      `printf ready > ${shellQuote(path.join(directory, "ready"))}`,
      `while [ ! -e ${shellQuote(path.join(directory, "release"))} ]; do sleep 0.005; done`,
      `printf '%s\\n' ${shellQuote(JSON.stringify(message))}`,
      "while :; do sleep 0.01; done",
    ], async (directory) => {
      const outcome = await readMalformedWithin(directory, bootstrapMs);
      expect(outcome).toMatchObject({
        payload: { system: null, sessions: [] },
        diagnostic: { degradedReason: "collector-crash", failure: { cause: "worker-output-invalid" } },
      });
    });
  });

  test("semantically invalid observations cannot publish kill targets or failed builds", async () => {
    for (const message of [UNBOUND_TARGET_WORKER_MESSAGE, FAILED_FRESH_WORKER_MESSAGE]) {
      await withResourceWorkerScript([
        `printf '%s\\n' '${message}'`,
      ], async () => {
        const outcome = await workerTestReader().read(true);
        expect(outcome).toMatchObject({ diagnostic: { degradedReason: "collector-crash" } });
      });
    }
  });

  test("a fresh request rejects an observation labeled as ordinary", async () => {
    await withResourceWorkerScript([
      `printf '%s\\n' '${EMPTY_WORKER_MESSAGE}'`,
    ], async () => {
      const outcome = await workerTestReader().read(true);
      expect(outcome).toMatchObject({ diagnostic: { degradedReason: "collector-crash" } });
    });
  });

  test("an ordinary worker crash reports its typed cause, requested freshness, identity, and safe stderr", async () => {
    await withResourceWorkerScript([
      `printf '${API_TOKEN_LABEL}=super-secret\\n' >&2`,
      "exit 7",
    ], async () => {
      const outcome = await workerTestReader({ initial: null, collectorId: "worker:test" }).read();
      expect(outcome.diagnostic).toMatchObject({
        fresh: false,
        status: "failed",
        collectorId: "worker:test",
        degradedReason: "collector-crash",
        cache: { status: "miss" },
        failure: {
          cause: "worker-exit",
          stderr: "API_TOKEN=<redacted>",
        },
      });
    });
  });

  test("a worker that exits without reading its request reports its exit over the broken input pipe", async () => {
    await withResourceWorkerScript([
      "printf 'unread-request-trace\\n' >&2",
      "exit 7",
    ], async () => {
      /* A request larger than a pipe holds stays partly unwritten until the
         worker is gone, so the write fails with EPIPE on every run. */
      const files = resourceWorkerFileSnapshot(
        Array.from({ length: 4_000 }, (_, index) => ({ ...entry, path: `${PATHNAME}.${index}`, name: `${PATHNAME}.${index}` })),
        () => null,
      );
      expect(Buffer.byteLength(JSON.stringify(files))).toBeGreaterThan(1024 * 1024);
      const outcome = await workerTestReader({ initial: null, readFiles: async () => files }).read(true);

      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: {
          cause: "worker-exit",
          message: "resource collector worker exited before observation (7)",
          stderr: expect.stringContaining("unread-request-trace"),
        },
      });
    });
  });

  test("a keyed Authorization Bearer credential is fully redacted from worker stderr", async () => {
    await withResourceWorkerScript([
      `printf '${AUTHORIZATION_LABEL}: Bearer tracer-secret-sentinel\\nsafe diagnostic suffix\\n' >&2`,
      "exit 7",
    ], async () => {
      const outcome = await workerTestReader({ initial: null }).read();
      const stderr = outcome.diagnostic.failure?.stderr ?? "";

      expect(stderr).toContain("Authorization=<redacted>");
      expect(stderr).toContain("safe diagnostic suffix");
      expect(stderr).not.toContain("tracer-secret-sentinel");
    });
  });

  test("a fresh worker crash attributes its durable cache and bounds redacted stderr", async () => {
    await withResourceWorkerScript([
      "yes 'safe stderr line' | head -c 4096 >&2",
      `printf '\\n${PASSWORD_LABEL}=fresh-secret\\n' >&2`,
      "exit 7",
    ], async () => {
      const outcome = await workerTestReader({ collectorId: "worker:fresh-test" }).read(true);
      expect(outcome.diagnostic).toMatchObject({
        fresh: true,
        status: "failed",
        collectorId: "worker:fresh-test",
        degradedReason: "collector-crash",
        cache: { status: "durable", collectorId: "durable", generation: 1 },
        failure: { cause: "worker-exit" },
      });
      const stderr = outcome.diagnostic.failure?.stderr ?? "";
      expect(Buffer.byteLength(stderr)).toBe(RESOURCE_FAILURE_STDERR_MAX_BYTES);
      expect(stderr).toContain("PASSWORD=<redacted>");
      expect(stderr).not.toContain("fresh-secret");
    });
  });

  test("stderr pipe decoding preserves UTF-8 split at every byte boundary", async () => {
    const chunks = [Buffer.from("discarded-prefix\n".repeat(300))];
    const expected: string[] = [];
    for (const character of ["é", "€", "😀"]) {
      const encoded = Buffer.from(character);
      for (let split = 1; split < encoded.length; split += 1) {
        const label = `${encoded.length}-byte-${split}+${encoded.length - split}:`;
        expected.push(`${label}${character}`);
        chunks.push(Buffer.concat([Buffer.from(label), encoded.subarray(0, split)]));
        chunks.push(Buffer.concat([encoded.subarray(split), Buffer.from("\n")]));
      }
    }
    chunks.push(Buffer.from(`${AUTHORIZATION_LABEL}: Bearer split-secret\ncollector-tail-complete`));
    const rawOutputBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);

    await withResourceWorkerChunks(chunks, async (directory) => {
      const outcome = await Promise.race([
        workerTestReader({ initial: null, workerLimits: { outputMaxBytes: rawOutputBytes } }).read(),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 2_000)),
      ]);

      expect(outcome === "hung").toBeFalse();
      if (outcome === "hung") return;
      expect(outcome).toMatchObject({ diagnostic: {
        degradedReason: "collector-crash",
        failure: { cause: "worker-exit" },
      } });
      const stderr = outcome.diagnostic.failure?.stderr ?? "";
      expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(RESOURCE_FAILURE_STDERR_MAX_BYTES);
      expect(stderr).not.toContain("\uFFFD");
      for (const value of expected) expect(stderr).toContain(value);
      expect(stderr).toContain("Authorization=<redacted>");
      expect(stderr).not.toContain("split-secret");
      expect(stderr.endsWith("collector-tail-complete")).toBeTrue();
      await expectProcessAbsentAfterQuietInterval(Number(readFileSync(path.join(directory, "pid"), "utf8")), "split stderr worker");
    });
  });

  test("a credential longer than the retained stderr window leaks no punctuated value bytes", async () => {
    const sensitiveValue = Array.from({ length: 1_000 }, (_, index) => `LEAK${index.toString().padStart(4, "0")}!`).join("");
    const chunks = [
      Buffer.from(`${API_TOKEN_LABEL}=`),
      Buffer.from(sensitiveValue),
      Buffer.from("\nsafe diagnostic suffix"),
    ];
    const rawOutputBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);

    await withResourceWorkerChunks(chunks, async () => {
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { outputMaxBytes: rawOutputBytes },
      }).read();
      const stderr = outcome.diagnostic.failure?.stderr ?? "";

      expect(stderr).toContain("API_TOKEN=<redacted>");
      expect(stderr).toContain("safe diagnostic suffix");
      expect(stderr).not.toMatch(/LEAK\d{4}/);
      expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(RESOURCE_FAILURE_STDERR_MAX_BYTES);
    });
  });

  test("split and evicted credential prefixes retain redaction state across stderr chunks", async () => {
    const splitSecret = "SPLITLEAK!".repeat(700);
    const evictedKey = `TOKEN${".A".repeat(300)}`;
    const evictedValue = "EVICTEDLEAK?".repeat(700);
    const spacedSecret = "SPACEDLEAK;".repeat(700);
    const bearerSecret = "BEARERLEAK:".repeat(700);
    const quotedValue = "QUOTEDLEAK; ".repeat(700);
    const chunks = [
      Buffer.from("AUTHORI"),
      Buffer.from("ZATION = "),
      Buffer.from(splitSecret),
      Buffer.from("\n"),
      Buffer.from(`${evictedKey}=`),
      Buffer.from(evictedValue),
      Buffer.from(`\n${PASSWORD_LABEL}` + " ".repeat(600)),
      Buffer.from("="),
      Buffer.from(spacedSecret),
      Buffer.from("\nBearer" + " ".repeat(600)),
      Buffer.from(bearerSecret),
      Buffer.from("\nCOOKIE=\""),
      Buffer.from(quotedValue),
      Buffer.from("\""),
      Buffer.from("\nsafe suffix after all credentials"),
    ];
    const rawOutputBytes = chunks.reduce((total, chunk) => total + chunk.length, 0);

    await withResourceWorkerChunks(chunks, async () => {
      const outcome = await workerTestReader({
        initial: null,
        workerLimits: { outputMaxBytes: rawOutputBytes },
      }).read();
      const stderr = outcome.diagnostic.failure?.stderr ?? "";

      expect(stderr).toContain("AUTHORIZATION=<redacted>");
      expect(stderr).toContain("<redacted>");
      expect(stderr).toContain("safe suffix after all credentials");
      expect(stderr).not.toContain("SPLITLEAK");
      expect(stderr).not.toContain("EVICTEDLEAK");
      expect(stderr).not.toContain("SPACEDLEAK");
      expect(stderr).not.toContain("BEARERLEAK");
      expect(stderr).not.toContain("QUOTEDLEAK");
      expect(Buffer.byteLength(stderr)).toBeLessThanOrEqual(RESOURCE_FAILURE_STDERR_MAX_BYTES);
    });
  });

  test("the resources route preserves split UTF-8 diagnostics in a header-safe value", async () => {
    const diagnostic = {
      status: "failed",
      failure: { stderr: "2-byte:é\n3-byte:€\n4-byte:😀\ncollector-tail-complete" },
    };
    const header = resourceDiagnosticHeader(diagnostic);

    expect([...header].every((character) => character.charCodeAt(0) <= 0x7e)).toBeTrue();
    expect(JSON.parse(header)).toEqual(diagnostic);
  });

  test("streaming quoted Authorization diagnostics stay redacted through resource header serialization", () => {
    const input = '{"Authorization":"Basic QUOTED_HEADER_LEAK","safe":"SAFE_HEADER_FIELD"}\r\n'
      + 'Bearer "QUOTED_BEARER_PART_A QUOTED_BEARER_PART_B"\n'
      + "X-Safe-After: HEADER_TAIL_COMPLETE 😀";

    for (let split = 0; split <= input.length; split += 1) {
      const tail = createResourceDiagnosticTail();
      tail.append(input.slice(0, split));
      tail.append(input.slice(split));
      const header = resourceDiagnosticHeader({ failure: { stderr: tail.value() } });
      const stderr = (JSON.parse(header) as { failure: { stderr: string } }).failure.stderr;
      const label = `header split ${split}`;

      expect(stderr.includes("SAFE_HEADER_FIELD"), label).toBeTrue();
      expect(stderr.includes("HEADER_TAIL_COMPLETE 😀"), label).toBeTrue();
      expect(stderr.includes("QUOTED_HEADER_LEAK"), label).toBeFalse();
      expect(stderr.includes("QUOTED_BEARER_PART_A"), label).toBeFalse();
      expect(stderr.includes("QUOTED_BEARER_PART_B"), label).toBeFalse();
      expect(stderr.includes("\uFFFD"), label).toBeFalse();
      expect([...header].every((character) => character.charCodeAt(0) <= 0x7e), label).toBeTrue();
    }
  });

  test("malformed, oversized, crash, timeout, and immediate-exit paths release complete worker trees", async () => {
    const withGrandchild = (directory: string, lines: string[]) => [
      `read host_pid _ < /proc/self/stat; printf '%s' "$host_pid" > "${path.join(directory, "pid")}"`,
      `sh -c 'read host_pid _ < /proc/self/stat; printf "%s" "$host_pid" > "$1"; exec sleep 60' sh "${path.join(directory, "grandchild-pid")}" </dev/null >/dev/null 2>&1 &`,
      `while [ ! -e "${path.join(directory, "grandchild-pid")}" ]; do sleep 0.005; done`,
      ...lines,
    ];
    const cases: Array<{ name: string; reason: "collector-crash" | "timeout"; cause: string; lines: (directory: string) => string[]; limits?: { timeoutMs?: number; closeTimeoutMs?: number; outputMaxBytes?: number } }> = [
      {
        name: "malformed",
        reason: "collector-crash",
        cause: "worker-output-invalid",
        lines: (directory) => withGrandchild(directory, [
          "trap 'exit 0' TERM INT",
          "printf '{invalid}\\n'",
          "while :; do :; done",
        ]),
      },
      {
        name: "oversized",
        reason: "collector-crash",
        cause: "worker-output-limit",
        lines: (directory) => withGrandchild(directory, [
          "trap 'exit 0' TERM INT",
          `printf '%s\\n' '${OVERSIZED_WORKER_MESSAGE}'`,
          "while :; do :; done",
        ]),
        limits: { outputMaxBytes: 1_024 },
      },
      {
        name: "crash",
        reason: "collector-crash",
        cause: "worker-exit",
        lines: (directory) => withGrandchild(directory, ["exit 7"]),
      },
      {
        name: "timeout",
        reason: "timeout",
        cause: "worker-timeout",
        lines: (directory) => withGrandchild(directory, [
          "trap 'exit 0' TERM INT",
          "while :; do :; done",
        ]),
        limits: { timeoutMs: 20, closeTimeoutMs: 20 },
      },
      {
        name: "immediate-exit",
        reason: "collector-crash",
        cause: "worker-exit",
        lines: (directory) => withGrandchild(directory, ["exit 0"]),
      },
    ];

    for (const fixture of cases) {
      await withResourceWorkerScript(fixture.lines, async (directory) => {
        const outcome = await Promise.race([
          workerTestReader({ workerLimits: fixture.limits }).read(true),
          new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
        ]);
        expect(outcome === "hung", fixture.name).toBeFalse();
        expect(outcome, fixture.name).toMatchObject({ diagnostic: {
          degradedReason: fixture.reason,
          failure: { cause: fixture.cause },
        } });
        await expectProcessAbsentAfterQuietInterval(Number(readFileSync(path.join(directory, "pid"), "utf8")), `${fixture.name} worker`);
        await expectProcessAbsentAfterQuietInterval(Number(readFileSync(path.join(directory, "grandchild-pid"), "utf8")), `${fixture.name} grandchild`);
      });
    }

    const previousExecutable = process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
    process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = path.join(os.tmpdir(), "missing-resource-worker-executable");
    try {
      const outcome = await Promise.race([
        workerTestReader().read(true),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 500)),
      ]);
      expect(outcome === "hung").toBeFalse();
      expect(outcome).toMatchObject({ diagnostic: {
        degradedReason: "collector-crash",
        failure: { cause: "worker-spawn" },
      } });
    } finally {
      if (previousExecutable === undefined) delete process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE;
      else process.env.LLV_RESOURCE_COLLECTOR_EXECUTABLE = previousExecutable;
    }
  });

  test("an existing non-executable worker preserves the spawn failure cause", async () => {
    await withResourceWorkerScript([
      `printf '%s\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
    ], async (directory) => {
      chmodSync(path.join(directory, "fixture-worker"), 0o600);
      const outcome = await workerTestReader({ initial: null }).read(true);

      expect(outcome.diagnostic).toMatchObject({
        degradedReason: "collector-crash",
        failure: { cause: "worker-spawn" },
      });
    });
  });

  test("persists each completed generation once across ordinary reads", async () => {
    let now = 0;
    let builds = 0;
    const persisted: number[] = [];
    const reader = createResourcesReader(async () => {
      builds += 1;
      return { system: null, sessions: [] };
    }, () => null, () => now, () => ({ fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } }), { inProcess: true, persist: (observation) => {
      persisted.push(observation.generation);
      return true;
    } });

    await reader.read();
    await reader.read();
    await reader.read();
    await reader.read();
    expect(persisted).toEqual([1]);

    now = 600_000;
    await reader.read();
    await new Promise<void>((resolve) => setImmediate(resolve));
    await reader.read(true);
    expect(persisted).toEqual([1, 3]);
    expect(builds).toBe(3);
  });

  test("a failed durable write retries on a later read of the same generation", async () => {
    let attempts = 0;
    const reader = createResourcesReader(async () => ({ system: null, sessions: [] }), () => null, Date.now, () => ({
      fresh: true,
      status: "complete",
      durationMs: 0,
      phases: { systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0 },
    }), {
      inProcess: true,
      persist: () => {
        attempts += 1;
        return attempts > 1;
      },
    });

    await reader.read();
    expect(attempts).toBe(1);
    await reader.read();
    expect(attempts).toBe(2);
  });

  test("an initial durable observation seeds the persistence guard", async () => {
    let attempts = 0;
    const reader = workerTestReader({
      inProcess: true,
      persist: () => {
        attempts += 1;
        return true;
      },
    });

    await reader.read();
    expect(attempts).toBe(0);
  });

  test("twelve concurrent cold ordinary polls share one collection", async () => {
    const collection = deferred<ResourcesPayload>();
    let builds = 0;
    const reader = createResourcesReader(async () => {
      builds += 1;
      return collection.promise;
    }, () => null, Date.now, () => ({ fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } }), { inProcess: true });

    const polls = Array.from({ length: 12 }, () => reader.read());
    await Promise.resolve();
    expect(builds).toBe(1);
    collection.resolve({ system: null, sessions: [] });
    await Promise.all(polls);
    expect(builds).toBe(1);
  });

  test("twelve concurrent off-process polls share one worker and one Viewer-main file handoff", async () => {
    await withResourceWorkerScript((directory) => [
      `printf x >> "${path.join(directory, "workers")}\"`,
      `printf '%s\\n' '${EMPTY_WORKER_MESSAGE}'`,
    ], async (directory) => {
      const fileFreshness: boolean[] = [];
      const reader = createResourcesReader(async () => ({ system: null, sessions: [] }), () => null, Date.now, () => null, {
        readFiles: async (fresh) => {
          fileFreshness.push(fresh);
          return [];
        },
      });

      const reads = await Promise.all(Array.from({ length: 12 }, () => reader.read()));
      expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
      expect(fileFreshness).toEqual([false]);
      expect(reads.every((read) => read.diagnostic.degradedReason === undefined)).toBeTrue();
    });
  });

  test("duplicate bundled resource modules share one versioned reader", async () => {
    await withResourceWorkerScript((directory) => [
      `printf x >> "${path.join(directory, "workers")}\"`,
      `printf '%s\\n' '${EMPTY_WORKER_MESSAGE}'`,
    ], async (directory) => {
      const previousHome = process.env.HOME;
      const previousState = process.env.LLV_STATE_DIR;
      const home = path.join(directory, "home");
      const state = path.join(directory, "state");
      mkdirSync(home, { recursive: true });
      mkdirSync(state, { recursive: true });
      writeFileSync(path.join(state, "files-scan-snapshot.json"), JSON.stringify({
        version: 1,
        schemaVersion: 10,
        snapshot: { complete: true, files: [], projectCatalog: [] },
      }));
      process.env.HOME = home;
      process.env.LLV_STATE_DIR = state;
      const scanCache = await import("./scanner/scanCache");
      let first: typeof import("./resources") | undefined;
      try {
        scanCache.resetFilesRouteCacheForTests();
        const modulePath = path.join(import.meta.dir, "resources.ts");
        first = await import(`${modulePath}?reader-copy=first-${Date.now()}`) as typeof import("./resources");
        const second = await import(`${modulePath}?reader-copy=second-${Date.now()}`) as typeof import("./resources");
        first.resetResourcesForTests();
        const [left, right] = await Promise.all([
          first.readResourcesWithDiagnostic(),
          second.readResourcesWithDiagnostic(),
        ]);

        expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
        expect(left.diagnostic.collectorId).toBe(right.diagnostic.collectorId);
        expect(left.diagnostic.generation).toBe(right.diagnostic.generation);
      } finally {
        first?.resetResourcesForTests();
        scanCache.resetFilesRouteCacheForTests();
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        if (previousState === undefined) delete process.env.LLV_STATE_DIR;
        else process.env.LLV_STATE_DIR = previousState;
      }
    });
  });

  test("a missing ordinary Viewer-main file handoff degrades within its bound without spawning a worker", async () => {
    await withResourceWorkerScript((directory) => [
      `printf x >> "${path.join(directory, "workers")}\"`,
      `printf '%s\\n' '${EMPTY_WORKER_MESSAGE}'`,
    ], async (directory) => {
      const missing = deferred<never>();
      const reader = createResourcesReader(async () => ({ system: null, sessions: [] }), () => null, Date.now, () => null, {
        readFiles: async () => missing.promise,
        workerLimits: { inputTimeoutMs: 20 },
      });
      const outcome = await Promise.race([
        reader.read(),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 100)),
      ]);

      expect(outcome === "hung").toBeFalse();
      expect(outcome).toMatchObject({ diagnostic: { degradedReason: "timeout", failure: { cause: "file-handoff-timeout" } } });
      expect(existsSync(path.join(directory, "workers"))).toBeFalse();
    });
  });

  test("an expired fresh handoff recovers on the next request without spawning late work", async () => {
    await withResourceWorkerScript((directory) => [
      `printf x >> "${path.join(directory, "workers")}"`,
      `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
    ], async (directory) => {
      const first = deferred<never[]>();
      let handoffs = 0;
      const reader = workerTestReader({
        readFiles: async () => {
          handoffs += 1;
          return handoffs === 1 ? first.promise : [];
        },
        workerLimits: { inputTimeoutMs: 20 },
      });

      const expired = await Promise.race([
        reader.read(true),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 100)),
      ]);
      expect(expired === "hung").toBeFalse();
      expect(expired).toMatchObject({ diagnostic: { degradedReason: "timeout", failure: { cause: "file-handoff-timeout" } } });

      await reader.read(true);
      expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
      first.resolve([]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
    });
  });

  test("overlapping fresh polls share one post-fence collection", async () => {
    const collection = deferred<ResourcesPayload>();
    let builds = 0;
    const reader = createResourcesReader(async () => {
      builds += 1;
      return collection.promise;
    }, () => null, Date.now, () => ({ fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } }), { inProcess: true });

    const polls = Array.from({ length: 12 }, () => reader.read(true));
    await Promise.resolve();
    expect(builds).toBe(1);
    collection.resolve({ system: null, sessions: [] });
    await Promise.all(polls);
    expect(builds).toBe(1);
  });

  test("overlapping fresh off-process polls share one worker and preserve the fresh handoff", async () => {
    await withResourceWorkerScript((directory) => [
      `printf x >> "${path.join(directory, "workers")}\"`,
      `printf '%s\\n' '${EMPTY_FRESH_WORKER_MESSAGE}'`,
    ], async (directory) => {
      const fileFreshness: boolean[] = [];
      const reader = workerTestReader({
        readFiles: async (fresh) => {
          fileFreshness.push(fresh);
          return [];
        },
      });

      await Promise.all(Array.from({ length: 12 }, () => reader.read(true)));
      expect(readFileSync(path.join(directory, "workers"), "utf8")).toBe("x");
      expect(fileFreshness).toEqual([true]);
    });
  });

  test("expired ordinary reads return the cached snapshot while one rebuild runs, and fresh waits for a newer build", async () => {
    let now = 0;
    let builds = 0;
    const fresh = deferred<ResourcesPayload>();
    const cached: ResourcesPayload = { system: null, sessions: [] };
    const freshResult: ResourcesPayload = { system: null, sessions: [{ target: "agents:3.0", panePid: 3, path: null, engine: "codex", hostConflict: false, title: null, project: null, activity: null, lastActiveAt: null, cwd: "/repo", rssBytes: 3, swapBytes: 0, procCount: 1 }] };
    const reader = createResourcesReader(async () => {
      builds += 1;
      if (builds === 1) return cached;
      return fresh.promise;
    }, () => null, () => now, () => ({ fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } }), { inProcess: true });

    expect((await reader.read()).payload).toEqual(stamped(cached, 0, false));
    now = 600_000;
    expect((await reader.read()).payload).toEqual(stamped(cached, 0, false));
    await Promise.resolve();
    expect(builds).toBe(2);
    expect((await reader.read()).payload).toEqual(stamped(cached, 0, false));
    expect(builds).toBe(2);

    const forced = reader.read(true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    fresh.resolve(freshResult);
    expect((await forced).payload).toEqual(stamped(freshResult, 600_000, false));
    expect(builds).toBe(3);
  });

  test("failed ordinary rebuilds retain their latest sanitized diagnostic until recovery", async () => {
    let now = 0;
    let builds = 0;
    const recovered = deferred<ResourcesPayload>();
    const cached: ResourcesPayload = { system: null, sessions: [] };
    const recoveredPayload: ResourcesPayload = {
      system: null,
      sessions: [{ target: "agents:4.0", panePid: 4, path: null, engine: "codex", hostConflict: false, title: null, project: null, activity: null, lastActiveAt: null, cwd: "/repo", rssBytes: 4, swapBytes: 0, procCount: 1 }],
    };
    const reader = createResourcesReader(async () => {
      builds += 1;
      if (builds === 1) return cached;
      if (builds === 2) throw new Error(`${AUTHORIZATION_LABEL}: Bearer FIRST_BACKGROUND_LEAK FIRST_TAIL`);
      if (builds === 3) throw new Error(`${PASSWORD_LABEL}=SECOND_BACKGROUND_LEAK`);
      return recovered.promise;
    }, () => null, () => now, () => ({ fresh: true, status: "complete", durationMs: 0, phases: {
      systemMemory: 0, readFiles: 0, readHosts: 0, ppidMap: 0, processMemory: 0, attach: 0, serialization: 0,
    } }), { inProcess: true });

    await reader.read();
    now = 600_000;
    expect((await reader.read()).payload).toEqual(stamped(cached, 0, false));
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.resolve();
    expect(builds).toBe(2);

    const firstFailure = await reader.read();
    /* The cached rows are served, and marked as the earlier capture they are (#2110). */
    expect(firstFailure.payload).toEqual(stamped(cached, 0, true));
    expect(firstFailure.diagnostic).toMatchObject({
      fresh: false,
      status: "failed",
      degradedReason: "collector-crash",
      cache: { status: "memory", generation: 1 },
      failure: { cause: "collector-error", causes: ["Authorization=<redacted>"] },
    });
    expect(JSON.stringify(firstFailure.diagnostic)).not.toContain("FIRST_BACKGROUND_LEAK");
    expect(JSON.stringify(firstFailure.diagnostic)).not.toContain("FIRST_TAIL");
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.resolve();
    expect(builds).toBe(3);

    const secondFailure = await reader.read();
    expect(secondFailure.payload).toEqual(stamped(cached, 0, true));
    expect(secondFailure.diagnostic).toMatchObject({
      fresh: false,
      status: "failed",
      degradedReason: "collector-crash",
      failure: { cause: "collector-error", causes: ["PASSWORD=<redacted>"] },
    });
    expect(JSON.stringify(secondFailure.diagnostic)).not.toContain("SECOND_BACKGROUND_LEAK");
    const overlapping = await reader.read();
    expect(overlapping.diagnostic.failure).toEqual(secondFailure.diagnostic.failure);
    expect(builds).toBe(4);

    recovered.resolve(recoveredPayload);
    await new Promise<void>((resolve) => setImmediate(resolve));
    await Promise.resolve();
    const healthy = await reader.read();
    expect(healthy.payload).toEqual(stamped(recoveredPayload, 600_000, false));
    expect(healthy.diagnostic.status).toBe("complete");
    expect(healthy.diagnostic.degradedReason).toBeUndefined();
    expect(healthy.diagnostic.failure).toBeUndefined();
    expect(builds).toBe(4);
  });
});


test.skipIf(process.platform !== "linux")("fixture cleanup preserves a same-argv process owned by another test service", async () => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "fixture-cleanup-authority-"));
  const report = path.join(directory, "bystander.json");
  const script = "sleep 30 & wait";
  const own = Bun.spawn(["/bin/sh", "-c", script], { detached: true, stdout: "ignore", stderr: "ignore" });
  const owned = captureProcessIdentity(own.pid);
  const command = `import { spawn } from "node:child_process";
import fs from "node:fs";
import { captureProcessIdentity } from ${JSON.stringify(path.join(process.cwd(), "src/lib/processIdentity.ts"))};
const child = spawn("/bin/sh", ["-c", ${JSON.stringify(script)}], { detached: true, stdio: "ignore" });
fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(captureProcessIdentity(child.pid)));
setInterval(() => {}, 1000);`;
  const runner = Bun.spawn([process.execPath, path.join(process.cwd(), "scripts/owned-runner.ts"), process.execPath, "-e", command], {
    env: { ...process.env, LLV_OWNED_RUN_TIMEOUT_MS: "8000" }, stdout: "ignore", stderr: "ignore",
  });
  let other: ReturnType<typeof captureProcessIdentity> | undefined;
  const deadline = setTimeout(() => runner.kill("SIGKILL"), 10_000);
  try {
    const until = Date.now() + 3_000;
    while (!existsSync(report) && Date.now() < until) await Bun.sleep(20);
    expect(existsSync(report)).toBe(true);
    other = JSON.parse(readFileSync(report, "utf8"));
    const groups = confirmedFixtureProcessGroups("/bin/sh").filter(group => [own.pid, other!.pid].includes(group.pgid));
    expect(groups.map(group => group.pgid)).toContain(own.pid);
    expect(groups.map(group => group.pgid)).toContain(other!.pid);
    killConfirmedFixtureProcessGroups("/bin/sh", groups);
    await own.exited;
    expect(processIdentityStatus(owned)).toBe("dead");
    expect(processIdentityStatus(other!)).toBe("alive");
  } finally {
    clearTimeout(deadline);
    if (processIdentityStatus(owned) === "alive") own.kill("SIGKILL");
    await own.exited;
    runner.kill("SIGTERM");
    await runner.exited;
    if (other) expect(processIdentityStatus(other)).toBe("dead");
    rmSync(directory, { recursive: true, force: true });
  }
}, 12_000);
