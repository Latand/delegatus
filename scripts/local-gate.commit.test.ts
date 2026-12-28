import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createHookFixture } from "./local-gate.fixture";

const root = path.resolve(import.meta.dir, "..");
const roots: string[] = [];
afterEach(() => { for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const CLEAN = "export const value = 2;\n", VIOLATION = "export const value = 2; \n";
/** Two separate hunks: `git commit -p` offers the first and the last line on their own. */
const lines = (first: string, last: string) => [first, ...Array.from({ length: 18 }, (_, index) => `// line ${index}`), last, ""].join("\n");

/** The real hook in the main checkout or in a linked worktree, behind a probe
 * that records the index Git named and its content around the gate's run. */
function commitFixture(checkout: "main" | "linked", realLint: boolean) {
  const f = createHookFixture(root, roots, realLint, false, "main");
  f.git("config", "core.hooksPath", "/dev/null");
  for (const file of ["other.ts", "left.ts"]) writeFileSync(f.writablePath(file), "export const value = 1;\n");
  writeFileSync(f.writablePath("hunks.ts"), lines("export const first = 1;", "export const last = 1;"));
  f.git("add", "."); f.git("commit", "-m", "tracked files");
  f.git("update-ref", "refs/remotes/origin/main", "HEAD");
  const probe = path.join(f.tempRoot, "index-probe"), hooks = path.join(f.tempRoot, "hooks");
  mkdirSync(hooks);
  writeFileSync(path.join(hooks, "pre-commit"), `#!/bin/bash
before=$(git hash-object --no-filters "$GIT_INDEX_FILE")
.githooks/pre-commit; status=$?
printf '%s\\n' "$GIT_INDEX_FILE" "$before" "$(git hash-object --no-filters "$GIT_INDEX_FILE")" > '${probe}'
exit $status
`, { mode: 0o755 });
  f.git("config", "core.hooksPath", hooks);
  const dir = checkout === "main" ? f.dir : path.join(f.tempRoot, "linked");
  if (checkout === "linked") f.git("worktree", "add", "-q", "-b", "linked", dir);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, env: f.env, encoding: "utf8", stdio: "pipe" }).trim();
  const gitDir = git("rev-parse", "--absolute-git-dir"), scratch = path.join(f.tempRoot, "scratch");
  mkdirSync(scratch);
  const write = (file: string, text: string) => writeFileSync(path.join(dir, file), text);
  const commit = (args: string[], options: { cwd?: string; input?: string; env?: Record<string, string> } = {}) => {
    const before = git("rev-parse", "HEAD");
    rmSync(probe, { force: true });
    const result = spawnSync("git", ["commit", "-m", "change", ...args], { cwd: options.cwd ?? dir, input: options.input ?? "",
      env: { ...f.env, TMPDIR: scratch, ...options.env }, encoding: "utf8" });
    const output = result.stdout + result.stderr, [index, held, after] = existsSync(probe) ? readFileSync(probe, "utf8").trim().split("\n") : [];
    // Whatever the verdict, Git's index is untouched and nothing is left behind.
    expect(index, output).toBeTruthy();
    expect(after, output).toBe(held!);
    expect(readdirSync(gitDir).filter(name => name.includes(".lock"))).toEqual([]);
    expect(readdirSync(scratch)).toEqual([]);
    const committed = git("rev-parse", "HEAD") !== before;
    expect(committed, output).toBe(result.status === 0);
    // The plan names the tree the gate judged.
    const plans = path.join(f.dir, ".git", "delegatus-gate", "plans");
    const judged = existsSync(plans) ? readdirSync(plans).map(file => JSON.parse(readFileSync(path.join(plans, file), "utf8")).value.tree as string) : [];
    if (committed) expect(judged, output).toContain(git("rev-parse", "HEAD^{tree}"));
    return { committed, output, index: index! };
  };
  return { f, dir, git, write, commit };
}

