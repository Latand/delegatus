import { betweenTests, cliAt, expect, fixture, path, readFileSync, root, SAME_WAY, scheduledFixture, scheduledSource, source, spawnSync, processTest, touchedTests, writeFileSync } from "./local-gate-tests.fixture";

processTest("a scheduled base reproduction matches and runs the complete file on both sides", async () => {
  const f = scheduledFixture([3], [1, 2, 3, 4]);
  const result = await f.run();
  expect(result.introduced).toHaveLength(0); expect(result.preexisting).toHaveLength(1);
  expect(f.logs.join("\n")).toContain("PRE-EXISTING example.test.ts: inner > outer > target [Ω]");
  expect(readFileSync(f.marker + "-unrelated", "utf8").trim().split("\n").sort()).toEqual(["base", "base", "base", "head", "head", "head"]);
});

processTest("a base that failed its first sample needs no reruns even when later samples would differ", async () => {
  const f = scheduledFixture([1], [1, 2, 3, 4]);
  const accepted = f.cli();
  expect(accepted.status).toBe(0);
  expect(accepted.stdout).toContain("PRE-EXISTING example.test.ts: inner > outer > target [Ω]");
  expect(accepted.stdout).toContain("0 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(readFileSync(f.marker + "-base", "utf8")).toBe("1");
  expect(readFileSync(f.marker + "-head", "utf8")).toBe("1");
});

processTest.each([
  ["between-tests", "shared"], ["hook", "shared"],
  ["between-tests", "head-only"], ["hook", "head-only"],
  ["between-tests", "no diagnostic"],
] as const)("paired CLI confirmation judges %s diagnostics (%s)", (kind, mode) => {
  const f = fixture(source(true));
  const counter = path.join(f.scratch, "paired-diagnostics");
  const schedule = `import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const marker = ${JSON.stringify(counter)} + "-" + side;
const run = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(run));
test("contract", () => expect(side === "base" || run !== 1).toBe(true));
const mode = ${JSON.stringify(mode)};
if (run === 2 && (mode === "shared" || (mode === "head-only" && side === "head"))) {
  if (${JSON.stringify(kind)} === "hook") afterAll(() => {
    const pid = side === "base" ? 21 : 31;
    throw new Error(\`owned test scope children survived teardown: \${pid} (\${pid}:1)\`);
  });
  else {
    describe("confirmation diagnostic", () => { throw new TypeError("confirmation tail"); });
    if (side === "base") describe("additional base diagnostic", () => { throw new Error("base storage unavailable"); });
  }
}`;
  writeFileSync(path.join(f.dir, "example.test.ts"), schedule);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Paired confirmation schedule");
  const outcome = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(outcome.status, outcome.stdout + outcome.stderr).toBe(mode === "no diagnostic" ? 0 : 1);
  if (kind === "hook") {
    expect(readFileSync(counter + "-base", "utf8")).toBe("2");
    expect(readFileSync(counter + "-head", "utf8")).toBe("2");
    expect(outcome.stderr).toContain("owned test scope children survived teardown:");
    expect(outcome.stderr).toContain("gate error (blocking)");
    return;
  }
  expect(readFileSync(counter + "-base", "utf8")).toBe("4");
  expect(readFileSync(counter + "-head", "utf8")).toBe("4");
  expect(outcome.stdout).toContain(`${mode === "no diagnostic" ? "FLAKY" : "NEW"} example.test.ts: contract`);
  if (mode === "no diagnostic") return;
  const expected = "<between-tests error> TypeError: confirmation tail";
  expect(outcome.stdout).toContain(`${mode === "shared" ? "PRE-EXISTING" : "NEW"} example.test.ts: ${expected}`);
  if (mode === "shared") expect(outcome.stdout).not.toContain("FIXED example.test.ts: " + expected);
  if (mode === "shared") expect(outcome.stdout).toContain(`Base diagnostic example.test.ts: ${expected}`);
});

processTest("paired full-file confirmation can reproduce an initially head-only diagnostic on base", () => {
  const f = fixture(source(true));
  const counter = path.join(f.scratch, "full-diagnostics");
  const schedule = `import { describe, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const base = basename(process.cwd()) === "baseline";
const marker = ${JSON.stringify(counter)};
test("contract", () => {});
const repeated = existsSync(marker);
if (base) writeFileSync(marker, "sampled");
if (!base || repeated) describe("diagnostic", () => { throw new Error("repeated full diagnostic"); });`;
  writeFileSync(path.join(f.dir, "example.test.ts"), schedule);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Full diagnostic confirmation schedule");
  const outcome = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(outcome.status, outcome.stdout + outcome.stderr).toBe(0);
  expect(outcome.stdout).toContain("PRE-EXISTING example.test.ts: <between-tests error> error: repeated full diagnostic");
  expect(outcome.stdout).toContain("Base diagnostic example.test.ts: <between-tests error> error: repeated full diagnostic");
});

processTest.each(["recovers", "changes", "repeats"] as const)("a head-only between-tests error gets one isolated full-file retry: %s", mode => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "diagnostic-runs");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, describe } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(marker)};
const n = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(n));
test("whole file still runs", () => {});
describe("diagnostic", () => {
  if (n === 1 || ${JSON.stringify(mode)} === "repeats") throw new Error("first diagnostic");
  if (${JSON.stringify(mode)} === "changes") throw new Error("second diagnostic");
});`);
  const outcome = cliAt(f, f.base);
  expect(outcome.stderr).not.toContain("gate error");
  expect(readFileSync(marker, "utf8")).toBe("2");
  expect(outcome.status, outcome.stdout + outcome.stderr).toBe(1);
  expect(outcome.stdout).toContain("NEW example.test.ts: <between-tests error> error: first diagnostic");
  if (mode === "changes") expect(outcome.stdout).toContain("NEW example.test.ts: <between-tests error> error: second diagnostic");
  // A fresh comparator process must resample rather than reuse the prior pass.
  writeFileSync(marker, "0");
  const restarted = cliAt(f, f.base);
  expect(restarted.status).toBe(outcome.status);
  expect(readFileSync(marker, "utf8")).toBe("2");
});

processTest("diagnostic retry preserves extra occurrences beyond the base across comparator restarts", () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "diagnostic-multiplicity");
  const scheduled = `import { test, describe } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const counter = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
