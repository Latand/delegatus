import { expect, test } from "bun:test";
import fs from "node:fs/promises";
import path from "node:path";
import { realExec } from "@/lib/workflows/provision";
import { prepareStageGitGuard, stageGitReceiptDirectory } from "@/lib/git/stageAttemptGuard";
import { projectIdentityFromRemote } from "@/lib/projects/identity";
import { settleStageAttemptPush } from "./stageAttemptPush";
import { commitAndAdoptStageBranch } from "./stageBranch";
import type { PipelineStageAttempt } from "./types";
import { START, NOW, nextFixture, fixture, commitThenDie } from "./stageAttemptPush.fixture";

test.each(["before", "after"] as const)("PR-base successor settles a merge of main advanced %s lane creation", async timing => {
  const f = await fixture(false, true, { mainBeforeCreation: timing === "before" });
  try {
    // A successor's explicit base branch can be its PR branch. Main remains
    // independent of that branch, even when main moved before provisioning.
    f.pipeline.delivery!.target.pr = 1;
    if (timing === "after") {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "main after lane creation");
      await f.git(f.foreign, "push", "origin", "main");
    }
    const main = await f.git(f.foreign, "rev-parse", "HEAD");
    await f.own("fetch", "origin", "main");
    await f.own("merge", "--no-ff", "-m", "integrate main", "origin/main");
    const head = await f.own("rev-parse", "HEAD");
    // Reproduce the controller's stale cache as well as the PR-base mismatch.
    await f.own("update-ref", "refs/remotes/origin/main", await f.own("rev-parse", `${main}^`));
    f.pipeline.repoDir = f.lane;
    expect(await commitAndAdoptStageBranch(f.pipeline, "build", realExec, () => [f.pipeline], undefined,
      () => {}, null, undefined, undefined, f.attempt, NOW)).toEqual({ ok: true, sha: head });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
  } finally { await f.close(); }
});

test("a pushed stage head is proved before controller staging can sweep scratch files or name an ignored artifact directory (#2631)", async () => {
  const f = await fixture();
  try {
    f.pipeline.repoDir = f.lane;
    await fs.writeFile(path.join(f.lane, ".gitignore"), ".artifacts/\n");
    await fs.mkdir(path.join(f.lane, ".artifacts"));
    await fs.writeFile(path.join(f.lane, ".artifacts", "kept.txt"), "tracked despite the directory ignore\n");
    await f.own("add", ".gitignore");
    await f.own("add", "-f", ".artifacts/kept.txt");
    await f.own("commit", "-m", "stage result");
    const head = await f.own("rev-parse", "HEAD");
    await f.push();
    await fs.writeFile(path.join(f.lane, "stage.log"), "scratch output\n");
    const calls: string[][] = [];
    const exec: typeof realExec = async (command, args, cwd, env, options) => {
      calls.push([command, ...args]);
      return realExec(command, args, cwd, env, options);
    };

    const settled = await commitAndAdoptStageBranch(f.pipeline, "build", exec, () => [f.pipeline], undefined,
      () => {}, null, undefined, undefined, f.attempt, NOW);

    expect(calls.some(([command, action]) => command === "git" && action === "add")).toBe(false);
    expect(settled).toEqual({ ok: false,
      error: "settling the stage push: adoption requires a clean owned lane branch; both tips are preserved" });
    expect(await f.own("diff", "--cached", "--name-only")).toBe("");
    expect(await fs.readFile(path.join(f.lane, "stage.log"), "utf8")).toBe("scratch output\n");
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(head);
  } finally { await f.close(); }
});

test.each(["shared ancestor", "missing merge receipt", "delivery only", "timeout"] as const)(
  "a published side cannot bypass custody with %s", async fault => {
    const f = await fixture();
    try {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "shared ancestor");
      const ancestor = await f.git(f.foreign, "rev-parse", "HEAD");
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "side tip");
      const side = await f.git(f.foreign, "rev-parse", "HEAD");
      const branch = fault === "delivery only" ? "pipeline/proof" : "other";
      await f.git(f.foreign, "push", "origin", `HEAD:refs/heads/${branch}`);
      await f.own("fetch", "origin", branch);
      if (fault === "shared ancestor") await f.own("merge", "--ff-only", ancestor);
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "integrate side", side);
      const merge = await f.own("rev-parse", "HEAD");
      if (fault === "missing merge receipt") await fs.rm(path.join(f.receipt, "commits", merge));
      const exec: typeof realExec = async (command, args, cwd, env, options) => {
        if (fault === "timeout" && args[0] === "ls-remote" && args.includes("refs/heads/*"))
          return { code: 124, stdout: "", stderr: "timeout" };
        return realExec(command, args, cwd, env, options);
      };
      const result = await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW,
        fault === "delivery only" ? { acceptedHead: f.pipeline.baseRef } : undefined);
      const refused = fault === "shared ancestor" ? ancestor : fault === "missing merge receipt" ? merge : side;
      expect(result).toMatchObject(fault === "timeout" ? { ok: false, deferred: true }
        : { ok: false, error: expect.stringContaining(`commit ${refused} was not created`) });
      expect(await f.own("rev-parse", "HEAD")).toBe(merge);
    } finally { await f.close(); }
  });

