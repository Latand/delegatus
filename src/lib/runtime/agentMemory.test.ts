import { expect, spyOn, test } from "bun:test";
import { agentMemoryCeiling, GIB } from "./agentMemory";
import { readHostExit, reclaimHostExit, recordHostExit } from "./hostExit";
import { spawnSync } from "node:child_process";

test("reserves the core budget and bounds each agent at launch", () => {
  for (const [n, gb] of [[1,53],[5,42],[8,26.5],[11,19],[14,15],[20,10.5],[30,7],[53,4]]) {
    expect(agentMemoryCeiling(125 * GIB, n)).toEqual({ reserveBytes: 19 * GIB, budgetBytes: 106 * GIB, limitBytes: gb * GIB });
  }
  expect(agentMemoryCeiling(16 * GIB, 1).limitBytes).toBe(6 * GIB);
  expect(agentMemoryCeiling(16 * GIB, 6).limitBytes).toBe(4 * GIB);
});

test("scoped caps resolve installation then project then role then stage and clamp to the shared budget", () => {
  const env = { LLV_AGENT_MEMORY_MAX: "3G", LLV_AGENT_MEMORY_RESERVE: "8G" };
  for (const [scopes, requestedBytes, source] of [
    [{}, 3 * GIB, "installation"],
    [{ project: 5 * GIB }, 5 * GIB, "project"],
    [{ project: 5 * GIB, role: 6 * GIB }, 6 * GIB, "role"],
    [{ project: 5 * GIB, role: 6 * GIB, stage: 12 * GIB }, 12 * GIB, "stage"],
    [{ project: 5 * GIB, role: null, stage: null }, 5 * GIB, "project"],
  ] as const) {
    const result = agentMemoryCeiling(16 * GIB, 2, env, scopes);
    expect(result.limitBytes).toBe(Math.min(requestedBytes, 8 * GIB));
    expect(result).toMatchObject({ reserveBytes: 8 * GIB, budgetBytes: 8 * GIB,
      requestedBytes, source, clamped: requestedBytes > 8 * GIB });
  }
});

import fs from "node:fs";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import * as childProcess from "node:child_process";
import os from "node:os";
import path from "node:path";
import { procBackend } from "@/lib/proc";
import { AgentMemoryCell, agentOomScore, parseMemorySize, probeAgentScopes, tickAgentMemoryWatchdogs, viewerUnitFromCgroup, wrapAgentCommand, wrapAgentLaunch, normalizeHostMemory, planAgentMemory, invalidateAgentScopeProbe, type AgentMemoryPlan } from "./agentMemory";
import { onlineCpuCount, workAggregateCpuQuota } from "./cpuPlacement";
const basePlan: AgentMemoryPlan = { mechanism: "scope", platform: "linux", limitBytes: 15 * GIB, budgetBytes: 106 * GIB, reserveBytes: 19 * GIB, totalBytes: 125 * GIB, score: 500, unit: "delegatus-agent-test-123.scope", slice: "delegatus-agents-test.slice", viewerUnit: "delegatus.service", systemdVersion: 255 };

test("size overrides are binary, invalid values ignored, tiny hosts stay bounded", () => {
  expect(parseMemorySize("24G")).toBe(24 * GIB);
  expect(parseMemorySize("4.5GB")).toBe(4.5 * GIB);
  expect(parseMemorySize("nope")).toBeNull();
  expect(parseMemorySize("0G")).toBeNull();
  expect(agentMemoryCeiling(16 * GIB, 2, { LLV_AGENT_MEMORY_MAX: "24G", LLV_AGENT_MEMORY_RESERVE: "8G" })).toEqual({ reserveBytes: 8 * GIB, budgetBytes: 8 * GIB, limitBytes: 8 * GIB });
  expect(agentMemoryCeiling(2 * GIB, 100).limitBytes).toBe(GIB);
});
test("scope preserves literal argv and binding; watchdog raises score; off is untouched", () => {
  const args = ["$literal", "two words", "\"quote\""];
  for (const version of [253,254]) {
    const wrapped = wrapAgentCommand({ ...basePlan, systemdVersion: version }, "agent", args);
    expect(wrapped.command).toBe("systemd-run");
    expect(wrapped.args.includes("--expand-environment=no")).toBe(version >= 254);
    expect(wrapped.args).toContain("BindsTo=delegatus.service");
    expect(wrapped.args.slice(-3)).toEqual(args);
  }
  expect(wrapAgentCommand({ ...basePlan, mechanism: "watchdog" }, "agent", args).command).toBe("/bin/sh");
  expect(wrapAgentCommand({ ...basePlan, mechanism: "watchdog", platform: "darwin" }, "agent", args)).toEqual({ command: "agent", args });
  expect(wrapAgentCommand(null, "agent", args)).toEqual({ command: "agent", args });
  expect(agentOomScore(200)).toBe(500);
  expect(agentOomScore(900)).toBe(1000);
  expect(viewerUnitFromCgroup("0::/user.slice/user-1000.slice/user@1000.service/app.slice/delegatus.service")).toBe("delegatus.service");
  expect(viewerUnitFromCgroup("0::/system.slice/delegatus.service")).toBeNull();
});
test.skipIf(process.platform !== "linux")("a refused workload score warns and still execs with literal argv and native status", () => {
  const plan = planAgentMemory({ engine: "codex", sessionKey: "score-refused", liveAgents: 1 },
    { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "watchdog" }, { totalBytes: 16 * GIB })!;
  const inherited = Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8"));
  // The kernel refuses this value even when the test has elevated privileges.
  plan.score = -1001;
  const args = ["$literal", "two words", '"quote"'];
  const wrapped = wrapAgentCommand(plan, process.execPath, ["-e",
    'console.log(JSON.stringify({score:Number(require("node:fs").readFileSync("/proc/self/oom_score_adj","utf8")),args:process.argv.slice(1)}));process.exit(23)', ...args]);
  const result = spawnSync(wrapped.command, wrapped.args, { encoding: "utf8", timeout: 5_000 });
  expect(result.status).toBe(23);
  expect(result.signal).toBeNull();
  expect(JSON.parse(result.stdout)).toEqual({ score: inherited, args });
  expect(result.stderr).toContain("workload OOM score unavailable");
});