test("passing test", () => {});
const errors = side === "base" ? ["A"] : run === 1 ? ["A", "B"] : ["A", "A"];
for (const [index, message] of errors.entries()) describe("diagnostic " + index, () => { throw new Error(message); });`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "diagnostic multiplicity schedule");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `${scheduled}\n// reviewed head`);

  for (let attempt = 0; attempt < 2; attempt++) {
    writeFileSync(marker + "-base", "0");
    writeFileSync(marker + "-head", "0");
    const result = cliAt(f, base);
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("NEW example.test.ts: <between-tests error> error: A");
    expect(result.stdout).toContain("NEW example.test.ts: <between-tests error> error: B");
    expect(result.stdout).toContain("2 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  }
});

processTest.each(["head-only", "shared"] as const)("confirmation rounds retain candidate hook diagnostics from the earlier selection: %s", mode => {
  const f = fixture(`import { test, expect } from "bun:test"; test("alpha", () => expect(true).toBe(true)); test("beta", () => expect(true).toBe(true));`);
  const counter = path.join(f.scratch, "round-hook");
  const scheduled = `import { afterAll, test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const marker = ${JSON.stringify(counter)} + "-" + side;
const run = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(run));
test("alpha", () => expect(side === "base" || run > 1).toBe(true));
test("beta", () => expect(side === "base" || run > 2).toBe(true));
if (run === 2 && (side === "head" || ${JSON.stringify(mode)} === "shared")) afterAll(() => { throw new Error("confirmation hook detail"); });`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "confirmation hook schedule");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled + "\n// reviewed");
  const outcome = cliAt(f, base);
  expect(outcome.stdout + outcome.stderr).not.toContain("gate error");
  expect(outcome.stdout).toContain("confirmation");
  expect(outcome.stdout).toContain("beta");
  expect(outcome.status, outcome.stdout + outcome.stderr).toBe(1);
  expect(outcome.stdout).toContain(`${mode === "head-only" ? "NEW" : "PRE-EXISTING"} example.test.ts: <hook error> Error: confirmation hook detail`);
  expect(outcome.stdout).toContain(mode === "head-only" ? "3 new failures" : "2 new failures");
  if (mode === "shared") expect(outcome.stdout).toContain("Base diagnostic example.test.ts: <hook error> Error: confirmation hook detail");
  const headRuns = Number(readFileSync(counter + "-head", "utf8"));
  expect(headRuns).toBeGreaterThanOrEqual(3);
});