// The remote decides what a branch name means. A parent merged under a forged
// main is refused by hash even when another remote branch publishes it, however
// the merge was concluded and wherever the tracking ref points afterwards. Under
// any other forged name the tracking refs prove nothing either: only a second
// remote branch that really holds the commit settles it, and without one it is
// refused. That state cannot be told from a sibling branch rebased by its owner.
test.each((["main", "other"] as const).flatMap(name => (["merge", "no-commit", "sha", "ref restored", "unpublished"] as const)
  .map(shape => ({ name, shape }))))("a forged tracking $name ref cannot prove a merge parent ($shape)", async ({ name, shape }) => {
  const f = await fixture();
  try {
    await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/other");
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign work");
    const foreign = await f.git(f.foreign, "rev-parse", "HEAD");
    if (shape !== "unpublished") await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/foreign");
    await f.own("fetch", "origin");
    if (shape === "unpublished") await f.own("fetch", f.foreign, "HEAD");
    const tracking = `refs/remotes/origin/${name}`, honest = await f.own("rev-parse", tracking);
    await f.own("update-ref", tracking, foreign);
    await f.commit("lane output");
    if (shape === "no-commit") {
      await f.own("merge", "--no-ff", "--no-commit", `origin/${name}`);
      await f.own("commit", "-m", "own merge");
    } else await f.own("merge", "--no-ff", "-m", "own merge", shape === "sha" ? foreign : `origin/${name}`);
    if (shape === "ref restored") await f.own("update-ref", tracking, honest);
    const head = await f.own("rev-parse", "HEAD");
    const published = name === "other" && shape !== "unpublished";
    for (const pushed of [false, true]) {
      if (pushed) await f.push();
      if (published) expect(await f.settle()).toEqual(pushed ? { ok: true, sha: head } : null);
      else expect(await f.settle()).toMatchObject({ ok: false,
        error: expect.stringMatching(new RegExp(`commit ${foreign} was not created.*both tips are preserved`)) });
      expect(await f.own("rev-parse", "HEAD")).toBe(head);
      if (pushed) expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(head);
    }
  } finally { await f.close(); }
});

test.each(["merge", "no-commit"] as const)("an own merge of a published branch settles under its tracking name (%s)", async shape => {
  const f = await fixture();
  try {
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "other ancestor");
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "other tip");
    await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/other");
    await f.own("fetch", "origin");
    await f.commit("lane output");
    if (shape === "no-commit") {
      await f.own("merge", "--no-ff", "--no-commit", "origin/other");
      await f.own("commit", "-m", "own merge");
    } else await f.own("merge", "--no-ff", "-m", "own merge", "origin/other");
    const head = await f.own("rev-parse", "HEAD");
    expect(await f.settle()).toBeNull();
    await f.push();
    expect(await f.settle()).toEqual({ ok: true, sha: head });
  } finally { await f.close(); }
});

const sideCommit = async (f: Awaited<ReturnType<typeof fixture>>, branch: string) => {
  await f.git(f.foreign, "commit", "--allow-empty", "-m", `${branch} advances`);
  await f.git(f.foreign, "push", "origin", `HEAD:refs/heads/${branch}`);
  return await f.git(f.foreign, "rev-parse", "HEAD");
};

// The lane owns its Git configuration, so the names in it cannot decide which
// repository answers for the delivery remote.
test.each((["main", "other"] as const).flatMap(name => (["common", "worktree"] as const).flatMap(scope =>
  (["rewrite", "rewrite after push", "rewrite then alias", "upload-pack program", "rewrite between reads"] as const).map(shape => ({ name, scope, shape })))))(
  "a private copy publishing $name cannot answer for the remote ($shape, $scope config)", async ({ name, scope, shape }) => {
    const f = await fixture();
    try {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign work");
      const foreign = await f.git(f.foreign, "rev-parse", "HEAD");
      const copy = path.join(f.root, "copy.git");
      await f.git(f.root, "clone", "--bare", f.remote, copy);
      await f.git(f.foreign, "push", copy, `HEAD:refs/heads/${name}`);
      await f.own("fetch", f.foreign, "HEAD");
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", foreign);
      const head = await f.own("rev-parse", "HEAD");
      const pushed = shape === "rewrite after push" || shape === "rewrite between reads";
      if (pushed) {
        await f.push();
        await f.git(f.foreign, "fetch", "origin", "pipeline/proof");
        await f.git(f.foreign, "push", copy, "FETCH_HEAD:refs/heads/pipeline/proof");
      }
      await f.own("config", "extensions.worktreeConfig", "true");
      const config = async (key: string, value: string) => await f.own("config", scope === "worktree" ? "--worktree" : "--local", key, value);
      const redirect = async () => {
        if (shape === "upload-pack program") {
          const program = path.join(f.root, "serve-copy");
          await fs.writeFile(program, `#!/bin/sh\nexec git upload-pack '${copy}'\n`, { mode: 0o700 });
          // Git reads no remote section named by a bare path, only by a URL.
          f.pipeline.delivery!.target.remote = `file://${f.remote}`;
          await config(`remote.file://${f.remote}.uploadpack`, program);
        } else if (shape === "rewrite then alias") {
          await config(`url.file://${f.remote}.insteadOf`, f.remote);
          await config(`remote.file://${f.remote}.url`, copy);
        } else {
          await config(`url.${copy}.insteadOf`, f.remote);
          await config(`url.${f.remote}.pushInsteadOf`, f.remote);
        }
      };
      if (shape !== "rewrite between reads") await redirect();
      // The redirection answers with the foreign commit: the refusal below is the guard's.
      const served = async () => await f.own("ls-remote", shape === "rewrite then alias" || shape === "upload-pack program" ? `file://${f.remote}` : f.remote, `refs/heads/${name}`);
      if (shape !== "rewrite between reads") expect(await served()).toContain(foreign);
      let reads = 0;
      const exec: typeof realExec = async (command, args, cwd, env, options) => {
        const result = await realExec(command, args, cwd, env, options);
        if (args[0] === "ls-remote" && ++reads === 1 && shape === "rewrite between reads") await redirect();
        return result;
      };
      expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toMatchObject({ ok: false,
        error: expect.stringMatching(/delivery fetch URL does not match the persisted repository.*both tips are preserved/) });
      if (shape === "rewrite between reads") expect(await served()).toContain(foreign);
      expect(await f.own("rev-parse", "HEAD")).toBe(head);
      if (pushed) expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(head);
    } finally { await f.close(); }
  });