test("disabled memory and unsupported platforms clear inherited deferred scores", () => {
  const env = { NODE_ENV: "test" as const, LLV_SIGNAL_LAUNCHER: "launcher", LLV_SIGNAL_OOM_SCORE: "900" };
  const plan = planAgentMemory({ engine: "codex", sessionKey: "score-off", liveAgents: 1 },
    { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "watchdog" }, { totalBytes: 16 * GIB })!;
  for (const unsupported of [null, { ...plan, mechanism: "none" as const }, { ...plan, platform: "darwin" as const }]) {
    expect(wrapAgentLaunch(unsupported, "agent", ["literal"], env)).toEqual({ command: "agent", args: ["literal"], env: { NODE_ENV: "test", LLV_SIGNAL_LAUNCHER: "launcher" } });
  }
  expect(env.LLV_SIGNAL_OOM_SCORE).toBe("900");
});

test.skipIf(process.platform !== "linux")("the final Python exec warns on a refused score and preserves native exit status", () => {
  const inherited = Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8"));
  const result = spawnSync("python3", ["-B", "-c", String.raw`
import importlib.util, sys
spec = importlib.util.spec_from_file_location('launcher', sys.argv[1])
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)
launcher.execute(sys.argv[2:])
`, path.resolve("bin/agent-signal-sandbox.py"), process.execPath, "-e",
    'console.log(JSON.stringify({score:Number(require("node:fs").readFileSync("/proc/self/oom_score_adj","utf8")),pending:process.env.LLV_SIGNAL_OOM_SCORE??null}));process.exit(23)'],
    { env: { ...process.env, LLV_SIGNAL_OOM_SCORE: "-1001" }, encoding: "utf8", timeout: 5_000 });
  expect(result.status).toBe(23);
  expect(JSON.parse(result.stdout)).toEqual({ score: inherited, pending: null });
  expect(result.stderr).toContain("workload OOM score unavailable");
});

test("probe requires delegated memory and a successful fake scope runner", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-probe-"));
  const manager = path.join(root, "user.slice/user-1000.slice/user@1000.service");
  fs.mkdirSync(manager, { recursive: true });
  fs.writeFileSync(path.join(root, "cgroup.controllers"), "memory cpu");
  fs.writeFileSync(path.join(manager, "cgroup.controllers"), "memory");
  const options = { platform: "linux" as const, cgroupRoot: root, uid: 1000, docker: false, runner: (command: string, args: string[]) => args[0] === "--version" ? "systemd 255" : "" };
  try {
    expect(probeAgentScopes(options)).toBe(255);
    expect(probeAgentScopes({ ...options, runner: () => { throw new Error("ENOENT"); } })).toBeNull();
    expect(probeAgentScopes({ ...options, docker: true })).toBeNull();
    fs.writeFileSync(path.join(manager, "cgroup.controllers"), "cpu");
    expect(probeAgentScopes(options)).toBeNull();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});
function fakeCell(identity?: (pid: number) => string | null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-cell-"));
  const group = `/${basePlan.slice}/${basePlan.unit}`;
  const dir = path.join(root, group);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "memory.events");
  const slice = path.join(root, basePlan.slice, "memory.events");
  fs.writeFileSync(file, "oom 0\noom_kill 0\n");
  fs.writeFileSync(slice, "oom 0\noom_kill 0\n");
  const calls: string[][] = [];
  let notify = () => {};
  const cell = new AgentMemoryCell(basePlan, { identity, cgroupRoot: root, cgroupForPid: () => group, now: () => 100_000,
    watch: ((_file: string, listener: () => void) => { notify = listener; return { close() {} }; }) as unknown as typeof fs.watch,
    runner: (command, args) => { calls.push([command, ...args]); return ""; } });
  cell.attach(123);
  return { cell, file, slice, calls, notify: () => notify(), dispose: () => { cell.close(); fs.rmSync(root, { recursive: true, force: true }); } };
}
for (const alive of [false, true]) test(`scope cleanup records only a native host that still runs (alive=${alive})`, () => {
  const native = { pid: 2147482501, startIdentity: `fixture-scope-exit-${alive}`, bootEpoch: "fixture-boot" };
  const fixture = fakeCell(pid => pid === native.pid && alive ? native.startIdentity : null);
  try {
    fixture.cell.setExitProcess(native);
    if (!alive) { recordHostExit(native, null, "SIGKILL"); reclaimHostExit(native); }
    fs.writeFileSync(fixture.file, "oom 1\noom_kill 1\n");
    fixture.cell.settleExit({ expected: false });
    expect(fixture.calls).toHaveLength(1);
    expect(fixture.calls[0]).toContain(basePlan.unit!);
    expect(readHostExit(native)?.stop?.path ?? null).toBe(alive ? "agent-memory-scope-reap" : null);
  } finally { fixture.dispose(); }
});
test("launch population varies automatic caps while repeated descendant OOMs leave the session running", () => {
  // The launch population, rather than the engine or role, explains these caps.
  expect([1, 5, 7, 10, 12].map((liveAgents) => agentMemoryCeiling(30 * GIB, liveAgents).limitBytes / GIB))
    .toEqual([12.5, 10, 7, 5, 4]);
  expect(agentMemoryCeiling(30 * GIB, 12, {}, { project: 6 * GIB, role: 8 * GIB, stage: 12 * GIB }))
    .toMatchObject({ limitBytes: 12 * GIB, requestedBytes: 12 * GIB, source: "stage", clamped: false });

  const fixture = fakeCell();
  try {
    for (let kills = 1; kills <= 3; kills++) {
      fs.writeFileSync(fixture.file, `oom ${kills}\noom_kill ${kills}\n`);
      fixture.notify();
      expect(fixture.cell.snapshot()).toMatchObject({ kills, lastKill: { limit: "agent", fatal: false } });
      expect(fixture.cell.fatalMemoryExit).toBe(false);
      expect(fixture.calls).toEqual([]);
    }
    // An orderly session exit after recovering from child failures is not fatal.
    expect(fixture.cell.settleExit({ expected: true })?.fatal).toBe(false);
    expect(fixture.calls).toEqual([]);
  } finally { fixture.dispose(); }
});
for (const kind of ["agent", "shared", "system"] as const) test(`fake cgroup attributes ${kind} kills and retains fatal evidence after collection`, () => {
  const fixture = fakeCell();
  try {
    fs.writeFileSync(fixture.file, `oom ${kind === "agent" ? 1 : 0}\noom_kill 1\n`);
    if (kind === "shared") fs.writeFileSync(fixture.slice, "oom 1\noom_kill 1\n");
    fixture.notify();
    expect(fixture.cell.snapshot().lastKill?.limit).toBe(kind);
    expect(fixture.cell.snapshot().lastKill?.fatal).toBe(false);
    fs.rmSync(fixture.file);
    expect(fixture.cell.settleExit({ expected: false })?.fatal).toBe(true);
    expect(fixture.calls[0]).toContain(basePlan.unit!);
    expect(normalizeHostMemory(fixture.cell.snapshot())).toEqual(fixture.cell.snapshot());
  } finally { fixture.dispose(); }
});
test("exit read catches missed watch; release and an unmarked SIGKILL are never OOM", () => {
  const fixture = fakeCell();
  try {
    expect(fixture.cell.settleExit({ expected: false })).toBeNull();
  } finally { fixture.dispose(); }
  const releasing = fakeCell();
  try {
    fs.writeFileSync(releasing.file, "oom 1\noom_kill 1\n");
    expect(releasing.cell.settleExit({ expected: true })?.fatal).toBe(false);
    expect(releasing.calls).toHaveLength(0);
  } finally { releasing.dispose(); }
  expect(normalizeHostMemory({ ...basePlan, kills: -1, lastKill: null })).toBeNull();
});
test("watchdog kills the largest owned process and identity-fences fatal cleanup", () => {
  const killed: number[] = [];
  const identities = new Map([[123,"123:a"],[124,"124:b"]]);
  let samples = [{ pid: 123, identity: "123:a", rss: GIB, name: "agent" }, { pid: 124, identity: "124:b", rss: 16 * GIB, name: "tool" }];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null }, { identity: (pid) => identities.get(pid) ?? null, readPpid: () => 123, sample: () => samples, kill: (pid) => { killed.push(pid); identities.delete(pid); } });
  cell.attach(123);
  tickAgentMemoryWatchdogs([cell]);
  expect(killed).toEqual([124]);
  expect(cell.snapshot().lastKill?.fatal).toBe(false);
  samples = [{ pid: 123, identity: "123:a", rss: 16 * GIB, name: "agent" }, { pid: 124, identity: "124:b", rss: GIB, name: "tool" }];
  tickAgentMemoryWatchdogs([cell]);
  expect(cell.snapshot().lastKill?.fatal).toBe(true);
  identities.set(124, "124:reused");
  cell.settleExit({ expected: false });
  expect(killed).toEqual([124,123]);
});

