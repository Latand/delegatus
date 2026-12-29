import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { captureProcessIdentity, processIdentityStatus } from "../src/lib/processIdentity";
import { procBackend } from "../src/lib/proc";
import { signalFixtureIdentity, stopFixtureProcess } from "../src/lib/testing/fixtureProcess";
import { checkEnvironment } from "./gate-cache";
import { isolatedEnvironment } from "./local-gate";
import { withoutInheritedGate } from "../src/lib/testing/inheritedGateEnv";
import { portableFixture } from "./owned-runner.integration.fixture";
import { buildManifest, custodyClock, descriptorDigest, identitySchema, physical, writeEnvelope } from "../src/lib/recordedChecks/wire";
import { cpuOwnerIdentity } from "../src/lib/runtime/signalSandboxContext";
import { ownedTestCleanupRefusal } from "./touched-test-output";

const guardian = path.join(import.meta.dir, "test-child-guardian.ts");
async function until(check: () => boolean) {
  const deadline = performance.now() + 5_000;
  while (!check()) {
    if (performance.now() >= deadline) throw new Error("guardian fixture did not reach its barrier");
    await Bun.sleep(10);
  }
}

test.each([true, false])("a portable guardian credits its runner's queue ledger (queued: %s)", async queued => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-clock-"));
  const ledger = path.join(dir, "children.jsonl"), budget = path.join(dir, "budget");
  const clock = path.join(dir, "now"), preload = path.join(dir, "clock.ts");
  const start = Date.UTC(2030, 0, 1), elapsed = 16 * 60_000;
  fs.mkdirSync(budget);
  fs.writeFileSync(ledger, "");
  fs.writeFileSync(clock, String(start));
  // Keep the ledger read and expiry check on the same tick, even when the
  // parent advances the clock as soon as the confirmation becomes visible.
  fs.writeFileSync(preload, `import fs from "node:fs";
    let tick;
    Date.now = () => {
      if (tick === undefined) {
        tick = Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));
        queueMicrotask(() => { tick = undefined; });
      }
      return tick;
    };`);
  const monitor = spawn(process.execPath, ["--preload", preload, guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid)), String(15 * 60_000)], {
    env: { ...process.env, LLV_CPU_WAIT_ROOTS: JSON.stringify([budget]) }, stdio: "ignore",
  });
  const finished = new Promise<number | null>(resolve => monitor.once("close", resolve));
  try {
    const confirmed = budget + ".confirmed";
    await until(() => fs.existsSync(confirmed));
    if (queued) fs.writeFileSync(path.join(budget, "queue.json"), JSON.stringify({ start, end: start + elapsed }));
    fs.writeFileSync(clock + ".next", String(start + elapsed));
    fs.renameSync(clock + ".next", clock);
    await until(() => JSON.parse(fs.readFileSync(confirmed, "utf8")).observedAt === start + elapsed);
    if (queued) fs.writeFileSync(ledger + ".done", "done");
    await until(() => monitor.exitCode !== null);
    expect(await finished).toBe(queued ? 0 : 1);
  } finally { await stopFixtureProcess(monitor); fs.rmSync(dir, { recursive: true, force: true }); }
}, 15_000);

// A bound kept in one long timer follows the fixture clock as well, so a
// guardian that ignores the declared limit is seen at its own minute fifteen.
const longTimers = `const timer = globalThis.setTimeout;
    globalThis.setTimeout = Object.assign((run, delay, ...rest) => {
      if (!(delay >= 60_000)) return timer(run, delay, ...rest);
      const ends = Date.now() + delay;
      const poll = setInterval(() => { if (Date.now() >= ends) { clearInterval(poll); run(...rest); } }, 20);
      return poll;
    }, timer);`;