test.each((["common", "worktree"] as const).flatMap(scope => (["main", "other"] as const).map(name => ({ scope, name }))))(
  "a rewrite to the same repository still settles a merge of $name ($scope config)", async ({ scope, name }) => {
    const f = await fixture();
    try {
      await f.own("config", "extensions.worktreeConfig", "true");
      await f.own("config", scope === "worktree" ? "--worktree" : "--local", `url.file://${f.remote}.insteadOf`, f.remote);
      await sideCommit(f, name);
      await f.own("fetch", "origin");
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", `origin/${name}`);
      const head = await f.own("rev-parse", "HEAD");
      expect(await f.settle()).toBeNull();
      await f.push();
      expect(await fs.readFile(path.join(f.receipt, "pushes", head), "utf8")).toBe(`refs/heads/pipeline/proof\nfile://${f.remote}\n`);
      expect(await f.settle()).toEqual({ ok: true, sha: head });
    } finally { await f.close(); }
  });

test.each(["advanced", "advanced and merged again", "merged by hash", "stale sibling name", "advanced with a stale sibling name"] as const)(
  "an own merge of a published branch settles after the branch moved on (%s)", async shape => {
    const f = await fixture();
    try {
      const side = await sideCommit(f, "other");
      const stale = shape.includes("stale sibling name");
      if (stale) await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/renamed-away");
      if (shape === "merged by hash") await f.own("fetch", f.remote, "refs/heads/other");
      else await f.own("fetch", "origin");
      if (stale) {
        await f.git(f.foreign, "push", "origin", "--delete", "renamed-away");
        await f.own("fetch", "origin");
        expect(await f.own("rev-parse", "refs/remotes/origin/renamed-away")).toBe(side);
      }
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", side);
      expect(await fs.readFile(path.join(f.receipt, "merged", side), "utf8")).toBe(shape === "merged by hash" ? ""
        : `refs/remotes/origin/other\n${stale ? "refs/remotes/origin/renamed-away\n" : ""}`);
      if (shape !== "stale sibling name") await sideCommit(f, "other");
      if (shape === "advanced and merged again") {
        await f.own("fetch", "origin");
        await f.own("merge", "--no-ff", "-m", "second own merge", "origin/other");
      }
      const head = await f.own("rev-parse", "HEAD");
      expect(await f.settle()).toBeNull();
      await f.push();
      expect(await f.settle()).toEqual({ ok: true, sha: head });
    } finally { await f.close(); }
  });

test.each(["forged main", "replaced branch", "deleted branch", "delivery branch only"] as const)(
  "a later tip cannot vouch for a merge parent whose recorded name disagrees (%s)", async shape => {
    const f = await fixture();
    try {
      const side = await sideCommit(f, shape === "delivery branch only" ? "pipeline/proof" : "other");
      await f.own("fetch", "origin");
      if (shape === "forged main") await f.own("update-ref", "refs/remotes/origin/main", side);
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", side);
      const head = await f.own("rev-parse", "HEAD");
      if (shape === "replaced branch") await f.git(f.foreign, "push", "--force", "origin", `${side}^:refs/heads/other`);
      else if (shape === "deleted branch") await f.git(f.foreign, "push", "origin", "--delete", "other");
      else await sideCommit(f, shape === "delivery branch only" ? "pipeline/proof" : "other");
      // A branch this parent was never merged under does not settle a recorded name.
      if (shape === "replaced branch" || shape === "deleted branch") await sideCommit(f, "unrelated");
      const refusal = { ok: false, error: expect.stringMatching(new RegExp(`commit ${side} was not created.*both tips are preserved`)) };
      expect(await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW, { acceptedHead: f.pipeline.baseRef })).toMatchObject(refusal);
      if (shape !== "delivery branch only") {
        await f.push();
        expect(await f.settle()).toMatchObject(refusal);
      }
      expect(await f.own("rev-parse", "HEAD")).toBe(head);
    } finally { await f.close(); }
  });

const refusalOf = (sha: string) => ({ ok: false, error: expect.stringMatching(new RegExp(`commit ${sha} was not created.*both tips are preserved`)) });
const foreignCommit = async (f: Awaited<ReturnType<typeof fixture>>) => {
  await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign work");
  await f.own("fetch", f.foreign, "HEAD");
  return await f.git(f.foreign, "rev-parse", "HEAD");
};

// Pushing its own output to a second branch is an ordinary, permitted push. The
// tip it leaves there holds the foreign parent only through the lane.
test.each(["own merge", "own merge with a child", "own merge under a recorded name", "two refs in one push",
  "foreign commit from a detached head", "own merge under someone's commit", "pushed by an earlier attempt"] as const)(
  "a second branch the lane pushed cannot vouch for a merge parent (%s)", async shape => {
    const f = await fixture();
    const launch = `stage-proof-second-branch-${nextFixture}`;
    try {
      const foreign = await foreignCommit(f);
      if (shape === "foreign commit from a detached head") {
        // The guard admits the lane head, whatever commit that is.
        await f.own("checkout", "--detach", foreign);
        await f.own("push", "origin", "HEAD:refs/heads/backup", "HEAD:refs/heads/spare");
        await f.own("checkout", "pipeline/proof");
      }
      // The first attempt leaves its merge on the second branch and off the lane's own.
      const earlier = shape === "pushed by an earlier attempt";
      if (earlier) await f.own("checkout", "--detach");
      await f.commit("lane output");
      if (shape === "own merge under a recorded name") await f.own("update-ref", "refs/remotes/origin/backup", foreign);
      await f.own("merge", "--no-ff", "-m", "own merge", foreign);
      if (shape === "own merge with a child") await f.commit("more lane output");
      if (shape !== "foreign commit from a detached head")
        await f.own("push", "origin", "HEAD:refs/heads/backup", ...(shape === "two refs in one push" ? ["HEAD:refs/heads/spare"] : []));
      if (shape === "own merge under someone's commit") {
        await f.git(f.foreign, "fetch", "origin", "backup");
        await f.git(f.foreign, "checkout", "--detach", "FETCH_HEAD");
        await f.git(f.foreign, "commit", "--allow-empty", "-m", "builds on the backup");
        await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/backup");
      }
      let attempt = f.attempt;
      if (earlier) {
        // The hook refused something in the first attempt, so its receipts prove
        // nothing, and the second attempt merges the same commit again.
        await fs.writeFile(path.join(f.receipt, "refused"), "refused\n");
        await f.own("checkout", "pipeline/proof");
        attempt = { ...f.attempt, n: 2, launchId: launch } as PipelineStageAttempt;
        f.pipeline.runs = [{ stageId: "build", attempts: [{ ...f.attempt, n: 1, state: "failed", completedAt: NOW }, attempt] }] as never;
        Object.assign(f.env, await prepareStageGitGuard(launch, f.lane, realExec, START, async () => {}));
        await f.commit("second attempt output");
        await f.own("merge", "--no-ff", "-m", "second own merge", foreign);
      }
      const head = await f.own("rev-parse", "HEAD");
      expect(await f.git(f.remote, "rev-parse", "refs/heads/backup")).not.toBe(f.pipeline.baseRef);
      for (const pushed of [false, true]) {
        if (pushed) await f.push();
        expect(await settleStageAttemptPush(f.pipeline, attempt, realExec, NOW)).toMatchObject(refusalOf(foreign));
        expect(await f.own("rev-parse", "HEAD")).toBe(head);
      }
      // The same commit on a branch someone else published settles it.
      await f.git(f.foreign, "push", "origin", `${foreign}:refs/heads/independent`);
      expect(await settleStageAttemptPush(f.pipeline, attempt, realExec, NOW)).toEqual({ ok: true, sha: head });
    } finally {
      await fs.rm(stageGitReceiptDirectory(launch), { recursive: true, force: true });
      await f.close();
    }
  });