processTest.each(["distinct", "shared"] as const)("same-status runner aborts require matching concrete cause: %s", mode => {
  const abort = (cause: string) => `throw new TypeError(${JSON.stringify(cause)});`;
  const f = fixture(abort("module import cause"));
  writeFileSync(path.join(f.dir, "example.test.ts"), abort(mode === "shared" ? "module import cause" : "new test cause"));
  const outcome = cliAt(f, f.base);
  expect(outcome.status, outcome.stdout + outcome.stderr).toBe(mode === "distinct" ? 1 : 0);
  expect(outcome.stdout).toContain(`${mode === "distinct" ? "NEW" : "PRE-EXISTING"} example.test.ts: <runner error> runner did not finish (1):`);
});

processTest("a between-tests error present on both sides is PRE-EXISTING from the CLI and never blocks", async () => {
  const f = fixture(betweenTests("describe boom"));
  const accepted = cliAt(f, f.base);
  expect(accepted.status).toBe(0);
  expect(accepted.stdout).toContain(`PRE-EXISTING example.test.ts: <between-tests error> error: describe boom ${SAME_WAY}`);
  expect(accepted.stdout).toContain("PRE-EXISTING example.test.ts: steady red (base: FAIL; head: FAIL; non-blocking note)\n");
  expect(accepted.stdout).toContain("0 new failures, 2 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(accepted.stdout).not.toContain("gate error"); expect(accepted.stderr).not.toContain("gate error");
});

processTest("same diagnostic text from different throw sites remains NEW in the CLI", () => {
  const f = fixture(`import { describe, test } from "bun:test";
function baseFault() { throw new TypeError("shared diagnostic"); }
test("anchor", () => {});
describe("source", () => baseFault());`);
  const base = f.base;
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { describe, test } from "bun:test";
function candidateFault() { throw new TypeError("shared diagnostic"); }
test("anchor", () => {});
describe("source", () => candidateFault());`);
  const refused = cliAt(f, base);
  expect(refused.status, refused.stdout + refused.stderr).toBe(1);
  expect(refused.stderr).not.toContain("gate error");
  expect(refused.stdout).toContain("NEW example.test.ts: <between-tests error> TypeError: shared diagnostic");
});

processTest.each([
  ["TypeError", "RangeError", "shared diagnostic", "shared diagnostic"],
  ["TypeError", "TypeError", "shared diagnostic\nbase detail", "shared diagnostic\nhead detail"],
] as const)("exception type and complete multiline details distinguish CLI diagnostics", (baseType, headType, baseMessage, headMessage) => {
  const sourceFor = (type: string, message: string) => [
    'import { describe, test } from "bun:test";',
    'test("anchor", () => {});',
    'describe("source", () => { throw new ' + type + '(' + JSON.stringify(message) + '); });',
  ].join("\n");
  const f = fixture(sourceFor(baseType, baseMessage));
  writeFileSync(path.join(f.dir, "example.test.ts"), sourceFor(headType, headMessage));
  const refused = cliAt(f, f.base);
  expect(refused.status, refused.stdout + refused.stderr).toBe(1);
  expect(refused.stdout).toContain("NEW example.test.ts: <between-tests error>");
});

processTest("a retry in a file whose base is broken the same way still confirms its candidates", async () => {
  const f = fixture(source(true));
  const counter = path.join(f.scratch, "between-schedule");
  const recovering = `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const run = existsSync(${JSON.stringify(counter)} + side) ? Number(readFileSync(${JSON.stringify(counter)} + side, "utf8")) + 1 : 1;
writeFileSync(${JSON.stringify(counter)} + side, String(run));
test("recovers", () => expect(side === "base" || run > 1).toBe(true));
test("stays red", () => expect(side === "base").toBe(true));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), betweenTests("describe boom", recovering));
  f.git("add", "example.test.ts"); f.git("commit", "-m", "broken base with a head-only schedule");
  const refused = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(refused.stderr).not.toContain("gate error");
  expect(refused.stdout).toContain("NEW example.test.ts: recovers");
  expect(refused.stdout).toContain("NEW example.test.ts: stays red");
  expect(refused.stdout).toContain(`PRE-EXISTING example.test.ts: <between-tests error> error: describe boom ${SAME_WAY}`);
  expect(refused.stdout).toContain("2 new failures, 2 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(refused.stdout.match(/PRE-EXISTING example\.test\.ts: <between-tests error> error: describe boom/g)).toHaveLength(1);
  expect(refused.status).toBe(1);
});

