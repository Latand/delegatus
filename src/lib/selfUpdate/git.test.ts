import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { checkForUpdate, readRevision, runGit, targetOnCurrentBranch, trackedUpdateHistory, updateRange } from "./git";
import type { GreenVerdict } from "./green";
import { applyCheck, initialCheck } from "./checkState";

/* A local bare repository stands in for the canonical remote: no network. */
const root = mkdtempSync(join(os.tmpdir(), "self-update-git-"));
const remote = join(root, "remote.git");
const work = join(root, "work");
const checkout = join(root, "checkout");
const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false"];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runGit([...identity, ...args], cwd);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
  return result.stdout.trim();
}

function packageJson(version: string): string {
  return `${JSON.stringify({ name: "fixture", version }, null, 2)}\n`;
}

const CHANGELOG_V1 = "# Changelog\n\n## [Unreleased]\n\n## [1.0.0] — 2026-09-01\n\n### Added\n\n- First release (#1)\n";
const CHANGELOG_V2 = "# Changelog\n\n## [Unreleased]\n\n### Fixed\n\n- A later fix (#5)\n\n## [1.0.1] — 2026-09-02\n\n### Changed\n\n- Second release (#2)\n\n## [1.0.0] — 2026-09-01\n\n### Added\n\n- First release (#1)\n";

let firstSha = "";
let tipSha = "";

