/* A small origin whose main moved on after a pull request was opened, and a
   runner for the real workflow steps against it. GitHub keeps the old main
   commit in the event of such a pull request; the steps must not use it. */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { evaluateExpression, type ExpressionContext } from "./workflow-lane-guard.fixture";

export interface FixtureStep { name?: string; run?: string; env?: Record<string, string> }

const script = (file: string, body: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body, { mode: 0o755 });
};

export function pullRequestHistory(scratch: string, options: {
  /** The tree of the old main commit that the event still records. */
  recorded: Record<string, string>;
  /** What main gained before the branch merged it. */
  main: Record<string, string>;
  /** The branch's own commit, made before it merged main. */
  branch: Record<string, string>;
}) {
  const origin = path.join(scratch, "origin");
  const bin = path.join(scratch, "bin");
  fs.mkdirSync(origin, { recursive: true });
  const env: NodeJS.ProcessEnv = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_"))),
    NODE_ENV: "test", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test", GIT_COMMITTER_NAME: "Test",
    GIT_AUTHOR_EMAIL: "noreply@example.invalid", GIT_COMMITTER_EMAIL: "noreply@example.invalid",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
  };
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "core.hooksPath=/dev/null", ...args],
    { cwd, env, encoding: "utf8", stdio: "pipe" }).trim();
  const commit = (branch: string, files: Record<string, string>) => {
    // The first commit is made on a main that has no commit to check out yet.
    if (git(origin, "symbolic-ref", "--short", "HEAD") !== branch) git(origin, "checkout", "-q", branch);
    for (const [file, body] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(origin, file)), { recursive: true });
      fs.writeFileSync(path.join(origin, file), body);
    }
    git(origin, "add", ".");
    git(origin, "commit", "-qm", `Change ${branch}`);
    return git(origin, "rev-parse", "HEAD");
  };
  git(origin, "init", "-q", "-b", "main");
  const recorded = commit("main", options.recorded);
  git(origin, "branch", "topic");
  const merged = commit("main", options.main);
  commit("topic", options.branch);
  git(origin, "merge", "-qm", "Merge main", "main");
  const head = git(origin, "rev-parse", "HEAD");
  // Main moves again after the branch merged it.
  const tip = commit("main", { "docs/later.md": "later\n" });

  // The two endpoints the workflow reads, answered from the origin.
  script(path.join(bin, "gh"), `#!/bin/bash
set -euo pipefail
[[ "$1" == api ]] || exit 90
case "$2" in
  */git/ref/heads/*) git -C ${JSON.stringify(origin)} rev-parse --verify --quiet "refs/heads/\${2##*/git/ref/heads/}^{commit}" ;;
  */compare/*) range="\${2##*/compare/}"; range="\${range%%\\?*}"
    git -C ${JSON.stringify(origin)} merge-base "\${range%%...*}" "\${range##*...}" ;;
  *) exit 91 ;;
esac
`);

  /** A checkout of one commit as `actions/checkout` leaves it. */
  const checkout = (name: string, sha: string, full = false) => {
    const target = path.join(scratch, name);
    fs.mkdirSync(target);
    git(target, "init", "-q");
    git(target, "remote", "add", "origin", origin);
    if (full) git(target, "fetch", "-q", "origin", "+refs/heads/*:refs/remotes/origin/*");
    else git(target, "fetch", "-q", "--depth=1", "origin", sha);
    git(target, "checkout", "-q", "--detach", sha);
    return target;
  };
  const event = (pull: { head?: string; recorded?: string; ref?: string } = {}) => ({
    repository: { default_branch: "main" },
    pull_request: {
      head: { sha: pull.head ?? head }, base: { sha: pull.recorded ?? recorded, ref: pull.ref ?? "main" }, changed_files: 2228,
    },
  });
  /** Run one step's own script with its own environment expressions. Returns
   * the exit, the output and what it wrote for later steps and jobs. */
  const runStep = (step: FixtureStep, cwd: string, github: Record<string, unknown>,
    extra: Record<string, string> = {}, needs: ExpressionContext["needs"] = {}) => {
    const files = { GITHUB_ENV: path.join(cwd, ".git/github-env"), GITHUB_OUTPUT: path.join(cwd, ".git/github-output") };
    for (const file of Object.values(files)) fs.writeFileSync(file, "");
    const own = Object.fromEntries(Object.entries(step.env ?? {}).filter(([key]) => !(key in extra))
      .map(([key, value]) => [key, value.startsWith("${{") ? String(evaluateExpression(value, { github, needs }) ?? "") : value]));
    const result = Bun.spawnSync(["bash", "-eo", "pipefail", "-c", step.run!], { cwd, timeout: 120_000,
      env: { ...env, GITHUB_REPOSITORY: "test/fixture", GITHUB_STEP_SUMMARY: undefined, ...extra, ...own, ...files,
        PATH: `${bin}:${process.env.PATH}` } });
    const read = (file: string) => Object.fromEntries(fs.readFileSync(file, "utf8").split("\n").filter(Boolean)
      .map(line => [line.slice(0, line.indexOf("=")), line.slice(line.indexOf("=") + 1)])) as Record<string, string>;
    return { exit: result.exitCode, text: result.stdout.toString() + result.stderr.toString(),
      env: read(files.GITHUB_ENV), output: read(files.GITHUB_OUTPUT) };
  };
  return { origin, bin, env, git, commit, script: (name: string, body: string) => script(path.join(bin, name), body),
    checkout, event, runStep, recorded, merged, head, tip };
}