processTest("a file with the same concrete startup error is PRE-EXISTING from the CLI and is never cached", async () => {
  const f = fixture('throw new TypeError("shared startup abort");');
  const accepted = cliAt(f, f.base);
  expect(accepted.status).toBe(0);
  expect(accepted.stdout).toMatch(/PRE-EXISTING example\.test\.ts: <runner error> .+ \(the base run of this file is broken the same way\)/);
  expect(accepted.stdout).toContain("0 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect((await f.run()).preexisting).toHaveLength(1);
  expect(f.logs.join("\n")).toContain("baseline run");
});

processTest("a between-tests error only on the head, or a different one, is NEW from the CLI and blocks", async () => {
  const f = fixture(betweenTests(null));
  writeFileSync(path.join(f.dir, "example.test.ts"), betweenTests("describe boom"));
  const headOnly = cliAt(f, f.base);
  expect(headOnly.status).toBe(1);
  expect(headOnly.stdout).toContain("NEW example.test.ts: <between-tests error> error: describe boom\n");
  expect(headOnly.stdout).not.toContain(SAME_WAY);
  expect(headOnly.stdout).toContain("1 new failures, 1 pre-existing failures");
  f.git("add", "example.test.ts"); f.git("commit", "-m", "broken base");
  writeFileSync(path.join(f.dir, "example.test.ts"), betweenTests("another boom"));
  const different = cliAt(f, f.git("rev-parse", "HEAD"));
  expect(different.status).toBe(1);
  expect(different.stdout).toContain("NEW example.test.ts: <between-tests error> error: another boom\n");
  expect(different.stdout).toContain("1 new failures, 1 pre-existing failures, 1 fixed");
});

processTest("a non-retryable head abort in a file the base finished blocks", () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "example.test.ts"), "process.exit(2);");
  const refused = cliAt(f, f.base);
  expect(refused.status).toBe(1);
  expect(refused.stdout).toMatch(/NEW example\.test\.ts: <runner error> /);
  expect(refused.stdout).not.toContain(SAME_WAY);
});

