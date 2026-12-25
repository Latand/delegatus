import { cliAt, confirmFailures, expect, fixture, FLAKY_BUDGET_MS, FLAKY_RERUNS, path, readFileSync, root, scheduledFixture, scheduledSource, source, spawnSync, spyOn, processTest, test, type TestRun, type TestSite, touchedTests, writeFileSync } from "./local-gate-tests.fixture";
import { BudgetExhausted, comparatorEnding, compareTests, mergeFileRetry } from "./local-gate-tests";
const assertion: TestSite = { file: "example.test.ts", suite: "", name: "target", kind: "test", occurrence: 0 };
const run = (failures: TestSite[], passed: TestSite[] = []): TestRun =>
  ({ failures, passed, completed: [assertion.file], elapsedMs: 0 });
const green = run([], [assertion]);
const red = run([assertion]);

test("a head-only signature that passes in complete paired confirmation is classified flaky", async () => {
  for (const headRetry of [green, run([])]) {
    let retries = 0;
    const verdict = await confirmFailures(green, red, side => {
      if (side === "head") retries++;
      return side === "base" ? green : headRetry;
    });
    expect(retries).toBe(FLAKY_RERUNS);
    expect(verdict.introduced).toEqual(headRetry === green ? [] : [assertion]);
    expect(verdict.flaky).toEqual(headRetry === green ? [assertion] : []);
  }
});

test("a mixed base confirmation with changed diagnostics stays blocking without registration evidence", async () => {
  const matching = { ...assertion, provenance: "Error: shared failure" };
  const candidate = { ...matching, provenance: "RangeError: candidate fault" };
  const result = await confirmFailures(run([matching], [assertion]), run([candidate]));
  expect(result.introduced).toEqual([candidate]);
  expect(result.preexisting).toEqual([]);
});

test.each([false, true] as const)("a newly ambiguous head name retains its initial unmatched failure through deadline=%s", async deadline => {
  const failed: TestSite = { ...assertion, sourceLine: 9, registration: "shared" };
  const namesake: TestSite = { ...failed, occurrence: 1 };
  const base = run([], [failed]);
  const head = run([failed]);
  const error = await confirmFailures(base, head, side => {
    if (side === "base" && deadline) throw new BudgetExhausted("baseline confirmation deadline");
    return side === "base" ? base : run([failed], [namesake]);
  }).catch(error => error);
  if (deadline) {
    const ending = comparatorEnding(error);
    expect(ending.code).toBe(1);
    expect(ending.line).toContain("NEW example.test.ts: target");
    expect(ending.line).toContain("baseline confirmation deadline");
  } else {
    expect(error.introduced.some((site: TestSite) => site.name === failed.name)).toBeTrue();
  }
});

test("an established duplicate excess remains blocking when a different confirmation baseline expires", async () => {
  const failed = { ...assertion, occurrence: 0, registration: "shared", registrationFingerprint: "rows", sourceLine: 9, ambiguous: true };
  const peer = { ...failed, occurrence: 1 };
  const transient = { ...assertion, name: "transient", occurrence: 0 };
  const base = run([failed], [peer, transient]);
  const head = run([failed, peer, transient]);
  const error = await confirmFailures(base, head, async side => {
    if (side === "base") throw new BudgetExhausted("transient baseline confirmation deadline");
    return run([failed, peer], [transient]);
  }).catch(error => error);
  const ending = comparatorEnding(error);
  expect(ending.code).toBe(1);
  expect(ending.line).toContain("NEW example.test.ts: target");
  expect(ending.line).toContain("transient baseline confirmation deadline");
});

test("a complete whole-file retry replaces the earlier duplicate inventory", () => {
  const firstFailure = { ...assertion, occurrence: 1, registration: "same", registrationFingerprint: "table", sourceLine: 9 };
  const firstPass = { ...assertion, occurrence: 0, registration: "same", registrationFingerprint: "table", sourceLine: 9 };
  const retryFailure = { ...assertion, occurrence: 0, registration: "same", registrationFingerprint: "table", sourceLine: 9 };
  const retryPass = { ...assertion, occurrence: 1, registration: "same", registrationFingerprint: "table", sourceLine: 9 };
  const first = run([firstFailure], [firstPass]);
  const retry = run([retryFailure], [retryPass]);
  const head = retry;
  const baseline = mergeFileRetry(first, retry);
  const verdict = compareTests(baseline, head);
  expect(verdict.introduced).toEqual([]);
  expect(verdict.preexisting).toEqual([retryFailure]);
});