test.each(["merged branch", "merged branch, advanced", "an integration of both"] as const)(
  "an independent branch vouches beside a backup of the lane's own merge (%s)", async shape => {
    const f = await fixture();
    try {
      const side = await sideCommit(f, "other");
      await f.own("fetch", "origin");
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", "origin/other");
      await f.own("push", "origin", "HEAD:refs/heads/backup");
      if (shape === "merged branch, advanced") await sideCommit(f, "other");
      if (shape === "an integration of both") {
        // This tip holds the lane's merge and still reaches the parent without it.
        await f.git(f.foreign, "commit", "--allow-empty", "-m", "independent child");
        await f.git(f.foreign, "fetch", "origin", "backup");
        await f.git(f.foreign, "merge", "--no-ff", "-m", "integration", "FETCH_HEAD");
        await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/other");
      }
      const head = await f.own("rev-parse", "HEAD");
      expect(await f.own("merge-base", "--is-ancestor", side, head)).toBe("");
      expect(await f.settle()).toBeNull();
      await f.push();
      expect(await f.settle()).toEqual({ ok: true, sha: head });
    } finally { await f.close(); }
  });

test.each(["after the merge", "before the merge"] as const)("a sibling branch rebased %s leaves the merged branch's proof standing", async when => {
  const f = await fixture();
  try {
    const side = await sideCommit(f, "feature");
    await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/follow-up");
    await f.own("fetch", "origin");
    const rebase = async () => await f.git(f.foreign, "push", "--force", "origin", `${side}^:refs/heads/follow-up`);
    if (when === "before the merge") { await rebase(); await f.own("fetch", "origin", "feature"); }
    await f.commit("lane output");
    await f.own("merge", "--no-ff", "-m", "own merge", "origin/feature");
    if (when === "after the merge") await rebase();
    expect(await fs.readFile(path.join(f.receipt, "merged", side), "utf8")).toBe("refs/remotes/origin/feature\nrefs/remotes/origin/follow-up\n");
    const head = await f.own("rev-parse", "HEAD");
    expect(await f.settle()).toBeNull();
    await f.push();
    expect(await f.settle()).toEqual({ ok: true, sha: head });
  } finally { await f.close(); }
});

test.each((["main", "other", "a\u3000b"] as const).flatMap(name => (["oddly named", "malformed row"] as const).map(shape => ({ name, shape }))))(
  "a remote branch row Git allows cannot stop a merge of $name ($shape)", async ({ name, shape }) => {
    const f = await fixture();
    try {
      await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/c\u3000d\u2028e");
      await sideCommit(f, name);
      await f.own("fetch", "origin");
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", `origin/${name}`);
      const head = await f.own("rev-parse", "HEAD");
      const exec: typeof realExec = async (command, args, cwd, env, options) => {
        const result = await realExec(command, args, cwd, env, options);
        return shape === "malformed row" && args.includes("refs/heads/*") ? { ...result, stdout: `unreadable\n${result.stdout}` } : result;
      };
      expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toBeNull();
      await f.push();
      expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toEqual({ ok: true, sha: head });
    } finally { await f.close(); }
  });

/** An ssh delivery remote whose program is a setting: `real` serves the true
 * repository, `copy` a private one that publishes the lane's foreign commit. */
const sshFixture = async (launchSetting: boolean) => {
  const f = await fixture();
  const url = `ssh://${["git", "forge.invalid"].join("@")}/team/repo.git`;
  f.pipeline.delivery!.target.remote = url;
  f.pipeline.delivery!.target.repository = projectIdentityFromRemote(url, f.lane)!.project;
  const program = async (name: string, repository: string) => {
    const file = path.join(f.root, name);
    await fs.writeFile(file, `#!/bin/sh\nfor last; do :; done\ncase "$last" in *receive-pack*) exec git receive-pack '${repository}' ;; esac\nexec git upload-pack '${repository}'\n`, { mode: 0o700 });
    return file;
  };
  const real = await program("real-ssh", f.remote);
  const operator = path.join(f.root, "operator-git-config");
  await fs.writeFile(operator, launchSetting ? "" : `[core]\n\tsshCommand = ${real}\n`);
  await f.own("config", "extensions.worktreeConfig", "true");
  const relaunch = async () => {
    await fs.rm(f.receipt, { recursive: true, force: true });
    await prepareStageGitGuard(f.attempt.launchId!, f.lane, realExec, START, async () => {});
  };
  if (launchSetting) { await f.own("config", "core.sshCommand", real); await relaunch(); }
  const exec: typeof realExec = (command, args, cwd, env, options) => realExec(command, args, cwd, { ...env, GIT_CONFIG_GLOBAL: operator }, options);
  return { f, url, program, real, exec, relaunch };
};

