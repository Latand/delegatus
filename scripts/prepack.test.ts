import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const prepack = fileURLToPath(new URL("./prepack.mjs", import.meta.url));
const revision = "a".repeat(40);
const previousRevision = "b".repeat(40);
const effectiveNodeHeapMiB = (nodeOptions: string) => {
  const result = Bun.spawnSync(["node", "-e", "process.stdout.write(String(Math.ceil(require('node:v8').getHeapStatistics().heap_size_limit / 1048576)))"], {
    env: { ...process.env, NODE_OPTIONS: nodeOptions }, stdout: "pipe", stderr: "pipe",
  });
  expect(result.exitCode, result.stderr.toString()).toBe(0);
  return Number(result.stdout.toString());
};

function runPrepackWithFailingNext(root: string, { githubSha, nodeOptions }: {
  githubSha?: string;
  nodeOptions?: string;
} = {}) {
  const bin = join(root, "node_modules", ".bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "next"), [
    "#!/bin/sh",
    "cp package.json build-manifest.json || exit 1",
    'printf "%s" "$NODE_OPTIONS" > build-node-options || exit 1',
    "exit 23",
    "",
  ].join("\n"), { mode: 0o755 });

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
  return stderr;
}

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

    const stderr = runPrepackWithFailingNext(root, { githubSha });
    expect(stderr.includes("Prepack found no git revision")).toBe(githubSha === undefined);
    const buildManifest = JSON.parse(readFileSync(join(root, "build-manifest.json"), "utf8"));
    expect(buildManifest.gitHead).toBe(githubSha);
    expect(readFileSync(manifest, "utf8")).toBe(original);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each([
  ["no caller options", undefined, 11264],
  ["a larger caller heap and an unrelated flag", "--max-old-space-size=16384 --enable-source-maps", 16384],
  ["a smaller caller heap", "--max-old-space-size=4096", 11264],
  ["multiple caller heap settings", "--max_old_space_size 16384 --max-old-space-size=4096", 16384],
  ["a percentage cap below the floor", "--max-old-space-size-percentage=10", 11264],
  ["a percentage cap and unrelated options", "--max-old-space-size-percentage=10 --enable-source-maps", 11264],
  ["a percentage cap with a larger fixed limit", "--max-old-space-size-percentage=10 --max-old-space-size=16384", 16384],
  ["a larger percentage cap", "--max-old-space-size-percentage=90", "effective"],
] as const)("prepack passes the Next build its heap with %s", (_label, nodeOptions, heap) => {
  const root = mkdtempSync(join(tmpdir(), "llv-prepack-"));
  try {
    writeFileSync(join(root, "package.json"), "{}\n");
    runPrepackWithFailingNext(root, { nodeOptions });

    const buildOptions = readFileSync(join(root, "build-node-options"), "utf8");
    const expectedHeap = heap === "effective" ? effectiveNodeHeapMiB(nodeOptions!) : heap;
    expect(buildOptions).toBe([nodeOptions?.replace(/--max-old-space-size-percentage=\d+\s*/g, "").trim(), `--max-old-space-size=${expectedHeap}`].filter(Boolean).join(" "));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
