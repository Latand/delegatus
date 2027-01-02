import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolatedEnvironment } from "./local-gate";

type Step = {
  name?: string;
  id?: string;
  uses?: string;
  run?: string;
  if?: string;
  env?: Record<string, string>;
  "working-directory"?: string;
  "timeout-minutes"?: number;
  "continue-on-error"?: boolean;
  with?: Record<string, string>;
};
type Job = { if?: string; steps: Step[] };
const names = ["privacy-publication", "privacy-tracker-audit"];
const workflows = names.map((name) => {
  const source = readFileSync(join(import.meta.dir, "..", ".github/workflows", `${name}.yml`), "utf8");
  return Bun.YAML.parse(source) as {
    // Bun 1.3's YAML 1.1 parser resolves unquoted `on` to `true`; Bun 1.4 keeps it as a string.
    on?: { schedule?: { cron: string }[]; push?: { branches: string[] } };
    true?: { schedule?: { cron: string }[]; push?: { branches: string[] } };
    jobs: Record<string, Job>;
  };
});
const jobs = workflows.map((workflow, index) => workflow.jobs[names[index]!]!);
const step = (job: Job, name: string) => job.steps.find((entry) => entry.name === name)!;

// Execute the publication suffix with GitHub's step timeout, continue-on-error
// and original-outcome warning semantics. The CLI double supplies independent
// baseline, scanner and candidate verdicts without repository or network calls.
function runPublication(extra: Record<string, string> = {}, budget = "240s") {
  const root = mkdtempSync(join(tmpdir(), "privacy-repair-workflow-"));
  try {
    const log = join(root, "calls");
    for (const directory of ["trusted", "candidate"]) {
      mkdirSync(join(root, directory, "scripts"), { recursive: true });
      writeFileSync(join(root, directory, "scripts/privacy-fixture.test.ts"), "");
    }
    mkdirSync(join(root, "trusted/node_modules"));
    writeFileSync(join(root, "bun"), `#!/bin/bash
directory="$(basename "$PWD")"
printf '%s:%s\\n' "$directory" "$1" >> "$CALL_LOG"
if [[ "$1" == test && "$STALL_DIRECTORY" == "$directory" ]]; then exec sleep 30; fi
case "$directory:$1" in
  trusted:test) exit "$BASELINE_EXIT" ;;
  trusted:scripts/privacy-publication-gate.ts) exit "$SCAN_EXIT" ;;
  candidate:test) exit "$CANDIDATE_EXIT" ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    const job = jobs[0]!;
    const baseline = step(job, "Verify privacy gate behavior");
    const warning = step(job, "Report trusted privacy self-test failure");
    expect(baseline.id).toBe("trusted-tests");
    expect(baseline["continue-on-error"]).toBe(true);
    expect(warning.if).toBe("steps.trusted-tests.outcome == 'failure'");
    const first = job.steps.indexOf(baseline);
    let baselineCode = 0;
    let code = 0;
    let text = "";
    for (const entry of job.steps.slice(first)) {
      if (entry.id === "privacy-scope") continue;
      if (entry === warning && baselineCode === 0) continue;
      // Only the wall-clock duration changes in timeout controls.
      const command = ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", entry.run!.replace("240s", budget)];
      // A local timeout supplies the runner's step deadline. The candidate's
      // shell still enforces its own timeout exactly as the workflow declares.
      if (entry === baseline) command.unshift("timeout", "--kill-after=5s", budget === "240s" ? `${entry["timeout-minutes"]}m` : budget);
      const result = Bun.spawnSync(command, {
        cwd: join(root, entry["working-directory"]!),
        env: { ...process.env, PATH: `${root}:${process.env.PATH}`, GITHUB_EVENT_NAME: "pull_request", CALL_LOG: log, BASELINE_EXIT: "1", SCAN_EXIT: "0", CANDIDATE_EXIT: "0", STALL_DIRECTORY: "", ...extra },
        stdout: "pipe", stderr: "pipe",
      });
      text += result.stdout.toString() + result.stderr.toString();
      code = result.exitCode;
      if (entry === baseline) baselineCode = code;
      if (code !== 0 && entry["continue-on-error"]) { code = 0; continue; }
      if (code !== 0) break;
    }
    return { code, baselineCode, text, calls: readFileSync(log, "utf8").trim().split("\n") };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("a repair candidate reaches trusted inspection and passes despite red main self-tests", () => {
  const result = runPublication();
  expect(result.code).toBe(0);
  expect(result.baselineCode).toBe(1);
  expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts", "candidate:test"]);
  expect(result.text).toContain("::warning title=Trusted privacy self-tests::");
});

test("a green baseline completes publication without a baseline warning", () => {
  const result = runPublication({ BASELINE_EXIT: "0" });
  expect(result.code).toBe(0);
  expect(result.baselineCode).toBe(0);
  expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts", "candidate:test"]);
  expect(result.text).not.toContain("::warning");
});

test("trusted inspection refusal blocks publication and candidate execution despite red baseline", () => {
  const scan = step(jobs[0]!, "Scan changed publication surfaces, commit messages and the merge boundary");
  expect(scan["working-directory"]).toBe("trusted");
  expect(scan["continue-on-error"]).toBeUndefined();
  expect(scan.if).toBeUndefined();
  expect(scan.run).toContain("--repository ../candidate --require-known-values --check-commits");
  for (const exit of ["1", "78"]) {
    const result = runPublication({ SCAN_EXIT: exit });
    expect(result.code).toBe(Number(exit));
    expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts"]);
  }
});

test("candidate self-test failure still blocks publication after a red baseline", () => {
  const candidate = step(jobs[0]!, "Verify candidate privacy gate behavior within budget");
  expect(candidate["continue-on-error"]).toBeUndefined();
  expect(candidate.if).toBe("steps.privacy-scope.outputs.run == 'true'");
  const result = runPublication({ CANDIDATE_EXIT: "1" });
  expect(result.code).toBe(1);
  expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts", "candidate:test"]);
});

test("a stalled baseline is diagnosed before inspection and candidate tests proceed", () => {
  const result = runPublication({ STALL_DIRECTORY: "trusted" }, "1s");
  expect(result.code).toBe(0);
  expect(result.text).toContain("::warning title=Trusted privacy self-tests::");
  expect(result.baselineCode).toBe(124);
  expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts", "candidate:test"]);
});

test("a stalled candidate still refuses publication after a red baseline", () => {
  const result = runPublication({ STALL_DIRECTORY: "candidate" }, "1s");
  expect(result.code).toBe(124);
  expect(result.calls).toEqual(["trusted:test", "trusted:scripts/privacy-publication-gate.ts", "candidate:test"]);
});

test("candidate privacy tests run last with a failing time budget", () => {
  const job = jobs[0]!;
  const trusted = step(job, "Verify privacy gate behavior");
  expect(trusted["working-directory"]).toBe("trusted");
  expect(trusted["timeout-minutes"]).toBe(3);
  expect(trusted.run).toBe("bun test scripts/privacy-*.test.ts");
  const candidate = step(job, "Verify candidate privacy gate behavior within budget");
  expect(job.steps.at(-1)).toBe(candidate);
  expect(candidate["working-directory"]).toBe("candidate");
  expect(candidate["timeout-minutes"]).toBe(5);
  expect(candidate.run).toContain("timeout --kill-after=5s 240s bun test scripts/privacy-*.test.ts");
  const root = mkdtempSync(join(tmpdir(), "privacy-candidate-budget-"));
  try {
    // Drive the actual shell with a short budget and a stalled test process.
    mkdirSync(join(root, "trusted/node_modules"), { recursive: true });
    mkdirSync(join(root, "candidate"));
    writeFileSync(join(root, "bun"), "#!/bin/sh\nexec sleep 30\n", { mode: 0o755 });
    const result = Bun.spawnSync(["bash", "-e", "-c", candidate.run!.replace("240s", "0.1s")], {
      cwd: join(root, "candidate"),
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      stdout: "pipe", stderr: "pipe",
    });
    expect(result.exitCode).toBe(124);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nightly runs the complete default-branch suite and propagates its exit status", () => {
  const publication = workflows[0]!;
  const trigger = publication.on ?? publication.true;
  expect(trigger?.schedule?.[0]?.cron).toBe("31 2 * * *");
  const nightly = publication.jobs["nightly-privacy-self-tests"]!;
  expect(nightly.if).toBe("github.event_name == 'schedule'");
  expect(nightly.steps.at(-1)?.run).toBe("bun test scripts/privacy-*.test.ts");
  expect(nightly.steps.at(-1)?.["continue-on-error"]).toBeUndefined();
  const tracker = workflows[1]!;
  expect((tracker.on ?? tracker.true)?.push?.branches).toEqual(["main"]);
  expect(step(jobs[1]!, "Audit public tracker surfaces").if).toBe("github.event_name != 'push'");
  expect(step(jobs[0]!, "Check out candidate as inspection input").with?.ref)
    .toBe("${{ github.event_name == 'pull_request' && github.event.pull_request.head.sha || github.sha }}");
});

const integrityFailure = "error: Integrity check failed for tarball: fixture";
test.each([
  { name: "success on the first attempt", firstError: "", retryError: "", attempts: 1, code: 0 },
  { name: "recovery from an integrity failure", firstError: integrityFailure, retryError: "", attempts: 2, code: 0 },
  { name: "persistent integrity failure", firstError: integrityFailure, retryError: integrityFailure, attempts: 2, code: 23 },
  { name: "an unrelated install failure", firstError: "error: install script failed", retryError: "", attempts: 1, code: 17 },
  { name: "a frozen lockfile mismatch", firstError: integrityFailure + "\nerror: lockfile had changes, but lockfile is frozen", retryError: "", attempts: 1, code: 17 },
])("tracker dependency install handles $name", ({ firstError, retryError, attempts, code }) => {
  const root = mkdtempSync(join(tmpdir(), "privacy-tracker-install-"));
  try {
    const install = step(jobs[1]!, "Install trusted dependencies");
    const env = isolatedEnvironment(join(root, "env"), process.env);
    const originalCache = join(root, "original-cache");
    mkdirSync(originalCache);
    writeFileSync(join(originalCache, "marker"), "original data");
    const calls = join(root, "calls");
    writeFileSync(join(root, "bun"), `#!/bin/bash -eu
[[ "$#" == 2 && "$1" == install && "$2" == --frozen-lockfile ]]
if [[ -f "$CALLS" ]]; then
  [[ ! -e "$BUN_INSTALL_CACHE_DIR" ]]
  mkdir "$BUN_INSTALL_CACHE_DIR"
  diagnostic="$RETRY_ERROR"
  failure_status=23
else
  diagnostic="$FIRST_ERROR"
  failure_status=17
fi
printf '%s\\n' "$BUN_INSTALL_CACHE_DIR" >> "$CALLS"
if [[ -n "$diagnostic" ]]; then
  printf '%s\\n' "$diagnostic" >&2
  exit "$failure_status"
fi
`, { mode: 0o755 });
    const result = Bun.spawnSync(["bash", "--noprofile", "--norc", "-eo", "pipefail", "-c", install.run!], {
      cwd: root,
      env: {
        ...env, PATH: `${root}:${env.PATH}`, BUN_INSTALL_CACHE_DIR: originalCache,
        CALLS: calls, FIRST_ERROR: firstError, RETRY_ERROR: retryError,
      },
      stdout: "pipe", stderr: "pipe",
    });
    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(code);
    const caches = readFileSync(calls, "utf8").trimEnd().split("\n");
    expect(caches).toHaveLength(attempts);
    expect(caches[0]).toBe(originalCache);
    expect(readFileSync(join(originalCache, "marker"), "utf8")).toBe("original data");
    if (firstError) expect(stderr).toContain(firstError);
    if (attempts === 2) {
      expect(caches[1]).toStartWith(env.TMPDIR + "/");
      expect(existsSync(caches[1]!)).toBe(false);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("PR self-tests use the trusted import closure and workflow changes while inspection always runs", () => {
  const job = jobs[0]!;
  expect(step(job, "Verify privacy gate behavior").if).toBe("steps.privacy-scope.outputs.run == 'true'");
  const scope = step(job, "Scope candidate privacy self-tests with trusted code");
  expect(scope.if).toBe("github.event_name != 'push'");
  expect(scope["working-directory"]).toBe("trusted");
  expect(job.steps.indexOf(scope)).toBeLessThan(job.steps.indexOf(step(job, "Verify privacy gate behavior")));
  expect(step(job, "Scan changed publication surfaces, commit messages and the merge boundary").if).toBeUndefined();
  const root = mkdtempSync(join(tmpdir(), "privacy-scope-workflow-"));
  try {
    const env = isolatedEnvironment(join(root, "env"), process.env);
    const git = (...args: string[]) => {
      const result = Bun.spawnSync(["git", ...args], { cwd: join(root, "candidate"), env: { ...env, GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test", GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" } });
      expect(result.exitCode, result.stderr.toString() + result.stdout.toString()).toBe(0); return result.stdout.toString().trim();
    };
    mkdirSync(join(root, "candidate/scripts"), { recursive: true });
    mkdirSync(join(root, "candidate/src/components"), { recursive: true });
    mkdirSync(join(root, "candidate/.github/workflows"), { recursive: true });
    writeFileSync(join(root, "candidate/scripts/privacy-fixture.test.ts"), 'import "./fixture-rule";');
    writeFileSync(join(root, "candidate/scripts/fixture-rule.ts"), "export const value = true;");
    writeFileSync(join(root, "candidate/test-preload.ts"), "// trusted test preload\n");
    writeFileSync(join(root, "candidate/scripts/preload-helper.ts"), "export const value = true;\n");
    writeFileSync(join(root, "candidate/bunfig.toml"), '[test]\npreload = ["./test-preload.ts"]\n');
    writeFileSync(join(root, "candidate/tsconfig.json"), "{}\n");
    writeFileSync(join(root, "candidate/package.json"), "{}\n");
    writeFileSync(join(root, "candidate/bun.lock"), "{}\n");
    git("init", "-b", "main"); git("config", "core.hooksPath", "/dev/null"); git("add", "."); git("commit", "-m", "scope baseline");
    const base = git("rev-parse", "HEAD");
    const clone = Bun.spawnSync(["git", "clone", "--quiet", join(root, "candidate"), join(root, "trusted")], { env });
    expect(clone.exitCode).toBe(0);
    mkdirSync(join(root, "trusted/scripts"), { recursive: true });
    mkdirSync(join(root, "trusted/src"), { recursive: true });
    writeFileSync(join(root, "trusted/scripts/ci-platform-scope.ts"), readFileSync(join(import.meta.dir, "ci-platform-scope.ts")));
    mkdirSync(join(root, "trusted/node_modules"));
    writeFileSync(join(root, "trusted/test-preload.ts"), 'import "./scripts/preload-helper";\n');
    writeFileSync(join(root, "trusted/scripts/preload-helper.ts"), "export const value = true;\n");
    // A release sees the result on the main push. Its scan covers the commit
    // that just landed even when the protected ref already points at that tip.
    git("commit", "--allow-empty", "-m", "landed change");
    const landed = git("rev-parse", "HEAD");
    const resolveBase = step(job, "Resolve current protected base");
    for (const [event, expected] of [["push", base], ["pull_request", landed]] as const) {
      const environmentFile = join(root, "resolved-" + event);
      const resolved = Bun.spawnSync(["bash", "-e", "-c", resolveBase.run!], {
        cwd: join(root, "trusted"), env: { ...env, PRIVACY_BASE_REF: "main", PUSH_BEFORE: base, GITHUB_EVENT_NAME: event, GITHUB_ENV: environmentFile },
      });
      expect(resolved.exitCode, resolved.stderr.toString()).toBe(0);
      expect(readFileSync(environmentFile, "utf8")).toBe("PRIVACY_BASE_SHA=" + expected + "\n");
    }
    for (const [file, expected] of [["src/components/fixture.ts", false], ["scripts/fixture-rule.ts", true], ["scripts/privacy-new.test.ts", true], ["scripts/privacy-fixture.json", true], ["scripts/generate-privacy-sample.ts", true], [".github/workflows/privacy-tracker-audit.yml", true], [".github/workflows/privacy-publication.yml", true], ["test-preload.ts", true], ["scripts/preload-helper.ts", true], ["bunfig.toml", true], ["tsconfig.json", true], ["package.json", true], ["bun.lock", true]]) {
      git("checkout", "--detach", base);
      mkdirSync(join(root, "candidate", file as string, ".."), { recursive: true });
      writeFileSync(join(root, "candidate", file as string), "// changed fixture\n"); git("add", "."); git("commit", "-m", "scope change");
      const output = join(root, "output"); writeFileSync(output, "");
      const result = Bun.spawnSync(["bash", "-e", "-c", scope.run!], { cwd: join(root, "trusted"), env: { ...env, PRIVACY_BASE_SHA: base, GITHUB_OUTPUT: output } });
      expect(result.exitCode, result.stderr.toString()).toBe(0);
      expect(readFileSync(output, "utf8")).toBe(`run=${expected}\n`);

      if (file === "test-preload.ts") {
        writeFileSync(join(root, "candidate/test-preload.ts"), 'throw new Error("broken privacy preload");\n');
        git("add", "."); git("commit", "--amend", "--no-edit");
        writeFileSync(output, "");
        const preloadScope = Bun.spawnSync(["bash", "-e", "-c", scope.run!], { cwd: join(root, "trusted"), env: { ...env, PRIVACY_BASE_SHA: base, GITHUB_OUTPUT: output } });
        expect(preloadScope.exitCode, preloadScope.stderr.toString()).toBe(0);
        expect(readFileSync(output, "utf8")).toBe("run=true\n");
        const candidate = step(jobs[0]!, "Verify candidate privacy gate behavior within budget");
        const candidateRun = Bun.spawnSync(["bash", "-e", "-c", candidate.run!], { cwd: join(root, "candidate"), env, stdout: "pipe", stderr: "pipe" });
        expect(candidateRun.exitCode).not.toBe(0);
        expect(candidateRun.stderr.toString()).toContain("broken privacy preload");
      }
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});


// Run the actual guard against committed fixtures; candidate files are data.
for (const [index, job] of jobs.entries()) {
  test(`${names[index]} refuses mixed privacy changes and allows isolated repairs`, () => {
    const root = mkdtempSync(join(tmpdir(), "privacy-change-isolation-"));
    try {
      const env = isolatedEnvironment(join(root, "env"), process.env);
      const trusted = index === 0 ? join(root, "trusted") : root;
      const candidate = join(root, "candidate");
      mkdirSync(trusted, { recursive: true });
      mkdirSync(candidate, { recursive: true });
      const git = (...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: candidate, env: {
          ...env, GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
          GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
        }, stdout: "pipe", stderr: "pipe" });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString().trim();
      };
      git("init", "-b", "main"); git("config", "core.hooksPath", "/dev/null");
      writeFileSync(join(candidate, "README.md"), "fixture\n");
      git("add", "."); git("commit", "-m", "baseline");
      const base = git("rev-parse", "HEAD");
      const cases: [string[], number][] = [
        [[".github/workflows/privacy-publication.yml"], 0],
        [[".github/workflows/privacy-tracker-audit.yml", ".github/workflows/dependabot-lockfile.yml", "scripts/privacy-fixture.test.ts"], 0],
        [["scripts/privacy-publication-gate.ts", "src/lib/privacy/mailbox.ts"], 0],
        [["scripts/generate-privacy-known-value-fingerprints.ts"], 0],
        [["src/product.ts"], 0],
        [[".github/workflows/privacy-publication.yml", "src/product.ts"], 1],
        [[".github/workflows/privacy-tracker-audit.yml", "README.md"], 1],
        [["scripts/privacy-publication-gate.ts", "src/product.ts"], 1],
        [["src/lib/privacy/mailbox.ts", "src/product.ts"], 1],
        [["src/lib/environmentIsolation.ts", "src/product.ts"], 1],
      ];
      const guard = step(job, "Refuse mixed privacy repairs");
      // Review and review-comment events also carry a PR and must run the guard.
      expect(guard.if).toBe("github.event.pull_request != null");
      if (index === 1) expect(step(job, "Check out candidate as inspection input").if).toBe(guard.if);
      for (const [files, expected] of cases) {
        git("checkout", "--detach", base);
        for (const file of files) {
          mkdirSync(join(candidate, file, ".."), { recursive: true });
          // Executing a candidate file would fail even an allowed repair.
          writeFileSync(join(candidate, file), 'throw new Error("candidate must not execute");\n');
        }
        git("add", "."); git("commit", "-m", "change fixture");
        const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", guard.run!], {
          cwd: trusted, env: { ...env, PRIVACY_BASE_SHA: base }, stdout: "pipe", stderr: "pipe",
        });
        expect(result.exitCode, `${files.join(", ")}: ${result.stderr}`).toBe(expected);
        if (expected === 1) expect(result.stderr.toString()).toContain("separate PR");
      }
      for (const missing of [undefined, "", "missing-base", "0".repeat(40)]) {
        const unavailable = Bun.spawnSync(["bash", "-e", "-c", guard.run!], {
          cwd: trusted, env: { ...env, PRIVACY_BASE_SHA: missing }, stdout: "pipe", stderr: "pipe",
        });
        expect(unavailable.exitCode, `base ${missing}`).toBe(1);
        expect(unavailable.stderr.toString()).toContain("Unable to compare");
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  // GitHub can keep an old base commit on a pull request. Main changes a privacy
  // file after that commit, and again between the steps of the running job.
  test(`${names[index]} charges a pull request only with its own changes against current main`, () => {
    const root = mkdtempSync(join(tmpdir(), "privacy-current-base-"));
    try {
      const env = { ...isolatedEnvironment(join(root, "env"), process.env),
        GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
        GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" };
      const origin = join(root, "origin");
      mkdirSync(origin);
      const git = (cwd: string, ...args: string[]) => {
        const result = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
        expect(result.exitCode, result.stderr.toString()).toBe(0);
        return result.stdout.toString().trim();
      };
      const commit = (branch: string, file: string, text: string) => {
        git(origin, "checkout", "--quiet", branch);
        mkdirSync(join(origin, file, ".."), { recursive: true });
        writeFileSync(join(origin, file), text);
        git(origin, "add", "."); git(origin, "commit", "--quiet", "-m", `${branch}: ${file}`);
      };
      git(origin, "init", "--quiet", "-b", "main"); git(origin, "config", "core.hooksPath", "/dev/null");
      git(origin, "commit", "--quiet", "--allow-empty", "-m", "baseline");
      commit("main", "scripts/privacy-slot.ts", "// first\n");
      const recorded = git(origin, "rev-parse", "HEAD");
      const cases: { branch: string; files: string[]; merged: boolean; baseRef?: string; refusal?: string }[] = [
        { branch: "product-merged", files: ["src/product.ts"], merged: true },
        { branch: "product-behind", files: ["src/product.ts"], merged: false },
        { branch: "repair-merged", files: ["scripts/privacy-own.ts"], merged: true },
        { branch: "mixed-merged", files: ["src/product.ts", "scripts/privacy-own.ts"], merged: true, refusal: "separate PR" },
        { branch: "mixed-behind", files: ["src/product.ts", "scripts/privacy-own.ts"], merged: false, refusal: "separate PR" },
        { branch: "deleted-base", files: ["src/product.ts"], merged: true, baseRef: "deleted", refusal: "couldn't find remote ref" },
      ];
      for (const { branch, files } of cases) {
        git(origin, "branch", branch, recorded);
        for (const file of files) commit(branch, file, "// own change\n");
      }
      commit("main", "scripts/privacy-slot.ts", "// second\n");
      for (const { branch, merged } of cases) {
        if (merged) { git(origin, "checkout", "--quiet", branch); git(origin, "merge", "--quiet", "--no-edit", "main"); }
      }

      const resolution = job.steps.findIndex(entry => entry.name === "Resolve current protected base");
      const inspected = job.steps.findIndex(entry => entry.name === "Check out candidate as inspection input");
      const guard = job.steps.findIndex(entry => entry.name === "Refuse mixed privacy repairs");
      for (const { branch, baseRef = "main", refusal } of cases) {
        const workspace = join(root, branch);
        const trusted = index === 0 ? join(workspace, "trusted") : workspace;
        const head = git(origin, "rev-parse", branch);
        // The two checkouts fetch every branch, as their fetch-depth of 0 does.
        git(root, "clone", "--quiet", "--branch", "main", origin, trusted);
        const environmentFile = join(root, `${branch}-environment`);
        writeFileSync(environmentFile, "");
        let result: { exitCode: number; stderr: Buffer } | undefined;
        for (const position of [resolution, inspected, guard].filter(entry => entry >= 0).sort((a, b) => a - b)) {
          commit("main", "scripts/privacy-slot.ts", `// before step ${position} of ${branch}\n`);
          if (position === inspected) {
            git(root, "clone", "--quiet", "--no-checkout", origin, join(workspace, "candidate"));
            git(join(workspace, "candidate"), "checkout", "--quiet", "--detach", head);
            continue;
          }
          const current = job.steps[position]!;
          const values = Object.fromEntries(Object.entries(current.env ?? {}).map(([name, expression]) => {
            if (expression.includes("github.event.pull_request.base.ref")) return [name, baseRef];
            if (expression.includes("github.event.pull_request.base.sha")) return [name, recorded];
            if (expression.includes("github.event.before")) return [name, ""];
            throw new Error(`no fixture value for ${name}`);
          }));
          const exported = Object.fromEntries(readFileSync(environmentFile, "utf8").split("\n").filter(Boolean)
            .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)]));
          result = Bun.spawnSync(["bash", "-e", "-c", current.run!], {
            cwd: trusted, stdout: "pipe", stderr: "pipe",
            env: { ...env, ...exported, ...values, GITHUB_EVENT_NAME: "pull_request", GITHUB_ENV: environmentFile },
          });
          if (result.exitCode !== 0) break;
        }
        const stderr = result!.stderr.toString();
        if (refusal) {
          expect(result!.exitCode, branch).not.toBe(0);
          expect(stderr, branch).toContain(refusal);
        } else expect(result!.exitCode, `${branch}: ${stderr}`).toBe(0);
      }
      // The audit also runs without a pull request, where there is no base to read.
      if (index === 1) expect(job.steps[resolution]!.if).toBe(job.steps[guard]!.if);
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);

  // A pull request that merged a sibling branch before the sibling landed shares
  // two merge bases with main. Git diffs against the newer of them, so each of
  // the two takes that place in turn.
  test(`${names[index]} reads every merge base a pull request shares with main`, () => {
    const root = mkdtempSync(join(tmpdir(), "privacy-merge-bases-"));
    try {
      const env = { ...isolatedEnvironment(join(root, "env"), process.env),
        GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
        GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" };
      const guard = step(job, "Refuse mixed privacy repairs");
      const gate = "scripts/privacy-gate.ts";
      for (const newest of ["sibling", "main"]) {
        const trusted = index === 0 ? join(root, newest, "trusted") : join(root, newest);
        const candidate = join(root, newest, "candidate");
        mkdirSync(trusted, { recursive: true }); mkdirSync(candidate, { recursive: true });
        let clock = 1_700_000_000;
        const git = (...args: string[]) => {
          const date = `${clock += 60} +0000`;
          const result = Bun.spawnSync(["git", ...args], { cwd: candidate, stdout: "pipe", stderr: "pipe",
            env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
          expect(result.exitCode, `git ${args.join(" ")}: ${result.stderr}`).toBe(0);
          return result.stdout.toString().trim();
        };
        const commit = (branch: string, files: Record<string, string>) => {
          git("checkout", "--quiet", branch);
          for (const [file, text] of Object.entries(files)) {
            mkdirSync(join(candidate, file, ".."), { recursive: true });
            writeFileSync(join(candidate, file), text);
          }
          git("add", "."); git("commit", "--quiet", "-m", `${branch} change`);
          return git("rev-parse", "HEAD");
        };
        const merge = (branch: string, other: string) => {
          git("checkout", "--quiet", branch); git("merge", "--quiet", "--no-ff", "--no-edit", other);
        };
        git("init", "--quiet", "-b", "main"); git("config", "core.hooksPath", "/dev/null");
        git("commit", "--quiet", "--allow-empty", "-m", "baseline");
        commit("main", { [gate]: "// first\n", "src/product.ts": "// first\n" });
        git("branch", "sibling");
        const landed: Record<string, string> = {};
        for (const branch of newest === "sibling" ? ["main", "sibling"] : ["sibling", "main"]) {
          landed[branch] = commit(branch, branch === "main" ? { [gate]: "// second\n" } : { "src/sibling.ts": "// own\n" });
        }
        git("branch", "pull", landed.main!); merge("pull", landed.sibling!);
        const cases: { branch: string; files: Record<string, string>; refusal?: string }[] = [
          { branch: "product", files: { "src/product.ts": "// own\n" } },
          { branch: "repair", files: { [gate]: "// own\n" } },
          { branch: "revert", files: { [gate]: "// first\n" } },
          { branch: "revert-mixed", files: { [gate]: "// first\n", "src/product.ts": "// own\n" }, refusal: "separate PR" },
          { branch: "repair-mixed", files: { [gate]: "// own\n", "src/product.ts": "// own\n" }, refusal: "separate PR" },
        ];
        for (const { branch, files } of cases) { git("branch", branch, "pull"); commit(branch, files); }
        merge("sibling", "main"); merge("main", "sibling");
        const base = git("rev-parse", "main");
        // A branch with no history in common has no merge base at all.
        git("checkout", "--quiet", "--orphan", "unrelated"); git("commit", "--quiet", "-m", "unrelated");
        for (const { branch, refusal } of [...cases, { branch: "unrelated", refusal: "Unable to compare" }]) {
          git("checkout", "--quiet", "--detach", branch);
          if (branch !== "unrelated") {
            expect(git("merge-base", "--all", base, "HEAD").split("\n").sort()).toEqual(Object.values(landed).sort());
            expect(git("merge-base", base, "HEAD")).toBe(landed[newest]!);
          }
          const result = Bun.spawnSync(["bash", "-e", "-c", guard.run!], {
            cwd: trusted, env: { ...env, PRIVACY_BASE_SHA: base }, stdout: "pipe", stderr: "pipe",
          });
          const label = `${branch}, newest ${newest}: ${result.stderr}`;
          expect(result.exitCode, label).toBe(refusal ? 1 : 0);
          if (refusal) expect(result.stderr.toString(), label).toContain(refusal);
        }
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  }, 30_000);
}

const dependabot = Bun.YAML.parse(readFileSync(join(import.meta.dir, "../.github/workflows/dependabot-lockfile.yml"), "utf8")) as {
  on?: Record<string, unknown>; true?: Record<string, unknown>; jobs: Record<string, Job>;
  concurrency: { group: string; "cancel-in-progress": boolean };
};
const refresh = dependabot.jobs["refresh-lockfile"]!;

function followupFixture() {
  const repo = "fixture/project";
  const sha = "a".repeat(40);
  const pr = { state: "open", user: { login: "dependabot[bot]", type: "Bot" },
    base: { repo: { full_name: repo }, ref: "main" }, head: { repo: { full_name: repo }, ref: "dependabot/npm/package", sha } };
  const event = { repository: { default_branch: "main" }, workflow_run: {
    path: ".github/workflows/privacy-publication.yml", event: "pull_request", conclusion: "success",
    actor: { login: "dependabot[bot]" }, head_repository: { full_name: repo },
    head_sha: sha, head_branch: pr.head.ref, pull_requests: [{ number: 7 }],
  } };
  const branch = { protected: false, commit: { sha } };
  return { repo, sha, pr, event, branch };
}
type FollowupFixture = ReturnType<typeof followupFixture>;

function dependabotProbe(mutate: (event: FollowupFixture["event"], pr: FollowupFixture["pr"], branch: FollowupFixture["branch"]) => void = () => {}, final = false, apiFailure = false) {
  const root = mkdtempSync(join(tmpdir(), "privacy-dependabot-followup-"));
  try {
    const { repo, sha, pr, event, branch } = followupFixture();
    mutate(event, pr, branch);
    for (const [name, value] of [["event", event], ["pr", pr], ["branch", branch]]) writeFileSync(join(root, `${name}.json`), JSON.stringify(value));
    writeFileSync(join(root, "gh"), `#!/bin/bash
if [[ "$API_FAILURE" == 1 ]]; then exit 1; fi
case "$2" in
  repos/*/pulls/*) cat "$FIXTURE_ROOT/pr.json" ;;
  repos/*/branches/*) cat "$FIXTURE_ROOT/branch.json" ;;
  users/*) echo 42 ;;
  *) exit 99 ;;
esac
`, { mode: 0o755 });
    writeFileSync(join(root, "git"), '#!/bin/bash\nprintf "%s\\n" "$*" >> "$FIXTURE_ROOT/git-calls"\n', { mode: 0o755 });
    const output = join(root, "output"); writeFileSync(output, "");
    const result = Bun.spawnSync(["bash", "-e", "-o", "pipefail", "-c", step(refresh,
      final ? "Commit the refreshed lockfile" : "Validate the triggering run and current pull request").run!], {
      cwd: root, env: { ...isolatedEnvironment(join(root, "env"), process.env), PATH: `${root}:${process.env.PATH}`,
        FIXTURE_ROOT: root, GITHUB_EVENT_PATH: join(root, "event.json"), GITHUB_OUTPUT: output,
        GITHUB_REPOSITORY: repo, GITHUB_SERVER_URL: "https://github.com", HEAD_SHA: sha,
        HEAD_REF: "dependabot/npm/package", BASE_REF: "main", PR_NUMBER: "7", API_FAILURE: apiFailure ? "1" : "0" },
      stdout: "pipe", stderr: "pipe",
    });
    return { code: result.exitCode, output: readFileSync(output, "utf8"),
      calls: Bun.file(join(root, "git-calls")).size ? readFileSync(join(root, "git-calls"), "utf8") : "" };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

const followupRefusals: Array<[string, (event: FollowupFixture["event"], pr: FollowupFixture["pr"]) => void]> = [
  ["wrong trigger", event => { event.workflow_run.event = "workflow_dispatch"; }],
  ["failed privacy run", event => { event.workflow_run.conclusion = "failure"; }],
  ["different workflow", event => { event.workflow_run.path = ".github/workflows/other.yml"; }],
  ["forked source repository", event => { event.workflow_run.head_repository.full_name = "fixture/fork"; }],
  ["no associated PR", event => { event.workflow_run.pull_requests = []; }],
  ["multiple associated PRs", event => { event.workflow_run.pull_requests.push({ number: 8 }); }],
  ["closed PR", (_event, pr) => { pr.state = "closed"; }],
  ["maintainer-authored PR", (_event, pr) => { pr.user.login = "fixture"; }],
  ["fork PR", (_event, pr) => { pr.head.repo.full_name = "fixture/fork"; }],
  ["wrong bot branch", (_event, pr) => { pr.head.ref = "other"; }],
  ["stale PR head", (_event, pr) => { pr.head.sha = "b".repeat(40); }],
  ["wrong base branch", (_event, pr) => { pr.base.ref = "other"; }],
];

test("Dependabot follow-up admits a successful same-repository privacy run and its current bot PR", () => {
  expect(dependabot.concurrency.group).toBe("dependabot-lockfile-${{ github.event.workflow_run.head_sha }}");
  expect(dependabot.concurrency["cancel-in-progress"]).toBe(false);
  expect(dependabotProbe().output).toContain("ready=true");
  // A maintainer can reopen a bot-authored PR; the fresh PR author is authority.
  expect(dependabotProbe(e => { e.workflow_run.actor.login = "fixture"; }).output).toContain("ready=true");
});

test.each(followupRefusals)("Dependabot follow-up refuses %s before invoking Git", (_name, mutate) => {
  const result = dependabotProbe(mutate);
  expect(result.code).toBe(0); expect(result.output).toBe(""); expect(result.calls).toBe("");
});

test.each([
  ["a protected branch", (_event: FollowupFixture["event"], _pr: FollowupFixture["pr"], branch: FollowupFixture["branch"]) => { branch.protected = true; }],
  ["a branch that moved", (_event: FollowupFixture["event"], _pr: FollowupFixture["pr"], branch: FollowupFixture["branch"]) => { branch.commit.sha = "b".repeat(40); }],
] as const)("Dependabot follow-up reports %s as an API refusal", (_name, mutate) => {
  expect(dependabotProbe(mutate).code).toBe(1);
});

test("Dependabot follow-up reports an unavailable API", () => {
  expect(dependabotProbe(undefined, false, true).code).not.toBe(0);
});

test("Dependabot rechecks head and protection after resolution before committing or pushing", () => {
  const allowed = dependabotProbe(undefined, true);
  expect(allowed.code).toBe(0); expect(allowed.output).toBe("published=true\n");
  expect(allowed.calls).toContain("commit -m chore(deps): refresh bun.lock --only -- bun.lock");
  expect(allowed.calls).toContain("push origin HEAD:refs/heads/dependabot/npm/package");
  for (const mutate of [(_e: FollowupFixture["event"], p: FollowupFixture["pr"]) => { p.head.sha = "b".repeat(40); }, (_e: FollowupFixture["event"], p: FollowupFixture["pr"]) => { p.state = "closed"; }, (_e: FollowupFixture["event"], p: FollowupFixture["pr"]) => { p.base.ref = "other"; }]) {
    const refused = dependabotProbe(mutate, true);
    expect(refused.code).toBe(0); expect(refused.calls).toBe(""); expect(refused.output).toBe("");
  }
  for (const mutate of [(_e: FollowupFixture["event"], _p: FollowupFixture["pr"], b: FollowupFixture["branch"]) => { b.protected = true; }, (_e: FollowupFixture["event"], _p: FollowupFixture["pr"], b: FollowupFixture["branch"]) => { b.commit.sha = "b".repeat(40); }]) {
    const refused = dependabotProbe(mutate, true);
    expect(refused.code).toBe(1); expect(refused.calls).toBe("");
  }
  const failed = dependabotProbe(undefined, true, true);
  expect(failed.code).not.toBe(0); expect(failed.calls).toBe("");
});
