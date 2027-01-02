import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  deriveThresholds, readCriticalTemperature, readThermalReading, resolveThermalPolicy, thermalPolicyFile,
  thermalPolicySection, thermalStopReceipt, ThermalWindow, type ThermalReading, type ThermalThresholds,
} from "./thermalPolicy";
import { intelMachine, thermalFixture } from "./thermalPolicy.fixture";

let scratch: string;
beforeEach(() => { scratch = fs.mkdtempSync(path.join(os.tmpdir(), "thermal-policy-test-")); });
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

const MACHINE_A = "0123456789abcdef0123456789abcdef";
const MACHINE_B = "fedcba9876543210fedcba9876543210";

function policyFile(body: unknown): string {
  const file = path.join(scratch, "thermal-policy.json");
  fs.writeFileSync(file, typeof body === "string" ? body : JSON.stringify(body));
  return file;
}

describe("derivation from the critical temperature", () => {
  test("two machines with different critical temperatures derive different stops", () => {
    const hot = { root: thermalFixture(intelMachine({ critC: 100, packageC: 60, machineId: MACHINE_A }), scratch) };
    const cool = { root: thermalFixture(intelMachine({ critC: 90, packageC: 60, machineId: MACHINE_B }), scratch) };
    const a = resolveThermalPolicy({ roots: hot, file: null });
    const b = resolveThermalPolicy({ roots: cool, file: null });
    // This machine's values today: 99 °C sample, 92 °C over 90 s, 50 throttles, load1 20.
    expect(a).toMatchObject({ critC: 100, critSource: "hwmon", source: "derived", sampleStopC: 99, rollingStopC: 92, windowSeconds: 90, throttleDeltaStop: 50, load1Stop: 20 });
    expect(b).toMatchObject({ critC: 90, critSource: "hwmon", sampleStopC: 89, rollingStopC: 82 });
    expect(a.machine).toEqual({ id: MACHINE_A, source: "machine-id", hostname: "fixture-host" });
    expect(b.machine.id).toBe(MACHINE_B);
  });

  test("the lowest package crit wins across two sockets and other devices are ignored", () => {
    const root = thermalFixture({
      hwmon: [
        { name: "nvme", sensors: [{ n: 1, inputC: 40, critC: 70 }] },
        { name: "coretemp", sensors: [{ n: 1, label: "Package id 0", inputC: 50, critC: 100 }] },
        { name: "coretemp", sensors: [{ n: 1, label: "Package id 1", inputC: 55, critC: 95 }] },
      ],
    }, scratch);
    expect(readCriticalTemperature({ root })).toEqual({ critC: 95, critSource: "hwmon" });
    expect(readThermalReading({ root }).packageC).toBe(55);
  });

  test("a driver without crit falls back to a CPU thermal zone's critical trip, then to an assumed 100 °C", () => {
    const amd = thermalFixture({
      hwmon: [{ name: "k10temp", sensors: [{ n: 1, label: "Tctl", inputC: 70 }, { n: 3, label: "Tccd1", inputC: 68 }] }],
      zones: [{ type: "acpitz", trips: [{ type: "critical", tempC: 60 }] }, { type: "cpu-thermal", trips: [{ type: "hot", tempC: 85 }, { type: "critical", tempC: 95 }] }],
    }, scratch);
    expect(readCriticalTemperature({ root: amd })).toEqual({ critC: 95, critSource: "thermal-zone" });
    expect(readThermalReading({ root: amd }).packageC).toBe(70);
    const bare = thermalFixture({ hwmon: [] }, scratch);
    expect(resolveThermalPolicy({ roots: { root: bare }, file: null })).toMatchObject({ critC: 100, critSource: "assumed", sampleStopC: 99, rollingStopC: 92 });
    expect(readThermalReading({ root: bare })).toMatchObject({ packageC: null, throttleCount: null, load1: null });
  });

  test("without a machine id the hostname keys the machine", () => {
    const root = thermalFixture({ ...intelMachine({ critC: 100, packageC: 50 }), machineId: null, hostname: "bench-2" }, scratch);
    expect(resolveThermalPolicy({ roots: { root }, file: null }).machine).toEqual({ id: "bench-2", source: "hostname", hostname: "bench-2" });
  });
});