for (const platform of ["linux", "darwin"] as const) test(`fatal watchdog root kill contains its owned child before root exit on ${platform}`, () => {
  const killed: number[] = [];
  const identities = new Map([[123, "123:owned"], [124, "124:owned"], [125, "125:replacement"]]);
  const samples = [
    { pid: 123, identity: "123:owned", rss: 101, name: "agent" },
    { pid: 124, identity: "124:owned", rss: 1, name: "tool" },
  ];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", platform, limitBytes: 100, unit: null }, {
    identity: (pid) => identities.get(pid) ?? null,
    readPpid: (pid) => pid === 124 ? 123 : null,
    sample: () => samples,
    kill: (pid) => {
      killed.push(pid);
      if (pid === 123) identities.set(pid, "123:replacement");
      else identities.delete(pid);
    },
  });
  try {
    cell.attach(123);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([124, 123]);
    expect(identities.get(124)).toBeUndefined();
    expect(identities.get(125)).toBe("125:replacement");
    expect(cell.snapshot().lastKill?.fatal).toBe(true);
    cell.settleExit({ expected: false });
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([124, 123]);
    expect(identities.get(123)).toBe("123:replacement");
  } finally { cell.close(); }
});

test("a size without a suffix means bytes", () => {
  expect(parseMemorySize("4096")).toBe(4096);
});
test("the shared watchdog budget kills across individually bounded trees", () => {
  const killed: number[] = [];
  const cells = [123,124].map((pid) => {
    const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", limitBytes: 4 * GIB, budgetBytes: 5 * GIB, unit: null }, {
      identity: (n) => `${n}:owned`, sample: () => [{ pid, identity: `${pid}:owned`, rss: 3 * GIB, name: "agent" }], kill: (n) => { killed.push(n); },
    });
    cell.attach(pid);
    return cell;
  });
  try {
    tickAgentMemoryWatchdogs(cells);
    expect(killed).toHaveLength(1);
    expect(cells.find((cell) => cell.snapshot().lastKill)?.snapshot().lastKill?.limit).toBe("shared");
  } finally { for (const cell of cells) cell.close(); }
});

test("a per-agent watchdog kill satisfies the shared budget without killing a healthy agent", () => {
  const killed: number[] = [];
  const cells = [123,125].map((pid) => {
    const samples = pid === 123 ? [{ pid, identity: `${pid}:owned`, rss: GIB, name: "agent" }, { pid: 124, identity: "124:owned", rss: 5 * GIB, name: "tool" }] : [{ pid, identity: `${pid}:owned`, rss: GIB, name: "healthy" }];
    const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", limitBytes: 4 * GIB, budgetBytes: 5 * GIB, unit: null }, { identity: (n) => `${n}:owned`, readPpid: () => pid, sample: () => samples, kill: (n) => { killed.push(n); } });
    cell.attach(pid); return cell;
  });
  try { tickAgentMemoryWatchdogs(cells); expect(killed).toEqual([124]); }
  finally { for (const cell of cells) cell.close(); }
});

