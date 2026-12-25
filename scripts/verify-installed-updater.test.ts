import { afterEach, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { latestStableTag } from "./verify-installed-updater";

test("selects the highest stable release numerically", () => {
  expect(latestStableTag(["v1.99.0", "v2.10.0", "v2.9.9", "v3.0.0-rc.1", "v03.0.0", "v4.0", "5.0.0"]))
    .toBe("v2.10.0");
  expect(() => latestStableTag([])).toThrow("No stable release tag");
  expect(() => latestStableTag(["v2.0.0-beta.1", "v1"])).toThrow("No stable release tag");
});

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "updater-fixture-"));
  const origin = join(root, "origin");
  const cwd = join(root, "build");
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, encoding: "utf8" }).trim();
  const write = (file: string, text: string) => {
    const path = join(root, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, text);
  };
  function checkBuild() {
    return spawnSync(process.execPath, [join(import.meta.dir, "verify-installed-updater.ts")], { cwd, env, encoding: "utf8" });
  }
  afterEachCleanup.push(root);
  git("init", "-q", origin);
  git("-C", origin, "config", "user.name", "Fixture");
  git("-C", origin, "config", "user.email", "fixture.invalid");
  write("origin/.gitignore", ".next/\noutput */\n");
  function commit(...tags: string[]) {
    git("-C", origin, "add", ".");
    git("-C", origin, "commit", "-qm", "snapshot");
    for (const tag of tags) git("-C", origin, "tag", tag);
  }
  function clone() {
    git("clone", "-q", "--depth=1", "--no-tags", pathToFileURL(origin).href, cwd);
    write("build/.next/BUILD_ID", "built");
  }
  return { cwd, write, commit, clone, checkBuild, git };
}

const afterEachCleanup: string[] = [];
afterEach(() => {
  for (const root of afterEachCleanup.splice(0)) rmSync(root, { recursive: true, force: true });
});

const steps = "origin/src/lib/selfUpdate/steps.ts";

test("a shallow checkout uses the tag's rule and dependency, naming every refused output", () => {
  const { cwd, write, commit, clone, checkBuild, git } = fixture();
  write("origin/tsconfig.json", JSON.stringify({ compilerOptions: { paths: { "@/*": ["./src/*"] } } }));
  write("origin/src/lib/selfUpdate/git.ts", `
    export async function runGit(args, cwd) {
      return { stdout: Bun.spawnSync(["git", ...args], { cwd }).stdout.toString(), code: 0 };
    }`);
  const sweep = "origin/src/lib/pipelines/worktreeSweep.ts";
  write(sweep, String.raw`
    export function classifyStatus(raw) {
      const rows = raw.split("\0").filter(Boolean);
      return {
        ignored: rows.filter(row => row.startsWith("!! ")).map(row => row.slice(3)),
        changed: rows.filter(row => !row.startsWith("!! ")).map(row => row.slice(3)),
      };
    }`);
  write(steps, `
    import { classifyStatus } from "@/lib/pipelines/worktreeSweep";
    import { runGit } from "./git";
    export const realPorts = () => ({ withGeneratedOutputs: (dir, sha, work) => work() });
    export async function prepareExistingRelease(dir, owner, git = runGit) {
      const result = await git(["status", "--porcelain=v1", "-z", "--ignored=matching"], dir);
      return classifyStatus(result.stdout).ignored.some(path => path !== ".next/") ? "release refused" : null;
    }`);
  commit("v2.10.0", "v2.9.9");
  write(steps, "export const prepareExistingRelease = () => null;");
  write(sweep, "throw new Error('loaded candidate dependency');");
  commit("v3.0.0-rc.1");
  clone();
  const clean = checkBuild();
  expect(clean.status, clean.stderr).toBe(0);
  expect(git("-C", "build", "tag")).toBe("v2.10.0");
  write("build/report.json", "{}");
  const changed = checkBuild();
  expect(changed.status).toBe(1);
  expect(changed.stderr).toContain("Build changed checkout files: report.json");
  expect(changed.stderr).not.toContain("Rejected ignored path:");
  rmSync(join(cwd, "report.json"));

  for (const name of ["output one", "output two"]) write(`build/${name}/file`, "extra");
  for (const mixed of [false, true]) {
    if (mixed) write("build/report.json", "{}");
    const refused = checkBuild();
    expect(refused.status).toBe(1);
    expect(refused.stderr.includes("Build changed checkout files: report.json")).toBe(mixed);
    expect(refused.stderr).toContain("release refused");
    expect(refused.stderr).toContain("Rejected ignored path: output one/");
    expect(refused.stderr).toContain("Rejected ignored path: output two/");
    expect(refused.stderr).not.toContain("Rejected ignored path: .next/");
  }
  expect(git("-C", "build", "worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
});

for (const missing of ["source", "function"]) {
  test(`a missing release ${missing} fails explicitly`, () => {
    const { write, commit, clone, checkBuild } = fixture();
    if (missing === "function") write(steps, "export const moved = true;");
    commit("v1.0.0");
    clone();
    const result = checkBuild();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(missing === "source" ? "Missing release source" : "prepareExistingRelease");
  });
}