processTest("a single failure clears after three complete paired passes of the original case", () => {
  const f = scheduledFixture([], [1]);
  const accepted = f.cli();
  expect(accepted.status, accepted.stdout + accepted.stderr).toBe(0);
  expect(accepted.stdout).toContain("FLAKY example.test.ts: inner > outer > target [Ω]");
  for (const side of ["base", "head"]) expect(readFileSync(f.marker + "-" + side, "utf8")).toBe("4");
  // Keep the baseline key and turn only the head into a stable regression.
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduledSource(f.marker, [], [5, 6, 7, 8]));
  const refused = f.cli();
  expect(refused.status).toBe(1); expect(refused.stdout).toContain("baseline run");
  expect(refused.stdout).toContain("NEW example.test.ts: inner > outer > target [Ω]");
});

processTest("the stable regression control fails every head sample and refuses CLI", async () => {
  const f = scheduledFixture([], [1, 2, 3, 4]);
  const refused = f.cli();
  expect(refused.status).toBe(1); expect(refused.stdout).toContain("NEW example.test.ts: inner > outer > target [Ω]");
  expect(refused.stdout).not.toContain("FLAKY example.test.ts");
  expect(readFileSync(f.marker + "-base", "utf8")).toBe("4");
  expect(readFileSync(f.marker + "-head", "utf8")).toBe("4");
});

processTest("a matching base signature leaves later confirmation budget unused across comparator restarts", () => {
  const f = scheduledFixture([2], [1]);
  writeFileSync(path.join(f.dir, "example.test.ts"), `${scheduledSource(f.marker, [2], [1])}
if (run > 2) throw new Error("settled retry consumed another round");`);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "bounded recovery schedule");
  const base = f.git("rev-parse", "HEAD");
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const side of ["base", "head"]) writeFileSync(f.marker + "-" + side, "0");
    const outcome = cliAt(f, base);
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(0);
    expect(outcome.stdout).toContain("paired whole-file confirmation 1 round (maximum 3;");
    for (const side of ["base", "head"]) expect(readFileSync(f.marker + "-" + side, "utf8")).toBe("2");
  }
});

processTest("later rounds resample the complete file and retain both head-only failures", () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "selective-confirmation");
  const trace = path.join(f.scratch, "confirmation-trace");
  const scheduled = `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const counter = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
const record = (name) => appendFileSync(${JSON.stringify(trace)}, side + ":" + run + ":" + name + "\\n");
test("recovers", () => { record("recovers"); expect(side === "base" || run > 1).toBe(true); });
test("stable", () => { record("stable"); expect(side === "base").toBe(true); });`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "mixed confirmation schedule");
  const base = f.git("rev-parse", "HEAD");
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const side of ["base", "head"]) writeFileSync(marker + "-" + side, "0");
    writeFileSync(trace, "");
    const outcome = cliAt(f, base);
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(1);
    expect(outcome.stderr).not.toContain("gate error");
    expect(outcome.stdout).toContain("NEW example.test.ts: stable");
    expect(outcome.stdout).toContain("NEW example.test.ts: recovers");
    const observations = readFileSync(trace, "utf8").trim().split("\n");
    for (const side of ["base", "head"]) {
      expect(observations.filter(line => line.startsWith(side + ":") && line.endsWith(":recovers")))
        .toEqual([1, 2, 3, 4].map(run => `${side}:${run}:recovers`));
      expect(observations.filter(line => line.startsWith(side + ":") && line.endsWith(":stable")))
        .toEqual([1, 2, 3, 4].map(run => `${side}:${run}:stable`));
    }
  }
});

processTest("recovering a distinct second test leaves the first head failure NEW", async () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "duplicate-schedule");
  const trace = path.join(f.scratch, "duplicate-trace");
  const duplicate = `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const counter = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
let occurrence = 0;
const check = () => { const index = occurrence++; appendFileSync(${JSON.stringify(trace)}, side + ":" + run + ":" + index + "\\n"); expect(index === 0 ? side === "base" : side === "base" || run > 1).toBe(true); };
test("primary endpoint", check);
test("secondary endpoint", check);`;
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicate);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "duplicate identity baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicate);
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: primary endpoint");
  expect(cli.stdout).toContain("NEW example.test.ts: secondary endpoint");
  expect(cli.stdout).toContain("2 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
  expect(readFileSync(trace, "utf8").trim().split("\n").filter(line => line.startsWith("head:")).length).toBe(8);
});

