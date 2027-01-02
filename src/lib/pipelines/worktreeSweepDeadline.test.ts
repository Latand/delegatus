import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, spyOn, test } from "bun:test";
import { WorktreeSweepWorker } from "./worktreeSweepWorker";
import { closeAgentRegistryForTests } from "../agent/registry";
import { AttemptTempStore } from "../runtime/attemptTempRetention";
import { finishedLane } from "../runtime/attemptTempRetention.testSupport";
import { attemptTempJournalPath, readAttemptTempTrash } from "../tempSweep";
import { pipelineIdentity, savePipelines } from "./store";

// Publish IPC values after their complete write. Directory watchers can see a
// newly created empty file before writeFileSync fills it in another process.
function publish(file: string, value: string) {
  const pending = file + ".pending";
  fs.writeFileSync(pending, value);
  fs.renameSync(pending, file);
}
const ipcPublisher = `function publish(file, value) {
  const pending = file + ".pending";
  fs.writeFileSync(pending, value);
  fs.renameSync(pending, file);
}`;

// Watches are IPC barriers. Elapsed real time only limits a broken test.
function barrier(file: string) {
  if (fs.existsSync(file)) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const watcher = fs.watch(path.dirname(file), () => {
      if (fs.existsSync(file)) { clearTimeout(timer); watcher.close(); resolve(); }
    });
    const timer = setTimeout(() => { watcher.close(); reject(new Error(`missing barrier ${path.basename(file)}`)); }, 60_000);
    if (fs.existsSync(file)) { clearTimeout(timer); watcher.close(); resolve(); }
  });
}