test.each([[false, true], [true, true], [false, false], [true, false]])("a portable check passes minute fifteen and enforces its declared limit (expire: %s, publication: %s)", async (expire, publication) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nested-guardian-"));
  const clock = path.join(dir, "clock"), preload = path.join(dir, "clock.ts");
  const start = Date.UTC(2030, 0, 1), minute = 60_000;
  const advance = (minutes: number) => {
    fs.writeFileSync(clock + ".next", String(start + minutes * minute));
    fs.renameSync(clock + ".next", clock);
  };
  advance(0);
  // Observe each process after it accounts for this tick. The guardian and
  // supervisor write the same confirmation file but have independent timers.
  fs.writeFileSync(preload, `import fs from "node:fs"; import path from "node:path";
    Date.now = () => Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));
    ${longTimers}
    const entry = path.basename(process.argv[1] ?? "");
    const rename = fs.renameSync;
    fs.renameSync = (src, dst) => {
      const observed = String(dst).endsWith(".confirmed") ? JSON.parse(fs.readFileSync(src, "utf8")).observedAt : undefined;
      rename(src, dst);
      if (observed !== undefined) fs.writeFileSync(entry + "." + observed, "");
    };`);
  const env = isolatedEnvironment(dir, checkEnvironment(withoutInheritedGate({ ...process.env,
    LLV_GATE_PUBLICATION_RECEIPT: "parent-only", LLV_GATE_PUSH_DEADLINE: publication ? String(start + 25 * minute) : undefined,
    LLV_OWNED_RUN_TIMEOUT_MS: String(25 * minute),
    LLV_GATE_LOCK_DIR: path.join(dir, "pool"), LLV_CHECK_ADMISSION_FILE: path.join(dir, "checks.sqlite"),
    BUN_OPTIONS: "--preload=./clock.ts",
  })));
  const worker = `import fs from "node:fs";
    if (process.env.LLV_GATE_PUBLICATION_RECEIPT) throw new Error("unexpected publication custody");
    fs.writeFileSync("worker-budget", JSON.parse(process.env.LLV_CPU_WAIT_ROOTS).at(-1));
    while (!fs.existsSync("finish")) await Bun.sleep(10);`;
  const runner = path.join(import.meta.dir, "owned-runner.ts");
  const child = spawn(process.execPath, [runner, "--portable", process.execPath, "-e", worker], {
    cwd: dir, env, stdio: ["ignore", "ignore", "pipe"],
  });
  let diagnostic = "";
  child.stderr!.on("data", data => { diagnostic += String(data); });
  const closed = new Promise<number | null>(resolve => child.once("close", resolve));
  const accounted = (minutes: number) => until(() => [runner, guardian].every(entry =>
    fs.existsSync(path.join(dir, path.basename(entry) + "." + (start + minutes * minute)))));
  try {
    await until(() => fs.existsSync(path.join(dir, "worker-budget")));
    await accounted(0);
    advance(16);
    await accounted(16);
    const budget = fs.readFileSync(path.join(dir, "worker-budget"), "utf8");
    fs.writeFileSync(path.join(budget, "queue.json"), JSON.stringify({ start: start + 16 * minute, end: start + 26 * minute }));
    advance(26);
    await accounted(26);
    if (expire) advance(35);
    else fs.writeFileSync(path.join(dir, "finish"), "");
    await until(() => child.exitCode !== null);
    expect(await closed, diagnostic).toBe(expire ? 124 : 0);
    expect(diagnostic.includes(`declared limit of ${25 * minute} ms reached`), diagnostic).toBe(expire);
  } finally { await stopFixtureProcess(child); fs.rmSync(dir, { recursive: true, force: true }); }
}, 30_000);

