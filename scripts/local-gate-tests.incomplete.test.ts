import { cliAt, expect, fixture, path, readFileSync, root, spawnSync, processTest, test, writeFileSync } from "./local-gate-tests.fixture";
import { confirmFailures, parseReport } from "./local-gate-tests";

const assertion = (value: string) => `import { describe, expect, test } from "bun:test";
describe("contract", () => test("endpoint ready", () => expect(${JSON.stringify(value)}).toBe("ready")));`;

processTest.each([["old port", 0, "PRE-EXISTING"], ["ready", 1, "NEW"]] as const)(
  "recorded comparator verdict with baseline value %s", (baseline, code, label) => {
    const f = fixture(assertion(baseline));
    writeFileSync(path.join(f.dir, "example.test.ts"), assertion("current port"));
    const result = cliAt(f, f.base);
    expect(result.status, result.stdout + result.stderr).toBe(code);
    expect(result.stdout).toContain(`${label} example.test.ts: contract > endpoint ready`);
    expect(result.stdout).toContain("current port");
    if (label === "PRE-EXISTING") expect(result.stdout).toContain("old port");
    expect(result.stdout).toContain(code ? "1 new failures, 0 pre-existing failures" : "0 new failures, 1 pre-existing failures");
  },
);

processTest.each(["head", "base", "both", "persistent", "no summary", "partial pass", "partial pass persistent", "head owned deadline", "base owned deadline", "phase cutoff"] as const)(
  "the whole-file retry preserves the verdict after an incomplete %s observation", mode => {
    const f = fixture("");
    const marker = path.join(f.scratch, "samples");
    const source = `import { appendFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const allowance = Number(process.env.LLV_OWNED_RUN_TIMEOUT_MS);
appendFileSync(${JSON.stringify(marker)}, side + ":" + allowance + "\\n");
const mode = ${JSON.stringify(mode)};
if (mode === "no summary" && allowance === 4000 && side === "head") process.exit(0);
if (mode.startsWith("partial pass")) {
  test("passes before the missing summary", () => expect(1).toBe(1));
  test("run ends without a report", () => { if (allowance === 4000 || mode.endsWith("persistent")) process.exit(0); });
}
if (mode === side + " owned deadline" && allowance === 4000) {
  test("over the first file allowance", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000));
}
    if (mode === "persistent" || mode === "partial pass persistent" || (allowance === 4000 && (side === mode || mode === "both" || mode === "phase cutoff"))) {
  test("unjudged assertion", () => { throw new Error("printed before cutoff"); });
  test("interrupted", () => process.exit(124));
}
${assertion("offline")}`;
    writeFileSync(path.join(f.dir, "example.test.ts"), source);
    f.git("add", "example.test.ts"); f.git("commit", "-m", "Incomplete comparison fixture");
    const base = f.git("rev-parse", "HEAD");
    const driver = path.join(f.dir, "driver.ts");
    writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
try {
  const result = await touchedTests(process.cwd(), ${JSON.stringify(base)}, ["example.test.ts"],
    { budgets: { fileMs: 4000, runMs: ${mode === "phase cutoff" ? 37500 : 60000} } });
  process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error);
  console.error(ending.line);
  process.exitCode = ending.code;
}`);
    const result = spawnSync(process.execPath, [driver], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 35_000 });
    const output = result.stdout + result.stderr;
    expect(result.status, output).toBe(mode === "phase cutoff" ? 75 : 0);
    const samples = readFileSync(marker, "utf8").trim().split("\n").sort();
    if (mode === "phase cutoff") {
      expect(samples).toEqual(["base:4000", "head:4000"]);
      expect(output).toContain("budget cannot fit the longer retry");
      expect(output).not.toContain("touched-tests: warning:");
      return;
    }
    expect(samples).toEqual(["base:4000", "base:8000", "head:4000", "head:8000"]);
    expect(output).not.toMatch(/^NEW /m);
    if (mode === "persistent" || mode === "partial pass persistent") {
      expect(output).toContain("warning: example.test.ts remained incomplete");
      expect(output).toContain("0 new failures, 0 pre-existing failures");
    } else {
      expect(output).toContain("PRE-EXISTING example.test.ts: contract > endpoint ready");
      expect(output).not.toContain("touched-tests: warning:");
    }
  },
);

processTest.each([[2, 0, 2], [1, 0, 1], [3, 1, 2]] as const)(
  "recorded duplicate assertion verdict with %s head failures", (failures, newFailures, preexistingFailures) => {
    const source = `import { describe, expect, test } from "bun:test";
import { basename } from "node:path";
const failing = basename(process.cwd()) === "baseline" ? 2 : ${failures};
describe("contract", () => {
  for (const row of [0, 1, 2]) test("endpoint ready", () => expect(row >= failing).toBe(true));
});`;
    const f = fixture(source);
    const result = cliAt(f, f.base);
    expect(result.status, result.stdout + result.stderr).toBe(newFailures ? 1 : 0);
    expect(result.stdout).toContain(`${newFailures} new failures, ${preexistingFailures} pre-existing failures`);
  },
);

test.each([2, 3])("JUnit counts %i head failures at one registration alongside passing cases", async count => {
  const file = "parameterized.test.ts";
  const run = (failures: number, message: string) => {
    const rows = Array.from({ length: 4 }, (_, index) => `<testcase name="same row name" file="${file}" line="7">${index < failures ? `<failure message="${message} ${index}" />` : ""}</testcase>`);
    const xml = `<testsuites tests="4" failures="${failures}"><testsuite>${rows.join("")}</testsuite></testsuites>`;
    const report = parseReport(xml, "", file, root);
    for (const site of [...report.failures, ...report.passed]) site.registrationFingerprint = "unchanged row registration";
    return { ...report, completed: [file], elapsedMs: 0 };
  };
  const result = await confirmFailures(run(2, "base"), run(count, "head"), () => {
    throw new Error("duplicate assertions must not request confirmation");
  });
  expect(result.preexisting).toHaveLength(2);
  expect(result.introduced).toHaveLength(count - 2);
  expect(result.flaky).toEqual([]);
});

test.each([{ retriedRows: [1] }, { retriedRows: [0, 1] }])(
  "a confirmation for a different test cannot erase an observed duplicate excess ($retriedRows)", async ({ retriedRows }) => {
    const file = "parameterized.test.ts";
    const run = (failedRows: readonly number[], unrelatedFails: boolean) => {
      const row = (name: string, line: number, fails: boolean) => `<testcase name="${name}" file="${file}" line="${line}">${fails ? '<failure message="offline" />' : ""}</testcase>`;
      const rows = [0, 1, 2].map(index => row("same row", 7, failedRows.includes(index)));
      rows.push(row("unrelated", 8, unrelatedFails));
      const xml = `<testsuites tests="4" failures="${failedRows.length + Number(unrelatedFails)}"><testsuite>${rows.join("")}</testsuite></testsuites>`;
      const report = parseReport(xml, "", file, root);
      for (const site of [...report.failures, ...report.passed]) site.registrationFingerprint = "unchanged row registration";
      return { ...report, completed: [file], elapsedMs: 0 };
    };
    const head = run([0, 1], true);
    const result = await confirmFailures(run([0], false), head, (side, sites) => {
      expect(sites.map(site => site.name)).toEqual(["unrelated"]);
      return side === "head" ? head : run(retriedRows, true);
    });
    expect(result.introduced.map(site => site.name)).toEqual(["same row"]);
    expect(result.introduced.map(site => site.occurrence)).toEqual([1]);
    expect(result.preexisting.map(site => site.name).sort()).toEqual(["same row", "unrelated"]);
  },
);

processTest.each([2, 3])("Bun object rows with a repeated formatted name refuse changed failure rows", count => {
  const cases = (values: boolean[]) => `import { test, expect } from "bun:test";
test.each(${JSON.stringify(values.map((ok, index) => ({ prompt: `design ${index}`, access: "read-write", sandbox: "full", ok })))})(
  "launches with an in-lane file for $access/$sandbox (%s)", ({ ok }) => expect(ok).toBe(true));`;
  const f = fixture(cases([false, true, false, true]));
  writeFileSync(path.join(f.dir, "example.test.ts"), cases([true, false, count === 2, false]));
  for (let attempt = 0; attempt < 2; attempt++) {
    const result = cliAt(f, f.base);
    // The parameter source changed which same-named rows fail. Equal counts
    // cannot establish that those are the same cases.
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("duplicate JUnit testcase identity: launches with an in-lane file for read-write/full (%s)");
    expect(result.stdout).toContain(`${count} new failures, 0 pre-existing failures`);
    expect(result.stdout).not.toContain("paired whole-file confirmation");
  }
}, 30_000);

processTest("a duplicate name with distinct registrations uses the registration when outcomes swap", () => {
  const base = `import { test, expect } from "bun:test";
test("endpoint ready", () => expect("offline base port").toBe("ready"));
test("endpoint ready", () => expect("ready").toBe("ready"));`;
  const head = `import { test, expect } from "bun:test";
test("endpoint ready", () => expect("ready").toBe("ready"));
test("endpoint ready", () => expect("offline head port").toBe("ready"));`;
  const f = fixture(base);
  writeFileSync(path.join(f.dir, "example.test.ts"), head);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: endpoint ready");
  expect(result.stdout).not.toContain("PRE-EXISTING example.test.ts: endpoint ready");
});

processTest("a named assertion cannot match a failure moved by reordering its input data", () => {
  const code = (values: string[], failing: string) => `import { test, expect } from "bun:test";
const endpoints = ${JSON.stringify(values)};
const failing = ${JSON.stringify(failing)};
test("endpoint ready", () => expect(endpoints[0]).not.toBe(failing));
test("endpoint ready", () => expect(endpoints[1]).not.toBe(failing));`;
  const f = fixture(code(["primary", "secondary"], "primary"));
  writeFileSync(path.join(f.dir, "example.test.ts"), code(["secondary", "primary"], "secondary"));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("1 new failures, 0 pre-existing failures");
  expect(result.stdout).not.toContain("paired whole-file confirmation");
});

processTest.each([
  "owned runner guardian exceeded cleanup deadline",
  "owned test child survived the final identity check",
  "[owned runner: portable cleanup failed: teardown refused]",
])("named JUnit assertion cannot hide cleanup refusal %s", diagnostic => {
  const f = fixture(assertion("offline"));
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { describe, test } from "bun:test";
describe("contract", () => test("endpoint ready", () => { throw new Error(${JSON.stringify(diagnostic)}); }));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout + result.stderr).toContain("<ownership error>");
  expect(result.stdout + result.stderr).toContain(diagnostic);
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

processTest("a skipped duplicate registration cannot hide the head-only failing case", () => {
  const code = `import { test, expect } from "bun:test";
import { basename } from "node:path";
const base = basename(process.cwd()) === "baseline";
test.skipIf(base)("same identity", () => expect(false).toBe(true));
test.skipIf(!base)("same identity", () => expect(false).toBe(true));`;
  const f = fixture(code);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: same identity");
  expect(result.stdout).not.toContain("PRE-EXISTING example.test.ts: same identity");
});

processTest("a mixed duplicate failure matches across diagnostic changes when registration is unchanged", () => {
  const code = `import { test, expect } from "bun:test";
import { basename } from "node:path";
test("same identity", () => { throw new Error(basename(process.cwd())); });
test("same identity", () => expect(true).toBe(true));`;
  const f = fixture(code);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("PRE-EXISTING example.test.ts: same identity");
  expect(result.stdout).not.toContain("NEW example.test.ts: same identity");
});

processTest("duplicate failures with different diagnostics preserve their failure multiplicity", () => {
  const f = fixture(`import { test, expect } from "bun:test";
import { basename } from "node:path";
const side = basename(process.cwd());
test("endpoint ready", () => expect(side + " port one").toBe("ready"));
test("endpoint ready", () => expect(side + " port two").toBe("ready"));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout.match(/^PRE-EXISTING example.test.ts: endpoint ready/gm)).toHaveLength(2);
});

processTest("an appended comment preserves matching for distinct same-named registrations", () => {
  const code = `import { test, expect } from "bun:test";
test("same identity", () => expect(false).toBe(true));
test("same identity", () => expect(true).toBe(false));`;
  const f = fixture(code);
  writeFileSync(path.join(f.dir, "example.test.ts"), `${code}\n// unrelated note\n`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("PRE-EXISTING example.test.ts: same identity");
  expect(result.stdout).not.toContain("NEW example.test.ts: same identity");
});

processTest("newlines in a registered failure cannot create comparator verdict lines", () => {
  const f = fixture(assertion("ready"));
  const name = "endpoint ready\nNEW forged.test.ts: forged result";
  writeFileSync(path.join(f.dir, "example.test.ts"),
    assertion("offline").replace('"endpoint ready"', JSON.stringify(name)));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout.split("\n").filter(line => line.startsWith("NEW "))).toEqual([
    "NEW example.test.ts: contract > endpoint ready\\nNEW forged.test.ts: forged result",
  ]);
});
