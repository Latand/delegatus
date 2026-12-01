import { afterEach, expect, test } from "bun:test";
import { canRunProcessFixtures, processTest } from "./local-gate-tests.fixture";
import { Database } from "bun:sqlite";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gateTemporaryRoot, isolatedEnvironment } from "./local-gate";
import { comparatorEnding, touchedTests } from "./local-gate-tests";
import { fixtureCheckAdmissionEnv } from "./local-gate.fixture";
import { CpuAdmissionQueue } from "../src/lib/runtime/cpuAdmission";

const directories: string[] = [];
afterEach(() => { for (const dir of directories.splice(0)) rmSync(dir, { recursive: true, force: true }); });
async function observeAdmissionWait(child: ReturnType<typeof Bun.spawn>, timeoutMs: number): Promise<{ observed: boolean; output: Promise<string> }> {
  let output = "", found!: (value: boolean) => void;
  const marker = "waiting for CPU admission queue SQLite lock";
  const observed = new Promise<boolean>(resolve => { found = resolve; });
  const read = async (value: unknown) => {
    if (!value || typeof value !== "object" || !("getReader" in value)) return;
    const reader = (value as ReadableStream<Uint8Array>).getReader(), decoder = new TextDecoder();
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) return;
        output += decoder.decode(value, { stream: true });
        if (output.includes(marker)) found(true);
      }
    } finally { reader.releaseLock(); }
  };
  const drained = Promise.all([read(child.stdout), read(child.stderr)]);
  void drained.then(() => found(false));
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), timeoutMs); });
  try { return { observed: await Promise.race([observed, deadline, child.exited.then(() => false)]), output: drained.then(() => output) }; }
  finally { if (timer) clearTimeout(timer); }
}
function fixture() {
  const scratch = mkdtempSync(path.join(gateTemporaryRoot(), "comparison-cpu-")); directories.push(scratch);
  const dir = path.join(scratch, "head");
  mkdirSync(dir);
  const env = isolatedEnvironment(path.join(scratch, "env"), process.env);
  Object.assign(env, fixtureCheckAdmissionEnv(scratch), { GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid", DELEGATUS_CPU_PRESSURE: "off", LLV_GATE_LOCK_DIR: path.join(scratch, "locks"), LLV_GATE_POLL_SECONDS: "0.02" });
  mkdirSync(env.LLV_GATE_LOCK_DIR!, { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main"); git("config", "core.hooksPath", "/dev/null"); git("remote", "add", "origin", "https://example.invalid/repository.git");
  writeFileSync(path.join(dir, "README.md"), "Fixture baseline\n"); git("add", "README.md"); git("commit", "-m", "baseline");
  return { dir, env, base: git("rev-parse", "HEAD") };
}

processTest("nested queue waits exceed the old per-file wall cap and leave the next file its execution budget", async () => {
  const f = fixture(), repo = path.resolve(import.meta.dir, "..");
  const source = `import { expect, test } from "bun:test";
import { CpuAdmissionQueue, cpuAdmissionFile, cpuCommandOwner } from ${JSON.stringify(path.join(repo, "src/lib/runtime/cpuAdmission.ts"))};
test("queued heavy command", async () => {
  const queue = new CpuAdmissionQueue(cpuAdmissionFile());
  queue.check("command:predecessor", false, cpuCommandOwner());
  const release = setTimeout(() => queue.cancel("command:predecessor"), 12000);
  try {
    const child = Bun.spawn(["bash", ${JSON.stringify(path.join(repo, "scripts/gate-slot.sh"))}, process.execPath, "-e", ""], { stdout: "ignore", stderr: "inherit" });
    expect(await child.exited).toBe(0);
  } finally { clearTimeout(release); queue.cancel("command:predecessor"); queue.close(); }
}, 30000);`;
  // Fill the head pool so its next file starts after the long admission.
  // Two files start together and cannot detect a lost comparator credit.
  const queued = Array.from({ length: 8 }, (_, index) => `a-${index}.test.ts`);
  for (const file of queued) writeFileSync(path.join(f.dir, file), source);
  const marker = path.join(f.dir, "next-file");
  writeFileSync(path.join(f.dir, "b.test.ts"), `import { test } from "bun:test"; import { writeFileSync } from "node:fs";
test("next file", () => writeFileSync(${JSON.stringify(marker)}, "completed"));`);
  const started = Date.now();
  const result = await touchedTests(f.dir, f.base, [...queued, "b.test.ts"], { env: { ...f.env, LLV_GATE_TEST_WORKERS: "8" }, log: () => {}, budgets: { fileMs: 4000, runMs: 8000 } });
  expect(Date.now() - started).toBeGreaterThan(12000);
  expect(result.introduced).toHaveLength(0);
  expect(readFileSync(marker, "utf8")).toBe("completed");
}, 45000);

processTest("a touched test cannot leave a synthetic stage head in its outer gate queue", async () => {
  const f = fixture(), repo = path.resolve(import.meta.dir, "..");
  const file = path.join(f.env.LLV_GATE_LOCK_DIR!, "admission.sqlite"), outer = new CpuAdmissionQueue(file);
  try {
    outer.check("stage:outer", false);
    writeFileSync(path.join(f.dir, "example.test.ts"), `import { expect, test } from "bun:test";
import { CpuAdmissionQueue, cpuAdmissionFile } from ${JSON.stringify(path.join(repo, "src/lib/runtime/cpuAdmission.ts"))};
test("synthetic workflow ticket", () => {
  const file = cpuAdmissionFile(), queue = new CpuAdmissionQueue(file);
  try { queue.check("workflow:synthetic", false); expect(file).not.toBe(${JSON.stringify(file)}); }
  finally { queue.close(); }
});`);
    const result = await touchedTests(f.dir, f.base, ["example.test.ts"], { env: f.env, log: () => {} });
    expect(result.introduced).toHaveLength(0);
    expect(outer.check("command:later", false)?.position).toBe(2);
  } finally { outer.close(); }
}, 30000);

processTest("a touched test still expires when execution spends its budget without a CPU wait", async () => {
  const f = fixture();
  writeFileSync(path.join(f.dir, "example.test.ts"), 'import { test } from "bun:test"; test("execution over budget", async () => { await Bun.sleep(5000); }, 10000);');
  const logs: string[] = [];
  const error = await touchedTests(f.dir, f.base, ["example.test.ts"], { env: f.env, log: line => logs.push(line),
    budgets: { fileMs: 2500, runMs: 6000 } }).catch(error => error);
  expect(logs.join("\n")).toContain("incomplete; runner did not finish (124)");
  expect(comparatorEnding(error)).toMatchObject({ code: 75, line: expect.stringContaining("budget cannot fit the longer retry") });
}, 15000);

processTest("the outer execution guard closes a stalled supervisor", async () => {
  const f = fixture();
  const result = spawnSync(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--budget", "700", process.execPath, "-e", 'process.on("SIGTERM", () => {}); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0)'], { env: f.env, encoding: "utf8" });
  expect(result.status).toBe(124);
  expect(result.stderr).toContain("execution guard expired");
}, 10000);

test.skipIf(!canRunProcessFixtures || process.platform !== "linux").each(["missing", "stale"] as const)("a publication file starts once in its private home with a %s inherited binding", async binding => {
  const f = fixture(), repo = path.resolve(import.meta.dir, "..");
  f.env.LLV_TEST_STARTUP_HOME = binding === "missing" ? undefined : path.join(f.dir, "previous-home");
  const observed = path.join(f.dir, "startup.jsonl");
  writeFileSync(path.join(f.dir, "capture.ts"), `import fs from "node:fs"; import os from "node:os";
const group = process.env.LLV_OWNED_TEST_RUN_CGROUP;
fs.appendFileSync(${JSON.stringify(observed)}, JSON.stringify({
  home: os.homedir(), selected: process.env.HOME, binding: process.env.LLV_TEST_STARTUP_HOME,
  admitted: Number(process.env.LLV_PORTABLE_TEST_RUNNER_PID) === process.pid ||
    Number(process.env.LLV_OWNED_TEST_RUNNER_PID) === process.pid &&
    fs.readFileSync("/proc/self/cgroup", "utf8").split("\\n").includes("0::" + group),
}) + "\\n");`);
  writeFileSync(path.join(f.dir, "bunfig.toml"), `[test]\npreload = ${JSON.stringify([path.join(f.dir, "capture.ts"), path.join(repo, "test-preload.ts")])}\n`);
  writeFileSync(path.join(f.dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { paths: { "@/*": [path.join(repo, "src", "*")] } } }));
  writeFileSync(path.join(f.dir, "example.test.ts"), 'import { expect, test } from "bun:test"; test("real preload runs the file", () => expect(1).toBe(1));');
  const result = await touchedTests(f.dir, f.base, ["example.test.ts"], { env: f.env, log: () => {} });
  expect(result.introduced).toEqual([]);
  const starts = readFileSync(observed, "utf8").trim().split("\n").map(line => JSON.parse(line) as {
    home: string; selected: string; binding?: string; admitted: boolean;
  });
  expect(starts).toHaveLength(1);
  expect(starts[0]!.home).toBe(starts[0]!.selected);
  expect(starts[0]!.binding).toBe(starts[0]!.home);
  expect(starts[0]!.home).not.toBe(f.env.HOME);
  expect(starts[0]!.admitted).toBe(true);
}, 30000);

test.skipIf(!canRunProcessFixtures || process.platform !== "linux")("real admission lock timing cannot distinguish identical terminal evidence", async () => {
  const f = fixture(), repo = path.resolve(import.meta.dir, "..");
  const aborting = 'throw new TypeError("startup stopped");';
  writeFileSync(path.join(f.dir, "example.test.ts"), aborting);
  execFileSync("git", ["add", "example.test.ts"], { cwd: f.dir, env: f.env });
  execFileSync("git", ["commit", "-m", "Shared teardown"], { cwd: f.dir, env: f.env });
  const base = execFileSync("git", ["rev-parse", "HEAD"], { cwd: f.dir, env: f.env, encoding: "utf8" }).trim();
  const file = path.join(f.env.LLV_GATE_LOCK_DIR!, "admission.sqlite");
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
  const admission = Bun.spawn([process.execPath, path.join(repo, "scripts/cpu-admission.ts"), "--wait", `command:control-${process.pid}`, String(process.pid)], {
    cwd: f.dir, env: { ...f.env, LLV_CPU_ADMISSION_LOCK_TIMEOUT_MS: "30000" }, stdout: "pipe", stderr: "pipe",
  });
  let observation: Awaited<ReturnType<typeof observeAdmissionWait>>;
  try {
    observation = await observeAdmissionWait(admission, 25_000);
    db.exec("ROLLBACK");
  } finally { db.close(); }
  const [admissionCode, output] = await Promise.all([admission.exited, observation.output]);
  expect(observation.observed, output).toBe(true);
  expect(admissionCode, output).toBe(0);
  expect(output).toContain("lock acquired after");
  const comparator = Bun.spawn([process.execPath, path.join(repo, "scripts/local-gate-tests.ts"), "--admitted", "--base", base, "example.test.ts"], {
    cwd: f.dir, env: f.env, stdout: "pipe", stderr: "pipe",
  });
  const [code, stdout, stderr] = await Promise.all([comparator.exited, new Response(comparator.stdout).text(), new Response(comparator.stderr).text()]);
  expect(code, stdout + stderr).toBe(0);
  expect(stdout).toContain("PRE-EXISTING example.test.ts: <runner error>");
}, 20_000);

test.skipIf(process.platform !== "linux")("a delayed admission entry cannot impersonate an observed lock wait", async () => {
  const f = fixture(), repo = path.resolve(import.meta.dir, "..");
  const file = path.join(f.env.LLV_GATE_LOCK_DIR!, "admission.sqlite");
  const db = new Database(file);
  db.exec("PRAGMA journal_mode = WAL; BEGIN IMMEDIATE;");
  const preload = path.join(f.dir, "delay-entry.ts");
  writeFileSync(preload, 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);');
  const admission = Bun.spawn([process.execPath, "--preload", preload, path.join(repo, "scripts/cpu-admission.ts"), "--wait", `command:delayed-${process.pid}`, String(process.pid)], {
    cwd: f.dir, env: { ...f.env, LLV_CPU_ADMISSION_LOCK_TIMEOUT_MS: "30000" },
    stdout: "pipe", stderr: "pipe",
  });
  let observation: Awaited<ReturnType<typeof observeAdmissionWait>>;
  try {
    observation = await observeAdmissionWait(admission, 700);
    db.exec("ROLLBACK");
  } finally { db.close(); }
  const [code, output] = await Promise.all([admission.exited, observation.output]);
  expect(observation.observed, output).toBe(false);
  expect(code, output).toBe(0);
}, 20_000);