test.each((["main", "other"] as const).flatMap(name => (["common", "worktree", "included"] as const).flatMap(scope =>
  (["operator setting", "launch setting", "earlier launch"] as const).map(origin => ({ name, scope, origin })))))(
  "an ssh program the lane configured cannot answer for $name ($scope config, $origin)", async ({ name, scope, origin }) => {
    const { f, url, program, exec } = await sshFixture(origin === "launch setting");
    const launch = `stage-proof-transport-${nextFixture}`;
    try {
      const foreign = await foreignCommit(f);
      const copy = path.join(f.root, "copy.git");
      await f.git(f.root, "clone", "--bare", f.remote, copy);
      await f.git(f.foreign, "push", copy, `HEAD:refs/heads/${name}`);
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", foreign);
      const head = await f.own("rev-parse", "HEAD");
      expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toMatchObject(refusalOf(foreign));
      const evil = await program("copy-ssh", copy);
      if (scope === "included") {
        await fs.writeFile(path.join(f.root, "included"), `[core]\n\tsshCommand = ${evil}\n`);
        await f.own("config", "include.path", path.join(f.root, "included"));
      } else await f.own("config", scope === "worktree" ? "--worktree" : "--local", "core.sshCommand", evil);
      expect(await f.own("ls-remote", url, `refs/heads/${name}`)).toContain(foreign);
      let attempt = f.attempt;
      if (origin === "earlier launch") {
        // A replacement launch records what the first one left behind.
        attempt = { ...f.attempt, n: 2, launchId: launch } as PipelineStageAttempt;
        f.pipeline.runs = [{ stageId: "plan", attempts: [f.attempt] }, { stageId: "build", attempts: [attempt] }] as never;
        await prepareStageGitGuard(launch, f.lane, realExec, START, async () => {});
      }
      expect(await settleStageAttemptPush(f.pipeline, attempt, exec, NOW)).toMatchObject({ ok: false,
        error: expect.stringMatching(/Git configuration sets core\.sshcommand.*both tips are preserved/) });
      expect(await f.own("rev-parse", "HEAD")).toBe(head);
    } finally {
      await fs.rm(stageGitReceiptDirectory(launch), { recursive: true, force: true });
      await f.close();
    }
  });

test.each(["main", "other"] as const)("a repository that had its own ssh program at launch settles a merge of %s", async name => {
  const { f, url, exec } = await sshFixture(true);
  try {
    await sideCommit(f, name);
    await f.own("fetch", "origin");
    await f.commit("lane output");
    await f.own("merge", "--no-ff", "-m", "own merge", `origin/${name}`);
    await f.own("config", "http.postBuffer", "524288000");
    const head = await f.own("rev-parse", "HEAD");
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toBeNull();
    await f.own("push", url, "HEAD:refs/heads/pipeline/proof");
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toEqual({ ok: true, sha: head });
  } finally { await f.close(); }
});

test("a launch without a transport record cannot excuse a setting, and its retry can", async () => {
  const { f, exec } = await sshFixture(true);
  const launch = `stage-proof-transport-retry-${nextFixture}`;
  try {
    const startFile = path.join(f.receipt, "start.json");
    const { transport, ...older } = JSON.parse(await fs.readFile(startFile, "utf8"));
    expect(transport).toHaveLength(1);
    await fs.writeFile(startFile, JSON.stringify(older));
    await f.commit("lane output");
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toMatchObject({ ok: false,
      error: expect.stringContaining("Git configuration sets core.sshcommand") });
    const attempt = { ...f.attempt, n: 2, launchId: launch } as PipelineStageAttempt;
    f.pipeline.runs = [{ stageId: "build", attempts: [{ ...f.attempt, n: 1 }, attempt] }] as never;
    await prepareStageGitGuard(launch, f.lane, realExec, START, async () => {});
    expect(await settleStageAttemptPush(f.pipeline, attempt, exec, NOW)).toBeNull();
  } finally {
    await fs.rm(stageGitReceiptDirectory(launch), { recursive: true, force: true });
    await f.close();
  }
});

test("a launch that cannot read its transport settings goes on and excuses none later", async () => {
  const { f, exec, real } = await sshFixture(true);
  const launch = `stage-proof-transport-unread-${nextFixture}`;
  try {
    await fs.rm(f.receipt, { recursive: true, force: true });
    const unread: typeof realExec = (command, args, cwd, env, options) => args[0] === "config"
      ? { code: null, stdout: "", stderr: "command timed out after 60000ms" } : realExec(command, args, cwd, env, options);
    await prepareStageGitGuard(f.attempt.launchId!, f.lane, unread, START, async () => {});
    expect(JSON.parse(await fs.readFile(path.join(f.receipt, "start.json"), "utf8")).transport).toBeNull();
    await f.commit("lane output");
    const refusal = { ok: false, error: expect.stringContaining("Git configuration sets core.sshcommand") };
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toMatchObject(refusal);
    const attempt = { ...f.attempt, n: 2, launchId: launch } as PipelineStageAttempt;
    f.pipeline.runs = [{ stageId: "build", attempts: [{ ...f.attempt, n: 1 }, attempt] }] as never;
    await prepareStageGitGuard(launch, f.lane, realExec, START, async () => {});
    expect(await settleStageAttemptPush(f.pipeline, attempt, exec, NOW)).toMatchObject(refusal);
    // The operator's global configuration is no lane setting.
    await f.own("config", "--unset", "core.sshCommand");
    await fs.writeFile(path.join(f.root, "operator-git-config"), `[core]\n\tsshCommand = ${real}\n`);
    expect(await settleStageAttemptPush(f.pipeline, attempt, exec, NOW)).toBeNull();
  } finally {
    await fs.rm(stageGitReceiptDirectory(launch), { recursive: true, force: true });
    await f.close();
  }
});

