import { seedForgeCommitAccount, seedForgeSignedOut, fixtureNoreply, fixtureForgeAccount } from "@/test-helpers/forgeCommitAccount";
import { afterAll, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { captureProcessIdentity, processIdentityStatus } from "@/lib/processIdentity";
import { stopFixtureIdentity } from "@/lib/testing/fixtureProcess";

process.env.LLV_STATE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "llv-wf-prov-test-"));
seedForgeCommitAccount();
const { buildWorkflow, normalizeTemplate, setupStdoutPath, workflowArtifactsDir } = await import("./store");
const { finishMerge, finishPr, provisionWorktree, prTitle, realExec, runFinish, setupStatus, startSetup } = await import("./provision");
const { readWorktreeProvenance } = await import("@/lib/pipelines/worktreeProvenance");

type Workflow = import("./types").Workflow;
type ExecResult = import("./provision").ExecResult;
type ExecPort = import("./provision").ExecPort;

const SANDBOX = fs.mkdtempSync(path.join(os.tmpdir(), "llv-wf-prov-repo-"));

afterAll(() => {
  fs.rmSync(process.env.LLV_STATE_DIR!, { recursive: true, force: true });
  fs.rmSync(SANDBOX, { recursive: true, force: true });
});

const TEMPLATE = normalizeTemplate({
  name: "demo",
  setup: "true",
  stages: [
    { kind: "implement", agent: { engine: "codex", model: null, effort: "low" }, scope: "all" },
    { kind: "review-loop", reviewer: { engine: "codex", model: null, effort: "low" } },
  ],
})!;

function makeWorkflow(repoDir: string, overrides: Partial<Workflow> = {}): Workflow {
  const wf = buildWorkflow({
    id: "wfid1234",
    name: "demo",
    task: "Add a greeting file",
    project: "repo",
    repoDir,
    template: TEMPLATE,
    mode: "auto",
    now: "2026-07-05T00:00:00.000Z",
  });
  return { ...wf, ...overrides };
}

interface Call {
  command: string;
  args: string[];
  cwd: string;
}

/** Fake exec that records calls and answers from a script keyed by subcommand. */
function fakeExec(script: (call: Call) => ExecResult): { exec: (c: string, a: string[], d: string) => ExecResult; calls: Call[] } {
  const calls: Call[] = [];
  return {
    calls,
    exec: (command, args, cwd) => {
      const call = { command, args, cwd };
      calls.push(call);
      return script(call);
    },
  };
}

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string): ExecResult => ({ code: 1, stdout: "", stderr });

function git(cwd: string, ...args: string[]): void {
  const res = spawnSync("git", args, { cwd, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
}

/** Throwaway real repo with one commit on branch main. */
function makeRepo(): string {
  const repoDir = fs.mkdtempSync(path.join(SANDBOX, "repo-"));
  git(repoDir, "init", "-b", "main");
  git(repoDir, "config", "user.email", "test@example.com");
  git(repoDir, "config", "user.name", "Test");
  fs.writeFileSync(path.join(repoDir, "README.md"), "hello\n");
  git(repoDir, "add", ".");
  git(repoDir, "commit", "-m", "init");
  return repoDir;
}

async function makeIdentityIsolatedRepo() {
  const root = fs.mkdtempSync(path.join(SANDBOX, "identity-"));
  const home = path.join(root, "home");
  const xdg = path.join(root, "xdg");
  const repo = path.join(root, "repo");
  for (const directory of [home, xdg, repo]) fs.mkdirSync(directory);
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:AUTHOR_|COMMITTER_|CONFIG_)/.test(key)) delete env[key];
  }
  Object.assign(env, { HOME: home, XDG_CONFIG_HOME: xdg, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(home, ".gitconfig") });
  const exec: ExecPort = (command, args, cwd, overrides) => {
    const result = spawnSync(command, args, { cwd, env: { ...env, ...overrides }, encoding: "utf8" });
    return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr || result.error?.message || "" };
  };
  const run = async (...args: string[]) => {
    const result = (await exec("git", args, repo));
    if (result.code !== 0) throw new Error(result.stderr || result.stdout);
    return result.stdout.trim();
  };
  (await run("init", "--initial-branch=main"));
  fs.writeFileSync(path.join(repo, "base.txt"), "base\n");
  (await run("add", "base.txt"));
  (await run("-c", "user.name=Fixture", "-c", `user.email=${fixtureNoreply}`, "commit", "-m", "base"));
  const wf = makeWorkflow(repo, { baseBranch: "main" });
  (await run("switch", "-c", wf.branch));
  fs.writeFileSync(path.join(repo, "feature.txt"), "feature\n");
  (await run("add", "feature.txt"));
  (await run("-c", "user.name=Fixture", "-c", `user.email=${fixtureNoreply}`, "commit", "-m", "feature"));
  (await run("switch", "main"));
  return { repo, env, exec, run, wf };
}

