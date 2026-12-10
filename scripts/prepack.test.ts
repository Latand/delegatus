import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prepack = fileURLToPath(new URL("./prepack.mjs", import.meta.url));
const revision = "a".repeat(40);
const previousRevision = "b".repeat(40);

test.each([
  ["an unstamped manifest", undefined, revision],
  ["a previously stamped manifest", previousRevision, revision],
  ["an export without a revision", undefined, undefined],
] as const)("prepack restores %s after the Next build fails", (_label, originalRevision, githubSha) => {
  const root = mkdtempSync(join(tmpdir(), "llv-prepack-"));
  try {
    const manifest = join(root, "package.json");
    const original = JSON.stringify({
      name: "prepack-fixture",
      version: "1.0.0",
      gitHead: originalRevision,
      private: true,
    }, null, 2) + "\n";
    writeFileSync(manifest, original);

    const bin = join(root, "node_modules", ".bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "next"), "#!/bin/sh\ncp package.json build-manifest.json || exit 1\nexit 23\n", { mode: 0o755 });

    const result = Bun.spawnSync(["node", prepack], {
      cwd: root,
      env: {
        PATH: process.env.PATH,
        HOME: root,
        XDG_CONFIG_HOME: join(root, "config"),
        TMPDIR: root,
        LLV_STATE_DIR: join(root, "state"),
        LLV_VIEWER_CONTROL_URL: "http://127.0.0.1:1",
        GIT_CEILING_DIRECTORIES: dirname(root),
        ...(githubSha === undefined ? {} : { GITHUB_SHA: githubSha }),
      },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 10_000,
    });

    const stderr = result.stderr.toString();
    expect(result.exitCode, stderr).toBe(1);
    expect(stderr).toContain("Standalone build failed with exit code 23.");
    expect(stderr.includes("Prepack found no git revision")).toBe(githubSha === undefined);
    const buildManifest = JSON.parse(readFileSync(join(root, "build-manifest.json"), "utf8"));
    expect(buildManifest.gitHead).toBe(githubSha);
    expect(readFileSync(manifest, "utf8")).toBe(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
