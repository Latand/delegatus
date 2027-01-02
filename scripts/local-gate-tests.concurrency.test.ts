import { cliAt, expect, fixture, mkdirSync, path, processTest, readFileSync, root, source, spawnSync, test, writeFileSync } from "./local-gate-tests.fixture";
import { existsSync, readdirSync } from "node:fs";
import { DESCENDANT_TEST_ROOT_ENV, DESCENDANT_TEST_SLOTS_ENV, testRunnerCap } from "./gate-test-slots";

test.each([undefined, "2", "1"])("100 files share the runner cap across every comparator phase (%s)", override => {
  const f = fixture("// unused fixture");
  // This driver intercepts every file spawn and creates no Bun test process.
  delete f.env[DESCENDANT_TEST_ROOT_ENV];
  delete f.env[DESCENDANT_TEST_SLOTS_ENV];
  const cap = override === undefined ? 4 : Number(override);
  if (override === undefined) delete f.env.LLV_GATE_TEST_RUNNERS;
  else f.env.LLV_GATE_TEST_RUNNERS = override;
  const files = Array.from({ length: 100 }, (_, index) => `check-${String(index).padStart(2, "0")}.test.ts`);
  for (const file of files) writeFileSync(path.join(f.dir, file), "// evaluated by the fake runner\n");
  f.git("add", ...files);
  f.git("commit", "-m", "Add synthetic test selection");
  const driver = path.join(f.scratch, "fake-runner.ts");
  writeFileSync(driver, `
import { writeFileSync } from "node:fs";
import { basename } from "node:path";
import { touchedTests } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};

const counts = {};
const peaks = {};
const sides = {};
let phase = "", active = 0, capLine = "";
Bun.spawn = ({ cmd, cwd, env }) => {
  const testCommand = cmd.findIndex(part => part === "test");
  if (testCommand < 0 || !cmd.includes("--capture-command")) throw new Error("Unexpected runner command");
  const file = basename(cmd[testCommand + 1]);
  const number = Number(file.slice(6, 8));
  const side = basename(cwd) === "baseline" ? "base" : "head";
  const fail = number < 4 && side === "head";
  const incomplete = number >= 4 && number < 8 && (phase === "head" || phase === "baseline");
  const report = cmd.find(part => part.startsWith("--reporter-outfile=")).split("=", 2)[1];
  if (!incomplete) {
    writeFileSync(report, '<testsuites tests="1" failures="' + Number(fail) + '"><testsuite><testcase name="contract" file="' + file + '">' +
      (fail ? '<failure message="fixture failure"/>' : '') + '</testcase></testsuite></testsuites>');
  }
  writeFileSync(env.LLV_OWNED_RUN_COMPLETION_RECEIPT, env.LLV_OWNED_RUN_COMPLETION_TOKEN);
  counts[phase] = (counts[phase] ?? 0) + 1;
  (sides[phase] ??= new Set()).add(side);
  peaks[phase] = Math.max(peaks[phase] ?? 0, ++active);
  return { signalCode: null, exited: new Promise(resolve => setImmediate(() => {
    active--;
    resolve(fail ? 1 : 0);
  })) };
};
const [base, ...files] = process.argv.slice(2);
const verdict = await touchedTests(process.cwd(), base, files, { log(line) {
  const selected = /^touched-tests: (.+) selected \\d+ files with/.exec(line)?.[1];
  if (selected) phase = selected.endsWith("file retry") ? "retry" : selected.endsWith("rerun") ? "confirmation" : selected;
  if (line.startsWith("touched-tests: test runner cap:")) capLine = line;
} });
console.log(JSON.stringify({ counts, peaks, capLine, active,
  sides: Object.fromEntries(Object.entries(sides).map(([phase, sides]) => [phase, [...sides].sort()])),
  introduced: verdict.introduced.map(site => site.file), preexisting: verdict.preexisting.length, flaky: verdict.flaky.length,
}));
`);
  const run = spawnSync(process.execPath, [driver, f.git("rev-parse", "HEAD"), ...files], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 45_000 });
  expect(run.status, run.stderr).toBe(0);
  const result = JSON.parse(run.stdout);
  expect(result.capLine).toContain(`test runner cap: ${cap} (set LLV_GATE_TEST_RUNNERS`);
  expect(result.counts).toEqual({ head: 100, baseline: 8, retry: 8, confirmation: 24 });
  expect(result.peaks).toEqual({ head: cap, baseline: Math.min(cap, 3), retry: cap, confirmation: cap });
  expect(result.sides.retry).toEqual(["base", "head"]);
  expect(result.sides.confirmation).toEqual(["base", "head"]);
  expect(result.active).toBe(0);
  expect(result.introduced).toEqual(files.slice(0, 4));
  expect(result.preexisting).toBe(0);
  expect(result.flaky).toBe(0);
});

