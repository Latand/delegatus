// @ts-check
import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

/** Run the actual bundle with an empty registry. EOF drains it after its
 * ready frame. Never surface the private channel or raw process output.
 * @param {string} standalone
 */
export async function taskWorkerReady(standalone) {
  const state = await mkdtemp(join(tmpdir(), "delegatus-worker-"));
  try {
    const bun = process.versions.bun ? process.execPath : process.env.LLV_BUN_EXECUTABLE || "bun";
    const run = promisify(execFile)(bun, [join(standalone, ".next/server/mcp-task-worker.js")], {
      cwd: standalone, timeout: 10000, killSignal: "SIGKILL", maxBuffer: 65536,
      env: { ...process.env, LLV_STATE_DIR: state, DELEGATUS_STATE_DIR: state, LLV_STATE_OWNER: "mcp", DELEGATUS_STATE_OWNER: "mcp" },
    });
    run.child.stdin?.end();
    const { stdout } = await run;
    const frame = JSON.parse(stdout.split("\n", 1)[0]);
    return frame?.id === 0 && (frame.control?.ready === null || typeof frame.control?.ready === "string");
  } catch {
    return false;
  } finally { await rm(state, { recursive: true, force: true }); }
}