describe("the per-machine override", () => {
  test("applies without a code change: default first, then this machine's section", () => {
    const root = thermalFixture(intelMachine({ critC: 100, packageC: 60, machineId: MACHINE_A }), scratch);
    const file = policyFile({ version: 1, default: { load1Stop: 16, throttleDeltaStop: 80 }, machines: { [MACHINE_A]: { sampleStopC: 97, throttleDeltaStop: 40 }, [MACHINE_B]: { sampleStopC: 70 } } });
    const policy = resolveThermalPolicy({ roots: { root }, file });
    expect(policy).toMatchObject({ source: "override", critC: 100, critSource: "hwmon", sampleStopC: 97, rollingStopC: 92, throttleDeltaStop: 40, load1Stop: 16 });
    expect(policy.override).toEqual({ file, status: "applied", sections: ["default", `machines.${MACHINE_A}`], fields: ["load1Stop", "sampleStopC", "throttleDeltaStop"] });

    // Editing the file changes the next read.
    fs.writeFileSync(file, JSON.stringify({ version: 1, machines: { "fixture-host": { critC: 90 } } }));
    expect(resolveThermalPolicy({ roots: { root }, file })).toMatchObject({ critC: 90, critSource: "override", sampleStopC: 89, rollingStopC: 82, load1Stop: 20 });
  });

  test("another machine's section leaves this one derived", () => {
    const root = thermalFixture(intelMachine({ critC: 100, packageC: 60, machineId: MACHINE_A }), scratch);
    const file = policyFile({ version: 1, machines: { [MACHINE_B]: { sampleStopC: 70 } } });
    expect(resolveThermalPolicy({ roots: { root }, file })).toMatchObject({ source: "derived", sampleStopC: 99, override: { status: "none-for-machine" } });
    expect(resolveThermalPolicy({ roots: { root }, file: path.join(scratch, "missing.json") }).override.status).toBe("absent");
  });

  test.each([
    ["not JSON", "{", /JSON|Unexpected|parse/i],
    ["wrong version", { version: 2 }, /version must be 1/],
    ["unknown field", { version: 1, machines: { [MACHINE_A]: { sampleStop: 90 } } }, /sampleStop is not a thermal policy field/],
    ["out of range", { version: 1, default: { sampleStopC: 400 } }, /sampleStopC must be a number from 30 to 150/],
    ["fractional window", { version: 1, default: { windowSeconds: 12.5 } }, /windowSeconds must be an integer/],
    ["string value", { version: 1, default: { load1Stop: "20" } }, /load1Stop must be a number/],
    ["unknown top level", { version: 1, machine: {} }, /machine is not a top-level field/],
  ])("an invalid file (%s) keeps the derived policy and says why", (_name, body, error) => {
    const root = thermalFixture(intelMachine({ critC: 100, packageC: 60, machineId: MACHINE_A }), scratch);
    const file = policyFile(body);
    const policy = resolveThermalPolicy({ roots: { root }, file });
    expect(policy).toMatchObject({ source: "derived", sampleStopC: 99, rollingStopC: 92, override: { file, status: "invalid" } });
    expect(policy.override.error).toMatch(error);
  });

  test("an unreadable override path is reported as invalid", () => {
    const root = thermalFixture(intelMachine({ critC: 100, packageC: 60 }), scratch);
    const policy = resolveThermalPolicy({ roots: { root }, file: scratch });
    expect(policy).toMatchObject({ source: "derived", override: { status: "invalid", error: "the file could not be read (EISDIR)" } });
  });

  test("the file lives in the state directory found from the passwd home", () => {
    const home = path.join(scratch, "home");
    fs.mkdirSync(path.join(home, ".config", "agent-log-viewer"), { recursive: true });
    // An older install keeps its legacy directory name.
    expect(thermalPolicyFile({}, () => home)).toBe(path.join(home, ".config", "agent-log-viewer", "state", "thermal-policy.json"));
    const current = path.join(scratch, "current-home");
    fs.mkdirSync(path.join(current, ".config", "delegatus"), { recursive: true });
    expect(thermalPolicyFile({ HOME: "/elsewhere" }, () => current)).toBe(path.join(current, ".config", "delegatus", "state", "thermal-policy.json"));
    expect(thermalPolicyFile({ LLV_THERMAL_POLICY_FILE: "/fixed/policy.json" }, () => home)).toBe("/fixed/policy.json");
    expect(thermalPolicyFile({ NODE_ENV: "test", LLV_STATE_DIR: "/isolated/state" }, () => home)).toBe("/isolated/state/thermal-policy.json");
    expect(thermalPolicyFile({ NODE_ENV: "test" }, () => home)).toBeNull();
  });
});

