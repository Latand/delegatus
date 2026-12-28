import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

/** Shared and private checkouts live in the repository's own Git directory,
 * beside its other Delegatus data: file watchers and `git status` skip it, and
 * the path alone names the repository (`worktreeFromSharedCheckout`). */
export const CHECKOUTS_DIRECTORY = "delegatus-checkouts";
/** Written in a stage's scratch root: one Git directory per line that lent the
 * stage a checkout. A stage without the file holds none. */
export const HELD_CHECKOUTS_FILE = "held-checkouts";
const RELEASE_LIMIT_MS = 5 * 60_000;

export function heldCheckoutRepositories(scratch: string): string[] {
  try {
    return [...new Set(fs.readFileSync(path.join(scratch, HELD_CHECKOUTS_FILE), "utf8").split("\n").filter(line => path.isAbsolute(line)))];
  } catch { return []; }
}

/** Give back every checkout a stage still holds when its host ends. Removal
 * runs in a child process, so the serving loop waits for nothing. A release
 * that fails leaves leases which the next request in that repository drops:
 * the stage's scratch root is gone by then, or the lease has aged out. */
export function releaseStageCheckouts(scratch: string, script: () => string, launch: typeof spawn = spawn): boolean {
  const repositories = heldCheckoutRepositories(scratch);
  if (!repositories.length) return false;
  const failed = (reason: unknown) => console.error("[stage checkouts] release left to the next request:", reason instanceof Error ? reason.message : String(reason));
  try {
    const child = launch(process.execPath, [script(), "--release-holder", fs.realpathSync(scratch), ...repositories],
      { cwd: path.parse(scratch).root, stdio: "ignore", timeout: RELEASE_LIMIT_MS });
    child.once("error", failed);
    child.once("exit", (code, signal) => { if (code !== 0) failed(`exit ${code ?? signal}`); });
    child.unref();
    return true;
  } catch (error) { failed(error); return false; }
}
