import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

test("a frozen release cut refreshes its tools and the verifier accepts the refreshed capture writer", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "release-tool-bootstrap-"));
  const main = path.join(root, "main");
  const cut = path.join(root, "cut");
  const remote = path.join(root, "origin.git");
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: path.join(root, "no-global-config"), GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  for (const key of ["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"]) delete env[key];
  const checkout = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  const tools = ["scripts/bootstrap-release-tools.ts", "scripts/capture-readme-media.ts", "scripts/release-verify.ts", "scripts/local-gate.ts"] as const;
  try {
    fs.mkdirSync(main);
    fs.mkdirSync(path.join(main, "scripts"));
    fs.mkdirSync(cut);
    execFileSync("git", ["init", "--bare", "--initial-branch=main", remote], { env, stdio: "ignore" });
    checkout(main, "init", "-b", "main");
    checkout(main, "config", "user.name", "Fixture");
    checkout(main, "config", "user.email", "noreply@example.invalid");
    const current = new Map(tools.map(relative => [relative, fs.readFileSync(path.join(import.meta.dir, relative.slice("scripts/".length)), "utf8")]));
    for (const relative of tools) fs.writeFileSync(path.join(main, relative), current.get(relative)!);
    fs.writeFileSync(path.join(main, "package.json"), JSON.stringify({ name: "release-fixture", version: "1.1.0" }));
    checkout(main, "add", ...tools, "package.json");
    checkout(main, "commit", "-m", "current release tools");
    checkout(main, "remote", "add", "origin", remote);
    checkout(main, "push", "origin", "main");

    checkout(cut, "clone", remote, ".");
    // Repository-local identity settings are not copied by clone.
    checkout(cut, "config", "user.name", "Fixture");
    checkout(cut, "config", "user.email", "noreply@example.invalid");
    checkout(cut, "checkout", "-b", "release");
    for (const relative of tools) fs.writeFileSync(path.join(cut, relative), `old cut copy of ${relative}\n`);
    checkout(cut, "add", ...tools);
    checkout(cut, "commit", "-m", "frozen cut has older tools");

    checkout(cut, "fetch", "--no-tags", "origin", "main");
    checkout(cut, "restore", "--source=FETCH_HEAD", "--", "scripts/bootstrap-release-tools.ts");
    execFileSync(process.execPath, ["scripts/bootstrap-release-tools.ts"], { cwd: cut, env });
    // The frozen checkout supplies the driver's existing imports.
    for (const file of ["capture-directory.ts", "privacy-publication-gate.ts", "readme-demo-state.ts"]) {
      fs.symlinkSync(path.join(import.meta.dir, file), path.join(cut, "scripts", file));
    }
    fs.symlinkSync(path.resolve(import.meta.dir, "../node_modules"), path.join(cut, "node_modules"), "dir");
    const writer = await import(pathToFileURL(path.join(cut, "scripts/capture-readme-media.ts")).href);
    const evidence = path.join(root, "retained");
    const media = path.join(cut, "docs/media/readme");
    fs.mkdirSync(evidence);
    fs.mkdirSync(media, { recursive: true });
    const assets = Array.from({ length: 8 }, (_, i) => {
      const file = `frame-${i}.svg`;
      const svg = `<svg><desc>${i}</desc></svg>`;
      fs.writeFileSync(path.join(media, file), svg);
      return { path: file, sha256: writer.sha256(svg) };
    });
    writer.writeReadmeCaptureRecord(evidence, media, "llv-readme-frozen", 0, writer.readmeCaptureInputs(cut), assets);
    // Execute the refreshed verifier from the old checkout, using real Git.
    const { readmeCaptureSeal, readmeProvenance, verifyRelease } = await import(pathToFileURL(path.join(cut, "scripts/release-verify.ts")).href);
    checkout(cut, "add", ...tools, "docs/media/readme");
    checkout(cut, "commit", "-m", "refreshed release capture");
    const cutSha = execFileSync("git", ["rev-parse", "HEAD"], { cwd: cut, env, encoding: "utf8" }).trim();
    const approved = await readmeCaptureSeal(cut, cutSha);
    expect(await readmeProvenance(cut, cutSha, writer.readmeCaptureInputs(cut), approved, evidence)).toBe(true);
    const ports = { command: async (file: string, args: string[]) => file === "git"
      ? execFileSync(file, args, { cwd: cut, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
      : JSON.stringify({ state: "OPEN", headRefOid: cutSha, baseRefName: "main", mergeCommit: null }),
      registry: async () => null, now: () => 0, wait: async () => {}, provenance: () => true };
    expect((await verifyRelease("v1.1.0", cutSha, ports, "7")).errors.join("\n")).toContain("release PR is unmerged");
    expect((await verifyRelease("v1.1.0", cutSha, ports)).errors).toEqual(["release preflight requires --pr with the merged release PR number"]);

    for (const relative of tools) expect(fs.readFileSync(path.join(cut, relative), "utf8")).toBe(current.get(relative)!);
    expect(execFileSync("git", ["rev-parse", "HEAD"], { cwd: cut, env, encoding: "utf8" }).trim())
      .not.toBe(execFileSync("git", ["rev-parse", "refs/remotes/origin/main"], { cwd: cut, env, encoding: "utf8" }).trim());
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
