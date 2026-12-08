import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { agentBinaryCandidates } from "../../../bin/agent-binaries.mjs";
import { runGithubCliRead } from "./githubCli";
import { readPublicationPullRequestBase } from "../pipelines/publicationComparison";
import type { ExecPort } from "../workflows/provision";

test.skipIf(process.platform === "win32")("Darwin resolves gh outside a minimal PATH and preserves its pinned config", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "gh-resolution-"));
  try {
    const env = { NODE_ENV: "test" as const, HOME: root, PATH: path.join(root, "path"), XDG_CONFIG_HOME: path.join(root, "sandbox"), GH_CONFIG_DIR: path.join(root, "pinned") };
    fs.mkdirSync(env.PATH);
    const candidates = agentBinaryCandidates("gh", { home: root, platform: "darwin", envPath: "" });
    expect(candidates).toContain("/opt/homebrew/bin/gh");
    expect(candidates).toContain("/usr/local/bin/gh");
    const binary = candidates[0]!;
    fs.mkdirSync(path.dirname(binary), { recursive: true });
    fs.writeFileSync(binary, '#!/bin/sh\nprintf "fallback:%s\\n" "$GH_CONFIG_DIR"\n', { mode: 0o700 });
    const run = (platform: NodeJS.Platform) => runGithubCliRead(["api"], { env, timeout: 2_000 }, { platform });
    await expect(run("linux")).rejects.toMatchObject({ code: "ENOENT" });
    await expect(run("darwin")).resolves.toBe(`fallback:${env.GH_CONFIG_DIR}\n`);

    fs.writeFileSync(path.join(env.PATH, "gh"), '#!/bin/sh\nprintf "path:%s\\n" "$GH_CONFIG_DIR"\n', { mode: 0o700 });
    await expect(run("darwin")).resolves.toBe(`path:${env.GH_CONFIG_DIR}\n`);
    fs.writeFileSync(path.join(env.PATH, "gh"), "#!/bin/sh\nexit 4\n", { mode: 0o700 });
    await expect(run("darwin")).rejects.toMatchObject({ code: 4 });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("publication comparison resolves gh on minimal PATH with the selected credentials", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "comparison-gh-resolution-"));
  const saved = { PATH: process.env.PATH, GH_TOKEN: process.env.GH_TOKEN, GH_CONFIG_DIR: process.env.GH_CONFIG_DIR };
  try {
    const fallback = path.join(root, "installed-gh");
    fs.writeFileSync(fallback, "fixture", { mode: 0o700 });
    process.env.PATH = path.join(root, "empty-path");
    process.env.GH_TOKEN = "selected-fixture-token";
    process.env.GH_CONFIG_DIR = path.join(root, "selected-gh-config");
    const remote = ["ssh://git", "github.com/fixture-owner/fixture-repository.git"].join("@");
    const destination = "refs/heads/topic";
    const base = "refs/heads/main";
    const remoteSha = "a".repeat(40);
    const baseSha = "b".repeat(40);
    const calls: string[] = [];
    const exec: ExecPort = async (command, args, _cwd, _env, _options) => {
      if (command === "gh" || command === fallback) {
        calls.push(`${command}:${args.join(" ")}`);
        expect(process.env.GH_TOKEN).toBe("selected-fixture-token");
        expect(process.env.GH_CONFIG_DIR).toBe(path.join(root, "selected-gh-config"));
        if (command === fallback) return { code: 0, stdout: JSON.stringify({ number: 7, state: "open",
          head: { ref: "topic", sha: remoteSha, repo: { full_name: "fixture-owner/fixture-repository" } },
          base: { ref: "main", repo: { full_name: "fixture-owner/fixture-repository" } } }), stderr: "" };
        return { code: null, stdout: "", stderr: "spawn gh ENOENT" };
      }
      if (args[0] === "ls-remote" && args[1] === "--get-url") return { code: 0, stdout: `${remote}\n`, stderr: "" };
      if (args[0] === "check-ref-format") return { code: 0, stdout: "", stderr: "" };
      if (args[0] === "ls-remote") return { code: 0, stdout: `${remoteSha}\t${destination}\n${baseSha}\t${base}\n`, stderr: "" };
      throw new Error(`unexpected command ${command} ${args.join(" ")}`);
    };
    const result = await readPublicationPullRequestBase(root, {
      repository: "fixture-owner/fixture-repository", pr: 7, remote, branch: destination,
    }, remoteSha, exec, { platform: "darwin", findBinary: () => fallback });
    expect(result).toEqual({ ok: true, ref: base, sha: baseSha });
    expect(calls).toHaveLength(4);
    expect(calls[0]).toMatch(/^gh:/);
    expect(calls[1]).toMatch(new RegExp(`^${fallback}:`));
    expect(calls[2]).toMatch(/^gh:/);
    expect(calls[3]).toMatch(new RegExp(`^${fallback}:`));
    expect(calls[0].slice(3)).toBe(calls[1].slice(fallback.length + 1));
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