for (const change of ["vanished", "reused"] as const) test(`the shared budget drops a native subtree ${change} during per-agent cleanup`, () => {
  const signals: number[] = [];
  const identities = new Map([[123, "123:wrapper"], [124, "124:native"], [125, "125:tool"], [200, "200:healthy"]]);
  const alive = new Set(identities.keys());
  const runaway = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null,
    limitBytes: 100, budgetBytes: 151 }, {
    identity: (pid) => alive.has(pid) ? identities.get(pid) ?? null : null,
    readPpid: (pid) => pid === 124 ? 123 : pid === 125 ? 124 : null,
    sample: () => [
      { pid: 123, identity: "123:wrapper", rss: 1, name: "wrapper" },
      { pid: 124, identity: "124:native", rss: 60, name: "native-agent" },
      { pid: 125, identity: "125:tool", rss: 50, name: "tool" },
    ],
    kill: (pid) => {
      signals.push(pid);
      alive.delete(pid);
      if (pid === 125) {
        if (change === "vanished") alive.delete(124);
        else identities.set(124, "124:replacement");
      }
    },
  });
  const healthy = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null,
    limitBytes: 100, budgetBytes: 151 }, {
    identity: (pid) => alive.has(pid) ? identities.get(pid) ?? null : null,
    sample: () => [{ pid: 200, identity: "200:healthy", rss: 100, name: "healthy-agent" }],
    kill: (pid) => { signals.push(pid); alive.delete(pid); },
  });
  try {
    runaway.attach(123);
    healthy.attach(200);
    tickAgentMemoryWatchdogs([runaway, healthy]);
    expect(signals).toEqual([125]);
    expect(alive.has(200)).toBeTrue();
    expect(runaway.snapshot().lastKill?.limit).toBe("agent");
    expect(runaway.snapshot().kills).toBe(1);
    expect(healthy.snapshot().kills).toBe(0);
  } finally { runaway.close(); healthy.close(); }
});

test.skipIf(process.platform !== "linux")("the shared budget drops a real native process reaped by its living wrapper", async () => {
  // Both real processes exit cooperatively. Every watchdog signal is injected.
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-reap-"));
  const marker = path.join(directory, "exit");
  const code = `
    const { spawn } = require("node:child_process");
    const fs = require("node:fs");
    const marker = ${JSON.stringify(marker)};
    const nativeCode = 'const fs = require("node:fs"); setInterval(() => { if (fs.existsSync(' + JSON.stringify(marker) + ')) process.exit(0); }, 5); process.stdout.write("ready");';
    const native = spawn(process.execPath, ["-e", nativeCode], { stdio: ["pipe", "pipe", "pipe"] });
    let gone = false;
    native.stdout.once("data", () => process.stdout.write(String(native.pid) + "\\n"));
    native.once("close", () => { gone = true; if (process.stdin.readableEnded) process.exit(0); });
    process.stdin.resume();
    process.stdin.once("end", () => { if (gone) process.exit(0); else fs.writeFileSync(marker, "exit"); });
  `;
  const wrapper = childProcess.spawn(process.execPath, ["-e", code], { stdio: ["pipe", "pipe", "pipe"] });
  const closed = new Promise<void>((resolve, reject) => {
    wrapper.once("close", () => resolve());
    wrapper.once("error", reject);
  });
  let runaway: AgentMemoryCell | undefined, healthy: AgentMemoryCell | undefined;
  try {
    const native = await new Promise<number>((resolve, reject) => {
      let output = "";
      wrapper.stdout.on("data", (data) => {
        output += String(data);
        if (output.includes("\n")) resolve(Number(output.trim()));
      });
      wrapper.once("error", reject);
      wrapper.once("close", () => reject(new Error("wrapper exited before native readiness")));
    });
    const root = wrapper.pid!;
    const rootIdentity = procBackend.processIdentity(root)!;
    const nativeIdentity = procBackend.processIdentity(native)!;
    expect(rootIdentity).toBeTruthy();
    expect(nativeIdentity).toBeTruthy();
    const signals: number[] = [];
    let toolAlive = true, healthyAlive = true, nativeGone = false;
    const plan = { ...basePlan, mechanism: "watchdog" as const, unit: null, limitBytes: 100, budgetBytes: 151 };
    runaway = new AgentMemoryCell(plan, {
      identity: (pid) => pid === 125 ? toolAlive ? "125:tool" : null : procBackend.processIdentity(pid),
      readPpid: (pid) => pid === 125 ? native : procBackend.readPpid(pid),
      sample: () => [
        { pid: root, identity: rootIdentity, rss: 1, name: "wrapper" },
        { pid: native, identity: nativeIdentity, rss: 60, name: "native-agent" },
        { pid: 125, identity: "125:tool", rss: 50, name: "tool" },
      ],
      kill: (pid) => {
        signals.push(pid);
        if (pid !== 125) return;
        toolAlive = false;
        fs.writeFileSync(marker, "exit");
        // The independent wrapper reaps its child while the synchronous tick waits.
        const deadline = Date.now() + 2_000;
        while (fs.existsSync(`/proc/${native}`) && Date.now() < deadline) { /* Wait for reaping. */ }
        nativeGone = !fs.existsSync(`/proc/${native}`);
      },
    });
    healthy = new AgentMemoryCell(plan, {
      identity: (pid) => pid === 200 && healthyAlive ? "200:healthy" : null,
      sample: () => [{ pid: 200, identity: "200:healthy", rss: 100, name: "healthy-agent" }],
      kill: (pid) => { signals.push(pid); healthyAlive = false; },
    });
    runaway.attach(root, wrapper);
    healthy.attach(200);
    tickAgentMemoryWatchdogs([runaway, healthy]);
    expect(nativeGone).toBeTrue();
    expect(procBackend.processIdentity(root)).toBe(rootIdentity);
    expect(signals).toEqual([125]);
    expect(healthyAlive).toBeTrue();
    expect(healthy.snapshot().kills).toBe(0);
    expect(runaway.snapshot().kills).toBe(1);
    expect(runaway.snapshot().lastKill).toMatchObject({ limit: "agent", fatal: false, process: "native-agent" });
  } finally {
    runaway?.close();
    healthy?.close();
    fs.writeFileSync(marker, "exit");
    wrapper.stdin.end();
    await closed;
    fs.rmSync(directory, { recursive: true, force: true });
  }
}, 10_000);

test("separate OOM and kill notifications retain the agent limit witness", () => {
  const fixture = fakeCell();
  try {
    fs.writeFileSync(fixture.file, "oom 1\noom_kill 0\n");
    fixture.notify();
    fs.writeFileSync(fixture.file, "oom 1\noom_kill 1\n");
    fixture.notify();
    expect(fixture.cell.snapshot().lastKill?.limit).toBe("agent");
  } finally { fixture.dispose(); }
});


