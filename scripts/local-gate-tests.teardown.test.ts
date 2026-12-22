import { comparatorEnding } from "./local-gate-tests";
import { readdirSync } from "node:fs";
import { canRunProcessFixtures, cliAt, expect, fixture, mkdirSync, path, processTest, readFileSync, root, source, spawnSync, test, touchedTests, writeFileSync } from "./local-gate-tests.fixture";

const serviceTest = test.skipIf(!canRunProcessFixtures || process.platform !== "linux"
  || spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status !== 0);

serviceTest("a delayed service start lets a file deadline complete owned cleanup", () => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "baseline-started");
  const serviceLog = path.join(f.scratch, "baseline-service.log");
  writeFileSync(path.join(f.dir, "example.test.ts"), `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("contract", () => {
  process.on("SIGTERM", () => {});
  writeFileSync(${JSON.stringify(marker)}, "started");
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60000);
});`);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Slow service baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"),
    'import { test, expect } from "bun:test"; test("contract", () => expect(false).toBe(true));');
  const launcher = path.join(f.dir, "systemd-run");
  writeFileSync(launcher, `#!/bin/bash
if [[ $PWD == */baseline ]]; then
  sleep 7
  "$REAL_SYSTEMD_RUN" "$@" 2>&1 | tee "$BASELINE_SERVICE_LOG"
  exit "\${PIPESTATUS[0]}"
fi
exec "$REAL_SYSTEMD_RUN" "$@"
`, { mode: 0o700 });
  const driver = path.join(f.dir, "driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(root, "src/lib/pipelines/publication.ts"))};
const lines: string[] = [];
const log = (line: string) => { lines.push(line); console.log(line); };
try { await touchedTests(${JSON.stringify(f.dir)}, ${JSON.stringify(base)}, ["example.test.ts"], { budgets: { fileMs: 8000, runMs: 60000 }, log }); }
catch (error) {
  const ending = comparatorEnding(error);
  log(ending.line);
  console.log("retryable=" + publicationDeadlineOnly(lines.join("\\n")));
  process.exitCode = ending.code;
}`);
  const result = spawnSync(process.execPath, [driver], { cwd: f.dir,
    env: { ...f.env, PATH: `${f.dir}${path.delimiter}${f.env.PATH}`,
      REAL_SYSTEMD_RUN: Bun.which("systemd-run")!, BASELINE_SERVICE_LOG: serviceLog },
    encoding: "utf8", timeout: 55_000 });
  expect(readFileSync(marker, "utf8")).toBe("started");
  expect(readFileSync(serviceLog, "utf8")).toContain("owned runner: deadline expired");
  expect(result.status, result.stdout + result.stderr).toBe(0);
  expect(result.stdout).toContain("warning: example.test.ts remained incomplete");
  expect(result.stdout).toContain("runner did not finish (124)");
  expect(result.stdout).not.toContain("surviving owned processes:");
}, 60_000);

serviceTest.each(["timeout first", "cleanup first", "only timeouts"] as const)("whole-file worker refusals survive comparator restarts: %s", mode => {
  const timeout = 'import { test } from "bun:test"; test("contract", () => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000));';
  const cleanup = `import { test } from "bun:test";
test("contract", async () => {
  const child = Bun.spawn([process.execPath, "-e", 'require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref(); process.exit(0)'], { stdout: "ignore", stderr: "ignore" });
  await child.exited;
  process.exit(0);
});`;
  const f = fixture(source(true));
  const files = ["a.test.ts", "b.test.ts"];
  const cleanupFile = mode === "cleanup first" ? files[0]! : files[1]!;
  for (const file of files) writeFileSync(path.join(f.dir, file), mode !== "only timeouts" && file === cleanupFile ? cleanup : timeout);
  f.git("add", "."); f.git("commit", "-m", "Baseline worker refusals");
  const base = f.git("rev-parse", "HEAD");
  for (const file of files) writeFileSync(path.join(f.dir, file), 'import { test, expect } from "bun:test"; test("contract", () => expect(false).toBe(true));');
  const driver = path.join(f.dir, "driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(root, "src/lib/pipelines/publication.ts"))};
const lines: string[] = [];
const log = (line: string) => { lines.push(line); console.log(line); };
try { await touchedTests(${JSON.stringify(f.dir)}, ${JSON.stringify(base)}, ${JSON.stringify(files)}, { budgets: { fileMs: 3500, runMs: 60000 }, log }); }
catch (error) { const ending = comparatorEnding(error); log(ending.line); console.log("retryable=" + publicationDeadlineOnly(lines.join("\\n"))); process.exitCode = ending.code; }`);
  // Restart the real comparator: no in-memory state may conceal a refusal on
  // the next publication attempt. The owned runners reap the fixture children.
  for (let attempt = 0; attempt < 2; attempt++) {
    const outcome = spawnSync(process.execPath, [driver], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 30000 });
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(mode === "only timeouts" ? 0 : 1);
    if (mode === "only timeouts") {
      expect(outcome.stdout).toContain("runner did not finish (124)");
      expect(outcome.stdout).toContain("warning: 2 files still incomplete after whole-file retry");
    }
    else {
      expect(outcome.stdout).toContain(`baseline: ${cleanupFile}:`);
      expect(outcome.stdout).toContain("retryable=false");
      expect(outcome.stdout).toContain("owned runner: surviving owned processes:");
      expect(outcome.stdout).toContain("gate error (blocking)");
    }
  }
}, 60000);