beforeAll(async () => {
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  await git(root, "init", "--initial-branch=main", work);
  writeFileSync(join(work, "package.json"), packageJson("1.0.0"));
  writeFileSync(join(work, "CHANGELOG.md"), CHANGELOG_V1);
  await git(work, "add", ".");
  await git(work, "commit", "-m", "Initial release");
  firstSha = await git(work, "rev-parse", "HEAD");
  await git(work, "remote", "add", "origin", remote);
  await git(work, "push", "origin", "main");
  await git(root, "clone", remote, checkout);

  writeFileSync(join(work, "package.json"), packageJson("1.0.1"));
  writeFileSync(join(work, "CHANGELOG.md"), CHANGELOG_V2);
  await git(work, "commit", "-am", "Release 1.0.1");
  for (const subject of ["Fix the header", "Tidy the step rows", "Say when the check fails"]) {
    writeFileSync(join(work, "notes.txt"), `${subject}\n`);
    await git(work, "add", ".");
    await git(work, "commit", "-m", subject);
  }
  /* A pull request lands as a merge commit: its own subject says nothing. */
  await git(work, "checkout", "-b", "side");
  writeFileSync(join(work, "side.txt"), "side\n");
  await git(work, "add", ".");
  await git(work, "commit", "-m", "Explain the side change");
  await git(work, "checkout", "main");
  await git(work, "merge", "--no-ff", "-m", "Merge pull request #9 from fixture/side", "side");
  await git(work, "push", "origin", "main");
  tipSha = await git(work, "rev-parse", "HEAD");
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("checkForUpdate against a bare-repo remote", () => {
  test("tracked history reaches an eligible revision beyond the former ten-commit slice", async () => {
    const repo = join(root, "long-history");
    await git(root, "init", "--initial-branch=main", repo);
    writeFileSync(join(repo, "history.txt"), "0\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "serving revision");
    const serving = await git(repo, "rev-parse", "HEAD");
    const revisions: string[] = [];
    for (let index = 1; index <= 11; index++) {
      writeFileSync(join(repo, "history.txt"), `${index}\n`);
      await git(repo, "commit", "-am", `main revision ${index}`);
      revisions.push(await git(repo, "rev-parse", "HEAD"));
    }
    const history = await trackedUpdateHistory(repo, serving, revisions.at(-1)!);
    expect(history).toHaveLength(11);
    expect(history[10]).toBe(revisions[0]);
    const firstPage = await trackedUpdateHistory(repo, serving, revisions.at(-1)!, 10, 0);
    const continuation = await trackedUpdateHistory(repo, serving, revisions.at(-1)!, 10, firstPage.length);
    expect(firstPage).toHaveLength(10);
    expect(continuation).toEqual([revisions[0]]);
  });

  test("reads the running revision from package.json and git", async () => {
    const running = await readRevision(checkout, "HEAD");
    expect(running.version).toBe("1.0.0");
    expect(running.sha).toBe(firstSha);
    expect(running.short).toBe(firstSha.slice(0, 7));
    expect(Date.parse(running.date)).not.toBeNaN();
  });

  test("a newer tip is update-available with commits, version and the changelog delta", async () => {
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.relation).toBe("behind");
    expect(outcome.behind).toBe(5);
    expect(outcome.available?.sha).toBe(tipSha);
    expect(outcome.available?.version).toBe("1.0.1");
    expect(outcome.delta?.commits.map((commit) => commit.subject).sort()).toEqual([
      "Explain the side change",
      "Fix the header",
      "Release 1.0.1",
      "Say when the check fails",
      "Tidy the step rows",
    ]);
    expect(outcome.delta?.summary.groups.map((group) => [group.type, group.items])).toEqual([
      ["Fixed", ["A later fix (#5)"]],
      ["Changed", ["Second release (#2)"]],
    ]);
    expect(outcome.delta?.summary.commitCount).toBe(5);
    expect(outcome.delta?.summary.entryCount).toBe(2);
    const state = applyCheck(initialCheck(), outcome, new Date("2026-09-22T12:04:00"), 60);
    expect(state.check.state).toBe("update-available");
    expect(state.available?.sha).toBe(tipSha);
  });

  test("merge commits are left out of the list and the count, and every SHA is spelled with 7 characters", async () => {
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.delta?.commits.some((commit) => commit.subject.startsWith("Merge "))).toBe(false);
    for (const commit of outcome.delta!.commits) expect(commit.short).toMatch(/^[0-9a-f]{7}$/);
    expect(outcome.available?.short).toBe(tipSha.slice(0, 7));
  });

  test("compares the remote with the installed release, which need not be HEAD", async () => {
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main", installed: tipSha });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.relation).toBe("equal");
    expect(outcome.installed.sha).toBe(tipSha);
    expect(outcome.installed.version).toBe("1.0.1");
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(firstSha);
  });

  test("a bare check repository learns the installed revision from the remote first (managed mode)", async () => {
    const bare = join(root, "check.git");
    await git(root, "init", "--bare", bare);
    const outcome = await checkForUpdate({ repo: bare, remote, branch: "main", installed: firstSha, fetchInstalled: true });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.installed.version).toBe("1.0.0");
    expect(outcome.relation).toBe("behind");
    expect(outcome.available?.sha).toBe(tipSha);
    expect(outcome.delta?.commits).toHaveLength(5);
  });

  test("the fetch lands on refs/self-update/tip and moves nothing else", async () => {
    expect(await git(checkout, "rev-parse", "refs/self-update/tip")).toBe(tipSha);
    expect(await git(checkout, "rev-parse", "HEAD")).toBe(firstSha);
    expect(await git(checkout, "status", "--porcelain")).toBe("");
  });

  test("a failed check keeps the previous available revision and carries git's message", async () => {
    const before = applyCheck(initialCheck(), await checkForUpdate({ repo: checkout, remote, branch: "main" }), new Date(), 60);
    const moved = `${remote}-moved`;
    renameSync(remote, moved);
    try {
      const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
      expect(outcome.ok).toBe(false);
      if (outcome.ok) return;
      expect(outcome.error).toContain(remote);
      const after = applyCheck(before, outcome, new Date("2026-09-22T12:05:00"), 60);
      expect(after.check.state).toBe("failed");
      expect(after.check.error).toBe(outcome.error);
      expect(after.available?.sha).toBe(tipSha);
      expect(after.check.delta?.commits).toHaveLength(5);
    } finally {
      renameSync(moved, remote);
    }
  });

  test("after checking out the tip the install is up to date", async () => {
    await git(checkout, "checkout", "--detach", tipSha);
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.relation).toBe("equal");
    expect(outcome.available).toBeNull();
    expect(applyCheck(initialCheck(), outcome, new Date(), 60).check.state).toBe("up-to-date");
  });

  test("a checkout ahead of the remote is up to date and says it is ahead", async () => {
    await git(checkout, "checkout", "-b", "local-work");
    writeFileSync(join(checkout, "local.txt"), "ahead\n");
    await git(checkout, "add", ".");
    await git(checkout, "commit", "-m", "Local commit");
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.relation).toBe("ahead");
    expect(outcome.ahead).toBe(1);
    const state = applyCheck(initialCheck(), outcome, new Date(), 60);
    expect(state.check.state).toBe("up-to-date");
    expect(state.check.relation).toBe("ahead");
    expect(state.check.ahead).toBe(1);
  });

  test("a checkout that diverged is still update-available", async () => {
    writeFileSync(join(work, "notes.txt"), "remote moved on\n");
    await git(work, "commit", "-am", "Remote moves on");
    await git(work, "push", "origin", "main");
    const outcome = await checkForUpdate({ repo: checkout, remote, branch: "main" });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.relation).toBe("diverged");
    const state = applyCheck(initialCheck(), outcome, new Date(), 60);
    expect(state.check.state).toBe("update-available");
    expect(state.check.relation).toBe("diverged");
  });
});

