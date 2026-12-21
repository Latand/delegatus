import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { resolveThermalPolicy, thermalPolicySection } from "../src/lib/runtime/thermalPolicy";
import { intelMachine, thermalFixture, updateThermalFixture } from "../src/lib/runtime/thermalPolicy.fixture";

const SCRIPT = path.join(import.meta.dir, "thermal-policy.ts");
const MACHINE = "0123456789abcdef0123456789abcdef";

let scratch: string;
let policyFile: string;
beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), "thermal-policy-cli-"));
  policyFile = path.join(scratch, "thermal-policy.json");
});
afterEach(() => { fs.rmSync(scratch, { recursive: true, force: true }); });

async function run(root: string, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  const child = Bun.spawn([process.execPath, SCRIPT, ...args], {
    env: { PATH: process.env.PATH ?? "", HOME: scratch, TMPDIR: scratch, LLV_STATE_DIR: path.join(scratch, "state"), LLV_THERMAL_ROOT: root, LLV_THERMAL_POLICY_FILE: policyFile },
    stdout: "pipe", stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, stdout, stderr };
}

test("show prints the policy the resources read reports, and an edited override is read on the next call", async () => {
  const root = thermalFixture(intelMachine({ critC: 100, packageC: 64, throttleCount: 12, load1: 2.5, machineId: MACHINE }), scratch);
  const first = await run(root, ["show"]);
  expect(first.code).toBe(0);
  const shown = JSON.parse(first.stdout);
  const section = thermalPolicySection({ roots: { root }, file: policyFile });
  expect(shown.policy).toEqual("policy" in section ? section.policy : null);
  expect(shown.policy).toMatchObject({ sampleStopC: 99, rollingStopC: 92, windowSeconds: 90, throttleDeltaStop: 50, load1Stop: 20, source: "derived", override: { status: "absent" } });
  expect(shown.reading).toMatchObject({ packageC: 64, throttleCount: 12, load1: 2.5 });

  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, machines: { [MACHINE]: { sampleStopC: 95, load1Stop: 12 } } }));
  const second = JSON.parse((await run(root, ["show"])).stdout);
  expect(second.policy).toEqual(resolveThermalPolicy({ roots: { root }, file: policyFile }));
  expect(second.policy).toMatchObject({ sampleStopC: 95, rollingStopC: 92, load1Stop: 12, source: "override" });
});

test("check exits 0 below every stop and 3 with a receipt of the policy and the reading on a stop", async () => {
  const root = thermalFixture(intelMachine({ critC: 90, packageC: 70, machineId: MACHINE }), scratch);
  const clear = await run(root, ["check"]);
  expect(clear.code).toBe(0);
  expect(JSON.parse(clear.stdout)).toEqual({ stop: null, policy: { sampleStopC: 89, rollingStopC: 82, windowSeconds: 90, throttleDeltaStop: 50, load1Stop: 20 } });

  updateThermalFixture(root, intelMachine({ critC: 90, packageC: 89, machineId: MACHINE }));
  const receiptFile = path.join(scratch, "stop.json");
  const stopped = await run(root, ["check", "--receipt", receiptFile]);
  expect(stopped.code).toBe(3);
  const receipt = JSON.parse(stopped.stdout);
  expect(JSON.parse(fs.readFileSync(receiptFile, "utf8"))).toEqual(receipt);
  expect(receipt).toMatchObject({
    kind: "thermal-stop", rule: "sample", reason: "package 89 °C reached the 89 °C sample stop",
    policy: { critC: 90, sampleStopC: 89, machine: { id: MACHINE } }, reading: { packageC: 89 },
  });
});

test("check over a window catches throttle growth between samples", async () => {
  const root = thermalFixture(intelMachine({ critC: 100, packageC: 60, throttleCount: 100, machineId: MACHINE }), scratch);
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, default: { throttleDeltaStop: 5 } }));
  let done = false;
  const child = run(root, ["check", "--seconds", "20", "--interval-ms", "50"]).finally(() => { done = true; });
  // The counter keeps growing whenever the watcher starts sampling.
  for (let count = 100; !done && count < 10_000; count += 2) {
    updateThermalFixture(root, intelMachine({ critC: 100, packageC: 60, throttleCount: count, machineId: MACHINE }));
    await Bun.sleep(100);
  }
  const result = await child;
  expect(result.code).toBe(3);
  const receipt = JSON.parse(result.stdout);
  expect(receipt).toMatchObject({ rule: "throttle", policy: { throttleDeltaStop: 5, source: "override" } });
  expect(receipt.reading.throttleDelta).toBeGreaterThan(5);
});

test("an invalid override is named on stderr and the derived stops apply", async () => {
  const root = thermalFixture(intelMachine({ critC: 100, packageC: 60, machineId: MACHINE }), scratch);
  fs.writeFileSync(policyFile, JSON.stringify({ version: 1, default: { sampleStopC: "hot" } }));
  const result = await run(root, ["check"]);
  expect(result.code).toBe(0);
  expect(result.stderr).toContain("override ignored: default.sampleStopC must be a number from 30 to 150");
  expect(JSON.parse(result.stdout).policy.sampleStopC).toBe(99);
});

test.each([[[]], [["watch"]], [["show", "--seconds", "1"]], [["check", "--seconds"]], [["check", "--seconds", "-1"]], [["check", "--interval", "5"]]])("usage error %j exits 2", async (args) => {
  const root = thermalFixture(intelMachine({ critC: 100, packageC: 60 }), scratch);
  const result = await run(root, args);
  expect(result.code).toBe(2);
  expect(result.stderr).toContain("usage: thermal-policy.ts");
});