test("provisionWorktree composes worktree add and captures base branch/ref", async () => {
  const wf = makeWorkflow("/repo");
  const { exec, calls } = fakeExec((call) => {
    if (call.args[0] === "rev-parse" && call.args[1] === "--abbrev-ref") return ok("main\n");
    if (call.args[0] === "worktree") return ok();
    if (call.args[0] === "rev-parse") return ok("abc123\n");
    return fail("unexpected");
  });
  const res = (await provisionWorktree(wf, exec));
  if (!res.ok) throw new Error(res.error);
  expect(res.baseBranch).toBe("main");
  expect(res.baseRef).toBe("abc123");
  expect(calls[1]).toEqual({
    command: "git",
    args: ["worktree", "add", "-b", wf.branch, wf.worktreeDir, "HEAD"],
    cwd: "/repo",
  });
  expect(calls[2]?.cwd).toBe(wf.worktreeDir);
});

test("provisionWorktree maps a detached checkout to an error", async () => {
  const wf = makeWorkflow("/repo");
  const { exec } = fakeExec(() => ok("HEAD\n"));
  const res = (await provisionWorktree(wf, exec));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toContain("detached");
});

test("provisionWorktree adopts an already-created worktree on retry", async () => {
  const wf = makeWorkflow("/repo");
  const { exec } = fakeExec((call) => {
    if (call.args[0] === "worktree") return fail(`fatal: '${wf.worktreeDir}' already exists`);
    if (call.args[1] === "--abbrev-ref") return ok(call.cwd === wf.worktreeDir ? wf.branch + "\n" : "main\n");
    return ok("abc123\n");
  });
  const res = (await provisionWorktree(wf, exec));
  expect(res.ok).toBe(true);
});

test("provisionWorktree surfaces the add error when nothing usable exists", async () => {
  const wf = makeWorkflow("/repo");
  const { exec } = fakeExec((call) => {
    if (call.args[0] === "worktree") return fail("fatal: disk exploded");
    if (call.cwd === wf.worktreeDir) return fail("not a git repo");
    return ok("main\n");
  });
  const res = (await provisionWorktree(wf, exec));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toContain("disk exploded");
});

function emptyOrigin(args: string[]) {
  return ok(args[0] === "remote" || args[1] === "--get-url" ? "https://github.com/example/project.git\n" : "");
}

test("workflow publication derives English text while its task stays local", async () => {
  const wf = makeWorkflow(SANDBOX, { task: "Виправити публікацію" });
  const calls: string[][] = [];
  const exec: ExecPort = async (_command, args) => {
    calls.push(args);
    if (_command === "git") return emptyOrigin(args);
    return { code: 0, stdout: "https://github.com/example/widgets/pull/1", stderr: "" };
  };
  expect((await finishPr(wf, "Виправлено публікацію", exec)).ok).toBe(true);
  const create = calls.find(args => args[0] === "pr" && args[1] === "create")!;
  expect(create[create.indexOf("--title") + 1]).toBe("Implement project changes");
  expect(create[create.indexOf("--body") + 1]).not.toContain("Виправлено");
  expect(wf.task).toBe("Виправити публікацію");
});

