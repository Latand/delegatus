import { afterEach, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isolatedEnvironment } from "./local-gate";
import { fixtureCheckAdmissionEnv } from "./local-gate.fixture";
import { effectiveTestRunnerCap } from "./gate-test-slots";

const canRunProcessFixtures = effectiveTestRunnerCap(process.env) > 0;
export const processTest = test.skipIf(!canRunProcessFixtures);
export const serviceTest = test.skipIf(!canRunProcessFixtures || process.platform !== "linux"
  || spawnSync("systemctl", ["--user", "show-environment"], { stdio: "ignore" }).status !== 0);

export function checkpointFixtures() {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
  return () => fixture(roots);
}

function fixture(roots: string[]) {
  const root = mkdtempSync(path.join(tmpdir(), "gate-head-checkpoint-")); roots.push(root);
  const repo = path.join(root, "repo"); mkdirSync(repo);
  const env = isolatedEnvironment(path.join(root, "environment"), process.env);
  Object.assign(env, fixtureCheckAdmissionEnv(repo), { LLV_GATE_LOCK_DIR: path.join(root, "cpu-gate"),
    GIT_AUTHOR_NAME: "Fixture", GIT_COMMITTER_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid" });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  git("init", "-b", "main"); git("config", "core.hooksPath", "/dev/null");
  git("remote", "add", "origin", "https://example.invalid/fixture.git");
  const marker = path.join(root, "samples.txt");
  const source = (name: string, interrupted = false) => `import { test, expect } from "bun:test";
import { appendFileSync } from "node:fs";
appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(name + "\n")});
test("fixture contract", () => { ${interrupted ? "process.exit(124);" : "expect(1).toBe(1);"} });\n`;
  writeFileSync(path.join(repo, "a.test.ts"), source("a"));
  git("add", "."); git("commit", "-m", "Baseline");
  const base = git("rev-parse", "HEAD"); git("update-ref", "refs/remotes/origin/main", base);
  writeFileSync(path.join(repo, "b.test.ts"), source("b", true));
  git("add", "."); git("commit", "-m", "Add incomplete check fixture");
  const run = (extra: Partial<NodeJS.ProcessEnv> = {}, cwd = repo, comparison = base) => {
    const result = spawnSync(process.execPath, [path.join(import.meta.dir, "local-gate-tests.ts"), "--base", comparison, "./a.test.ts", "./b.test.ts"],
      { cwd, env: { ...env, ...extra }, encoding: "utf8", timeout: 30_000 });
    return { status: result.status, output: result.stdout + result.stderr };
  };
  const samples = () => readFileSync(marker, "utf8").trim().split("\n").reduce((counts, name) => {
    counts[name] = (counts[name] ?? 0) + 1; return counts;
  }, {} as Record<string, number>);
  return { root, repo, env, git, source, run, samples };
}