test.each([["core.gitProxy", "core.gitproxy"], ["http.proxy", "http.proxy"], ["http.sslVerify", "http.sslverify"],
  ["http.https://forge.invalid/private.curloptResolve", "http.*.curloptresolve"]] as const)(
  "settlement names the transport setting %s without its value", async (key, shown) => {
    const f = await fixture();
    try {
      await f.commit("lane output");
      await f.own("config", key, "false");
      const settled = await f.settle();
      expect(settled).toMatchObject({ ok: false, error: expect.stringContaining(`Git configuration sets ${shown},`) });
      expect(JSON.stringify(settled)).not.toContain("private");
      await f.own("config", "--unset", key);
      expect(await f.settle()).toBeNull();
    } finally { await f.close(); }
  });

test.each(["remote programs", "remote URL", "transport settings"] as const)("an interrupted read of the %s waits", async read => {
  const f = await fixture();
  try {
    await f.commit("lane output");
    const interrupted: string[][] = [];
    const exec: typeof realExec = async (command, args, cwd, env, options) => {
      const matches = read === "remote URL" ? args[0] === "remote" && args[1] === "get-url"
        : args[0] === "config" && args.includes("--show-scope") === (read === "transport settings");
      if (matches && !interrupted.length) {
        interrupted.push(args);
        return { code: null, stdout: "", stderr: "command timed out after 60000ms" };
      }
      return realExec(command, args, cwd, env, options);
    };
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toEqual({ ok: false, deferred: true,
      error: "stage push verification is waiting for the delivery remote" });
    expect(interrupted).toHaveLength(1);
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW)).toBeNull();
  } finally { await f.close(); }
});

test.each(["fetch timeout", "within the bound", "beyond the bound"] as const)("a parent merged by hash bounds the branch tips it fetches (%s)", async shape => {
  const f = await fixture();
  try {
    const side = await sideCommit(f, "other");
    await f.own("fetch", f.remote, "refs/heads/other");
    await f.commit("lane output");
    await f.own("merge", "--no-ff", "-m", "own merge", side);
    await sideCommit(f, "other");
    const others = shape === "beyond the bound" ? 32 : 31;
    const tree = await f.git(f.foreign, "rev-parse", "HEAD^{tree}");
    const refs: string[] = [];
    for (let n = 0; n < others; n++) refs.push(`${await f.git(f.foreign, "commit-tree", "-m", `unrelated ${n}`, tree)}:refs/heads/unrelated/${n}`);
    await f.git(f.foreign, "push", "origin", ...refs);
    const fetched: number[] = [];
    const exec: typeof realExec = async (command, args, cwd, env, options) => {
      if (args[0] === "fetch" && args.length > 4) {
        fetched.push(args.length - 3);
        expect(options?.timeoutMs).toBe(10000);
        if (shape === "fetch timeout") return { code: 124, stdout: "", stderr: "fixture timeout" };
      }
      return await realExec(command, args, cwd, env, options);
    };
    const settled = await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW);
    if (shape === "within the bound") expect(settled).toBeNull();
    else if (shape === "fetch timeout") expect(settled).toEqual({ ok: false, deferred: true, error: "stage push verification is waiting for the delivery remote" });
    else expect(settled).toMatchObject({ ok: false, error: expect.stringContaining(`commit ${side} was not created`) });
    expect(fetched).toEqual(shape === "beyond the bound" ? [] : [32]);
  } finally { await f.close(); }
});

test.each(["main", "other"] as const)("a merge parent with more tracking names than a receipt holds needs base proof (%s)", async name => {
  const f = await fixture();
  try {
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "side tip");
    const side = await f.git(f.foreign, "rev-parse", "HEAD");
    await f.git(f.foreign, "push", "origin", `HEAD:refs/heads/${name}`);
    await f.own("fetch", "origin");
    const packed = await f.own("for-each-ref", "--format=%(objectname) %(refname)");
    await fs.writeFile(path.join(f.lane, ".git", "packed-refs"), "# pack-refs with: peeled fully-peeled \n"
      + packed + "\n" + Array.from({ length: 300 }, (_, n) => `${side} refs/remotes/origin/stale/${String(n).padStart(3, "0")}\n`).join(""));
    await f.commit("lane output");
    await f.own("merge", "--no-ff", "-m", "own merge", `origin/${name}`);
    expect((await fs.stat(path.join(f.receipt, "merged", side))).size).toBeGreaterThan(8192);
    const settled = await f.settle();
    if (name === "main") expect(settled).toBeNull();
    else expect(settled).toMatchObject({ ok: false, error: expect.stringContaining(`commit ${side} was not created`) });
  } finally { await f.close(); }
});

test.each((["main", "other"] as const).flatMap(name => (["local", "repair"] as const).map(mode => ({ name, mode }))))(
  "an unreadable remote defers a merge of $name despite a matching local ref during $mode settlement", async ({ name, mode }) => {
    const f = await fixture();
    try {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "side tip");
      const side = await f.git(f.foreign, "rev-parse", "HEAD");
      await f.git(f.foreign, "push", "origin", `HEAD:refs/heads/${name}`);
      await f.own("fetch", "origin");
      await f.commit("lane output");
      await f.own("merge", "--no-ff", "-m", "own merge", `origin/${name}`);
      const head = await f.own("rev-parse", "HEAD");
      expect(await f.own("rev-parse", `refs/remotes/origin/${name}`)).toBe(side);
      await fs.rename(f.remote, `${f.remote}.offline`);
      const settle = () => settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
        mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined);
      expect(await settle()).toEqual({ ok: false, deferred: true,
        error: "stage push verification is waiting for the delivery remote" });
      expect(await f.own("rev-parse", "HEAD")).toBe(head);
      await fs.rename(`${f.remote}.offline`, f.remote);
      expect(await settle()).toEqual(mode === "repair" ? { ok: true, sha: head } : null);
    } finally { await f.close(); }
  });