test("finishPr pushes the branch then opens the PR against the base branch", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec, calls } = fakeExec((call) =>
    call.command === "gh" ? ok("https://github.com/o/r/pull/7\n") : emptyOrigin(call.args),
  );
  const res = (await finishPr(wf, "PR BODY", exec));
  if (!res.ok) throw new Error(res.error);
  expect(res.prUrl).toBe("https://github.com/o/r/pull/7");
  expect(calls.find(call => call.args[0] === "push")).toEqual({ command: "git", args: ["push", "-u", "origin", wf.branch], cwd: wf.worktreeDir });
  expect(calls.find(call => call.command === "gh" && call.args[1] === "create")).toEqual({
    command: "gh",
    args: ["pr", "create", "--title", prTitle(wf), "--body", "PR BODY", "--base", "main", "--head", wf.branch],
    cwd: wf.worktreeDir,
  });
});

test("finishPr recovers the URL of a PR that already exists", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec } = fakeExec((call) => {
    if (call.command === "gh" && call.args[1] === "create") return fail("a pull request already exists");
    if (call.command === "gh" && call.args[1] === "view") return ok("https://github.com/o/r/pull/7\n");
    return emptyOrigin(call.args);
  });
  const res = (await finishPr(wf, "body", exec));
  expect(res.ok && res.prUrl).toBe("https://github.com/o/r/pull/7");
});

test("finishPr maps a rejected push to an error", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec } = fakeExec((call) => (call.args[0] === "push" ? fail("rejected: no upstream") : emptyOrigin(call.args)));
  const res = (await finishPr(wf, "body", exec));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toContain("rejected");
});

test.each(["safe", "personal identity", "missing account"] as const)("finishPr admits only current-owner commits before transport (%s)", async scenario => {
  const f = await makeIdentityIsolatedRepo();
  const calls: string[][] = [];
  const exec: ExecPort = async (command, args, cwd, env, options) => {
    calls.push([command, ...args]);
    if (command === "gh") return ok("https://github.com/o/r/pull/7\n");
    if (command === "git" && args[0] === "push") return ok();
    return f.exec(command, args, cwd, env, options);
  };
  try {
    await f.run("init", "--bare", "../peer.git");
    await f.run("remote", "add", "origin", "../peer.git");
    if (scenario === "personal identity") {
      const checkedOut = spawnSync("git", ["switch", f.wf.branch], { cwd: f.repo, env: f.env, encoding: "utf8" });
      expect(checkedOut.status, checkedOut.stderr).toBe(0);
      const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=Fixture", "-c", "user.email=private@example.invalid", "commit", "--amend", "--allow-empty", "--no-edit"], {
        cwd: f.repo, env: { ...f.env, GIT_AUTHOR_EMAIL: undefined, GIT_COMMITTER_EMAIL: undefined }, encoding: "utf8",
      });
      expect(result.status, result.stderr).toBe(0);
    }
    if (scenario === "missing account") fs.rmSync(path.join(process.env.LLV_STATE_DIR!, "forge-commit-account.json"), { force: true });
    const result = await finishPr({ ...f.wf, worktreeDir: f.repo }, "body", exec);
    if (scenario === "safe") {
      expect(result.ok).toBe(true);
      expect(calls.some(call => call[0] === "git" && call[1] === "push")).toBe(true);
      expect(calls.some(call => call.includes(fixtureNoreply))).toBe(false);
    } else {
      expect(result.ok).toBe(false);
      expect(calls.some(call => call[0] === "git" && call[1] === "push")).toBe(false);
      if (!result.ok) expect(result.error).toContain(scenario === "missing account" ? "GitHub commit identity is unavailable" : "noreply mailbox");
    }
  } finally {
    seedForgeCommitAccount();
    fs.rmSync(path.dirname(f.repo), { recursive: true, force: true });
  }
});

test("runFinish refuses a dirty worktree before any push, gh or merge runs", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec, calls } = fakeExec((call) => {
    if (call.args[0] === "status") return ok(" M src/app.ts\n?? notes.txt\n M a.ts\n M b.ts\n");
    return ok();
  });
  const res = (await runFinish(wf, "body", exec));
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.error).toContain("uncommitted changes");
    expect(res.error).toContain("src/app.ts");
    expect(res.error).toContain("+1 more");
  }
  /* The guard ran alone: nothing was pushed, created or merged. */
  expect(calls.length).toBe(1);
  expect(calls[0]).toEqual({ command: "git", args: ["status", "--porcelain"], cwd: wf.worktreeDir });
});