test("a complete head failure survives recovery of an incomplete baseline and clears only after paired confirmation", async () => {
  const failed = { ...assertion, registration: "row", registrationFingerprint: "mapping", sourceLine: 9 };
  const passed = { ...failed };
  const firstBase: TestRun = { failures: [], passed: [], completed: [], incomplete: { [assertion.file]: "before registration" }, elapsedMs: 0 };
  const retriedBase = run([], [passed]);
  const firstHead = run([failed]);
  const retriedHead: TestRun = { failures: [], passed: [], skipped: [passed], completed: [assertion.file], elapsedMs: 0 };
  const baseline = mergeFileRetry(firstBase, retriedBase);
  const head = mergeFileRetry(firstHead, retriedHead, { preserveCompleteFailures: true });
  expect(head.failures).toEqual([failed]);
  expect(head.skipped).toEqual([]);
  const verdict = await confirmFailures(baseline, head, () => run([], [passed]));
  expect(verdict.introduced).toEqual([]);
  expect(verdict.flaky).toEqual([failed]);
});

test("baseline recovery keeps a different named same-line head failure", async () => {
  const first: TestSite = { ...assertion, name: "first", registration: "shared line", registrationFingerprint: "first call", sourceLine: 9 };
  const second: TestSite = { ...assertion, name: "second", registration: "shared line", registrationFingerprint: "second call", sourceLine: 9 };
  const firstBase: TestRun = { failures: [], passed: [], completed: [], incomplete: { [assertion.file]: "partial baseline" }, elapsedMs: 0 };
  const retriedBase: TestRun = { failures: [], passed: [first, second], completed: [assertion.file], elapsedMs: 0 };
  const firstHead: TestRun = { failures: [first], passed: [second], completed: [assertion.file], elapsedMs: 0 };
  const retriedHead: TestRun = { failures: [second], passed: [first], completed: [assertion.file], elapsedMs: 0 };
  const base = mergeFileRetry(firstBase, retriedBase);
  const head = mergeFileRetry(firstHead, retriedHead, { preserveCompleteFailures: true });
  expect(head.failures.map(site => site.name)).toEqual(["first", "second"]);
  const verdict = await confirmFailures(base, head, () => ({ failures: [], passed: [first], skipped: [second],
    completed: [assertion.file], elapsedMs: 0 }));
  expect(verdict.flaky.map(site => site.name)).toContain("first");
  expect(verdict.introduced.map(site => site.name)).toContain("second");
});

test("duplicate confirmation keeps each unmatched row diagnostic across equal-count rounds", async () => {
  const row = (occurrence: number, provenance: string): TestSite => ({ ...assertion, name: "same name", occurrence, provenance,
    registration: "shared", registrationFingerprint: "rows", sourceLine: 9, ambiguous: true });
  const primary = row(0, "primary failure");
  const secondary = row(1, "secondary failure");
  const tertiary = row(2, "tertiary failure");
  const transient = { ...assertion, name: "transient", occurrence: 0 };
  const base = run([primary], [row(1, "passing secondary"), row(2, "passing tertiary"), transient]);
  const head = run([primary, secondary, transient], [row(2, "passing tertiary")]);
  let round = 0;
  const verdict = await confirmFailures(base, head, side => {
    if (side === "base") return base;
    round++;
    const current = round === 1 ? tertiary : row(1, "fourth failure");
    return current.occurrence === 1
      ? run([primary, current], [row(2, "passing tertiary"), transient])
      : run([primary, current], [row(1, "passing secondary"), transient]);
  });
  const diagnostics = verdict.introduced.map(site => site.provenance);
  expect(diagnostics).toContain("secondary failure");
  expect(diagnostics).toContain("tertiary failure");
});