test.skipIf(process.env[DESCENDANT_TEST_ROOT_ENV] !== undefined).each(["1", "4"])(
  "owned test processes stay within the reservation through nested sampling and replays (%s)", cap => {
    const outer = fixture("// unused fixture");
    const inner = fixture("// unused fixture");
    const trace = path.join(outer.scratch, "runner-trace");
    const samples = path.join(outer.scratch, "samples");
    mkdirSync(samples);
    const probe = "scripts/local-gate-tests.nested.test.ts";
    mkdirSync(path.join(outer.dir, "scripts"));
    const files = ["a.test.ts", "b.test.ts", "retry.test.ts", "z.test.ts"];
    const comparator = path.join(root, "scripts/local-gate-tests.ts");
    for (const [index, file] of files.entries()) writeFileSync(path.join(inner.dir, file), `
import { expect, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const index = ${index};
const counter = ${JSON.stringify(samples)} + "/" + side + "-" + index;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
const phase = run === 1 ? side : index === 2 ? "retry" : "confirmation";
const trace = ${JSON.stringify(trace)};
const event = (name: string) => appendFileSync(trace, JSON.stringify([phase, name, process.pid]) + "\\n");
event("start");
if (${cap} === 4 && (run > 1 || index < 2)) {
  const live = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };
  const prefix = "ready-" + phase + "-" + run + "-" + (phase === "confirmation" ? index + "-" : "");
  writeFileSync(${JSON.stringify(samples)} + "/" + prefix + process.pid, "");
  const arrived = () => readdirSync(${JSON.stringify(samples)}).filter(name => name.startsWith(prefix));
  const until = performance.now() + 10_000;
  while (arrived().length < 2 && performance.now() < until) await Bun.sleep(5);
  if (arrived().length < 2) throw new Error("file processes did not arrive together in " + phase);
  const peers = arrived().map(name => Number(name.slice(prefix.length)));
  if (!peers.every(live)) throw new Error("recorded peer was no longer live in " + phase);
  event("overlap");
  const seen = "seen-" + prefix;
  writeFileSync(${JSON.stringify(samples)} + "/" + seen + process.pid, "");
  while (readdirSync(${JSON.stringify(samples)}).filter(name => name.startsWith(seen)).length < 2
    && performance.now() < until) await Bun.sleep(5);
}
event("end");
if (index === 2 && run === 1) process.exit(0);
test("contract", () => expect(side === "base" || index >= 2).toBe(true));
`);
    inner.git("add", ...files);
    inner.git("commit", "-m", "Nested comparison samples");
    const base = inner.git("rev-parse", "HEAD");
    const args = [comparator, "--base", base, ...files];
    writeFileSync(path.join(outer.dir, probe), `
import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
test("reserve the outer runner", () => {
  const event = (name: string) => appendFileSync(${JSON.stringify(trace)}, JSON.stringify(["outer", name, process.pid]) + "\\n");
  event("start");
  const result = spawnSync(process.execPath, ${JSON.stringify(args)}, {
    cwd: ${JSON.stringify(inner.dir)}, encoding: "utf8", timeout: 45_000,
    env: { ...process.env, LLV_GATE_TEST_RUNNERS: "4" },
  });
  event("end");
  expect(result.status, result.stdout + result.stderr).toBe(1);
  if (${cap} === 1) {
    expect(result.stderr).toContain("no reserved descendant test runner slots");
    expect(result.stdout).toBe("");
  } else {
    expect(result.stdout).toContain("touched-tests: test runner cap: 2");
    expect(result.stdout).toContain("2 new failures");
    expect(result.stdout).toContain("paired whole-file confirmation 3 rounds");
  }
}, 50_000);
`);
    outer.env.LLV_GATE_TEST_RUNNERS = cap;
    const run = cliAt(outer, outer.base, [probe]);
    expect(run.status, run.stdout + run.stderr).toBe(0);
    if (cap === "1") {
      expect(readFileSync(trace, "utf8").trim().split("\n")).toHaveLength(2);
      inner.env.LLV_GATE_TEST_RUNNERS = cap;
      const serial = spawnSync(process.execPath, args, { cwd: inner.dir, env: inner.env, encoding: "utf8", timeout: 45_000 });
      expect(serial.status, serial.stdout + serial.stderr).toBe(1);
      expect(serial.stdout).toContain("2 new failures");
      expect(serial.stdout).toContain("paired whole-file confirmation 3 rounds");
    }
    const active = new Set<number>();
    const peaks: Record<string, number> = {};
    for (const line of readFileSync(trace, "utf8").trim().split("\n")) {
      const [phase, event, pid] = JSON.parse(line) as [string, string, number];
      if (event === "start") active.add(pid);
      if (event === "end") active.delete(pid);
      peaks[phase] = Math.max(peaks[phase] ?? 0, active.size);
    }
    expect(active.size).toBe(0);
    expect(peaks).toEqual({ outer: 1, head: cap === "1" ? 1 : 3, base: cap === "1" ? 1 : 3,
      retry: cap === "1" ? 1 : 3, confirmation: cap === "1" ? 1 : 3 });
  }, 60_000,
);