serviceTest.each(["head-only cleanup", "pre-existing cleanup", "no cleanup"] as const)("initial refusal precedence survives comparator restarts: %s", mode => {
  const f = fixture(source(true));
  const marker = path.join(f.scratch, "initial-refusal-runs");
  const scheduled = `import { test, expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const side = basename(process.cwd()) === "baseline" ? "base" : "head";
const marker = ${JSON.stringify(marker)} + "-" + side;
const run = existsSync(marker) ? Number(readFileSync(marker, "utf8")) + 1 : 1;
writeFileSync(marker, String(run));
test("contract", async () => {
  if (side === "head" && run === 2) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);
  if (run === 1 && (${JSON.stringify(mode)} === "pre-existing cleanup" || (${JSON.stringify(mode)} === "head-only cleanup" && side === "head"))) {
    const child = Bun.spawn([process.execPath, "-e", 'require("node:child_process").spawn("sleep", ["300"], { detached: true, stdio: "ignore" }).unref(); process.exit(0)'], { stdout: "ignore", stderr: "ignore" });
    await child.exited;
  }
  expect(side === "base" || run > 1).toBe(true);
});`;
  writeFileSync(path.join(f.dir, "example.test.ts"), scheduled);
  f.git("add", "example.test.ts"); f.git("commit", "-m", "Initial refusal baseline");
  const base = f.git("rev-parse", "HEAD");
  writeFileSync(path.join(f.dir, "example.test.ts"), `${scheduled}\n// reviewed head`);
  const driver = path.join(f.dir, "driver.ts");
  writeFileSync(driver, `import { touchedTests, comparatorEnding } from ${JSON.stringify(path.join(root, "scripts/local-gate-tests.ts"))};
import { publicationDeadlineOnly } from ${JSON.stringify(path.join(root, "src/lib/pipelines/publication.ts"))};
try { const result = await touchedTests(${JSON.stringify(f.dir)}, ${JSON.stringify(base)}, ["example.test.ts"], { budgets: { fileMs: 2500, runMs: 60000 } }); console.log("retryable=false"); process.exitCode = result.introduced.length ? 1 : 0; }
catch (error) { const ending = comparatorEnding(error); console.log(ending.line); console.log("retryable=" + publicationDeadlineOnly(ending.line)); process.exitCode = ending.code; }`);
  const invoke = () => spawnSync(process.execPath, [driver], { cwd: f.dir, env: f.env, encoding: "utf8", timeout: 30000 });
  for (let attempt = 0; attempt < 2; attempt++) {
    writeFileSync(marker + "-head", "0"); writeFileSync(marker + "-base", "0");
    const outcome = invoke();
    expect(outcome.status, outcome.stdout + outcome.stderr).toBe(mode === "no cleanup" ? 75 : 1);
    if (mode === "no cleanup") {
      expect(outcome.stdout).toContain("retryable=true");
      expect(outcome.stdout).toContain("runner did not finish (124)");
    } else {
      expect(outcome.stdout).toContain("NEW example.test.ts: <ownership error> owned runner: surviving owned processes:");
      expect(outcome.stdout).toContain("retryable=false");
      writeFileSync(marker + "-head", "2");
    }
    const next = invoke();
    expect(next.status, next.stdout + next.stderr).toBe(0);
    expect(next.stdout).toContain("green head; no baseline checkout or sample needed");
  }
}, 60000);

processTest("a baseline deadline retains a failure in an independent new file", async () => {
  const f = fixture('import { test } from "bun:test"; test("stall", async () => { await Bun.sleep(60_000); });');
  const failing = (name: string) => `import { expect, test } from "bun:test"; test("${name}", () => expect(false).toBe(true));`;
  writeFileSync(path.join(f.dir, "example.test.ts"), failing("stall"));
  writeFileSync(path.join(f.dir, "new.test.ts"), failing("independent assertion"));
  const output: string[] = [];
  let code = 0;
  try {
    const result = await touchedTests(f.dir, f.base, ["example.test.ts", "new.test.ts"], {
      env: f.env, budgets: { fileMs: 6000, runMs: 30_000 }, log: line => output.push(line),
    });
    code = result.introduced.length ? 1 : 0;
  } catch (error) {
    const ending = comparatorEnding(error);
    code = ending.code;
    output.push(ending.line);
  }
  expect(code, output.join("\n")).toBe(1);
  expect(output.join("\n")).toContain("NEW new.test.ts: independent assertion");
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