for (const checkout of ["main", "linked"] as const) {
  test(`every way to commit is judged by the tree it commits (${checkout} checkout)`, () => {
    const { git, write, commit } = commitFixture(checkout, false);
    const refused = (args: string[], file: string) => {
      const result = commit(args);
      expect(result.output).toContain(`${file}:1: trailing whitespace.`);
      expect(result.committed).toBeFalse();
      return result;
    };
    // -a: the violation exists only in the file -a adds.
    write("example.ts", VIOLATION);
    expect(path.basename(refused(["-a"], "example.ts").index)).toBe("index.lock");
    expect(git("diff", "--cached", "--name-only")).toBe("");
    write("example.ts", CLEAN);
    expect(commit(["-a"]).committed).toBeTrue();
    // A path-limited commit leaves out one staged and one unstaged violation.
    write("left.ts", VIOLATION); git("add", "left.ts");
    write("example.ts", VIOLATION); write("other.ts", CLEAN);
    const limited = commit(["other.ts"]);
    expect(limited.committed, limited.output).toBeTrue();
    expect(git("diff", "--name-only", "HEAD^", "HEAD")).toBe("other.ts");
    expect(git("diff", "--cached", "--name-only")).toBe("left.ts");
    refused(["example.ts"], "example.ts");
    // The plain index is what a plain commit takes.
    refused([], "left.ts");
    write("left.ts", CLEAN); git("add", "left.ts");
    const plain = commit([]);
    expect(plain.committed, plain.output).toBeTrue();
    expect(git("diff", "--name-only")).toBe("example.ts");
  }, 180_000);

  test(`only the staged reads see Git's index (${checkout} checkout)`, () => {
    const { f, dir, git, write, commit } = commitFixture(checkout, false);
    // A plain commit in a main checkout names a relative index, from its top.
    mkdirSync(path.join(dir, "nested"));
    write("example.ts", CLEAN); git("add", "example.ts");
    const nested = commit([], { cwd: path.join(dir, "nested") });
    expect(nested.committed, nested.output).toBeTrue();
    if (checkout === "main") expect(nested.index).toBe(".git/index");
    // An index the caller named is judged too, and the default one is not.
    git("read-tree", "--index-output=alternate.index", "HEAD");
    write("example.ts", VIOLATION); git("add", "example.ts");
    const alternate = { GIT_INDEX_FILE: "alternate.index" };
    write("other.ts", CLEAN);
    execFileSync("git", ["add", "other.ts"], { cwd: dir, env: { ...f.env, ...alternate } });
    const named = commit([], { env: alternate });
    expect(named.committed, named.output).toBeTrue();
    expect(named.index).toBe("alternate.index");
    expect(git("diff", "--name-only", "HEAD^", "HEAD")).toBe("other.ts");
    const calls = f.calls();
    expect(calls.map(call => call.args[0])).toContain("scripts/prepare-stage-dependencies.ts");
    expect(calls.map(call => call.args[0])).toContain("scripts/eslint-changes.ts");
    for (const call of calls) expect(call.names.filter(name => /^GIT_(?:DIR|INDEX_FILE|WORK_TREE|COMMON_DIR|PREFIX)$|COMMIT_INDEX/.test(name))).toEqual([]);
  }, 180_000);
}

// Which index a checkout names is covered above; the lint needs one checkout.
test("lint judges the text being committed", () => {
  const { dir, git, write, commit } = commitFixture("main", true);
  write("example.ts", "export const value: any = 2;\n");
  const all = commit(["-a"]);
  expect(all.committed, all.output).toBeFalse();
  expect(all.output).toContain("example.ts:1:");
  expect(all.output).toContain("1 errors introduced by this change");
  git("checkout", "example.ts");
  const violation = "export const last: any = 2;";
  write("hunks.ts", lines("export const first = 2;", violation));
  const picked = commit(["-p"], { input: "y\nn\n" });
  expect(picked.committed, picked.output).toBeTrue();
  expect(git("show", "HEAD:hunks.ts")).toContain("export const last = 1;");
  write("hunks.ts", lines("export const first = 3;", violation));
  const refused = commit(["-p"], { input: "n\ny\n" });
  expect(refused.committed, refused.output).toBeFalse();
  expect(refused.output).toContain("hunks.ts:20:");
  // A later edit, or removing the file, hides nothing that is staged.
  git("add", "hunks.ts");
  write("hunks.ts", lines("export const first = 3;", "export const last = 2;"));
  for (const removed of [false, true]) {
    if (removed) rmSync(path.join(dir, "hunks.ts"));
    const hidden = commit([]);
    expect(hidden.committed, hidden.output).toBeFalse();
    expect(hidden.output).toContain("hunks.ts:20:");
  }
}, 180_000);