test("same duplicate row retains each distinct diagnostic observed during confirmation", async () => {
  const row = (occurrence: number, provenance: string): TestSite => ({ ...assertion, name: "same name", occurrence, provenance,
    registration: "shared", registrationFingerprint: "rows", sourceLine: 9, ambiguous: true });
  const primary = row(0, "primary failure");
  const secondary = row(1, "secondary pass");
  const trigger: TestSite = { ...assertion, name: "ordinary trigger" };
  const base = run([primary], [secondary, trigger]);
  const head = run([primary, row(1, "secondary offline"), trigger]);
  let round = 0;
  const verdict = await confirmFailures(base, head, side => {
    if (side === "base") return base;
    round++;
    return run([primary, row(1, "secondary timed out"), trigger]);
  });
  const diagnostics = verdict.introduced.map(site => site.provenance);
  expect(diagnostics).toContain("secondary offline");
  expect(diagnostics).toContain("secondary timed out");
  expect(diagnostics.filter(value => value === "secondary timed out")).toHaveLength(1);
  expect(round).toBe(FLAKY_RERUNS);
});

test.each(["base", "head", "both", "neither"] as const)("paired workers overlap and retain refusals when %s sides exhaust their budget", async budgetSide => {
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const entered: string[] = [];
  let settled = false;
  const outcome = confirmFailures(green, red, async side => {
    entered.push(side);
    await held;
    if (side === budgetSide || budgetSide === "both") throw new BudgetExhausted(`${side} deadline`);
    throw new Error(`${side} cleanup refusal`);
  }).then(() => { throw new Error("unexpected comparator pass"); }, error => { settled = true; return error; });
  try {
    await Promise.resolve();
    expect(entered).toEqual(["base", "head"]);
    expect(settled).toBe(false);
  } finally { release(); }
  const ending = comparatorEnding(await outcome);
  expect(ending.code).toBe(budgetSide === "both" ? 75 : 1);
  for (const side of ["base", "head"]) {
    const deadline = side === budgetSide || budgetSide === "both";
    if (budgetSide !== "both" || side === "base") expect(ending.line).toContain(`${side} ${deadline ? "deadline" : "cleanup refusal"}`);
  }
});

test.each(["base", "head"] as const)("a file abort on the completed peer survives the %s deadline", async budgetSide => {
  const abort: TestSite = { ...assertion, kind: "error", name: "<runner error> cleanup refusal" };
  const error = await confirmFailures(green, red, async side => {
    if (side === budgetSide) throw new BudgetExhausted(`${side} deadline`);
    return { ...run([abort]), completed: [] };
  }).catch(error => error);
  const ending = comparatorEnding(error);
  expect(ending.code).toBe(1);
  expect(ending.line).toContain("cleanup refusal");
  expect(ending.line).toContain(`${budgetSide} deadline`);
});

test("a deadline without a candidate diagnostic match in progress remains retryable", async () => {
  const diagnostic: TestSite = { ...assertion, kind: "error", name: "<between-tests error> transient" };
  const error = await confirmFailures(green, run([diagnostic]), () => {
    throw new BudgetExhausted("diagnostic confirmation deadline");
  }).catch(error => error);
  expect(comparatorEnding(error).code).toBe(75);
});

test.each([true, false] as const)("a later deadline retains a diagnostic only when its provenance is unmatched: %s", async matched => {
  const diagnostic: TestSite = { ...assertion, kind: "error", name: "<hook error> shared tail", provenance: "at sourceFault (<checkout>/example.test.ts:8:2)" };
  const otherOrigin = { ...diagnostic, provenance: "at unrelatedFault (<checkout>/example.test.ts:18:2)" };
  let headRounds = 0;
  const error = await confirmFailures(green, red, side => {
    if (side === "base") return run([matched ? diagnostic : otherOrigin], [assertion]);
    if (++headRounds === 1) return run([assertion, diagnostic]);
    throw new BudgetExhausted("confirmation deadline");
  }).catch(error => error);
  const ending = comparatorEnding(error);
  expect(ending.code).toBe(1);
  expect(ending.line).toContain("NEW example.test.ts: target");
  expect(ending.line.includes("<hook error> shared tail")).toBe(!matched);
});