test("a cached auto scope that loses admission re-probes and wraps the next launch with watchdog", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const env = { ...process.env, LLV_AGENT_MEMORY: "auto", DELEGATUS_AGENT_MEMORY: "auto" };
  let probes = 0;
  const ports = { totalBytes: 16 * GIB, probe: () => ++probes === 1 ? 255 : null, runner: () => "" };
  invalidateAgentScopeProbe();
  const first = planAgentMemory({ engine: "codex", sessionKey: "first", liveAgents: 1 }, env, ports)!;
  expect(first.mechanism).toBe("scope");
  const cell = new AgentMemoryCell(first, { cgroupForPid: () => null });
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  try {
    cell.wrapSpawn(() => child as unknown as import("node:child_process").ChildProcessWithoutNullStreams)("agent", [], {});
    child.stderr.write("Failed to create bus connection: Connection refused");
    child.emit("close", 1, null);
    expect(cell.launchFailure()).toContain("retry shortly");
    const next = planAgentMemory({ engine: "codex", sessionKey: "next", liveAgents: 1 }, env, ports)!;
    expect(probes).toBe(2);
    expect(next.mechanism).toBe("watchdog");
    expect(wrapAgentCommand(next, "agent", ["literal"]).command).toBe("/bin/sh");
  } finally { cell.close(); invalidateAgentScopeProbe(); }
});


test("forced scope preserves the admission runner error without automatic retry", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const cell = new AgentMemoryCell({ ...basePlan, mode: "scope" }, { cgroupForPid: () => null });
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  try {
    cell.wrapSpawn(() => child as unknown as import("node:child_process").ChildProcessWithoutNullStreams)("agent", [], {});
    child.stderr.write("Failed to create bus connection: Connection refused");
    child.emit("close", 1, null);
    expect(cell.launchFailure()).toBe("Failed to create bus connection: Connection refused");
  } finally { cell.close(); }
});


test("provider Failed-to stderr is not exposed as a scope admission failure", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const cell = new AgentMemoryCell({ ...basePlan, mode: "scope" }, { cgroupForPid: () => null });
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  try {
    cell.wrapSpawn(() => child as unknown as import("node:child_process").ChildProcessWithoutNullStreams)("agent", [], {});
    child.stderr.write("Failed to authenticate provider: private-diagnostic");
    child.emit("close", 1, null);
    expect(cell.launchFailure()).toBeNull();
  } finally { cell.close(); }
});

function watchdogChild() {
  return Object.assign(new EventEmitter(), { pid: 123, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
}
for (const outcome of ["ready", "refused", "attachment-error"] as const) test(`a deferred socket spawn binds memory to its native root (${outcome})`, async () => {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const spawnReady = new Promise<void>((yes, no) => { resolve = yes; reject = no; });
  const child = Object.assign(watchdogChild(), { spawnReady });
  const failed = new Promise<Error>(resolve => child.once("error", resolve));
  const killed: number[] = [];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100, budgetBytes: 1000 }, {
    identity: pid => { if (outcome === "attachment-error") throw new Error("fixture attachment failed"); return `${pid}:native`; },
    sample: () => [{ pid: 124, identity: "124:native", rss: 101, name: "agent" }],
    kill: pid => { killed.push(pid); },
  });
  try {
    cell.wrapSpawn(() => child as unknown as ChildProcessWithoutNullStreams)("agent", [], {});
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([]);
    child.pid = 124;
    if (outcome === "refused") reject(new Error("fixture launch refused"));
    else resolve();
    await spawnReady.catch(() => {});
    if (outcome === "attachment-error") expect((await failed).message).toBe("fixture attachment failed");
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual(outcome === "ready" ? [124] : []);
    expect(killed).not.toContain(123);
  } finally { cell.close(); }
});
for (const launch of ["wrapSpawn", "attach"] as const) for (const limit of ["agent", "shared"] as const) test(`watchdog ${launch} acquires an initially unavailable owned identity and enforces the ${limit} limit`, () => {
  const child = watchdogChild();
  const killed: number[] = [];
  let identity: string | null = null;
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null,
    limitBytes: limit === "agent" ? 100 : 200, budgetBytes: 100 }, {
    identity: () => identity, sample: () => [{ pid: 123, identity: "123:owned", rss: 101, name: "agent" }],
    kill: (pid) => { killed.push(pid); },
  });
  try {
    if (launch === "wrapSpawn") cell.wrapSpawn(() => child as unknown as ChildProcessWithoutNullStreams)("agent", [], {});
    else cell.attach(child.pid, child as unknown as ChildProcessWithoutNullStreams);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([]);
    identity = "123:owned";
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([123]);
    expect(cell.snapshot().lastKill).toMatchObject({ limit, fatal: true });
    identity = "123:reused";
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([123]);
  } finally { cell.close(); }
});
for (const exit of ["exit", "exitCode", "signalCode", "during-lookup"] as const) test(`watchdog never adopts a reused initial PID after child ${exit}`, () => {
  const child = watchdogChild();
  let identity: string | null = null;
  const killed: number[] = [];
  let sampled = 0;
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100 }, {
    identity: () => { if (identity && exit === "during-lookup") child.emit("exit", 0, null); return identity; },
    sample: () => { sampled++; return [{ pid: 123, identity: "123:reused", rss: 101, name: "unrelated" }]; },
    kill: (pid) => { killed.push(pid); },
  });
  try {
    cell.wrapSpawn(() => child as unknown as ChildProcessWithoutNullStreams)("agent", [], {});
    if (exit === "exit") child.emit("exit", 0, null);
    if (exit === "exitCode") child.exitCode = 0;
    if (exit === "signalCode") child.signalCode = "SIGKILL";
    identity = "123:reused";
    tickAgentMemoryWatchdogs([cell]);
    expect(sampled).toBe(0);
    expect(killed).toEqual([]);
    expect(cell.snapshot().kills).toBe(0);
  } finally { cell.close(); }
});
test("watchdog cannot acquire an unknown PID without a spawned child handle", () => {
  let identity: string | null = null;
  const killed: number[] = [];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100 }, {
    identity: () => identity, sample: () => [{ pid: 123, identity: "123:reused", rss: 101, name: "unrelated" }], kill: (pid) => { killed.push(pid); },
  });
  try {
    cell.attach(123);
    identity = "123:reused";
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([]);
  } finally { cell.close(); }
});
for (const unit of ["_viewer.service", "delegatus@review.service", "delegatus@review\\x2dcase.service", "delegatus\\x20viewer.service"]) test(`user service ${unit} retains scope lifetime binding`, () => {
  const viewerUnit = viewerUnitFromCgroup(`0::/user.slice/user-1000.slice/user@1000.service/app.slice/${unit === "_viewer.service" ? "__viewer.service" : unit}`);
  expect(viewerUnit).toBe(unit);
  const wrapped = wrapAgentCommand({ ...basePlan, viewerUnit }, "agent", []);
  expect(wrapped.args).toContain(`BindsTo=${unit}`);
  expect(wrapped.args).toContain(`After=${unit}`);
});

