import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prepack = fileURLToPath(new URL("./prepack.mjs", import.meta.url));
const revision = "a".repeat(40);
const previousRevision = "b".repeat(40);
const otherOptions = '--enable-source-maps --redirect-warnings="warnings --max-old-space-size=2048.log"';
const explicitHeap = "--enable-source-maps --max-old-space-size=4096";
const quotedHeap = '"--max_old_space_size=8192"';

test.each([
  ["an unstamped manifest", undefined, revision, undefined, "--max-old-space-size=6144"],
  ["a previously stamped manifest", previousRevision, revision, otherOptions, `--max-old-space-size=6144 ${otherOptions}`],
  ["an export without a revision", undefined, undefined, explicitHeap, explicitHeap],
  ["a manifest with a quoted heap flag", undefined, revision, quotedHeap, quotedHeap],
] as const)("prepack forwards Next build options and restores %s after failure", (_label, originalRevision, githubSha, nodeOptions, expectedOptions) => {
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
    writeFileSync(join(bin, "next"), '#!/bin/sh\ncp package.json build-manifest.json || exit 1\nprintf %s "$NODE_OPTIONS" > build-node-options\nexit 23\n', { mode: 0o755 });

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
        ...(nodeOptions === undefined ? {} : { NODE_OPTIONS: nodeOptions }),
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
    expect(readFileSync(join(root, "build-node-options"), "utf8")).toBe(expectedOptions);
    expect(readFileSync(manifest, "utf8")).toBe(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
