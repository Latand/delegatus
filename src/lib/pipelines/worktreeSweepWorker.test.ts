import { sweepMonotonicNow } from "../runtime/attemptTempDeadline";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, spyOn, test } from "bun:test";
import { attemptTempTally, scheduledSweep, stopWorktreeSweepWorker, worktreePassTally, WorktreeSweepWorker } from "./worktreeSweepWorker";
import { SWEEP_CACHE_TREES } from "./worktreeSweepCache";
import { runWorktreeSweep } from "./worktreeSweep";
import { readWorktreePage } from "./worktreeDrilldown";
import { SweepMemoryCapExceeded, sweepMemoryPressured, sweepPressureCheckpoint, SweepTimeCapExceeded, SweepWalkDeferred } from "./sweepWalkAdmission";
import { SWEEP_YIELD_RSS_BYTES } from "../maintenance/limits";
import { spawnSync } from "node:child_process";
import { backgroundCommand, MAINTENANCE_UNIT_PREFIX } from "../maintenance/backgroundPriority";
import { reconcileAutomaticDiskCleaner } from "../cleaner/diskController";
import { passState, resetPassLedgerForTests } from "../maintenance/passLedger";
import { captureProcessIdentity, type ProcessIdentity } from "../processIdentity";
import { signalFixtureIdentity } from "../testing/fixtureProcess";

const roots: string[] = [];
const workers: WorktreeSweepWorker[] = [];
const previous = process.env.SWEEP_TEST_ROOT;
const shared = globalThis as typeof globalThis & { __delegatusWorktreeSweepWorker?: WorktreeSweepWorker };
afterEach(async () => {
  for (const worker of workers.splice(0)) await worker.close();
  await stopWorktreeSweepWorker();
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
  if (previous === undefined) delete process.env.SWEEP_TEST_ROOT; else process.env.SWEEP_TEST_ROOT = previous;
});
const workerClock = { now: sweepMonotonicNow, setTimeout, clearTimeout };
const sweepPreviewEnv: NodeJS.ProcessEnv = { NODE_ENV: "test", LLV_TEMP_SWEEP: "dry-run" };
function fixture(flag?: string, timeoutMs = 10_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-worker-")); roots.push(root);
  fs.mkdirSync(path.join(root, "tree/nested"), { recursive: true });
  fs.writeFileSync(path.join(root, "tree/nested/file"), "original");
  process.env.SWEEP_TEST_ROOT = root;
  const worker = launch(flag, timeoutMs);
  return { root, worker };
}
function launch(flag?: string, timeoutMs = 10_000) {
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: path.join(import.meta.dir,"worktreeSweep.fixture.ts"), args: flag ? [flag] : [] },timeoutMs, workerClock);
  workers.push(worker); return worker;
}
const counters = (report: unknown) => (report as {cacheStats:{allocationHits:number;allocationMisses:number}}).cacheStats;

function productionFixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-protocol-")); roots.push(root);
  const env = { ...process.env, HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"),
    LLV_STATE_DIR: path.join(root, "state"), TMPDIR: root,
    LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_TEMP_SWEEP: "on" };
  for (const directory of [env.HOME, env.XDG_CONFIG_HOME, env.LLV_STATE_DIR]) fs.mkdirSync(directory);
  const preload = path.join(root, "preload.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    import { savePipelines, withPipelineMutation } from ${JSON.stringify(path.join(import.meta.dir, "store.ts"))};
    import { injectStateWriteFaultForTests, stateLeaseHoldsInFlight } from ${JSON.stringify(path.join(import.meta.dir, "../state/sqliteStateStore.ts"))};
    import { StateLockDeferredError } from ${JSON.stringify(path.join(import.meta.dir, "../state/lockWait.ts"))};
    const root = ${JSON.stringify(root)};
    fs.appendFileSync(path.join(root, "starts"), process.pid + "\\n");
    // Walk admission reads host memory before each request. Keep these
    // protocol tests independent of the operator's current pressure sample;
    // tests that exercise pressure inject the sample at the checkpoint.
    const realReadFileSync = fs.readFileSync.bind(fs);
    fs.readFileSync = (file, ...args) => {
      if (String(file) === "/proc/meminfo") return "MemTotal: 32768000 kB\\nMemAvailable: 12000000 kB\\nMemFree: 8000000 kB\\nBuffers: 1000000 kB\\nCached: 3000000 kB\\nSReclaimable: 500000 kB\\nShmem: 100000 kB\\nSwapTotal: 16000000 kB\\nSwapFree: 8000000 kB\\n";
      if (String(file) === "/proc/pressure/memory") return "some avg10=0.00 avg60=0.00 avg300=0.00 total=0\\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\\n";
      return realReadFileSync(file, ...args);
    };
    if (process.env.SWEEP_FIXTURE_RSS_MIB) process.memoryUsage.rss = () => Number(process.env.SWEEP_FIXTURE_RSS_MIB) * 1024 ** 2;
    const stderr = console.error.bind(console);
    console.error = (...args) => {
      fs.appendFileSync(path.join(root, "diagnostics"), args.join(" ") + "\\n");
      stderr(...args);
    };
    const stderrWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = function(chunk, ...args) {
      fs.appendFileSync(path.join(root, "diagnostics"), String(chunk));
      return stderrWrite(chunk, ...args);
    };
    const write = process.stdout.write.bind(process.stdout);
    let first = true;
    process.stdout.write = function(chunk, ...args) {
      if (!first || !String(chunk).startsWith('{"report":')) return write(chunk, ...args);
      first = false;
      if (process.env.SWEEP_LEASE_CONTROL === "hold") {
        void withPipelineMutation(async () => {
          fs.writeFileSync(path.join(root, "held"), String(process.pid));
          await new Promise(() => setInterval(() => {}, 1000));
        });
      } else {
        if (process.env.SWEEP_LEASE_CONTROL !== "takeover") {
          injectStateWriteFaultForTests({ site: "release", collection: "pipelines", times: 1,
            error: new StateLockDeferredError("state.lease.release") });
        }
        savePipelines([]);
        fs.writeFileSync(path.join(root, "release-holds"), String(stateLeaseHoldsInFlight().length));
        // Hold the first real reply until the real abandoned-release timer has
        // run, so its diagnostic arrives while the parent still awaits JSON.
        void (async () => {
          const deadline = Date.now() + 10000;
          while (stateLeaseHoldsInFlight().length) {
            if (Date.now() > deadline) throw new Error("lease retry did not settle");
            await Bun.sleep(5);
          }
          if (process.env.SWEEP_LEASE_CONTROL !== "takeover") console.debug("sweep retry settled");
          fs.writeFileSync(path.join(root, "released"), "done");
          write(chunk, ...args);
        })();
      }
      return true;
    };
  `);
  const entry = path.join(import.meta.dir, "../worktreeSweep.worker.ts");
  return { root, env, command: [process.execPath, "--preload", preload, entry] };
}

/** The production entry with a healthy memory reading, so the operator's own
 * pressure never decides a test. It stands in for the Viewer's shared worker. */
function healthyProductionWorker(timeoutMs = 20_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-healthy-")); roots.push(root);
  const preload = path.join(root, "healthy.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (file === "/proc/meminfo") return "MemTotal: 32768000 kB\\nMemAvailable: 16384000 kB\\nSwapTotal: 0 kB\\nSwapFree: 0 kB\\n";
      if (file === "/proc/pressure/memory") return "some avg10=0.00\\nfull avg10=0.00\\n";
      return read.call(this, file, ...args);
    };
  `);
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: "--preload",
    args: [preload, path.join(import.meta.dir, "../worktreeSweep.worker.ts")] }, timeoutMs);
  workers.push(worker);
  return shared.__delegatusWorktreeSweepWorker = worker;
}

async function waitForFile(file: string) {
  const deadline = Date.now() + 10_000;
  while (!fs.existsSync(file) && Date.now() < deadline) await Bun.sleep(5);
  expect(fs.existsSync(file)).toBeTrue();
}
async function waitForText(file: string, expected: string) {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(file) && fs.readFileSync(file, "utf8").includes(expected)) return;
    await Bun.sleep(5);
  }
  expect(fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "").toContain(expected);
}