for (const limit of ["agent", "shared"] as const) for (const owned of [false, true]) test(`Linux production sampler ${owned ? "enforces a current descendant" : "rejects an unrelated replacement"} at the ${limit} limit`, () => {
  const root = process.pid;
  const descendant = 987654321;
  const killed: number[] = [];
  const originalRead = fs.readFileSync.bind(fs);
  const originalReaddir = fs.readdirSync.bind(fs);
  const originalExists = fs.existsSync.bind(fs);
  const reads = spyOn(fs, "readFileSync").mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    const name = String(file);
    if (name === `/proc/${root}/task/${root}/children`) return String(descendant);
    if (name === `/proc/${descendant}/task/${descendant}/children`) return "";
    if (name === `/proc/${descendant}/comm`) return "replacement";
    return Reflect.apply(originalRead, fs, [file, ...args]);
  }) as typeof fs.readFileSync);
  const dirs = spyOn(fs, "readdirSync").mockImplementation(((file: fs.PathLike, ...args: unknown[]) => {
    if (String(file) === `/proc/${root}/task`) return [String(root)];
    if (String(file) === `/proc/${descendant}/task`) return [String(descendant)];
    return Reflect.apply(originalReaddir, fs, [file, ...args]);
  }) as typeof fs.readdirSync);
  const exists = spyOn(fs, "existsSync").mockImplementation((file) => String(file).endsWith("/children") || originalExists(file));
  // The old children list already points to a reused PID when identities are captured.
  const identities = spyOn(procBackend, "processIdentity").mockImplementation((pid) => `${pid}:current`);
  const parents = spyOn(procBackend, "readPpid").mockImplementation((pid) => pid === descendant ? owned ? root : 2 : 2);
  const memory = spyOn(procBackend, "processMemory").mockReturnValue(new Map([
    [root, { rssBytes: 1, swapBytes: 0 }], [descendant, { rssBytes: 101, swapBytes: 0 }],
  ]));
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null,
    limitBytes: limit === "agent" ? 100 : 200, budgetBytes: 100 }, { kill: (pid) => { killed.push(pid); } });
  try {
    cell.attach(root);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual(owned ? [descendant] : []);
    expect(cell.snapshot().kills).toBe(owned ? 1 : 0);
    expect(cell.snapshot().lastKill?.limit ?? null).toBe(owned ? limit : null);
  } finally { cell.close(); memory.mockRestore(); parents.mockRestore(); identities.mockRestore(); exists.mockRestore(); dirs.mockRestore(); reads.mockRestore(); }
});

for (const limit of ["agent", "shared"] as const) test(`Linux rechecks ancestry at ${limit} signal time`, () => {
  let parent = 123;
  const killed: number[] = [];
  const samples = [{ pid: 123, identity: "123:owned", rss: 1, name: "agent" }, { pid: 124, identity: "124:owned", rss: 101, name: "tool" }];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 200, budgetBytes: 200 }, {
    identity: (pid) => `${pid}:owned`, readPpid: () => parent, sample: () => samples, kill: (pid) => { killed.push(pid); },
  });
  try {
    cell.attach(123);
    cell.sample(new Map());
    parent = 2;
    cell.killSample(samples[1], limit);
    expect(killed).toEqual([]);
    expect(cell.snapshot().kills).toBe(0);
  } finally { cell.close(); }
});

test("Linux fatal cleanup refuses reparented descendants and a dead owned root", () => {
  let parent = 123;
  let rootAlive = true;
  const killed: number[] = [];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100 }, {
    identity: (pid) => pid === 123 && !rootAlive ? null : `${pid}:owned`, readPpid: () => parent,
    sample: () => [{ pid: 123, identity: "123:owned", rss: 1, name: "agent" }, { pid: 124, identity: "124:owned", rss: 101, name: "tool" }],
    kill: (pid) => { killed.push(pid); },
  });
  try {
    cell.attach(123);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([124]);
    parent = 2;
    rootAlive = false;
    cell.settleExit({ expected: false });
    expect(killed).toEqual([124]);
  } finally { cell.close(); }
});

for (const limit of ["agent", "shared"] as const) for (const wrapperExit of [false, true]) test(`Linux ${limit} enforcement contains a non-root native subtree before ${wrapperExit ? "wrapper exit" : "returning"}`, () => {
  const killed: number[] = [];
  const identities = new Map([[123, "123:wrapper"], [124, "124:native"], [125, "125:tool"], [126, "126:unrelated"], [200, "200:healthy"]]);
  const alive = new Set(identities.keys());
  const samples = [
    { pid: 123, identity: "123:wrapper", rss: 1, name: "wrapper" },
    { pid: 124, identity: "124:native", rss: 101, name: "native-agent" },
    { pid: 125, identity: "125:tool", rss: 1, name: "tool" },
    { pid: 126, identity: "126:unrelated", rss: 500, name: "unrelated" },
  ];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null,
    limitBytes: limit === "agent" ? 100 : 200, budgetBytes: 100 }, {
    identity: (pid) => alive.has(pid) ? identities.get(pid) ?? null : null,
    readPpid: (pid) => pid === 124 ? 123 : pid === 125 ? 124 : pid === 126 ? 2 : null,
    sample: () => samples,
    kill: (pid) => { killed.push(pid); alive.delete(pid); },
  });
  const healthy = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100 }, {
    identity: (pid) => alive.has(pid) ? identities.get(pid) ?? null : null,
    sample: () => [{ pid: 200, identity: "200:healthy", rss: 1, name: "healthy-agent" }],
    kill: (pid) => { killed.push(pid); alive.delete(pid); },
  });
  try {
    cell.attach(123);
    healthy.attach(200);
    tickAgentMemoryWatchdogs([cell, healthy]);
    expect(killed).toEqual([125, 124]);
    expect(alive.has(125)).toBeFalse();
    expect(alive.has(124)).toBeFalse();
    expect(alive.has(123)).toBeTrue();
    expect(alive.has(126)).toBeTrue();
    expect(alive.has(200)).toBeTrue();
    if (wrapperExit) {
      alive.delete(123);
      cell.settleExit({ expected: false });
      tickAgentMemoryWatchdogs([cell, healthy]);
      expect(alive.has(125)).toBeFalse();
    }
  } finally { cell.close(); healthy.close(); }
});