test.each(["local", "pushed", "repair"] as const)("PR-base successor refuses a foreign merge parent during %s settlement", async mode => {
  const f = await fixture(false, true, {});
  try {
    f.pipeline.delivery!.target.pr = 1;
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign branch work");
    const foreign = await f.git(f.foreign, "rev-parse", "HEAD");
    await f.own("fetch", f.foreign, "HEAD");
    await f.own("update-ref", "refs/remotes/origin/main", foreign);
    await f.own("merge", "--no-ff", "-m", "own merge of foreign work", "origin/main");
    const head = await f.own("rev-parse", "HEAD");
    if (mode === "pushed") await f.push();
    const tip = await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof");
    const result = await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
      mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`commit ${foreign} was not created`) });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(tip);
  } finally { await f.close(); }
});

test.each(["local", "pushed", "repair"] as const)("PR-base successor rejects redirected-origin ancestry during %s settlement", async mode => {
  const f = await fixture(false, true, {});
  try {
    f.pipeline.delivery!.target.pr = 1;
    await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign main work");
    const foreign = await f.git(f.foreign, "rev-parse", "HEAD");
    // The lane's origin alias is editable. Keep delivery pointed at the
    // original bare remote, and merge the foreign main through the alias.
    await f.own("remote", "set-url", "origin", f.foreign);
    await f.own("fetch", "origin", "main");
    await f.own("merge", "--no-ff", "-m", "merge redirected origin main", "origin/main");
    const head = await f.own("rev-parse", "HEAD");
    const originalTip = await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof");
    if (mode === "pushed") {
      const pushed = await f.own("push", f.remote, "HEAD:refs/heads/pipeline/proof");
      expect(pushed).toBe("");
    }
    const tip = await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof");
    const result = await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
      mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining(`commit ${foreign} was not created`) });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(tip);
    if (mode !== "pushed") expect(tip).toBe(originalTip);
  } finally { await f.close(); }
});

test.each(["local", "pushed", "repair"] as const)("PR-base successor rejects main ancestry redirected by a URL-shaped push alias during %s settlement", async mode => {
  const f = await fixture(false, true, {});
  try {
    f.pipeline.delivery!.target.pr = 1;
    const foreignUrl = "file://" + f.foreign;
    await f.own("config", "remote." + foreignUrl + ".url", f.remote);
    await f.own("config", "remote." + foreignUrl + ".pushurl", f.foreign);
    f.pipeline.delivery!.target.remote = foreignUrl;

    await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign main work");
    const foreign = await f.git(f.foreign, "rev-parse", "HEAD");
    await f.own("fetch", f.foreign, "main");
    await f.own("merge", "--no-ff", "-m", "merge foreign main", "FETCH_HEAD");
    const head = await f.own("rev-parse", "HEAD");

    if (mode === "pushed") {
      await f.own("push", f.remote, "HEAD:" + f.pipeline.delivery!.target.branch);
      await fs.writeFile(path.join(f.receipt, "pushes", head),
        f.pipeline.delivery!.target.branch + "\n" + f.foreign + "\n");
    }
    const result = await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
      mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined);
    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("commit " + foreign + " was not created") });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    if (mode === "pushed") expect(await f.git(f.remote, "rev-parse", f.pipeline.delivery!.target.branch)).toBe(head);
  } finally { await f.close(); }
});

test.each(["local", "repair"] as const)("PR-base successor rejects URL-named fetch alias ancestry during %s settlement", async mode => {
  const f = await fixture(false, true, {});
  try {
    f.pipeline.delivery!.target.pr = 1;
    const trustedUrl = "file://" + f.remote;
    const foreignUrl = "file://" + f.foreign;
    f.pipeline.delivery!.target.remote = trustedUrl;
    await f.own("config", "remote." + trustedUrl + ".url", foreignUrl);
    await f.own("config", "remote." + trustedUrl + ".pushurl", trustedUrl);

    await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign main work");
    await f.own("fetch", foreignUrl, "main");
    await f.own("merge", "--no-ff", "-m", "merge foreign main", "FETCH_HEAD");
    const head = await f.own("rev-parse", "HEAD");
    const result = await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
      mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined);

    expect(result).toMatchObject({ ok: false, error: expect.stringContaining("delivery fetch URL does not match the persisted repository") });
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(f.pipeline.baseRef);
  } finally { await f.close(); }
});

test.each(["pushed", "repair"] as const)("PR-base successor verifies current origin main during %s settlement", async mode => {
  const f = await fixture(false, true, { mainBeforeCreation: true });
  try {
    await f.own("fetch", "origin", "main");
    await f.own("merge", "--no-ff", "-m", "integrate main", "origin/main");
    const head = await f.own("rev-parse", "HEAD");
    if (mode === "pushed") await f.push();
    expect(await settleStageAttemptPush(f.pipeline, f.attempt, realExec, NOW,
      mode === "repair" ? { acceptedHead: f.pipeline.baseRef } : undefined)).toEqual({ ok: true, sha: head });
  } finally { await f.close(); }
});

test.each(["lookup timeout", "fetch timeout", "missing main", "malformed tip"] as const)("PR-base successor preserves tips on %s", async fault => {
  const f = await fixture(false, true, { mainBeforeCreation: true });
  try {
    await f.own("fetch", "origin", "main");
    await f.own("merge", "--no-ff", "-m", "integrate main", "origin/main");
    const head = await f.own("rev-parse", "HEAD");
    const tip = await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof");
    let reads = 0, fetches = 0;
    const exec: typeof realExec = async (command, args, cwd, env, options) => {
      if (command === "git" && args.join(" ") === `ls-remote --refs ${f.remote} refs/heads/main`) {
        reads++;
        expect(options?.timeoutMs).toBe(5000);
        if (fault === "lookup timeout") return { code: 124, stdout: "", stderr: "fixture timeout" };
        if (fault === "missing main") return { code: 0, stdout: "", stderr: "" };
        if (fault === "malformed tip") return { code: 0, stdout: `${head}\trefs/heads/other\n`, stderr: "" };
      }
      if (command === "git" && args[0] === "fetch" && args[2] === f.remote) {
        fetches++;
        expect(options?.timeoutMs).toBe(10000);
        if (fault === "fetch timeout") return { code: 124, stdout: "", stderr: "fixture timeout" };
      }
      return realExec(command, args, cwd, env, options);
    };
    const result = await settleStageAttemptPush(f.pipeline, f.attempt, exec, NOW);
    expect(result?.ok).toBe(false);
    if (fault.endsWith("timeout")) expect(result).toMatchObject({ deferred: true });
    expect(reads).toBe(1);
    expect(fetches).toBe(fault === "fetch timeout" ? 1 : 0);
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(tip);
  } finally { await f.close(); }
});

