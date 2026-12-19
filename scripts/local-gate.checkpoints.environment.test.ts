import { expect } from "bun:test";
import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { checkpointFixtures, processTest, serviceTest } from "./local-gate.checkpoints.fixture";

const fixture = checkpointFixtures();

processTest("portable file samples remain fresh even when their assertions pass", () => {
  const f = fixture();
  writeFileSync(path.join(f.repo, "b.test.ts"), f.source("b"));
  f.git("add", "b.test.ts"); f.git("commit", "-m", "Portable check fixture");
  const noManager = { XDG_RUNTIME_DIR: path.join(f.root, "no-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "no-manager", "bus")}` };
  const first = f.run(noManager), again = f.run(noManager);
  expect(first.status, first.output).toBe(0); expect(again.status, again.output).toBe(0);
  expect(again.output).not.toContain("reused complete green head file");
  expect(f.samples()).toEqual({ a: 2, b: 2 });
}, 60_000);

processTest("Cloud portable cleanup receipt preserves green files across an incomplete retry", () => {
  const f = fixture();
  const noManager = { LLV_GATE_CHECKPOINT_CLEANUP: "cloud-owned-runner", XDG_RUNTIME_DIR: path.join(f.root, "no-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "no-manager", "bus")}` };
  const first = f.run(noManager);
  expect(first.status, first.output).toBe(0);
  expect(first.output).not.toContain("reused complete green head file a.test.ts");
  const retry = f.run(noManager);
  expect(retry.status, retry.output).toBe(0);
  expect(retry.output).toContain("reused complete green head file a.test.ts");
  expect(retry.output).not.toContain("reused complete green head file b.test.ts");
  expect(f.samples()).toEqual({ a: 1, b: 4 });
}, 60_000);

serviceTest.each(["CHECKPOINT_TEST_MODE", "GIT_AUTHOR_NAME", "LLV_PRIVACY_TEST_MODE", "HTTPS_PROXY"])(
  "a consumed caller environment value invalidates warm checkpoints: %s", name => {
    const f = fixture();
    for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`),
      f.source(file).replace("expect(1).toBe(1);", `expect(process.env[${JSON.stringify(name)}]).toBe("green");`));
    f.git("add", "."); f.git("commit", "-m", "Consumed environment fixture");
    const first = f.run({ [name]: "green" });
    expect(first.status, first.output).toBe(0);
    const changed = f.run({ [name]: "red" });
    expect(changed.status, changed.output).toBe(1);
    expect(changed.output).not.toContain("reused complete green head file");
    expect(changed.output).toContain("NEW a.test.ts");
    expect(changed.output).toContain("NEW b.test.ts");
  }, 60_000);

serviceTest("service checkpoints are not consumed after switching to portable execution", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(require("node:child_process").spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status).toBe(0);'));
  f.git("add", "."); f.git("commit", "-m", "Service boundary fixture");
  const first = f.run(); expect(first.status, first.output).toBe(0);
  const portable = f.run({ XDG_RUNTIME_DIR: path.join(f.root, "missing-manager"),
    DBUS_SESSION_BUS_ADDRESS: `unix:path=${path.join(f.root, "missing-manager", "bus")}` });
  expect(portable.status, portable.output).toBe(1);
  expect(portable.output).not.toContain("reused complete green head file");
  expect(portable.output).toContain("NEW a.test.ts");
  expect(portable.output).toContain("NEW b.test.ts");
}, 60_000);

serviceTest("recorded runs share green checkpoints across timing directories and bind the test input", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(process.env.CHECKPOINT_TEST_MODE).toBe("green");'));
  f.git("add", "."); f.git("commit", "-m", "Recorded comparison fixture");
  const firstTiming = path.join(f.root, "first-recorder", "queue-timing");
  const secondTiming = path.join(f.root, "second-recorder", "queue-timing");
  for (const timing of [firstTiming, secondTiming]) mkdirSync(timing, { recursive: true });
  const run = (timing: string, mode: string) => f.run({ LLV_RECORDED_CHECK_WAIT_ROOT: timing, CHECKPOINT_TEST_MODE: mode });
  const first = run(firstTiming, "green");
  expect(first.status, first.output).toBe(0);
  const second = run(secondTiming, "green");
  expect(second.status, second.output).toBe(0);
  expect(second.output.match(/reused complete green head file/g)).toHaveLength(2);
  expect(first.output).toContain("CPU admission;");
  expect(second.output).toContain("CPU admission;");
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  const changed = run(secondTiming, "red");
  expect(changed.status, changed.output).toBe(1);
  expect(changed.output).not.toContain("reused complete green head file");
  expect(changed.output).toContain("NEW a.test.ts");
  expect(changed.output).toContain("NEW b.test.ts");
}, 60_000);

serviceTest("declared transport inputs invalidate warm receipts like a fresh comparator", () => {
  const f = fixture();
  for (const file of ["a", "b"]) writeFileSync(path.join(f.repo, `${file}.test.ts`), f.source(file).replace("expect(1).toBe(1);",
    'expect(process.env.LLV_GATE_REVIEW_MODE).toBe("green");'));
  f.git("add", "."); f.git("commit", "-m", "Declared environment fixture");
  const declared = { LLV_GATE_CHECK_ENV: "LLV_GATE_REVIEW_MODE", LLV_GATE_REVIEW_MODE: "green" };
  const first = f.run(declared); expect(first.status, first.output).toBe(0);
  const unchanged = f.run(declared); expect(unchanged.status, unchanged.output).toBe(0);
  expect(unchanged.output.match(/reused complete green head file/g)).toHaveLength(2);
  expect(f.samples()).toEqual({ a: 1, b: 1 });
  const red = { ...declared, LLV_GATE_REVIEW_MODE: "red" };
  const warm = f.run(red);
  const cache = path.join(f.repo, ".git", "delegatus-gate", "head-files");
  renameSync(cache, `${cache}.warm-saved`);
  const cold = f.run(red);
  expect(cold.status, cold.output).toBe(1);
  expect(warm.status, warm.output).toBe(cold.status);
  for (const result of [warm, cold]) {
    expect(result.output).not.toContain("reused complete green head file");
    expect(result.output).toContain("NEW a.test.ts");
    expect(result.output).toContain("NEW b.test.ts");
  }
}, 60_000);