processTest("overlapping base and head retry evidence belongs to distinct test identities", async () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "overlapping-duplicate-schedule");
  const duplicate = `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const counter = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(run));
let occurrence = 0;
const check = () => { const index = occurrence++; expect(index === 0 ? side === "base" : side === "base" ? run !== 2 : run > 1).toBe(true); };
test("primary endpoint", check);
test("secondary endpoint", check);`;
  writeFileSync(path.join(f.dir, "example.test.ts"), duplicate);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "overlapping duplicate schedule");
  const base = f.git("rev-parse", "HEAD");
  const cli = spawnSync(process.execPath, [path.join(root, "scripts/local-gate-tests.ts"), "--base", base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
  expect(cli.status).toBe(1);
  expect(cli.stdout).toContain("NEW example.test.ts: primary endpoint");
  expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: secondary endpoint");
  expect(cli.stdout).toContain("1 new failures, 1 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
});

processTest("an intervening head pass leaves the unmatched failure blocking", async () => {
  const f = scheduledFixture([], [1, 2, 4]);
  const accepted = f.cli();
  expect(accepted.status).toBe(1);
  expect(accepted.stdout).toContain("NEW example.test.ts: inner > outer > target [Ω]");
});

processTest("whole-file confirmation preserves literal describe separators in suite ancestry", async () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "literal-separator");
  const literal = `import { test, expect, describe } from "bun:test";
import { existsSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const file = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(file) ? Number(readFileSync(file, "utf8")) + 1 : 1;
writeFileSync(file, String(run));
describe("outer", () => describe("one > two", () => {
  test("case", () => expect(side === "base" || run > 2).toBe(true));
  test("unrelated", () => appendFileSync(${JSON.stringify(marker)} + "-unrelated", side + "\\n"));
}));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), literal);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "literal suite baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), literal);
  const result = await touchedTests(f.dir, base, ["./example.test.ts"], { env: f.env, log: line => f.logs.push(line) });
  expect(result.introduced).toHaveLength(1);
  expect(f.logs.join("\n")).toContain("NEW example.test.ts: one > two > outer > case");
  const observed = readFileSync(marker + "-unrelated", "utf8").trim().split("\n").sort();
  expect(observed).toEqual(["base", "base", "base", "base", "head", "head", "head", "head"]);
});

processTest.each(["repeats", "skips"] as const)("an unmatched assertion stays blocking when head %s before the final pass", mode => {
  const f = fixture('import { test } from "bun:test"; test("original assertion", () => {});');
  f.env.TEST_ATTEMPT_FILE = path.join(f.env.HOME!, "attempt");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
const counter = process.env.TEST_ATTEMPT_FILE!;
const attempt = existsSync(counter) ? Number(readFileSync(counter, "utf8")) + 1 : 1;
writeFileSync(counter, String(attempt));
const skips = ${JSON.stringify(mode)} === "skips";
(skips && attempt > 1 ? test.skip : test)("original assertion", () => expect(attempt > (skips ? 1 : 2)).toBe(true));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: original assertion");
});

processTest("a head sample that rewrites tracked configuration cannot certify a rerun", () => {
  const f = fixture(`import { readFileSync, writeFileSync } from "node:fs";
import { expect, test } from "bun:test";
test("required configuration", () => {
  const value = readFileSync("value.txt", "utf8");
  writeFileSync("value.txt", "ready");
  expect(value).toBe("ready");
});`);
  const value = path.join(f.dir, "value.txt");
  writeFileSync(value, "ready");
  f.git("add", "value.txt"); f.git("commit", "-m", "Record valid configuration");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(value, "broken");
  f.git("add", "value.txt"); f.git("commit", "-m", "Record invalid configuration");
  const result = cliAt(f, base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stderr).toContain("head inputs changed during sampling");
});