test.skipIf(process.platform !== "linux")("a portable test process keeps its children past minute fifteen of a longer declared limit", async () => {
  const { root, env } = portableFixture("unreachable");
  const clock = path.join(root, "clock"), start = Date.UTC(2030, 0, 1);
  fs.writeFileSync(clock, String(start));
  fs.writeFileSync(path.join(root, "clock.ts"), `import fs from "node:fs";
    Date.now = () => Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));
    ${longTimers}`);
  Object.assign(env, { BUN_OPTIONS: "--preload=./clock.ts", LLV_OWNED_RUN_TIMEOUT_MS: String(60 * 60_000),
    LLV_CHECK_ADMISSION_FILE: path.join(root, "checks.sqlite") });
  fs.writeFileSync(path.join(root, "example.test.ts"), `import { expect, test } from "bun:test";
    import { spawn } from "node:child_process"; import fs from "node:fs";
    test("holds its child", async () => {
      const child = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
      const ended = new Promise(resolve => child.once("exit", resolve));
      fs.writeFileSync(${JSON.stringify(clock + ".next")}, String(${start + 16 * 60_000}));
      fs.renameSync(${JSON.stringify(clock + ".next")}, ${JSON.stringify(clock)});
      // Many polls of every guardian above this test.
      await Bun.sleep(1_500);
      expect({ exit: child.exitCode, signal: child.signalCode }).toEqual({ exit: null, signal: null });
      child.kill("SIGTERM"); await ended;
    }, 20_000);`);
  const run = spawn(process.execPath, ["test", "./example.test.ts"], { cwd: root, env, stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; run.stderr!.on("data", data => { diagnostic += String(data); });
  const closed = new Promise<number | null>(resolve => run.once("close", resolve));
  try { expect(await closed, diagnostic).toBe(0); }
  finally { await stopFixtureProcess(run); fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

// The limit is real time here. The detached child outlives its command's own
// stop, so the guardian is what ends it; the bystander has the same argv.
for (const outcome of ["finishes", "reaches the limit"] as const) test.skipIf(process.platform !== "linux")(`a portable command that ${outcome} under a short declared limit is reported as such and spares a bystander`, async () => {
  const { root, env } = portableFixture("unreachable");
  const record = path.join(root, "child.json"), limit = outcome === "finishes" ? 20_000 : 3_000;
  env.LLV_OWNED_RUN_TIMEOUT_MS = String(limit);
  const bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const other = captureProcessIdentity(bystander.pid!);
  const command = `import fs from "node:fs"; import { spawn } from "node:child_process";
    import { captureProcessIdentity } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/processIdentity.ts"))};
    const child = spawn("/bin/sleep", ["300"], { detached: true, stdio: "ignore" });
    fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(captureProcessIdentity(child.pid)));
    if (${outcome === "finishes"}) { const ended = new Promise(resolve => child.once("exit", resolve)); child.kill("SIGKILL"); await ended; process.exit(0); }
    child.unref(); setInterval(() => {}, 1_000);`;
  const started = performance.now();
  const run = spawn(process.execPath, [path.join(import.meta.dir, "owned-runner.ts"), "--portable", process.execPath, "-e", command], { env, stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; run.stderr!.on("data", data => { diagnostic += String(data); });
  const closed = new Promise<number | null>(resolve => run.once("close", resolve));
  try {
    const code = await closed, elapsed = performance.now() - started;
    const child = JSON.parse(fs.readFileSync(record, "utf8"));
    expect(code, diagnostic).toBe(outcome === "finishes" ? 0 : 124);
    if (outcome !== "finishes") expect(elapsed).toBeGreaterThanOrEqual(limit);
    expect(diagnostic.includes(`declared limit of ${limit} ms reached`), diagnostic).toBe(outcome !== "finishes");
    expect(diagnostic).not.toContain("surviving owned processes");
    expect(processIdentityStatus(child)).toBe("dead");
    expect(processIdentityStatus(other)).toBe("alive");
  } finally {
    await stopFixtureProcess(run); await stopFixtureProcess(bystander);
    if (fs.existsSync(record)) signalFixtureIdentity(JSON.parse(fs.readFileSync(record, "utf8")), "SIGKILL");
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 30_000);

// The runner that should have ended the command is gone quiet: the guardian
// ends the recorded child itself after its margin and names the limit.
test.skipIf(process.platform !== "linux")("a guardian whose runner missed the limit ends only the recorded child and names the limit", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-limit-"));
  const ledger = path.join(root, "children.jsonl"), clock = path.join(root, "clock"), preload = path.join(root, "clock.ts");
  const start = Date.UTC(2030, 0, 1);
  fs.writeFileSync(clock, String(start));
  fs.writeFileSync(preload, `import fs from "node:fs"; Date.now = () => Number(fs.readFileSync(${JSON.stringify(clock)}, "utf8"));`);
  const worker = spawn("/bin/sleep", ["300"], { stdio: "ignore" }), bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const identity = captureProcessIdentity(worker.pid!), other = captureProcessIdentity(bystander.pid!);
  fs.writeFileSync(ledger, JSON.stringify(identity) + "\n");
  const monitor = spawn(process.execPath, ["--preload", preload, guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid)), "2000"], { stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = "", ready = false;
  monitor.stderr!.on("data", value => { diagnostic += String(value); }); monitor.stdout!.on("data", () => { ready = true; });
  const closed = new Promise<number | null>(resolve => monitor.once("close", resolve));
  try {
    await until(() => ready);
    fs.writeFileSync(clock + ".next", String(start + 60_000)); fs.renameSync(clock + ".next", clock);
    expect(await closed, diagnostic).toBe(1);
    expect(diagnostic).toContain("declared limit of 2000 ms reached");
    expect(diagnostic).not.toContain("surviving owned processes");
    expect(processIdentityStatus(identity)).toBe("dead");
    expect(processIdentityStatus(other)).toBe("alive");
  } finally {
    await stopFixtureProcess(monitor); await stopFixtureProcess(worker); await stopFixtureProcess(bystander);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.platform !== "linux")("a restarted guardian replays the same ledger and owns its newly appended worker", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-replay-"));
  const ledger = path.join(root, "children.jsonl");
  fs.writeFileSync(ledger, "");
  try {
    for (const generation of [1, 2]) {
      const worker = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
      const identity = captureProcessIdentity(worker.pid!);
      fs.appendFileSync(ledger, JSON.stringify(identity) + "\n");
      fs.writeFileSync(`${ledger}.done`, "done");
      const monitor = spawn(process.execPath, [guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { stdio: ["ignore", "ignore", "pipe"] });
      let diagnostic = ""; monitor.stderr!.on("data", value => { diagnostic += String(value); });
      try {
        expect(await new Promise<number | null>(resolve => monitor.once("close", resolve)), `generation ${generation}: ${diagnostic}`).toBe(1);
        expect(processIdentityStatus(identity)).toBe("dead");
      } finally {
        await stopFixtureProcess(monitor); await stopFixtureProcess(worker);
        fs.rmSync(`${ledger}.done`);
      }
    }
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30_000);

test.skipIf(process.platform !== "linux")("an unreaped zombie does not refuse owned-child cleanup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-zombie-"));
  const worker = spawn("python3", ["-I", "-c", `import os, signal, time
pid = os.fork()
if pid == 0: os._exit(0)
print(pid, flush=True)
def stop(*_):
    os.waitpid(pid, 0)
    raise SystemExit(0)
signal.signal(signal.SIGTERM, stop)
while True: time.sleep(1)
`], { stdio: ["ignore", "pipe", "ignore"] });
  const ledger = path.join(root, "children.jsonl");
  let output = "";
  worker.stdout!.on("data", value => { output += String(value); });
  try {
    await until(() => output.includes("\n"));
    const identity = captureProcessIdentity(Number(output.trim()));
    await until(() => procBackend.processExited(identity.pid));
    expect(processIdentityStatus(identity)).toBe("alive");
    fs.writeFileSync(ledger, `${JSON.stringify(identity)}\n`);
    fs.writeFileSync(`${ledger}.done`, "done");
    const monitor = spawn(process.execPath, [guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = ""; monitor.stderr!.on("data", value => { diagnostic += String(value); });
    try {
      expect(await new Promise<number | null>(resolve => monitor.once("close", resolve)), diagnostic).toBe(0);
      expect(diagnostic).not.toContain("surviving owned processes");
      expect(fs.existsSync(`${ledger}.cleanup.json`)).toBe(false);
    } finally { await stopFixtureProcess(monitor); }
  } finally {
    await stopFixtureProcess(worker);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

for (const round of [1, 2]) for (const malformed of [false, true]) test.skipIf(process.platform !== "linux")(`guardian restart ${round} consumes appended records and retires completed history malformed=${malformed}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-append-"));
  const retired = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const retiredIdentity = captureProcessIdentity(retired.pid!);
  await stopFixtureProcess(retired);
  const worker = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const identity = captureProcessIdentity(worker.pid!);
  const ledger = path.join(root, "children.jsonl"), preload = path.join(root, "preload.ts");
  const ready = path.join(root, "ready"), observed = path.join(root, "observed"), visits = path.join(root, "visits");
  fs.writeFileSync(ledger, JSON.stringify(retiredIdentity) + "\n");
  fs.writeFileSync(preload, `import fs from "node:fs";
const exists = fs.existsSync, read = fs.readFileSync;
let ticks = 0;
fs.existsSync = function(file) {
  if (String(file) === ${JSON.stringify(`/proc/${retiredIdentity.pid}`)}) fs.appendFileSync(${JSON.stringify(visits)}, "visit\\n");
  if (String(file) === ${JSON.stringify(`${ledger}.done`)} && ++ticks === 2) fs.writeFileSync(${JSON.stringify(ready)}, "ready");
  return exists(file);
};
fs.readFileSync = function(file, ...args) {
  if (String(file) === ${JSON.stringify(`/proc/${identity.pid}/stat`)}) fs.writeFileSync(${JSON.stringify(observed)}, "observed");
  return Reflect.apply(read, fs, [file, ...args]);
};`);
  const monitor = spawn(process.execPath, ["--preload", preload, guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; monitor.stderr!.on("data", value => { diagnostic += String(value); });
  const closed = new Promise<number | null>(resolve => monitor.once("close", resolve));
  try {
    await until(() => fs.existsSync(ready));
    fs.appendFileSync(ledger, malformed ? "invalid record\n" : JSON.stringify(identity) + "\n");
    if (!malformed) {
      await until(() => fs.existsSync(observed));
      fs.writeFileSync(`${ledger}.done`, "done");
    }
    expect(await closed, diagnostic).toBe(1);
    expect(fs.readFileSync(visits, "utf8").trim().split("\n")).toHaveLength(1);
    expect(processIdentityStatus(identity)).toBe(malformed ? "alive" : "dead");
    if (malformed) {
      expect(diagnostic).toContain("SyntaxError");
      expect(fs.existsSync(`${ledger}.cleanup.json`)).toBe(false);
    }
  } finally {
    await stopFixtureProcess(monitor); await stopFixtureProcess(worker);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

for (const round of [1, 2]) test.skipIf(process.platform !== "linux" || !Bun.which("strace"))(`guardian restart ${round} discovers a worker-thread child without reading a bystander`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-tree-"));
  const bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const other = captureProcessIdentity(bystander.pid!);
  const worker = spawn("python3", ["-I", "-c", `import os,signal,threading,time
def fork():
 pid=os.fork()
 if pid == 0:
  while True: time.sleep(300)
 print(pid,flush=True)
 os.waitpid(pid,0)
threading.Thread(target=fork).start()
signal.pause()
`], { stdio: ["ignore", "pipe", "inherit"] });
  const workerIdentity = captureProcessIdentity(worker.pid!);
  let output = ""; worker.stdout!.on("data", value => { output += String(value); });
  let child: ReturnType<typeof captureProcessIdentity> | undefined;
  let monitor: ReturnType<typeof spawn> | undefined;
  try {
    await until(() => output.includes("\n"));
    child = captureProcessIdentity(Number(output.trim()));
    const ledger = path.join(root, "children.jsonl"), trace = path.join(root, "trace");
    fs.writeFileSync(ledger, JSON.stringify(workerIdentity) + "\n");
    monitor = spawn("strace", ["-f", "-e", "trace=%file", "-P", `/proc/${other.pid}/stat`, "-P", `/proc/${child.pid}/stat`, "-o", trace,
      process.execPath, guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { stdio: ["ignore", "ignore", "pipe"] });
    let diagnostic = ""; monitor.stderr!.on("data", value => { diagnostic += String(value); });
    const closed = new Promise<number | null>(resolve => monitor!.once("close", resolve));
    await until(() => fs.existsSync(trace) && fs.readFileSync(trace, "utf8").split(`/proc/${child!.pid}/stat`).length > 2);
    fs.writeFileSync(`${ledger}.done`, "done");
    expect(await closed, diagnostic).toBe(1);
    await until(() => processIdentityStatus(child!) === "dead" && processIdentityStatus(workerIdentity) === "dead");
    expect(processIdentityStatus(other)).toBe("alive");
    expect(fs.readFileSync(trace, "utf8")).not.toContain(`/proc/${other.pid}/stat`);
  } finally {
    if (monitor) await stopFixtureProcess(monitor);
    await stopFixtureProcess(worker);
    if (child) signalFixtureIdentity(child, "SIGKILL");
    await stopFixtureProcess(bystander);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 15_000);

test.skipIf(process.platform !== "linux")("an unreadable owned child snapshot refuses cleanup without a success receipt", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-refusal-"));
  const worker = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const identity = captureProcessIdentity(worker.pid!);
  const ledger = path.join(root, "children.jsonl"), preload = path.join(root, "preload.ts");
  fs.writeFileSync(ledger, JSON.stringify(identity) + "\n");
  fs.writeFileSync(`${ledger}.done`, "done");
  fs.writeFileSync(preload, `import fs from "node:fs";
const read = fs.readFileSync;
fs.readFileSync = function(file, ...args) {
  if (String(file) === ${JSON.stringify(`/proc/${identity.pid}/task/${identity.pid}/children`)}) throw Object.assign(new Error("fixture snapshot refused"), { code: "EACCES" });
  return Reflect.apply(read, fs, [file, ...args]);
};`);
  const monitor = spawn(process.execPath, ["--preload", preload, guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { stdio: ["ignore", "ignore", "pipe"] });
  let diagnostic = ""; monitor.stderr!.on("data", value => { diagnostic += String(value); });
  try {
    expect(await new Promise<number | null>(resolve => monitor.once("close", resolve))).toBe(1);
    expect(diagnostic).toContain("EACCES");
    expect(processIdentityStatus(identity)).toBe("alive");
    expect(fs.existsSync(`${ledger}.cleanup.json`)).toBe(false);
  } finally {
    await stopFixtureProcess(monitor); await stopFixtureProcess(worker);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

/** Starts a real guardian over a ledger that already ends mid-line. `cut`
 * bytes of the worker's record are written; the caller adds the rest. */
async function halfWritten(cut: (line: string) => number, env: Record<string, string> = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-half-line-"));
  const ledger = path.join(root, "children.jsonl");
  const worker = spawn("/bin/sleep", ["300"], { stdio: "ignore" }), bystander = spawn("/bin/sleep", ["300"], { stdio: "ignore" });
  const identity = captureProcessIdentity(worker.pid!), other = captureProcessIdentity(bystander.pid!);
  const line = JSON.stringify(identity) + "\n";
  fs.writeFileSync(ledger, line.slice(0, cut(line)));
  const monitor = spawn(process.execPath, [guardian, ledger, JSON.stringify(captureProcessIdentity(process.pid))], { env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] });
  let diagnostic = "", ready = false;
  monitor.stderr!.on("data", value => { diagnostic += String(value); }); monitor.stdout!.on("data", () => { ready = true; });
  const closed = new Promise<number | null>(resolve => monitor.once("close", resolve));
  return {
    ledger, worker, identity, other, rest: line.slice(cut(line)),
    /** The guardian has read the ledger once, or it is gone. */
    passed: () => until(() => ready || monitor.exitCode !== null),
    finish: async () => { fs.writeFileSync(`${ledger}.done`, "done"); const code = await closed; return { code, diagnostic }; },
    release: async () => {
      await stopFixtureProcess(monitor); await stopFixtureProcess(worker); await stopFixtureProcess(bystander);
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}
const half = (line: string) => Math.floor(line.length / 2);

for (const leaves of [true, false]) test.skipIf(process.platform !== "linux")(`a ledger line completed after the guardian read half of it is one record (its process ${leaves ? "has left" : "stays"})`, async () => {
  const f = await halfWritten(half);
  try {
    await f.passed();
    fs.appendFileSync(f.ledger, f.rest);
    if (leaves) await stopFixtureProcess(f.worker);
    const { code, diagnostic } = await f.finish();
    expect(code, diagnostic).toBe(leaves ? 0 : 1);
    expect(diagnostic).not.toContain("SyntaxError");
    expect(diagnostic).not.toContain("unfinished line");
    // Completing the line loses nothing: a real leftover is named and ended.
    expect(diagnostic.includes(`surviving owned processes: ${f.identity.pid}`), diagnostic).toBe(!leaves);
    expect(processIdentityStatus(f.identity)).toBe("dead");
    expect(processIdentityStatus(f.other)).toBe("alive");
  } finally { await f.release(); }
}, 15_000);

for (const [kind, cut] of [["half", half], ["its line break missing", (line: string) => line.length - 1], ["no pid yet", () => 5]] as const) test.skipIf(process.platform !== "linux")(`a ledger that still ends with an unfinished line after the tests is reported (${kind})`, async () => {
  const f = await halfWritten(cut);
  try {
    await f.passed();
    const { code, diagnostic } = await f.finish();
    expect(code, diagnostic).toBe(1);
    expect(diagnostic).not.toContain("SyntaxError");
    const refusal = ownedTestCleanupRefusal(diagnostic.split("\n").filter(line => line.includes("unfinished line")).join("\n"));
    expect(refusal, diagnostic).toContain(kind === "no pid yet" ? "no pid" : `pid ${f.identity.pid})`);
    // Only a whole identity proves which process the run started. A pid alone
    // could belong to anyone by now, so that process is named and left alone.
    expect(processIdentityStatus(f.identity)).toBe(kind === "its line break missing" ? "dead" : "alive");
    expect(processIdentityStatus(f.other)).toBe("alive");
  } finally { await f.release(); }
}, 15_000);

for (const completed of [true, false]) test.skipIf(process.platform !== "linux")(`a recorded run ${completed ? "confirms" : "never confirms"} cleanup from a ledger whose last line was ${completed ? "completed" : "left unfinished"}`, async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "guardian-recorded-"));
  fs.writeFileSync(path.join(directory, "source.ts"), "export {};\n");
  const recorder = identitySchema.parse(cpuOwnerIdentity(process.pid));
  const manifest = await buildManifest({ executionEnvironment: {}, cwd: directory, deadline: Date.now() + 600_000, executionMs: 600_000,
    selection: ["source.ts"], configurationDigest: "a".repeat(64), roots: [{ directory, purpose: "evidence" }],
    inputs: [{ root: directory, file: "source.ts" }], outputs: [{ root: directory, file: "result.txt" }], completion: { root: directory, file: "complete.json" } });
  const immutable = { version: 1 as const, runId: "b".repeat(64), manifest, argv: ["bun", "test", "source.ts"], recorder,
    directoryIdentity: physical(directory), startedAt: Date.now(), startedUptimeMs: custodyClock(), deadlineUptimeMs: manifest.deadlineUptimeMs };
  writeEnvelope(path.join(directory, "descriptor.json"), { ...immutable, wrapper: null, descriptorDigest: descriptorDigest(immutable) });
  const f = await halfWritten(half, { LLV_RECORDED_CHECK_DIRECTORY: directory, LLV_RECORDED_CHECK_ID: immutable.runId });
  try {
    await f.passed();
    if (completed) { fs.appendFileSync(f.ledger, f.rest); await stopFixtureProcess(f.worker); }
    const { code, diagnostic } = await f.finish();
    expect(code, diagnostic).toBe(completed ? 0 : 1);
    if (!completed) expect(diagnostic).toContain("ledger ends with an unfinished line");
    expect(fs.existsSync(`${f.ledger}.cleanup.json`)).toBe(completed);
  } finally { await f.release(); fs.rmSync(directory, { recursive: true, force: true }); }
}, 15_000);