test.skipIf(process.platform !== "linux")("MemAvailable and both PSI thresholds independently defer a walk", () => {
  const pressured = (available: number, some: number, full: number) => sweepMemoryPressured(file =>
    file.endsWith("meminfo") ? `MemTotal: 32768000 kB\nMemAvailable: ${available} kB\n`
      : `some avg10=${some}\nfull avg10=${full}\n`);
  expect(pressured(11_000_000, 9.99, 4.99)).toBeFalse();
  expect(pressured(7_000_000, 0, 0)).toBeTrue();
  expect(pressured(11_000_000, 10, 0)).toBeTrue();
  expect(pressured(11_000_000, 5, 5)).toBeTrue();
});

test.skipIf(process.platform !== "linux")("healthy proc pressure reads are shared for 250 ms", () => {
  const read = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathLike) => {
    if (String(file) === "/proc/meminfo") return "MemTotal: 32768000 kB\nMemAvailable: 12000000 kB\n";
    if (String(file) === "/proc/pressure/memory") return "some avg10=0\nfull avg10=0\n";
    throw new Error("unexpected file read");
  }) as unknown as typeof fs.readFileSync);
  try {
    for (let index = 0; index < 1000; index++) expect(sweepMemoryPressured(undefined, 987654321)).toBeFalse();
    expect(read).toHaveBeenCalledTimes(2);
    expect(sweepMemoryPressured(undefined, 987654571)).toBeFalse();
    expect(read).toHaveBeenCalledTimes(4);
  } finally { read.mockRestore(); }
});

test("an admitted worktree checks its RSS high-water mark at the next traversal checkpoint", () => {
  const rss = spyOn(process.memoryUsage, "rss").mockReturnValue(SWEEP_YIELD_RSS_BYTES);
  try {
    const checkpoint = sweepPressureCheckpoint(true, file => file.endsWith("meminfo")
      ? "MemTotal: 32768000 kB\nMemAvailable: 12000000 kB\n"
      : "some avg10=0\nfull avg10=0\n");
    expect(checkpoint(0)).toBeTrue();
    expect(rss).toHaveBeenCalledTimes(1);
  } finally { rss.mockRestore(); }
});

test("a walk reads its own size once per pressure interval and still yields at the mark", () => {
  let resident = SWEEP_YIELD_RSS_BYTES - 1, reads = 0;
  const checkpoint = sweepPressureCheckpoint(true, file => file.endsWith("meminfo")
    ? "MemTotal: 32768000 kB\nMemAvailable: 12000000 kB\n" : "some avg10=0\nfull avg10=0\n",
  sweepMonotonicNow, () => { reads++; return resident; });
  for (let step = 0; step < 10_000; step++) expect(checkpoint(1_000 + step / 100)).toBeFalse();
  expect(reads).toBe(1);
  resident = SWEEP_YIELD_RSS_BYTES;
  expect(checkpoint(1_249)).toBeFalse();
  expect(checkpoint(1_250)).toBeTrue();
  expect(reads).toBe(2);
});

