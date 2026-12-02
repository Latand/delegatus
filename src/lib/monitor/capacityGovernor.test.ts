import { afterEach, beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { effectiveWorkerLimit, readWorkerLimits, setMachineWorkerLimit, setProjectWorkerLimit } from "@/lib/operator/workerLimit";
import { updateOperatorSettings } from "@/lib/operator/settings";
import { capacityQueueIndex, oldestCapacityWorkSql } from "@/lib/state/capacityQueue";
import { checkCapacity, readCapacityGauge } from "./capacityGovernor";
import { cpuUse, sampleCapacity, type CapacitySample } from "./capacitySignals";

const START = Date.parse("2026-11-25T10:00:00Z");
const MINUTE = 60_000, GIB = 1024 ** 3;
const operator = { kind: "operator", via: "settings" } as const;
const project = "legatus:fixture", seat = "conversation_capacity_fixture";
let root: string, previous: string | undefined;
beforeEach(() => {
  previous = process.env.LLV_STATE_DIR;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "capacity-"));
  process.env.LLV_STATE_DIR = root;
});
afterEach(() => {
  if (previous === undefined) delete process.env.LLV_STATE_DIR;
  else process.env.LLV_STATE_DIR = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

function enabled(value: boolean, minute = 0) {
  expect(updateOperatorSettings({ legatus: { enabled: value, changedBy: operator } },
    new Date(START + minute * MINUTE).toISOString())?.legatus?.enabled).toBe(value);
}

function fixture() {
  let total = 1000, idle = 500, user = 100, at = START;
  let current: CapacitySample;
  let samples = 0;
  const ports: NonNullable<Parameters<typeof checkCapacity>[3]> = {
    now: () => at, sample: async () => { samples++; return current; },
    current: () => true, queue: () => ({ project: "oldest", diskRoot: null }),
    diskFreeBytes: async () => 200e9,
    counts: () => ({ machine: 2, byProject: new Map([["oldest", 1]]) }),
  };
  return {
    ports, samples: () => samples,
    async tick(minute: number, patch: Partial<CapacitySample> = {}, busy = 60, competing = 10) {
      at = START + minute * MINUTE;
      total += 100; idle += 100 - busy; user += competing / 100 * (5 * MINUTE) * 1000;
      current = { cpu: { total, idle, otherUserUsec: user, cores: 1 },
        memory: { ramTotal: 32 * GIB, ramAvailable: 16 * GIB, swapTotal: 0, swapUsed: 0 },
        temperatureC: 65, psi: 5, ...patch };
      await checkCapacity(project, seat, 1, ports);
      return readCapacityGauge();
    },
  };
}

test("sustained headroom raises only the queued project, with fifteen minutes between raises", async () => {
  enabled(true);
  const f = fixture();
  for (const minute of [0, 5, 10, 15]) expect((await f.tick(minute))?.decision).toBe("hold");
  expect(await f.tick(20)).toMatchObject({ decision: "raise", memoryPercent: 50, cpuPercent: 60, availableBytes: 16 * GIB, swapPercent: 0 });
  expect(effectiveWorkerLimit("other").value).toBe(3);
  expect(readWorkerLimits().history).toMatchObject([{ scope: "project", project: "oldest", from: 3, to: 4,
    by: { kind: "legatus", conversationId: seat }, reason: expect.stringContaining("15 minutes") }]);
  for (const minute of [25, 30]) expect((await f.tick(minute))?.decision).toBe("hold");
  expect((await f.tick(35))?.decision).toBe("raise");
  expect(effectiveWorkerLimit("oldest").value).toBe(5);
  await f.tick(35);
  expect(f.samples()).toBe(8);
  expect(readWorkerLimits().history).toHaveLength(2);
});

test("target band, pressure, warmth, competing work, swap, an empty queue and low disk each hold", async () => {
  enabled(true);
  const f = fixture();
  let minute = 0;
  await f.tick(minute);
  const period = async (patch: Partial<CapacitySample>, busy = 60, competing = 10) => {
    for (let n = 0; n < 4; n++) expect((await f.tick(minute += 5, patch, busy, competing))?.decision).toBe("hold");
  };
  await period({}, 75);
  await period({ psi: 30 });
  await period({ temperatureC: 80 });
  await period({}, 60, 26);
  await period({ memory: { ramTotal: 32 * GIB, ramAvailable: 16 * GIB, swapTotal: GIB, swapUsed: 0.8 * GIB } });
  f.ports.queue = () => null;
  await period({});
  f.ports.queue = () => ({ project: "disk-work", diskRoot: "repo" });
  f.ports.diskFreeBytes = async () => 150e9 - 1;
  await period({});
  expect(readWorkerLimits().history).toEqual([]);
});

test("CPU overload must last ten minutes and alternating observations never flap", async () => {
  enabled(true);
  const f = fixture();
  await f.tick(0);
  for (const [minute, busy] of [[5, 89], [10, 55], [15, 89], [20, 55], [25, 89]] as const) {
    expect((await f.tick(minute, {}, busy))?.decision).toBe("hold");
  }
  expect((await f.tick(30, {}, 89))?.decision).toBe("lower");
  expect(readWorkerLimits().history).toMatchObject([{ from: 3, to: 2, reason: expect.stringContaining("10 minutes") }]);
  expect((await f.tick(35, {}, 85))?.decision).toBe("hold");
  expect((await f.tick(50, {}, 95))?.decision).toBe("hold");
});

const low = (available: number, total: number) => ({ ramAvailable: available * GIB, ramTotal: total * GIB, swapTotal: 0, swapUsed: 0 });
for (const [signal, patch] of Object.entries({
  "low available share": { memory: low(5, 40) }, "low available bytes": { memory: low(3, 10) },
  "hot sensor": { temperatureC: 85 }, "high PSI": { psi: 50 },
})) {
  test(`${signal} lowers one step per check down to the supported floor`, async () => {
    enabled(true);
    const f = fixture();
    await f.tick(0);
    for (const minute of [5, 10, 15]) await f.tick(minute, patch);
    expect(readWorkerLimits().history.map(row => [row.from, row.to, row.by.kind])).toEqual([[3, 2, "legatus"], [2, 1, "legatus"]]);
  });
}

for (const patch of [{ temperatureC: 90 }, { memory: low(1, 16) }]) {
  test(`critical ${"memory" in patch ? "RAM" : "temperature"} caps to running workers and retains one incident`, async () => {
    enabled(true);
    const f = fixture();
    for (const minute of [0, 5, 10, 15, 20]) await f.tick(minute);
    expect(await f.tick(25, { ...patch, psi: 50 })).toMatchObject({ decision: "critical", criticalSince: START + 25 * MINUTE });
    expect(readWorkerLimits().history.slice(-2)).toMatchObject([
      { scope: "machine", from: 3, to: 2 }, { scope: "project", project: "oldest", from: 4, to: 1 },
    ]);
    expect((await f.tick(30, patch))?.criticalSince).toBe(START + 25 * MINUTE);
    expect(readWorkerLimits().history).toHaveLength(3);
    expect((await f.tick(35))?.criticalSince).toBeNull();
  });
}

test("an explicit machine or project limit survives, including an operator taking over the same value", async () => {
  enabled(true);
  const f = fixture();
  for (const minute of [0, 5, 10, 15, 20]) await f.tick(minute);
  setProjectWorkerLimit("oldest", 4, operator, null);
  await f.tick(25, { psi: 50 });
  expect(readWorkerLimits().projects.oldest).toMatchObject({ value: 4, changedBy: operator });
  setMachineWorkerLimit(2, operator, null);
  const before = readWorkerLimits();
  for (const minute of [30, 35, 40, 45, 50]) await f.tick(minute);
  await f.tick(55, { temperatureC: 95 });
  expect(readWorkerLimits()).toEqual(before);
});

test("default off skips sampling and a switch or seat change during sampling fences the write", async () => {
  const f = fixture();
  expect(await f.tick(0)).toBeNull();
  expect(f.samples()).toBe(0);
  enabled(true);
  await f.tick(0);
  const sample = f.ports.sample;
  f.ports.sample = async () => { enabled(false, 5); return sample(); };
  expect(await f.tick(5, { psi: 60 })).toBeNull();
  enabled(true, 6);
  f.ports.sample = sample;
  expect((await f.tick(10))?.cpuPercent).toBeNull();
  f.ports.current = () => false;
  expect((await f.tick(15, { psi: 60 }))?.at).toBe(START + 10 * MINUTE);
  expect(readWorkerLimits().history).toEqual([]);
});

test("an operator write during a sample wins and incomplete signals hold even alongside critical heat", async () => {
  enabled(true);
  const f = fixture();
  await f.tick(0);
  for (const [n, patch] of [{ cpu: null }, { psi: null }, { memory: null }, { temperatureC: null }].entries()) {
    expect((await f.tick(5 * (n + 1), Object.assign({ temperatureC: 95 }, patch)))?.decision).toBe("hold");
  }
  const sample = f.ports.sample;
  f.ports.sample = async () => { setMachineWorkerLimit(7, operator, null); return sample(); };
  await f.tick(25, { psi: 55 });
  expect(readWorkerLimits().history).toMatchObject([{ to: 7, by: operator }]);
});

test("the Linux sampler uses the aggregate CPU line and hottest sensor and fails closed on absent telemetry", async () => {
  const put = (file: string, text: string) => {
    const target = path.join(root, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, text);
  };
  const ports = { platform: "linux" as const, uid: 1000, proc: path.join(root, "proc"), sys: path.join(root, "sys") };
  put("proc/stat", "cpu  10 5 15 60 10 0 0 0 20 0\ncpu0 123\n");
  put("proc/meminfo", "MemTotal: 200 kB\nMemAvailable: 80 kB\nSwapTotal: 10 kB\nSwapFree: 3 kB\n");
  put("proc/pressure/cpu", "some avg10=15.00 avg60=2.00 total=1000\n");
  put("sys/class/hwmon/hwmon0/temp1_input", "65000\n");
  put("sys/class/hwmon/hwmon2/temp3_input", "90500\n");
  put("sys/fs/cgroup/user.slice/cpu.stat", "usage_usec 70000\n");
  put("sys/fs/cgroup/user.slice/user-1000.slice/user@1000.service/delegatus.slice/delegatus-agents.slice/delegatus-agents-work.slice/cpu.stat", "usage_usec 60000\n");
  put("sys/devices/system/cpu/online", "0-3,8-11\n");
  const parsed = await sampleCapacity(ports);
  expect(parsed).toMatchObject({ cpu: { total: 100, idle: 70, otherUserUsec: 10000, cores: 8 }, psi: 15, temperatureC: 90.5,
    memory: { ramTotal: 204800, ramAvailable: 81920, swapUsed: 7168 } });
  fs.unlinkSync(path.join(root, "proc/pressure/cpu"));
  put("proc/meminfo", "MemTotal: 200 kB\nMemAvailable: 80 kB\n");
  put("sys/class/hwmon/hwmon2/temp3_input", "");
  expect(await sampleCapacity(ports)).toMatchObject({ psi: null, memory: null, temperatureC: null });
  expect(await sampleCapacity({ ...ports, platform: "darwin" })).toEqual({ psi: null, cpu: null, memory: null, temperatureC: null });
  expect(cpuUse(parsed.cpu, parsed.cpu, 5000)).toBeNull();
  put("sys/class/hwmon/hwmon2/temp3_input", "70000");
  for (let n = 1; n <= 65; n++) put(`sys/class/hwmon/hwmon1/temp${n}_input`, "40000");
  expect((await sampleCapacity(ports)).temperatureC).toBeNull();
});

test("the indexed queue selects the oldest local capacity wait across projects and follows removal", () => {
  using db = new Database(":memory:");
  db.exec("CREATE TABLE state_rows(collection TEXT,row_key TEXT,value_json TEXT,PRIMARY KEY(collection,row_key))");
  db.exec(capacityQueueIndex);
  const put = (kind: string, key: string, age: number, extra: object) => db.query("INSERT INTO state_rows VALUES(?,?,?)").run(
    kind, key, JSON.stringify({ project: key, createdAt: new Date(START + age * MINUTE).toISOString(), ...extra }));
  put("tasks", "t:remote", 0, { status: "assigned", machine: "peer", hold: { kind: "worker" } });
  put("tasks", "t:closed", 0, { status: "done", hold: { kind: "resource" } });
  put("tasks", "t:operator", 0, { status: "inbox", hold: { kind: "operator" } });
  put("pipelines", "active", 1, { state: "running", cursor: { state: "running" } });
  put("pipelines", "pending", 5, { state: "running", cursor: { state: "pending" }, repoDir: "work" });
  put("tasks", "t:ready", 2, { status: "inbox", hold: { kind: "worker" } });
  const head = () => db.query(oldestCapacityWorkSql).get();
  expect(head()).toEqual({ project: "t:ready", diskRoot: null });
  db.exec("DELETE FROM state_rows WHERE row_key='t:ready'");
  expect(head()).toEqual({ project: "pending", diskRoot: "work" });
  db.exec("DELETE FROM state_rows WHERE row_key='pending'");
  expect(head()).toBeNull();
});

test("two checks that sampled the same predecessor can lower only once", async () => {
  enabled(true);
  const f = fixture();
  await f.tick(0);
  await Promise.all([f.tick(5, { psi: 50 }), f.tick(5, { psi: 50 })]);
  expect(readWorkerLimits().history).toMatchObject([{ from: 3, to: 2 }]);
});

test("a lane leaving the queue during its disk read cannot raise a project limit", async () => {
  enabled(true);
  const f = fixture();
  f.ports.queue = () => ({ project: "oldest", diskRoot: "repo" });
  f.ports.diskFreeBytes = async () => { f.ports.queue = () => null; return 200e9; };
  for (const minute of [0, 5, 10, 15, 20]) await f.tick(minute);
  expect(readCapacityGauge()).toMatchObject({ decision: "hold", reason: "Queued work changed during sampling" });
  expect(readWorkerLimits().history).toHaveLength(0);
});