test.skipIf(process.env[DESCENDANT_TEST_ROOT_ENV] !== undefined)("an uncapped baseline comparator cannot start a nested fixture", () => {
  const f = fixture("// unused");
  const marker = path.join(f.scratch, "baseline-started");
  const testFile = "scripts/local-gate-tests.nested.test.ts";
  mkdirSync(path.join(f.dir, "scripts"));
  writeFileSync(path.join(f.dir, "scripts/local-gate-tests.ts"), 'if (process.argv[2] !== "--base") process.exit(1);');
  writeFileSync(path.join(f.dir, testFile), `
import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("baseline sample", () => writeFileSync(${JSON.stringify(marker)}, "started"));
`);
  f.git("add", "scripts");
  f.git("commit", "-m", "Uncapped baseline tools");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, testFile), 'import { test, expect } from "bun:test"; test("baseline sample", () => expect(false).toBe(true));');
  const run = cliAt(f, base, [testFile]);
  expect(run.status, run.stdout + run.stderr).toBe(1);
  expect(run.stderr).toContain("base comparator lacks descendant test runner slots");
  expect(existsSync(marker)).toBe(false);
}, 60_000);

test.each(["0", "5", "1.5", "", "unlimited"])("invalid test runner cap %j fails closed", value => {
  expect(() => testRunnerCap(value)).toThrow("LLV_GATE_TEST_RUNNERS must be an integer from 1 to 4");
});

processTest("a comparison started in a stage keeps one base checkout at a time and leaves none", () => {
  const f = fixture(source(true));
  const seen = path.join(f.scratch, "seen"); mkdirSync(seen);
  const files = ["a.test.ts", "b.test.ts"];
  // Each base sample lists the sibling samples that exist while it runs.
  for (const file of files) writeFileSync(path.join(f.dir, file), `
import { test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
test("sibling samples", async () => {
  await Bun.sleep(150);
  const samples = path.resolve(process.cwd(), "../..");
  const live = readdirSync(samples).filter(name => name.startsWith("baseline-sample-") && existsSync(path.join(samples, name, "baseline")));
  writeFileSync(${JSON.stringify(seen)} + "/" + process.pid, String(live.length));
});`);
  f.git("add", ...files); f.git("commit", "-m", "sibling samples");
  const base = f.git("rev-parse", "HEAD");
  for (const file of files) writeFileSync(path.join(f.dir, file), 'import { test, expect } from "bun:test"; test("sibling samples", () => expect(false).toBe(true));');
  const scratch = path.join(f.scratch, "llv-stage-aaaaaa", "tmp"); mkdirSync(scratch, { recursive: true });
  f.env.TMPDIR = scratch;
  const result = cliAt(f, base, files);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const counts = readdirSync(seen).map(name => readFileSync(path.join(seen, name), "utf8"));
  // Two files, sampled first and again in every confirmation round.
  expect(counts.length).toBeGreaterThan(files.length);
  expect(new Set(counts)).toEqual(new Set(["1"]));
  expect(readdirSync(scratch).filter(name => name.startsWith("delegatus-test-comparison-"))).toEqual([]);
}, 60_000);