for (const limit of ["agent", "shared"] as const) test(`macOS ${limit} enforcement contains verified descendants before fatal root cleanup`, () => {
  const killed: number[] = [];
  const identities = new Map([[123, "123:owned"], [124, "124:owned"]]);
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", platform: "darwin", unit: null,
    limitBytes: limit === "agent" ? 100 : 200, budgetBytes: 100 }, {
    identity: (pid) => identities.get(pid) ?? null,
    sample: () => [{ pid: 123, identity: "123:owned", rss: 1, name: "agent" }, { pid: 124, identity: "124:owned", rss: 101, name: "tool" }],
    readPpid: (pid) => pid === 124 ? 123 : null,
    kill: (pid) => { killed.push(pid); identities.delete(pid); },
  });
  try {
    cell.attach(123, watchdogChild() as unknown as ChildProcessWithoutNullStreams);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([124, 123]);
    expect(cell.snapshot().lastKill).toMatchObject({ limit, fatal: true, process: "tool" });
    cell.settleExit({ expected: false });
    expect(killed).toEqual([124, 123]);
  } finally { cell.close(); }
});

for (const change of ["unrelated", "reused", "owned"] as const) test(`macOS production sampler handles ${change} descendants without signalling them`, () => {
  const root = process.pid;
  const descendant = 987654321;
  const killed: number[] = [];
  let replaced = false;
  let observations = 0;
  const identities = spyOn(procBackend, "processIdentity").mockImplementation((pid) => `${pid}:${pid === descendant && replaced ? "replacement" : "owned"}`);
  const discovery = spyOn(procBackend, "ppidMap").mockImplementation(() => { throw new Error("cached ancestry must not trigger another ps/lsof scan"); });
  const runner = spyOn(childProcess, "execFileSync").mockImplementation((() => {
    observations++;
    if (change === "reused" && observations > 1) replaced = true;
    return `${root} 2 1\n${descendant} ${change === "unrelated" && observations > 1 ? 2 : root} 101\n`;
  }) as unknown as typeof childProcess.execFileSync);
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", platform: "darwin", unit: null,
    limitBytes: 100 * 1024 }, { kill: (pid) => { killed.push(pid); } });
  try {
    cell.attach(root);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([]);
    expect(cell.snapshot().kills).toBe(0);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual(change === "owned" ? [descendant, root] : []);
    expect(cell.snapshot().kills).toBe(change === "owned" ? 1 : 0);
    expect(cell.snapshot().lastKill?.fatal ?? null).toBe(change === "owned" ? true : null);
    expect(observations).toBe(2);
  } finally { cell.close(); runner.mockRestore(); discovery.mockRestore(); identities.mockRestore(); }
});

for (const change of ["reused", "missing", "cycle"] as const) test(`Linux rejects a ${change} intermediate ancestor`, () => {
  const killed: number[] = [];
  const cell = new AgentMemoryCell({ ...basePlan, mechanism: "watchdog", unit: null, limitBytes: 100 }, {
    identity: (pid) => pid === 124 ? change === "missing" ? null : change === "reused" ? "124:new" : "124:owned" : `${pid}:owned`,
    readPpid: (pid) => pid === 125 ? 124 : change === "cycle" ? 125 : 123,
    sample: () => [{ pid: 123, identity: "123:owned", rss: 1, name: "agent" },
      { pid: 124, identity: "124:owned", rss: 1, name: "parent" }, { pid: 125, identity: "125:owned", rss: 101, name: "tool" }],
    kill: (pid) => { killed.push(pid); },
  });
  try {
    cell.attach(123);
    tickAgentMemoryWatchdogs([cell]);
    expect(killed).toEqual([]);
    expect(cell.snapshot().kills).toBe(0);
  } finally { cell.close(); }
});

