import { canRunProcessFixtures, cliAt, cpSync, expect, fixture, gateTemporaryRoot, mkdirSync, mkdtempSync, path, processTest, readFileSync, rmSync, root, roots, source, spawnSync, symlinkSync, test, touchedTests, writeFileSync } from "./local-gate-tests.fixture";
import { readdirSync } from "node:fs";
import { DESCENDANT_TEST_ROOT_ENV, DESCENDANT_TEST_SLOTS_ENV, descendantTestSlots, effectiveTestRunnerCap, testRunnerCap } from "./gate-test-slots";


processTest.each(["green", "new failure", "incomplete"] as const)("the first head wave finishes within its reservation and retains the last verdict: %s", outcome => {
  const f = fixture(source(true));
  const firstWave = Math.min(3, descendantTestSlots(process.env), testRunnerCap(f.env.LLV_GATE_TEST_RUNNERS));
  f.env.LLV_GATE_TEST_RUNNERS = String(firstWave);
  const markers = path.join(f.scratch, "rendezvous"); mkdirSync(markers);
  const files = Array.from({ length: firstWave + 1 }, (_, index) => `${index}-sample.test.ts`);
  for (const [index, file] of files.slice(0, firstWave).entries()) writeFileSync(path.join(f.dir, file), `
import { test, expect } from "bun:test";
import { readdirSync, writeFileSync, readFileSync, renameSync } from "node:fs";
test("first wave uses distinct roots", async () => {
  const markers = ${JSON.stringify(markers)}, index = ${index};
  writeFileSync(markers + "/" + index + ".next", process.env.HOME!);
  renameSync(markers + "/" + index + ".next", markers + "/" + index + ".root");
  const until = Date.now() + 8000;
  while (readdirSync(markers).filter(f => f.endsWith(".root")).length < ${firstWave} && Date.now() < until) await Bun.sleep(20);
  const roots = readdirSync(markers).filter(f => f.endsWith(".root")).map(f => readFileSync(markers + "/" + f, "utf8"));
  expect(new Set(roots).size).toBe(${firstWave});
  writeFileSync(markers + "/" + index + ".done", "done");
}, 10000);`);
  const last = files[firstWave]!;
  writeFileSync(path.join(f.dir, last), 'import { test, expect } from "bun:test"; test("last verdict", () => expect(true).toBe(true));');
  f.git("add", ...files); f.git("commit", "-m", "parallel baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, last), outcome === "incomplete" ? "process.exit(0);" : `
import { test, expect } from "bun:test";
import { readdirSync } from "node:fs";
test("last verdict", () => {
  expect(readdirSync(${JSON.stringify(markers)}).filter(f => f.endsWith(".done")).length).toBeGreaterThan(0);
  expect(${outcome === "green"}).toBe(true);
});`);
  // Restart the real comparator: worker bounds and verdicts owe fresh evidence.
  for (let attempt = 0; attempt < 2; attempt++) {
    rmSync(markers, { recursive: true }); mkdirSync(markers);
    const result = cliAt(f, base, files);
    expect(result.status, result.stdout + result.stderr).toBe(outcome === "new failure" ? 1 : 0);
    expect(result.stdout).not.toContain("FLAKY");
    if (outcome === "green") expect(result.stdout).toContain("green head; no baseline checkout");
    else if (outcome === "incomplete") {
      expect(result.stdout).toContain(`warning: ${last} remained incomplete`);
      expect(result.stdout).not.toMatch(/^NEW /m);
    } else {
      expect(result.stdout).toContain(`NEW ${last}: last verdict`);
      expect(result.stdout).toContain("1 new failures, 0 pre-existing failures, 0 fixed, 0 removed/skipped, 0 flaky");
      expect(result.stdout).toContain("paired whole-file confirmation 3 rounds (maximum 3;");
    }
  }
}, 60_000);

processTest("a comparison started in a stage keeps one base checkout at a time and leaves none", () => {
  const f = fixture(source(true));
  const seen = path.join(f.scratch, "seen"); mkdirSync(seen);
  const files = ["a.test.ts", "b.test.ts", "c.test.ts"];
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
  // Three files, sampled first and again in every confirmation round.
  expect(counts.length).toBeGreaterThan(files.length);
  expect(new Set(counts)).toEqual(new Set(["1"]));
  expect(readdirSync(scratch).filter(name => name.startsWith("delegatus-test-comparison-"))).toEqual([]);
}, 60_000);

test("whole-file baseline samples preserve the verdict with one worker", () => {
  const f = fixture(source(true));
  f.env.LLV_GATE_TEST_RUNNERS = "1";
  const markers = path.join(f.scratch, "baseline-roots"); mkdirSync(markers);
  const files = ["whole.test.ts", "assertions.test.ts"];
  const recordRoot = (name: string) => `appendFileSync(${JSON.stringify(path.join(markers, name))}, process.env.HOME + "\\n");`;
  const imports = 'import { test } from "bun:test"; import { appendFileSync } from "node:fs";';
  writeFileSync(path.join(f.dir, files[0]!), `${imports}
test("whole baseline", () => { ${recordRoot("whole")} });`);
  writeFileSync(path.join(f.dir, files[1]!), `${imports}
test("selected assertion", () => { ${recordRoot("assertions")} });
test("baseline-only assertion", () => { throw new Error("record the whole file"); });`);
  f.git("add", ...files); f.git("commit", "-m", "whole-file baseline samples");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, files[0]!), "process.exit(0);");
  writeFileSync(path.join(f.dir, files[1]!), 'import { test, expect } from "bun:test"; test("selected assertion", () => expect(false).toBe(true));');
  let run = () => cliAt(f, base, files);
  if (!canRunProcessFixtures) {
    // At cap one the test itself holds the only live runner slot. Exercise
    // the same comparison and report parsing with deterministic file reports.
    delete f.env[DESCENDANT_TEST_ROOT_ENV];
    delete f.env[DESCENDANT_TEST_SLOTS_ENV];
    const preload = path.join(f.scratch, "fixture-reports.ts");
    writeFileSync(preload, `
import { appendFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
Bun.spawn = ({ cmd, cwd, env }) => {
  const index = cmd.indexOf("test");
  if (index < 0 || !cmd.includes("--capture-command")) throw new Error("unexpected fixture runner command");
  const file = basename(cmd[index + 1]), baseline = basename(cwd) === "baseline";
  const assertions = file === "assertions.test.ts";
  const failed = '<failure message="fixture failure"/>';
  const row = (name, failure = "") => '<testcase file="' + file + '" name="' + name + '">' + failure + '</testcase>';
  if (baseline) appendFileSync(join(${JSON.stringify(markers)}, assertions ? "assertions" : "whole"), env.HOME + "\\n");
  const rows = assertions
    ? row("selected assertion", baseline ? "" : failed) + (baseline ? row("baseline-only assertion", failed) : "")
    : baseline ? row("whole baseline") : "";
  if (rows) {
    const report = cmd.find(arg => arg.startsWith("--reporter-outfile=")).split("=")[1];
    const count = baseline && assertions ? 2 : 1;
    writeFileSync(report, '<testsuites tests="' + count + '" failures="' + Number(assertions) + '"><testsuite>' + rows + '</testsuite></testsuites>');
  }
  writeFileSync(env.LLV_OWNED_RUN_COMPLETION_RECEIPT, env.LLV_OWNED_RUN_COMPLETION_TOKEN);
  return { signalCode: null, exited: Promise.resolve(assertions ? 1 : 0) };
};
`);
    run = () => spawnSync(process.execPath, ["--preload", preload, path.join(root, "scripts/local-gate-tests.ts"),
      "--base", base, ...files], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 30_000 });
  }
  for (let attempt = 0; attempt < 2; attempt++) {
    rmSync(markers, { recursive: true }); mkdirSync(markers);
    const result = run();
    expect(result.status, result.stdout + result.stderr).toBe(1);
    expect(result.stdout).toContain("baseline selected 2 files with 1 file workers");
    const homes = ["whole", "assertions"].flatMap(name => readFileSync(path.join(markers, name), "utf8").trim().split("\n"));
    expect(homes.length).toBeGreaterThan(2);
    expect(new Set(homes).size).toBe(homes.length);
    expect(result.stdout).toContain("warning: whole.test.ts remained incomplete");
    expect(result.stdout).toContain("NEW assertions.test.ts: selected assertion");
    expect(result.stdout).toContain("1 new failures, 0 pre-existing failures, 0 fixed, 1 removed/skipped, 0 flaky");
    expect(result.stdout).toContain("paired whole-file confirmation 3 rounds (maximum 3;");
    expect(result.stdout).toContain("REMOVED/SKIPPED assertions.test.ts: baseline-only assertion");
  }
});

processTest("a still-incomplete main sample warns about the unjudged head assertion", async () => {
  const f = fixture("process.exit(0);");
  writeFileSync(path.join(f.dir, "example.test.ts"), source(false));
  expect((await f.run()).introduced).toEqual([]);
  expect(f.logs.join("\n")).toContain("warning: example.test.ts remained incomplete");
});

processTest("an unrelated candidate diagnostic cannot excuse a persistent aborted baseline", async () => {
  const f = fixture("console.error('base-only abort'); process.exit(2);");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
const marker = ${JSON.stringify(path.join(f.scratch, "head-sample"))};
const first = !existsSync(marker); writeFileSync(marker, "seen");
test("initialization diagnostic", () => expect(first).toBe(false));`);
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  const output = result.stdout + result.stderr;
  expect(output).toMatch(/baseline: example\.test\.ts: incomplete runner has no matching incomplete head evidence|baseline: example\.test\.ts: runner did not finish/);
  expect(output).not.toContain("FLAKY example.test.ts");
  expect(output).not.toContain("FIXED example.test.ts");
});

processTest("each baseline confirmation starts from the pinned tree after a test mutates tracked config", () => {
  const f = fixture(`import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
const config = "./tracked-config.json";
test("read then poison config", () => {
  const value = JSON.parse(readFileSync(config, "utf8")).value;
  writeFileSync(config, JSON.stringify({ value: "invalid" }));
  expect(value).toBe("valid");
});`);
  writeFileSync(path.join(f.dir, "tracked-config.json"), '{"value":"valid"}');
  f.git("add", "tracked-config.json"); f.git("commit", "-m", "tracked config");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "tracked-config.json"), '{"value":"invalid"}');
  const result = cliAt(f, base);
  expect(result.status, result.stdout + result.stderr).toBe(1);
  expect(result.stdout).toContain("NEW example.test.ts: read then poison config");
  expect(result.stdout).not.toContain("PRE-EXISTING");
});

