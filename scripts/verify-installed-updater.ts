#!/usr/bin/env bun
/** Exercise the updater already installed when this build ships. */
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export function latestStableTag(tags: string[]): string {
  const stable = tags.filter(tag => /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag));
  const tag = stable.sort((a, b) => Bun.semver.order(b.slice(1), a.slice(1)))[0];
  if (!tag) throw new Error("No stable release tag (vMAJOR.MINOR.PATCH) available");
  return tag;
}

function git(...args: string[]): string {
  return execFileSync("git", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
}

function releaseTag(): string {
  // A shallow Actions checkout has no tag history. Ask for names first, then
  // fetch just the winning ref, without following other tags on its commit.
  if (!git("remote").split("\n").includes("origin")) {
    if (git("rev-parse", "--is-shallow-repository").trim() === "true")
      throw new Error("Cannot resolve published release tags without origin in a shallow checkout");
    return latestStableTag(git("tag", "--list", "v*").split("\n"));
  }
  const refs = git("ls-remote", "--refs", "--tags", "origin", "v*").trim().split("\n");
  const tag = latestStableTag(refs.map(row => row.split("refs/tags/")[1] ?? ""));
  const ref = `refs/tags/${tag}`;
  if (!refs.includes(`${git("tag", "--list", "--format=%(objectname)", tag).trim()}\t${ref}`))
    git("fetch", "--no-tags", "--depth=1", "origin", `${ref}:${ref}`);
  return tag;
}

async function verify(root: string, tag: string) {
  const checkout = process.cwd();
  const source = join(root, "installed");
  const candidate = join(root, "candidate");
  const sha = git("rev-parse", "HEAD").trim();
  git("worktree", "add", "--quiet", "--detach", source, `refs/tags/${tag}`);
  try {
    symlinkSync(resolve("node_modules"), join(source, "node_modules"), "dir");
    const steps = join(source, "src/lib/selfUpdate/steps.ts");
    if (!existsSync(steps)) throw new Error("Missing release source src/lib/selfUpdate/steps.ts");
    const { prepareExistingRelease, realPorts } = await import(steps) as typeof import("../src/lib/selfUpdate/steps");
    if (typeof prepareExistingRelease !== "function" || typeof realPorts !== "function")
      throw new Error("Expected prepareExistingRelease and realPorts in src/lib/selfUpdate/steps.ts");
    const { runGit } = await import(join(source, "src/lib/selfUpdate/git.ts")) as typeof import("../src/lib/selfUpdate/git");
    const { classifyStatus } = await import(join(source, "src/lib/pipelines/worktreeSweep.ts")) as typeof import("../src/lib/pipelines/worktreeSweep");
    const status = () => git("status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignored=matching");
    const { ignored, changed } = classifyStatus(status(), true);
    const diagnostics: string[] = [];
    if (changed.length) diagnostics.push(`Build changed checkout files: ${changed.join(", ")}`);
    if (!existsSync(".next/BUILD_ID")) throw new Error("Missing finished build (.next/BUILD_ID)");

    // Let the release itself record provenance for the finished outputs it
    // recognizes. No second build, and no receipt written into the CI checkout.
    git("worktree", "add", "--quiet", "--detach", candidate, sha);
    try {
      const ports = realPorts(() => {});
      if (!ports.withGeneratedOutputs) throw new Error("Release lacks withGeneratedOutputs");
      await ports.withGeneratedOutputs(candidate, sha, async () => {
        for (const entry of ignored) {
          cpSync(entry, join(candidate, entry), { recursive: true, verbatimSymlinks: true });
        }
        return 0;
      }, checkout);
      const refusal = await prepareExistingRelease(candidate, checkout);
      if (refusal !== null) {
        diagnostics.push(refusal);
        // The release stops at the first refusal. Replay each ignored status
        // row through that same rule, preserving real metadata and receipts.
        for (const entry of ignored) {
          const reason = await prepareExistingRelease(candidate, checkout, (args, cwd) =>
            args[0] === "status" ? Promise.resolve({ code: 0, stdout: `!! ${entry}\0`, stderr: "" }) : runGit(args, cwd));
          if (reason) diagnostics.push(`Rejected ignored path: ${entry}`);
        }
      }
      if (diagnostics.length) throw new Error(diagnostics.join("\n"));
    } finally {
      git("worktree", "remove", "--force", candidate);
    }
  } finally {
    git("worktree", "remove", "--force", source);
  }
}

if (import.meta.main) {
  const root = mkdtempSync(join(tmpdir(), "installed-updater-"));
  process.env.LLV_STATE_DIR = join(root, "state");
  mkdirSync(process.env.LLV_STATE_DIR);
  try {
    const tag = releaseTag();
    console.log(`Checking build with installed updater ${tag}`);
    await verify(root, tag);
    console.log(`Installed updater ${tag} accepted the build`);
  } catch (error) {
    console.error("Installed updater verification failed:", error instanceof Error ? error.message : error);
    process.exitCode = 1;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
