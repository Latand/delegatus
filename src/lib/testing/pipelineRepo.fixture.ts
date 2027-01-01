import { execFileSync } from "node:child_process";
import fs from "node:fs";

// Pipeline admission checks the repository and its parent for worktree creation.
// A runner's source checkout can be read-only or live directly under the root.
export function initPipelineRepository(repoDir: string) {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("GIT_")) delete env[key];
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repoDir, env, encoding: "utf8" });
  git("init", "--template=", "--initial-branch=main");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture.invalid", "-c", "commit.gpgsign=false",
    "commit", "--allow-empty", "-m", "Seed fixture");
  git("remote", "add", "origin", "https://example.invalid/project.git");
  return git("rev-parse", "HEAD").trim();
}