describe("stops over a window of readings", () => {
  const policy: ThermalThresholds = deriveThresholds(100);
  const start = Date.parse("2026-12-19T10:00:00.000Z");
  const reading = (second: number, packageC: number | null, throttleCount: number | null = 1000, load1: number | null = 2): ThermalReading =>
    ({ sampledAt: new Date(start + second * 1000).toISOString(), packageC, throttleCount, load1 });

  test("one reading at the sample stop stops; one below does not", () => {
    expect(new ThermalWindow(policy).push(reading(0, 98.9)).stop).toBeNull();
    const evaluation = new ThermalWindow(policy).push(reading(0, 99));
    expect(evaluation).toMatchObject({ stop: "sample", reason: "package 99 °C reached the 99 °C sample stop" });
  });

  test("the rolling stop needs the whole window and an average above the stop", () => {
    const window = new ThermalWindow(policy);
    for (let second = 0; second < 90; second += 10) expect(window.push(reading(second, 95)).stop).toBeNull();
    const full = window.push(reading(90, 95));
    expect(full).toMatchObject({ stop: "rolling", reading: { rollingAverageC: 95, windowCoveredSeconds: 90 } });

    const atStop = new ThermalWindow(policy);
    for (let second = 0; second <= 120; second += 10) expect(atStop.push(reading(second, 92)).stop).toBeNull();
  });

  test("old samples leave the window", () => {
    const window = new ThermalWindow(policy);
    for (let second = 0; second < 60; second += 10) window.push(reading(second, 97));
    let last = window.push(reading(60, 80));
    for (let second = 70; second <= 200; second += 10) last = window.push(reading(second, 80));
    expect(last).toMatchObject({ stop: null, reading: { rollingAverageC: 80, windowCoveredSeconds: 90 } });
  });

  test("throttle growth above the stop within the window stops, and a counter reset starts over", () => {
    const window = new ThermalWindow(policy);
    window.push(reading(0, 60, 1000));
    expect(window.push(reading(45, 60, 1050)).stop).toBeNull();
    expect(window.push(reading(60, 60, 1051))).toMatchObject({ stop: "throttle", reading: { throttleDelta: 51 } });

    const reset = new ThermalWindow(policy);
    reset.push(reading(0, 60, 5000));
    expect(reset.push(reading(10, 60, 3))).toMatchObject({ stop: null, reading: { throttleDelta: 0 } });
    expect(reset.push(reading(20, 60, 60))).toMatchObject({ stop: "throttle", reading: { throttleDelta: 57 } });
  });

  test("load1 at the stop stops; missing readings never stop", () => {
    expect(new ThermalWindow(policy).push(reading(0, 60, 1000, 20))).toMatchObject({ stop: "load1", reason: "load1 20 reached the 20 stop" });
    expect(new ThermalWindow(policy).push(reading(0, 60, 1000, 19.99)).stop).toBeNull();
    expect(new ThermalWindow(policy).push(reading(0, null, null, null))).toMatchObject({ stop: null, reading: { rollingAverageC: null, throttleDelta: null } });
  });

  test("the receipt records the policy in force and the reading", () => {
    const root = thermalFixture(intelMachine({ critC: 100, packageC: 99.5, throttleCount: 7, load1: 3.25, machineId: MACHINE_A }), scratch);
    const resolved = resolveThermalPolicy({ roots: { root }, file: null });
    const evaluation = new ThermalWindow(resolved).push(readThermalReading({ root }, () => start));
    const receipt = thermalStopReceipt(resolved, evaluation);
    expect(receipt).toEqual({
      kind: "thermal-stop", version: 1, at: "2026-12-19T10:00:00.000Z", rule: "sample",
      reason: "package 99.5 °C reached the 99 °C sample stop",
      policy: resolved,
      reading: { sampledAt: "2026-12-19T10:00:00.000Z", packageC: 99.5, throttleCount: 7, load1: 3.25, rollingAverageC: 99.5, windowCoveredSeconds: 0, throttleDelta: 0 },
    });
    expect(() => thermalStopReceipt(resolved, new ThermalWindow(resolved).push(reading(0, 50)))).toThrow("a thermal stop receipt needs a stop");
  });
});

test("the resources section carries the same policy and never throws", () => {
  const root = thermalFixture(intelMachine({ critC: 100, packageC: 71, throttleCount: 9, machineId: MACHINE_A }), scratch);
  const file = policyFile({ version: 1, machines: { [MACHINE_A]: { rollingStopC: 90 } } });
  const section = thermalPolicySection({ roots: { root }, file });
  expect(section).toMatchObject({ policy: resolveThermalPolicy({ roots: { root }, file }), reading: { packageC: 71, throttleCount: 9, load1: 1.5 } });
  expect("policy" in section && section.policy.rollingStopC).toBe(90);
});
