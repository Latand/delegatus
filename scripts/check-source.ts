import fs from "node:fs";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { ContainmentFailed, UnconfirmedStepExit, createRuntimeCheckTree, isolatedEnvironment, runSteps, viewerBuildEnvironment } from "./local-gate";
import { recordGateSandbox, releaseGateSandbox, retainGateSandbox } from "./gateSandboxRecords";

const LAUNCHERS = new Set(["bun", "bun-container", "bunx", "npm", "npx", "pnpm", "yarn", "node", "env"]);

/** `next build` or the repository's `build` script, called directly or through
 * a package runner. A build inside a shell string or another script is not
 * recognised and keeps the test environment. */
export function isViewerBuild(command: readonly string[]): boolean {
  const words = command.filter(word => !word.startsWith("-") && !/^[A-Za-z_]\w*=/.test(word));
  let at = 0, script = false;
  for (; at < words.length; at++) {
    if (words[at] === "run") script = true;
    else if (!LAUNCHERS.has(path.basename(words[at]!)) && !(at > 0 && ["x", "exec"].includes(words[at]!))) break;
  }
  return script && words[at] === "build" || path.basename(words[at] ?? "") === "next" && words[at + 1] === "build";
}

/** The private directories are the same for every command. A production build
 * cannot prerender under NODE_ENV=test, so it takes the gate's build settings. */
export function sourceCheckEnvironment(command: readonly string[], root: string, inherited: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment = isolatedEnvironment(root, inherited);
  return isViewerBuild(command) ? viewerBuildEnvironment(environment) : environment;
}

/** One source export per check, released after the owned command and all its
 * descendants settle. Repeated builds must not accumulate full source trees
 * in a stage's retained scratch. The source checkout is read-only here. */
export async function checkSource(source: string, command: string[]) {
  if (!command.length) throw new Error("check-source needs a command after --");
  const sandbox = recordGateSandbox(fs.mkdtempSync(path.join(os.tmpdir(), "delegatus-source-check-")));
  const identity = fs.lstatSync(sandbox);
  const completionReceipt = path.join(sandbox, "command-complete");
  const completionToken = crypto.randomUUID();
  let settled = true;
  try {
    const tree = createRuntimeCheckTree(source, sandbox);
    const environment = sourceCheckEnvironment(command, path.join(sandbox, "environment"), process.env);
    environment.LLV_OWNED_RUN_COMPLETION_RECEIPT = completionReceipt;
    environment.LLV_OWNED_RUN_COMPLETION_TOKEN = completionToken;
    await runSteps("pre-commit", [{ name: "source check", command }], {
      root: tree, deadline: null, logDir: sandbox,
      prepare: () => ({ command: [process.execPath, path.join(import.meta.dir, "owned-runner.ts"), ...command], env: environment, root: tree,
        completionReceipt: { path: completionReceipt, token: completionToken } }),
    });
  } catch (error) {
    if (error instanceof ContainmentFailed || error instanceof UnconfirmedStepExit) {
      settled = false;
      // The inherited journal reaches every external cleanup owner. A local
      // finally alone cannot protect an unconfirmed command after we exit.
      if (process.env.LLV_GATE_SANDBOX_RECORD) retainGateSandbox(sandbox);
    }
    throw error;
  } finally {
    if (settled) {
      const current = fs.lstatSync(sandbox, { throwIfNoEntry: false });
      if (current && (!current.isDirectory() || current.isSymbolicLink() || current.dev !== identity.dev || current.ino !== identity.ino))
        throw new Error("source check sandbox changed identity");
      releaseGateSandbox(sandbox);
    }
  }
}

if (import.meta.main) {
  // Bun removes the first -- separator before exposing the script's argv.
  const args = process.argv.slice(2);
  const command = args[0] === "--" ? args.slice(1) : args;
  try { await checkSource(process.cwd(), command); }
  catch (error) { console.error(error instanceof Error ? error.message : String(error)); process.exitCode = 1; }
}
