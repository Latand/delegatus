import { cp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import v8 from "node:v8";

import { headRevision, restorePackageRevision, stampPackageRevision } from "./package-revision.mjs";
import { assembleStandaloneRuntime } from "./package-standalone.mjs";
import {
  discardUnsupportedApiCredentials,
  viewerChildProcessOptions,
  withoutUnsupportedApiCredentials,
} from "../bin/server-runtime.mjs";

discardUnsupportedApiCredentials();


const root = process.cwd();
const nextBin = join(root, "node_modules", ".bin", "next");
const standaloneDir = join(root, ".next", "standalone");
const staticDir = join(root, ".next", "static");
const distDir = join(root, "dist");
const distStandaloneDir = join(distDir, "standalone");
const runtimeHostBundle = join(distDir, "runtime-host.mjs");

const standaloneServerBootstrap = `const { spawn } = require("node:child_process");

if (process.versions.bun) {
  // Probe once, before Next creates separate instrumentation and proxy
  // contexts. A broken package serves only the public repair diagnostic.
  import("./bin/worker-health.mjs").then(({ taskWorkerReady }) => taskWorkerReady(__dirname))
    .catch(() => false).then(ready => {
      process.env.LLV_PACKAGED_WORKER_FAILED = ready ? "0" : "1";
      require("./server.bun.js");
    });
} else {
  import("./bin/server-runtime.mjs").then(({ withoutUnsupportedApiCredentials }) => {
    const bun = process.env.LLV_BUN_EXECUTABLE || "bun";
    const child = spawn(bun, ["--bun", __filename, ...process.argv.slice(2)], {
      env: withoutUnsupportedApiCredentials(process.env),
      stdio: "inherit",
    });
    const signals = ["SIGINT", "SIGTERM"];
    const forward = signal => child.kill(signal);
    for (const signal of signals) process.on(signal, forward);
    child.once("error", (error) => {
      console.error(\`Failed to start the Bun server runtime: \${error.message}\`);
      process.exitCode = 1;
    });
    child.once("exit", (code, signal) => {
      for (const signal of signals) process.removeListener(signal, forward);
      if (signal) process.kill(process.pid, signal);
      else process.exitCode = code ?? 1;
    });
  }).catch(error => {
    console.error(\`Failed to load the Bun server runtime: \${error.message}\`);
    process.exitCode = 1;
  });
}
`;

function withNextBuildHeap(options = "") {
  const fixed = [...options.matchAll(/(?:^|\s)["']?--max[-_]old[-_]space[-_]size(?:=|\s+)["']?(\d+)/g)];
  const withoutPercent = options.replace(/(?:^|\s)"?--max[-_]old[-_]space[-_]size[-_]percentage(?:=|\s+)"?\d+"?(?=\s|$)/g, " ");
  // Node has already applied NODE_OPTIONS to this process. Its heap limit
  // captures the effective percentage cap, including container memory.
  const effectiveMiB = withoutPercent === options ? 0
    : Math.ceil(v8.getHeapStatistics().heap_size_limit / (1024 * 1024));
  const heap = Math.max(11264, effectiveMiB, ...fixed.map(match => Number(match[1])));
  return `${withoutPercent.trim()} --max-old-space-size=${heap}`.trim();
}

function runNextBuild() {
  return new Promise((resolve, reject) => {
    const env = { ...withoutUnsupportedApiCredentials(process.env), LLV_STANDALONE: "1" };
    for (const key of Object.keys(env)) {
      if (key.startsWith("__NEXT_PRIVATE_")) delete env[key];
    }
    // Apply the floor from next.config.ts before Node starts the build process.
    env.NODE_OPTIONS = withNextBuildHeap(env.NODE_OPTIONS);
    const child = spawn(nextBin, ["build", "--webpack"], viewerChildProcessOptions({
      cwd: root,
      env,
      stdio: "inherit",
    }));

    child.on("error", (error) => {
      reject(new Error(`Failed to start ${nextBin}: ${error.message}`));
    });

    child.on("exit", (code, signal) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(
        new Error(
          signal
            ? `Standalone build failed after signal ${signal}.`
            : `Standalone build failed with exit code ${code}.`,
        ),
      );
    });
  });
}

/* The diagram render frame's renderer is a public asset: built into public/
   before Next copies the public tree into the standalone output. */
function runDiagramFrameBuild() {
  return new Promise((resolve, reject) => {
    const bun = process.env.LLV_BUN_EXECUTABLE || "bun";
    const child = spawn(bun, ["run", "build:diagram-frame"], viewerChildProcessOptions({
      cwd: root,
      env: withoutUnsupportedApiCredentials(process.env),
      stdio: "inherit",
    }));
    child.on("error", (error) => reject(new Error(`Failed to start ${bun}: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal ? `Diagram frame build stopped after signal ${signal}.` : `Diagram frame build failed with exit code ${code}.`));
    });
  });
}

function runMcpBuild() {
  return new Promise((resolve, reject) => {
    const bun = process.env.LLV_BUN_EXECUTABLE || "bun";
    const child = spawn(bun, ["run", "build:mcp"], viewerChildProcessOptions({
      cwd: root,
      env: withoutUnsupportedApiCredentials(process.env),
      stdio: "inherit",
    }));
    child.on("error", (error) => reject(new Error(`Failed to start ${bun}: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal ? `MCP build stopped after signal ${signal}.` : `MCP build failed with exit code ${code}.`));
    });
  });
}

function runRuntimeHostBuild() {
  return new Promise((resolve, reject) => {
    const bun = process.env.LLV_BUN_EXECUTABLE || "bun";
    const child = spawn(bun, [
      "build",
      "src/runtime-host/main.ts",
      "--target=bun",
      "--format=esm",
      `--outfile=${runtimeHostBundle}`,
    ], viewerChildProcessOptions({
      cwd: root,
      env: withoutUnsupportedApiCredentials(process.env),
      stdio: "inherit",
    }));
    child.on("error", (error) => reject(new Error(`Failed to start ${bun}: ${error.message}`)));
    child.on("exit", (code, signal) => {
      if (code === 0) resolve();
      else reject(new Error(signal ? `Runtime host build stopped after signal ${signal}.` : `Runtime host build failed with exit code ${code}.`));
    });
  });
}

async function runGateBuild() {
  await new Promise((resolve, reject) => {
    const bun = process.env.LLV_BUN_EXECUTABLE || "bun";
    const child = spawn(bun, ["scripts/build-gate.ts", join(distDir, "gate"), join(distStandaloneDir, "scripts")], viewerChildProcessOptions({ cwd: root, env: withoutUnsupportedApiCredentials(process.env), stdio: "inherit" }));
    child.once("error", reject);
    child.once("exit", code => code === 0 ? resolve() : reject(new Error("Gate bundle failed")));
  });
}

async function findStandaloneServer(dir) {
  const directServer = join(dir, "server.js");
  if (existsSync(directServer)) {
    return dir;
  }

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === "node_modules" || entry.name === ".next") {
      continue;
    }

    const found = await findStandaloneServer(join(dir, entry.name));
    if (found) {
      return found;
    }
  }

  return null;
}

async function buildPackage() {
  await runDiagramFrameBuild();
  await runNextBuild();

  const appStandaloneDir = await findStandaloneServer(standaloneDir);
  if (!appStandaloneDir) {
    throw new Error("Standalone build did not produce .next/standalone/server.js.");
  }

  await rm(distDir, { recursive: true, force: true });
  await cp(standaloneDir, distStandaloneDir, { recursive: true });
  if (appStandaloneDir !== standaloneDir) {
    await cp(appStandaloneDir, distStandaloneDir, { recursive: true });
    await rm(join(distStandaloneDir, ".claude"), { recursive: true, force: true });
  }
  await cp(staticDir, join(distStandaloneDir, ".next", "static"), { recursive: true });
  await rename(join(distStandaloneDir, "server.js"), join(distStandaloneDir, "server.bun.js"));
  await writeFile(join(distStandaloneDir, "server.js"), standaloneServerBootstrap);
  await runRuntimeHostBuild();
  await runMcpBuild();
  await runGateBuild();

  await assembleStandaloneRuntime(root, distStandaloneDir);

  if (!existsSync(join(distStandaloneDir, "server.js")) || !existsSync(runtimeHostBundle)) {
    throw new Error("Prepack did not produce the standalone server and runtime host bundles.");
  }
}

async function main() {
  const revision = headRevision(root);
  const originalManifest = revision ? await readFile(join(root, "package.json")) : null;
  try {
    // Next reads gitHead when building an export without a .git directory.
    if (!stampPackageRevision(root, revision)) {
      console.warn("Prepack found no git revision; the packed manifest names none.");
    }
    await buildPackage();
  } catch (error) {
    if (originalManifest !== null) restorePackageRevision(root, originalManifest);
    throw error;
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
});