test("tracked revision prefixes resolve only branch ancestors and refuse ambiguous history", async () => {
  const { resolveTrackedRevision } = await import("./git");
  expect(await resolveTrackedRevision(checkout, remote, "main", tipSha.slice(0, 9))).toBe(tipSha);
  expect(await resolveTrackedRevision(checkout, remote, "main", tipSha)).toBe(tipSha);
  await expect(resolveTrackedRevision(checkout, remote, "main", "ffffffff")).rejects.toThrow("not found");
  const prefix = "12345678";
  await expect(resolveTrackedRevision(checkout, remote, "main", prefix, async () => ({ code: 0, stderr: "", stdout: `${prefix}${"a".repeat(32)}\n${prefix}${"b".repeat(32)}\n` }))).rejects.toThrow("pass more characters");
});

test("ancestry uses the fetched commit when the branch advances immediately after fetch", async () => {
  const source = join(root, "advancing.git");
  await git(root, "init", "--bare", source);
  await git(source, "fetch", remote, tipSha);
  await git(source, "update-ref", "refs/heads/main", firstSha);
  const repo = join(root, "ancestry.git");
  await git(root, "init", "--bare", repo);
  let advanced = false;
  const advanceAfterFetch: typeof runGit = async (args, cwd) => {
    const result = await runGit(args, cwd);
    if (args[0] === "fetch" && result.code === 0) {
      await git(source, "update-ref", "refs/heads/main", tipSha, firstSha);
      advanced = true;
    }
    return result;
  };
  expect(await targetOnCurrentBranch(repo, pathToFileURL(source).href, "main", firstSha, advanceAfterFetch)).toBe(true);
  expect(advanced).toBe(true);
  expect((await runGit(["cat-file", "-e", tipSha], repo)).code).not.toBe(0);
});


test("simultaneous fetches into one repository all succeed although they share the tip ref", async () => {
  const sources = await Promise.all([firstSha, tipSha].map(async (sha, index) => {
    const source = join(root, `shared-tip-${index}.git`);
    await git(root, "init", "--bare", source);
    await git(source, "fetch", remote, sha);
    await git(source, "update-ref", "refs/heads/main", sha);
    return pathToFileURL(source).href;
  }));
  const repo = join(root, "shared-tip.git");
  await git(root, "init", "--bare", repo);
  for (let round = 0; round < 5; round++) {
    const answers = await Promise.all(Array.from({ length: 6 }, (_, index) =>
      targetOnCurrentBranch(repo, sources[index % 2]!, "main", firstSha)));
    expect(answers).toEqual(Array(6).fill(true));
  }
});

test("a tip ref that stays locked fails the fetch with git's own reason after a bounded number of attempts", async () => {
  let fetches = 0;
  const locked: typeof runGit = async (args, cwd) => {
    if (args[0] !== "fetch") return runGit(args, cwd);
    fetches++;
    return { code: 1, stdout: "", stderr: "error: cannot lock ref 'refs/self-update/tip': is at a but expected b\n" };
  };
  await expect(targetOnCurrentBranch(checkout, remote, "main", firstSha, locked)).rejects.toThrow("cannot lock ref");
  expect(fetches).toBe(5);
  fetches = 0;
  const offline: typeof runGit = async (args, cwd) => {
    if (args[0] !== "fetch") return runGit(args, cwd);
    fetches++;
    return { code: 128, stdout: "", stderr: "fatal: unable to access the remote\n" };
  };
  await expect(targetOnCurrentBranch(checkout, remote, "main", firstSha, offline)).rejects.toThrow("unable to access");
  expect(fetches).toBe(1);
});

test("managed history follows first parents and honors an explicit page limit", async () => {
  const [tip, parent, side] = (await git(work, "rev-list", "--parents", "-n", "1", tipSha)).split(" ");
  expect(side).toBeDefined();
  const initial = await trackedUpdateHistory(work, firstSha, tip!);
  expect(initial.slice(0, 2)).toEqual([tip, parent]);
  expect(initial).not.toContain(side);
  const tree = await git(work, "rev-parse", `${tip}^{tree}`);
  const later: string[] = [];
  for (let index = 0; index < 11; index++) {
    later.unshift(await git(work, "commit-tree", tree, "-p", later[0] ?? tip!, "-m", `Candidate ${index}`));
  }
  expect(await trackedUpdateHistory(work, firstSha, later[0]!, 10)).toEqual(later.slice(0, 10));
  expect(await trackedUpdateHistory(work, firstSha, later[0]!)).toEqual([...later, ...initial]);
  const range = await updateRange(work, firstSha, parent!);
  expect(range.behind).toBeGreaterThan(0);
  expect(range.delta.commits.map(commit => commit.short)).not.toContain(side!.slice(0, 7));
});

