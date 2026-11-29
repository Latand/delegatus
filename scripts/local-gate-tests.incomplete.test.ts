import { cliAt, expect, fixture, path, readFileSync, root, spawnSync, test, writeFileSync } from "./local-gate-tests.fixture";

const assertion = (value: string) => `import { describe, expect, test } from "bun:test";
describe("contract", () => test("endpoint ready", () => expect(${JSON.stringify(value)}).toBe("ready")));`;

test.each([["old port", 0, "PRE-EXISTING"], ["ready", 1, "NEW"]] as const)(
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

test.each(["head", "base", "both", "persistent", "no summary", "partial pass", "partial pass persistent", "head owned deadline", "base owned deadline", "phase cutoff"] as const)(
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

test.each([[2, 0, 2], [1, 0, 1], [3, 1, 2]] as const)(
  "recorded duplicate assertion verdict with %s head failures", (failures, newFailures, preexistingFailures) => {
    const source = (values: string[]) => `import { describe, expect, test } from "bun:test";
describe("contract", () => {
  for (const value of ${JSON.stringify(values)}) test("endpoint ready", () => expect(value).toBe("ready"));
});`;
    const f = fixture(source(["base primary", "base secondary"]));
    const head = Array.from({ length: failures }, (_, index) => `head failure ${index + 1}`);
    writeFileSync(path.join(f.dir, "example.test.ts"), source(head));
    const result = cliAt(f, f.base);
    expect(result.status, result.stdout + result.stderr).toBe(newFailures ? 1 : 0);
    expect(result.stdout).toContain(`${newFailures} new failures, ${preexistingFailures} pre-existing failures`);
  },
);

test("a duplicate name with distinct registrations uses the registration when outcomes swap", () => {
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

test("a skipped duplicate registration cannot hide the head-only failing case", () => {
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

test("a mixed duplicate failure matches across diagnostic changes when registration is unchanged", () => {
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

test("duplicate failures with different diagnostics preserve their failure multiplicity", () => {
  const failing = (a: string, b: string) => `import { test, expect } from "bun:test";
test("endpoint ready", () => expect(${JSON.stringify(a)}).toBe("ready"));
test("endpoint ready", () => expect(${JSON.stringify(b)}).toBe("ready"));`;
  const f = fixture(failing("base port one", "base port two"));
  writeFileSync(path.join(f.dir, "example.test.ts"), failing("head port one", "head port two"));
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout.match(/^PRE-EXISTING example.test.ts: endpoint ready/gm)).toHaveLength(2);
});

test("newlines in a registered failure cannot create comparator verdict lines", () => {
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
