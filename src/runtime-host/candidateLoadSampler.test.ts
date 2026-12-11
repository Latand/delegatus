import { expect, test } from "bun:test";
import { assessCandidateLoad, awaitCandidateLoadPreflight, candidateLoadSignals, startCandidateLoadSampler, type CandidateLoadSummary } from "./candidateLoadSampler";

export const CLEAN_LOAD: CandidateLoadSummary = {
  samples: 102, durationMs: 100_000, hostCpus: 4, containerCpuSeconds: 200,
  outsideCores: 0.2, stealPercent: 0, swapInMiBPerSecond: 0, hostMemoryFullMax: null,
  containerMemoryFullMax: null, preflightTimedOut: false,
};

async function sampleLoad(overrides: Record<string, [string, string]> = {}): Promise<CandidateLoadSummary> {
  let last = false;
  const files: Record<string, [string, string]> = {
    "/proc/stat": [
      "cpu 100 0 0 100 0 0 0 0 5 1\ncpu0 0\ncpu1 0\n",
      "cpu 120 0 0 110 0 0 0 10 7 1\ncpu0 0\ncpu1 0\n",
    ],
    "/proc/vmstat": ["pswpin 10\n", "pswpin 266\n"],
    "/sys/fs/cgroup/cpu.stat": [
      "usage_usec 450000\nuser_usec 300000\nsystem_usec 150000\n",
      "usage_usec 950000\nuser_usec 700000\nsystem_usec 250000\n",
    ],
    "/proc/pressure/memory": ["full avg10=0.00 avg60=0.00\n", "full avg10=10.00 avg60=0.00\n"],
    "/sys/fs/cgroup/memory.pressure": ["full avg10=0.00 avg60=0.00\n", "full avg10=0.20 avg60=0.00\n"],
    ...overrides,
  };
  const finish = await startCandidateLoadSampler({
    read: file => files[file]?.[Number(last)] ?? "", now: () => last ? 1_000 : 0, pageBytes: 4_096,
  });
  last = true;
  return finish();
}

test("whole-host deltas subtract container CPU and avoid double counting guest CPU", async () => {
  const summary = await sampleLoad();
  expect(summary).toMatchObject({ durationMs: 1_000, hostCpus: 2, containerCpuSeconds: 0.5, outsideCores: 0.5,
    stealPercent: 25, swapInMiBPerSecond: 1, hostMemoryFullMax: 10, containerMemoryFullMax: 0.2 });
  expect(candidateLoadSignals(summary, "ci")).toEqual([
    "outside CPU averaged 0.50 cores", "CPU steal averaged 25.0%",
    "swap-in averaged 1.00 MiB/s", "outside memory stall reached 10.0%",
  ]);
});

test("split cgroup v2 CPU counters can supply a complete window when usage_usec is missing", async () => {
  const load = await sampleLoad({
    "/sys/fs/cgroup/cpu.stat": [
      "usage_usec 400000\nuser_usec 300000\nsystem_usec 150000\n",
      "user_usec 700000\nsystem_usec 250000\n",
    ],
  });
  expect(load).toMatchObject({ containerCpuSeconds: 0.5, outsideCores: 0.5 });
  expect(assessCandidateLoad(load, "ci")).toMatchObject({
    missingSensors: [], signals: expect.arrayContaining(["outside CPU averaged 0.50 cores"]),
  });
});

test("usage_usec takes precedence and an incomplete split leaves only the dependent readings missing", async () => {
  const start = "usage_usec 450000\nuser_usec 300000\nsystem_usec 150000\n";
  const primary = await sampleLoad({
    "/sys/fs/cgroup/cpu.stat": [start, "usage_usec 950000\nuser_usec 750000\nsystem_usec 250000\n"],
  });
  expect(primary).toMatchObject({ containerCpuSeconds: 0.5, outsideCores: 0.5 });

  const missing = await sampleLoad({ "/sys/fs/cgroup/cpu.stat": [start, "user_usec 700000\n"] });
  expect(missing).toMatchObject({ containerCpuSeconds: null, outsideCores: null, stealPercent: 25, swapInMiBPerSecond: 1 });
  expect(assessCandidateLoad(missing, "ci").missingSensors).toEqual(["containerCpuSeconds", "outsideCores"]);
});

test("host CPU and swap readings remain independent", async () => {
  const missingHost = await sampleLoad({ "/proc/stat": ["", ""] });
  expect(missingHost).toMatchObject({
    hostCpus: 0, containerCpuSeconds: 0.5, outsideCores: null, stealPercent: null, swapInMiBPerSecond: 1,
  });
  const missingSwap = await sampleLoad({ "/proc/vmstat": ["pswpin 10\n", "pgpgin 572\n"] });
  expect(missingSwap).toMatchObject({ containerCpuSeconds: 0.5, outsideCores: 0.5, stealPercent: 25, swapInMiBPerSecond: null });
});

test("pressure is optional, and the container's own memory stall leaves the measurement usable", () => {
  expect(candidateLoadSignals(CLEAN_LOAD, "ci")).toEqual([]);
  expect(candidateLoadSignals({ ...CLEAN_LOAD, stealPercent: null }, "ci")).toEqual(["missing load sensors (stealPercent)"]);
  expect(candidateLoadSignals({ ...CLEAN_LOAD, hostMemoryFullMax: 15, containerMemoryFullMax: 2 }, "ci")).toEqual([]);
  expect(candidateLoadSignals({ ...CLEAN_LOAD, outsideCores: 3 }, "local", { ...CLEAN_LOAD, outsideCores: 2.5 })).toEqual([]);
  expect(candidateLoadSignals({ ...CLEAN_LOAD, outsideCores: 3 }, "local", { ...CLEAN_LOAD, outsideCores: 1 })).toEqual([
    "outside CPU differed between the paired runs",
  ]);
});

test("preflight requires ten continuous quiet seconds and has a deadline", async () => {
  let now = 0;
  const ports = {
    now: () => now, read: () => `some avg10=${now === 0 || now === 5_000 ? 30 : 19.99} avg60=0.00\n`,
  };
  const delay = async (ms: number) => { now += ms; };
  expect(await awaitCandidateLoadPreflight(16_000, ports, delay)).toBe(true);
  expect(now).toBe(16_000);
  now = 0;
  expect(await awaitCandidateLoadPreflight(15_999, ports, delay)).toBe(false);
  expect(now).toBe(15_999);
});