// The real reference child is the Linux Docker-mount observation.
// The queued tick starts at 3000, when the request before it was answered, and
// its helper stops working at 8000, a second before the parent gives up. A
// container client stops a second earlier, and the container's own bound a
// quarter of a second before that. A kill in the last second and a half before
// the client's stop counts as that bound.
const TICK_END = 8000, CLIENT_STOP = 7000, CONTAINER_STOP = 6750, LATE = 6500;
const LATE_RELEASE = TICK_END + 500;
const cases = [
  ...[3500, LATE_RELEASE].flatMap(releaseAt => [1, 2, 3].map(round => ({ mode: "reference", releaseAt, round }))),
  ...["native", "namespace-delayed", "namespace-subsecond", "namespace-remove-delayed", "namespace-remove-subsecond", "namespace-expired", "namespace-failure", "namespace-failure-killed", "namespace-failure-killed-boundary", "namespace-failure-signal", "namespace-failure-late", "namespace-image-expired", "namespace-client-timeout", "expired-capture"].map(mode => ({ mode, releaseAt: 3500, round: 1 })),
];
for (const { mode, releaseAt, round } of cases) test.skipIf(process.platform !== "linux")(`queued attempt tick ${mode} at ${releaseAt} preserves its deadline and helper, round ${round}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "sweep-deadline-"));
  const savedEnv = { ...process.env };
  let worker: WorktreeSweepWorker | undefined;
  const state = path.join(root, "state"), scratch = path.join(state, "scratch"), directory = path.join(scratch, "llv-stage-due000");
  const clockFile = path.join(root, "clock");
  let now = 0;
  const timers = new Set<{ at: number; callback: () => void }>();
  const clock = {
    now: () => now,
    setTimeout: (callback: () => void, ms: number) => {
      const timer = { at: now + ms, callback }; timers.add(timer);
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle: ReturnType<typeof setTimeout>) => { timers.delete(handle as unknown as { at: number; callback: () => void }); },
  };
  const advance = (ms: number) => {
    now = ms; publish(clockFile, String(ms)); publish(path.join(root, "uptime"), `${ms / 1000} 0`);
    for (const timer of timers) if (timer.at <= now) { timers.delete(timer); timer.callback(); }
  };
  // Instrument calendar-based parents and their request timers too, so this
  // fixture reproduces the failure before the constructor clock port existed.
  const epoch = Date.UTC(2035, 0, 15), nativeTimer = globalThis.setTimeout, nativeClear = globalThis.clearTimeout;
  const date = spyOn(Date, "now").mockImplementation(() => epoch + now);
  const timerSpy = spyOn(globalThis, "setTimeout").mockImplementation(((callback: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) =>
    ms === 6000 || ms === 3000 ? clock.setTimeout(() => callback(...args), ms) : nativeTimer(callback, ms, ...args)) as typeof setTimeout);
  const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(handle => {
    const timer = handle as unknown as { at: number; callback: () => void };
    if (timers.has(timer)) timers.delete(timer); else Reflect.apply(nativeClear, globalThis, [handle]);
  });
  try {
    for (const name of ["home", "config", "state", "tmp", "repo/.git"]) fs.mkdirSync(path.join(root, name), { recursive: true });
    // A directory the helper below cannot list takes the tree to the container.
    fs.mkdirSync(path.join(directory, mode.startsWith("namespace") ? "closed" : "open"), { recursive: true }); if (mode === "expired-capture") fs.writeFileSync(path.join(directory, "capture.png"), "capture bytes");
    fs.writeFileSync(path.join(directory, "payload"), "retained"); fs.writeFileSync(path.join(directory, "partial"), "disposable");
    Object.assign(process.env, { HOME: path.join(root, "home"), XDG_CONFIG_HOME: path.join(root, "config"),
      PATH: root + path.delimiter + savedEnv.PATH, LLV_STATE_DIR: state, TMPDIR: path.join(root, "tmp"), LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1", LLV_TEMP_SWEEP: "on", ...(mode.startsWith("namespace") && mode !== "namespace-image-expired" ? { LLV_ATTEMPT_TEMP_CLEANUP_IMAGE: "fixture" } : {}) });
    const repo = path.join(root, "repo"), ended = new Date(epoch - 48 * 3600_000).toISOString(), lane = finishedLane(repo, ended);
    savePipelines([{ ...lane, ...pipelineIdentity("due-root", lane.task, repo), id: "due-root", repoDir: repo,
      runs: [{ stageId: "build", attempts: [{ n: 1, state: "passed", launchId: "due-root", effectiveRole: lane.stages[0]!.effectiveRole,
        conversationId: null, sessionId: null, agentPath: null, paneId: null, flowId: null, startedAt: ended, completedAt: ended,
        input: null, activatedBy: null, output: null, verdict: null, error: null }] }] }]);
    const store = new AttemptTempStore();
    try { store.register({ directory, pipelineId: "due-root", launchId: "due-root", retainUntilClose: false, createdAt: epoch - 72 * 3600_000 }); store.release(directory); }
    finally { store.close(); closeAgentRegistryForTests(); }
    const before = fs.lstatSync(directory);
    advance(0);
    const preload = path.join(root, "preload.ts"), childEntry = path.join(root, "docker");
    fs.writeFileSync(childEntry, `#!${process.execPath}
      import fs from "node:fs";
      import { spawn } from "node:child_process";
      ${ipcPublisher}
      const root = ${JSON.stringify(root)}, mode = ${JSON.stringify(mode)};
      const args = process.argv.slice(2);
      const parked = name => new Promise(resolve => {
        if (fs.existsSync(root + "/release-" + name)) { resolve(); return; }
        const watcher = fs.watch(root, () => {
          if (fs.existsSync(root + "/release-" + name)) { watcher.close(); resolve(); }
        });
        publish(root + "/" + name, String(process.pid));
      });
      if (!mode.startsWith("namespace")) { await parked("reference"); process.exit(0); }
      if (args[0] === "ps") process.exit(0);
      if (args[0] === "image") { await parked("namespace"); process.exit(0); }
      const held = id => root + "/container-" + id;
      if (args[0] === "rm") {
        if (fs.readFileSync(root + "/container-id", "utf8") !== args[2]) process.exit(2);
        fs.writeFileSync(root + "/cleaned", "done");
        process.exit(0);
      }
      if (args[0] === "create") {
        const id = crypto.randomUUID().replaceAll("-", "").repeat(2);
        fs.writeFileSync(held(id), JSON.stringify(args)); console.log(id);
        process.exit(0);
      }
      if (args[0] !== "start") process.exit(2);
      const id = args[args.length - 1], run = JSON.parse(fs.readFileSync(held(id), "utf8"));
      const entry = run.indexOf("--entrypoint"), script = run[entry + 8];
      const removal = script.includes("DELEGATUS_REMOVAL_STARTED");
      // The proofs before the removal answer at once when the removal is the case.
      if (mode.startsWith("namespace-remove") !== removal) {
        console.log("DELEGATUS_BEGIN"); if (script.includes("survey; printf")) console.log("a".repeat(64));
        process.exit(0);
      }
      fs.writeFileSync(root + "/container-id", id);
      await parked("namespace");
      if (mode.startsWith("namespace-failure")) {
        fs.writeSync(1, "DELEGATUS_BEGIN\\n"); fs.writeSync(2, "fixture command failure\\n");
        if (mode === "namespace-failure-signal") process.kill(process.pid, "SIGKILL");
        process.exit(mode.startsWith("namespace-failure-killed") ? 137 : 42); }
      // Execute the production startup guard. Substitute only the kernel clock
      // source; the parent and helper use the same injected monotonic time.
      const wrapper = run[entry + 4].replaceAll("/proc/uptime", root + "/uptime");
      const child = spawn("/bin/sh", ["-c", wrapper, ...run.slice(entry + 5, entry + 7),
        "-c", "exit 0"], { stdio: "inherit" });
      child.on("exit", code => process.exit(code ?? 1));
    `, { mode: 0o700 });
    fs.writeFileSync(path.join(root, "timeout"), `#!${process.execPath}
      import fs from "node:fs";
      ${ipcPublisher}
      const ipcPublisher = ${JSON.stringify(ipcPublisher)};
      const root = ${JSON.stringify(root)};
      const start = Number(fs.readFileSync(root + "/clock", "utf8"));
      const duration = Number(process.argv[4]) * 1000;
      const watcher = fs.watch(root, () => {
        if (Number(fs.readFileSync(root + "/clock", "utf8")) >= start + duration) {
          watcher.close(); process.exit(124);
        }
      });
      publish(root + "/inner", JSON.stringify({ start, duration, pid: process.pid }));
    `, { mode: 0o700 });
    fs.writeFileSync(preload, `
      import fs from "node:fs";
      import { mock, spyOn } from "bun:test";
      import cp from "node:child_process";
      import { promisify } from "node:util";
      ${ipcPublisher}
      const ipcPublisher = ${JSON.stringify(ipcPublisher)};
      const root = ${JSON.stringify(root)};
      fs.appendFileSync(root + "/starts", process.pid + "\\n");
      // Walk admission reads host memory; the operator's current pressure never decides this test.
      const realRead = fs.readFileSync;
      fs.readFileSync = function(file, ...args) {
        if (file === "/proc/meminfo") return "MemTotal: 32768000 kB\\nMemAvailable: 16384000 kB\\n";
        if (file === "/proc/pressure/memory") return "some avg10=0.00\\nfull avg10=0.00\\n";
        return realRead.call(this, file, ...args);
      };
      spyOn(Date, "now").mockImplementation(() => ${epoch} + Number(fs.readFileSync(root + "/clock", "utf8")));
      spyOn(process.hrtime, "bigint").mockImplementation(() => BigInt(fs.readFileSync(root + "/clock", "utf8")) * 1000000n);
      spyOn(performance, "now").mockImplementation(() => Number(fs.readFileSync(root + "/clock", "utf8")));
      // Command timers also follow test time: the IPC barrier owns completion.
      // Keep the production timeout calculation observable before suppressing
      // its wall timer, so scheduling speed cannot decide this test.
      const exec = cp.execFile;
      const controlled = (command, args, options, callback) => {
        fs.appendFileSync(root + "/timeouts", JSON.stringify({ command, timeout: options.timeout }) + "\\n");
        const native = ${JSON.stringify(mode)} === "native" && !fs.existsSync(root + "/native") && command === process.execPath && args[0] === "-e";
        if (native) args = ["-e", \`const fs = require('node:fs'); \${ipcPublisher} fs.unlinkSync(process.argv[1] + '/partial');
          fs.watch(\${JSON.stringify(root)}, () => {});
          publish(\${JSON.stringify(root + "/native")}, String(process.pid));\`, args[2]];
        const child = exec(command, args, { ...options, timeout: 0 }, callback);
        if (native) {
          const cutoff = Number(fs.readFileSync(root + "/clock", "utf8")) + options.timeout;
          const watcher = fs.watch(root, () => {
            if (Number(fs.readFileSync(root + "/clock", "utf8")) >= cutoff) { child.kill(options.killSignal); watcher.close(); }
          });
          child.once("close", () => watcher.close());
        }
        return child;
      };
      const asyncExec = (command, args, options) => new Promise((resolve, reject) =>
        controlled(command, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
      Object.defineProperty(controlled, promisify.custom, { value: asyncExec });
      mock.module("node:child_process", () => ({ ...cp, execFile: controlled }));
      // A started container's client has its own timer, which follows test time as well.
      const timer = globalThis.setTimeout, clear = globalThis.clearTimeout, waiting = new Map();
      globalThis.setTimeout = (callback, ms = 0, ...args) => {
        if (ms < 250) return timer(callback, ms, ...args);
        const handle = { unref: () => handle, ref: () => handle };
        waiting.set(handle, { at: performance.now() + ms, run: () => callback(...args) });
        return handle;
      };
      globalThis.clearTimeout = handle => { if (!waiting.delete(handle)) clear(handle); };
      fs.watch(root, () => {
        for (const [handle, due] of waiting) if (due.at <= performance.now()) { waiting.delete(handle); due.run(); }
      }).unref();
      const parked = (name) => new Promise(resolve => {
        if (fs.existsSync(root + "/release-" + name)) { resolve(); return; }
        const watcher = fs.watch(root, () => {
          if (fs.existsSync(root + "/release-" + name)) { watcher.close(); resolve(); }
        });
        publish(root + "/" + name, "ready");
      });
      const temp = await import(${JSON.stringify(path.join(import.meta.dir, "../tempSweep.ts"))});
      const sweep = temp.runTempSweepInHelper;
      spyOn(temp, "runTempSweepInHelper").mockImplementation(async (...args) => {
        await parked("temp"); return sweep(...args);
      });
      spyOn(temp, "scanProcesses").mockImplementation(() => ({ ownNamespace: null, processes: [] }));
      if (${JSON.stringify(mode)}.startsWith("namespace")) {
        for (const name of ["opendirSync", "readdirSync"]) {
          const real = fs[name];
          spyOn(fs, name).mockImplementation((file, ...args) => {
            if (String(file).endsWith("/closed")) throw Object.assign(new Error("fixture closed directory"), { code: "EACCES" });
            return real.call(fs, file, ...args);
          });
        }
      }
      if (${JSON.stringify(mode)}.startsWith("namespace")) {
        const read = fs.readFileSync;
        spyOn(fs, "readFileSync").mockImplementation((file, ...args) =>
          read(String(file) === "/proc/uptime" ? root + "/uptime" : file, ...args));
      }
    `);
    // The third constructor argument is intentionally ignored on the red base.
    worker = new (WorktreeSweepWorker as unknown as new (...args: unknown[]) => WorktreeSweepWorker)(
      { executable: process.execPath, entry: "--preload", args: [preload, path.join(import.meta.dir, "../worktreeSweep.worker.ts")] }, 6000, clock);
    const temp = worker.temp({ ...process.env, LLV_TEMP_SWEEP: "off" });
    await barrier(path.join(root, "temp"));
    const attempt = worker.attemptTemp();
    const settled = attempt.then(report => ({ report }), error => ({ error }));
    advance(3000); publish(path.join(root, "release-temp"), "go");
    expect(await temp).toBeNull();
    if (mode === "expired-capture") {
      // Expired scratch is disposable: the minute tick starts no evidence copy.
      await barrier(path.join(root, "reference")); publish(path.join(root, "release-reference"), "go");
      expect(await settled).toMatchObject({ report: { removed: 1, deferred: 0, errors: 0 } });
      expect(fs.existsSync(directory)).toBeFalse(); expect(fs.existsSync(path.join(state, "evidence", "attempt-temp"))).toBeFalse();
      return;
    }
    if (mode !== "reference") {
      const native = mode === "native";
      await barrier(path.join(root, native ? "reference" : "namespace"));
      if (native) {
        publish(path.join(root, "release-reference"), "go");
        await barrier(path.join(root, "native"));
        advance(TICK_END);
      } else {
        advance(mode.endsWith("subsecond") || mode.endsWith("late") || mode.endsWith("boundary") ? LATE
          : mode.startsWith("namespace-failure") ? 3500 : mode.endsWith("delayed") ? CONTAINER_STOP + 50
            : mode === "namespace-client-timeout" ? CLIENT_STOP : LATE_RELEASE);
        if (mode !== "namespace-client-timeout") publish(path.join(root, "release-namespace"), "go");
        if (mode.endsWith("subsecond")) {
          await barrier(path.join(root, "inner"));
          const inner = JSON.parse(fs.readFileSync(path.join(root, "inner"), "utf8"));
          expect(inner).toMatchObject({ start: LATE, duration: CONTAINER_STOP - LATE });
          advance(CONTAINER_STOP + 50);
        }
      }
      const result = await settled;
      expect(result).toHaveProperty("report");
      // A kill beside the client's stop is its bound at work; any other exit is a failure, however late.
      const genuine = mode.startsWith("namespace-failure") && !mode.endsWith("boundary");
      expect((result as { report: unknown }).report).toMatchObject({ removed: 0, deferred: genuine ? 0 : 1, errors: genuine ? 1 : 0 });
      if (genuine) expect((result as { report: unknown }).report).toMatchObject({ outcomes: [{ disposition: "failed",
        reason: expect.stringMatching(new RegExp(`${mode === "namespace-failure-signal" ? "signal=SIGKILL" : `code=${mode.startsWith("namespace-failure-killed") ? 137 : 42}`}.*stderr=fixture command failure`)) }] });
      if (native) {
        const journal = JSON.parse(fs.readFileSync(attemptTempJournalPath(directory), "utf8"));
        const { trash } = readAttemptTempTrash(attemptTempJournalPath(directory), scratch)!;
        expect(journal).toMatchObject({ directory, disposable: true });
        expect(fs.readFileSync(path.join(trash, "payload"), "utf8")).toBe("retained");
        expect(fs.existsSync(path.join(trash, "partial"))).toBeFalse();
        expect(() => process.kill(Number(fs.readFileSync(path.join(root, "native"), "utf8")), 0)).toThrow();
      } else {
        expect([fs.lstatSync(directory).dev, fs.lstatSync(directory).ino]).toEqual([before.dev, before.ino]);
        expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("retained");
        expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
        if (mode === "namespace-client-timeout") {
          const pid = Number(fs.readFileSync(path.join(root, "namespace"), "utf8"));
          expect(Number.isSafeInteger(pid) && pid > 0).toBeTrue();
          expect(() => process.kill(pid, 0)).toThrow();
        }
        // Only an exit the client saw, of a script that began, proves the container gone.
        if (mode === "namespace-client-timeout" || mode === "namespace-failure-signal" || mode.endsWith("subsecond")) expect(fs.existsSync(path.join(root, "cleaned"))).toBeTrue();
        if (mode.startsWith("namespace-failure-killed")) expect(fs.existsSync(path.join(root, "cleaned"))).toBeFalse();
        if (mode.endsWith("delayed")) expect(fs.existsSync(path.join(root, "inner"))).toBeFalse();
        if (mode.endsWith("subsecond")) {
          const inner = JSON.parse(fs.readFileSync(path.join(root, "inner"), "utf8"));
          expect(() => process.kill(inner.pid, 0)).toThrow();
        }
      }
      expect(await worker.temp({ ...process.env, LLV_TEMP_SWEEP: "off" })).toBeNull();
      if (native) {
        advance(65_000);
        expect(await worker.attemptTemp()).toMatchObject({ removed: 1, errors: 0 });
        expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
        expect(fs.readdirSync(scratch).some(name => name.startsWith(".delegatus-trash-"))).toBeFalse();
      }
      expect(fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(1);
      console.error(JSON.stringify({ fixture: mode, tickMs: now, outcome: genuine ? "failed command retained" : "deferred; helper reused" }));
      return;
    }
    await barrier(path.join(root, "reference"));
    const childPid = Number(fs.readFileSync(path.join(root, "reference"), "utf8"));
    expect(Number.isSafeInteger(childPid) && childPid > 0).toBeTrue();
    advance(releaseAt); publish(path.join(root, "release-reference"), "go");
    const result = await settled;
    expect(result).toHaveProperty("report");
    expect((result as { report: unknown }).report).toMatchObject({ deferred: releaseAt === LATE_RELEASE ? 1 : 0,
      removed: releaseAt === LATE_RELEASE ? 0 : 1, errors: 0 });
    if (releaseAt === LATE_RELEASE) {
      expect((result as { report: unknown }).report).toMatchObject({ outcomes: [
        { directory, disposition: "deferred", reason: expect.stringContaining("deadline") },
      ] });
      const after = fs.lstatSync(directory);
      expect([after.dev, after.ino]).toEqual([before.dev, before.ino]);
      expect(fs.readFileSync(path.join(directory, "payload"), "utf8")).toBe("retained");
    } else expect(fs.existsSync(directory)).toBeFalse();
    expect(fs.existsSync(attemptTempJournalPath(directory))).toBeFalse();
    expect(fs.readdirSync(scratch).some(name => name.startsWith(".delegatus-trash-"))).toBeFalse();
    expect(() => process.kill(childPid, 0)).toThrow();
    const commands = fs.readFileSync(path.join(root, "timeouts"), "utf8").trim().split("\n").map(line => JSON.parse(line));
    expect(commands.find(row => row.command === "docker").timeout).toBeLessThanOrEqual(TICK_END - 3000);
    expect(await worker.temp({ ...process.env, LLV_TEMP_SWEEP: "off" })).toBeNull();
    expect(fs.readFileSync(path.join(root, "starts"), "utf8").trim().split("\n")).toHaveLength(1);
    console.error(JSON.stringify({ fixture: "queued-due-root", round, tickMs: now,
      outcome: releaseAt === LATE_RELEASE ? "deferred; helper reused" : "removed; helper reused" }));
  } finally {
    await worker?.close();
    date.mockRestore(); timerSpy.mockRestore(); clearSpy.mockRestore();
    for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
    Object.assign(process.env, savedEnv);
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 180_000);