processTest("a red branch samples just the failing files on the base", async () => {
  const f = fixture('import { test, expect } from "bun:test"; test("red", () => expect(false).toBe(true)); test("unrelated", () => {});');
  writeFileSync(path.join(f.dir, "good.test.ts"), "process.exit(0);");
  f.git("add", "good.test.ts"); f.git("commit", "-m", "broken unrelated baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "good.test.ts"), source(true));
  const result = await touchedTests(f.dir, base, ["good.test.ts", "example.test.ts"], { env: f.env, log: line => f.logs.push(line) });
  expect(result.preexisting).toHaveLength(1); expect(result.introduced).toHaveLength(0);
  expect(f.logs.join("\n")).toContain("1 failing file(s)");
});


processTest("a base failure needs two matching fresh observations before a later process reuses it", () => {
  const markerRoot = mkdtempSync(path.join(gateTemporaryRoot(), "gate-base-cache-")); roots.push(markerRoot);
  const marker = path.join(markerRoot, "samples");
  const f = fixture(`import { test, expect } from "bun:test"; import { appendFileSync } from "node:fs";
    import { basename } from "node:path"; appendFileSync(${JSON.stringify(marker)}, basename(process.cwd()) === "baseline" ? "base\\n" : "head\\n");
    test("stable old failure", () => expect(false).toBe(true));`);
  const samples = () => readFileSync(marker, "utf8").trim().split("\n").filter(line => line === "base").length;
  const run = () => {
    const cli = cliAt(f, f.base); expect(cli.status, cli.stderr).toBe(0);
    expect(cli.stdout).toContain("PRE-EXISTING example.test.ts: stable old failure"); return cli.stdout;
  };
  run(); expect(samples()).toBe(1);
  run(); expect(samples()).toBe(2);
  expect(run()).toContain("reused baseline"); expect(samples()).toBe(2);
  f.git("commit", "--allow-empty", "-m", "new base");
  const other = cliAt(f, f.git("rev-parse", "HEAD")); expect(other.status).toBe(0); expect(samples()).toBe(3);
});


processTest("baseline cache keeps the whole-file key across head changes and misses on dependencies and origin", () => {
  const f = fixture(`import { test, expect } from "bun:test";
    test("first old", () => expect(false).toBe(true)); test("second old", () => expect(false).toBe(true));`);
  const run = () => { const cli = cliAt(f, f.base); expect(cli.status, cli.stderr).toBe(0); return cli.stdout; };
  run(); run(); expect(run()).toContain("reused baseline");
  writeFileSync(path.join(f.dir, "example.test.ts"), 'import { test, expect } from "bun:test"; test("first old", () => expect(false).toBe(true));');
  expect(run()).toContain("reused baseline");
  writeFileSync(path.join(f.dir, "package.json"), '{"name":"changed-input"}');
  expect(run()).not.toContain("reused baseline"); run(); expect(run()).toContain("reused baseline");
  f.git("remote", "set-url", "origin", "https://example.invalid/another.git");
  expect(run()).not.toContain("reused baseline");
});

processTest("a warm baseline retains skipped duplicate registrations when the failing case changes", () => {
  const f = fixture("");
  const enabled = path.join(f.scratch, "enable-other-registration");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test, expect } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
const switched = basename(process.cwd()) !== "baseline" && existsSync(${JSON.stringify(enabled)});
if (!switched) test("same endpoint", () => expect("first").toBe("ready"));
test.skipIf(!switched)("same endpoint", () => expect("second").toBe("ready"));`);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Duplicate registration with a skip");
  const base = f.git("rev-parse", "HEAD");
  const run = (status: number) => {
    const result = cliAt(f, base);
    expect(result.status, result.stdout + result.stderr).toBe(status);
    return result.stdout;
  };
  run(0); run(0);
  writeFileSync(enabled, "");
  const warm = run(1);
  expect(warm).toContain("reused baseline");
  expect(warm).toContain("1 new failures, 0 pre-existing failures");
  expect(warm).not.toContain("paired whole-file confirmation");
}, 30_000);

processTest("two disagreeing base observations never certify a failure", () => {
  const markerRoot = mkdtempSync(path.join(gateTemporaryRoot(), "gate-base-mixed-")); roots.push(markerRoot);
  const marker = path.join(markerRoot, "count");
  const f = fixture(`import { test, expect } from "bun:test"; import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { basename } from "node:path";
    const isBase = basename(process.cwd()) === "baseline";
    const count = isBase && existsSync(${JSON.stringify(marker)}) ? Number(readFileSync(${JSON.stringify(marker)}, "utf8")) : 0;
    if (isBase) writeFileSync(${JSON.stringify(marker)}, String(count + 1));
    test("changing old failure", () => expect(isBase && count % 2 === 1).toBe(true));`);
  for (let index = 0; index < 3; index++) {
    const cli = cliAt(f, f.base); expect(cli.status, cli.stdout + cli.stderr).toBe(0);
    expect(cli.stdout).not.toContain("reused baseline");
  }
});

processTest("reproduced failures in an unchanged file skip confirmation despite different diagnostics", () => {
  const f = fixture(`import { test } from "bun:test";
import { basename } from "node:path";
for (const name of ["admission", "deployment authority", "rollback retry"]) {
  test(name, () => { throw new Error(basename(process.cwd()) + " observation"); });
}`);
  expect(f.git("diff", f.base, "--", "example.test.ts")).toBe("");
  const result = cliAt(f, f.base);
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout.match(/^PRE-EXISTING example\.test\.ts:/gm)).toHaveLength(3);
  expect(result.stdout).not.toContain("paired whole-file confirmation");
});

processTest("a verified baseline file survives the comparison ceiling and a different phase allowance", () => {
  const markerRoot = mkdtempSync(path.join(gateTemporaryRoot(), "gate-baseline-ceiling-")); roots.push(markerRoot);
  const marker = path.join(markerRoot, "baseline-samples");
  const hold = path.join(markerRoot, "hold"), release = path.join(markerRoot, "release");
  const f = fixture(`import { test } from "bun:test";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
test("sampled failure", () => {
  const side = basename(process.cwd());
  const marker = ${JSON.stringify(marker)};
  if (side === "baseline") appendFileSync(marker, "base\\n");
  throw new Error(side + " observation " + (existsSync(marker) ? readFileSync(marker, "utf8").length : 0));
});`);
  const files = ["example.test.ts", "later-a.test.ts", "later-b.test.ts", "later-c.test.ts"];
  for (const file of files.slice(1)) writeFileSync(path.join(f.dir, file), `import { test } from "bun:test";
import { existsSync } from "node:fs";
import { basename } from "node:path";
test("other failure", async () => {
  if (basename(process.cwd()) === "baseline" && existsSync(${JSON.stringify(hold)})) {
    while (!existsSync(${JSON.stringify(release)})) await Bun.sleep(10);
  }
  throw new Error("other baseline failure");
});`);
  f.git("add", ...files); f.git("commit", "-m", "Baseline phase fixture");
  const base = f.git("rev-parse", "HEAD");
  const driver = path.join(markerRoot, "compare.ts");
  writeFileSync(driver, `import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
const mode = process.argv[2], cutoff = mode === "cutoff";
const cache = ".git/delegatus-gate/baselines";
let clock = 0;
if (cutoff) {
  writeFileSync(${JSON.stringify(hold)}, "");
  Object.defineProperty(performance, "now", { value: () => clock });
}
try {
  const verdict = await touchedTests(process.cwd(), ${JSON.stringify(base)}, cutoff ? ${JSON.stringify(files)} : ["example.test.ts"], {
    budgets: { fileMs: 300000, runMs: cutoff ? 3000000 : mode === "warm" ? 600000 : 900000 },
    log(line) {
      console.log(line);
      if (!cutoff || !line.startsWith("touched-tests: baseline file example.test.ts:")) return;
      try {
        const confirmed = existsSync(cache) && readdirSync(cache).some(name => {
          const entry = JSON.parse(readFileSync(cache + "/" + name, "utf8")).value;
          return entry.confirmed && entry.run.completed[0] === "example.test.ts";
        });
        console.log("checkpoint sealed before phase finished: " + confirmed);
      } finally {
        clock = 41 * 60_000;
        writeFileSync(${JSON.stringify(release)}, "");
      }
    },
  });
  process.exitCode = verdict.introduced.length ? 1 : 0;
} catch (error) {
  const ending = comparatorEnding(error);
  console.error(ending.line);
  process.exitCode = ending.code;
}`);
  const run = (mode: "seed" | "cutoff" | "warm") => spawnSync(process.execPath, [driver, mode], {
    cwd: f.dir, env: f.env, encoding: "utf8", timeout: 35000,
  });
  const seed = run("seed");
  expect(seed.status, seed.stdout + seed.stderr).toBe(0);
  const cutoff = run("cutoff");
  expect(cutoff.status, cutoff.stdout + cutoff.stderr).toBe(75);
  expect(cutoff.stdout).toContain("checkpoint sealed before phase finished: true");
  const firstWave = Math.min(effectiveTestRunnerCap(f.env), 3);
  const unjudgedFiles = cutoff.stdout.split("\n").filter(line => line.startsWith("touched-tests: unjudged baseline file "));
  expect(unjudgedFiles).toEqual(files.slice(firstWave).map(file =>
    `touched-tests: unjudged baseline file ${file}; budget exhausted before a complete sample`));
  const warm = run("warm");
  expect(warm.status, warm.stdout + warm.stderr).toBe(0);
  expect(warm.stdout).toContain("reused baseline for example.test.ts");
  expect(readFileSync(marker, "utf8")).toBe("base\nbase\n");
});

processTest("a comparator source change invalidates confirmed baseline evidence across processes", () => {
  const f = fixture(source(false));
  const tool = path.join(f.dir, "tool"), scripts = path.join(tool, "scripts");
  cpSync(path.join(root, "scripts"), scripts, { recursive: true });
  for (const file of ["src", "node_modules", "tsconfig.json", "test-preload.ts", "bunfig.toml"])
    symlinkSync(path.join(root, file), path.join(tool, file), ["src", "node_modules"].includes(file) ? "dir" : "file");
  const comparator = path.join(scripts, "local-gate-tests.ts");
  const run = () => {
    const result = spawnSync(process.execPath, [comparator, "--base", f.base, "./example.test.ts"], { cwd: f.dir, env: f.env, encoding: "utf8" });
    expect(result.status, result.stdout + result.stderr).toBe(0); return result.stdout;
  };
  run(); run(); expect(run()).toContain("reused baseline");
  writeFileSync(comparator, readFileSync(comparator, "utf8") + "\n// Changed comparator input.\n");
  expect(run()).not.toContain("reused baseline");
});