test.skipIf(process.platform !== "linux")("production helper serializes walks across processes while volume reads stay available", async () => {
  const { root, env } = productionFixture();
  const admission = JSON.stringify(path.join(import.meta.dir, "sweepWalkAdmission.ts"));
  const holder = Bun.spawn([process.execPath, "-e", `
    import { withSweepWalk } from ${admission};
    import fs from "node:fs";
    const here = ${JSON.stringify(root)};
    await withSweepWalk(Number(process.hrtime.bigint()) / 1e6 + 15000, async () => {
      fs.readdirSync(here);
      fs.writeFileSync(here + "/walk-ready", "ready");
      await new Response(Bun.stdin.stream()).text();
    }, () => false);
  `], { env, stdin: "pipe", stdout: "ignore", stderr: "pipe" });
  const holderError = new Response(holder.stderr).text();
  const preload = path.join(root, "pressure-preload.ts");
  fs.writeFileSync(preload, String.raw`
    import fs from "node:fs";
    const read = fs.readFileSync;
    fs.readFileSync = function(file, ...args) {
      if (file === "/proc/meminfo") return "MemTotal: 32768000 kB\nMemAvailable: 16384000 kB\n";
      if (file === "/proc/pressure/memory") return fs.existsSync(${JSON.stringify(path.join(root, "pressured"))})
        ? "some avg10=12.00\nfull avg10=5.00\n" : "some avg10=0.00\nfull avg10=0.00\n";
      return read.call(this, file, ...args);
    };
  `);
  const entry = path.join(import.meta.dir, "../worktreeSweep.worker.ts");
  const child = Bun.spawn([process.execPath, "--preload", preload, entry], { env, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const childError = new Response(child.stderr).text();
  const output = child.stdout.pipeThrough(new TextDecoderStream()).getReader();
  let pending = "";
  const query = async (kind: string) => {
    child.stdin.write(JSON.stringify({ kind, deadlineAt: Date.now() + 10_000 }) + "\n");
    while (!pending.includes("\n")) {
      const chunk = await output.read();
      if (chunk.done) throw new Error(await childError);
      pending += chunk.value;
    }
    const end = pending.indexOf("\n"), frame = JSON.parse(pending.slice(0, end));
    pending = pending.slice(end + 1);
    return frame;
  };
  try {
    await waitForFile(path.join(root, "walk-ready"));
    expect(await query("disk-pressure")).toMatchObject({ report: { volumes: expect.any(Array) } });
    expect(await query("attempt-temp")).toMatchObject({ deferred: "busy" });
    expect(fs.existsSync(path.join(env.LLV_STATE_DIR, "attempt-temp-report.json"))).toBeFalse();
    holder.stdin.end();
    expect(await holder.exited, await holderError).toBe(0);
    fs.writeFileSync(path.join(root, "pressured"), "present");
    expect(await query("attempt-temp")).toMatchObject({ deferred: "memory" });
    fs.rmSync(path.join(root, "pressured"));
    await Bun.sleep(260);
    expect(await query("attempt-temp")).toMatchObject({ report: { checked: 0, removed: 0 } });
  } finally {
    if (holder.exitCode === null) { holder.kill(); await holder.exited; }
    child.stdin.end();
    await output.cancel();
    if (child.exitCode === null) { child.kill(); await child.exited; }
  }
}, 30_000);

test("production helper returns attempt reports and survives its own abandoned lease retry diagnostic", async () => {
  const { root, env, command } = productionFixture();
  const previous = { ...process.env };
  Object.assign(process.env, env);
  const worker = new WorktreeSweepWorker({ executable: command[0], entry: command[1], args: command.slice(2) }, 20_000);
  workers.push(worker);
  try {
    expect(await worker.attemptTemp()).toMatchObject({ checked: 0, removed: 0 });
    expect(fs.readFileSync(path.join(root, "release-holds"), "utf8")).toBe("1");
    expect(fs.readFileSync(path.join(root, "released"), "utf8")).toBe("done");
    await waitForText(path.join(root, "diagnostics"), "[state lease] cleared abandoned pipelines");
    const settledDiagnostics = fs.readFileSync(path.join(root, "diagnostics"), "utf8");
    expect(settledDiagnostics).toContain("[state lease] cleared abandoned pipelines");
    expect(settledDiagnostics).toContain("sweep retry settled");
    expect(await worker.attemptTemp()).toMatchObject({ checked: 0, removed: 0 });
    const starts = fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n");
    expect(starts).toHaveLength(1);
    expect(() => process.kill(Number(starts[0]), 0)).not.toThrow();
  } finally {
    await worker.close();
    for (const key of Object.keys(env)) {
      if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key];
    }
  }
}, 30_000);

test.each([[319, 1], [320, 2]])("at %i MiB RSS two attempt requests use %i distinct helpers", async (rssMiB, expectedHelpers) => {
  const { root, env, command } = productionFixture();
  const saved = { ...process.env };
  const settings = { ...env, SWEEP_FIXTURE_RSS_MIB: String(rssMiB) };
  Object.assign(process.env, settings);
  const worker = new WorktreeSweepWorker({ executable: command[0], entry: command[1], args: command.slice(2) }, 20_000);
  try {
    expect(await worker.attemptTemp()).toMatchObject({ checked: 0 });
    expect(await worker.attemptTemp()).toMatchObject({ checked: 0 });
    const starts = fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n");
    expect(new Set(starts).size).toBe(expectedHelpers);
  } finally {
    await worker.close();
    for (const key of Object.keys(settings)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}, 30_000);

test("a helper deferred at the RSS guard is recycled before the next continuation request", async () => {
  const { root, env, command } = productionFixture();
  const saved = { ...process.env };
  const settings = { ...env, SWEEP_FIXTURE_RSS_MIB: "650" };
  Object.assign(process.env, settings);
  const worker = new WorktreeSweepWorker({ executable: command[0]!, entry: command[1]!, args: command.slice(2) }, 20_000);
  workers.push(worker);
  try {
    await expect(worker.run("on")).rejects.toMatchObject({ reason: "memory" });
    await expect(worker.run("on")).rejects.toMatchObject({ reason: "memory" });
    const starts = fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n");
    expect(new Set(starts).size).toBe(2);
  } finally {
    await worker.close();
    for (const key of Object.keys(settings)) {
      if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
    }
  }
}, 30_000);

test("production maintenance keeps Docker dry and all ledger writes inside its fixture", async () => {
  const { root, env, command } = productionFixture(), calls = path.join(root, "docker-calls");
  fs.writeFileSync(path.join(root, "docker"), `#!/usr/bin/python3 -IB\nwith open(${JSON.stringify(calls)},'a') as f: f.write('unexpected call\\n')\nraise RuntimeError('unexpected Docker runner')\n`, { mode: 0o700 });
  // Two kept cloud conversations: one nobody wrote for a month, one of today.
  const conversations = path.join(env.LLV_STATE_DIR, "cloud-conversations"), month = new Date(Date.now() - 31 * 86_400_000);
  fs.mkdirSync(conversations, { recursive: true });
  for (const name of ["old", "new"]) fs.writeFileSync(path.join(conversations, `${name}.v1.jsonl`), "{}\n");
  fs.utimesSync(path.join(conversations, "old.v1.jsonl"), month, month);
  const child = Bun.spawn(command, {
    env: { ...env, PATH: root }, stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  const stdout = new Response(child.stdout).text(), stderr = new Response(child.stderr).text();
  try {
    child.stdin.write(JSON.stringify({ kind: "maintenance", deadlineAt: Date.now() + 60000 }) + "\n"); child.stdin.end();
    expect(await child.exited, await stderr).toBe(0);
    const frames = (await stdout).trim().split("\n").map(line => JSON.parse(line));
    expect(frames).toHaveLength(1);
    expect(frames[0]).toMatchObject({ report: { checked: 0, removed: 0, errors: 0 } });
    expect(fs.existsSync(path.join(env.LLV_STATE_DIR, "temporary-data.sqlite"))).toBeTrue();
    expect(fs.existsSync(path.join(env.LLV_STATE_DIR, "docker-cache-retention.json"))).toBeFalse();
    expect(fs.existsSync(calls)).toBeFalse();
    expect(fs.readdirSync(conversations)).toEqual(["new.v1.jsonl"]);
  } finally { if (child.exitCode === null) { child.kill(); await child.exited; } }
}, 30_000);

test("production helper takeover of a killed helper lease emits only reply frames on stdout", async () => {
  const { root, env, command } = productionFixture();
  const holder = Bun.spawn(command, { env: { ...env, SWEEP_LEASE_CONTROL: "hold" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  try {
    holder.stdin.write(JSON.stringify({ kind: "attempt-temp", deadlineAt: Date.now() + 20000 }) + "\n");
    await waitForFile(path.join(root, "held"));
    expect(Number(fs.readFileSync(path.join(root, "held"), "utf8"))).toBe(holder.pid);
    holder.kill("SIGKILL");
    await holder.exited;
    expect(() => process.kill(holder.pid, 0)).toThrow();
    const successor = Bun.spawn(command, { env: { ...env, SWEEP_LEASE_CONTROL: "takeover" }, stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    const stdout = new Response(successor.stdout).text();
    const stderr = new Response(successor.stderr).text();
    try {
      successor.stdin.write((JSON.stringify({ kind: "attempt-temp", deadlineAt: Date.now() + 20000 }) + "\n").repeat(2));
      successor.stdin.end();
      expect(await successor.exited).toBe(0);
      const frames = (await stdout).trim().split("\n").map(line => JSON.parse(line));
      expect(frames).toHaveLength(2);
      for (const frame of frames) expect(frame.report).toMatchObject({ checked: 0, removed: 0 });
      expect(await stderr).not.toContain("cleared abandoned");
      expect(fs.readFileSync(path.join(root, "release-holds"), "utf8")).toBe("0");
      expect(fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(2);
    } finally {
      if (successor.exitCode === null) successor.kill();
      await successor.exited;
      await Promise.all([stdout, stderr]);
    }
  } finally {
    if (holder.exitCode === null) holder.kill();
    await holder.exited;
    await Promise.all([new Response(holder.stdout).text(), new Response(holder.stderr).text()]);
  }
}, 30_000);

test("real worker reuses unchanged inventories, invalidates deep writes, and revalidates after owner restart", async () => {
  const { root, worker } = fixture();
  const first = await worker.run("dry-run");
  const second = await worker.run("dry-run");
  expect(counters(first)).toMatchObject({allocationHits:0,allocationMisses:1});
  expect(counters(second)).toMatchObject({allocationHits:1,allocationMisses:1});
  const file = path.join(root,"tree/nested/file");
  fs.writeFileSync(file, "changed".repeat(8192));
  const deadline = Date.now() + 10_000;
  let changed;
  do {
    changed = await worker.run("dry-run");
    if (counters(changed).allocationMisses > 1) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  } while (Date.now() < deadline);
  expect(counters(changed).allocationMisses).toBeGreaterThan(1);
  expect(changed!.kept[0].bytes).toBeGreaterThan(first.kept[0].bytes!);
  await worker.close();
  fs.writeFileSync(file, "offline".repeat(16384));
  const restarted = await launch().run("dry-run");
  expect(counters(restarted).allocationMisses).toBe(1);
  expect(restarted.kept[0].bytes).toBeGreaterThan(changed!.kept[0].bytes!);
  expect(JSON.parse(fs.readFileSync(path.join(root,"cache.json"),"utf8")).version).toBe(1);
},30_000);

for (const flag of ["--malformed", "--wrong-kind", "--exit", "--oversize", "--hang", "--invalid-phase"]) test(`worker refuses ${flag} and its contained process ends`, async () => {
  const { root, worker } = fixture(flag, 2_000);
  await worker.run("dry-run"); // explicit readiness before inducing failure
  await expect(worker.run("on")).rejects.toThrow();
  if (flag === "--hang") {
    const pid = Number(fs.readFileSync(path.join(root,"busy-pid"),"utf8"));
    expect(() => process.kill(pid,0)).toThrow();
  }
  expect(fs.readFileSync(path.join(root,"tree/nested/file"),"utf8")).toBe("original");
  // The failed worker has closed before replacement may start.
  expect((await worker.run("dry-run")).errors).toEqual([]);
},20_000);

test("production entry runs off thread against isolated empty state", async () => {
  healthyProductionWorker();
  const report = await runWorktreeSweep({ LLV_WORKTREE_SWEEP: "dry-run" });
  expect(report?.errors).toEqual([]);
  expect(report?.removed).toEqual([]);
},30_000);

test("a drilldown publication failure still returns the production report and persists the worker cache", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-projection-failure-")); roots.push(root);
  const priorState = process.env.LLV_STATE_DIR;
  process.env.LLV_STATE_DIR = root;
  const target = path.join(root, "worktree-drilldown.sqlite");
  fs.mkdirSync(target);
  const marker = path.join(target, "keep");
  fs.writeFileSync(marker, "owned test obstruction");
  const worker = healthyProductionWorker();
  try {
    const report = await worker.run("dry-run");
    expect(report).not.toBeNull();
    expect(report!.errors).toEqual([]);
    expect(JSON.parse(fs.readFileSync(path.join(root, "worktree-sweep-report.json"), "utf8"))).toEqual(report);
    expect(JSON.parse(fs.readFileSync(path.join(root, "worktree-sweep-cache.json"), "utf8")).version).toBe(1);
    expect(fs.readFileSync(marker, "utf8")).toBe("owned test obstruction");
    fs.unlinkSync(marker); fs.rmdirSync(target);
    await worker.run("dry-run");
    expect(readWorktreePage(null).at).toBeDefined();
  } finally {
    await worker.close();
    if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
  }
}, 30_000);


test("a restored full cache admits a new root within its persistent bound across real worker restarts",async()=>{
  const {root,worker}=fixture();
  fs.writeFileSync(path.join(root,"cache.json"),JSON.stringify({version:1,owner:"old-owner",rows:
    Array.from({length:SWEEP_CACHE_TREES},(_,i)=>[path.join(root,`past-${i}`),{key:"past-owner",at:1_000,candidates:[]}])}));
  await worker.run("dry-run");await worker.close();
  expect(JSON.parse(fs.readFileSync(path.join(root,"cache.json"),"utf8")).rows).toHaveLength(SWEEP_CACHE_TREES);
  await launch().run("dry-run");
  expect(JSON.parse(fs.readFileSync(path.join(root,"cache.json"),"utf8")).rows).toHaveLength(SWEEP_CACHE_TREES);
},30_000);


test("temp serializes with worktrees and disk observations coalesce in the same helper", async () => {
  const { root, worker } = fixture();
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-state-")); roots.push(state);
  const priorState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  try {
    const worktrees = worker.run("dry-run");
    const temp = worker.temp();
    expect(worker.temp()).toBe(temp);
    const disk = worker.diskPressure();
    expect(worker.diskPressure()).toBe(disk);
    expect((await worktrees).errors).toEqual([]);
    expect((await temp)?.removed).toEqual([]);
    expect((await disk).volumes.length).toBeGreaterThan(0);
    // The queued reading goes ahead of the queued walk.
    expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("disk-pressure\ntemp\n");
    expect(new Set(fs.readFileSync(path.join(root, "served-pids"), "utf8").trim().split("\n")).size).toBe(1);
    expect(await worker.temp({ NODE_ENV: "test", LLV_TEMP_SWEEP: "off" })).toBeNull();
    await worker.close();
    expect((await launch().diskPressure()).volumes.length).toBeGreaterThan(0);
  } finally { if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState; }
}, 30_000);

/** Resolves once the held fixture request reports its pid. */
function held(root: string, name = "busy-pid") {
  return new Promise<void>((resolve, reject) => {
    const watcher = fs.watch(root, (_event, file) => {
      if (String(file) === name) { clearTimeout(timer); watcher.close(); resolve(); }
    });
    const timer = setTimeout(() => { watcher.close(); reject(new Error("fixture did not acknowledge hold")); }, 10_000);
    if (fs.existsSync(path.join(root, name))) { clearTimeout(timer); watcher.close(); resolve(); }
  });
}
const served = (root: string) => new Set(fs.readFileSync(path.join(root, "served-pids"), "utf8").trim().split("\n"));

test("while a walk holds the one helper, readings answer from the last one and walks queue behind it", async () => {
  const { root, worker } = fixture("--hold-worktree", 10_000);
  shared.__delegatusWorktreeSweepWorker = worker;
  const { readDiskPressure } = await import("../state/diskPressure");
  const initial = await readDiskPressure();
  const sweep = worker.run("on");
  const attempt = worker.attemptTemp();
  try {
    await held(root);
    const readDir = fs.readdirSync;
    let processScans = 0;
    const scan = spyOn(fs, "readdirSync").mockImplementation(((directory: fs.PathLike, ...args: unknown[]) => {
      if (String(directory) === "/proc") { processScans++; throw new Error("process scan on caller"); }
      return Reflect.apply(readDir, fs, [directory, ...args]);
    }) as typeof readDir);
    const probe = spyOn(fs, "statfsSync").mockImplementation(() => { throw new Error("volume probe on caller"); });
    const base = Date.parse(initial.at), clock = spyOn(Date, "now");
    try {
      // Fresh, then older than the 30 s cache: both are the last reading, with its own time.
      for (const age of [0, 95_000]) {
        clock.mockImplementation(() => base + age);
        expect((await worker.diskPressure()).at).toBe(initial.at);
      }
      // A memory reading says nothing once it is a minute old.
      expect(await worker.memory()).toBeNull();
      expect(probe).not.toHaveBeenCalled();
      expect(processScans).toBe(0);
    } finally { clock.mockRestore(); scan.mockRestore(); probe.mockRestore(); }
    expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("disk-pressure\n");
  } finally { fs.writeFileSync(path.join(root, "release-worktree"), "release"); }
  expect((await sweep).errors).toEqual([]);
  expect(await attempt).toMatchObject({ checked: 0, removed: 0 });
  expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("disk-pressure\nattempt-temp\n");
  expect(served(root).size).toBe(1);
}, 20_000);

test("a first disk reading behind a walk uses the stored report instead of waiting", async () => {
  const { root, worker } = fixture("--hold-worktree", 10_000);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-state-")); roots.push(state);
  const priorState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  const stored = { at: "2026-11-30T10:00:00.000Z", episode: null, volumes: [], consumers: [], warningBytes: 0, criticalBytes: 0 };
  fs.writeFileSync(path.join(state, "disk-pressure-report.json"), JSON.stringify(stored));
  const sweep = worker.run("on");
  try {
    await held(root);
    expect(await worker.diskPressure()).toEqual(stored);
    expect(fs.existsSync(path.join(root, "requests"))).toBeFalse();
  } finally {
    fs.writeFileSync(path.join(root, "release-worktree"), "release");
    await sweep;
    if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
  }
}, 20_000);

test("memory readings coalesce in the helper that serves disk readings", async () => {
  const { root, worker } = fixture();
  const first = worker.memory();
  expect(worker.memory()).toBe(first);
  const disk = worker.diskPressure();
  expect(await first).toEqual({ ram: { usedBytes: 1, totalBytes: 2 }, swap: { usedBytes: 0, totalBytes: 0 }, tmp: null });
  expect((await disk).volumes.length).toBeGreaterThan(0);
  expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("memory\ndisk-pressure\n");
  expect(served(root).size).toBe(1);
}, 30_000);

for (const kind of ["temp", "disk-pressure", "memory"] as const) {
  for (const flag of ["--malformed", "--wrong-kind", "--exit", "--oversize", "--hang"]) test(`${kind} refuses ${flag} in the one helper`, async () => {
    const { root, worker } = fixture(flag, 2_000);
    await worker.run("dry-run");
    await expect(kind === "temp" ? worker.temp() : kind === "memory" ? worker.memory() : worker.diskPressure()).rejects.toThrow();
    if (flag === "--hang") expect(() => process.kill(Number(fs.readFileSync(path.join(root, "busy-pid"), "utf8")), 0)).toThrow();
    expect(fs.readFileSync(path.join(root, "tree/nested/file"), "utf8")).toBe("original");
    expect((await worker.run("dry-run")).errors).toEqual([]);
  }, 20_000);
}

test("stop cancels queued temp and disk jobs without starting a replacement helper", async () => {
  const { root, worker } = fixture("--hang", 2_000);
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-state-")); roots.push(state);
  const priorState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  try {
    await worker.run("dry-run");
    const ready = held(root);
    const active = worker.run("on");
    const activeResult = Promise.allSettled([active]);
    await ready;
    const temp = worker.temp();
    const disk = worker.diskPressure();
    const results = Promise.allSettled([temp, disk]);
    await worker.close();
    expect((await activeResult)[0].status).toBe("rejected");
    expect((await results).every(result => result.status === "rejected")).toBe(true);
    expect(fs.existsSync(path.join(root, "requests"))).toBe(false);
    expect(served(root).size).toBe(1);
  } finally { if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState; }
}, 20_000);

test("production readers never scan processes or probe volumes on the calling loop", async () => {
  healthyProductionWorker();
  const { runTempSweep } = await import("../tempSweep");
  const { readDiskPressure } = await import("../state/diskPressure");
  const read = fs.readdirSync;
  let processScans = 0;
  const scan = spyOn(fs, "readdirSync").mockImplementation(((directory: fs.PathLike, ...args: unknown[]) => {
    if (String(directory) === "/proc") { processScans++; throw new Error("process scan on caller"); }
    return Reflect.apply(read, fs, [directory, ...args]);
  }) as typeof read);
  const probe = spyOn(fs, "statfsSync").mockImplementation(() => { throw new Error("volume probe on caller"); });
  try {
    expect(await runTempSweep({ NODE_ENV: "test", LLV_TEMP_SWEEP: "off" })).toBeNull();
    const pressure = await readDiskPressure();
    expect(pressure.volumes.length).toBeGreaterThan(0);
    expect((await readDiskPressure()).at).toBe(pressure.at);
    const { readMemoryReadingOffThread } = await import("./worktreeSweepWorker");
    const memory = await readMemoryReadingOffThread();
    expect(memory!.ram.totalBytes).toBeGreaterThan(0);
    expect(memory).toHaveProperty("tmp");
    expect(probe).not.toHaveBeenCalled();
    expect(processScans).toBe(0);
  } finally { scan.mockRestore(); probe.mockRestore(); }
}, 30_000);


test("the worker accepts coalesced phase frames before its bounded report", async () => {
  const { worker } = fixture("--phases");
  const { viewerLoopMonitor } = await import("@/lib/viewerLoopMonitor");
  const { spyOn } = await import("bun:test");
  const operations = spyOn(viewerLoopMonitor, "run");
  try {
    expect((await worker.run("dry-run")).errors).toEqual([]);
    const names = operations.mock.calls.map(call => call[0]);
    expect(names).toContain("worktrees.discovery");
    expect(names).toContain("worktrees.candidate");
    expect(names).toContain("worktrees.accounting");
  } finally { operations.mockRestore(); }
});
test("attempt retirement coalesces through the owned worker", async () => {
  const { root, worker } = fixture();
  const request = worker.attemptTemp();
  expect(worker.attemptTemp()).toBe(request);
  expect(await request).toMatchObject({ checked: 0, removed: 0, removedBytes: 0 });
  expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("attempt-temp\n");
});

test("temporary data maintenance coalesces and carries its deadline through the owned worker", async () => {
  const { root, worker } = fixture(); const before = Date.now(), request = worker.maintenance();
  expect(worker.maintenance()).toBe(request); expect(await request).toMatchObject({ checked: 0, removed: 0 });
  const deadlineAt = Number(fs.readFileSync(path.join(root, "maintenance-deadline"), "utf8"));
  expect(deadlineAt).toBeGreaterThan(before);
  expect(deadlineAt).toBeLessThanOrEqual(Date.now() + 10_000);
  expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("maintenance\n");
});

for (const flag of ["--malformed", "--wrong-kind", "--exit", "--oversize", "--hang"]) test(`attempt retirement refuses ${flag} and reaps its helper`, async () => {
  const { worker } = fixture(flag, 2000);
  await worker.run("dry-run");
  await expect(worker.attemptTemp()).rejects.toThrow();
  expect((await worker.run("dry-run"))!.errors).toEqual([]);
}, 20000);

test("a queued attempt tick runs after the held pass in the same helper", async () => {
  const { root, worker } = fixture("--hold-worktree", 10_000);
  await worker.run("dry-run");
  const ready = held(root);
  const worktree = worker.run("on");
  await ready;
  let tick: Promise<unknown>;
  try {
    tick = worker.attemptTemp();
    await Bun.sleep(50);
    expect(fs.existsSync(path.join(root, "requests"))).toBeFalse();
  } finally { fs.writeFileSync(path.join(root, "release-worktree"), "release"); }
  await worktree;
  expect(await tick!).toMatchObject({ checked: 0, removed: 0 });
  expect(served(root).size).toBe(1);
}, 20_000);

test("a tick queued behind a walk far longer than its own window still runs", async () => {
  const { root } = fixture();
  let ahead = 0;
  const clock = { now: () => sweepMonotonicNow() + ahead, setTimeout, clearTimeout };
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: path.join(import.meta.dir, "worktreeSweep.fixture.ts"), args: ["--hold-worktree"] },
    10_000, clock);
  workers.push(worker);
  const walk = worker.run("on");
  const attempt = worker.attemptTemp();
  try {
    await held(root);
    // Half an hour passes while the walk ahead of the tick holds the helper.
    ahead = 30 * 60_000;
  } finally { fs.writeFileSync(path.join(root, "release-worktree"), "release"); }
  await walk;
  expect(await attempt).toMatchObject({ checked: 0, removed: 0 });
  expect(worker.lastDeferral).toBeNull();
  expect(worker.lastWalkMs).toBeLessThan(60_000);
  expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("attempt-temp\n");
}, 20_000);

test("a stale disk reading answers at once while an attempt tick is held", async () => {
  const { root, worker } = fixture("--hold-attempt");
  const observed = await worker.diskPressure();
  const tick = worker.attemptTemp();
  try {
    await held(root, "attempt-busy");
    const base = Date.parse(observed.at);
    const clock = spyOn(Date, "now");
    try {
      clock.mockImplementation(() => base + 95_000);
      expect((await worker.diskPressure()).at).toBe(observed.at);
    } finally { clock.mockRestore(); }
    expect(fs.readFileSync(path.join(root, "requests"), "utf8")).toBe("disk-pressure\nattempt-temp\n");
  } finally { fs.writeFileSync(path.join(root, "release-attempt"), "release"); }
  expect(await tick).toMatchObject({ checked: 0, removed: 0 });
  expect(served(root).size).toBe(1);
}, 20_000);

test.skipIf(process.platform !== "linux")("a helper whose tree passes the memory cap is ended and the next request gets a fresh one", async () => {
  const { root } = fixture("--grow", 20_000);
  const capped = new WorktreeSweepWorker({ executable: process.execPath, entry: path.join(import.meta.dir, "worktreeSweep.fixture.ts"), args: ["--grow"] },
    20_000, workerClock, { memoryCapBytes: 250 * 1024 ** 2, memoryIntervalMs: 25 });
  workers.push(capped);
  const failure = await capped.attemptTemp().catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(SweepMemoryCapExceeded);
  expect((failure as SweepMemoryCapExceeded).rssBytes).toBeGreaterThan(250 * 1024 ** 2);
  const pid = Number(fs.readFileSync(path.join(root, "grown"), "utf8"));
  expect(() => process.kill(pid, 0)).toThrow();
  expect(capped.lastPeakRssBytes).toBeGreaterThan(250 * 1024 ** 2);
  expect((await capped.run("dry-run")).errors).toEqual([]);
}, 30_000);

test.skipIf(process.platform !== "linux")("a helper the kernel killed ends as a memory cap, and the next request gets a fresh one", async () => {
  const { worker } = fixture("--kernel-kill", 20_000);
  expect(await worker.attemptTemp().catch((error: unknown) => error)).toBeInstanceOf(SweepMemoryCapExceeded);
  expect((await worker.run("dry-run")).errors).toEqual([]);
}, 30_000);

const placedHelper = process.platform === "linux" && (() => {
  const probe = backgroundCommand("/bin/sh", ["-c", "cat /proc/self/cgroup"], { placement: "host" });
  const run = spawnSync(probe.command, probe.args, { encoding: "utf8", timeout: 20_000 });
  return run.status === 0 && run.stdout.includes(MAINTENANCE_UNIT_PREFIX);
})();

test.skipIf(!placedHelper)("the kernel ends a placed helper's burst that no memory sample sees", async () => {
  const { root } = fixture("--burst", 20_000);
  let samples = 0;
  // The sampler never reports: only the scope's limit can end the burst.
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: path.join(import.meta.dir, "worktreeSweep.fixture.ts"), args: ["--burst"] },
    20_000, workerClock, { placement: "host", memoryCapBytes: 200 * 1024 ** 2, memoryIntervalMs: 60_000, memorySample: async () => { samples++; return null; } });
  workers.push(worker);
  expect(await worker.attemptTemp().catch((error: unknown) => error)).toBeInstanceOf(SweepMemoryCapExceeded);
  expect(samples).toBe(0);
  expect(fs.readFileSync(path.join(root, "served-pids"), "utf8")).toContain("\n");
  expect((await worker.run("dry-run")).errors).toEqual([]);
}, 40_000);

/** The production helper over isolated state, with the machine it reads under
 * the test's control: healthy memory until `pressured` appears in `root`. */
function controlledWorker(extra: (root: string) => string, timeoutMs = 60_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-controlled-")); roots.push(root);
  const state = path.join(root, "state"); fs.mkdirSync(state);
  const preload = path.join(root, "controlled.ts");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import path from "node:path";
    import { spyOn } from "bun:test";
    const root = ${JSON.stringify(root)};
    fs.appendFileSync(path.join(root, "starts"), process.pid + "\\n");
    const read = fs.readFileSync.bind(fs);
    spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (file === "/proc/meminfo") return "MemTotal: 32768000 kB\\nMemAvailable: " + (fs.existsSync(path.join(root, "pressured")) ? "1024000" : "16384000") + " kB\\n";
      if (file === "/proc/pressure/memory") return "some avg10=0.00\\nfull avg10=0.00\\n";
      return read(file, ...args);
    });
    ${extra(root)}
  `);
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: "--preload",
    args: [preload, path.join(import.meta.dir, "../worktreeSweep.worker.ts")] }, timeoutMs);
  workers.push(worker);
  return { root, state, worker };
}

async function inState<T>(state: string, scenario: () => Promise<T>): Promise<T> {
  const prior = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  try { return await scenario(); }
  finally {
    for (const worker of workers.splice(0)) await worker.close();
    resetPassLedgerForTests();
    if (prior === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = prior;
  }
}

test.skipIf(process.platform !== "linux")("a volume that turns critical during a held walk reaches the cleaner before the walk ends", async () => {
  const attempt = JSON.stringify(path.join(import.meta.dir, "../runtime/attemptTempProduction.ts"));
  const { root, state, worker } = controlledWorker(root => `
    spyOn(fs, "statfsSync").mockImplementation(() => {
      let free = 5_000_000;
      try { free = Number(read(path.join(root, "free"), "utf8")); } catch {}
      return { type: 0, bsize: 4096, blocks: 10_000_000, bfree: free, bavail: free, files: 1, ffree: 1 };
    });
    const now = Date.now.bind(Date);
    spyOn(Date, "now").mockImplementation(() => now() + (fs.existsSync(path.join(root, "later")) ? 31_000 : 0));
    const production = await import(${attempt});
    spyOn(production, "runAttemptTempSweep").mockImplementation(async () => {
      fs.writeFileSync(path.join(root, "held"), "held");
      while (!fs.existsSync(path.join(root, "release"))) await Bun.sleep(20);
      return null;
    });`);
  await inState(state, async () => {
    expect((await worker.diskPressure()).volumes.map(row => row.level)).not.toContain("critical");
    let walked = false;
    const walk = worker.attemptTemp().finally(() => { walked = true; });
    try {
      await waitForFile(path.join(root, "held"));
      fs.writeFileSync(path.join(root, "free"), "1000");
      fs.writeFileSync(path.join(root, "later"), "later");
      const deadline = Date.now() + 30_000;
      let pressure = await worker.diskPressure();
      while (!pressure.volumes.some(row => row.level === "critical") && Date.now() < deadline) {
        await Bun.sleep(100);
        pressure = await worker.diskPressure();
      }
      expect(pressure.volumes.find(row => row.level === "critical")?.freeBytes).toBe(1000 * 4096);
      const slices: string[] = [];
      await reconcileAutomaticDiskCleaner(pressure, { env: { NODE_ENV: "test" }, active: () => true, project: async () => "fixture", card: async () => true,
        measure: reading => reading.volumes.map(row => ({ volume: row.volume!, roles: row.roles, freeBytes: row.freeBytes })),
        releases: async () => ({ kept: [], errors: 0 }),
        sweep: async request => { slices.push(request.class); return { kept: [], errors: 0, next: null, more: false }; } });
      expect(slices[0]).toBe("owners");
      expect(walked).toBeFalse();
    } finally { fs.writeFileSync(path.join(root, "release"), "release"); }
    expect(await walk).toBeNull();
  });
}, 60_000);

/** The production helper over two aged temp trees; `onWalk` runs inside the
 * helper while its walk is in the first candidate. */
function tempTraversal(onWalk: string, extra = "") {
  const sweep = JSON.stringify(path.join(import.meta.dir, "../tempSweep.ts"));
  const controlled = controlledWorker(root => `
    const temp = path.join(root, "temp");
    const module = await import(${sweep});
    const real = module.runTempSweepInHelper;
    // Three days on, the fresh trees are past the age the sweep leaves alone.
    spyOn(module, "runTempSweepInHelper").mockImplementation((env, ports = {}) => real(env,
      { ...ports, now: () => Date.now() + 3 * 86_400_000, roots: [{ path: temp, via: "" }],
        scan: { ownNamespace: null, processes: [] }, containerMounts: async () => [] }));
    ${extra}
    const list = fs.readdirSync.bind(fs);
    spyOn(fs, "readdirSync").mockImplementation((directory, ...args) => {
      if (String(directory).startsWith(temp + "/llv-") && !fs.existsSync(path.join(root, "entered"))) {
        fs.writeFileSync(path.join(root, "entered"), "entered"); ${onWalk}; Bun.sleepSync(300);
      }
      return list(directory, ...args);
    });`);
  const names = ["llv-pause-a", "llv-pause-b"].map(name => path.join(controlled.root, "temp", name));
  for (const directory of names) { fs.mkdirSync(path.join(directory, "nested"), { recursive: true }); fs.writeFileSync(path.join(directory, "nested/file"), "kept"); }
  return { ...controlled, names };
}

test.skipIf(process.platform !== "linux")("a helper grown past its yield mark pauses its temp traversal, and a fresh helper goes on from there", async () => {
  const { root, state, worker, names } = tempTraversal(`globalThis.__grown = true`,
    `const rss = process.memoryUsage.rss.bind(process.memoryUsage);
    spyOn(process.memoryUsage, "rss").mockImplementation(() => globalThis.__grown ? ${SWEEP_YIELD_RSS_BYTES} : rss());`);
  await inState(state, async () => {
    const deferred = await worker.temp(sweepPreviewEnv).catch((error: unknown) => error);
    expect(deferred).toBeInstanceOf(SweepWalkDeferred);
    expect((deferred as SweepWalkDeferred).reason).toBe("memory");
    expect(fs.existsSync(path.join(root, "entered"))).toBeTrue();
    expect(names.every(name => fs.existsSync(name))).toBeTrue();
    const report = await worker.temp(sweepPreviewEnv);
    expect(report?.paused).toBeUndefined();
    expect(report?.removed.map(row => row.path).sort()).toEqual(names);
    // The grown helper left after its reply; another process finished the pass.
    expect(fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(2);
  });
}, 60_000);

test.skipIf(process.platform !== "linux")("memory pressure that starts during a temp traversal pauses it in the same request", async () => {
  const { root, state, worker, names } = tempTraversal(`fs.writeFileSync(path.join(root, "pressured"), "pressured")`);
  await inState(state, async () => {
    const deferred = await worker.temp(sweepPreviewEnv).catch((error: unknown) => error);
    expect(deferred).toBeInstanceOf(SweepWalkDeferred);
    expect((deferred as SweepWalkDeferred).reason).toBe("memory");
    expect(fs.existsSync(path.join(root, "pressured"))).toBeTrue();
    const report = JSON.parse(fs.readFileSync(path.join(state, "temp-sweep-report.json"), "utf8"));
    expect(report).toMatchObject({ paused: true, removed: [], errors: [] });
    for (const directory of names) expect(fs.readFileSync(path.join(directory, "nested/file"), "utf8")).toBe("kept");
  });
}, 60_000);

test.skipIf(process.platform !== "linux")("a second Viewer starts no second helper process while the slot is held", async () => {
  const first = controlledWorker(() => ""), second = controlledWorker(() => "", 12_000);
  await inState(first.state, async () => {
    expect(await first.worker.attemptTemp()).toMatchObject({ checked: 0 });
    expect(await second.worker.attemptTemp()).toBeNull();
    expect(second.worker.lastDeferral).toBe("busy");
    expect(fs.existsSync(path.join(second.root, "starts"))).toBeFalse();
    // The holder answers its next request, leaves for the waiting claimant, and the slot moves.
    expect(await first.worker.attemptTemp()).toMatchObject({ checked: 0 });
    expect(await second.worker.attemptTemp()).toMatchObject({ checked: 0 });
    expect(fs.readFileSync(path.join(second.root, "starts"), "utf8").trim().split("\n")).toHaveLength(1);
  });
}, 60_000);

for (const starting of [false, true]) test.skipIf(process.platform !== "linux")(
  `a successor starts no helper while its predecessor's orphan is ${starting ? "still starting" : "still alive after a walk"}`, async () => {
  const attempt = JSON.stringify(path.join(import.meta.dir, "../runtime/attemptTempProduction.ts"));
  const recordWalk = `
    const production = await import(${attempt});
    spyOn(production, "runAttemptTempSweep").mockImplementation(async () => {
      fs.appendFileSync(path.join(root, "walks"), process.pid + "\\n");
      return null;
    });`;
  const first = controlledWorker(() => `
    fs.writeFileSync(path.join(root, "helper"), JSON.stringify({ pid: process.pid, guardian: process.ppid }));
    if (${starting}) while (!fs.existsSync(path.join(root, "continue-start"))) await Bun.sleep(20);
    ${recordWalk}
  `);
  const second = controlledWorker(() => recordWalk);
  const launch = (fixture: typeof first, hold: boolean) => {
    const entry = path.join(import.meta.dir, "worktreeSweepWorker.ts");
    const args = [path.join(fixture.root, "controlled.ts"), path.join(import.meta.dir, "../worktreeSweep.worker.ts")];
    return Bun.spawn([process.execPath, "-e", `
      import fs from "node:fs";
      import { WorktreeSweepWorker } from ${JSON.stringify(entry)};
      const owner = new WorktreeSweepWorker({ executable: process.execPath, entry: "--preload", args: ${JSON.stringify(args)} }, 6_000);
      try {
        await owner.attemptTemp();
        fs.writeFileSync(${JSON.stringify(path.join(fixture.root, "owner-ready"))}, "ready");
        if (${hold}) await new Promise(() => setInterval(() => {}, 1000));
      } finally { await owner.close(); }
    `], { env: { ...process.env, LLV_STATE_DIR: first.state }, stdout: "ignore", stderr: "inherit" });
  };
  const predecessor = launch(first, true);
  const procState = (pid: number) => {
    try { return fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)?.[0]; }
    catch { return undefined; }
  };
  // Job-control signals reach the reported guardian and helper only while each is the recorded process.
  let guardian: ProcessIdentity | undefined, suspendedHelper: ProcessIdentity | undefined;
  try {
    await waitForFile(path.join(first.root, starting ? "helper" : "owner-ready"));
    const held = JSON.parse(fs.readFileSync(path.join(first.root, "helper"), "utf8"));
    expect(procState(held.pid)).toBeDefined();
    const walkPids = (root: string) => {
      const file = path.join(root, "walks");
      return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").map(Number) : [];
    };
    expect(walkPids(first.root)).toEqual(starting ? [] : [held.pid]);
    guardian = captureProcessIdentity(held.guardian as number);
    expect(signalFixtureIdentity(guardian, "SIGSTOP")).toBe(true);
    suspendedHelper = captureProcessIdentity(held.pid as number);
    expect(signalFixtureIdentity(suspendedHelper, "SIGSTOP")).toBe(true);
    predecessor.kill("SIGKILL");
    await predecessor.exited;
    const successor = launch(second, false);
    expect(await successor.exited).toBe(0);
    expect(procState(held.pid)).toMatch(/^[RSDT]$/);
    expect(fs.existsSync(path.join(second.root, "starts"))).toBeFalse();
    expect(walkPids(second.root)).toEqual([]);
    fs.writeFileSync(path.join(first.root, "continue-start"), "continue");
    signalFixtureIdentity(suspendedHelper, "SIGCONT");
    suspendedHelper = undefined;
    signalFixtureIdentity(guardian, "SIGCONT");
    guardian = undefined;
    const until = Date.now() + 6_000;
    while (procState(held.pid) && procState(held.pid) !== "Z" && Date.now() < until) await Bun.sleep(20);
    expect([undefined, "Z"]).toContain(procState(held.pid));
    expect(await launch(second, false).exited).toBe(0);
    const starts = fs.readFileSync(path.join(second.root, "starts"), "utf8").trim().split("\n").map(Number);
    expect(starts).toHaveLength(1);
    expect(walkPids(second.root)).toEqual(starts);
  } finally {
    fs.writeFileSync(path.join(first.root, "continue-start"), "continue");
    if (suspendedHelper !== undefined) signalFixtureIdentity(suspendedHelper, "SIGCONT");
    if (guardian !== undefined) signalFixtureIdentity(guardian, "SIGCONT");
    if (predecessor.exitCode === null && predecessor.signalCode === null) predecessor.kill();
    await predecessor.exited;
  }
}, 45_000);

test("a request past its time cap is ended as a time cap", async () => {
  const { worker } = fixture("--hang", 1_000);
  await worker.run("dry-run");
  expect(await worker.run("on").catch((error: unknown) => error)).toBeInstanceOf(SweepTimeCapExceeded);
}, 20_000);

test.skipIf(process.platform !== "linux")("one install runs one sweep worker: a second claimant waits, and the holder yields to it", async () => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-one-")); roots.push(state);
  const priorState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  try {
    // The claimant's window leaves it a short wait on the lease.
    const first = healthyProductionWorker(), second = healthyProductionWorker(12_000);
    expect(await first.attemptTemp()).toMatchObject({ checked: 0 });
    // The second helper waits its window out and defers: the first still holds the install.
    expect(await second.attemptTemp()).toBeNull();
    expect(second.lastDeferral).toBe("busy");
    // The holder answers its next request, then leaves for the waiting claimant.
    expect(await first.attemptTemp()).toMatchObject({ checked: 0 });
    expect(await second.attemptTemp()).toMatchObject({ checked: 0 });
    expect(second.lastDeferral).toBeNull();
  } finally {
    for (const worker of workers.splice(0)) await worker.close();
    if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
  }
}, 60_000);

const MINUTE = 60_000, HOUR = 60 * MINUTE;
/** A fresh state directory and in-memory ledger for one back-off scenario. */
async function backoffState(scenario: (state: string) => Promise<void>) {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-backoff-")); roots.push(state);
  const priorState = process.env.LLV_STATE_DIR; process.env.LLV_STATE_DIR = state;
  try { await scenario(state); }
  finally {
    resetPassLedgerForTests();
    if (priorState === undefined) delete process.env.LLV_STATE_DIR; else process.env.LLV_STATE_DIR = priorState;
  }
}

test("a scheduled sweep that removed nothing and failed waits minutes, longer each time, and a removal resets it", () => backoffState(async state => {
  let at = Date.UTC(2026, 10, 30, 14), runs = 0;
  let tick: { removed: number; errors: number } = { removed: 0, errors: 7 };
  const sweep = () => scheduledSweep("attempt-temp", async () => { runs++; return tick; }, {
    tally: report => report, waiting: () => ({ removed: -1, errors: 0 }), now: () => at, ownsRelease: () => true });
  await sweep();
  for (const offset of [60_000, 5 * MINUTE - 1]) { at = Date.UTC(2026, 10, 30, 14) + offset; expect((await sweep()).removed).toBe(-1); }
  expect(runs).toBe(1);
  at = Date.UTC(2026, 10, 30, 14, 5);
  await sweep();
  expect(runs).toBe(2);
  expect(passState("attempt-temp")).toMatchObject({ failures: 2, notBefore: at + 10 * MINUTE, last: { removed: 0, errors: 7 } });
  // A restarted Viewer reads the same wait from the state directory.
  const child = Bun.spawn([process.execPath, "-e", `
    import { scheduledSweep } from ${JSON.stringify(path.join(import.meta.dir, "worktreeSweepWorker.ts"))};
    let ran = false;
    await scheduledSweep("attempt-temp", async () => { ran = true; return null; }, { tally: () => null, waiting: () => null, now: () => ${at + 10 * MINUTE - 1} });
    console.log(ran);
  `], { env: { ...process.env, LLV_STATE_DIR: state }, stdout: "pipe", stderr: "pipe" });
  expect((await new Response(child.stdout).text()).trim()).toBe("false");
  at += 10 * MINUTE; tick = { removed: 2, errors: 1 };
  await sweep();
  expect(passState("attempt-temp")).toMatchObject({ failures: 0, notBefore: null, last: { removed: 2, errors: 1 } });
}));

test("caps and crashes back off, deferrals and a lost release do not", () => backoffState(async () => {
  const at = Date.UTC(2026, 10, 30, 14);
  const run = (error: unknown, ownsRelease = true, kind: "temp" | "worktrees" | "temporary-data" = "temp") => scheduledSweep(kind,
    () => Promise.reject(error), { tally: () => null, waiting: () => null, now: () => at, ownsRelease: () => ownsRelease }).catch(() => null);
  await run(new SweepWalkDeferred("memory"));
  expect(passState("temp")).toMatchObject({ last: null, notBefore: null, waiting: { reason: "memory" } });
  await run(new Error("worktree sweep worker exited with 143"), false);
  await run(new Error("temp sweep is already running"));
  await run(new Error("worktree sweep worker stopped"));
  expect(passState("temp").last).toBeNull();
  await run(new SweepMemoryCapExceeded("temp sweep", 900 * 1024 ** 2, 768 * 1024 ** 2));
  expect(passState("temp")).toMatchObject({ failures: 1, notBefore: at + 10 * MINUTE, last: { outcome: "memory-cap" } });
  await run(new SweepTimeCapExceeded("worktree sweep exceeded 1 ms"), true, "worktrees");
  expect(passState("worktrees").last).toMatchObject({ outcome: "time-cap", removed: 0, errors: 1 });
  await run(new Error("boom"), true, "temporary-data");
  expect(passState("temporary-data").last).toMatchObject({ outcome: "failed" });
}));

test("an error thrown by another bundled copy of the sweep errors is classified the same", () => backoffState(async () => {
  // The production server bundles sweepWalkAdmission once per Next layer and
  // keeps one worker on globalThis, so the class that threw is often not the
  // class a catch compares against. A query specifier loads a second copy.
  const specifier: string = "./sweepWalkAdmission.ts?bundled-copy";
  const copy = await import(specifier) as typeof import("./sweepWalkAdmission");
  expect(copy.SweepWalkDeferred).not.toBe(SweepWalkDeferred);
  expect(new copy.SweepWalkDeferred("memory")).toBeInstanceOf(SweepWalkDeferred);
  expect(new SweepWalkDeferred("memory")).toBeInstanceOf(copy.SweepWalkDeferred);
  expect(new copy.SweepMemoryCapExceeded("temp sweep", 1, 1)).toBeInstanceOf(SweepMemoryCapExceeded);
  expect(new copy.SweepTimeCapExceeded("late")).toBeInstanceOf(SweepTimeCapExceeded);
  expect(new copy.SweepWalkDeferred("memory")).not.toBeInstanceOf(SweepMemoryCapExceeded);
  expect(new Error("cleanup walk deferred (memory)")).not.toBeInstanceOf(SweepWalkDeferred);
  const at = Date.UTC(2026, 11, 16, 16);
  const run = (error: unknown, kind: "temp" | "worktrees", now = at) => scheduledSweep(kind,
    () => Promise.reject(error), { tally: () => null, waiting: () => null, now: () => now, ownsRelease: () => true }).catch(() => null);
  // A memory deferral from the other copy is a deferral, not a failed pass.
  await run(new copy.SweepWalkDeferred("memory"), "worktrees");
  expect(passState("worktrees")).toMatchObject({ last: null, failures: 0, notBefore: null, waiting: { reason: "memory" } });
  // An RSS cap from the other copy is a memory cap, and repeated caps wait one interval, never a day.
  await run(new copy.SweepMemoryCapExceeded("temp sweep", 833 * 1024 ** 2, 768 * 1024 ** 2), "temp");
  expect(passState("temp")).toMatchObject({ failures: 1, notBefore: at + 10 * MINUTE, last: { outcome: "memory-cap" } });
  for (let failure = 2; failure <= 5; failure++) {
    const now = at + (failure - 1) * 10 * MINUTE;
    await run(new copy.SweepMemoryCapExceeded("temp sweep", 833 * 1024 ** 2, 768 * 1024 ** 2), "temp", now);
    expect(passState("temp")).toMatchObject({ failures: failure, notBefore: now + 10 * MINUTE });
  }
}));

test("a long-running Viewer's deadline reaches a young helper as the same window", async () => {
  const { root, env } = productionFixture();
  const preload = path.join(root, "window-preload.ts"), seen = path.join(root, "window");
  fs.writeFileSync(preload, `
    import fs from "node:fs";
    import { spyOn } from "bun:test";
    const deadline = await import(${JSON.stringify(path.join(import.meta.dir, "../runtime/attemptTempDeadline.ts"))});
    const production = await import(${JSON.stringify(path.join(import.meta.dir, "../runtime/attemptTempProduction.ts"))});
    spyOn(production, "runAttemptTempSweep").mockImplementation(async () => {
      fs.writeFileSync(${JSON.stringify(seen)}, String(deadline.attemptTempRemaining()));
      return { checked: 0, removed: 0 };
    });
  `);
  const healthy = path.join(root, "preload.ts");
  const saved = { ...process.env };
  Object.assign(process.env, env);
  // The parent has run for hours: its monotonic clock reads far past the helper's.
  const aged = { now: () => sweepMonotonicNow() + 10 * HOUR, setTimeout, clearTimeout };
  const worker = new WorktreeSweepWorker({ executable: process.execPath, entry: "--preload",
    args: [healthy, "--preload", preload, path.join(import.meta.dir, "../worktreeSweep.worker.ts")] }, 20_000, aged);
  workers.push(worker);
  try {
    expect(await worker.attemptTemp()).toMatchObject({ checked: 0 });
    const window = Number(fs.readFileSync(seen, "utf8"));
    expect(window).toBeGreaterThan(0);
    expect(window).toBeLessThanOrEqual(19_000);
  } finally {
    await worker.close();
    for (const key of Object.keys(env)) if (saved[key] === undefined) delete process.env[key]; else process.env[key] = saved[key];
  }
}, 30_000);

test("a worktree pass tallies across its slices and attempt ticks count every removal path", () => {
  const slice = (removed: number, errors: number, complete: boolean, visited = 1) => ({ removed: Array(removed).fill({}), trimmed: [],
    errors: Array(errors).fill("e"), progress: { complete, visited } }) as unknown as Parameters<typeof worktreePassTally>[0];
  expect(worktreePassTally({ ...slice(5, 0, true), mode: "dry-run" })).toEqual({ removed: 0, errors: 0 });
  const resumed = slice(1, 0, true);
  resumed.progress!.pass = { startedAt: new Date().toISOString(), slices: 3, visited: 12, discoveryMs: 0,
    freedBytes: 1024, removedCount: 3, errorCount: 1 };
  expect(worktreePassTally(resumed)).toEqual({ removed: 3, errors: 1 });
  expect(worktreePassTally(slice(0, 2, false))).toBeNull();
  expect(worktreePassTally(slice(1, 1, true))).toEqual({ removed: 1, errors: 3 });
  // A slice that visited nothing ends the continuation, so its tally is final.
  expect(worktreePassTally(slice(0, 1, false, 0))).toEqual({ removed: 0, errors: 1 });
  expect(attemptTempTally(null)).toBeNull();
  expect(attemptTempTally({ removed: 1, errors: 2, copies: { removed: 3, errors: 4 },
    unregistered: { removed: 5, finishedInterrupted: 1 } } as never)).toEqual({ removed: 10, errors: 6 });
});

test("a full pass releases its helper heap before idle and queued work gets a new lease", async () => {
  const { root, worker } = fixture("--complete-pass");
  const first = worker.run("dry-run");
  const queued = worker.temp({ NODE_ENV: "test", LLV_TEMP_SWEEP: "off" });
  expect((await first).progress?.complete).toBeTrue();
  const retired = Number(fs.readFileSync(path.join(root, "pass-pids"), "utf8").trim());
  expect(() => process.kill(retired, 0)).toThrow();
  expect(await queued).toBeNull();
  const second = await worker.run("dry-run");
  expect(counters(second).allocationHits).toBe(0);
  const pids = fs.readFileSync(path.join(root, "pass-pids"), "utf8").trim().split("\n").map(Number);
  expect(pids).toHaveLength(2);
  expect(pids[0]).not.toBe(pids[1]);
  for (const pid of pids) expect(() => process.kill(pid, 0)).toThrow();
}, 20_000);