for (const divergent of [false, true]) test(`successor settlement preserves an older delivery tip (divergent: ${divergent})`, async () => {
  const f = await fixture(false, true);
  try {
    const head = await f.commit("passed successor output");
    if (divergent) {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "foreign delivery output");
      await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/pipeline/proof");
    }
    const tip = await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof");
    f.pipeline.repoDir = f.lane;
    const result = await commitAndAdoptStageBranch(f.pipeline, "build", realExec, () => [f.pipeline], undefined,
      () => {}, null, undefined, undefined, f.attempt, NOW);
    if (divergent) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("settling the stage push:");
    } else {
      expect(await f.own("merge-base", "--is-ancestor", tip, f.pipeline.baseRef)).toBe("");
      expect(result).toEqual({ ok: true, sha: head });
    }
    expect(await f.own("rev-parse", "HEAD")).toBe(head);
    expect(await f.git(f.remote, "rev-parse", "refs/heads/pipeline/proof")).toBe(tip);
  } finally { await f.close(); }
});

test("B: a controller-created replacement link proves a completed parent without restartRecovery", async () => {
  const f = await fixture();
  let childLaunch: string | null = null;
  try {
    const inherited = await f.commit("completed parent output");
    const parent = { ...f.attempt, n: 1, state: "failed", completedAt: NOW, agentPath: "/stage/parent.jsonl" } as PipelineStageAttempt;
    childLaunch = `stage-proof-generic-replacement-${nextFixture}`;
    await fs.rm(stageGitReceiptDirectory(childLaunch), { recursive: true, force: true });
    Object.assign(f.env, await prepareStageGitGuard(childLaunch, f.lane, realExec, START, async () => {}));
    const child = { ...f.attempt, n: 2, launchId: childLaunch, startedAt: START, completedAt: NOW, state: "passed",
      agentPath: "/stage/child.jsonl", restartContext: { previousAttempt: 1, transcriptPath: parent.agentPath } } as PipelineStageAttempt;
    const head = await f.commit("replacement output");
    f.pipeline.runs = [{ stageId: "build", attempts: [parent, child] }] as never;
    await f.push();
    expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toEqual({ ok: true, sha: head });
    expect(inherited).not.toBe(head);
  } finally { if (childLaunch) await fs.rm(stageGitReceiptDirectory(childLaunch), { recursive: true, force: true }); await f.close(); }
});

// A predecessor's own commit whose host died before post-commit is proved by
// the receipt its commit invocation wrote before moving the branch; one it
// reached by reset, or made with the launch hooks overridden, stays unproved.
test.each(["own commit, receipt lost", "own hooks-off commit", "imported commit"] as const)("review safety: manual silent retry preserves predecessor commit custody (%s)", async predecessor => {
  const f = await fixture();
  let childLaunch: string | null = null;
  try {
    const parent = { ...f.attempt, n: 1, state: "failed", completedAt: NOW, agentPath: "/stage/silent.jsonl" } as PipelineStageAttempt;
    if (predecessor === "own commit, receipt lost") {
      await commitThenDie(f, "unreceipted predecessor");
    } else if (predecessor === "own hooks-off commit") {
      const made = await realExec("git", ["-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "unreceipted predecessor"],
        f.lane, { ...f.env, PATH: process.env.PATH });
      expect(made.code, made.stderr).toBe(0);
    } else {
      await f.git(f.foreign, "commit", "--allow-empty", "-m", "unreceipted predecessor");
      await f.git(f.foreign, "push", "origin", "HEAD:refs/heads/pipeline/proof");
      await f.own("fetch", "origin", "pipeline/proof");
      await f.own("reset", "--hard", "FETCH_HEAD");
    }
    const inherited = await f.own("rev-parse", "HEAD");

    childLaunch = `stage-proof-manual-silent-retry-${nextFixture}`;
    await fs.rm(stageGitReceiptDirectory(childLaunch), { recursive: true, force: true });
    Object.assign(f.env, await prepareStageGitGuard(childLaunch, f.lane, realExec, START, async () => {}));
    const child = { ...f.attempt, n: 2, launchId: childLaunch, startedAt: START, completedAt: NOW, state: "passed",
      agentPath: "/stage/manual-retry.jsonl", restartContext: { previousAttempt: 1, transcriptPath: parent.agentPath } } as PipelineStageAttempt;
    const head = await f.commit("manual retry output");
    f.pipeline.runs = [{ stageId: "build", attempts: [parent, child] }] as never;
    await f.push();

    const expected = predecessor === "own commit, receipt lost" ? { ok: true, sha: head }
      : { ok: false, error: expect.stringContaining(`commit ${inherited} was not created in the attempt worktree`) };
    expect(await settleStageAttemptPush(f.pipeline, child, realExec, NOW)).toMatchObject(expected);
    const unlinked = structuredClone(f.pipeline);
    delete unlinked.runs![0]!.attempts[1]!.restartContext;
    expect(await settleStageAttemptPush(unlinked, unlinked.runs![0]!.attempts[1]!, realExec, NOW)).toMatchObject(expected);
  } finally {
    if (childLaunch) await fs.rm(stageGitReceiptDirectory(childLaunch), { recursive: true, force: true });
    await f.close();
  }
});