test("runFinish delegates to the finish action once the worktree is clean", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec, calls } = fakeExec((call) =>
    call.command === "gh" ? ok("https://github.com/o/r/pull/7\n") : emptyOrigin(call.args),
  );
  const res = (await runFinish(wf, "body", exec));
  expect(res.ok && res.prUrl).toBe("https://github.com/o/r/pull/7");
  expect(calls[0]?.args).toEqual(["status", "--porcelain"]);
  expect(calls.find(call => call.args[0] === "push")?.args).toEqual(["push", "-u", "origin", wf.branch]);
});

test("finishMerge refuses when the repo checkout left the base branch", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const { exec } = fakeExec(() => ok("feature/elsewhere\n"));
  const res = (await finishMerge(wf, exec));
  expect(res.ok).toBe(false);
  if (!res.ok) expect(res.error).toContain("feature/elsewhere");
});

test("finishMerge leaves failed merge state for explicit recovery", async () => {
  const wf = makeWorkflow("/repo", { baseBranch: "main" });
  const originalHead = "a".repeat(40);
  const targetHead = "b".repeat(40);
  const expectedTree = "c".repeat(40);
  let mergeHeadChecks = 0;
  const { exec, calls } = fakeExec((call) => {
    if (call.args[1] === "--abbrev-ref") return ok("main\n");
    if (call.args[0] === "rev-parse" && call.args[1] === "HEAD") return ok(`${originalHead}\n`);
    if (call.args[0] === "rev-parse" && call.args[1] === `${wf.branch}^{commit}`) return ok(`${targetHead}\n`);
    if (call.args[1] === "--verify" && call.args[2] === "-q" && call.args[3] === "MERGE_HEAD") {
      mergeHeadChecks += 1;
      return mergeHeadChecks === 1 ? fail("no merge in progress") : ok("target\n");
    }
    if (call.args[0] === "merge-tree") return ok(`${expectedTree}\n`);
    if (call.args[0] === "merge" && call.args[1] === "--no-ff") return fail("CONFLICT (content): README.md");
    return ok();
  });
  const res = (await finishMerge(wf, exec));
  expect(res.ok).toBe(false);
  if (!res.ok) {
    expect(res.error).toContain("repository changes or merge state");
    expect(res.recoveryRequired).toBe(true);
  }
  expect(calls.some((call) => call.args[0] === "merge" && call.args[1] === "--abort")).toBe(false);
});

test("finishMerge preserves staged operator changes made after merge failure", async () => {
  const box = await makeIdentityIsolatedRepo();
  const hook = path.join(box.repo, ".git", "hooks", "prepare-commit-msg");
  fs.mkdirSync(path.dirname(hook), { recursive: true });
  fs.writeFileSync(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  const originalHead = await box.run("rev-parse", "HEAD");
  let stagedAfterOwnershipProbe = false;
  const cleanupExec: ExecPort = async (command, args, cwd, env, options) => {
    const result = await realExec(command, args, cwd, env, options);
    if (args[0] === "status" && args[1] === "--porcelain" && !stagedAfterOwnershipProbe) {
      fs.writeFileSync(path.join(box.repo, "base.txt"), "operator edit\n");
      const add = await realExec("git", ["add", "base.txt"], box.repo);
      if (add.code !== 0) throw new Error(add.stderr || "staging operator edit failed");
      stagedAfterOwnershipProbe = true;
    }
    return result;
  };

  const result = await finishMerge(box.wf, box.exec, cleanupExec);

  expect(stagedAfterOwnershipProbe).toBe(true);
  expect(result.ok).toBe(false);
  expect(await box.run("rev-parse", "HEAD")).toBe(originalHead);
  expect(await box.run("show", ":base.txt")).toBe("operator edit");
  expect(await box.run("diff", "--cached", "--", "base.txt")).toContain("operator edit");
  expect((await box.exec("git", ["rev-parse", "--verify", "-q", "MERGE_HEAD"], box.repo)).code).toBe(0);
  if (!result.ok) expect(result.recoveryRequired).toBe(true);
});

test("finishMerge uses the GitHub account when Git has no user config", async () => {
  const box = (await makeIdentityIsolatedRepo());
  expect((await box.exec("git", ["var", "GIT_AUTHOR_IDENT"], box.repo)).code).not.toBe(0);
  expect((await box.exec("git", ["var", "GIT_COMMITTER_IDENT"], box.repo)).code).not.toBe(0);

  expect((await finishMerge(box.wf, box.exec)).ok).toBe(true);
  expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
    [fixtureForgeAccount.login, fixtureNoreply, fixtureForgeAccount.login, fixtureNoreply].join("\n"),
  );
  expect((await box.exec("git", ["config", "--local", "--get", "user.name"], box.repo)).code).not.toBe(0);
  expect((await box.exec("git", ["config", "--local", "--get", "user.email"], box.repo)).code).not.toBe(0);
});

