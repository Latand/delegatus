import { expect, fixture, path, root, spawnSync, test, writeFileSync } from "./local-gate-tests.fixture";
import { testRunnerCap } from "./gate-test-slots";

test.each([undefined, "2", "1"])("100 files share the runner cap across every comparator phase (%s)", override => {
  const f = fixture("// unused fixture");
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

test.each(["0", "5", "1.5", "", "unlimited"])("invalid test runner cap %j fails closed", value => {
  expect(() => testRunnerCap(value)).toThrow("LLV_GATE_TEST_RUNNERS must be an integer from 1 to 4");
});
