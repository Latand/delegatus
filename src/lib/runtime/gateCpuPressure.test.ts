import { expect, test } from "bun:test";
import { DEFAULT_CPU_PRESSURE_POLICY } from "./cpuPressure";
import { GateCpuPressure, gateLoadTarget, GATE_LOAD_PER_CPU_LIMIT } from "./gateCpuPressure";

function fixture(env: Partial<NodeJS.ProcessEnv> = {}, policy = DEFAULT_CPU_PRESSURE_POLICY as typeof DEFAULT_CPU_PRESSURE_POLICY | null) {
  let now = 0, psi: number | null = 0, load = 0;
  const gate = new GateCpuPressure(policy, env, {
    now: () => now, pressure: () => psi, loadPerCpu: () => load,
  });
  return { gate, at: (time: number) => { now = time; }, psi: (value: number | null) => { psi = value; }, load: (value: number) => { load = value; } };
}

test("either system load or PSI can block an otherwise available permit", () => {
  const f = fixture();
  expect(f.gate.checkNow()).toBeNull();
  f.load(0.9);
  expect(f.gate.checkNow()).toContain("Waiting for load below 0.85 per CPU");
  f.psi(30);
  f.load(0.8);
  const reason = f.gate.checkNow();
  expect(reason).toContain("waiting for load");
  f.at(600_001);
  expect(f.gate.checkNow()).toBe(reason);
  f.psi(19); f.at(610_000);
  expect(f.gate.checkNow()).toBe(reason);
  f.psi(20); f.at(619_999);
  expect(f.gate.checkNow()).toBe(reason);
  f.psi(19); f.at(620_000);
  expect(f.gate.checkNow()).toBe(reason);
  f.at(630_000);
  expect(f.gate.checkNow()).toBeNull();
});

test("missing PSI falls back to load at the default and configured thresholds", () => {
  expect(gateLoadTarget({})).toBe(0.85);
  for (const [env, target] of [[{}, GATE_LOAD_PER_CPU_LIMIT], [{ LLV_GATE_LOAD_TARGET: "0.66" }, 0.66]] as const) {
    const f = fixture(env); f.psi(null);
    for (const load of [target, 1, 4]) {
      f.load(load);
      expect(f.gate.checkNow()).toContain(`Waiting for load below ${target} per CPU`);
    }
    f.load(target - 0.001);
    expect(f.gate.checkNow()).toBeNull();
  }
  for (const raw of ["", "0", "85", "NaN"]) expect(() => gateLoadTarget({ LLV_GATE_LOAD_TARGET: raw })).toThrow("LLV_GATE_LOAD_TARGET");
});

test("unreadable load holds admission even with low PSI or PSI disabled", () => {
  for (const policy of [DEFAULT_CPU_PRESSURE_POLICY, null]) {
    const f = fixture({}, policy); f.load(NaN);
    expect(f.gate.checkNow()).toBe("Waiting for load: missing 1-minute load average");
    f.load(0);
    expect(f.gate.checkNow()).toBeNull();
  }
});