test("finishMerge uses repository user identity despite inherited identities", async () => {
  const box = (await makeIdentityIsolatedRepo());
  const email = ["configured", "example.invalid"].join("@");
  (await box.run("config", "--local", "user.name", "Configured Test"));
  (await box.run("config", "--local", "user.email", email));
  Object.assign(box.env, {
    GIT_AUTHOR_NAME: "Environment Author", GIT_AUTHOR_EMAIL: ["author", "example.invalid"].join("@"),
    GIT_COMMITTER_NAME: "Environment Committer", GIT_COMMITTER_EMAIL: ["committer", "example.invalid"].join("@"),
  });
  const agentHead = (await box.run("rev-parse", box.wf.branch));

  expect((await finishMerge(box.wf, box.exec)).ok).toBe(true);
  expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(
    ["Configured Test", fixtureNoreply, "Configured Test", fixtureNoreply].join("\n"),
  );
  expect(await box.run("log", "-1", "--format=%B")).toContain("Co-Authored-By: Delegatus <" + ["noreply", "delegatus.invalid"].join("@") + ">");
  expect((await box.run("rev-parse", "HEAD^2"))).toBe(agentHead);
  expect((await box.run("config", "--local", "--get", "user.email"))).toBe(email);
  expect((await box.run("config", "--local", "--get", "user.name"))).toBe("Configured Test");
});

test.each(["configured", "no Git identity"] as const)("a local merge beside a GitHub remote needs no GitHub account (%s)", async setup => {
  const box = (await makeIdentityIsolatedRepo());
  const email = ["configured", "example.invalid"].join("@");
  try {
    seedForgeSignedOut();
    await box.run("remote", "add", "origin", "https://github.com/example/project.git");
    if (setup === "configured") {
      await box.run("config", "user.name", "Configured Test");
      await box.run("config", "user.email", email);
    }
    const before = await box.run("rev-parse", "HEAD");
    const result = await finishMerge(box.wf, box.exec);
    if (setup === "configured") {
      expect(result).toEqual({ ok: true, prUrl: null });
      expect((await box.run("log", "-1", "--format=%an%n%ae%n%cn%n%ce"))).toBe(["Configured Test", email, "Configured Test", email].join("\n"));
    } else {
      expect(result).toMatchObject({ ok: false, error: expect.stringContaining("user.name and user.email") });
      expect(await box.run("rev-parse", "HEAD")).toBe(before);
    }
  } finally { seedForgeCommitAccount(); }
});