const operatorCpu = { workload: "operator" as const, slice: "delegatus-agents-test.slice", weight: 1000, quotaPercent: null, periodMs: 20, systemdVersion: 255 };
const workCpu = { workload: "work" as const, slice: "delegatus-agents-test-work.slice", weight: 100, quotaPercent: 300, periodMs: 20, systemdVersion: 255 };
const propertiesOf = (args: string[]) => args.flatMap((arg, index) => args[index - 1] === "-p" ? [arg] : []);
test("operator scopes carry a high CPU weight beside their memory ceiling", () => {
  const wrapped = wrapAgentCommand({ ...basePlan, cpu: operatorCpu }, "agent", ["x"]);
  expect(wrapped.args).toContain("--slice=delegatus-agents-test.slice");
  expect(propertiesOf(wrapped.args)).toEqual(["Delegate=yes", `MemoryMax=${15 * GIB}`, "MemorySwapMax=0", "OOMPolicy=continue", "CPUWeight=1000", "BindsTo=delegatus.service", "After=delegatus.service"]);
});
test("work scopes sit in the work slice with a per-scope quota whatever the memory mode", () => {
  const scoped = wrapAgentCommand({ ...basePlan, cpu: workCpu }, "agent", ["x"]);
  expect(scoped.args).toContain("--slice=delegatus-agents-test-work.slice");
  expect(propertiesOf(scoped.args)).toContain(`MemoryMax=${15 * GIB}`);
  expect(propertiesOf(scoped.args)).toEqual(expect.arrayContaining(["CPUWeight=100", "CPUQuota=300%", "CPUQuotaPeriodSec=20ms"]));
  // A watchdog keeps its raised OOM score and gains the CPU scope.
  const watched = wrapAgentCommand({ ...basePlan, mechanism: "watchdog", cpu: workCpu }, "agent", ["x"]);
  expect(watched.command).toBe("systemd-run");
  expect(propertiesOf(watched.args).some((property) => property.startsWith("Memory"))).toBe(false);
  expect(watched.args.slice(watched.args.indexOf("--") + 1, watched.args.indexOf("--") + 2)).toEqual(["/bin/sh"]);
  // Memory off: the scope carries CPU placement alone.
  const off = planAgentMemory({ engine: "codex", sessionKey: "off", liveAgents: 1, cpu: workCpu }, { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "off" })!;
  expect(off).toMatchObject({ mechanism: "none", cpu: workCpu });
  expect(off.unit).toMatch(/^delegatus-agent-codex-[0-9a-f]{12}\.scope$/);
  const bare = wrapAgentCommand(off, "agent", ["x"]);
  expect(bare.args.slice(bare.args.indexOf("--") + 1)).toEqual(["agent", "x"]);
  expect(propertiesOf(bare.args).filter((property) => !property.startsWith("BindsTo=") && !property.startsWith("After="))).toEqual(["Delegate=yes", "CPUWeight=100", "CPUQuota=300%", "CPUQuotaPeriodSec=20ms", "TasksMax=1024"]);
  const cell = new AgentMemoryCell(off, { cgroupForPid: () => null });
  try { expect(cell.memoryState()).toBeNull(); } finally { cell.close(); }
  expect(planAgentMemory({ engine: "codex", sessionKey: "off", liveAgents: 1 }, { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "off" })).toBeNull();
});
test("a work scope that systemd refuses fails its launch with the containment reason", async () => {
  const off = planAgentMemory({ engine: "codex", sessionKey: "refused", liveAgents: 1, cpu: workCpu }, { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "off" })!;
  const cell = new AgentMemoryCell(off, { cgroupForPid: () => null });
  const child = Object.assign(new EventEmitter(), { pid: 123, stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough() });
  try {
    cell.wrapSpawn(() => child as unknown as ChildProcessWithoutNullStreams)("agent", [], {});
    child.stderr.write("Failed to start transient scope unit: Unit delegatus-agents-work.slice has a bad unit file setting.");
    child.emit("close", 1, null);
    expect(cell.launchFailure()).toBe("CPU containment for agent work is unavailable: Failed to start transient scope unit: Unit delegatus-agents-work.slice has a bad unit file setting.");
  } finally { cell.close(); }
});
test("a work scope nested below the memory slice still attributes a shared-budget kill", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "llv-memory-nested-"));
  const plan: AgentMemoryPlan = { ...basePlan, cpu: workCpu };
  const group = `/${plan.slice}/${workCpu.slice}/${plan.unit}`;
  fs.mkdirSync(path.join(root, group), { recursive: true });
  const own = path.join(root, group, "memory.events");
  const budget = path.join(root, plan.slice, "memory.events");
  fs.writeFileSync(own, "oom 0\noom_kill 0\n");
  fs.writeFileSync(path.join(root, plan.slice, workCpu.slice, "memory.events"), "oom 0\noom_kill 0\n");
  fs.writeFileSync(budget, "oom 0\noom_kill 0\n");
  const cell = new AgentMemoryCell(plan, { cgroupRoot: root, cgroupForPid: () => group, now: () => 100_000, runner: () => "",
    watch: (() => ({ close() {} })) as unknown as typeof fs.watch });
  try {
    cell.attach(123);
    fs.writeFileSync(budget, "oom 1\noom_kill 1\n");
    fs.writeFileSync(own, "oom 0\noom_kill 1\n");
    cell.readEvents();
    expect(cell.snapshot().lastKill?.limit).toBe("shared");
  } finally { cell.close(); fs.rmSync(root, { recursive: true, force: true }); }
});

test("an agent scope without a CPU quota from placement still carries the runaway bounds", () => {
  const without = (args: string[]) => propertiesOf(args).filter((property) => !property.startsWith("BindsTo=") && !property.startsWith("After="));
  // The 2026-12-19 installation: memory scopes on, DELEGATUS_AGENT_CPU=off, so no CPU plan at all.
  const env = { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "scope", DELEGATUS_AGENT_SCOPE_CPU_QUOTA: "1500" };
  invalidateAgentScopeProbe();
  try {
    const plan = planAgentMemory({ engine: "claude", sessionKey: "runaway", liveAgents: 1 }, env, { totalBytes: 16 * GIB, probe: () => 255, runner: () => "" })!;
    expect(plan.mechanism).toBe("scope");
    expect(plan.limits).toEqual({ tasksMax: 1024, cpuQuotaPercent: 1500 });
    expect(without(wrapAgentCommand(plan, "agent", ["x"]).args))
      .toEqual(["Delegate=yes", `MemoryMax=${plan.limitBytes}`, "MemorySwapMax=0", "OOMPolicy=continue", "TasksMax=1024", "CPUQuota=1500%"]);
    // An operator scope keeps its weight and gains the ceiling; a work scope keeps its stricter quota alone.
    expect(without(wrapAgentCommand({ ...plan, cpu: operatorCpu }, "agent", ["x"]).args))
      .toEqual(["Delegate=yes", `MemoryMax=${plan.limitBytes}`, "MemorySwapMax=0", "OOMPolicy=continue", "CPUWeight=1000", "TasksMax=1024", "CPUQuota=1500%"]);
    expect(without(wrapAgentCommand({ ...plan, cpu: workCpu }, "agent", ["x"]).args).filter((property) => property.startsWith("CPUQuota=") || property.startsWith("TasksMax=")))
      .toEqual(["CPUQuota=300%", "TasksMax=1024"]);
    // Both bounds can be turned off; the default ceiling is the aggregate work budget.
    const unbounded = planAgentMemory({ engine: "claude", sessionKey: "unbounded", liveAgents: 1 },
      { ...env, DELEGATUS_AGENT_SCOPE_CPU_QUOTA: "off", DELEGATUS_AGENT_TASKS_MAX: "off" }, { totalBytes: 16 * GIB, probe: () => 255, runner: () => "" })!;
    expect(without(wrapAgentCommand(unbounded, "agent", ["x"]).args).some((property) => property.startsWith("TasksMax=") || property.startsWith("CPUQuota="))).toBe(false);
    const automatic = planAgentMemory({ engine: "claude", sessionKey: "automatic", liveAgents: 1 }, { NODE_ENV: "test", DELEGATUS_AGENT_MEMORY: "scope" },
      { totalBytes: 16 * GIB, probe: () => 255, runner: () => "" })!;
    expect(automatic.limits).toEqual({ tasksMax: 1024, cpuQuotaPercent: workAggregateCpuQuota(onlineCpuCount()) });
  } finally { invalidateAgentScopeProbe(); }
});