// Owner request 2026-11-22: updates take the newest main commit whose CI
// passed. Red and unfinished tips are skipped, never waited behind.
describe("a check selects the newest green revision for each judge", () => {
  const judge = (verdicts: Record<string, GreenVerdict["state"]>, judged: string[]) => async (sha: string): Promise<GreenVerdict> => {
    judged.push(sha);
    return { state: verdicts[sha] ?? "green" };
  };
  // Its own remote, frozen at the fixture tip; earlier cases move the shared one.
  const greenRemote = join(root, "green-remote.git");
  const greenCheckout = join(root, "green-checkout");
  beforeAll(async () => {
    await git(root, "init", "--bare", "--initial-branch=main", greenRemote);
    await git(work, "push", greenRemote, `${tipSha}:refs/heads/main`);
    await git(root, "clone", greenRemote, greenCheckout);
  });
  const mainline = async () => (await git(work, "rev-list", "--first-parent", `${firstSha}..${tipSha}`)).split("\n");

  test("Update and automatic updates skip a red and an unfinished tip, each by its own policy", async () => {
    const [tip, unfinished, optionalRed, older] = await mainline();
    const manual: string[] = [], auto: string[] = [];
    const outcome = await checkForUpdate({ repo: greenCheckout, remote: greenRemote, branch: "main", installed: firstSha, green: {
      manual: judge({ [tip!]: "red", [unfinished!]: "pending" }, manual),
      // Automatic updates also refuse a red optional check; Update does not.
      auto: judge({ [tip!]: "red", [unfinished!]: "pending", [optionalRed!]: "red" }, auto),
    } });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(manual).toEqual([tip, unfinished, optionalRed]);
    expect(auto).toEqual([tip, unfinished, optionalRed, older]);
    expect(outcome.relation).toBe("behind");
    expect(outcome.available?.sha).toBe(optionalRed);
    expect(outcome.autoTarget?.sha).toBe(older);
    // What Update offers is counted and described up to that revision.
    expect(outcome.behind).toBe(Number(await git(work, "rev-list", "--count", `${firstSha}..${optionalRed}`)));
    expect(outcome.delta?.commits.map(commit => commit.subject)).toEqual(["Tidy the step rows", "Fix the header", "Release 1.0.1"]);
    expect(applyCheck(initialCheck(), outcome, new Date(0), 15)).toMatchObject({ available: { sha: optionalRed }, autoTarget: { sha: older }, check: { state: "update-available" } });
  });

  test("without a green revision Update offers the tip and automatic updates have no target", async () => {
    const [tip] = await mainline();
    const outcome = await checkForUpdate({ repo: greenCheckout, remote: greenRemote, branch: "main", installed: firstSha, green: {
      manual: async () => ({ state: "red" }), auto: async () => ({ state: "pending" }),
    } });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.available?.sha).toBe(tip);
    expect(outcome.autoTarget).toBeNull();
  });

  test("an unreadable verdict chooses nothing older than the revision it could not judge", async () => {
    const [tip] = await mainline();
    const manual: string[] = [], auto: string[] = [];
    const outcome = await checkForUpdate({ repo: greenCheckout, remote: greenRemote, branch: "main", installed: firstSha, green: {
      manual: judge({ [tip!]: "unknown" }, manual), auto: judge({ [tip!]: "unknown" }, auto),
    } });
    if (!outcome.ok) throw new Error(outcome.error);
    expect([manual, auto]).toEqual([[tip], [tip]]);
    expect(outcome.available?.sha).toBe(tip);
    expect(outcome.autoTarget).toBeNull();
  });

  test("an install on a pull request's own commit is never offered an older mainline revision", async () => {
    const side = await git(work, "rev-parse", `${tipSha}^2`);
    const judged: string[] = [];
    const outcome = await checkForUpdate({ repo: greenCheckout, remote: greenRemote, branch: "main", installed: side, green: {
      manual: judge({ [tipSha]: "red" }, judged), auto: judge({ [tipSha]: "red" }, judged),
    } });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(judged).toEqual([tipSha, tipSha]);
    expect(outcome.available?.sha).toBe(tipSha);
    expect(outcome.autoTarget).toBeNull();
  });

  test("without judges the check offers the tip and judges nothing for automatic updates", async () => {
    const outcome = await checkForUpdate({ repo: greenCheckout, remote: greenRemote, branch: "main", installed: firstSha });
    if (!outcome.ok) throw new Error(outcome.error);
    expect(outcome.available?.sha).toBe(tipSha);
    expect("autoTarget" in outcome).toBe(false);
  });
});