async function completedSetup(wf: Workflow): Promise<Workflow> {
  const setup = startSetup(wf);
  if (setup.pid === null) throw new Error(setup.error ?? "setup did not start");
  const identity = captureProcessIdentity(setup.pid);
  try {
    expect(setup.pid).toBeGreaterThan(0);
    // The shell writes the exit artifact before its detached wrapper exits.
    // Wait for that owned process to be reaped before ending either fixture.
    const deadline = Date.now() + 10_000;
    while (processIdentityStatus(identity) !== "dead" && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(processIdentityStatus(identity)).toBe("dead");
    return { ...wf, setupPid: setup.pid };
  } finally {
    await stopFixtureIdentity(identity);
  }
}

test("integration: provision + commit + local merge against a throwaway repo", async () => {
  const repoDir = makeRepo();
  let wf = makeWorkflow(repoDir, { template: { ...TEMPLATE, finish: "merge" as const } });
  const res = (await provisionWorktree(wf, realExec));
  if (!res.ok) throw new Error(res.error);
  wf = { ...wf, baseBranch: res.baseBranch, baseRef: res.baseRef };
  expect(res.baseBranch).toBe("main");
  expect(fs.existsSync(path.join(wf.worktreeDir, "README.md"))).toBe(true);
  expect(readWorktreeProvenance(wf.worktreeDir)).toMatchObject({ creator: "workflow", id: wf.id });

  /* The detached setup command runs in the worktree and reports done. */
  wf = await completedSetup(wf);
  expect(setupStatus(wf).status).toBe("done");

  fs.writeFileSync(path.join(wf.worktreeDir, "greeting.txt"), "hi\n");

  /* Uncommitted work blocks the finish: the review approved more than the
     branch carries. */
  const blocked = (await runFinish(wf, "body", realExec));
  expect(blocked.ok).toBe(false);
  if (!blocked.ok) expect(blocked.error).toContain("greeting.txt");

  git(wf.worktreeDir, "add", ".");
  git(wf.worktreeDir, "commit", "-m", "add greeting");

  const merged = (await runFinish(wf, "body", realExec));
  if (!merged.ok) throw new Error(merged.error);
  expect(fs.existsSync(path.join(repoDir, "greeting.txt"))).toBe(true);
  expect((await realExec("git", ["log", "-1", "--format=%an%n%ae%n%cn%n%ce"], repoDir)).stdout.trim()).toBe(
    ["Test", fixtureNoreply, "Test", fixtureNoreply].join("\n"),
  );
});

test("integration: a failing setup reports the exit code and stderr tail", async () => {
  const repoDir = makeRepo();
  const failing = normalizeTemplate({ ...TEMPLATE, setup: "echo boom >&2; exit 3" })!;
  let wf = { ...makeWorkflow(repoDir), id: "wfid9999", template: failing };
  wf = { ...wf, worktreeDir: path.join(path.dirname(repoDir), path.basename(repoDir) + "-wf-" + wf.id) };
  const res = (await provisionWorktree(wf, realExec));
  if (!res.ok) throw new Error(res.error);
  wf = await completedSetup(wf);
  const status = setupStatus(wf);
  expect(status.status).toBe("failed");
  expect(status.detail).toContain("code 3");
  expect(status.detail).toContain("boom");
});

test("a launched setup with no exit code stays running until the settle window passes, then reads interrupted", () => {
  const wf = { ...makeWorkflow(SANDBOX), id: "wfsettle-" + process.pid };
  fs.mkdirSync(workflowArtifactsDir(wf.id), { recursive: true });
  fs.writeFileSync(setupStdoutPath(wf.id), ""); // the launch artifact, no exit-code file
  const launchedAt = fs.statSync(setupStdoutPath(wf.id)).mtimeMs;
  const dead = { ...wf, setupPid: 0x7fffffff }; // an implausible pid — never alive

  try {
    /* Right after launch a pid that is not yet observable must not be mistaken
       for an interruption — this is the race the integration polls above hit. */
    expect(setupStatus(dead, launchedAt + 500).status).toBe("running");

    /* Long after launch with still no exit code, it is a real interruption. */
    const stale = setupStatus(dead, launchedAt + 60_000);
    expect(stale.status).toBe("failed");
    expect(stale.detail).toContain("interrupted");
  } finally {
    fs.rmSync(workflowArtifactsDir(wf.id), { recursive: true, force: true });
  }
});

test("setup is refused with the reason when CPU containment is missing, and starts no child", () => {
  const repoDir = makeRepo();
  const marker = path.join(SANDBOX, "setup-refused-ran");
  const wf = { ...makeWorkflow(repoDir), id: "wfidcpu1", worktreeDir: repoDir, template: normalizeTemplate({ ...TEMPLATE, setup: `echo run > "${marker}"` })! };
  let probes = 0;
  const refused = startSetup(wf, { env: { DELEGATUS_AGENT_CPU: "auto" }, ports: { probe: () => { probes += 1; return { kind: "missing", reason: "the systemd user manager does not delegate the cpu controller" }; } } });
  expect(probes).toBe(1);
  expect(refused.pid).toBeNull();
  expect(refused.error).toBe("CPU containment for agent work is unavailable: the systemd user manager does not delegate the cpu controller. Set DELEGATUS_AGENT_CPU=off to run work without CPU placement.");
  expect(fs.existsSync(marker)).toBe(false);
  expect(fs.existsSync(setupStdoutPath(wf.id))).toBe(false);
});