test("an extra candidate diagnostic occurrence remains a refusal after a peer deadline", async () => {
  const diagnostic: TestSite = { ...assertion, kind: "error", name: "<hook error> shared detail" };
  const base = run([diagnostic], [assertion]);
  const head = run([assertion, diagnostic]);
  const error = await confirmFailures(base, head, side => {
    if (side === "base") throw new BudgetExhausted("sibling deadline");
    return run([assertion, diagnostic, diagnostic]);
  }).catch(error => error);
  expect(comparatorEnding(error).code).toBe(1);
  expect(comparatorEnding(error).line).toContain("NEW example.test.ts: <hook error> shared detail");
});

// One comparator process runs within this wall-clock bound, so the CPU
// admission waits it credits stay inside it. A clock jump past the rerun
// budget by this bound plus the one injected wait exhausts it on any load.
const DRIVER_TIMEOUT_MS = 30_000;
const CREDITED_WAIT_MS = 10_000;
processTest.each(["deadline", "completed", "no retry refusal", "pre-existing retry refusal"] as const)("diagnostic retry assertions keep their verdict across comparator processes: %s", mode => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "retry-assertion-runs");
  // The comparator's clock excludes CPU admission waits credited to its own
  // ledger. The first head rerun credits a queue wait to every ledger the
  // comparator opened, as a loaded runner's admissions do, so the clock jump
  // below must still exhaust the rerun budget whatever the admissions credit.
  const callerLedgers: string[] = JSON.parse(f.env.LLV_CPU_WAIT_ROOTS ?? "[]");
  const scheduled = `import { test, expect, describe } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const marker = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(run));
if (side === "head" && run === 2) {
  const caller = ${JSON.stringify(callerLedgers)};
  const ledgers = (JSON.parse(process.env.LLV_CPU_WAIT_ROOTS ?? "[]") as string[]).filter(root => !caller.includes(root));
  const end = Date.now();
  for (const root of ledgers) writeFileSync(join(root, randomUUID() + ".json"), JSON.stringify({ start: end - ${CREDITED_WAIT_MS}, end, closed: true }));
  writeFileSync(${JSON.stringify(marker)} + "-credited", String(ledgers.length));
}
test("A initial assertion", () => expect(side === "base" || run > 2).toBe(true));
test("B retry regression", () => expect(side === "base"
  ? ${JSON.stringify(mode)} !== "pre-existing retry refusal"
  : run !== 2 || ${JSON.stringify(mode)} === "no retry refusal").toBe(true));
describe("diagnostic", () => { if (side === "head" && run === 1) throw new Error("E initial diagnostic"); });`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Diagnostic retry assertion schedule");
  const base = f.git("rev-parse", "HEAD");
  const driver = path.join(f.dir, "driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding, FLAKY_BUDGET_MS } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(root, "src/lib/pipelines/publication.ts"))};
// Only the comparator clock advances. The real test processes complete their
// reports and cleanup before the next whole-file sample is denied admission.
// The comparator subtracts credited CPU admission waits from this clock, so
// the jump clears the budget by more than any wait one run can credit.
let now = 0;
Object.defineProperty(performance, "now", { value: () => now });
try {
  const result = await touchedTests(${JSON.stringify(f.dir)}, ${JSON.stringify(base)}, ["example.test.ts"], { log: line => {
    console.log(line);
    if (${JSON.stringify(mode)} !== "completed" && line.startsWith("touched-tests: head rerun file ")) now = FLAKY_BUDGET_MS + ${DRIVER_TIMEOUT_MS + CREDITED_WAIT_MS} + 1;
  } });
  console.log("retryable=false"); process.exitCode = result.introduced.length ? 1 : 0;
} catch (error) { const ending = comparatorEnding(error); console.log(ending.line); console.log("retryable=" + publicationDeadlineOnly(ending.line)); process.exitCode = ending.code; }`);
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const side of ["base", "head", "credited"]) writeFileSync(marker + "-" + side, "0");
    const outcome = spawnSync(process.execPath, [driver], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: DRIVER_TIMEOUT_MS });
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(1);
    expect(outcome.stdout).toContain("retryable=false");
    expect(outcome.stdout).toContain("touched-tests: head rerun file example.test.ts:");
    expect(Number(readFileSync(marker + "-credited", "utf8"))).toBeGreaterThan(0);
    if (mode === "deadline" || mode === "completed") expect(outcome.stdout).toContain("NEW example.test.ts: B retry regression");
    else expect(outcome.stdout).not.toContain("NEW example.test.ts: B retry regression");
    expect(outcome.stdout).toContain("NEW example.test.ts: <between-tests error>");
    if (mode !== "completed") {
      expect(outcome.stdout).toContain("flaky rerun budget");
      expect(readFileSync(marker + "-head", "utf8")).toBe("2");
      expect(outcome.stdout).toContain("NEW example.test.ts: A initial assertion");
    }
    // The schedule becomes green in a fresh process; it cannot undo the
    // established refusal or turn that refusal into an automatic retry.
    writeFileSync(marker + "-head", "2");
    const next = cliAt(f, base);
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.stdout).toContain("green head; no baseline checkout or sample needed");
  }
});

test.each(["base", "head"] as const)("diagnostic retry assertions retain later %s exit causes", async failingSide => {
  const initial: TestSite = { file: "example.test.ts", suite: "", name: "A initial assertion", kind: "test", occurrence: 0 };
  const added: TestSite = { ...initial, suite: "contract", name: "B retry regression" };
  const diagnostic: TestSite = { ...initial, name: "<between-tests error> transient", kind: "error" };
  const base: TestRun = { failures: [], passed: [initial, added], completed: [initial.file], elapsedMs: 0 };
  const head: TestRun = { ...base, failures: [initial, diagnostic], passed: [added] };
  for (const cause of [new BudgetExhausted("confirmation deadline"), new Error("confirmation cancelled"),
    new Error("ownership refused"), new Error("cleanup refused")]) {
    const error = await confirmFailures(base, head, (side, sites) => {
      if (sites.some(site => site.kind === "error")) return side === "base" ? base : { ...head, failures: [initial, added], passed: [] };
      if (side === failingSide) throw cause;
      return side === "base" ? base : { ...head, failures: [initial], passed: [added] };
    }).catch(error => error);
    const ending = comparatorEnding(error);
    expect(ending.code).toBe(1);
    expect(ending.line).toContain(cause.message);
    expect(ending.line).toContain("NEW example.test.ts: contract > B retry regression");
    expect(ending.line).toContain("NEW example.test.ts: A initial assertion");
  }
});

processTest("the shared retry deadline blocks before another child starts", async () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "example.test.ts"), source(false));
  let clock: ReturnType<typeof spyOn> | undefined;
  try {
    await expect(touchedTests(f.dir, f.base, ["./example.test.ts"], { env: f.env, log: line => {
      if (line.startsWith("touched-tests: baseline run ")) {
        // The budget starts at zero, then advances past the shared deadline.
        clock = spyOn(performance, "now").mockReturnValueOnce(0).mockReturnValue(FLAKY_BUDGET_MS + 1);
      }
    } })).rejects.toThrow("flaky rerun budget");
  } finally { clock?.mockRestore(); }
});

processTest("a whole-file confirmation that exceeds its file budget retains the runner verdict", async () => {
  const f = scheduledFixture([], [1, 2, 3, 4]);
  writeFileSync(path.join(f.dir, "example.test.ts"), `${scheduledSource(f.marker, [], [1, 2, 3, 4])}
if (side === "head" && run > 1) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);`);
  const error = await touchedTests(f.dir, f.git("rev-parse", "HEAD"), ["./example.test.ts"], {
    env: f.env, log: () => {}, budgets: { fileMs: 5000, runMs: 60000 },
  }).catch(error => error);
  const ending = comparatorEnding(error);
  expect(ending.code).toBe(75);
  expect(ending.line).toContain("no verdict");
}, 30000);

processTest("an owned file deadline retries an assertion printed before JUnit exists", async () => {
  const f = fixture(source(true));
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import { basename } from "node:path";
const base = basename(process.cwd()) === "baseline";
test("branch-only assertion", () => expect(base).toBe(true));
test("wait for the owned deadline", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30000));`);
  const base = f.git("rev-parse", "HEAD");
  const lines: string[] = [];
  const result = await touchedTests(f.dir, base, ["./example.test.ts"], {
    env: f.env, log: line => lines.push(line), budgets: { fileMs: 5000, runMs: 60000 },
  });
  expect(result.introduced).toEqual([]);
  expect(result.preexisting).toEqual([]);
  expect(lines.join("\n")).toContain("warning: example.test.ts remained incomplete");
}, 60000);
